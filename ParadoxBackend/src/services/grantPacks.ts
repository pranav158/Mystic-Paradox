/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import crypto from "node:crypto";
import type { InventoryStoragePolicyEntry } from "../inventoryStoragePolicy";
import { logger } from "../logger";
import type { LauncherAccountRecord } from "../persistence/contracts/LauncherAccountRepository";
import type {
    PackDeliveryLine, PackDeliveryRecord, PackDeliveryRepository, PackDeliverySource, PackDeliveryStatus
} from "../persistence/contracts/PackDeliveryRepository";
import { IsAccountEligible } from "../security/accountEligibility";
import { IsPlatinumCatalogId, PLATINUM_AGGREGATE_ID } from "../platinumWallet";
import { GRANT_BALANCE_CEILING, GrantError, MAX_GRANT_LINE_AMOUNT } from "./operatorGrants";

// [2026-10-27] Item packs:
//   - a pack is a named list of currencies and stackable items the operator keeps on the operations policy (grantPacks);
//   - a delivery queues a pack (or a staff member's own lines) for one account (persistence/contracts/PackDeliveryRepository.ts) and is
//     written to it once, through the operator grants' inventory transaction with the delivery's own transaction id (so a retry or a
//     second trigger never pays twice), at a moment the game holds no inventory of that character: right after its character is
//     created (a new or wiped account's first sign-in), or when its launcher asks for a game ticket (Play);
//   - the starter pack (starterPack: on/off and which pack) is queued for an account when its first character is created, once per
//     account (deliveryId starter:<userId>); after a fresh start once per account and run (starter:<runId>:<userId>), so a wiped account
//     gets it again with its new character, whether or not it had it before the wipe;
// [2026-10-27] Gear (crafted weapons, armour and lanterns of services/gearCatalog.ts) is a line too, one of
// each: given as a new instance with no item data (as the starter gear), never a second copy of a piece the character already holds.

export const GRANT_PACKS_MAX = 50;
export const GRANT_PACK_LINES_MAX = 50;
export const COMPENSATION_TIERS_MAX = 10;
export const PACK_KITS_MAX = 20;
const KIT_ID = /^kit-[a-z0-9-]{1,40}$/;
const PACK_ID = /^pack-[a-z0-9-]{1,40}$/;
const CATALOG_ID = /^[A-Za-z0-9_.-]{1,96}$/;
const CONTROL = /[\u0000-\u001f\u007f]/g;

export interface GrantPackLine {
    catalogId: string;
    amount: number;
    /** The item's name as the manager showed it (display only; the id is what is given). */
    name?: string;
}

export interface GrantPack {
    id: string;
    name: string;
    lines: GrantPackLine[];
}

/** Whether new characters get a pack, and which. */
export interface StarterPackSetting {
    enabled: boolean;
    packId?: string;
    /**
     * [2026-10-30] The
     * pack an account with the tester role gets instead of packId. Absent: testers get packId too.
     */
    testerPackId?: string;
}

/**
 * [2026-11-01] A one-time kit: while it is on, every account (those created later too) is given its pack once, at its next Play or first
 * character (delivery kit:<id>:<userId>, so once per account whatever happens). Switching it off or deleting it cancels the deliveries
 * still waiting; the ones given stay given. Several kits can be on at once.
 */
export interface PackKit {
    id: string;
    name: string;
    packId: string;
    enabled: boolean;
}

/** A fresh start's compensation: an account with at least `minHours` of play gets `packId` (the highest tier it reaches). */
export interface CompensationTier {
    minHours: number;
    packId: string;
}

type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

function CleanName(value: unknown): string {
    return typeof value === "string" ? value.replace(CONTROL, " ").trim().slice(0, 40) : "";
}

/**
 * The pack list's shape, and, with `storagePolicy`, that each line is a stackable item the game knows within its ceiling (at save time;
 * a stored list is read back with the shape check only). Names are unique ignoring case; one Platinum line per pack.
 */
export function CheckGrantPacks(value: unknown, storagePolicy?: (catalogId: string) => InventoryStoragePolicyEntry | undefined,
    gearItem?: (catalogId: string) => unknown): Checked<GrantPack[]> {
    if (!Array.isArray(value)) return { ok: false, error: "packs must be a list." };
    if (value.length > GRANT_PACKS_MAX) return { ok: false, error: `At most ${GRANT_PACKS_MAX} packs.` };
    const Ids = new Set<string>();
    const Names = new Set<string>();
    const Packs: GrantPack[] = [];
    for (const raw of value as any[]) {
        const Id = raw?.id;
        if (typeof Id !== "string" || !PACK_ID.test(Id)) return { ok: false, error: "A pack id is not valid (pack-<letters, digits or ->)." };
        if (Ids.has(Id)) return { ok: false, error: `The pack id ${Id} is used twice.` };
        Ids.add(Id);
        const Name = CleanName(raw?.name);
        if (Name.length === 0) return { ok: false, error: "Give every pack a name (1 to 40 characters)." };
        if (Names.has(Name.toLowerCase())) return { ok: false, error: `Two packs are named "${Name}".` };
        Names.add(Name.toLowerCase());
        const Lines = raw?.lines;
        if (!Array.isArray(Lines) || Lines.length === 0 || Lines.length > GRANT_PACK_LINES_MAX) {
            return { ok: false, error: `"${Name}" must hold 1 to ${GRANT_PACK_LINES_MAX} lines.` };
        }
        const Seen = new Set<string>();
        const Out: GrantPackLine[] = [];
        for (const line of Lines as any[]) {
            const CatalogId = line?.catalogId;
            const Amount = line?.amount;
            if (typeof CatalogId !== "string" || !CATALOG_ID.test(CatalogId)) return { ok: false, error: `"${Name}": an item id is not valid.` };
            if (Seen.has(CatalogId)) return { ok: false, error: `"${Name}": ${CatalogId} is listed twice.` };
            Seen.add(CatalogId);
            if (CatalogId === PLATINUM_AGGREGATE_ID) return { ok: false, error: `"${Name}": use a Platinum bucket (CURRENCY_PLATINUM_CS), not the total.` };
            let Max = MAX_GRANT_LINE_AMOUNT;
            if (storagePolicy !== undefined) {
                const Policy = storagePolicy(CatalogId);
                if (Policy?.storage !== "stacked" && gearItem?.(CatalogId) !== undefined) {
                    Max = 1;   // a piece of gear, one of each
                } else if (Policy === undefined) {
                    return { ok: false, error: `"${Name}": ${CatalogId} is not known to the game.` };
                } else if (Policy.storage !== "stacked") {
                    return { ok: false, error: `"${Name}": ${CatalogId} is not stackable and not in the gear list.` };
                } else {
                    Max = Math.min(Max, Policy.maxQuantity > 0 ? Math.min(Policy.maxQuantity, GRANT_BALANCE_CEILING) : GRANT_BALANCE_CEILING);
                }
            }
            if (!Number.isSafeInteger(Amount) || Amount < 1 || Amount > Max) return { ok: false, error: `"${Name}": ${CatalogId} is a whole number from 1 to ${Max}.` };
            const Label = typeof line?.name === "string" ? line.name.replace(CONTROL, " ").trim().slice(0, 80) : "";
            Out.push({ catalogId: CatalogId, amount: Amount, ...(Label !== "" ? { name: Label } : {}) });
        }
        if (Out.filter((line) => IsPlatinumCatalogId(line.catalogId)).length > 1) return { ok: false, error: `"${Name}": put Platinum in one line.` };
        Packs.push({ id: Id, name: Name, lines: Out });
    }
    return { ok: true, value: Packs };
}

/** On needs a pack that exists; off may keep its pack. */
export function CheckStarterPack(value: unknown, packs: readonly GrantPack[]): Checked<StarterPackSetting> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "The starter pack setting must be an object." };
    const Raw = value as Record<string, unknown>;
    if (typeof Raw.enabled !== "boolean") return { ok: false, error: "enabled must be true or false." };
    const PackId = Raw.packId === undefined || Raw.packId === null || Raw.packId === "" ? undefined : Raw.packId;
    if (PackId !== undefined && (typeof PackId !== "string" || !packs.some((pack) => pack.id === PackId))) return { ok: false, error: "The starter pack is not in the pack list." };
    if (Raw.enabled && PackId === undefined) return { ok: false, error: "Choose the pack new characters get." };
    const TesterPackId = Raw.testerPackId === undefined || Raw.testerPackId === null || Raw.testerPackId === "" ? undefined : Raw.testerPackId;
    if (TesterPackId !== undefined && (typeof TesterPackId !== "string" || !packs.some((pack) => pack.id === TesterPackId))) {
        return { ok: false, error: "The testers' starter pack is not in the pack list." };
    }
    return { ok: true, value: { enabled: Raw.enabled, ...(PackId !== undefined ? { packId: PackId as string } : {}),
        ...(TesterPackId !== undefined ? { testerPackId: TesterPackId as string } : {}) } };
}

/** [2026-11-01] The kits: unique ids (kit-...) and names, each naming a pack in the list, at most PACK_KITS_MAX. */
export function CheckPackKits(value: unknown, packs: readonly GrantPack[]): Checked<PackKit[]> {
    if (!Array.isArray(value)) return { ok: false, error: "kits must be a list." };
    if (value.length > PACK_KITS_MAX) return { ok: false, error: `At most ${PACK_KITS_MAX} kits.` };
    const Out: PackKit[] = [];
    for (const raw of value as any[]) {
        if (typeof raw?.id !== "string" || !KIT_ID.test(raw.id)) return { ok: false, error: "A kit's id is kit- and lower-case letters, digits or hyphens." };
        const Name = CleanName(raw?.name);
        if (Name.length === 0) return { ok: false, error: "Every kit needs a name." };
        if (typeof raw?.packId !== "string" || !packs.some((pack) => pack.id === raw.packId)) return { ok: false, error: `The kit "${Name}" names a pack that is not in the list.` };
        if (typeof raw?.enabled !== "boolean") return { ok: false, error: `The kit "${Name}": enabled must be true or false.` };
        if (Out.some((kit) => kit.id === raw.id)) return { ok: false, error: `Two kits have the id ${raw.id}.` };
        if (Out.some((kit) => kit.name.toLowerCase() === Name.toLowerCase())) return { ok: false, error: `Two kits are named "${Name}".` };
        Out.push({ id: raw.id, name: Name, packId: raw.packId, enabled: raw.enabled });
    }
    return { ok: true, value: Out };
}

/** [2026-11-01] The kits whose waiting deliveries a save cancels: those switched off and those deleted (ids). */
export function KitsStopped(before: readonly PackKit[], after: readonly PackKit[]): string[] {
    return before.filter((kit) => kit.enabled && !after.some((next) => next.id === kit.id && next.enabled)).map((kit) => kit.id);
}

/** Distinct minimum hours (0 to 10 000), each naming a pack in the list; sorted by hours. */
export function CheckCompensationTiers(value: unknown, packs: readonly GrantPack[]): Checked<CompensationTier[]> {
    if (!Array.isArray(value)) return { ok: false, error: "tiers must be a list." };
    if (value.length > COMPENSATION_TIERS_MAX) return { ok: false, error: `At most ${COMPENSATION_TIERS_MAX} tiers.` };
    const Out: CompensationTier[] = [];
    for (const raw of value as any[]) {
        const Hours = raw?.minHours;
        if (typeof Hours !== "number" || !Number.isFinite(Hours) || Hours < 0 || Hours > 10_000) return { ok: false, error: "A tier's hours are a number from 0 to 10000." };
        if (typeof raw?.packId !== "string" || !packs.some((pack) => pack.id === raw.packId)) return { ok: false, error: "A tier names a pack that is not in the list." };
        if (Out.some((tier) => tier.minHours === Hours)) return { ok: false, error: `Two tiers start at ${Hours} hours.` };
        Out.push({ minHours: Math.round(Hours * 100) / 100, packId: raw.packId });
    }
    return { ok: true, value: Out.sort((a, b) => a.minHours - b.minHours) };
}

/** The pack of the highest tier the hours reach, or undefined below every tier. */
export function TierPackFor(hours: number, tiers: readonly CompensationTier[]): string | undefined {
    let Pack: string | undefined;
    for (const tier of [...tiers].sort((a, b) => a.minHours - b.minHours)) if (hours >= tier.minHours) Pack = tier.packId;
    return Pack;
}

/** The transaction id of a delivery in the inventory ledger: the same delivery always writes under the same id. */
export function PackTransactionId(deliveryId: string): string {
    return `pkd-${crypto.createHash("sha256").update(`pack-delivery:${deliveryId}`).digest("hex").slice(0, 32)}`;
}

/** [2026-10-28] What one give did: accounts asked, deliveries queued now or by an earlier identical give, and where each one stands. */
export interface PackGiveSummary {
    accounts: number;
    queued: number;
    alreadyQueued: number;
    granted: number;
    pending: number;
    failed: number;
    cancelled: number;
    /** [2026-10-31] Out of the game, still being given after the answer (the give's time budget ran out first). */
    givingNow: number;
}

export class PackDeliveryError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
    }
}

export interface PackDeliveryDeps {
    repo(): PackDeliveryRepository;
    nowMs(): number;
    /** The packs and the starter setting in force (the operations policy), and the last fresh start's run id. */
    packsInForce(): Promise<{ packs: GrantPack[]; starter?: StarterPackSetting; freshStartRunId?: string; kits?: PackKit[] }>;
    grantsStopped(): Promise<boolean>;
    findAccount(userId: string): Promise<LauncherAccountRecord | undefined>;
    findCharacterId(userId: string): Promise<string | undefined>;
    storagePolicy(catalogId: string): InventoryStoragePolicyEntry | undefined;
    /** [2026-10-27] Whether an id is giveable gear (services/gearCatalog.ts). */
    gearItem(catalogId: string): unknown;
    /** [2026-10-27] The catalog ids of the instanced items the character holds. */
    ownedInstanced(userId: string, characterId: string): Promise<Set<string>>;
    newInstanceId(): string;
    readBalances(userId: string, characterId: string, catalogIds: string[]): Promise<Map<string, number>>;
    transact(input: { userId: string; characterId: string; transactionId: string; adds: Array<{ catalogId: string; quantity: number }>;
        removes: Array<{ catalogId: string; quantity: number }>; note: Record<string, unknown>;
        instanced?: Array<{ catalogId: string; instanceId: string; itemData: null; updateVersion: number }> }): Promise<void>;
    findLedgerRow(userId: string, characterId: string, transactionId: string): Promise<Record<string, any> | undefined>;
    /** [2026-10-30] A delivery wrote something to this account: its game owes the player a line saying so (services/packNotices.ts). */
    noticeOwed?(userId: string): void;
}

export class PackDeliveries {
    private readonly delivering = new Set<string>();
    /** [2026-10-31] The last give's payments still running after its answer (tests wait for it). */
    background: Promise<void> = Promise.resolve();

    constructor(private readonly deps: PackDeliveryDeps) {}

    private iso(): string {
        return new Date(this.deps.nowMs()).toISOString();
    }

    /**
     * Queues a pack (or a staff member's own lines, named) for an account. A given deliveryId is queued once (false when it exists).
     * Nothing is written to the player here.
     */
    async queue(input: { userId: string; source: PackDeliverySource; pack?: GrantPack; lines?: PackDeliveryLine[]; name?: string; reason: string;
        actor: string; deliveryId?: string; runId?: string }): Promise<{ delivery: PackDeliveryRecord; queued: boolean }> {
        const Lines = input.pack?.lines ?? input.lines ?? [];
        if (Lines.length === 0) throw new PackDeliveryError(400, "PACK_EMPTY", "Nothing to deliver.");
        const Now = this.iso();
        const Record: PackDeliveryRecord = {
            deliveryId: input.deliveryId ?? `pd-${crypto.randomBytes(12).toString("hex")}`,
            userId: input.userId,
            source: input.source,
            ...(input.pack !== undefined ? { packId: input.pack.id } : {}),
            packName: input.pack?.name ?? (CleanName(input.name) || "Items"),
            lines: Lines.map((line) => ({ catalogId: line.catalogId, amount: line.amount, ...(line.name !== undefined ? { name: line.name } : {}) })),
            reason: input.reason,
            queuedAt: Now,
            queuedBy: input.actor,
            status: "pending",
            attempts: 0,
            updatedAt: Now,
            ...(input.runId !== undefined ? { runId: input.runId } : {}),
        };
        const Queued = await this.deps.repo().insertIfAbsent(Record);
        return { delivery: Queued ? Record : ((await this.deps.repo().find(Record.deliveryId)) ?? Record), queued: Queued };
    }

    /**
     * A character was just created: queues the starter pack once per account (when it is on), then pays everything pending. Never
     * throws.
     */
    async onCharacterCreated(userId: string): Promise<void> {
        try {
            const { packs, starter, freshStartRunId } = await this.deps.packsInForce();
            // [2026-10-30] A tester gets the testers' pack when one is set.
            const Tester = starter?.enabled === true && starter.testerPackId !== undefined
                && ((await this.deps.findAccount(userId))?.roles ?? []).includes("tester");
            const StarterId = Tester ? starter!.testerPackId : starter?.packId;
            const Pack = starter?.enabled === true ? packs.find((pack) => pack.id === StarterId) : undefined;
            if (Pack !== undefined) {
                // [2026-10-31] Once per account and fresh start: a wiped account's new character gets the kit
                // again (the wipe took the first one). The run id also lets a restore of that run cancel it while it waits.
                const { queued } = await this.queue({ userId, source: "starter", pack: Pack, reason: "Starter pack (first character)", actor: "system:starter",
                    ...(freshStartRunId !== undefined ? { deliveryId: `starter:${freshStartRunId}:${userId}`, runId: freshStartRunId } : { deliveryId: `starter:${userId}` }) });
                if (queued) logger.info(`[Packs] starter pack "${Pack.name}" queued for ${userId}`);
            }
        } catch (error) {
            logger.error(`[Packs] starter pack for ${userId} not queued: ${error instanceof Error ? error.message : String(error)}`);
        }
        await this.queueKitsFor(userId);
        await this.deliverPendingFor(userId);
    }

    /**
     * [2026-11-01] Queues every kit that is on for the account, once per kit and account (kit:<kitId>:<userId>; runId kit:<kitId>, so
     * switching the kit off cancels what still waits). Called at Play and at the first character, before the pending packs are paid.
     * Never throws.
     */
    async queueKitsFor(userId: string): Promise<void> {
        try {
            const { packs, kits } = await this.deps.packsInForce();
            for (const kit of kits ?? []) {
                if (!kit.enabled) continue;
                const Pack = packs.find((pack) => pack.id === kit.packId);
                if (Pack === undefined) continue;
                const { queued } = await this.queue({ userId, source: "kit", pack: Pack, reason: `Kit: ${kit.name}`, actor: "system:kit",
                    deliveryId: `kit:${kit.id}:${userId}`, runId: `kit:${kit.id}` });
                if (queued) logger.info(`[Packs] kit "${kit.name}" (${kit.id}) queued for ${userId}`);
            }
        } catch (error) {
            logger.error(`[Packs] kits for ${userId} not queued: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /** [2026-11-01] A kit was switched off or deleted: cancels its deliveries that still wait. Never throws; the number cancelled. */
    async cancelKit(kitId: string, actor: string): Promise<number> {
        let Cancelled = 0;
        try {
            for (;;) {
                const Waiting = await this.deps.repo().list({ runId: `kit:${kitId}`, status: "pending", limit: 200 });
                if (Waiting.length === 0) break;
                let Moved = 0;
                for (const delivery of Waiting) {
                    try {
                        await this.cancel(delivery.deliveryId, actor);
                        Cancelled += 1;
                        Moved += 1;
                    } catch {
                        // given or changed meanwhile: left as it is
                    }
                }
                if (Moved === 0) break;
            }
        } catch (error) {
            logger.error(`[Packs] kit ${kitId}: waiting deliveries not cancelled: ${error instanceof Error ? error.message : String(error)}`);
        }
        return Cancelled;
    }

    /** Pays the account's pending deliveries (oldest first). Never throws. */
    async deliverPendingFor(userId: string): Promise<PackDeliveryRecord[]> {
        try {
            const Pending = (await this.deps.repo().list({ userId, status: "pending", limit: 50 })).reverse();
            const Out: PackDeliveryRecord[] = [];
            for (const delivery of Pending) Out.push(await this.deliver(delivery));
            return Out;
        } catch (error) {
            logger.error(`[Packs] pending packs of ${userId} failed: ${error instanceof Error ? error.message : String(error)}`);
            return [];
        }
    }

    /**
     * [2026-10-28] One pack for many accounts (the Packs page's Give): one delivery per account
     * with the id give:<giveId>:<userId>, so a repeated give (a double click, a retry) queues nothing twice. An account `payNow` names
     * (out of the game) is paid at once when it has a character; every other one waits for its next Play or first character.
     * [2026-10-31] One rule for every give: within `budgetMs` the
     * accounts are paid during the request; past it the rest out of the game are paid right after the answer (givingNow), each one
     * checked again just before (a player who started playing meanwhile gets it at the next Play).
     */
    async giveToMany(input: { pack: GrantPack; userIds: readonly string[]; giveId: string; reason: string; actor: string;
        payNow: (userId: string) => boolean; budgetMs?: number }): Promise<PackGiveSummary> {
        const Summary: PackGiveSummary = { accounts: input.userIds.length, queued: 0, alreadyQueued: 0, granted: 0, pending: 0, failed: 0, cancelled: 0, givingNow: 0 };
        const Deadline = input.budgetMs === undefined ? Infinity : this.deps.nowMs() + input.budgetMs;
        const Later: string[] = [];
        for (const userId of input.userIds) {
            const { delivery, queued } = await this.queue({ userId, source: "staff", pack: input.pack, reason: input.reason, actor: input.actor,
                deliveryId: `give:${input.giveId}:${userId}`, runId: `give:${input.giveId}` });
            if (queued) Summary.queued += 1;
            else Summary.alreadyQueued += 1;
            let After = delivery;
            if (delivery.status === "pending" && input.payNow(userId)) {
                if (this.deps.nowMs() > Deadline) {
                    Later.push(userId);
                    Summary.givingNow += 1;
                    continue;
                }
                After = (await this.deliverPendingFor(userId)).find((entry) => entry.deliveryId === delivery.deliveryId) ?? delivery;
            }
            Summary[After.status] += 1;
        }
        if (Later.length > 0) this.background = this.payInBackground(Later, input.payNow);
        return Summary;
    }

    /** [2026-10-31] The rest of a give, after its answer: each account still out of the game is paid now. Never throws. */
    private async payInBackground(userIds: readonly string[], payNow: (userId: string) => boolean): Promise<void> {
        let Paid = 0;
        for (const userId of userIds) {
            if (!payNow(userId)) continue;   // in a game now: paid at its next Play
            await this.deliverPendingFor(userId);
            Paid += 1;
        }
        logger.info(`[Packs] give finished after its answer: ${Paid} of ${userIds.length} account(s) paid`);
    }

    /** The operator tries a pending or failed delivery again. */
    async retry(deliveryId: string): Promise<PackDeliveryRecord> {
        const Delivery = await this.deps.repo().find(deliveryId);
        if (Delivery === undefined) throw new PackDeliveryError(404, "DELIVERY_NOT_FOUND", "No such delivery.");
        if (Delivery.status === "granted" || Delivery.status === "cancelled") return Delivery;
        if (Delivery.status === "failed") {
            await this.deps.repo().update(deliveryId, "failed", { status: "pending", attempts: Delivery.attempts, updatedAt: this.iso(), note: "Tried again by the operator." });
        }
        return this.deliver((await this.deps.repo().find(deliveryId)) ?? Delivery);
    }

    /** [2026-10-30] A fresh start wiped the account: the lines its game was still owed would name items it no longer has. */
    async clearNoticeOwed(userId: string): Promise<number> {
        return this.deps.repo().clearNoticeOwed(userId);
    }

    /** Takes a delivery off the queue before it is paid. */
    async cancel(deliveryId: string, actor: string): Promise<PackDeliveryRecord> {
        const Delivery = await this.deps.repo().find(deliveryId);
        if (Delivery === undefined) throw new PackDeliveryError(404, "DELIVERY_NOT_FOUND", "No such delivery.");
        if (Delivery.status === "granted") throw new PackDeliveryError(409, "DELIVERY_GRANTED", "That pack was already given.");
        if (Delivery.status !== "cancelled") {
            const Moved = await this.deps.repo().update(deliveryId, Delivery.status, { status: "cancelled", attempts: Delivery.attempts, updatedAt: this.iso(),
                note: `Cancelled by ${actor}.` });
            if (!Moved) throw new PackDeliveryError(409, "DELIVERY_MOVED", "The delivery changed meanwhile; reload.");
        }
        return (await this.deps.repo().find(deliveryId)) ?? Delivery;
    }

    private async deliver(delivery: PackDeliveryRecord): Promise<PackDeliveryRecord> {
        if (delivery.status !== "pending" || this.delivering.has(delivery.deliveryId)) return delivery;
        this.delivering.add(delivery.deliveryId);
        try {
            const Outcome = await this.tryDeliver(delivery);
            if (Outcome.status === "pending" && Outcome.note === delivery.note) return delivery;   // still waiting for the same reason
            // [2026-10-30] A delivery that gave something owes the player a line in their game (not one that gave nothing).
            const Next = { status: Outcome.status, attempts: delivery.attempts + (Outcome.status === "pending" ? 0 : 1), updatedAt: this.iso(),
                ...(Outcome.note !== undefined ? { note: Outcome.note } : {}), ...(Outcome.status === "granted" ? { grantedAt: this.iso() } : {}),
                ...(Outcome.given === true ? { noticeOwed: true } : {}) };
            const Written = await this.deps.repo().update(delivery.deliveryId, "pending", Next);
            if (Written && Outcome.given === true) this.deps.noticeOwed?.(delivery.userId);
            logger.info(`[Packs] ${delivery.deliveryId} "${delivery.packName}" to ${delivery.userId}: pending->${Outcome.status}`
                + `${Written ? "" : " (already moved)"}${Outcome.note !== undefined ? `: ${Outcome.note}` : ""}`);
            return (await this.deps.repo().find(delivery.deliveryId)) ?? { ...delivery, ...Next };
        } finally {
            this.delivering.delete(delivery.deliveryId);
        }
    }

    private async tryDeliver(delivery: PackDeliveryRecord): Promise<{ status: PackDeliveryStatus; note?: string; given?: boolean }> {
        if (await this.deps.grantsStopped()) return { status: "pending", note: "Grants are stopped by the emergency switch." };
        const Account = await this.deps.findAccount(delivery.userId);
        if (Account === undefined) return { status: "failed", note: "The account no longer exists." };
        if (!IsAccountEligible(Account) || Account.deletion !== undefined) return { status: "pending", note: "The account may not receive items now (not allowed, disabled or leaving)." };
        const CharacterId = await this.deps.findCharacterId(delivery.userId);
        if (CharacterId === undefined) return { status: "pending", note: "No character yet: given at the first sign-in." };
        const TransactionId = PackTransactionId(delivery.deliveryId);
        if ((await this.deps.findLedgerRow(delivery.userId, CharacterId, TransactionId))?.status === "completed") return { status: "granted", given: true };
        const GearLines = delivery.lines.filter((line) => this.deps.storagePolicy(line.catalogId)?.storage !== "stacked" && this.deps.gearItem(line.catalogId) !== undefined);
        const StackedLines = delivery.lines.filter((line) => !GearLines.includes(line));
        const Balances = await this.deps.readBalances(delivery.userId, CharacterId, StackedLines.map((line) => line.catalogId));
        const Adds: Array<{ catalogId: string; quantity: number }> = [];
        const Trimmed: string[] = [];
        // [2026-10-27] Gear: one new instance per piece the character does not hold yet.
        const Owned = GearLines.length > 0 ? await this.deps.ownedInstanced(delivery.userId, CharacterId) : new Set<string>();
        const Instanced = GearLines.filter((line) => !Owned.has(line.catalogId))
            .map((line) => ({ catalogId: line.catalogId, instanceId: this.deps.newInstanceId(), itemData: null, updateVersion: 0 }));
        const Held = GearLines.filter((line) => Owned.has(line.catalogId)).map((line) => line.name ?? line.catalogId);
        for (const line of StackedLines) {
            const Policy = this.deps.storagePolicy(line.catalogId);
            if (Policy === undefined || Policy.storage !== "stacked") return { status: "failed", note: `${line.catalogId} can no longer be given.` };
            const Ceiling = Policy.maxQuantity > 0 ? Math.min(Policy.maxQuantity, GRANT_BALANCE_CEILING) : GRANT_BALANCE_CEILING;
            // [2026-10-27] A pack never fails on a full stack: it gives what fits and says so.
            const Fits = Math.max(0, Math.min(line.amount, Ceiling - (Balances.get(line.catalogId) ?? 0)));
            if (Fits < line.amount) Trimmed.push(`${line.catalogId} ${Fits} of ${line.amount}`);
            if (Fits > 0) Adds.push({ catalogId: line.catalogId, quantity: Fits });
        }
        const Notes = [...(Trimmed.length > 0 ? [`Trimmed to the game's ceiling: ${Trimmed.join(", ")}`] : []),
            ...(Held.length > 0 ? [`Already held, not given again: ${Held.join(", ")}`] : [])];
        const Note = Notes.length > 0 ? Notes.join(". ").slice(0, 300) : undefined;
        if (Adds.length === 0 && Instanced.length === 0) return { status: "granted", note: Note ?? "Nothing to add." };
        try {
            await this.deps.transact({
                userId: delivery.userId, characterId: CharacterId, transactionId: TransactionId, adds: Adds, removes: [],
                ...(Instanced.length > 0 ? { instanced: Instanced } : {}),
                note: { packDelivery: { deliveryId: delivery.deliveryId, source: delivery.source, packId: delivery.packId, packName: delivery.packName,
                    queuedBy: delivery.queuedBy, reason: delivery.reason, ...(delivery.runId !== undefined ? { runId: delivery.runId } : {}) } },
            });
            return { status: "granted", given: true, ...(Note !== undefined ? { note: Note } : {}) };
        } catch (error) {
            if (error instanceof GrantError && error.code === "GRANTS_STOPPED") return { status: "pending", note: "Grants are stopped by the emergency switch." };
            return { status: "failed", note: error instanceof Error ? error.message.slice(0, 300) : "The pack could not be written." };
        }
    }
}
