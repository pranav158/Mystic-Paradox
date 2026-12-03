/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import crypto from "node:crypto";
import { CheckGrantTarget, GrantError, GRANT_PREVIEW_TTL_MS, OperatorGrantDeps, ParseGrantReason } from "./operatorGrants";

// [2026-10-18] Operator weapon levels: preview -> apply, beside item grants and under the same rules (the grant emergency stop,
// an eligible, Discord-linked account with a character, a preview kept for its actor only, a repeat apply answering the first
// result, a stale preview refused). The write is the one the tester tool uses for weapon tracks: XP grants on the track's ledger
// in fixed blocks, then the rank confirm. Decided here:
//   - only a weapon experience track the XP grant endpoint accepts may be changed, and only up to its top regular rank ("max");
//     prestige ranks are never set this way;
//   - a level is never lowered (XP has no way back on the ledger, and a confirmed rank only rises): asking for the current level
//     or a lower one is ALREADY_AT_LEVEL, for every caller;
//   - for the same reason a weapon change cannot be undone.
// [2026-10-20] A level may now be LOWERED, for a tester who was raised to 20 and then earned no weapon XP for Slayer's Path:
// with `lowerLevel` (production), a level below the current one is a "lowers" preview, and applying it writes the track down in one
// guarded write (deps.lowerLevel: progress = the level's XP, both confirmed ranks at most the level; refused while a reforge is
// open or the XP moved). Never while the player is in game, whatever allowOnline says: the game holds the track and would write it
// back. The XP ledger keeps its grants (each stays applied once); no backend reward is tied to a weapon level, so levelling up again
// pays nothing twice. Reforge levels still only rise.
// [2026-10-20] Player level XP (the XP Slayer's Path counts: its nodes unlock at player XP totals). In a hunt the game adds the
// same XP to ExperienceTrack_PlayerLevel with every weapon XP grant (live log: weapon 250 / player 250 / Hunt Pass ~25 per kill), so a
// weapon raised here left the player level, and everything unlocked by it, where it was. Now (deps.playerLevel):
//   - raising a weapon level also adds the same XP to the player level (playerXp, on unless the caller sends false), capped at the
//     player level's top; lowering a weapon takes no player XP back;
//   - kind "player" adds player XP directly: mode xp (an amount), level (up to a level) or max; it only rises.
// The player level's rank is NOT confirmed here: the game confirms it (gameserver-only route) at its next XP check, which runs its own
// level-up and unlocks, as after a hunt.
// [2026-10-19] Reforge levels (set a weapon's reforge count instead of levelling and reforging again and again).
// A weapon's reforge count is the progress of its PrestigeTrack_Weapon_* (one 0-XP requirement, 1 XP per prestige level), so the
// same XP grants raise it, then the prestige rank is confirmed as the game does after a reforge. The weapon's own level is not
// touched. Each reforge pays one Aetherheart; the added levels are marked paid (so they cannot fund Hearts later) and, unless the
// caller says otherwise, the Hearts are added in one ledger transaction. Like a weapon level, a reforge level only rises.

const WEAPON_TRACK = /^ExperienceTrack_Weapon_[A-Za-z]{1,32}$/;
const REFORGE_TRACK = /^PrestigeTrack_Weapon_[A-Za-z]{1,32}$/;
/** No cap in the game data; this bounds a typo. */
export const MAX_REFORGE_LEVEL = 100;

export interface WeaponCurve {
    maxRank: number;
    /** Cumulative XP each regular rank needs. */
    xpForRank(rank: number): number | undefined;
    rankForXp(xp: number): number;
}

export interface WeaponGrantDeps extends Pick<OperatorGrantDeps, "nowMs" | "grantsStopped" | "findAccount" | "findCharacterId" | "isOnline"> {
    /** The track's curve when it is a weapon experience track the XP grant endpoint accepts; undefined otherwise. */
    weaponCurve(progressionId: string): WeaponCurve | undefined;
    readProgress(userId: string, progressionId: string): Promise<number>;
    /** One XP grant on the track's ledger (idempotent by `grantId`). */
    grantXp(userId: string, progressionId: string, amount: number, grantId: string): Promise<void>;
    confirmRank(userId: string, progressionId: string, rank: number): Promise<void>;
    /** The largest single XP grant the ledger accepts. */
    maxXpGrant: number;
    /**
     * [2026-10-20] Lowers a weapon track to `xp` (the start of `rank`): true when written, false when the track no longer holds
     * `expectedXp` or a reforge is open. Without it, a lower level is ALREADY_AT_LEVEL as before.
     */
    lowerLevel?(userId: string, progressionId: string, expectedXp: number, xp: number, rank: number): Promise<boolean>;
    /** [2026-10-20] The player level track (the XP Slayer's Path counts); without it no player XP is added and kind "player" is refused. */
    playerLevel?: { progressionId: string; curve: WeaponCurve };
    /** [2026-10-19] Reforge levels; without it a reforge preview is refused. */
    reforge?: {
        /** A weapon prestige track the XP grant endpoint accepts. */
        isTrack(progressionId: string): boolean;
        /** Marks `levels` new reforge levels paid and, with `hearts`, adds that many Aetherhearts (idempotent by `transactionId`). */
        settle(input: { userId: string; progressionId: string; levels: number; hearts: boolean; transactionId: string }): Promise<{ hearts: number }>;
    };
}

export interface WeaponPreview {
    previewId: string;
    expiresAt: string;
    userId: string;
    displayName: string;
    /** "level" = the weapon's level (ExperienceTrack), "reforge" = its reforge count (PrestigeTrack; level = count), [2026-10-20]
     *  "player" = the player level's XP (ExperienceTrack_PlayerLevel, the XP Slayer's Path counts). */
    kind: "level" | "reforge" | "player";
    progressionId: string;
    /** Reforge only: whether the Aetherhearts of the added reforges are paid. */
    aetherhearts?: boolean;
    /** [2026-10-20] Level only: the level goes DOWN (warnings also say "lowers"). */
    lowers?: boolean;
    /** [2026-10-20] Weapon raise only: the same XP added to the player level, as a hunt adds it (absent when none is added). */
    playerXp?: { amount: number; before: { level: number; xp: number }; after: { level: number; xp: number } };
    before: { level: number; xp: number };
    after: { level: number; xp: number };
    online: boolean;
    warnings: string[];
}

export interface WeaponResult {
    grantId: string;
    userId: string;
    kind: "level" | "reforge" | "player";
    progressionId: string;
    /** Reforge only: the Aetherhearts added. */
    aetherhearts?: number;
    /** [2026-10-20] Weapon raise only: the player XP added with it. */
    playerXp?: { amount: number; after: { level: number; xp: number } };
    before: { level: number; xp: number };
    after: { level: number; xp: number };
}

interface Stored {
    preview: WeaponPreview;
    actor: string;
    reason: string;
    allowOnline: boolean;
    expiresAtMs: number;
    applying?: Promise<WeaponResult>;
    result?: WeaponResult;
}

function hash40(text: string): string {
    return crypto.createHash("sha256").update(text).digest("hex").slice(0, 40);
}

/** The XP grants that take a track from `current` to `target`, in fixed blocks so a repeat uses the same ids and amounts. */
export function PlanWeaponXp(current: number, target: number, maxGrant: number): Array<{ index: number; amount: number }> {
    const steps: Array<{ index: number; amount: number }> = [];
    let start = Math.max(0, Math.floor(current));
    const end = Math.floor(target);
    while (start < end) {
        const index = Math.floor(start / maxGrant);
        const stop = Math.min(end, (index + 1) * maxGrant);
        steps.push({ index, amount: stop - start });
        start = stop;
    }
    return steps;
}

export class WeaponGrants {
    private readonly previews = new Map<string, Stored>();

    constructor(private readonly deps: WeaponGrantDeps) {}

    private async assertNotStopped(): Promise<void> {
        if (await this.deps.grantsStopped()) throw new GrantError(423, "GRANTS_STOPPED", "Item grants are stopped by the emergency switch.");
    }

    private curveOf(progressionId: unknown): { progressionId: string; curve: WeaponCurve } {
        if (typeof progressionId !== "string" || !WEAPON_TRACK.test(progressionId)) throw new GrantError(404, "WEAPON_UNKNOWN", "That is not a weapon track.");
        const curve = this.deps.weaponCurve(progressionId);
        if (curve === undefined) throw new GrantError(404, "WEAPON_UNKNOWN", "That is not a weapon track.");
        return { progressionId, curve };
    }

    private reforgeOf(progressionId: unknown): { progressionId: string; reforge: NonNullable<WeaponGrantDeps["reforge"]> } {
        const reforge = this.deps.reforge;
        if (typeof progressionId !== "string" || !REFORGE_TRACK.test(progressionId) || reforge === undefined || !reforge.isTrack(progressionId)) {
            throw new GrantError(404, "WEAPON_UNKNOWN", "That is not a weapon reforge track.");
        }
        return { progressionId, reforge };
    }

    async preview(input: { userId: string; progressionId: unknown; mode: unknown; level?: unknown; reason: unknown; actor: string; allowOnline?: boolean;
        kind?: unknown; aetherhearts?: unknown; amount?: unknown; playerXp?: unknown }): Promise<WeaponPreview> {
        await this.assertNotStopped();
        if (input.kind === "reforge") return this.previewReforge(input);
        if (input.kind === "player") return this.previewPlayer(input);
        if (input.kind !== undefined && input.kind !== "level") throw new GrantError(400, "GRANT_BAD_REQUEST", "kind is level, reforge or player.");
        const { progressionId, curve } = this.curveOf(input.progressionId);
        let rank: number;
        if (input.mode === "max") rank = curve.maxRank;
        else if (input.mode === "level") {
            if (!Number.isSafeInteger(input.level) || (input.level as number) < 1 || (input.level as number) > curve.maxRank) {
                throw new GrantError(400, "LEVEL_OUT_OF_RANGE", `The level is 1 to ${curve.maxRank}.`, { min: 1, max: curve.maxRank });
            }
            rank = input.level as number;
        } else {
            throw new GrantError(400, "GRANT_BAD_REQUEST", "mode is max or level.");
        }
        const reason = ParseGrantReason(input.reason);
        const { account } = await CheckGrantTarget(this.deps, input.userId);
        const xp = await this.deps.readProgress(input.userId, progressionId);
        const level = curve.rankForXp(xp);
        const targetXp = curve.xpForRank(rank);
        if (targetXp === undefined) throw new GrantError(400, "LEVEL_OUT_OF_RANGE", `The level is 1 to ${curve.maxRank}.`, { min: 1, max: curve.maxRank });
        // [2026-10-20] A level below the current one lowers the weapon (mode level only, and only with lowerLevel).
        const lowers = input.mode === "level" && level > rank && this.deps.lowerLevel !== undefined;
        if (!lowers && xp >= targetXp) throw new GrantError(409, "ALREADY_AT_LEVEL", "That weapon is already at that level or above.");
        const online = this.deps.isOnline(input.userId);
        const nowMs = this.deps.nowMs();
        for (const [id, stored] of this.previews) if (stored.expiresAtMs <= nowMs && stored.applying === undefined) this.previews.delete(id);
        const previewId = `wp-${crypto.randomBytes(16).toString("hex")}`;
        const expiresAtMs = nowMs + GRANT_PREVIEW_TTL_MS;
        // [2026-10-20] A raise adds the same XP to the player level, as a hunt does (not a lowering; the caller may say playerXp: false).
        const playerXp = !lowers && input.playerXp !== false ? await this.pairedPlayerXp(input.userId, targetXp - xp) : undefined;
        const preview: WeaponPreview = {
            previewId, expiresAt: new Date(expiresAtMs).toISOString(), userId: input.userId, displayName: account.displayName, kind: "level", progressionId,
            before: { level, xp }, after: { level: rank, xp: targetXp }, online,
            warnings: [...(lowers ? ["lowers"] : []), ...(online ? ["online"] : [])], ...(lowers ? { lowers: true } : {}),
            ...(playerXp !== undefined ? { playerXp } : {}),
        };
        this.previews.set(previewId, { preview, actor: input.actor, reason, allowOnline: input.allowOnline === true, expiresAtMs });
        return preview;
    }

    /** [2026-10-20] The player XP a weapon raise of `amount` adds: the same amount, at most up to the player level's top. */
    private async pairedPlayerXp(userId: string, amount: number): Promise<WeaponPreview["playerXp"]> {
        const player = this.deps.playerLevel;
        if (player === undefined || amount <= 0) return undefined;
        const top = player.curve.xpForRank(player.curve.maxRank) ?? 0;
        const xp = await this.deps.readProgress(userId, player.progressionId);
        const after = Math.min(top, xp + amount);
        if (after <= xp) return undefined;
        return { amount: after - xp, before: { level: player.curve.rankForXp(xp), xp }, after: { level: player.curve.rankForXp(after), xp: after } };
    }

    /** [2026-10-20] Player level XP: mode xp (an amount), level (up to a level) or max. Only rises; never past the top. */
    private async previewPlayer(input: { userId: string; mode: unknown; level?: unknown; amount?: unknown; reason: unknown; actor: string;
        allowOnline?: boolean }): Promise<WeaponPreview> {
        const player = this.deps.playerLevel;
        if (player === undefined) throw new GrantError(404, "WEAPON_UNKNOWN", "Player level XP is not available here.");
        const { curve, progressionId } = player;
        const top = curve.xpForRank(curve.maxRank) ?? 0;
        const reason = ParseGrantReason(input.reason);
        let wanted: (xp: number) => number;
        if (input.mode === "xp") {
            if (!Number.isSafeInteger(input.amount) || (input.amount as number) < 1 || (input.amount as number) > top) {
                throw new GrantError(400, "LEVEL_OUT_OF_RANGE", `The XP is 1 to ${top}.`, { min: 1, max: top });
            }
            wanted = (xp) => Math.min(top, xp + (input.amount as number));
        } else if (input.mode === "level") {
            if (!Number.isSafeInteger(input.level) || (input.level as number) < 1 || (input.level as number) > curve.maxRank) {
                throw new GrantError(400, "LEVEL_OUT_OF_RANGE", `The level is 1 to ${curve.maxRank}.`, { min: 1, max: curve.maxRank });
            }
            const levelXp = curve.xpForRank(input.level as number) ?? 0;
            wanted = () => levelXp;
        } else if (input.mode === "max") {
            wanted = () => top;
        } else {
            throw new GrantError(400, "GRANT_BAD_REQUEST", "mode is xp, level or max.");
        }
        const { account } = await CheckGrantTarget(this.deps, input.userId);
        const xp = await this.deps.readProgress(input.userId, progressionId);
        const targetXp = wanted(xp);
        if (targetXp <= xp) throw new GrantError(409, "ALREADY_AT_LEVEL", "The player level is already there (or full).");
        const online = this.deps.isOnline(input.userId);
        const nowMs = this.deps.nowMs();
        for (const [id, stored] of this.previews) if (stored.expiresAtMs <= nowMs && stored.applying === undefined) this.previews.delete(id);
        const previewId = `wp-${crypto.randomBytes(16).toString("hex")}`;
        const expiresAtMs = nowMs + GRANT_PREVIEW_TTL_MS;
        const preview: WeaponPreview = {
            previewId, expiresAt: new Date(expiresAtMs).toISOString(), userId: input.userId, displayName: account.displayName, kind: "player", progressionId,
            before: { level: curve.rankForXp(xp), xp }, after: { level: curve.rankForXp(targetXp), xp: targetXp }, online, warnings: online ? ["online"] : [],
        };
        this.previews.set(previewId, { preview, actor: input.actor, reason, allowOnline: input.allowOnline === true, expiresAtMs });
        return preview;
    }

    /** A reforge count: 1 to MAX_REFORGE_LEVEL, above the current one (the count is the track's progress). */
    private async previewReforge(input: { userId: string; progressionId: unknown; mode: unknown; level?: unknown; reason: unknown; actor: string;
        allowOnline?: boolean; aetherhearts?: unknown }): Promise<WeaponPreview> {
        const { progressionId } = this.reforgeOf(input.progressionId);
        if (input.mode !== "level") throw new GrantError(400, "GRANT_BAD_REQUEST", "A reforge level is set with mode level.");
        if (!Number.isSafeInteger(input.level) || (input.level as number) < 1 || (input.level as number) > MAX_REFORGE_LEVEL) {
            throw new GrantError(400, "LEVEL_OUT_OF_RANGE", `The reforge level is 1 to ${MAX_REFORGE_LEVEL}.`, { min: 1, max: MAX_REFORGE_LEVEL });
        }
        const target = input.level as number;
        const reason = ParseGrantReason(input.reason);
        const { account } = await CheckGrantTarget(this.deps, input.userId);
        const count = Math.max(0, Math.floor(await this.deps.readProgress(input.userId, progressionId)));
        if (count >= target) throw new GrantError(409, "ALREADY_AT_LEVEL", "That weapon is already at that reforge level or above.");
        const online = this.deps.isOnline(input.userId);
        const nowMs = this.deps.nowMs();
        for (const [id, stored] of this.previews) if (stored.expiresAtMs <= nowMs && stored.applying === undefined) this.previews.delete(id);
        const previewId = `wp-${crypto.randomBytes(16).toString("hex")}`;
        const expiresAtMs = nowMs + GRANT_PREVIEW_TTL_MS;
        const preview: WeaponPreview = {
            previewId, expiresAt: new Date(expiresAtMs).toISOString(), userId: input.userId, displayName: account.displayName, kind: "reforge", progressionId,
            aetherhearts: input.aetherhearts !== false, before: { level: count, xp: count }, after: { level: target, xp: target }, online,
            warnings: online ? ["online"] : [],
        };
        this.previews.set(previewId, { preview, actor: input.actor, reason, allowOnline: input.allowOnline === true, expiresAtMs });
        return preview;
    }

    async apply(input: { previewId: string; actor: string }): Promise<WeaponResult> {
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

    private async applyOnce(stored: Stored): Promise<WeaponResult> {
        const { preview } = stored;
        await this.assertNotStopped();
        await CheckGrantTarget(this.deps, preview.userId);
        if (!stored.allowOnline && this.deps.isOnline(preview.userId)) throw new GrantError(409, "PLAYER_ONLINE", "The player is in game right now.");
        if (preview.kind === "reforge") return this.applyReforge(preview);
        if (preview.kind === "player") return this.applyPlayer(preview);
        if (preview.lowers === true) return this.applyLower(preview);
        const { curve } = this.curveOf(preview.progressionId);
        const xp = await this.deps.readProgress(preview.userId, preview.progressionId);
        if (xp !== preview.before.xp) throw new GrantError(409, "GRANT_PREVIEW_STALE", "The weapon's XP changed since the preview; preview again.");
        const grantId = `wg-${hash40(`weapon\0${preview.previewId}\0${preview.userId}`)}`;
        for (const step of PlanWeaponXp(xp, preview.after.xp, this.deps.maxXpGrant)) {
            // The stop is read again before each block: the blocks are separate ledger writes, so a stop between them halts the rest.
            await this.assertNotStopped();
            await this.deps.grantXp(preview.userId, preview.progressionId, step.amount, `${grantId}-${step.index}`);
        }
        await this.deps.confirmRank(preview.userId, preview.progressionId, preview.after.level);
        const afterXp = await this.deps.readProgress(preview.userId, preview.progressionId);
        const playerXp = preview.playerXp === undefined ? undefined : await this.addPlayerXp(preview.userId, preview.playerXp.amount, `${grantId}-p`);
        return {
            grantId, userId: preview.userId, kind: "level", progressionId: preview.progressionId, before: preview.before,
            after: { level: curve.rankForXp(afterXp), xp: afterXp }, ...(playerXp !== undefined ? { playerXp } : {}),
        };
    }

    /**
     * [2026-10-20] Adds `amount` player XP in fixed blocks (ids `<prefix><index>`, so a repeat writes nothing again), at most up to the
     * player level's top as read now. No rank confirm: the game confirms the player level and runs its level-up itself.
     */
    private async addPlayerXp(userId: string, amount: number, idPrefix: string): Promise<{ amount: number; after: { level: number; xp: number } } | undefined> {
        const player = this.deps.playerLevel;
        if (player === undefined) return undefined;
        const top = player.curve.xpForRank(player.curve.maxRank) ?? 0;
        const now = await this.deps.readProgress(userId, player.progressionId);
        const add = Math.max(0, Math.min(amount, top - now));
        for (const step of PlanWeaponXp(0, add, this.deps.maxXpGrant)) {
            await this.assertNotStopped();
            await this.deps.grantXp(userId, player.progressionId, step.amount, `${idPrefix}${step.index}`);
        }
        const after = await this.deps.readProgress(userId, player.progressionId);
        return { amount: add, after: { level: player.curve.rankForXp(after), xp: after } };
    }

    /** [2026-10-20] Player level XP: the previewed amount in fixed blocks, no rank confirm (the game confirms it). */
    private async applyPlayer(preview: WeaponPreview): Promise<WeaponResult> {
        const player = this.deps.playerLevel;
        if (player === undefined) throw new GrantError(404, "WEAPON_UNKNOWN", "Player level XP is not available here.");
        const xp = await this.deps.readProgress(preview.userId, player.progressionId);
        if (xp !== preview.before.xp) throw new GrantError(409, "GRANT_PREVIEW_STALE", "The player's XP changed since the preview; preview again.");
        const grantId = `wx-${hash40(`player\0${preview.previewId}\0${preview.userId}`)}`;
        for (const step of PlanWeaponXp(xp, preview.after.xp, this.deps.maxXpGrant)) {
            await this.assertNotStopped();
            await this.deps.grantXp(preview.userId, player.progressionId, step.amount, `${grantId}-${step.index}`);
        }
        const after = await this.deps.readProgress(preview.userId, player.progressionId);
        return {
            grantId, userId: preview.userId, kind: "player", progressionId: player.progressionId, before: preview.before,
            after: { level: player.curve.rankForXp(after), xp: after },
        };
    }

    /** [2026-10-20] Lowers the weapon to the preview's level: one guarded write, never while the player is in game. */
    private async applyLower(preview: WeaponPreview): Promise<WeaponResult> {
        const { curve } = this.curveOf(preview.progressionId);
        const lowerLevel = this.deps.lowerLevel;
        if (lowerLevel === undefined) throw new GrantError(409, "ALREADY_AT_LEVEL", "That weapon is already at that level or above.");
        if (this.deps.isOnline(preview.userId)) {
            throw new GrantError(409, "PLAYER_ONLINE", "The player is in game right now. A weapon level is lowered only while they are out of the game.");
        }
        const xp = await this.deps.readProgress(preview.userId, preview.progressionId);
        if (xp !== preview.before.xp) throw new GrantError(409, "GRANT_PREVIEW_STALE", "The weapon's XP changed since the preview; preview again.");
        if (!(await lowerLevel(preview.userId, preview.progressionId, xp, preview.after.xp, preview.after.level))) {
            throw new GrantError(409, "GRANT_PREVIEW_STALE", "The weapon changed since the preview (or a reforge is open); preview again.");
        }
        const afterXp = await this.deps.readProgress(preview.userId, preview.progressionId);
        return {
            grantId: `wl-${hash40(`lower\0${preview.previewId}\0${preview.userId}`)}`, userId: preview.userId, kind: "level",
            progressionId: preview.progressionId, before: preview.before, after: { level: curve.rankForXp(afterXp), xp: afterXp },
        };
    }

    private async applyReforge(preview: WeaponPreview): Promise<WeaponResult> {
        const { reforge } = this.reforgeOf(preview.progressionId);
        const count = await this.deps.readProgress(preview.userId, preview.progressionId);
        if (count !== preview.before.xp) throw new GrantError(409, "GRANT_PREVIEW_STALE", "The weapon's reforge level changed since the preview; preview again.");
        const grantId = `wg-${hash40(`reforge\0${preview.previewId}\0${preview.userId}`)}`;
        for (const step of PlanWeaponXp(count, preview.after.xp, this.deps.maxXpGrant)) {
            await this.assertNotStopped();
            await this.deps.grantXp(preview.userId, preview.progressionId, step.amount, `${grantId}-${step.index}`);
        }
        await this.deps.confirmRank(preview.userId, preview.progressionId, preview.after.level);
        const settled = await reforge.settle({ userId: preview.userId, progressionId: preview.progressionId, levels: preview.after.level - preview.before.level,
            hearts: preview.aetherhearts !== false, transactionId: `${grantId}-hearts` });
        const after = Math.floor(await this.deps.readProgress(preview.userId, preview.progressionId));
        return {
            grantId, userId: preview.userId, kind: "reforge", progressionId: preview.progressionId, aetherhearts: settled.hearts, before: preview.before,
            after: { level: after, xp: after },
        };
    }
}
