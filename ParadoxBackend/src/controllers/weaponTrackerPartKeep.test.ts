/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { IsWeaponTrackerApplySource, KeepWeaponTrackerParts, RunInventoryTransaction } from "./inventory";
import { UsePersistenceForTest } from "../persistence";
import { OpenTestRealm, TestRealm } from "../persistence/sqlite/testSupport";

// [2026-11-08] Applying a weapon tracker makes the game consume the (durable) tracker part; the part must stay owned, or the loadout
// check resets the tracker slot. Every other removal, in that transaction or any other, still applies.

const USER = "tracker-user";
const CHARACTER = "tracker-character";
const TRACKER = { instanceId: "TRACKERINSTANCE1", catalogId: "PART_WT_DODGES", itemData: null, updateVersion: 1 };
const OTHER = { instanceId: "OTHERINSTANCE1", catalogId: "PART_GA_PASSIVE_METER", itemData: null, updateVersion: 1 };
const APPLY_SOURCE = "UWeaponTrackerComponent::AddWeaponTrackerToBackend::<lambda_661181f75b68306ace4e6a152bf46568>::operator ()";

let Realm: TestRealm;

async function Setup(): Promise<void> {
    const Now = "2026-11-08T00:00:00.000Z";
    await Realm.repos.characters.create({ characterId: CHARACTER, userId: USER, createdDate: Now, lastModifiedDate: Now, name: "n", updateVersion: 1, data: "{}" });
    await Realm.repos.inventories.create({ characterId: CHARACTER, userId: USER, revision: 0, stackedItems: "[]",
        instancedItems: JSON.stringify([TRACKER, OTHER]) });
}

async function StoredIds(): Promise<string[]> {
    const Items = JSON.parse((await Realm.repos.inventories.findByCharacterId(CHARACTER))!.instancedItems);
    return Items.map((Item: any) => Item.instanceId).sort();
}

beforeEach(() => {
    Realm = OpenTestRealm("weapon-tracker-keep");
    UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
});

afterEach(async () => {
    UsePersistenceForTest(undefined);
    await Realm.cleanup();
});

test("the apply source is recognised; other sources are not", () => {
    assert.equal(IsWeaponTrackerApplySource(APPLY_SOURCE), true);
    assert.equal(IsWeaponTrackerApplySource("quickslot"), false);
    assert.equal(IsWeaponTrackerApplySource(undefined), false);
});

test("KeepWeaponTrackerParts drops tracker parts from a removal list, by the stored catalog id", () => {
    const Result = KeepWeaponTrackerParts([TRACKER, OTHER], [{ instanceId: TRACKER.instanceId }, { instanceId: OTHER.instanceId }]);
    assert.deepEqual(Result.kept, ["PART_WT_DODGES"]);
    assert.deepEqual(Result.remove, [{ instanceId: OTHER.instanceId }]);
    // An entry that names its catalog id itself is matched too.
    assert.deepEqual(KeepWeaponTrackerParts([], [{ instanceId: "X", catalogId: "PART_WT_KILLS" }]).kept, ["PART_WT_KILLS"]);
});

test("the consume after applying a tracker keeps the part and does not report it removed", async () => {
    await Setup();
    const Result: any = await RunInventoryTransaction(USER, CHARACTER, "TXN-APPLY-1", [], [], [{ instanceId: TRACKER.instanceId }], [], [],
        { ownershipAlreadyValidated: true, keepWeaponTrackerParts: true });
    assert.deepEqual(await StoredIds(), [OTHER.instanceId, TRACKER.instanceId].sort());
    assert.deepEqual(Result.removedInstancedItems, []);
});

test("without the flag, and for other items with it, removals still apply", async () => {
    await Setup();
    await RunInventoryTransaction(USER, CHARACTER, "TXN-APPLY-2", [], [], [{ instanceId: TRACKER.instanceId }, { instanceId: OTHER.instanceId }], [], [],
        { ownershipAlreadyValidated: true, keepWeaponTrackerParts: true });
    assert.deepEqual(await StoredIds(), [TRACKER.instanceId]);

    await RunInventoryTransaction(USER, CHARACTER, "TXN-OTHER-1", [], [], [{ instanceId: TRACKER.instanceId }], [], [],
        { ownershipAlreadyValidated: true });
    assert.deepEqual(await StoredIds(), []);
});
