/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test from "node:test";
import type { PackDeliveryLine, PackDeliveryRecord } from "../persistence/contracts/PackDeliveryRepository";
import type { TrialsRunRecord } from "../persistence/mapping/domainTypes";
import {
    EndedTrialsWeeks, ParseTrialsTitleDifficulties, TRIALS_AWARD_GRACE_MS, TRIALS_TITLE_TOP100, TRIALS_TITLE_TOP5,
    TRIALS_WEAPON_TITLES, TrialsTitleAwards, TrialsWeekAwards, TrialsWeekOf
} from "./trialsTitleAwards";

// [2026-10-30] The weekly Trials title awards: which week has ended, who earns which title on a week's solo boards, and that a pass queues
// one delivery per player and week, never twice.

const ROTATION = 7 * 24 * 60;
const WEEK_MS = ROTATION * 60_000;
// The week of 22-29 Oct 2026 (buckets start on Thursdays 00:00 UTC).
const BUCKET = Math.floor(Date.parse("2026-10-23T12:00:00.000Z") / WEEK_MS);
const WEEK = TrialsWeekOf(BUCKET, ROTATION);

let Seq = 0;
function Run(userId: string, ms: number, weapon: number, extra: Partial<TrialsRunRecord> = {}): TrialsRunRecord {
    Seq += 1;
    return { runKey: `r${Seq}`, userId, trialRow: `Arena_MatchmakerHunt_Hard_${WEEK.row}`, reportedTrialId: "Arena_MatchmakerHunt_Hard_0001",
        difficulty: 1, completionMs: ms, objectivesCompleted: 3, weapon, playerRoleId: "", partySize: 1, sessionId: `s${Seq}`,
        at: new Date(WEEK.startMs + 3_600_000).toISOString(), ...extra };
}

test("the week: buckets start on Thursday 00:00 UTC; a week pays once the grace after its end has passed", () => {
    assert.equal(new Date(WEEK.startMs).toISOString(), "2026-10-22T00:00:00.000Z");
    assert.equal(new Date(WEEK.endMs).toISOString(), "2026-10-29T00:00:00.000Z");
    assert.deepEqual(EndedTrialsWeeks(WEEK.endMs + TRIALS_AWARD_GRACE_MS - 1, ROTATION).map((week) => week.bucket), [BUCKET - 1, BUCKET - 2]);
    assert.deepEqual(EndedTrialsWeeks(WEEK.endMs + TRIALS_AWARD_GRACE_MS, ROTATION).map((week) => week.bucket), [BUCKET, BUCKET - 1]);
});

test("the difficulties: Hard and Elite by default, a list, off, and a bad value keeps the default", () => {
    assert.deepEqual(ParseTrialsTitleDifficulties(undefined), ["Hard", "Elite"]);
    assert.deepEqual(ParseTrialsTitleDifficulties("elite"), ["Elite"]);
    assert.deepEqual(ParseTrialsTitleDifficulties("Easy, Hard"), ["Easy", "Hard"]);
    assert.deepEqual(ParseTrialsTitleDifficulties("off"), []);
    assert.deepEqual(ParseTrialsTitleDifficulties("Nightmare"), ["Hard", "Elite"]);
});

test("the titles: top 5 The Dauntless (and Trials Champion), top 100 Trials Champion, each weapon tab its champion; group and old runs pay nothing", () => {
    const Runs: TrialsRunRecord[] = [];
    // Seven solo players with repeaters (6) or strikers (7); p1 fastest.
    for (let Index = 1; Index <= 7; Index += 1) Runs.push(Run(`p${Index}`, 60_000 + Index * 1000, Index % 2 === 0 ? 7 : 6));
    Runs.push(Run("p1", 90_000, 6));                                                                 // a slower run of p1 changes nothing
    Runs.push(Run("g1", 10_000, 6, { partySize: 2, runKey: "group" }), Run("g2", 10_000, 6, { partySize: 2, runKey: "group" }));
    Runs.push(Run("old", 1_000, 6, { at: new Date(WEEK.startMs - 1).toISOString() }));             // the row's run of another week
    Runs.push(Run("late", 2_000, 6, { at: new Date(WEEK.endMs + 60_000).toISOString() }));         // reported just after the end: counts
    const Awards = new Map(TrialsWeekAwards(new Map([["Hard", Runs]]), WEEK).map((award) => [award.userId, award]));
    assert.equal(Awards.has("g1") || Awards.has("old"), false);
    assert.deepEqual(Awards.get("late")?.titles, [TRIALS_TITLE_TOP100, TRIALS_TITLE_TOP5, TRIALS_WEAPON_TITLES[6]!].sort());
    assert.deepEqual(Awards.get("p1")?.titles, [TRIALS_TITLE_TOP100, TRIALS_TITLE_TOP5, TRIALS_WEAPON_TITLES[6]!].sort());
    assert.deepEqual(Awards.get("p2")?.titles, [TRIALS_TITLE_TOP100, TRIALS_TITLE_TOP5, TRIALS_WEAPON_TITLES[7]!].sort());
    assert.deepEqual(Awards.get("p5")?.titles, [TRIALS_TITLE_TOP100, TRIALS_WEAPON_TITLES[6]!].sort(), "6th overall: no The Dauntless");
    assert.deepEqual(Awards.get("p1")?.places, ["Hard: 2nd overall", "Hard: 2nd Repeaters"]);
    assert.equal(Awards.size, 8);
});

test("a pass queues one delivery per player and week, pays players out of the game now, and never twice", async () => {
    const Queue = new Map<string, { userId: string; lines: PackDeliveryLine[]; reason: string }>();
    const PaidNow: string[] = [];
    const Rows: Record<string, TrialsRunRecord[]> = { [`Arena_MatchmakerHunt_Hard_${WEEK.row}`]: [Run("a", 50_000, 6), Run("b", 51_000, 7)] };
    const Make = () => new TrialsTitleAwards({
        now: () => WEEK.endMs + TRIALS_AWARD_GRACE_MS + 1,
        rotationMinutes: () => ROTATION,
        difficulties: () => ["Hard", "Elite"],
        listTrial: async (row) => Rows[row] ?? [],
        queue: async (input) => {
            const Existing = Queue.has(input.deliveryId);
            if (!Existing) Queue.set(input.deliveryId, { userId: input.userId, lines: input.lines, reason: input.reason });
            return { delivery: { deliveryId: input.deliveryId, status: "pending" } as PackDeliveryRecord, queued: !Existing };
        },
        deliverNow: async (userId) => {
            PaidNow.push(userId);
        },
        isOnline: (userId) => userId === "b"
    });
    const Awards = Make();
    const First = await Awards.pass();
    assert.deepEqual(First, { weeks: 2, players: 2, queued: 2, alreadyQueued: 0 });
    assert.deepEqual([...Queue.keys()].sort(), [`trials:${BUCKET}:a`, `trials:${BUCKET}:b`]);
    assert.deepEqual(Queue.get(`trials:${BUCKET}:a`)?.lines.map((line) => line.name), ["Trials Champion", "The Dauntless", "Repeaters Champion"]);
    assert.match(Queue.get(`trials:${BUCKET}:a`)!.reason, /Trials week of 2026-10-22 .*Hard: 1st overall, Hard: 1st Repeaters/);
    assert.deepEqual(PaidNow, ["a"], "b is in the game: paid at the next Play");
    assert.deepEqual(await Awards.pass(), { weeks: 0, players: 0, queued: 0, alreadyQueued: 0 }, "this process paid those weeks");
    assert.deepEqual(await Make().pass(), { weeks: 2, players: 2, queued: 0, alreadyQueued: 2 }, "a restart finds them queued");
    assert.equal(Queue.size, 2);
});
