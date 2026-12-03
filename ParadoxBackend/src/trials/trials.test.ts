/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test, { after, afterEach } from "node:test";
import { GetCurrentTrialsWeek } from "../../../shared/hunt-manifest";
import type { HostSessionFacts } from "../extensions/p2p";
import type { LauncherAccountRecord } from "../persistence/contracts/LauncherAccountRepository";
import type { TrialsRunRecord } from "../persistence/mapping/domainTypes";
import { OpenTestRealm } from "../persistence/sqlite/testSupport";
import {
    ProcessTrialsRunReport, TrialsAllAnswer, TrialsGroupBoardAnswer, TrialsGroupEntryAnswer, TrialsRunRequest, TrialsSoloBoardAnswer,
    TrialsSoloEntryAnswer, UseTrialsDepsForTest
} from "../controllers/trials";
import { GroupBoard, ReadPageRequest, ReadTrialsRunBody, ResolveTrialRow, SoloBoard, TRIALS_MAX_COMPLETION_MS } from "./trialsBoards";

// [2026-10-23] Trials leaderboards: the hunt server's won-trial report, the week's row, the solo and group boards, the guild tab and the
// player's own entries. The controller runs on in-memory deps; the store runs on a SQLite realm.

const NOW = Date.parse("2026-10-23T12:00:00.000Z");
const ROTATION = 7 * 24 * 60;
const WEEK = GetCurrentTrialsWeek(NOW, ROTATION);
const ROW = `Arena_MatchmakerHunt_Hard_${WEEK}`;

interface World {
    runs: Map<string, TrialsRunRecord>;
    guilds: Map<string, string[]>;
}

function Install(world: World): void {
    UseTrialsDepsForTest({
        now: () => NOW,
        rotationMinutes: () => ROTATION,
        insertRun: async (record) => {
            const Id = `${record.runKey}::${record.userId}`;
            if (world.runs.has(Id)) return false;
            world.runs.set(Id, record);
            return true;
        },
        listTrial: async (trialRow) => [...world.runs.values()].filter((run) => run.trialRow === trialRow)
            .sort((a, b) => a.completionMs - b.completionMs || a.at.localeCompare(b.at)),
        displayName: async (userId) => userId === "gone" ? undefined : `Name-${userId}`,
        guildMembers: async (userId) => [...world.guilds.values()].find((members) => members.includes(userId))
    });
}

afterEach(() => UseTrialsDepsForTest(undefined));

function Body(members: Array<[string, number]>, completionMs: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        difficulty: 0, completion_time: completionMs, objectives_completed: 3, trial_id: "Arena_MatchmakerHunt_Hard_0001",
        session_id: "647472_rel-1.14.7_shipping/abc",
        party_members: members.map(([accountId, weapon]) => ({ phx_account_id: accountId, platform_name: "spoofed", weapon,
            player_role_id: "PR_BASTION", platform: "WIN" })),
        ...extra
    };
}

const HUNT: HostSessionFacts = {
    sessionId: "S-1", generation: 1, isHub: false, huntDefinitionId: "CR19_PlayerHunt_Arena_Hard", matchmakerHuntId: ROW,
    hostAccountId: "h", rosterAccountIds: ["h", "a", "b", "c", "d"], createdAt: new Date(NOW - 30 * 60 * 1000).toISOString()
};

function HostRequest(facts: HostSessionFacts | undefined, denied: string[] = []): TrialsRunRequest & { tags: string[]; checked: string[] } {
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

function Run(runKey: string, userId: string, completionMs: number, partySize: number, weapon = 1, at = "2026-10-23T10:00:00.000Z"): TrialsRunRecord {
    return { runKey, userId, trialRow: ROW, reportedTrialId: "Arena_MatchmakerHunt_Hard_0001", difficulty: 0, completionMs,
        objectivesCompleted: 3, weapon, playerRoleId: "PR_BASTION", partySize, sessionId: `g/${runKey}`, at };
}

test("the report: the game's keys are read; a missing field, a duplicate player, a long run or a party of five is refused", () => {
    const Read = ReadTrialsRunBody(Body([["a", 3], ["b", 6]], 125000));
    assert.deepEqual(Read, { difficulty: 0, completionMs: 125000, objectivesCompleted: 3, trialId: "Arena_MatchmakerHunt_Hard_0001",
        sessionId: "647472_rel-1.14.7_shipping/abc",
        members: [{ accountId: "a", weapon: 3, playerRoleId: "PR_BASTION" }, { accountId: "b", weapon: 6, playerRoleId: "PR_BASTION" }] });
    assert.equal(ReadTrialsRunBody(Body([], 1000)), undefined);
    assert.equal(ReadTrialsRunBody(Body([["a", 1], ["a", 1]], 1000)), undefined);
    assert.equal(ReadTrialsRunBody(Body([["a", 1]], TRIALS_MAX_COMPLETION_MS + 1)), undefined);
    assert.equal(ReadTrialsRunBody(Body([["a", 1], ["b", 1], ["c", 1], ["d", 1], ["e", 1]], 1000)), undefined);
    assert.equal(ReadTrialsRunBody({ ...Body([["a", 1]], 1000), trial_id: undefined }), undefined);
    assert.equal(ReadTrialsRunBody([]), undefined);
});

test("the week's row: a row id is itself; the game's four-digit form names the week running now; anything else names nothing", () => {
    assert.equal(ResolveTrialRow("Arena_MatchmakerHunt_Elite_042", NOW, ROTATION), "Arena_MatchmakerHunt_Elite_042");
    assert.equal(ResolveTrialRow("Arena_MatchmakerHunt_Hard_0001", NOW, ROTATION), ROW);
    assert.equal(ResolveTrialRow("Arena_MatchmakerHunt_Hard_0007", NOW, ROTATION), ROW, "the game's week count is not the rotation's week");
    assert.equal(ResolveTrialRow("Arena_MatchmakerHunt_Elite_New_0075", NOW, ROTATION), `Arena_MatchmakerHunt_Elite_${WEEK}`);
    assert.equal(ResolveTrialRow("CR19_PlayerHunt_Arena_Hard", NOW, ROTATION), undefined);
    assert.equal(ResolveTrialRow(undefined, NOW, ROTATION), undefined);
    assert.equal(ResolveTrialRow("Arena_MatchmakerHunt_Hard_0001", NOW + ROTATION * 60_000, ROTATION),
        `Arena_MatchmakerHunt_Hard_${GetCurrentTrialsWeek(NOW + ROTATION * 60_000, ROTATION)}`, "next week, next row");
});

test("the boards: a player's best solo run, the weapon tabs, each team's best group run, fastest first", () => {
    const Rows = [
        Run("r1", "a", 90000, 1, 1), Run("r2", "a", 80000, 1, 3), Run("r3", "b", 85000, 1, 1),
        Run("g1", "a", 70000, 2), Run("g1", "b", 70000, 2),
        Run("g2", "b", 60000, 2), Run("g2", "a", 60000, 2),
        Run("g3", "c", 65000, 2), Run("g3", "a", 65000, 2)
    ];
    assert.deepEqual(SoloBoard(Rows).map((row) => [row.userId, row.completionMs]), [["a", 80000], ["b", 85000]]);
    assert.deepEqual(SoloBoard(Rows, 1).map((row) => [row.userId, row.completionMs]), [["b", 85000], ["a", 90000]], "the hammer tab");
    assert.deepEqual(GroupBoard(Rows).map((run) => run.runKey), ["g2", "g3"], "a and b keep their best team run only");
    assert.deepEqual(ReadPageRequest({ page: 2, page_size: 500 }), { page: 2, pageSize: 100 });
    assert.deepEqual(ReadPageRequest(undefined), { page: 0, pageSize: 100 });
});

test("a realm host's report: only its own Trials hunt, its row's kind, its players, each authorized and tagged, once", async () => {
    const World: World = { runs: new Map(), guilds: new Map() };
    Install(World);
    const Ok = HostRequest(HUNT);
    assert.equal((await ProcessTrialsRunReport(Body([["a", 1], ["b", 3]], 125000), Ok)).status, 200);
    assert.deepEqual(Ok.checked, ["a", "b"]);
    assert.deepEqual(Ok.tags, ["a", "b"]);
    const Stored = World.runs.get("S-1:1::a")!;
    assert.equal(Stored.trialRow, ROW, "kept under the hunt's own weekly row");
    assert.equal(Stored.partySize, 2);
    assert.equal(Stored.hostAccountId, "h");
    assert.equal((await ProcessTrialsRunReport(Body([["a", 1], ["b", 3]], 99000), HostRequest(HUNT))).status, 200);
    assert.equal(World.runs.get("S-1:1::a")!.completionMs, 125000, "the same session counts once");

    const Status = async (body: unknown, request: TrialsRunRequest) => {
        const Answer = await ProcessTrialsRunReport(body, request);
        return [Answer.status, (Answer.body as any)?.code];
    };
    const Good = Body([["a", 1]], 125000);
    assert.deepEqual(await Status({ ...Good, trial_id: "Arena_MatchmakerHunt_Elite_0001" }, HostRequest(HUNT)), [403, "TRIALS_RUN_TRIAL_MISMATCH"]);
    assert.deepEqual(await Status(Body([["a", 1], ["z", 1]], 125000), HostRequest(HUNT)), [403, "TRIALS_RUN_NOT_A_MEMBER"]);
    assert.deepEqual(await Status(Good, HostRequest({ ...HUNT, isHub: true })), [403, "TRIALS_RUN_NOT_A_TRIALS_HUNT"]);
    assert.deepEqual(await Status(Good, HostRequest({ ...HUNT, matchmakerHuntId: "Adventure_IslandA" })), [403, "TRIALS_RUN_NOT_A_TRIALS_HUNT"]);
    assert.deepEqual(await Status(Good, HostRequest(undefined)), [403, "TRIALS_RUN_NOT_A_TRIALS_HUNT"]);
    assert.deepEqual(await Status(Body([["a", 1]], 60 * 60 * 1000), HostRequest({ ...HUNT, sessionId: "S-2" })), [403, "TRIALS_RUN_TOO_LONG"],
        "an hour-long run in a hunt 30 minutes old");
    assert.deepEqual(await Status(Good, HostRequest({ ...HUNT, sessionId: "S-3" }, ["a"])), [403, "P2P_HOST_WRITE_DENIED"]);
    assert.deepEqual(await Status({ difficulty: 0 }, HostRequest(HUNT)), [400, "TRIALS_RUN_INVALID"]);
    assert.deepEqual(await Status(Good, { ...HostRequest(HUNT), isHost: false }), [403, "TRIALS_RUN_FORBIDDEN"], "a player cannot report");

    // An id in a form not seen yet is kept under the hunt's own row.
    assert.equal((await ProcessTrialsRunReport({ ...Good, trial_id: "Scheduled_Arena_Hunt_001" }, HostRequest({ ...HUNT, sessionId: "S-4" }))).status, 200);
    assert.equal(World.runs.get("S-4:1::a")?.trialRow, ROW);
});

test("a gameserver key is trusted like a dedicated server and keyed by the report's session id", async () => {
    const World: World = { runs: new Map(), guilds: new Map() };
    Install(World);
    const Request: TrialsRunRequest = { isHost: false, isGameserver: true, session: async () => undefined,
        authorize: async () => undefined, tag: async () => undefined };
    assert.equal((await ProcessTrialsRunReport(Body([["a", 1]], 50000), Request)).status, 200);
    assert.equal(World.runs.get("gameserver:647472_rel-1.14.7_shipping/abc::a")?.trialRow, ROW);
});

test("/all: world boards per weapon and group, the asker's guild boards, our names instead of the host's", async () => {
    const World: World = { runs: new Map(), guilds: new Map([["G1", ["a", "c"]]]) };
    Install(World);
    for (const Row of [Run("r1", "a", 80000, 1, 3), Run("r2", "b", 70000, 1, 1), Run("r3", "gone", 75000, 1, 1),
        Run("g1", "a", 60000, 2), Run("g1", "b", 60000, 2), Run("g2", "b", 50000, 2), Run("g2", "d", 50000, 2)]) {
        World.runs.set(`${Row.runKey}::${Row.userId}`, Row);
    }
    const Answer = (await TrialsAllAnswer({ difficulty: 0, page: 0, page_size: 100, trial_id: "Arena_MatchmakerHunt_Hard_0001",
        target_platforms: [] }, "c")).body as any;
    assert.equal(Answer.code, null);
    const World_ = Answer.payload.world;
    assert.deepEqual(World_.solo.all.entries.map((entry: any) => [entry.rank, entry.phx_account_id, entry.platform_name]),
        [[1, "b", "Name-b"], [2, "gone", "Slayer"], [3, "a", "Name-a"]]);
    assert.deepEqual(World_.solo.sword.entries.map((entry: any) => entry.phx_account_id), ["a"]);
    assert.deepEqual(World_.solo.hammer.entries.map((entry: any) => entry.phx_account_id), ["b", "gone"]);
    assert.deepEqual(World_.solo.strikers.entries, []);
    assert.deepEqual(Object.keys(World_.solo), ["all", "sword", "hammer", "axe", "chainblades", "pike", "repeaters", "strikers"]);
    assert.deepEqual(World_.group.entries.map((entry: any) => [entry.rank, entry.completion_time, entry.entries.map((m: any) => m.phx_account_id)]),
        [[1, 50000, ["b", "d"]], [2, 60000, ["a", "b"]]]);
    assert.deepEqual(Answer.payload.guild.solo.all.entries.map((entry: any) => entry.phx_account_id), ["a"], "guild G1: a and c");
    assert.deepEqual(Answer.payload.guild.group.entries.map((entry: any) => entry.session_id), ["g/g1"]);
    assert.equal(Answer.payload.trial_id, "Arena_MatchmakerHunt_Hard_0001");

    const NoGuild = (await TrialsAllAnswer({ trial_id: ROW }, "b")).body as any;
    assert.deepEqual(NoGuild.payload.guild, {}, "no guild: the empty object the original service sent");
    const Unknown = (await TrialsAllAnswer({ trial_id: "nothing" }, "b")).body as any;
    assert.deepEqual(Unknown.payload.world.solo.all.entries, []);
});

test("/solo, /group and the player's own entries: ranks, pages, and {} for a player with no run", async () => {
    const World: World = { runs: new Map(), guilds: new Map() };
    Install(World);
    for (const Row of [Run("r1", "a", 80000, 1), Run("r2", "b", 70000, 1), Run("r3", "c", 90000, 1),
        Run("g1", "a", 60000, 2), Run("g1", "b", 60000, 2)]) {
        World.runs.set(`${Row.runKey}::${Row.userId}`, Row);
    }
    const Solo = (await TrialsSoloBoardAnswer({ trial_id: ROW, page: 1, page_size: 1 })).body as any;
    assert.deepEqual(Solo.payload.entries.map((entry: any) => [entry.rank, entry.phx_account_id]), [[2, "a"]]);
    assert.equal(Solo.payload.page, 1);
    const Group = (await TrialsGroupBoardAnswer({ trial_id: ROW })).body as any;
    assert.equal(Group.payload.entries.length, 1);

    const Mine = (await TrialsSoloEntryAnswer({ difficulty: 0, trial_id: "Arena_MatchmakerHunt_Hard_0003", phx_account_id: "c" }, "c")).body as any;
    assert.deepEqual([Mine.payload.rank, Mine.payload.completion_time, Mine.payload.trial_id], [3, 90000, "Arena_MatchmakerHunt_Hard_0001"]);
    assert.deepEqual(((await TrialsSoloEntryAnswer({ trial_id: ROW }, "nobody")).body as any).payload, {});
    const Team = (await TrialsGroupEntryAnswer({ trial_id: ROW }, "b")).body as any;
    assert.deepEqual([Team.payload.rank, Team.payload.entries.length], [1, 2]);
    assert.deepEqual(((await TrialsGroupEntryAnswer({ trial_id: ROW }, "c")).body as any).payload, {});
});

const Cleanups: Array<() => Promise<void>> = [];
after(async () => { for (const Cleanup of Cleanups) await Cleanup(); });

test("the SQLite store: one record per player and run, a week's board fastest first, and an account deletion takes its records", async () => {
    const Realm = OpenTestRealm("trials-runs");
    Cleanups.push(Realm.cleanup);
    const { repos } = Realm;
    assert.equal(await repos.trialsRuns.insertIfAbsent(Run("g1", "victim", 70000, 2)), true);
    assert.equal(await repos.trialsRuns.insertIfAbsent(Run("g1", "victim", 10000, 2)), false, "the same run and player once");
    await repos.trialsRuns.insertIfAbsent(Run("g1", "other", 70000, 2));
    await repos.trialsRuns.insertIfAbsent(Run("r1", "other", 50000, 1, 1, "2026-10-23T11:00:00.000Z"));
    await repos.trialsRuns.insertIfAbsent({ ...Run("x", "other", 1000, 1), trialRow: "Arena_MatchmakerHunt_Elite_001" });
    assert.deepEqual((await repos.trialsRuns.listTrial(ROW, 10)).map((run) => [run.runKey, run.userId, run.completionMs]),
        [["r1", "other", 50000], ["g1", "victim", 70000], ["g1", "other", 70000]]);
    assert.equal((await repos.trialsRuns.listTrial(ROW, 1)).length, 1);

    const Account: LauncherAccountRecord = {
        userId: "victim", email: "victim@example.test", displayNameNormalized: "victim", displayName: "Victim", passwordHash: "x",
        status: "active", approvalStatus: "approved", roles: ["player"], createdAt: "2026-10-01T00:00:00.000Z", usernameSet: true
    };
    await repos.launcherAccounts.create(Account);
    const Result = await repos.admin.deletePlayerData("victim", {
        id: "tombstone-trials", actorUserId: "admin", targetUserId: "victim", action: "PLAYER_DELETE", ip: "127.0.0.1", requestId: "r",
        createdAt: "2026-10-23T12:00:00.000Z"
    });
    assert.equal(Result.deletedCounts.trialsRuns, 1);
    assert.deepEqual((await repos.trialsRuns.listTrial(ROW, 10)).map((run) => run.userId), ["other", "other"], "the other player's records stay");
});
