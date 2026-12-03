/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { RunInventoryTransaction, UpdateInstancedItem } from "./inventory";
import { InsufficientBalanceError } from "./wallet";
import { AETHERHEART_ID, DropUnpaidSurge, GateSurgeSave, IsPowerSurgeCharge, ItemLevelOf, PlanSurgeRevert, ResetPowerSurgeForTest, WithItemLevel } from "./powerSurge";
import { UsePersistenceForTest } from "../persistence";
import { OpenTestRealm, TestRealm } from "../persistence/sqlite/testSupport";

// [2026-11-04] A Power Surge is a save that raises the item's level, then a charge (Notes, one Aetherheart, parts). The raise is stored only
// once the charge is paid; a refused charge leaves the item at its old level.

const USER = "surge-user";
const CHARACTER = "surge-character";
const ITEM = "SURGE-ITEM-1";
const CATALOG = "AR_SURGETEST_HELM";
const NOTES = "CURRENCY_NOTES";
let Realm: TestRealm;

const Data = (level: number, extra = "none") => `{"TransmogCatalogID":"None","CurrentLevel":${level},"CurrentXP":0,"EquippedCells":"${extra}"}`;
const Charge = (id: string) => ({ id, removeStacked: [{ catalogId: NOTES, quantity: 10000 }, { catalogId: AETHERHEART_ID, quantity: 1 }] });

async function Setup(hearts: number): Promise<void> {
    const Now = "2026-11-04T00:00:00.000Z";
    await Realm.repos.characters.create({ characterId: CHARACTER, userId: USER, createdDate: Now, lastModifiedDate: Now, name: "n", updateVersion: 1, data: "{}" });
    await Realm.repos.inventories.create({ characterId: CHARACTER, userId: USER, revision: 0, stackedItems: "[]",
        instancedItems: JSON.stringify([{ instanceId: ITEM, catalogId: CATALOG, itemData: Data(0), updateVersion: 1 }]) });
    await Realm.repos.wallets.createIfMissing({ userId: USER, balances: { [NOTES]: 50000, [AETHERHEART_ID]: hearts } });
}

async function Stored(): Promise<any> {
    const Items = JSON.parse((await Realm.repos.inventories.findByCharacterId(CHARACTER))!.instancedItems);
    return Items.find((Item: any) => Item.instanceId === ITEM);
}

async function Hearts(): Promise<number> {
    return (await Realm.repos.wallets.findByUserId(USER))?.balances[AETHERHEART_ID] ?? 0;
}

/** The surge charge as POST /inventory runs it: a refused one drops the held raise. */
async function RunCharge(id: string, save: any[] = []): Promise<boolean> {
    const C = Charge(id);
    try {
        await RunInventoryTransaction(USER, CHARACTER, C.id, [], [], [], C.removeStacked, save,
            { ownershipAlreadyValidated: true, powerSurgeCharge: true });
        return true;
    } catch (Err) {
        DropUnpaidSurge(USER, (Err as Error).name);
        if (!(Err instanceof InsufficientBalanceError)) throw Err;
        return false;
    }
}

beforeEach(() => {
    ResetPowerSurgeForTest();
    Realm = OpenTestRealm("power-surge");
    UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
});

afterEach(async () => {
    UsePersistenceForTest(undefined);
    ResetPowerSurgeForTest();
    await Realm.cleanup();
});

test("item level helpers read and rewrite CurrentLevel only", () => {
    assert.equal(ItemLevelOf(Data(12)), 12);
    assert.equal(ItemLevelOf(""), undefined);
    assert.equal(ItemLevelOf("{\"CurrentXP\":3}"), undefined);
    assert.equal(ItemLevelOf("not json"), undefined);
    assert.equal(WithItemLevel(Data(15, "cells"), 0), Data(0, "cells"), "the rest of the text is kept as written");
});

test("a surge charge is a *recipe source that removes an Aetherheart and adds no item", () => {
    const Removes = Charge("x").removeStacked;
    assert.equal(IsPowerSurgeCharge("armorrecipe", Removes, []), true);
    assert.equal(IsPowerSurgeCharge("weaponpartrecipe", Removes, undefined), true);
    assert.equal(IsPowerSurgeCharge("armorrecipe", Removes, [{ catalogId: "AR_X" }]), false, "crafting a new item");
    assert.equal(IsPowerSurgeCharge("cellrecipe", [{ catalogId: "CURRENCY_CELLDUST", quantity: 500 }], []), false);
    assert.equal(IsPowerSurgeCharge("armorrecipe", [{ catalogId: NOTES, quantity: 10000 }], []), false, "no Aetherheart");
    assert.equal(IsPowerSurgeCharge(undefined, Removes, []), false);
});

test("the gate holds a level raise and passes every other save", () => {
    const Existing = { instanceId: ITEM, catalogId: CATALOG, itemData: Data(0), updateVersion: 1 };
    const Raise = GateSurgeSave(Existing, { ...Existing, itemData: Data(15, "a"), updateVersion: 2 }, USER, CHARACTER);
    assert.equal(ItemLevelOf(Raise.stored.itemData), 0);
    assert.equal(Raise.stored.itemData, Data(0, "a"), "the save's other fields are stored");
    assert.equal(ItemLevelOf(Raise.reported.itemData), 15, "the game is answered with what it sent");
    assert.deepEqual(Raise.held && { from: Raise.held.fromLevel, to: Raise.held.level }, { from: 0, to: 15 });

    const Same = GateSurgeSave(Existing, { ...Existing, itemData: Data(0, "b") }, USER, CHARACTER);
    assert.equal(Same.held, undefined);
    assert.equal(Same.stored.itemData, Data(0, "b"));

    const NoData = GateSurgeSave({ ...Existing, itemData: null }, { ...Existing, itemData: Data(15) }, USER, CHARACTER);
    assert.equal(ItemLevelOf(NoData.stored.itemData), 0, "an item with no stored level starts at 0");
});

// [2026-11-07] The Randall/Armstrong/Thunderbird/Mint weapons list a starting upgrade level of 10 in the catalog, but the game saves their
// surge at CurrentLevel 1 like every other item (test server, 7 Nov: four such surges with 0 Aetherhearts stayed surged after a relog).
test("a weapon whose catalog row starts at 10 is still held when a surge saves it at level 1", () => {
    const Crafted = { instanceId: ITEM, catalogId: "WP_EB_MINT", itemData: Data(0), updateVersion: 1 };
    const Surge = GateSurgeSave(Crafted, { ...Crafted, itemData: Data(1) }, USER, CHARACTER);
    assert.deepEqual(Surge.held && { from: Surge.held.fromLevel, to: Surge.held.level }, { from: 0, to: 1 });
    assert.equal(ItemLevelOf(Surge.stored.itemData), 0);
    const Plan = PlanSurgeRevert({ ...Crafted, itemData: Data(1) }, "WP_EB_MINT");
    assert.deepEqual({ status: Plan.status, to: Plan.to }, { status: "revert", to: 0 }, "a free surge of one goes back to 0");
});

test("a revert plan puts a surged item back to its starting level and leaves everything else alone", () => {
    const Item = { instanceId: ITEM, catalogId: CATALOG, itemData: Data(15, "cells"), updateVersion: 4 };
    const Plan = PlanSurgeRevert(Item, CATALOG);
    assert.deepEqual({ status: Plan.status, from: Plan.from, to: Plan.to }, { status: "revert", from: 15, to: 0 });
    assert.equal(Plan.itemData, Data(0, "cells"), "only the level changes");
    assert.equal(PlanSurgeRevert({ ...Item, itemData: Data(0) }, CATALOG).status, "unsurged");
    assert.equal(PlanSurgeRevert(Item, "AR_SOMETHING_ELSE").status, "changed", "the id now holds another item");
    assert.equal(PlanSurgeRevert({ ...Item, itemData: "" }, CATALOG).status, "no-level");
});

test("after a revert, the game server saving the surged level again does not bring it back", async () => {
    await Setup(0);
    // The item as a free surge left it, then reverted the way scripts/revert_free_surges.ts does it.
    const Before = await Realm.repos.inventories.findByCharacterId(CHARACTER);
    const Surged = [{ instanceId: ITEM, catalogId: CATALOG, itemData: Data(15, "c"), updateVersion: 2 }];
    await Realm.repos.inventories.updateBothIfRevisionMatches(CHARACTER, JSON.stringify(Surged), Before!.stackedItems, Before!.revision ?? 0);
    const Plan = PlanSurgeRevert(await Stored(), CATALOG);
    const Current = await Realm.repos.inventories.findByCharacterId(CHARACTER);
    await Realm.repos.inventories.updateBothIfRevisionMatches(CHARACTER, JSON.stringify([{ ...Surged[0], itemData: Plan.itemData }]),
        Current!.stackedItems, Current!.revision ?? 0);
    assert.equal(ItemLevelOf((await Stored()).itemData), 0);
    await UpdateInstancedItem(CHARACTER, USER, ITEM, CATALOG, Data(15, "c2"), 3);
    assert.equal(ItemLevelOf((await Stored()).itemData), 0, "an unpaid raise is held, not stored");
});

test("a surge whose charge is refused (no Aetherheart) leaves the item at its old level", async () => {
    await Setup(0);
    const Answer = await UpdateInstancedItem(CHARACTER, USER, ITEM, CATALOG, Data(15, "slotted"), 2);
    assert.equal(ItemLevelOf(Answer.itemData), 15, "the save is answered as sent");
    assert.equal(await RunCharge("charge-refused"), false);
    const Item = await Stored();
    assert.equal(ItemLevelOf(Item.itemData), 0);
    assert.equal(Item.itemData, Data(0, "slotted"), "the save's other fields were kept");

    // The game server still holds the surged item and saves it again later (a cell change): the level is still not paid.
    await UpdateInstancedItem(CHARACTER, USER, ITEM, CATALOG, Data(15, "slotted-2"), 3);
    const Later = await Stored();
    assert.equal(ItemLevelOf(Later.itemData), 0);
    assert.equal(Later.itemData, Data(0, "slotted-2"));
});

test("a paid surge raises the stored level and spends the Aetherheart", async () => {
    await Setup(1);
    await UpdateInstancedItem(CHARACTER, USER, ITEM, CATALOG, Data(15), 2);
    assert.equal(ItemLevelOf((await Stored()).itemData), 0, "held until paid");
    assert.equal(await RunCharge("charge-paid"), true);
    assert.equal(ItemLevelOf((await Stored()).itemData), 15);
    assert.equal(await Hearts(), 0);

    // A second surge with no Aetherheart left is refused and changes nothing.
    await UpdateInstancedItem(CHARACTER, USER, ITEM, CATALOG, Data(16), 3);
    assert.equal(await RunCharge("charge-second"), false);
    assert.equal(ItemLevelOf((await Stored()).itemData), 15);
});

test("a charge that lands before its save still pays for it", async () => {
    await Setup(1);
    assert.equal(await RunCharge("charge-first"), true);
    await UpdateInstancedItem(CHARACTER, USER, ITEM, CATALOG, Data(15), 2);
    assert.equal(ItemLevelOf((await Stored()).itemData), 15);
});

test("a save inside the charge transaction is paid by it", async () => {
    await Setup(1);
    assert.equal(await RunCharge("charge-with-save", [{ instanceId: ITEM, catalogId: CATALOG, itemData: Data(15), updateVersion: 2 }]), true);
    assert.equal(ItemLevelOf((await Stored()).itemData), 15);
});

test("a save inside a refused charge transaction stores nothing", async () => {
    await Setup(0);
    assert.equal(await RunCharge("charge-with-save-refused", [{ instanceId: ITEM, catalogId: CATALOG, itemData: Data(15), updateVersion: 2 }]), false);
    assert.equal(ItemLevelOf((await Stored()).itemData), 0);
});
