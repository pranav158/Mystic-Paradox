import assert from "node:assert/strict";
import test from "node:test";
import { BoardFromDay, BoardPeriodOf, GauntletBoardView, HostBoardPeriodOf, HostBoardView, PlaytimeBoardView, TrialsBoardsView } from "./adminLeaderboards";

// [2026-10-26] The dashboard's leaderboard views (controllers/adminLeaderboards.ts): the game's own ranking, with ids and names.

function Run(userId: string, runKey: string, completionMs: number, partySize: number, weapon = 1) {
    return { runKey, userId, trialRow: "Arena_MatchmakerHunt_Easy_001", reportedTrialId: "x", difficulty: 1, completionMs, objectivesCompleted: 3,
        weapon, playerRoleId: "", partySize, sessionId: "s", at: `2026-10-26T10:00:0${completionMs % 10}.000Z` };
}

test("Trials: each player's best solo run per weapon tab, and each team's best group run, ranked by time", () => {
    const View = TrialsBoardsView([
        Run("a", "r1", 300_000, 1, 1), Run("a", "r2", 250_000, 1, 1), Run("b", "r3", 280_000, 1, 3),
        Run("c", "r4", 400_000, 2), Run("d", "r4", 400_000, 2), Run("c", "r5", 350_000, 2), Run("d", "r5", 350_000, 2),
    ], (userId) => userId.toUpperCase());
    assert.deepEqual(View.solo.all.map((entry) => [entry.rank, entry.userId, entry.name, entry.timeMs]), [[1, "a", "A", 250_000], [2, "b", "B", 280_000]]);
    assert.deepEqual(View.solo.sword.map((entry) => entry.userId), ["b"]);
    assert.deepEqual(View.solo.hammer.map((entry) => entry.userId), ["a"]);
    assert.equal(View.group.length, 1, "one team, its best run");
    assert.equal(View.group[0]!.timeMs, 350_000);
    assert.deepEqual(View.group[0]!.members.map((member) => member.name).sort(), ["C", "D"]);
});

test("Gauntlet: players with a completed level, in the stored order, with their names", () => {
    const Record = (userId: string, highestLevel: number) => ({ userId, seasonId: "g1", highestLevel, bestRemainingSec: 30, bestAt: "2026-10-26T10:00:00.000Z",
        levelsCompleted: Array.from({ length: highestLevel }, (_, index) => index + 1), crestLevels: [], processedRuns: [] });
    const View = GauntletBoardView([Record("a", 12), Record("b", 9), Record("c", 0)] as any, (userId) => `n-${userId}`);
    assert.deepEqual(View.map((entry) => [entry.rank, entry.name, entry.level, entry.levelsCompleted]), [[1, "n-a", 12, 12], [2, "n-b", 9, 9]]);
});

// [2026-10-30]
test("periods: today, 7, 30 or all kept days (7 by default)", () => {
    const Now = Date.parse("2026-10-30T12:00:00.000Z");
    assert.equal(BoardFromDay("today", Now), "2026-10-30");
    assert.equal(BoardFromDay("7", Now), "2026-10-24");
    assert.equal(BoardFromDay(BoardPeriodOf("bogus"), Now), "2026-10-24");
    assert.equal(BoardFromDay("all", Now) < "2025-11-01", true);
});

test("playtime board: each player's own minutes in hunts ended in the period; host rows and older hunts count nothing", () => {
    const Ttl = new Date("2027-12-01T00:00:00.000Z");
    const Row = (userId: string, endedAt: string, extra: Record<string, unknown> = {}) => ({ _id: `${userId}:${endedAt}`, userId, role: "participant",
        kind: "realm", huntId: "ShatteredIsles_IslandA", huntRef: endedAt, startedAt: new Date(Date.parse(endedAt) - 3_600_000).toISOString(), endedAt,
        kills: 2, result: "completed", ttlAt: Ttl, ...extra }) as any;
    const Board = PlaytimeBoardView([
        Row("ash", "2026-10-30T11:00:00.000Z", { presenceMinutes: 20 }),
        Row("ash", "2026-10-29T11:00:00.000Z"),
        Row("kes", "2026-10-30T10:00:00.000Z", { presenceMinutes: 50 }),
        Row("kes", "2026-10-30T10:00:00.000Z", { role: "host" }),
        Row("old", "2026-10-01T10:00:00.000Z")
    ], "2026-10-24", (userId) => userId.toUpperCase());
    assert.deepEqual(Board.map((entry) => [entry.name, entry.minutes, entry.hunts, entry.kills]), [["ASH", 80, 2, 4], ["KES", 50, 1, 2]]);
});

// [2026-11-01] The beta board and the boards since the beta.
test("playtime board: the beta board takes only the hunts that ended before the beta's end, every other board only those since", () => {
    const Ttl = new Date("2027-01-01T00:00:00.000Z");
    const Row = (userId: string, endedAt: string, minutes: number) => ({ userId, role: "participant", kind: "realm", huntId: "ShatteredIsles_IslandA",
        huntRef: `${userId}-${endedAt}`, startedAt: new Date(Date.parse(endedAt) - 3_600_000).toISOString(), endedAt, kills: 0, result: "completed",
        ttlAt: Ttl, presenceMinutes: minutes }) as any;
    const Rows = [Row("ash", "2026-10-31T19:00:00.000Z", 60), Row("ash", "2026-10-31T21:00:00.000Z", 30), Row("kes", "2026-10-31T21:00:00.000Z", 45)];
    const End = Date.parse("2026-10-31T19:33:32.000Z");
    const Name = (userId: string) => userId.toUpperCase();
    assert.deepEqual(PlaytimeBoardView(Rows, "2026-10-01", Name, { before: End }).map((entry) => [entry.name, entry.minutes]), [["ASH", 60]]);
    assert.deepEqual(PlaytimeBoardView(Rows, "2026-10-01", Name, { notBefore: End }).map((entry) => [entry.name, entry.minutes]), [["KES", 45], ["ASH", 30]]);
    assert.equal(BoardPeriodOf("beta"), "beta");
    assert.equal(HostBoardPeriodOf("beta"), "7", "the host board has no beta board");
    assert.equal(HostBoardPeriodOf("all"), "all");
});

test("host board: hunts and hubs hosted from the hosting counters, most minutes first; a day with no hosting is no entry", () => {
    const Board = HostBoardView([
        { userId: "ash", day: "2026-10-29", hostingMinutes: 30, huntsHosted: 1, hubHostingMinutes: 200, hubsHosted: 1, hubPlayersServed: 4 },
        { userId: "ash", day: "2026-10-30", hubHostingMinutes: 100.4, hubsHosted: 1, hubPlayersServed: 1, playtimeMinutes: 500 },
        { userId: "kes", day: "2026-10-30", hostingMinutes: 45, huntsHosted: 2 },
        { userId: "lumen", day: "2026-10-30", playtimeMinutes: 900 }
    ], (userId) => userId);
    assert.deepEqual(Board.map((entry) => [entry.userId, entry.minutes, entry.huntMinutes, entry.hubMinutes, entry.huntsHosted, entry.hubsHosted,
        entry.hubPlayersServed, entry.lastDay]), [["ash", 330, 30, 300, 1, 2, 5, "2026-10-30"], ["kes", 45, 45, 0, 2, 0, 0, "2026-10-30"]]);
});

