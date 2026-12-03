/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import crypto from "node:crypto";
import { logger } from "../logger";
import { GetRepositories } from "../persistence";
import type { GauntletProgressRecord } from "../persistence/mapping/domainTypes";
import { GauntletEnabledFor, GauntletModeOf, IsGauntletHuntId } from "../matchmakingHuntPolicy";
import type { ExtensionHttpResponse, HostSessionFacts } from "../extensions/p2p";
import { ReadGauntletRunBody } from "../gauntletPayloads";
import {
    ApplyGauntletRun, GauntletGuildLeaderboardAnswer, GauntletGuildOfPlayer, GauntletLeaderboardEntry, GuildCrestLevelsDue, GuildLevelOf,
    LevelAccessOf, MarkCrestPaid, MarkGuildCrestClaimed, NewGauntletProgress, PartyLevelAccess
} from "../gauntlet/gauntletProgress";
import {
    CurrentGauntletSeason, GauntletSeason, GauntletSeasonSettings, GauntletSeasonSettingsNow, PreviousGauntletSeason, SplitGauntletLevel
} from "../gauntlet/gauntletSeason";

// [2026-10-18] The Gauntlet backend. Per player: progress per season (gauntletProgress store), level
// access, the join check, the level-completed report (PUT /process_run) and its Crests, the faded Crests after a season, and the
// leaderboard. Everything a route needs goes through GauntletDeps so the rules are tested without a database.

export const GAUNTLET_UNLOCK_NODE_ID = "Gauntlet_Unlock";
export const GAUNTLET_LEADERBOARD_SIZE = 100;
/** [2026-11-07] Season records read to build the guild board (each guild is listed with its best member's record). */
export const GAUNTLET_LEADERBOARD_RECORDS_READ = 5000;

/** [2026-11-07] A player's guild as the Gauntlet needs it: id, name, nameplate and every member's account id. */
export interface GauntletGuild extends GauntletGuildOfPlayer {
    memberIds: string[];
}

export interface GauntletDeps {
    now(): number;
    settings(): GauntletSeasonSettings | undefined;
    getRecord(userId: string, seasonId: string): Promise<GauntletProgressRecord | undefined>;
    saveRecord(record: GauntletProgressRecord, expectedVersion: number | undefined): Promise<GauntletProgressRecord | undefined>;
    listSeason(seasonId: string, limit: number): Promise<GauntletProgressRecord[]>;
    /** Whether the stored Slayer's Path has Gauntlet_Unlock unlocked. */
    hasGauntletUnlock(userId: string): Promise<boolean>;
    /** [2026-11-07] The account's guild (controllers/guild.ts), or undefined. Playing needs none; the guild board and level use it. */
    guildOf(userId: string): Promise<GauntletGuild | undefined>;
    displayName(userId: string): Promise<string | undefined>;
    balance(userId: string, catalogId: string): Promise<number>;
    /** One idempotent currency move (positive adds, negative removes); true once it is applied (also on a replay). */
    moveCurrency(userId: string, transactionId: string, catalogId: string, delta: number, label: string): Promise<boolean>;
}

const DefaultDeps: GauntletDeps = {
    now: () => Date.now(),
    settings: () => GauntletSeasonSettingsNow(),
    getRecord: (userId, seasonId) => GetRepositories().gauntletProgress.get(userId, seasonId),
    saveRecord: (record, expectedVersion) => GetRepositories().gauntletProgress.saveIfVersion(record, expectedVersion),
    listSeason: (seasonId, limit) => GetRepositories().gauntletProgress.listSeason(seasonId, limit),
    hasGauntletUnlock: async (userId) => {
        const Row = await GetRepositories().playerJourney.findByUserId(userId);
        if (Row == undefined) {
            logger.info(`[Gauntlet] ${userId} has no Slayer's Path map: ${GAUNTLET_UNLOCK_NODE_ID} not unlocked`);
            return false;
        }
        try {
            const Node = JSON.parse(Row.nodes)?.[GAUNTLET_UNLOCK_NODE_ID];
            // LockedButClaimable (1) or Unlocked (2), as controllers/slayersPath.ts IsNodeUnlocked.
            const Unlocked = Node?.node_status === 1 || Node?.node_status === 2;
            // [2026-10-22] A join refused GAUNTLET_LOCKED names the member and what is stored, so the refusal can be explained.
            if (!Unlocked) {
                logger.info(`[Gauntlet] ${userId} ${GAUNTLET_UNLOCK_NODE_ID} not unlocked: node_status=${Node === undefined ? "absent" : JSON.stringify(Node?.node_status)}`
                    + ` (map v${Row.updateVersion})`);
            }
            return Unlocked;
        } catch {
            logger.info(`[Gauntlet] ${userId} Slayer's Path map unreadable: ${GAUNTLET_UNLOCK_NODE_ID} not unlocked`);
            return false;
        }
    },
    guildOf: async (userId) => {
        const Guild = await GetRepositories().guilds.findByMember(userId);
        return Guild === undefined ? undefined : { guildId: Guild.guildId, name: Guild.name, nameplate: Guild.nameplate,
            memberIds: Guild.members.map((Member) => Member.accountId) };
    },
    displayName: async (userId) => (await GetRepositories().accounts.findByUserId(userId))?.name,
    balance: async (userId, catalogId) => (await import("./wallet")).GetBalance(userId, catalogId),
    moveCurrency: async (userId, transactionId, catalogId, delta, label) => {
        const { GetCharactersForUid } = await import("./character");
        const { RunInventoryTransaction } = await import("./inventory");
        const Characters: any = await GetCharactersForUid(userId);
        const Character = Array.isArray(Characters) ? Characters[0] : undefined;
        const CharacterId: string | undefined = Character?.id ?? Character?.characterId;
        if (CharacterId == undefined) {
            logger.warn(`[Gauntlet] ${label}: no character for ${userId}, ${catalogId} ${delta} not moved`);
            return false;
        }
        const Item = [{ catalogId, quantity: Math.abs(delta) }];
        return Boolean(await RunInventoryTransaction(userId, CharacterId, transactionId,
            [], delta > 0 ? Item : [], [], delta < 0 ? Item : [], [], { diagnosticLabel: label }));
    }
};

let Deps: GauntletDeps = DefaultDeps;

/** Tests: replace some dependencies; undefined restores the defaults. */
export function UseGauntletDepsForTest(partial: Partial<GauntletDeps> | undefined): void {
    Deps = partial === undefined ? DefaultDeps : { ...DefaultDeps, ...partial };
}

/** The running season, or undefined (no settings file, or before the first season). */
export function GauntletSeasonNow(): GauntletSeason | undefined {
    return CurrentGauntletSeason(Deps.now(), Deps.settings());
}

function Transaction(prefix: string, ...parts: Array<string | number>): string {
    return crypto.createHash("sha256").update(`${prefix}:${parts.join(":")}`).digest("hex").slice(0, 32).toUpperCase();
}

/** Re-read, change and store one record with optimistic concurrency (a few tries). Returns the stored record, or undefined. */
async function UpdateRecord(userId: string, seasonId: string,
    change: (current: GauntletProgressRecord) => GauntletProgressRecord | undefined): Promise<GauntletProgressRecord | undefined> {
    for (let Attempt = 0; Attempt < 5; Attempt++) {
        const Stored = await Deps.getRecord(userId, seasonId);
        const Current = Stored ?? NewGauntletProgress(userId, seasonId, new Date(Deps.now()).toISOString());
        const Next = change(Current);
        if (Next === undefined) return Current;
        const Saved = await Deps.saveRecord({ ...Next, updateVersion: Current.updateVersion + 1 },
            Stored === undefined ? undefined : Stored.updateVersion);
        if (Saved !== undefined) return Saved;
    }
    logger.warn(`[Gauntlet] progress of ${userId} in ${seasonId} not stored: concurrent updates`);
    return undefined;
}

/**
 * [2026-11-07] The guild level of the account's guild in this season (GuildLevelOf over its members' records), 0 without a guild.
 * `cache` (guild id -> level) spares re-reading a guild shared by several accounts of one request.
 */
async function GuildLevelFor(userId: string, seasonId: string, cache = new Map<string, number>()): Promise<number> {
    const Guild = await Deps.guildOf(userId);
    if (Guild === undefined) return 0;
    const Cached = cache.get(Guild.guildId);
    if (Cached !== undefined) return Cached;
    const Records = await Promise.all(Guild.memberIds.map((memberId) => Deps.getRecord(memberId, seasonId)));
    const Level = GuildLevelOf(Records);
    cache.set(Guild.guildId, Level);
    return Level;
}

/** The records and guild levels of a party in one season, in the order of `accountIds`. */
async function PartyRecords(accountIds: readonly string[], seasonId: string) {
    const Cache = new Map<string, number>();
    const Records = await Promise.all(accountIds.map((accountId) => Deps.getRecord(accountId, seasonId)));
    const GuildLevels: number[] = [];
    for (const accountId of accountIds) GuildLevels.push(await GuildLevelFor(accountId, seasonId, Cache));
    return { Records, GuildLevels };
}

/**
 * GET /progression/level_access/<season>?account_id=...: the party's level access (its lowest member's; a member's access counts its
 * guild's level), or 0 when there is no season, the season id is another season's, or a listed account may not play Gauntlet.
 * [2026-11-07] No guild is needed (the original rule; the 21 Oct guild requirement is removed).
 */
export async function GauntletLevelAccess(seasonId: string, accountIds: readonly string[]): Promise<number> {
    const Season = GauntletSeasonNow();
    if (Season === undefined || accountIds.length === 0 || accountIds.length > 4) return 0;
    if (seasonId !== Season.gauntletId) return 0;
    if (!accountIds.every((accountId) => GauntletEnabledFor(accountId))) return 0;
    const Party = await PartyRecords(accountIds, Season.gauntletId);
    return PartyLevelAccess(Party.Records, Season.finalLevel, Party.GuildLevels);
}

export type GauntletJoinVerdict =
    | { ok: true; gauntletLevel: number; level: number; seasonId: string }
    | { ok: false; reason: "GAUNTLET_DISABLED" | "GAUNTLET_LOCKED" | "GAUNTLET_LEVEL_INVALID" | "GAUNTLET_LEVEL_LOCKED" };

/**
 * The join check of a Gauntlet hunt for the whole party: Gauntlet is on for every member, there is a season, the level names this
 * season's table and no debug flag, every member has Gauntlet_Unlock, and the level is within the party's access (a member's access
 * counts its guild's level). No guild is needed ([2026-11-07]). The approved value is what the hunt server gets as its GauntletLevel.
 */
export async function CheckGauntletJoin(rawLevel: unknown, accountIds: readonly string[]): Promise<GauntletJoinVerdict> {
    const Season = GauntletSeasonNow();
    if (Season === undefined || accountIds.length === 0 || !accountIds.every((accountId) => GauntletEnabledFor(accountId))) {
        return { ok: false, reason: "GAUNTLET_DISABLED" };
    }
    const Split = SplitGauntletLevel(Number(rawLevel));
    if (Split === undefined || Split.debug || Split.tableNumber !== Season.tableNumber || Split.level < 1) {
        return { ok: false, reason: "GAUNTLET_LEVEL_INVALID" };
    }
    const Unlocks = await Promise.all(accountIds.map((accountId) => Deps.hasGauntletUnlock(accountId)));
    if (Unlocks.some((unlocked) => !unlocked)) return { ok: false, reason: "GAUNTLET_LOCKED" };
    const Party = await PartyRecords(accountIds, Season.gauntletId);
    if (Split.level > PartyLevelAccess(Party.Records, Season.finalLevel, Party.GuildLevels)) return { ok: false, reason: "GAUNTLET_LEVEL_LOCKED" };
    return { ok: true, gauntletLevel: Number(rawLevel), level: Split.level, seasonId: Season.gauntletId };
}

/** The level a report or a hunt carries, as a plain level (a combined value is split; it must name this season's table). */
export function PlainGauntletLevel(value: unknown, season: GauntletSeason): number | undefined {
    const Split = SplitGauntletLevel(Number(value));
    if (Split === undefined || Split.debug) return undefined;
    if (Split.tableNumber !== 0 && Split.tableNumber !== season.tableNumber) return undefined;
    return Split.level >= 1 ? Split.level : undefined;
}

export interface GauntletRunReport {
    players: string[];
    level: number;
    remainingSec: number;
    runKey: string;
}

export interface GauntletRunResult {
    userId: string;
    counted: boolean;
    crestPaid: boolean;
    highestLevel: number;
}

/** Records one completed level for every player of the report, pays the Crests due, and returns what happened per player. */
export async function RecordGauntletRun(report: GauntletRunReport): Promise<GauntletRunResult[]> {
    const Season = GauntletSeasonNow();
    const Settings = Deps.settings();
    if (Season === undefined || Settings === undefined) return [];
    const NowIso = new Date(Deps.now()).toISOString();
    const Results: GauntletRunResult[] = [];
    for (const UserId of report.players) {
        let Outcome: ReturnType<typeof ApplyGauntletRun> | undefined;
        const Saved = await UpdateRecord(UserId, Season.gauntletId, (Current) => {
            Outcome = ApplyGauntletRun(Current, { level: report.level, remainingSec: report.remainingSec, runKey: report.runKey, nowIso: NowIso },
                Settings.crest.everyLevels);
            return Outcome.counted ? Outcome.next : undefined;
        });
        let CrestPaid = false;
        if (Saved !== undefined && Outcome?.counted && Outcome.crestDue) {
            CrestPaid = await PayCrest(UserId, Season, report.level, Settings);
        }
        Results.push({ userId: UserId, counted: Outcome?.counted === true, crestPaid: CrestPaid, highestLevel: Saved?.highestLevel ?? 0 });
    }
    return Results;
}

async function PayCrest(userId: string, season: GauntletSeason, level: number, settings: GauntletSeasonSettings): Promise<boolean> {
    const Paid = await Deps.moveCurrency(userId, Transaction("gauntlet-crest", userId, season.gauntletId, level),
        settings.crest.catalogId, settings.crest.quantity, "gauntlet-crest");
    if (!Paid) {
        logger.warn(`[Gauntlet] Crest for level ${level} not paid to ${userId} (${season.gauntletId}); paid on the player's next completion of that level`);
        return false;
    }
    await UpdateRecord(userId, season.gauntletId, (Current) => {
        const Next = MarkCrestPaid(Current, level, new Date(Deps.now()).toISOString());
        return Next === Current ? undefined : Next;
    });
    logger.info(`[Gauntlet] Crest paid user=${userId} season=${season.gauntletId} level=${level} +${settings.crest.quantity} ${settings.crest.catalogId}`);
    return true;
}

/**
 * The faded Crests (the store's Last Chance tab): once a season is over, a player's unspent Crests become faded Crests, and once its
 * Last Chance window is over the faded Crests go. Run on the player's Gauntlet reads; each step happens once (marked on the old
 * season's record). Never throws.
 */
export async function SettleGauntletWallet(userId: string): Promise<void> {
    try {
        const Settings = Deps.settings();
        const Season = GauntletSeasonNow();
        if (Settings === undefined || Season === undefined) return;
        const Previous = PreviousGauntletSeason(Season, Settings);
        if (Previous === undefined) return;
        const Record = await Deps.getRecord(userId, Previous.gauntletId);
        if (Record === undefined) return;
        const NowMs = Deps.now();
        if (Record.fadedAt === undefined) {
            const Amount = Math.max(0, Math.floor(await Deps.balance(userId, Settings.crest.catalogId)));
            if (Amount > 0) {
                const Removed = await Deps.moveCurrency(userId, Transaction("gauntlet-fade-take", userId, Previous.gauntletId, Amount),
                    Settings.crest.catalogId, -Amount, "gauntlet-fade");
                if (!Removed) return;
                const Added = await Deps.moveCurrency(userId, Transaction("gauntlet-fade-give", userId, Previous.gauntletId, Amount),
                    Settings.crest.fadedCatalogId, Amount, "gauntlet-fade");
                if (!Added) logger.error(`[Gauntlet] ${userId}: ${Amount} Crests taken but the faded Crests were not added (${Previous.gauntletId}); retry by hand`);
            }
            await UpdateRecord(userId, Previous.gauntletId, (Current) => Current.fadedAt !== undefined ? undefined
                : { ...Current, fadedAt: new Date(NowMs).toISOString(), fadedAmount: Amount });
            logger.info(`[Gauntlet] ${userId}: season ${Previous.gauntletId} over, ${Amount} Crests became faded Crests`);
            return;
        }
        if (Record.fadeExpiredAt === undefined && NowMs >= Previous.lastChanceEndMs) {
            const Left = Math.max(0, Math.floor(await Deps.balance(userId, Settings.crest.fadedCatalogId)));
            if (Left > 0) {
                const Removed = await Deps.moveCurrency(userId, Transaction("gauntlet-fade-expire", userId, Previous.gauntletId, Left),
                    Settings.crest.fadedCatalogId, -Left, "gauntlet-fade-expire");
                if (!Removed) return;
            }
            await UpdateRecord(userId, Previous.gauntletId, (Current) => Current.fadeExpiredAt !== undefined ? undefined
                : { ...Current, fadeExpiredAt: new Date(NowMs).toISOString() });
            logger.info(`[Gauntlet] ${userId}: Last Chance of ${Previous.gauntletId} over, ${Left} faded Crests expired`);
        }
    } catch (error) {
        logger.error(`[Gauntlet] wallet settlement failed for ${userId}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/** What PUT /process_run needs from its request (routes/system.ts), so the rules run without Express or a database. */
export interface GauntletRunRequest {
    isHost: boolean;
    isGameserver: boolean;
    /** The hosting runtime's session (P2P module), for a host. */
    session(): Promise<HostSessionFacts | undefined>;
    /** The GAUNTLET host write check for one player (undefined = allowed). */
    authorize(player: string): Promise<ExtensionHttpResponse | undefined>;
    tag(player: string, summary: Record<string, unknown>): Promise<void>;
}

export interface GauntletHttpAnswer {
    status: number;
    body: unknown;
}

function Refusal(status: number, code: string, message: string): GauntletHttpAnswer {
    logger.warn(`[Gauntlet] process_run refused ${code}: ${message}`);
    return { status, body: { code, message, payload: null } };
}

/**
 * PUT /process_run, the hunt server's level-completed report (the game's FGauntletLevelSuccessData). Its JSON keys are not decoded
 * yet, so every report is logged with its keys and the known candidates are read (gauntletPayloads.ts ReadGauntletRunBody). A realm
 * host may report only its own Gauntlet hunt's approved level, only for players of that hunt, each a GAUNTLET host write (tagged); a
 * gameserver key is trusted like a dedicated server. Each session counts once per player.
 */
export async function ProcessGauntletRunReport(body: unknown, request: GauntletRunRequest): Promise<GauntletHttpAnswer> {
    const Body: any = body && typeof body === "object" ? body : {};
    logger.info(`[Gauntlet] process_run keys=[${Object.keys(Body).slice(0, 20).join(",")}] body=${JSON.stringify(Body).slice(0, 600)}`);
    const Season = GauntletModeOf() !== "off" ? GauntletSeasonNow() : undefined;
    if (Season === undefined) return Refusal(409, "GAUNTLET_NO_SEASON", "No Gauntlet season is running.");
    const Report = ReadGauntletRunBody(Body);
    if (Report === undefined) return Refusal(400, "GAUNTLET_RUN_INVALID", "The report has no players, level or time left.");
    if (Report.seasonId !== undefined && Report.seasonId !== Season.gauntletId) {
        return Refusal(409, "GAUNTLET_SEASON_MISMATCH", `The report names season ${Report.seasonId}, not ${Season.gauntletId}.`);
    }
    const Level = PlainGauntletLevel(Report.level, Season);
    if (Level === undefined || Level > Season.finalLevel + 1) {
        return Refusal(400, "GAUNTLET_RUN_INVALID", `Level ${Report.level} is not a level of this season.`);
    }
    if (!Report.players.every((player) => GauntletEnabledFor(player))) {
        return Refusal(403, "GAUNTLET_DISABLED", "Gauntlet is off for a player of the report.");
    }
    let RunKey: string;
    if (request.isHost) {
        const Facts = await request.session();
        if (Facts === undefined || Facts.isHub || !IsGauntletHuntId(Facts.huntDefinitionId) || Facts.gauntletLevel === undefined) {
            return Refusal(403, "GAUNTLET_RUN_NOT_A_GAUNTLET_HUNT", "Only a Gauntlet hunt's server reports a Gauntlet level.");
        }
        if (PlainGauntletLevel(Facts.gauntletLevel, Season) !== Level) {
            return Refusal(403, "GAUNTLET_RUN_LEVEL_MISMATCH", `The hunt was approved for ${Facts.gauntletLevel}, the report says ${Report.level}.`);
        }
        if (!Report.players.every((player) => Facts.rosterAccountIds.includes(player))) {
            return Refusal(403, "GAUNTLET_RUN_NOT_A_MEMBER", "A reported player is not in this hunt.");
        }
        for (const Player of Report.players) {
            const Denial = await request.authorize(Player);
            if (Denial !== undefined) return { status: Denial.status, body: Denial.body };
        }
        RunKey = `${Facts.sessionId}:${Facts.generation}`;
    } else if (request.isGameserver) {
        RunKey = `gameserver:${Report.sessionId ?? crypto.createHash("sha256")
            .update(JSON.stringify([Report.players, Level, Report.remainingSec])).digest("hex").slice(0, 32)}`;
    } else {
        return Refusal(403, "GAUNTLET_RUN_FORBIDDEN", "Only a hunt server reports a Gauntlet level.");
    }
    const Results = await RecordGauntletRun({ players: Report.players, level: Level, remainingSec: Report.remainingSec, runKey: RunKey });
    for (const Result of Results) {
        logger.info(`[Gauntlet] run user=${Result.userId} season=${Season.gauntletId} level=${Level} left=${Report.remainingSec}s`
            + ` counted=${Result.counted} crest=${Result.crestPaid} highest=${Result.highestLevel}`);
        if (request.isHost) {
            await request.tag(Result.userId, { level: Level, remainingSec: Report.remainingSec, counted: Result.counted,
                crestPaid: Result.crestPaid, highestLevel: Result.highestLevel, season: Season.gauntletId });
        }
    }
    return { status: 200, body: { code: null, message: "OK", payload: {} } };
}

/** One player's record in the running season (undefined when none or no season). */
export async function GauntletRecordNow(userId: string): Promise<GauntletProgressRecord | undefined> {
    const Season = GauntletSeasonNow();
    return Season === undefined ? undefined : Deps.getRecord(userId, Season.gauntletId);
}

/** The level access of one player in the running season, counting their guild's level (0 without a season or when Gauntlet is off). */
export async function PlayerLevelAccessNow(userId: string): Promise<number> {
    const Season = GauntletSeasonNow();
    if (Season === undefined || !GauntletEnabledFor(userId)) return 0;
    return LevelAccessOf(await Deps.getRecord(userId, Season.gauntletId), Season.finalLevel, await GuildLevelFor(userId, Season.gauntletId));
}

/** [2026-11-07] One player's guild level in the running season (0 without a season or a guild): the progression answer's guild_progression. */
export async function GuildLevelNow(userId: string): Promise<number> {
    const Season = GauntletSeasonNow();
    return Season === undefined ? 0 : GuildLevelFor(userId, Season.gauntletId);
}

/**
 * The season's leaderboard ([2026-11-07] per guild, the original board: each guild with its best member's level and time left; players
 * in no guild are not listed). An empty board for another season id or without a season.
 */
export async function GauntletLeaderboard(seasonId: string): Promise<GauntletLeaderboardEntry[]> {
    const Season = GauntletSeasonNow();
    if (Season === undefined || (seasonId !== "" && seasonId !== Season.gauntletId)) return [];
    const Records = await Deps.listSeason(Season.gauntletId, GAUNTLET_LEADERBOARD_RECORDS_READ);
    const Guilds = new Map<string, GauntletGuildOfPlayer | undefined>();
    await Promise.all(Records.map(async (record) => { Guilds.set(record.userId, await Deps.guildOf(record.userId)); }));
    return GauntletGuildLeaderboardAnswer(Records, (userId) => Guilds.get(userId), GAUNTLET_LEADERBOARD_SIZE);
}

/** [2026-11-07] GET /rewards/guild/<season>/<account>: the highest guild milestone whose Crest this player claimed (0 = none). */
export async function GauntletGuildRewardLevel(seasonId: string, userId: string): Promise<number> {
    const Season = GauntletSeasonNow();
    if (Season === undefined || seasonId !== Season.gauntletId) return 0;
    return Math.max(0, ...((await Deps.getRecord(userId, Season.gauntletId))?.guildCrestLevels ?? []));
}

export interface GauntletReward { catalog_id: string; quantity: number; type: "stacked" }

/**
 * [2026-11-07] POST /rewards/guild {account_id, gauntlet_id} (the Research Lab's "Claim rewards"): one Crest for each guild milestone
 * (every 5th level of the player's guild level) the player has not claimed this season, each paid once (idempotent transaction per
 * player, season and milestone) and then marked. Answers the rewards paid now, one entry per Crest (the captured original shape).
 */
export async function ClaimGauntletGuildRewards(userId: string, seasonId: string): Promise<GauntletReward[]> {
    const Season = GauntletSeasonNow();
    const Settings = Deps.settings();
    if (Season === undefined || Settings === undefined || (seasonId !== "" && seasonId !== Season.gauntletId)) return [];
    if (!GauntletEnabledFor(userId)) return [];
    const GuildLevel = await GuildLevelFor(userId, Season.gauntletId);
    const Due = GuildCrestLevelsDue(GuildLevel, await Deps.getRecord(userId, Season.gauntletId), Settings.crest.everyLevels);
    const Paid: GauntletReward[] = [];
    for (const Level of Due) {
        const Moved = await Deps.moveCurrency(userId, Transaction("gauntlet-guild-crest", userId, Season.gauntletId, Level),
            Settings.crest.catalogId, Settings.crest.quantity, "gauntlet-guild-crest");
        if (!Moved) {
            logger.warn(`[Gauntlet] guild Crest for guild level ${Level} not paid to ${userId} (${Season.gauntletId}); claimable again`);
            continue;
        }
        await UpdateRecord(userId, Season.gauntletId, (Current) => {
            const Next = MarkGuildCrestClaimed(Current, Level, new Date(Deps.now()).toISOString());
            return Next === Current ? undefined : Next;
        });
        for (let i = 0; i < Settings.crest.quantity; i++) Paid.push({ catalog_id: Settings.crest.catalogId, quantity: 1, type: "stacked" });
    }
    logger.info(`[Gauntlet] guild rewards claim user=${userId} season=${Season.gauntletId} guildLevel=${GuildLevel}`
        + ` due=[${Due.join(",")}] paid=${Paid.length}`);
    return Paid;
}
