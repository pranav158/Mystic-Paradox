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
    ApplyTrackerAdd, ApplyTrackerSave, ChangeWeaponTrackers, ReadWeaponTrackers, ValidWeaponId, WeaponTrackerRequestError, WeaponTrackersAnswer,
} from "./weaponTrackers";

// [2026-11-07] Weapon trackers: the add, the save and the read in the shapes the 1.14.7 game uses, stored per account and weapon.

const USER = "tracker-user-1";
const WEAPON = "PUILBQFXDDN5KSG7G3TB23E7CH";
const DODGES = "WeaponTracker_Dodges";

let Realm: TestRealm;
beforeEach(() => {
    Realm = OpenTestRealm("weapon-trackers");
    UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
});
afterEach(async () => {
    UsePersistenceForTest(undefined);
    await Realm.cleanup();
});

const Refused = (run: () => unknown) => assert.throws(run, (error: unknown) => error instanceof WeaponTrackerRequestError);

test("the add puts a tracker in its slot (the same tracker keeps its count), and the answer has weapon_trackers at the root", async () => {
    let Saved = await ChangeWeaponTrackers(USER, WEAPON, (before) => ApplyTrackerAdd(before, "4", { tracker_id: DODGES }));
    assert.deepEqual(Saved.trackers, [{ slot: 4, progress: 0, trackerId: DODGES }]);
    Saved = await ChangeWeaponTrackers(USER, WEAPON, (before) => ApplyTrackerSave(before, { weapon_trackers: [{ slot: 4, progress: 37, tracker_id: DODGES }] }));
    Saved = await ChangeWeaponTrackers(USER, WEAPON, (before) => ApplyTrackerAdd(before, "4", { tracker_id: DODGES }));
    assert.equal(Saved.trackers[0].progress, 37, "re-adding the same tracker keeps its count");
    Saved = await ChangeWeaponTrackers(USER, WEAPON, (before) => ApplyTrackerAdd(before, "4", { tracker_id: "WeaponTracker_Kills" }));
    assert.deepEqual(Saved.trackers, [{ slot: 4, progress: 0, trackerId: "WeaponTracker_Kills" }], "another tracker in the slot starts at 0");

    const Answer = WeaponTrackersAnswer(await ReadWeaponTrackers(USER, WEAPON)) as any;
    assert.deepEqual(Answer.weapon_trackers, [{ slot: 4, progress: 0, tracker_id: "WeaponTracker_Kills" }]);
    assert.deepEqual(Answer.payload.weapon_trackers, Answer.weapon_trackers);
    assert.deepEqual((WeaponTrackersAnswer(await ReadWeaponTrackers(USER, "OTHERWEAPON")) as any).weapon_trackers, []);
});

test("the save keeps the server's list, never lowers a count of the same tracker, and refuses bad input", async () => {
    await ChangeWeaponTrackers(USER, WEAPON, (before) => ApplyTrackerSave(before, {
        weapon_trackers: [{ slot: 4, progress: 120, tracker_id: DODGES }, { slot: 5, progress: 3, tracker_id: "WeaponTracker_Kills" }],
    }));
    const Saved = await ChangeWeaponTrackers(USER, WEAPON, (before) => ApplyTrackerSave(before, { weapon_trackers: [{ slot: 4, progress: 90, tracker_id: DODGES }] }));
    assert.deepEqual(Saved.trackers, [{ slot: 4, progress: 120, trackerId: DODGES }], "a stale count does not lower the stored one; slot 5 left");

    Refused(() => ApplyTrackerSave([], { weapon_trackers: "x" }));
    Refused(() => ApplyTrackerSave([], { weapon_trackers: [{ slot: 99, progress: 1, tracker_id: DODGES }] }));
    Refused(() => ApplyTrackerSave([], { weapon_trackers: [{ slot: 1, progress: -1, tracker_id: DODGES }] }));
    Refused(() => ApplyTrackerSave([], { weapon_trackers: [{ slot: 1, progress: 1, tracker_id: "bad id with spaces" }] }));
    Refused(() => ApplyTrackerAdd([], "abc", { tracker_id: DODGES }));
    Refused(() => ApplyTrackerAdd([], "4", {}));
});

test("a weapon owned by its catalogue id (underscores) takes trackers like an instanced one", async () => {
    // [2026-11-09] A test account's Existential Crisis is WP_GA_GLITTER: the add answered 400 and the game took the tracker off again.
    for (const Id of ["WP_GA_GLITTER", WEAPON, "WP_AC_HP09A_MAGIC_00"]) assert.ok(ValidWeaponId(Id), Id);
    for (const Id of ["", "WP:GA", "../WP", "WP GA", "WP-GA", "A".repeat(65), 42]) assert.ok(!ValidWeaponId(Id), String(Id));
    await ChangeWeaponTrackers(USER, "WP_GA_GLITTER", (before) => ApplyTrackerAdd(before, "4", { tracker_id: "WeaponTracker_DamageDealt" }));
    const Answer = WeaponTrackersAnswer(await ReadWeaponTrackers(USER, "WP_GA_GLITTER")) as any;
    assert.deepEqual(Answer.weapon_trackers, [{ slot: 4, progress: 0, tracker_id: "WeaponTracker_DamageDealt" }]);
});
