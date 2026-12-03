/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import crypto from "node:crypto";
import type { InventoryStoragePolicyEntry } from "../inventoryStoragePolicy";
import type { LauncherAccountRecord } from "../persistence/contracts/LauncherAccountRepository";
import { IsAccountEligible } from "../security/accountEligibility";
import { IsPlatinumCatalogId, PLATINUM_AGGREGATE_ID } from "../platinumWallet";

// [2026-10-18] Operator item grants: preview -> apply (-> revert), reached only through the admin API. A grant credits currencies and
// stackable items through the same inventory transaction and ledger as every other credit (economy source OPERATOR). What may be
// granted beyond the checks here (which items, how much a non-admin may ask for) is decided by the caller; this module enforces what
// the game itself accepts and the safety rules:
//   - the grant emergency stop (operations policy grantsStopped) refuses every step, and apply checks it again inside the write;
//   - the account is eligible, has a linked Discord identity and a character;
//   - every item is known to the storage policy, stackable, and its balance stays within its ceiling after the grant;
//   - apply refuses when a balance moved since the preview, and repeats the first result when it is called again;
//   - a revert removes exactly what the grant added, only while the player still holds it, once.
// [2026-10-21] A line may also remove an amount, or set the balance to an exact amount ("option to remove them or set specific
// amount"): mode "remove" takes away at most what the player holds, mode "set" writes the difference (up or down). The ledger note keeps
// each line's signed change, so a revert takes back what was added and gives back what was removed.

/** The game's currency and stack counts are 32-bit; nothing may be granted past this. */
export const GRANT_BALANCE_CEILING = 2_147_483_647;
/** The largest single line a grant takes. */
export const MAX_GRANT_LINE_AMOUNT = 100_000_000;
/** [2026-10-21] 20 (was 10): every currency in one grant. [2026-10-25] 50: a pasted item list in one grant (the manager's paste box). */
export const MAX_GRANT_LINES = 50;
export const GRANT_PREVIEW_TTL_MS = 10 * 60_000;
const MAX_KEPT_PREVIEWS = 500;
const CATALOG_ID = /^[A-Za-z0-9_]{1,128}$/;
const GRANT_ID = /^og-[0-9a-f]{40}$/;

export type GrantErrorCode =
    | "GRANTS_STOPPED" | "TARGET_NOT_FOUND" | "TARGET_NOT_ELIGIBLE" | "TARGET_NOT_LINKED" | "TARGET_NO_CHARACTER"
    | "ITEM_UNKNOWN" | "ITEM_NOT_ALLOWED" | "OVER_GAME_CEILING" | "PLAYER_ONLINE" | "GRANT_PREVIEW_STALE" | "PREVIEW_EXPIRED"
    | "GRANT_NOT_FOUND" | "GRANT_ALREADY_REVERTED" | "GRANT_NOT_HELD" | "GRANT_BAD_REQUEST" | "GRANT_FAILED"
    | "WEAPON_UNKNOWN" | "LEVEL_OUT_OF_RANGE" | "ALREADY_AT_LEVEL" | "NOT_ENOUGH_TO_REMOVE" | "NOTHING_TO_CHANGE";

/** A refusal with its HTTP status. `extra` holds numbers a caller may show (maxNow), never other accounts' data. */
export class GrantError extends Error {
    constructor(readonly status: number, readonly code: GrantErrorCode, message: string, readonly extra: Record<string, unknown> = {}) {
        super(message);
        this.name = "GrantError";
    }
}

/** [2026-10-21] add (the default) or remove `amount`, or set the balance to `amount`. */
export type GrantMode = "add" | "remove" | "set";

export interface GrantLine {
    catalogId: string;
    amount: number;
    mode: GrantMode;
}

export interface PreviewLine extends GrantLine {
    /** [2026-10-21] The signed change this line writes (after - before); 0 for a set to the current amount. */
    change: number;
    before: number;
    after: number;
    ceiling: number;
}

export interface GrantPreview {
    previewId: string;
    expiresAt: string;
    userId: string;
    displayName: string;
    lines: PreviewLine[];
    online: boolean;
    warnings: string[];
}

export interface GrantResult {
    grantId: string;
    userId: string;
    /** `amount` is the signed change (negative for a removal). */
    lines: Array<{ catalogId: string; amount: number; mode: GrantMode; before: number; after: number }>;
    warnings: string[];
}

export interface RevertResult {
    grantId: string;
    userId: string;
    lines: Array<{ catalogId: string; amount: number; before: number; after: number }>;
}

/** What a grant writes onto its ledger row, so a revert knows exactly what to take back. */
export interface GrantLedgerNote {
    grantId: string;
    actor: string;
    reason: string;
    previewId: string;
    at: string;
    lines: Array<{ catalogId: string; amount: number; before: number }>;
}

/** The reads and writes the grant core needs; production wiring is controllers/adminGrants.ts, tests use fakes. */
export interface OperatorGrantDeps {
    nowMs(): number;
    grantsStopped(): Promise<boolean>;
    findAccount(userId: string): Promise<LauncherAccountRecord | undefined>;
    findCharacterId(userId: string): Promise<string | undefined>;
    isOnline(userId: string): boolean;
    storagePolicy(catalogId: string): InventoryStoragePolicyEntry | undefined;
    /** Current balance per catalog id: wallet currencies, the Platinum total for a Platinum bucket, the stack count of an item. */
    readBalances(userId: string, characterId: string, catalogIds: string[]): Promise<Map<string, number>>;
    /**
     * One inventory transaction (adds or removes, stackable only) under `transactionId`, with `note` stored on its ledger row. The
     * implementation checks the grant stop again inside the transaction and throws GrantError GRANTS_STOPPED when it is on; a removal
     * the player cannot cover throws GrantError GRANT_NOT_HELD.
     */
    transact(input: {
        userId: string; characterId: string; transactionId: string;
        adds: Array<{ catalogId: string; quantity: number }>; removes: Array<{ catalogId: string; quantity: number }>;
        note: Record<string, unknown>;
        /** [2026-10-27] Gear given as new instances (pack deliveries; services/grantPacks.ts). */
        instanced?: Array<{ catalogId: string; instanceId: string; itemData: null; updateVersion: number }>;
    }): Promise<void>;
    /** The completed ledger row of a transaction, or undefined. */
    findLedgerRow(userId: string, characterId: string, transactionId: string): Promise<Record<string, any> | undefined>;
}

interface StoredPreview {
    preview: GrantPreview;
    actor: string;
    reason: string;
    allowOnline: boolean;
    characterId: string;
    expiresAtMs: number;
    applying?: Promise<GrantResult>;
    result?: GrantResult;
}

function hash40(text: string): string {
    return crypto.createHash("sha256").update(text).digest("hex").slice(0, 40);
}

/** The id under which a preview's grant is written; also the grant id a revert names. */
export function GrantIdOf(previewId: string, userId: string): string {
    return `og-${hash40(`grant\0${previewId}\0${userId}`)}`;
}

function revertTransactionIdOf(grantId: string): string {
    return `ogr-${hash40(`revert\0${grantId}`)}`;
}

/** Pure: the lines of a request, checked for shape (not yet against the game's rules). */
export function ParseGrantLines(items: unknown): GrantLine[] {
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_GRANT_LINES) {
        throw new GrantError(400, "GRANT_BAD_REQUEST", `Send 1 to ${MAX_GRANT_LINES} items.`);
    }
    const seen = new Set<string>();
    return items.map((item: any) => {
        const catalogId = item?.catalogId;
        const amount = item?.amount;
        const mode: unknown = item?.mode ?? "add";
        if (typeof catalogId !== "string" || !CATALOG_ID.test(catalogId)) throw new GrantError(400, "ITEM_UNKNOWN", "An item id is not valid.");
        if (mode !== "add" && mode !== "remove" && mode !== "set") throw new GrantError(400, "GRANT_BAD_REQUEST", "A line's mode is add, remove or set.");
        if (mode === "set") {
            if (!Number.isSafeInteger(amount) || amount < 0 || amount > GRANT_BALANCE_CEILING) {
                throw new GrantError(400, "GRANT_BAD_REQUEST", `A set amount is a whole number from 0 to ${GRANT_BALANCE_CEILING}.`);
            }
        } else if (!Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_GRANT_LINE_AMOUNT) {
            throw new GrantError(400, "GRANT_BAD_REQUEST", `Each amount is a whole number from 1 to ${MAX_GRANT_LINE_AMOUNT}.`);
        }
        if (seen.has(catalogId)) throw new GrantError(400, "GRANT_BAD_REQUEST", "Each item may appear once.");
        seen.add(catalogId);
        return { catalogId, amount, mode };
    });
}

/** [2026-10-21] The inventory writes of signed changes: additions to the item, removals (Platinum from the total, as a spend takes it). */
function writesOf(lines: Array<{ catalogId: string; change: number }>): {
    adds: Array<{ catalogId: string; quantity: number }>; removes: Array<{ catalogId: string; quantity: number }>;
} {
    return {
        adds: lines.filter((line) => line.change > 0).map((line) => ({ catalogId: line.catalogId, quantity: line.change })),
        removes: lines.filter((line) => line.change < 0)
            .map((line) => ({ catalogId: IsPlatinumCatalogId(line.catalogId) ? PLATINUM_AGGREGATE_ID : line.catalogId, quantity: -line.change })),
    };
}

export function ParseGrantReason(reason: unknown): string {
    const text = typeof reason === "string" ? reason.replace(/[\r\n\t]/g, " ").trim().slice(0, 500) : "";
    if (text.length < 3) throw new GrantError(400, "GRANT_BAD_REQUEST", "Give a reason of at least 3 characters.");
    return text;
}

/**
 * The account checks every grant step repeats (items and weapons alike): it exists, may play, has a character. [2026-10-19] Owner:
 * no linked Discord is needed; grants come only from the manager's dashboard (owners and dashboard staff).
 */
export async function CheckGrantTarget(deps: Pick<OperatorGrantDeps, "findAccount" | "findCharacterId">, userId: string):
    Promise<{ account: LauncherAccountRecord; characterId: string }> {
    const account = await deps.findAccount(userId);
    if (account === undefined) throw new GrantError(404, "TARGET_NOT_FOUND", "No such account.");
    if (!IsAccountEligible(account) || account.deletion !== undefined) {
        throw new GrantError(409, "TARGET_NOT_ELIGIBLE", "That account may not receive grants (not allowed, disabled, or leaving).");
    }
    const characterId = await deps.findCharacterId(userId);
    if (characterId === undefined) throw new GrantError(409, "TARGET_NO_CHARACTER", "That account has no character yet.");
    return { account, characterId };
}

export class OperatorGrants {
    private readonly previews = new Map<string, StoredPreview>();

    constructor(private readonly deps: OperatorGrantDeps) {}

    private async assertNotStopped(): Promise<void> {
        if (await this.deps.grantsStopped()) throw new GrantError(423, "GRANTS_STOPPED", "Item grants are stopped by the emergency switch.");
    }

    /** The account checks every step repeats (CheckGrantTarget). */
    private target(userId: string): Promise<{ account: LauncherAccountRecord; characterId: string }> {
        return CheckGrantTarget(this.deps, userId);
    }

    /**
     * The game's own rules for each line: known, stackable, one Platinum line at most, within the ceiling after the grant; a removal
     * takes at most what the player holds. At least one line must change something.
     */
    private ruleLines(lines: GrantLine[], balances: Map<string, number>): PreviewLine[] {
        if (lines.filter((line) => IsPlatinumCatalogId(line.catalogId)).length > 1) {
            throw new GrantError(400, "ITEM_NOT_ALLOWED", "Grant Platinum as one line.");
        }
        const ruled = lines.map((line) => {
            if (line.catalogId === PLATINUM_AGGREGATE_ID) throw new GrantError(403, "ITEM_NOT_ALLOWED", "Grant a Platinum bucket, not the total.");
            const policy = this.deps.storagePolicy(line.catalogId);
            if (policy === undefined) throw new GrantError(404, "ITEM_UNKNOWN", "That item is not known to the game.");
            if (policy.storage !== "stacked") throw new GrantError(403, "ITEM_NOT_ALLOWED", "Only currencies and stackable items can be granted.");
            const ceiling = policy.maxQuantity > 0 ? Math.min(policy.maxQuantity, GRANT_BALANCE_CEILING) : GRANT_BALANCE_CEILING;
            const before = balances.get(line.catalogId) ?? 0;
            if (line.mode === "remove" && line.amount > before) {
                throw new GrantError(409, "NOT_ENOUGH_TO_REMOVE", "The player does not hold that many.", { maxNow: before, catalogId: line.catalogId });
            }
            const after = line.mode === "set" ? line.amount : line.mode === "remove" ? before - line.amount : before + line.amount;
            if (after > ceiling) {
                throw new GrantError(409, "OVER_GAME_CEILING", "The game cannot hold that many.",
                    { maxNow: line.mode === "set" ? ceiling : Math.max(0, ceiling - before), ceiling, catalogId: line.catalogId });
            }
            return { ...line, change: after - before, before, after, ceiling };
        });
        if (ruled.every((line) => line.change === 0)) throw new GrantError(409, "NOTHING_TO_CHANGE", "Every balance is already at that amount.");
        return ruled;
    }

    private prune(nowMs: number): void {
        for (const [id, stored] of this.previews) {
            if (stored.expiresAtMs <= nowMs && stored.applying === undefined) this.previews.delete(id);
        }
        while (this.previews.size >= MAX_KEPT_PREVIEWS) {
            const oldest = this.previews.keys().next().value;
            if (oldest === undefined) break;
            this.previews.delete(oldest);
        }
    }

    /** Checks everything and writes nothing. The preview is kept GRANT_PREVIEW_TTL_MS for `actor` only. */
    async preview(input: { userId: string; items: unknown; reason: unknown; actor: string; allowOnline?: boolean }): Promise<GrantPreview> {
        await this.assertNotStopped();
        const lines = ParseGrantLines(input.items);
        const reason = ParseGrantReason(input.reason);
        const { account, characterId } = await this.target(input.userId);
        const balances = await this.deps.readBalances(input.userId, characterId, lines.map((line) => line.catalogId));
        const ruled = this.ruleLines(lines, balances);
        const online = this.deps.isOnline(input.userId);
        const nowMs = this.deps.nowMs();
        this.prune(nowMs);
        const previewId = `gp-${crypto.randomBytes(16).toString("hex")}`;
        const expiresAtMs = nowMs + GRANT_PREVIEW_TTL_MS;
        const preview: GrantPreview = {
            previewId, expiresAt: new Date(expiresAtMs).toISOString(), userId: input.userId, displayName: account.displayName,
            lines: ruled, online, warnings: online ? ["online"] : [],
        };
        this.previews.set(previewId, { preview, actor: input.actor, reason, allowOnline: input.allowOnline === true, characterId, expiresAtMs });
        return preview;
    }

    /** Applies a preview once. A second call (or a concurrent one) answers the first result. */
    async apply(input: { previewId: string; actor: string }): Promise<GrantResult> {
        const stored = this.previews.get(input.previewId);
        if (stored === undefined || stored.actor !== input.actor) throw new GrantError(410, "PREVIEW_EXPIRED", "That preview is gone; preview again.");
        if (stored.result !== undefined) return stored.result;
        if (stored.applying !== undefined) return stored.applying;
        if (stored.expiresAtMs <= this.deps.nowMs()) throw new GrantError(410, "PREVIEW_EXPIRED", "That preview expired; preview again.");
        stored.applying = this.applyOnce(stored);
        try {
            stored.result = await stored.applying;
            return stored.result;
        } finally {
            stored.applying = undefined;
        }
    }

    private async applyOnce(stored: StoredPreview): Promise<GrantResult> {
        const { preview } = stored;
        await this.assertNotStopped();
        const { characterId } = await this.target(preview.userId);
        if (characterId !== stored.characterId) throw new GrantError(409, "GRANT_PREVIEW_STALE", "The account changed since the preview.");
        if (!stored.allowOnline && this.deps.isOnline(preview.userId)) throw new GrantError(409, "PLAYER_ONLINE", "The player is in game right now.");
        const ids = preview.lines.map((line) => line.catalogId);
        const now = await this.deps.readBalances(preview.userId, characterId, ids);
        if (preview.lines.some((line) => (now.get(line.catalogId) ?? 0) !== line.before)) {
            throw new GrantError(409, "GRANT_PREVIEW_STALE", "A balance changed since the preview; preview again.");
        }
        const grantId = GrantIdOf(preview.previewId, preview.userId);
        // [2026-10-21] The note's amount is each line's signed change (a revert reverses it); unchanged lines are not written.
        const changed = preview.lines.filter((line) => line.change !== 0);
        const note: GrantLedgerNote = {
            grantId, actor: stored.actor, reason: stored.reason, previewId: preview.previewId, at: new Date(this.deps.nowMs()).toISOString(),
            lines: changed.map(({ catalogId, change, before }) => ({ catalogId, amount: change, before })),
        };
        await this.deps.transact({ userId: preview.userId, characterId, transactionId: grantId, ...writesOf(changed), note: { operatorGrant: note } });
        const after = await this.deps.readBalances(preview.userId, characterId, ids);
        const lines = preview.lines.map((line) => ({ catalogId: line.catalogId, amount: line.change, mode: line.mode, before: line.before, after: after.get(line.catalogId) ?? 0 }));
        const warnings = lines.some((line, index) => line.after !== preview.lines[index].after) ? ["readback_mismatch"] : [];
        return { grantId, userId: preview.userId, lines, warnings };
    }

    /**
     * Takes back exactly what one grant added, while the player still holds it, once. [2026-10-21] What a grant removed is given back
     * (within the game's ceiling).
     */
    async revert(input: { userId: string; grantId: string; actor: string; reason: unknown }): Promise<RevertResult> {
        await this.assertNotStopped();
        if (!GRANT_ID.test(input.grantId)) throw new GrantError(404, "GRANT_NOT_FOUND", "No grant with that id.");
        const reason = ParseGrantReason(input.reason);
        const account = await this.deps.findAccount(input.userId);
        if (account === undefined) throw new GrantError(404, "TARGET_NOT_FOUND", "No such account.");
        const characterId = await this.deps.findCharacterId(input.userId);
        if (characterId === undefined) throw new GrantError(404, "GRANT_NOT_FOUND", "No grant with that id.");
        const row = await this.deps.findLedgerRow(input.userId, characterId, input.grantId);
        const note = row?.operatorGrant as GrantLedgerNote | undefined;
        if (row === undefined || row.status !== "completed" || note === undefined || note.grantId !== input.grantId || !Array.isArray(note.lines)) {
            throw new GrantError(404, "GRANT_NOT_FOUND", "No grant with that id.");
        }
        const revertId = revertTransactionIdOf(input.grantId);
        if ((await this.deps.findLedgerRow(input.userId, characterId, revertId)) !== undefined) {
            throw new GrantError(409, "GRANT_ALREADY_REVERTED", "That grant was already reverted.");
        }
        const ids = note.lines.map((line) => line.catalogId);
        const before = await this.deps.readBalances(input.userId, characterId, ids);
        for (const line of note.lines) {
            if ((before.get(line.catalogId) ?? 0) < line.amount) throw new GrantError(409, "GRANT_NOT_HELD", "The player no longer holds what that grant added.");
            if (line.amount < 0) {
                const policy = this.deps.storagePolicy(line.catalogId);
                const ceiling = policy !== undefined && policy.maxQuantity > 0 ? Math.min(policy.maxQuantity, GRANT_BALANCE_CEILING) : GRANT_BALANCE_CEILING;
                if ((before.get(line.catalogId) ?? 0) - line.amount > ceiling) {
                    throw new GrantError(409, "OVER_GAME_CEILING", "Giving back what that grant removed would pass the game's ceiling.", { ceiling });
                }
            }
        }
        // A Platinum bucket is taken back from the total, as a spend would, so Platinum spent from that bucket can still be reverted.
        await this.deps.transact({
            userId: input.userId, characterId, transactionId: revertId,
            ...writesOf(note.lines.map((line) => ({ catalogId: line.catalogId, change: -line.amount }))),
            note: { operatorGrantRevert: { grantId: input.grantId, actor: input.actor, reason, at: new Date(this.deps.nowMs()).toISOString() } },
        });
        const after = await this.deps.readBalances(input.userId, characterId, ids);
        return {
            grantId: input.grantId, userId: input.userId,
            lines: note.lines.map((line) => ({ catalogId: line.catalogId, amount: line.amount, before: before.get(line.catalogId) ?? 0, after: after.get(line.catalogId) ?? 0 })),
        };
    }
}
