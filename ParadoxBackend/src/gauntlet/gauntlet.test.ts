/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import type { GauntletProgressRecord } from "../persistence/mapping/domainTypes";
import {
    CombineGauntletLevel, CurrentGauntletSeason, GauntletSeasonAt, GauntletSeasonSettings, IsCrestLevel, ParseGauntletSeasonSettings,
    PreviousGauntletSeason, SplitGauntletLevel, UseGauntletSeasonSettingsForTest
} from "./gauntletSeason";
import {
    ApplyGauntletRun, GauntletGuildLeaderboardAnswer, GauntletProgressionAnswer, LevelAccessOf, MarkCrestPaid, MAX_REMAINING_SEC,
    NewGauntletProgress, PartyLevelAccess, PROCESSED_RUNS_KEPT
} from "./gauntletProgress";
import {
    CheckGauntletJoin, GauntletLeaderboard, GauntletLevelAccess, GauntletRunRequest, GauntletSeasonNow, PlainGauntletLevel,
    ProcessGauntletRunReport, RecordGauntletRun, SettleGauntletWallet, UseGauntletDepsForTest
} from "../controllers/gauntlet";
import type { HostSessionFacts } from "../extensions/p2p";
import { ReadGauntletRunBody, GauntletSeasonConfigPayload } from "../gauntletPayloads";

// [2026-10-18] Gauntlet backend: seasons, per-player progress, level access, the join check, the
// level-completed report with its Crests, the faded Crests, the leaderboard. No database: the controller runs on in-memory deps.

const WEEK = 7 * 24 * 60 * 60 * 1000;
const SETTINGS: GauntletSeasonSettings = {
    anchor: "2026-10-15T17:00:00.000Z",
    seasonWeeks: 8,
    lastChanceWeeks: 2,
    tables: [{ tableNumber: 3, finalLevel: 100 }],
    crest: { catalogId: "CURRENCY_GAUNTLET_COIN", fadedCatalogId: "CURRENCY_GAUNTLET_COIN_FADED", quantity: 1, everyLevels: 5 }
};
const ANCHOR = Date.parse(SETTINGS.anchor);

test("season settings: a valid file parses; anything incomplete gives no season", () => {
    assert.deepEqual(ParseGauntletSeasonSettings(SETTINGS)?.tables, SETTINGS.tables);
    assert.equal(ParseGauntletSeasonSettings(undefined), undefined);
    assert.equal(ParseGauntletSeasonSettings({ ...SETTINGS, anchor: "soon" }), undefined);
    assert.equal(ParseGauntletSeasonSettings({ ...SETTINGS, tables: [] }), undefined);
    assert.equal(ParseGauntletSeasonSettings({ ...SETTINGS, seasonWeeks: 0 }), undefined);
    assert.equal(ParseGauntletSeasonSettings({ ...SETTINGS, crest: { ...SETTINGS.crest, catalogId: "bad id" } }), undefined);
});

test("seasons follow each other from the anchor, 8 weeks each, and each id ends in its table number", () => {
    assert.equal(CurrentGauntletSeason(ANCHOR - 1, SETTINGS), undefined, "nothing before the anchor");
    const First = CurrentGauntletSeason(ANCHOR, SETTINGS)!;
    assert.equal(First.gauntletId, "gauntlet-20261015-season3");
    assert.equal(First.endMs - First.startMs, 8 * WEEK);
    assert.equal(First.lastChanceEndMs - First.endMs, 2 * WEEK);
    const Second = CurrentGauntletSeason(ANCHOR + 8 * WEEK + 1, SETTINGS)!;
    assert.equal(Second.index, 1);
    assert.equal(Second.gauntletId, "gauntlet-20261210-season3");
    assert.equal(PreviousGauntletSeason(Second, SETTINGS)?.gauntletId, First.gauntletId);
    assert.equal(PreviousGauntletSeason(First, SETTINGS), undefined);
    // The client reads the table number from the trailing digits of the id.
    assert.equal(/(\d+)$/.exec(Second.gauntletId)?.[1], "3");
    const Rotating = { ...SETTINGS, tables: [{ tableNumber: 2, finalLevel: 100 }, { tableNumber: 3, finalLevel: 100 }] };
    assert.deepEqual([0, 1, 2].map((index) => GauntletSeasonAt(Rotating, index).tableNumber), [2, 3, 2]);
});

test("level numbers split and combine as the game does (debug x 1e9 + table x 1e7 + level)", () => {
    assert.deepEqual(SplitGauntletLevel(120000042), { debug: false, tableNumber: 12, level: 42 });
    assert.deepEqual(SplitGauntletLevel(CombineGauntletLevel(3, 12)), { debug: false, tableNumber: 3, level: 12 });
    assert.deepEqual(SplitGauntletLevel(1_030_000_003), { debug: true, tableNumber: 3, level: 3 });
    assert.deepEqual(SplitGauntletLevel(7), { debug: false, tableNumber: 0, level: 7 });
    for (const bad of [0, -1, 1.5, Number.NaN, 3_000_000_000]) assert.equal(SplitGauntletLevel(bad), undefined, String(bad));
});

test("Crests: level 1 and every 5th level", () => {
    assert.deepEqual([1, 2, 4, 5, 6, 10, 15, 16].filter((level) => IsCrestLevel(level, 5)), [1, 5, 10, 15]);
});

test("a completed level raises access by one, keeps the best time of the highest level, and a replayed report changes nothing", () => {
    const NOW = "2026-10-20T00:00:00.000Z";
    let Record = NewGauntletProgress("u1", "s", NOW);
    assert.equal(LevelAccessOf(undefined, 100), 1);
    assert.equal(LevelAccessOf(Record, 100), 1);
    let Out = ApplyGauntletRun(Record, { level: 1, remainingSec: 100, runKey: "a", nowIso: NOW }, 5);
    assert.equal(Out.counted, true);
    assert.equal(Out.crestDue, true);
    Record = MarkCrestPaid(Out.next, 1, NOW);
    assert.equal(LevelAccessOf(Record, 100), 2);
    assert.equal(ApplyGauntletRun(Record, { level: 1, remainingSec: 999, runKey: "a", nowIso: NOW }, 5).counted, false, "replay");
    Out = ApplyGauntletRun(Record, { level: 1, remainingSec: 300, runKey: "b", nowIso: NOW }, 5);
    assert.equal(Out.crestDue, false, "a Crest is paid once per level and season");
    assert.equal(Out.next.bestRemainingSec, 300, "a better time on the highest level is kept");
    Out = ApplyGauntletRun(Out.next, { level: 2, remainingSec: 50, runKey: "c", nowIso: NOW }, 5);
    assert.equal(Out.next.highestLevel, 2);
    assert.equal(Out.next.bestRemainingSec, 50, "a new highest level starts its own best time");
    assert.deepEqual(Out.next.levelsCompleted, [1, 2]);
    assert.equal(ApplyGauntletRun(Out.next, { level: 2, remainingSec: 99_999, runKey: "d", nowIso: NOW }, 5).next.bestRemainingSec, MAX_REMAINING_SEC);
    assert.deepEqual(GauntletProgressionAnswer(Out.next), { personal_progression: 2, guild_progression: 0 }, "no guild: guild level 0");
    assert.deepEqual(GauntletProgressionAnswer(Out.next, 7), { personal_progression: 2, guild_progression: 7 });
    let Many = Out.next;
    for (let Index = 0; Index < PROCESSED_RUNS_KEPT + 10; Index++) {
        Many = ApplyGauntletRun(Many, { level: 1, remainingSec: 0, runKey: `k${Index}`, nowIso: NOW }, 5).next;
    }
    assert.equal(Many.processedRuns.length, PROCESSED_RUNS_KEPT);
});

test("a party's access is its lowest member's, capped at the final level + 1", () => {
    const At = (level: number): GauntletProgressRecord => ({ ...NewGauntletProgress("u", "s", "t"), highestLevel: level });
    assert.equal(PartyLevelAccess([At(10), At(3), undefined], 100), 1);
    assert.equal(PartyLevelAccess([At(10), At(3)], 100), 4);
    assert.equal(PartyLevelAccess([At(200)], 100), 101);
    assert.equal(PartyLevelAccess([], 100), 0);
});

// [2026-11-07] The original board: guilds only, each once with its best member's record (records come ranked from the store).
test("the leaderboard answer is one entry per guild with its best member's level and time; players in no guild are not listed", () => {
    const Row = (id: string, level: number, sec: number) => ({ ...NewGauntletProgress(id, "s", "t"), highestLevel: level, bestRemainingSec: sec });
    const Rows = [Row("loner", 12, 90), Row("a1", 9, 30), Row("b1", 9, 10), Row("a2", 8, 99), Row("b2", 0, 0)];
    const Guilds: Record<string, { guildId: string; name: string; nameplate: string }> = {
        a1: { guildId: "A", name: "Alpha", nameplate: "ALP" }, a2: { guildId: "A", name: "Alpha", nameplate: "ALP" },
        b1: { guildId: "B", name: "Beta", nameplate: "BET" }, b2: { guildId: "B", name: "Beta", nameplate: "BET" }
    };
    assert.deepEqual(GauntletGuildLeaderboardAnswer(Rows, (id) => Guilds[id], 100), [
        { guild_name: "Alpha", guild_nameplate: "ALP", level: 9, remaining_sec: 30 },
        { guild_name: "Beta", guild_nameplate: "BET", level: 9, remaining_sec: 10 }
    ]);
    assert.equal(GauntletGuildLeaderboardAnswer(Rows, (id) => Guilds[id], 1).length, 1, "at most `size` guilds");
});

test("the process_run body is read from every candidate key name, and a report without players, level or time is refused", () => {
    assert.deepEqual(ReadGauntletRunBody({ gauntlet_id: "g", players: ["a", "b", "a"], level: 30000003, remaining_sec: 120.7,
        data: { session_id: "S1" } }), { players: ["a", "b"], level: 30000003, remainingSec: 120, seasonId: "g", sessionId: "S1" });
    assert.deepEqual(ReadGauntletRunBody({ PlayerIDs: ["a"], GauntletLevel: 4, LevelTimeRemaining: 0 }), { players: ["a"], level: 4, remainingSec: 0 });
    assert.equal(ReadGauntletRunBody({ players: [], level: 1, remaining_sec: 1 }), undefined);
    assert.equal(ReadGauntletRunBody({ players: ["a"], level: 0, remaining_sec: 1 }), undefined);
    assert.equal(ReadGauntletRunBody({ players: ["a"], level: 1, remaining_sec: 2581 }), undefined);
    assert.equal(ReadGauntletRunBody({ players: ["a", "b", "c", "d", "e"], level: 1, remaining_sec: 1 }), undefined);
    assert.deepEqual(GauntletSeasonConfigPayload({ gauntletId: "g", startMs: ANCHOR, endMs: ANCHOR + WEEK }),
        { gauntlet_id: "g", start_at: "2026-10-15T17:00:00.000Z", end_at: "2026-10-22T17:00:00.000Z" });
});

// ---- the controller on in-memory dependencies ----

const ENV_KEYS = ["MYSTICPARADOX_GAUNTLET", "MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS"] as const;
const SavedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

interface World {
    records: Map<string, GauntletProgressRecord>;
    wallet: Map<string, number>;
    unlocked: Set<string>;
    moves: string[];
    now: number;
    failMoves?: boolean;
    /** [2026-11-07] Players' guilds (the board lists guilds only). */
    guilds?: Map<string, { guildId: string; name: string; nameplate: string; memberIds: string[] }>;
}

function Install(world: World): void {
    UseGauntletSeasonSettingsForTest(SETTINGS);
    UseGauntletDepsForTest({
        now: () => world.now,
        settings: () => SETTINGS,
        getRecord: async (userId, seasonId) => world.records.get(`${userId}::${seasonId}`),
        saveRecord: async (record, expected) => {
            const Key = `${record.userId}::${record.seasonId}`;
            const Current = world.records.get(Key);
            if (expected === undefined ? Current !== undefined : Current?.updateVersion !== expected) return undefined;
            world.records.set(Key, record);
            return record;
        },
        listSeason: async (seasonId) => [...world.records.values()].filter((record) => record.seasonId === seasonId && record.highestLevel > 0)
            .sort((a, b) => b.highestLevel - a.highestLevel || b.bestRemainingSec - a.bestRemainingSec || a.bestAt.localeCompare(b.bestAt)),
        hasGauntletUnlock: async (userId) => world.unlocked.has(userId),
        guildOf: async (userId) => world.guilds?.get(userId),
        displayName: async (userId) => `name-${userId}`,
        balance: async (userId, catalogId) => world.wallet.get(`${userId}:${catalogId}`) ?? 0,
        moveCurrency: async (userId, transactionId, catalogId, delta) => {
            if (world.failMoves) return false;
            if (world.moves.includes(transactionId)) return true;
            world.moves.push(transactionId);
            world.wallet.set(`${userId}:${catalogId}`, (world.wallet.get(`${userId}:${catalogId}`) ?? 0) + delta);
            return true;
        }
    });
}

function NewWorld(): World {
    return { records: new Map(), wallet: new Map(), unlocked: new Set(["u1", "u2"]), moves: [], now: ANCHOR + WEEK };
}

afterEach(() => {
    UseGauntletDepsForTest(undefined);
    UseGauntletSeasonSettingsForTest(undefined);
    for (const [key, value] of SavedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

test("level access: 0 with Gauntlet off, for another season's id or for a party with a non-tester; the party's lowest access otherwise", async () => {
    const World = NewWorld();
    Install(World);
    const Season = GauntletSeasonNow()!;
    process.env.MYSTICPARADOX_GAUNTLET = "off";
    assert.equal(await GauntletLevelAccess(Season.gauntletId, ["u1"]), 0);
    delete process.env.MYSTICPARADOX_GAUNTLET;
    assert.equal(await GauntletLevelAccess(Season.gauntletId, ["u1", "stranger"]), 1, "[2026-10-21] on by default: anyone, level 1 first");
    process.env.MYSTICPARADOX_GAUNTLET = "testers";
    process.env.MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS = "u1,u2";
    assert.equal(await GauntletLevelAccess(Season.gauntletId, ["u1"]), 1);
    assert.equal(await GauntletLevelAccess(Season.gauntletId, ["u1", "stranger"]), 0, "a party with a non-tester");
    assert.equal(await GauntletLevelAccess("ESC_SEASON_1", ["u1"]), 0, "another season id");
    World.records.set(`u1::${Season.gauntletId}`, { ...NewGauntletProgress("u1", Season.gauntletId, "t"), highestLevel: 6, updateVersion: 1 });
    assert.equal(await GauntletLevelAccess(Season.gauntletId, ["u1"]), 7);
    assert.equal(await GauntletLevelAccess(Season.gauntletId, ["u1", "u2"]), 1, "the party's lowest member");
});

test("the join check refuses a disabled party, a wrong table or debug level, a missing unlock and a locked level, and approves the rest", async () => {
    const World = NewWorld();
    Install(World);
    process.env.MYSTICPARADOX_GAUNTLET = "on";
    const Season = GauntletSeasonNow()!;
    assert.deepEqual(await CheckGauntletJoin(CombineGauntletLevel(3, 1), ["u1"]),
        { ok: true, gauntletLevel: 30000001, level: 1, seasonId: Season.gauntletId });
    assert.deepEqual(await CheckGauntletJoin(CombineGauntletLevel(2, 1), ["u1"]), { ok: false, reason: "GAUNTLET_LEVEL_INVALID" });
    assert.deepEqual(await CheckGauntletJoin(1_030_000_001, ["u1"]), { ok: false, reason: "GAUNTLET_LEVEL_INVALID" });
    assert.deepEqual(await CheckGauntletJoin(undefined, ["u1"]), { ok: false, reason: "GAUNTLET_LEVEL_INVALID" });
    assert.deepEqual(await CheckGauntletJoin(CombineGauntletLevel(3, 2), ["u1"]), { ok: false, reason: "GAUNTLET_LEVEL_LOCKED" });
    assert.deepEqual(await CheckGauntletJoin(CombineGauntletLevel(3, 1), ["u1", "u3"]), { ok: false, reason: "GAUNTLET_LOCKED" });
    process.env.MYSTICPARADOX_GAUNTLET = "testers";
    process.env.MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS = "u1";
    assert.deepEqual(await CheckGauntletJoin(CombineGauntletLevel(3, 1), ["u1", "u2"]), { ok: false, reason: "GAUNTLET_DISABLED" });
    UseGauntletSeasonSettingsForTest(null);
    UseGauntletDepsForTest({ settings: () => undefined });
    assert.deepEqual(await CheckGauntletJoin(CombineGauntletLevel(3, 1), ["u1"]), { ok: false, reason: "GAUNTLET_DISABLED" }, "no season");
});

test("a run report counts once per player, pays a Crest for level 1 once, and the board ranks by level then time", async () => {
    const World = NewWorld();
    World.guilds = new Map([["u1", { guildId: "G1", name: "Ones", nameplate: "ONE", memberIds: ["u1"] }],
        ["u2", { guildId: "G2", name: "Twos", nameplate: "TWO", memberIds: ["u2"] }]]);
    Install(World);
    process.env.MYSTICPARADOX_GAUNTLET = "on";
    const Season = GauntletSeasonNow()!;
    const First = await RecordGauntletRun({ players: ["u1", "u2"], level: 1, remainingSec: 200, runKey: "S1:1" });
    assert.deepEqual(First.map((result) => [result.userId, result.counted, result.crestPaid, result.highestLevel]),
        [["u1", true, true, 1], ["u2", true, true, 1]]);
    assert.equal(World.wallet.get("u1:CURRENCY_GAUNTLET_COIN"), 1);
    const Replay = await RecordGauntletRun({ players: ["u1"], level: 1, remainingSec: 999, runKey: "S1:1" });
    assert.equal(Replay[0]!.counted, false);
    assert.equal(World.wallet.get("u1:CURRENCY_GAUNTLET_COIN"), 1, "no second Crest");
    await RecordGauntletRun({ players: ["u1"], level: 1, remainingSec: 300, runKey: "S2:1" });
    assert.equal(World.wallet.get("u1:CURRENCY_GAUNTLET_COIN"), 1, "level 1 pays once per season");
    await RecordGauntletRun({ players: ["u2"], level: 2, remainingSec: 10, runKey: "S3:1" });
    assert.deepEqual((await GauntletLeaderboard(Season.gauntletId)).map((entry) => [entry.guild_name, entry.level, entry.remaining_sec]),
        [["Twos", 2, 10], ["Ones", 1, 300]], "one row per guild, ranked by level then time");
    assert.deepEqual(await GauntletLeaderboard("ESC_SEASON_1"), [], "another season's board is empty");
    assert.equal(PlainGauntletLevel(CombineGauntletLevel(3, 2), Season), 2);
    assert.equal(PlainGauntletLevel(2, Season), 2);
    assert.equal(PlainGauntletLevel(CombineGauntletLevel(2, 2), Season), undefined);
});

test("a Crest that cannot be paid stays unpaid on the record (the level is still counted)", async () => {
    const World = NewWorld();
    World.failMoves = true;
    Install(World);
    process.env.MYSTICPARADOX_GAUNTLET = "on";
    const Result = await RecordGauntletRun({ players: ["u1"], level: 5, remainingSec: 1, runKey: "S9:1" });
    assert.deepEqual([Result[0]!.counted, Result[0]!.crestPaid], [true, false]);
    assert.deepEqual(World.records.get(`u1::${GauntletSeasonNow()!.gauntletId}`)?.crestLevels, []);
});

test("after a season its unspent Crests become faded Crests once, and they expire once the Last Chance window is over", async () => {
    const World = NewWorld();
    Install(World);
    process.env.MYSTICPARADOX_GAUNTLET = "on";
    const FirstSeason = GauntletSeasonNow()!;
    await RecordGauntletRun({ players: ["u1"], level: 1, remainingSec: 1, runKey: "A" });
    World.wallet.set("u1:CURRENCY_GAUNTLET_COIN", 3);
    await SettleGauntletWallet("u1");
    assert.equal(World.wallet.get("u1:CURRENCY_GAUNTLET_COIN"), 3, "nothing moves during the season");

    World.now = FirstSeason.endMs + 1000;
    await SettleGauntletWallet("u1");
    assert.equal(World.wallet.get("u1:CURRENCY_GAUNTLET_COIN"), 0);
    assert.equal(World.wallet.get("u1:CURRENCY_GAUNTLET_COIN_FADED"), 3);
    await SettleGauntletWallet("u1");
    assert.equal(World.wallet.get("u1:CURRENCY_GAUNTLET_COIN_FADED"), 3, "once");
    assert.equal(World.records.get(`u1::${FirstSeason.gauntletId}`)?.fadedAmount, 3);

    World.now = FirstSeason.lastChanceEndMs + 1000;
    await SettleGauntletWallet("u1");
    assert.equal(World.wallet.get("u1:CURRENCY_GAUNTLET_COIN_FADED"), 0);
    assert.equal(typeof World.records.get(`u1::${FirstSeason.gauntletId}`)?.fadeExpiredAt, "string");
});

function HostRequest(facts: HostSessionFacts | undefined, denied: string[] = []): GauntletRunRequest & { tags: string[]; checked: string[] } {
    const tags: string[] = [];
    const checked: string[] = [];
    return {
        isHost: true, isGameserver: false, tags, checked,
        session: async () => facts,
        authorize: async (player) => {
            checked.push(player);
            return denied.includes(player) ? { status: 403, body: { code: "P2P_HOST_WRITE_DENIED" } } : undefined;
        },
        tag: async (player) => { tags.push(player); }
    };
}

const HUNT: HostSessionFacts = {
    sessionId: "S-1", generation: 1, isHub: false, huntDefinitionId: "CR19_PlayerHunt_Gauntlet", gauntletLevel: CombineGauntletLevel(3, 1),
    rosterAccountIds: ["u1", "u2"], createdAt: "2026-10-20T00:00:00Z"
};

test("process_run from a realm host: only its own Gauntlet hunt's approved level, only its players, each authorized and tagged, once", async () => {
    const World = NewWorld();
    Install(World);
    process.env.MYSTICPARADOX_GAUNTLET = "on";
    const Season = GauntletSeasonNow()!;
    const Body = { gauntlet_id: Season.gauntletId, players: ["u1", "u2"], gauntlet_level: CombineGauntletLevel(3, 1), remaining_sec: 321 };

    const Ok = HostRequest(HUNT);
    assert.equal((await ProcessGauntletRunReport(Body, Ok)).status, 200);
    assert.deepEqual(Ok.checked, ["u1", "u2"]);
    assert.deepEqual(Ok.tags, ["u1", "u2"]);
    assert.equal(World.records.get(`u1::${Season.gauntletId}`)?.highestLevel, 1);
    assert.equal(World.wallet.get("u2:CURRENCY_GAUNTLET_COIN"), 1);

    const Again = HostRequest(HUNT);
    assert.equal((await ProcessGauntletRunReport(Body, Again)).status, 200);
    assert.equal(World.wallet.get("u2:CURRENCY_GAUNTLET_COIN"), 1, "the same session is counted once");

    const Status = async (body: unknown, request: GauntletRunRequest) => {
        const Answer = await ProcessGauntletRunReport(body, request);
        return [Answer.status, (Answer.body as any)?.code];
    };
    assert.deepEqual(await Status({ ...Body, gauntlet_level: CombineGauntletLevel(3, 2) }, HostRequest(HUNT)), [403, "GAUNTLET_RUN_LEVEL_MISMATCH"]);
    assert.deepEqual(await Status({ ...Body, players: ["u1", "u9"] }, HostRequest(HUNT)), [403, "GAUNTLET_RUN_NOT_A_MEMBER"]);
    assert.deepEqual(await Status(Body, HostRequest({ ...HUNT, isHub: true })), [403, "GAUNTLET_RUN_NOT_A_GAUNTLET_HUNT"]);
    assert.deepEqual(await Status(Body, HostRequest({ ...HUNT, huntDefinitionId: "ShatteredIsles_IslandA" })), [403, "GAUNTLET_RUN_NOT_A_GAUNTLET_HUNT"]);
    assert.deepEqual(await Status(Body, HostRequest({ ...HUNT, gauntletLevel: undefined })), [403, "GAUNTLET_RUN_NOT_A_GAUNTLET_HUNT"]);
    assert.deepEqual(await Status(Body, HostRequest(undefined)), [403, "GAUNTLET_RUN_NOT_A_GAUNTLET_HUNT"]);
    assert.deepEqual(await Status(Body, HostRequest({ ...HUNT, sessionId: "S-2" }, ["u2"])), [403, "P2P_HOST_WRITE_DENIED"]);
    assert.deepEqual(await Status({ ...Body, gauntlet_id: "gauntlet-20990101-season3" }, HostRequest(HUNT)), [409, "GAUNTLET_SEASON_MISMATCH"]);
    assert.deepEqual(await Status({ players: ["u1"] }, HostRequest(HUNT)), [400, "GAUNTLET_RUN_INVALID"]);
    assert.deepEqual(await Status(Body, { ...HostRequest(HUNT), isHost: false }), [403, "GAUNTLET_RUN_FORBIDDEN"], "a player cannot report");
    process.env.MYSTICPARADOX_GAUNTLET = "off";
    assert.deepEqual(await Status(Body, HostRequest(HUNT)), [409, "GAUNTLET_NO_SEASON"]);
    process.env.MYSTICPARADOX_GAUNTLET = "testers";
    process.env.MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS = "u1";
    assert.deepEqual(await Status(Body, HostRequest(HUNT)), [403, "GAUNTLET_DISABLED"], "u2 is not a tester");
});

test("process_run from a gameserver key is trusted like a dedicated server and keyed by the report's session id", async () => {
    const World = NewWorld();
    Install(World);
    process.env.MYSTICPARADOX_GAUNTLET = "on";
    const Request: GauntletRunRequest = { isHost: false, isGameserver: true, session: async () => undefined,
        authorize: async () => undefined, tag: async () => undefined };
    const Body = { players: ["u1"], level: 3, remaining_sec: 10, data: { session_id: "phx-1" } };
    assert.equal((await ProcessGauntletRunReport(Body, Request)).status, 200);
    assert.deepEqual(World.records.get(`u1::${GauntletSeasonNow()!.gauntletId}`)?.processedRuns, ["gameserver:phx-1"]);
});
