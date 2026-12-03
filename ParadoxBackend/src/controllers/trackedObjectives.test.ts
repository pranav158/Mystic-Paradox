/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { UsePersistenceForTest } from "../persistence";
import { OpenTestRealm, TestRealm } from "../persistence/sqlite/testSupport";
import {
    DEFAULT_TRACKED_SET, DescribeCraftables, GetTrackedObjectives, ParseTrackedObjectives, SaveTrackedObjectives, TrackedObjectivesPayload,
} from "./trackedObjectives";

// [2026-10-20] Tracked quests and craftables are kept per account: what the game posts is what it reads back.

const NOW = "2026-10-20T06:00:00.000Z";
let Realm: TestRealm;

beforeEach(() => {
    Realm = OpenTestRealm("tracked-objectives");
    UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
});

afterEach(async () => {
    UsePersistenceForTest(undefined);
    await Realm.cleanup();
});

test("the game's post is kept within bounds; unknown fields and other accounts' ids are dropped", () => {
    const Record = ParseTrackedObjectives("acct-1", {
        phx_account_id: "someone-else",
        current_set: "quest_slayer_links",
        omitted_quests: ["A1"],
        tracked_quests: ["C83DE8BA43AFEC86BE2A588BE3F990E8", 7, "", "x".repeat(129)],
        tracked_craftables: ["WEAPON_HAMMER_X", { item: "ARMOUR_HEAD_Y", count: 2 }, { big: "y".repeat(3000) }, null, true],
        extra: "ignored",
    }, NOW);
    assert.deepEqual(Record, {
        userId: "acct-1",
        currentSet: "quest_slayer_links",
        omittedQuests: ["A1"],
        trackedQuests: ["C83DE8BA43AFEC86BE2A588BE3F990E8"],
        trackedCraftables: ["WEAPON_HAMMER_X", { item: "ARMOUR_HEAD_Y", count: 2 }],
        updatedAt: NOW,
    });
    assert.equal(ParseTrackedObjectives("a", { tracked_quests: Array.from({ length: 150 }, (_, i) => `Q${i}`) }, NOW).trackedQuests.length, 100);
    assert.equal(ParseTrackedObjectives("a", "not an object", NOW).currentSet, DEFAULT_TRACKED_SET);
    assert.equal(DescribeCraftables([]), "none");
    assert.equal(DescribeCraftables([{ item: "x", count: 1 }]), "object keys=[item,count]");
    assert.equal(DescribeCraftables(["x"]), "string");
});

test("a saved set is read back as the game's payload; an account with none gets the empty default", async () => {
    assert.deepEqual(TrackedObjectivesPayload("acct-1", await GetTrackedObjectives("acct-1")), {
        current_set: DEFAULT_TRACKED_SET, omitted_quests: [], phx_account_id: "acct-1", tracked_craftables: [], tracked_quests: [],
    });
    await SaveTrackedObjectives(ParseTrackedObjectives("acct-1", { current_set: "set-a", tracked_quests: ["Q1", "Q2"], tracked_craftables: ["C1"] }, NOW));
    await SaveTrackedObjectives(ParseTrackedObjectives("acct-2", { tracked_quests: ["OTHER"] }, NOW));
    assert.deepEqual(TrackedObjectivesPayload("acct-1", await GetTrackedObjectives("acct-1")), {
        current_set: "set-a", omitted_quests: [], phx_account_id: "acct-1", tracked_craftables: ["C1"], tracked_quests: ["Q1", "Q2"],
    });
    // The next post replaces the whole set (the game sends all of it each time).
    await SaveTrackedObjectives(ParseTrackedObjectives("acct-1", { current_set: "set-a", tracked_quests: [], tracked_craftables: ["C1", "C2"] }, NOW));
    const After = await GetTrackedObjectives("acct-1");
    assert.deepEqual([After?.trackedQuests, After?.trackedCraftables], [[], ["C1", "C2"]]);
    assert.deepEqual((await GetTrackedObjectives("acct-2"))?.trackedQuests, ["OTHER"], "accounts are kept apart");
});
