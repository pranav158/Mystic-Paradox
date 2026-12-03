import assert from "node:assert/strict";
import test from "node:test";
import {
    CountPurchasedLoadoutSlots,
    MAX_PURCHASED_LOADOUT_SLOTS,
    MAX_TOTAL_LOADOUT_SLOTS,
    NextPurchasedLoadoutSlotEntitlements,
    PLAYER_JOURNEY_LOADOUT_NODE_IDS,
    ResolveActiveLoadoutIndex,
    ResolvePlayerJourneyTotalLoadoutSlots,
    ResolveRequestedTotalLoadoutSlots,
    ResolveVisibleTotalLoadoutSlots,
    ResolveWireLoadoutSlotCounts
} from "./loadoutSlots";

test("legacy /unlock/2 row exposes two total slots instead of three", () => {
    assert.equal(ResolveVisibleTotalLoadoutSlots(3, undefined), 2);
});

test("legacy /unlock/1 row exposes only the default slot", () => {
    assert.equal(ResolveVisibleTotalLoadoutSlots(2, undefined), 1);
});

test("pre-multi-slot row still exposes its single default slot", () => {
    assert.equal(ResolveVisibleTotalLoadoutSlots(1, undefined), 1);
});

test("persisted entitlement hides dormant excess slot contents", () => {
    assert.equal(ResolveVisibleTotalLoadoutSlots(3, 2), 2);
});

test("first corrected unlock request replaces the legacy inferred entitlement", () => {
    assert.equal(ResolveRequestedTotalLoadoutSlots(undefined, 2), 2);
});

test("later stale lower-count requests do not relock legitimate slots", () => {
    assert.equal(ResolveRequestedTotalLoadoutSlots(3, 2), 3);
});

test("full capacity is six total slots", () => {
    assert.equal(ResolveRequestedTotalLoadoutSlots(5, 6), 6);
});

test("invalid zero-based total is rejected", () => {
    assert.throws(() => ResolveRequestedTotalLoadoutSlots(undefined, 0), RangeError);
});

test("persisted entitlement cannot exceed stored content", () => {
    assert.throws(() => ResolveVisibleTotalLoadoutSlots(2, 3), RangeError);
});

test("persisted active loadout survives travel", () => {
    assert.equal(ResolveActiveLoadoutIndex(3, 4), 3);
});

test("legacy loadout defaults to slot zero", () => {
    assert.equal(ResolveActiveLoadoutIndex(undefined, 4), 0);
});

test("invalid active loadout falls back to slot zero", () => {
    assert.equal(ResolveActiveLoadoutIndex(4, 4), 0);
    assert.equal(ResolveActiveLoadoutIndex(-1, 4), 0);
});

test("five unlocked Slayer's Path nodes grant one default plus five character slots", () => {
    assert.equal(ResolvePlayerJourneyTotalLoadoutSlots({
        LoadoutSlot_01: { node_status: 2 },
        LoadoutSlot_02: { node_status: 2 },
        LoadoutSlot_03: { node_status: 2 },
        LoadoutSlot_04: { node_status: 2 },
        LoadoutSlot_05: { node_status: 2 }
    }), 6);
});

test("locked-but-claimable Slayer's Path nodes do not grant a loadout slot yet", () => {
    assert.equal(ResolvePlayerJourneyTotalLoadoutSlots({
        LoadoutSlot_01: { node_status: 2 },
        LoadoutSlot_02: { node_status: 1 },
        LoadoutSlot_03: { node_status: 0 }
    }), 2);
});

test("missing Player Journey data keeps only the default loadout", () => {
    assert.equal(ResolvePlayerJourneyTotalLoadoutSlots(undefined), 1);
});

// [2026-10-08] Wire split: the default slot is a CHARACTER slot (AArchonLoadout::ResolveProgressionLoadoutSlotUnlocks,
// 1.14.7 RVA 0x01BB2E20, requests (1 + unlocked conditions) - NumCharacterLoadoutSlots whenever > 0).
// [2026-11-02] Bought slots are account slots: account (bought)/9, so the "More Slots" tile offers the rest.
test("wire counts put the path slots in the character bucket and the bought ones in the account bucket", () => {
    assert.deepEqual(ResolveWireLoadoutSlotCounts(6), { num_account_slots: 0, max_account_slots: 9, num_character_slots: 6, max_character_slots: 6 });
    assert.deepEqual(ResolveWireLoadoutSlotCounts(1), { num_account_slots: 0, max_account_slots: 9, num_character_slots: 1, max_character_slots: 6 });
    assert.deepEqual(ResolveWireLoadoutSlotCounts(9, 3), { num_account_slots: 3, max_account_slots: 9, num_character_slots: 6, max_character_slots: 6 });
    assert.deepEqual(ResolveWireLoadoutSlotCounts(3, 2), { num_account_slots: 2, max_account_slots: 9, num_character_slots: 1, max_character_slots: 6 });
    assert.deepEqual(ResolveWireLoadoutSlotCounts(15, 9), { num_account_slots: 9, max_account_slots: 9, num_character_slots: 6, max_character_slots: 6 });
    // A row not grown to its bought slots yet: the counts still add up to the slots sent.
    const NotGrown = ResolveWireLoadoutSlotCounts(2, 4);
    assert.equal(NotGrown.num_account_slots + NotGrown.num_character_slots, 2);
    assert.equal(NotGrown.num_character_slots, 1);
});

test("native unlock delta is zero and every total, cap and tile count is unchanged for U = 0..5", () => {
    for (let U = 0; U <= 5; U++) {
        const Nodes = Object.fromEntries(PLAYER_JOURNEY_LOADOUT_NODE_IDS.slice(0, U).map((Id) => [Id, { node_status: 2 }]));
        const Total = ResolvePlayerJourneyTotalLoadoutSlots(Nodes);
        for (let Bought = 0; Bought <= MAX_PURCHASED_LOADOUT_SLOTS; Bought++) {
            const Wire = ResolveWireLoadoutSlotCounts(Total + Bought, Bought);
            assert.equal((1 + U) - Wire.num_character_slots, 0, `resolve delta at U=${U} bought=${Bought}`);
            assert.equal(Wire.num_account_slots + Wire.num_character_slots, Total + Bought, `SetNumLoadoutSlots total at U=${U} bought=${Bought}`);
            assert.equal(Wire.max_account_slots + Wire.max_character_slots, MAX_TOTAL_LOADOUT_SLOTS, `MaxNumLoadoutSlots at U=${U}`);
            assert.equal(Wire.max_character_slots - Wire.num_character_slots, 5 - U, `locked tiles at U=${U}`);
            assert.equal(Wire.max_account_slots - Wire.num_account_slots, 9 - Bought, `More Slots tile at U=${U} bought=${Bought}`);
        }
        assert.equal((1 + U) - Math.max(0, Total - 1), 1, `old split always looped at U=${U}`);
    }
});

test("wire counts clamp invalid inputs to the 1..15 entitlement range", () => {
    for (const Bad of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.equal(ResolveWireLoadoutSlotCounts(Bad).num_character_slots, 1, `input ${Bad}`);
    }
    // More slots than the path gives with nothing bought (legacy excess): the character bucket stays at 6.
    const Excess = ResolveWireLoadoutSlotCounts(7);
    assert.equal(Excess.num_character_slots, 6);
    assert.equal(Excess.num_account_slots, 1);
    assert.equal(ResolveWireLoadoutSlotCounts(6.9).num_character_slots, 6);
    assert.equal(ResolveWireLoadoutSlotCounts(99, 99).num_account_slots, 9);
});

// [2026-11-02] Bought slots are mp_loadout_slot_01..09 entitlements: counted once each, the next free numbers granted, 9 at most.
test("bought loadout slots are counted from their entitlements and capped at 9", () => {
    assert.equal(MAX_PURCHASED_LOADOUT_SLOTS, 9);
    assert.equal(MAX_TOTAL_LOADOUT_SLOTS, 15);
    assert.equal(CountPurchasedLoadoutSlots([]), 0);
    assert.equal(CountPurchasedLoadoutSlots(["mp_loadout_slot_01", "mp_loadout_slot_03", "mp_loadout_slot_03", "pet_bunny",
        "mp_loadout_slot_10", "mp_loadout_slot_00", "mp_loadout_slot_x"]), 2);
    assert.deepEqual(NextPurchasedLoadoutSlotEntitlements(["mp_loadout_slot_01", "mp_loadout_slot_03"], 2),
        ["mp_loadout_slot_02", "mp_loadout_slot_04"]);
    const All = NextPurchasedLoadoutSlotEntitlements([], 9);
    assert.equal(All.length, 9);
    assert.throws(() => NextPurchasedLoadoutSlotEntitlements(All, 1), /loadout slot limit/);
    assert.throws(() => NextPurchasedLoadoutSlotEntitlements([], 10), /loadout slot limit/);
    assert.throws(() => NextPurchasedLoadoutSlotEntitlements([], 0), /loadout slot limit/);
});
