/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test from "node:test";
import type { ActivityHuntRecord } from "../persistence/contracts/ActivityRepository";
import { LastSeenAt, PlayedWith, SessionOf, SummarizeHosting } from "./adminProfile";

// [2026-10-30] A profile's playtime (all kept days, today, 7 and 30 days), its sessions and
// the players it hunted with.

const NOW = Date.parse("2026-10-30T10:00:00.000Z");
const TTL = new Date("2027-12-01T00:00:00.000Z");

test("hosting: hunts and hubs hosted apart from playtime, in all and over 30 days; last seen from the game's touches", () => {
    const Rows = [
        { day: "2026-10-30", playtimeMinutes: 300, hostingMinutes: 40, huntsHosted: 2, hubHostingMinutes: 600.4, hubsHosted: 1, hubPlayersServed: 3,
            lastPlayedAt: "2026-10-30T09:59:00.000Z" },
        { day: "2026-09-01", hostingMinutes: 20, huntsHosted: 1, lastPlayedAt: "2026-09-01T10:00:00.000Z" }
    ];
    assert.deepEqual(SummarizeHosting(Rows, NOW), { totalMinutes: 660, days30Minutes: 640, huntMinutes: 60, hubMinutes: 600, huntsHosted: 3, hubsHosted: 1,
        hubPlayersServed: 3 });
    assert.equal(LastSeenAt(Rows), "2026-10-30T09:59:00.000Z");
});

test("a session is live while its last touch is within the session gap", () => {
    const Record = { _id: "a:1", userId: "a", startedAt: "2026-10-30T09:00:00.000Z", lastSeenAt: "2026-10-30T09:59:00.000Z", minutes: 58.6, ttlAt: TTL };
    assert.deepEqual(SessionOf(Record, NOW), { startedAt: Record.startedAt, lastSeenAt: Record.lastSeenAt, minutes: 59, live: true });
    assert.equal(SessionOf({ ...Record, lastSeenAt: "2026-10-30T09:40:00.000Z" }, NOW).live, false);
});

function Row(userId: string, ref: string, startedAt: string, role: ActivityHuntRecord["role"] = "participant"): ActivityHuntRecord {
    return { _id: `p2p:${ref}:${userId}:${role}`, userId, role, kind: "p2p" as ActivityHuntRecord["kind"], huntId: "ShatteredIsles_IslandA", huntRef: ref,
        startedAt, kills: 0, ttlAt: TTL };
}

test("played with: each hunt counts once per other player, who hosted is kept, most hunts first", () => {
    const Mine = [Row("me", "h1", "2026-10-29T10:00:00.000Z", "host"), Row("me", "h1", "2026-10-29T10:00:00.000Z"),
        Row("me", "h2", "2026-10-30T08:00:00.000Z"), Row("me", "h3", "2026-10-28T08:00:00.000Z")];
    const Rows = [...Mine,
        Row("ash", "h1", "2026-10-29T10:01:00.000Z"),
        Row("ash", "h2", "2026-10-30T08:00:00.000Z", "host"), Row("ash", "h2", "2026-10-30T08:00:00.000Z"),
        Row("kes", "h3", "2026-10-28T08:00:00.000Z"),
        Row("stranger", "h9", "2026-10-30T08:00:00.000Z")];
    assert.deepEqual(PlayedWith("me", Mine, Rows), [
        { userId: "ash", hunts: 2, lastAt: "2026-10-30T08:00:00.000Z", hostedByMe: 1, hostedByThem: 1 },
        { userId: "kes", hunts: 1, lastAt: "2026-10-28T08:00:00.000Z", hostedByMe: 0, hostedByThem: 0 }
    ]);
    assert.deepEqual(PlayedWith("me", [Row("me", "solo", "2026-10-30T08:00:00.000Z")], [Row("me", "solo", "2026-10-30T08:00:00.000Z")]), []);
});
