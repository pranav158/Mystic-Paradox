/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { GetRepositories } from "../persistence";
import { logger } from "../logger";

// [2026-11-04] Power Surge. The game surges a weapon, armour piece or part in two separate requests: it first saves the item with its
// higher CurrentLevel (POST /inventory/instanceditem, or a save inside a transaction), then charges the surge in an inventory transaction
// (source "armorrecipe" / "weaponrecipe" / "weaponpartrecipe" / "aetherstrikerrecipe": 10,000 Notes, one Aetherheart and Behemoth parts,
// no item added). A refused charge (no Aetherheart) did not undo the save, so an item could be surged for free. Now a save that raises an
// item's level is stored at the old level and held; the raise is written only when a surge charge for the same account succeeds within
// SURGE_MATCH_WINDOW_MS (either order). The game is answered with the item as it asked, so its own flow (save, then charge) is unchanged.
// A gear item's level rises only through a surge in 1.14.7 (every other upgrade-style charge is a cell recipe, which spends Aether Dust).
// [2026-11-07] Every item's saved CurrentLevel starts at 0 and a surge saves it at 1, also for the weapons whose catalog rows give a
// starting upgrade level of 10 (the Armstrong, Funguy, Glitter, Mint, Randall and Thunderbird weapons): their surges were saved at 1 and
// show as surged. The 4 Nov gate took 10 as their baseline, so a save at 1 was not held and a refused charge left them surged for free.

export const AETHERHEART_ID = "CURRENCY_PJM_PRESTIGE_FILLED";
export const SURGE_MATCH_WINDOW_MS = 60_000;
const MAX_LEVEL = 20;

/** The item's CurrentLevel from its itemData (a JSON string), or undefined when it has none. */
export function ItemLevelOf(itemData: unknown): number | undefined {
    if (typeof itemData !== "string" || itemData.length === 0) return undefined;
    try {
        const Parsed = JSON.parse(itemData);
        const Level = Parsed?.CurrentLevel;
        return Number.isSafeInteger(Level) && Level >= 0 && Level <= MAX_LEVEL ? Level : undefined;
    } catch {
        return undefined;
    }
}

export interface SurgeRevertPlan {
    /** revert: stored above level 0; unsurged: already at 0; changed: another item now holds the id; no-level: no readable level. */
    status: "revert" | "unsurged" | "changed" | "no-level";
    from?: number;
    to?: number;
    itemData?: string;
}

/** [2026-11-04] Undoing a surge that was never paid: the stored item goes back to level 0, the rest of its data unchanged. */
export function PlanSurgeRevert(item: any, catalogId: string): SurgeRevertPlan {
    if (item?.catalogId !== catalogId) return { status: "changed" };
    const Current = ItemLevelOf(item.itemData);
    if (typeof item.itemData !== "string" || Current === undefined) return { status: "no-level" };
    if (Current <= 0) return { status: "unsurged", from: Current, to: Current };
    return { status: "revert", from: Current, to: 0, itemData: WithItemLevel(item.itemData, 0) };
}

/** itemData with its top-level CurrentLevel set to `level`; the rest of the text is left as the game wrote it where possible. */
export function WithItemLevel(itemData: string, level: number): string {
    const Parsed = JSON.parse(itemData);
    const Occurrences = itemData.match(/"CurrentLevel"\s*:\s*-?\d+/g) ?? [];
    if (Occurrences.length === 1) return itemData.replace(/("CurrentLevel"\s*:\s*)-?\d+/, `$1${level}`);
    Parsed.CurrentLevel = level;
    return JSON.stringify(Parsed);
}

/** True when an inventory transaction is a Power Surge charge: a *recipe source that removes an Aetherheart and adds no item. */
export function IsPowerSurgeCharge(source: unknown, removeStacked: unknown, addInstanced: unknown): boolean {
    if (typeof source !== "string" || !source.trim().toLowerCase().endsWith("recipe")) return false;
    if (Array.isArray(addInstanced) && addInstanced.length > 0) return false;
    return Array.isArray(removeStacked) && removeStacked.some((Item: any) =>
        Item?.catalogId === AETHERHEART_ID && Number.isSafeInteger(Item?.quantity) && Item.quantity >= 1);
}

export type HeldSurge = { userId: string; characterId: string; instanceId: string; catalogId: string; fromLevel: number; level: number };

/**
 * Gate for one item save. `existing` is the stored item, `next` the item the save would store. When the save raises the item's level above
 * what is stored (above 0 when nothing is stored), `stored` keeps the old level and `held` describes the raise; the caller writes `stored`,
 * answers with `reported` (the save as the game sent it) and records `held` once its write commits.
 */
export function GateSurgeSave(existing: any, next: any, userId: string, characterId: string): { stored: any; reported: any; held?: HeldSurge } {
    const NewLevel = ItemLevelOf(next?.itemData);
    if (NewLevel === undefined) return { stored: next, reported: next };
    const Baseline = ItemLevelOf(existing?.itemData) ?? 0;
    if (NewLevel <= Baseline) return { stored: next, reported: next };
    const Stored = { ...next, itemData: WithItemLevel(next.itemData, Baseline) };
    return { stored: Stored, reported: next, held: { userId, characterId, instanceId: String(existing?.instanceId ?? next?.instanceId),
        catalogId: String(existing?.catalogId ?? next?.catalogId), fromLevel: Baseline, level: NewLevel } };
}

// Held raises and paid charges, per account, in arrival order. Matching is synchronous, so two requests settling at once never use the
// same charge twice. Kept in memory only: a restart between a surge's save and its charge (milliseconds apart) leaves the item unsurged.
type TimedHeld = HeldSurge & { atMs: number };
const Held = new Map<string, TimedHeld[]>();
const Paid = new Map<string, number[]>();

function Prune(userId: string, nowMs: number): void {
    const Raises = (Held.get(userId) ?? []).filter((Raise) => {
        const Fresh = nowMs - Raise.atMs <= SURGE_MATCH_WINDOW_MS;
        if (!Fresh) logger.warn(`[PowerSurge] not paid: user ${userId} ${Raise.catalogId} ${Raise.instanceId} stays at level ${Raise.fromLevel} (asked ${Raise.level})`);
        return Fresh;
    });
    if (Raises.length > 0) Held.set(userId, Raises); else Held.delete(userId);
    const Charges = (Paid.get(userId) ?? []).filter((AtMs) => nowMs - AtMs <= SURGE_MATCH_WINDOW_MS);
    if (Charges.length > 0) Paid.set(userId, Charges); else Paid.delete(userId);
}

/** Records a held raise after its save committed. A newer raise of the same item replaces the older one. */
export function RecordHeldSurge(raise: HeldSurge, nowMs = Date.now()): void {
    Prune(raise.userId, nowMs);
    const Raises = (Held.get(raise.userId) ?? []).filter((Other) => Other.instanceId !== raise.instanceId);
    Raises.push({ ...raise, atMs: nowMs });
    Held.set(raise.userId, Raises);
    logger.info(`[PowerSurge] held: user ${raise.userId} ${raise.catalogId} ${raise.instanceId} level ${raise.fromLevel} -> ${raise.level} until its charge is paid`);
}

/** Records a committed surge charge. */
export function RecordPaidSurge(userId: string, nowMs = Date.now()): void {
    Prune(userId, nowMs);
    const Charges = Paid.get(userId) ?? [];
    Charges.push(nowMs);
    Paid.set(userId, Charges);
}

/** A refused surge charge: the oldest held raise of the account is dropped (the item keeps its stored level). */
export function DropUnpaidSurge(userId: string, reason: string, nowMs = Date.now()): void {
    Prune(userId, nowMs);
    const Raises = Held.get(userId) ?? [];
    const Dropped = Raises.shift();
    if (Raises.length > 0) Held.set(userId, Raises); else Held.delete(userId);
    if (Dropped !== undefined) {
        logger.warn(`[PowerSurge] charge refused (${reason}): user ${userId} ${Dropped.catalogId} ${Dropped.instanceId} stays at level ${Dropped.fromLevel}`);
    }
}

/** Writes a paid raise: the stored item's CurrentLevel becomes `level` unless it is already as high. Revision-guarded, retried. */
async function ApplyRaise(raise: HeldSurge): Promise<boolean> {
    for (let Attempt = 0; Attempt < 5; Attempt++) {
        const Inventory = await GetRepositories().inventories.findByCharacterId(raise.characterId);
        if (Inventory == undefined || Inventory.userId !== raise.userId) return false;
        const Items: any[] = JSON.parse(Inventory.instancedItems);
        const Index = Items.findIndex((Item) => Item?.instanceId === raise.instanceId);
        if (Index < 0 || Items[Index].catalogId !== raise.catalogId) return false;
        const Current = ItemLevelOf(Items[Index].itemData);
        if (Current !== undefined && Current >= raise.level) return true;
        if (typeof Items[Index].itemData !== "string" || Current === undefined) return false;
        Items[Index] = { ...Items[Index], itemData: WithItemLevel(Items[Index].itemData, raise.level) };
        const Updated = await GetRepositories().inventories.updateBothIfRevisionMatches(raise.characterId, JSON.stringify(Items),
            Inventory.stackedItems, Inventory.revision ?? 0);
        if (Updated != undefined) return true;
    }
    return false;
}

/** Pairs held raises with paid charges of the account (oldest first) and writes each paid raise. Never throws. */
export async function SettlePowerSurges(userId: string, nowMs = Date.now()): Promise<void> {
    Prune(userId, nowMs);
    const Matched: HeldSurge[] = [];
    const Raises = Held.get(userId) ?? [];
    const Charges = Paid.get(userId) ?? [];
    while (Raises.length > 0 && Charges.length > 0) {
        Matched.push(Raises.shift()!);
        Charges.shift();
    }
    if (Raises.length > 0) Held.set(userId, Raises); else Held.delete(userId);
    if (Charges.length > 0) Paid.set(userId, Charges); else Paid.delete(userId);
    for (const Raise of Matched) {
        try {
            const Applied = await ApplyRaise(Raise);
            if (Applied) logger.info(`[PowerSurge] paid: user ${userId} ${Raise.catalogId} ${Raise.instanceId} level ${Raise.fromLevel} -> ${Raise.level}`);
            else logger.error(`[PowerSurge] paid but not applied: user ${userId} ${Raise.catalogId} ${Raise.instanceId} (item missing or changed)`);
        } catch (Err) {
            logger.error(`[PowerSurge] paid but not applied: user ${userId} ${Raise.catalogId} ${Raise.instanceId}: ${(Err as Error)?.message ?? Err}`);
        }
    }
}

/** Tests: forget held raises and paid charges. */
export function ResetPowerSurgeForTest(): void {
    Held.clear();
    Paid.clear();
}
