/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-10-29] Entitlements a game server grants to a player (POST /entitlementv2/{accountid}, the client's GrantEntitlementEndpoint).
// The server sends one entitlement per request as {"entitlement": <name>, "duration": <hours, 0 = permanent>} (its request object's
// Serialize writes exactly those two keys) and then re-reads the player's entitlements until the new one shows. It does this when a
// reward carries an entitlement, such as a Hunt Pass level whose reward row lists `entitlements` (cosmetics, the timed Escalation XP
// boost). The route was a stub that answered OK and stored nothing, so every such reward was lost.
// A server may grant only what a reward row of the game data grants, with that row's duration: anything sold for Platinum (Middleman
// slots, the Slayers Club, a pass's premium gate) is not in a reward row and stays out of reach.

import { logger } from "../logger";
import { GetRepositories } from "../persistence";
import { IsValidEntitlementName, TimedEntitlementPlan } from "../persistence/contracts/EntitlementRepository";
import { tryLoadGameData } from "../gameData/loader";

/** Entitlement name -> the durations (hours) the reward rows grant it with. */
export type RewardEntitlementRules = ReadonlyMap<string, ReadonlySet<number>>;

/** Collects every entitlement a progression path's free or premium reward row grants, with its durations (pure). */
export function CollectRewardEntitlements(paths: readonly any[]): Map<string, Set<number>> {
    const Rules = new Map<string, Set<number>>();
    for (const Path of paths ?? []) {
        for (const Rows of [Path?.free_rewards, Path?.premium_rewards]) {
            if (!Array.isArray(Rows)) continue;
            for (const Row of Rows) {
                for (const Entry of Array.isArray(Row?.entitlements) ? Row.entitlements : []) {
                    const Name = Entry?.entitlement;
                    const Duration = Number(Entry?.duration ?? 0);
                    if (!IsValidEntitlementName(Name) || !Number.isSafeInteger(Duration) || Duration < 0) continue;
                    (Rules.get(Name) ?? Rules.set(Name, new Set<number>()).get(Name)!).add(Duration);
                }
            }
        }
    }
    return Rules;
}

let RulesCache: RewardEntitlementRules | undefined;
/** The rules from game-data/progression_config.json, read once; an absent file grants nothing. */
export function RewardEntitlementRulesFromGameData(): RewardEntitlementRules {
    return RulesCache ??= CollectRewardEntitlements(tryLoadGameData<any>("progression_config.json")?.payload?.paths ?? []);
}

export type ServerEntitlementRefusal = "bad_body" | "not_a_reward" | "duration_mismatch";
export type JudgedServerEntitlement = { ok: true; name: string; duration: number } | { ok: false; reason: ServerEntitlementRefusal };

/** Whether a grant request's body names a reward entitlement with a duration a reward row gives it (pure). */
export function JudgeServerEntitlementGrant(body: unknown, rules: RewardEntitlementRules): JudgedServerEntitlement {
    const Name = (body as any)?.entitlement;
    const Duration = Number((body as any)?.duration ?? 0);
    if (!IsValidEntitlementName(Name) || !Number.isSafeInteger(Duration) || Duration < 0) return { ok: false, reason: "bad_body" };
    const Durations = rules.get(Name);
    if (Durations === undefined) return { ok: false, reason: "not_a_reward" };
    if (!Durations.has(Duration)) return { ok: false, reason: "duration_mismatch" };
    return { ok: true, name: Name, duration: Duration };
}

/** A repeat of the same timed grant within this window is a retry, not a second reward: it adds no time. */
export const SERVER_TIMED_GRANT_REPEAT_MS = 60_000;

export interface ServerEntitlementGrantDeps {
    grantIfMissing(userId: string, name: string): Promise<{ granted: boolean }>;
    grantOrExtendTimed(userId: string, name: string, hours: number, nowMs: number): Promise<TimedEntitlementPlan>;
}

const SOURCE = "server-reward";
const RepositoryDeps: ServerEntitlementGrantDeps = {
    grantIfMissing: (userId, name) => GetRepositories().entitlements.grantIfMissing(userId, name, 0, null, SOURCE),
    grantOrExtendTimed: (userId, name, hours, nowMs) => GetRepositories().entitlements.grantOrExtendTimed(userId, name, hours, nowMs, SOURCE)
};

export type ServerEntitlementGrantOutcome = "granted" | "already_held" | "extended" | "repeat_ignored";

export class ServerEntitlementGrants {
    private readonly recentTimed = new Map<string, number>();

    constructor(private readonly deps: ServerEntitlementGrantDeps = RepositoryDeps, private readonly repeatMs = SERVER_TIMED_GRANT_REPEAT_MS) {}

    /** Grants a judged entitlement: a permanent one once, a timed one by adding its hours (a running one is extended). */
    async grant(userId: string, name: string, duration: number, nowMs: number): Promise<ServerEntitlementGrantOutcome> {
        if (duration <= 0) return (await this.deps.grantIfMissing(userId, name)).granted ? "granted" : "already_held";
        this.prune(nowMs);
        const Key = `${userId}\u0000${name}\u0000${duration}`;
        const Last = this.recentTimed.get(Key);
        if (Last !== undefined && nowMs - Last < this.repeatMs) return "repeat_ignored";
        const Plan = await this.deps.grantOrExtendTimed(userId, name, duration, nowMs);
        this.recentTimed.set(Key, nowMs);
        if (Plan.kind === "permanent") return "already_held";
        return Plan.kind === "extend" ? "extended" : "granted";
    }

    private prune(nowMs: number): void {
        for (const [Key, At] of this.recentTimed) if (nowMs - At >= this.repeatMs) this.recentTimed.delete(Key);
    }
}

let Store: ServerEntitlementGrants | undefined;
export function GetServerEntitlementGrants(): ServerEntitlementGrants {
    return Store ??= new ServerEntitlementGrants();
}

// [2026-10-29] Restoring what the stub lost. A Hunt Pass level claimed before this fix paid its items but not its entitlements. The
// backend keeps the highest rank the server confirmed on each track (confirmedFremiumRank and confirmedPremiumRank, sent with the
// claim), so when a server reads a player's entitlements the active Hunt Pass's reward entitlements up to those ranks are granted if
// missing: the free row's up to the free rank, the premium row's up to the premium rank and only for a player holding the pass's
// premium entitlement. Once per player per window, so the read stays cheap.
export const HUNT_PASS_RESTORE_WINDOW_MS = 10 * 60_000;

export interface HuntPassRewardPath {
    progressionId: string;
    premiumGate?: string;
    /** Per level (the row index): the permanent reward entitlements of the free and the premium row. */
    free: ReadonlyArray<readonly string[]>;
    premium: ReadonlyArray<readonly string[]>;
}

/** The permanent reward entitlements of one track by level, or undefined when the track has none (pure). */
export function HuntPassRewardPathOf(paths: readonly any[], progressionId: string): HuntPassRewardPath | undefined {
    const Path = (paths ?? []).find((Candidate) => Candidate?.progression_id === progressionId);
    if (Path === undefined) return undefined;
    const Rows = (rows: unknown): string[][] => (Array.isArray(rows) ? rows : []).map((Row: any) =>
        (Array.isArray(Row?.entitlements) ? Row.entitlements : [])
            .filter((Entry: any) => IsValidEntitlementName(Entry?.entitlement) && Number(Entry?.duration ?? 0) === 0)
            .map((Entry: any) => Entry.entitlement as string));
    const Free = Rows(Path.free_rewards), Premium = Rows(Path.premium_rewards);
    if (!Free.some((Names) => Names.length > 0) && !Premium.some((Names) => Names.length > 0)) return undefined;
    const Gate = typeof Path.premium_gating_entitlement === "string" && IsValidEntitlementName(Path.premium_gating_entitlement)
        ? Path.premium_gating_entitlement : undefined;
    return { progressionId, ...(Gate !== undefined ? { premiumGate: Gate } : {}), free: Free, premium: Premium };
}

export interface ConfirmedHuntPassRanks {
    free: number;
    premium: number;
}

/** The reward entitlements a player who confirmed `ranks` should hold and does not (pure). */
export function MissingHuntPassRewards(path: HuntPassRewardPath, ranks: ConfirmedHuntPassRanks, held: ReadonlySet<string>): string[] {
    const Premium = path.premiumGate !== undefined && held.has(path.premiumGate);
    const Missing = new Set<string>();
    const Add = (rows: ReadonlyArray<readonly string[]>, rank: number) => {
        for (let Level = 0; Level <= rank; Level += 1) for (const Name of rows[Level] ?? []) if (!held.has(Name)) Missing.add(Name);
    };
    Add(path.free, ranks.free);
    if (Premium) Add(path.premium, ranks.premium);
    return [...Missing];
}

export interface HuntPassRestoreDeps {
    confirmedRanks(userId: string, progressionId: string): Promise<ConfirmedHuntPassRanks | undefined>;
    heldNames(userId: string): Promise<Set<string>>;
    grantIfMissing(userId: string, name: string): Promise<{ granted: boolean }>;
}

const HuntPassRestoreRepositoryDeps: HuntPassRestoreDeps = {
    confirmedRanks: async (userId, progressionId) => {
        const Row = await GetRepositories().progressionTracks.get(userId, progressionId);
        return Row === undefined ? undefined : { free: Row.confirmedFremiumRank, premium: Row.confirmedPremiumRank };
    },
    heldNames: async (userId) => new Set(((await GetRepositories().entitlements.findByUserId(userId))?.entitlements ?? []).map((Entry) => Entry.name)),
    grantIfMissing: (userId, name) => GetRepositories().entitlements.grantIfMissing(userId, name, 0, null, "hunt-pass-restore")
};

export class HuntPassRewardRestore {
    private readonly checkedAt = new Map<string, number>();

    constructor(private readonly deps: HuntPassRestoreDeps = HuntPassRestoreRepositoryDeps, private readonly windowMs = HUNT_PASS_RESTORE_WINDOW_MS) {}

    /** Grants the missing reward entitlements of `path` up to the player's confirmed ranks; the names granted. Never throws. */
    async restore(userId: string, path: HuntPassRewardPath | undefined, nowMs: number): Promise<string[]> {
        if (path === undefined) return [];
        const Last = this.checkedAt.get(userId);
        if (Last !== undefined && nowMs - Last < this.windowMs) return [];
        this.checkedAt.set(userId, nowMs);
        if (this.checkedAt.size > 20_000) for (const [Id, At] of this.checkedAt) if (nowMs - At >= this.windowMs) this.checkedAt.delete(Id);
        try {
            const Ranks = await this.deps.confirmedRanks(userId, path.progressionId);
            const Rank = (value: number | undefined) => (value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : 0);
            if (Ranks === undefined || (Rank(Ranks.free) === 0 && Rank(Ranks.premium) === 0)) return [];
            const Clean = { free: Rank(Ranks.free), premium: Rank(Ranks.premium) };
            const Granted: string[] = [];
            for (const Name of MissingHuntPassRewards(path, Clean, await this.deps.heldNames(userId))) {
                if ((await this.deps.grantIfMissing(userId, Name)).granted) Granted.push(Name);
            }
            if (Granted.length > 0) {
                logger.info(`[ServerEntitlement] restored user=${userId} track=${path.progressionId} rank=${Clean.free}/${Clean.premium} entitlements=${Granted.join(",")}`);
            }
            return Granted;
        } catch (error) {
            this.checkedAt.delete(userId);
            logger.error(`[ServerEntitlement] restore failed user=${userId}: ${error instanceof Error ? error.message : String(error)}`);
            return [];
        }
    }
}

let Restore: HuntPassRewardRestore | undefined;
export function GetHuntPassRewardRestore(): HuntPassRewardRestore {
    return Restore ??= new HuntPassRewardRestore();
}

const RestorePathCache = new Map<string, HuntPassRewardPath | undefined>();
/** The active Hunt Pass's reward path from game-data/progression_config.json, read once per track id. */
export function HuntPassRewardPathFromGameData(progressionId: string): HuntPassRewardPath | undefined {
    if (!RestorePathCache.has(progressionId)) {
        RestorePathCache.set(progressionId, HuntPassRewardPathOf(tryLoadGameData<any>("progression_config.json")?.payload?.paths ?? [], progressionId));
    }
    return RestorePathCache.get(progressionId);
}

/** One line per grant request, for the journal. */
export function LogServerEntitlementGrant(userId: string, name: string, duration: number, outcome: ServerEntitlementGrantOutcome | ServerEntitlementRefusal, actor: string): void {
    const Stored = outcome === "not_a_reward" || outcome === "duration_mismatch" ? " (answered OK, nothing stored)" : "";
    const Line = `[ServerEntitlement] user=${userId} entitlement=${name} duration=${duration} outcome=${outcome}${Stored} actor=${actor}`;
    if (outcome === "bad_body" || outcome === "not_a_reward" || outcome === "duration_mismatch") logger.warn(Line);
    else logger.info(Line);
}
