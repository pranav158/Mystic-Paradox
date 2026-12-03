/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-11-04] Slayer Link (services/slayerLink.ts): the game's pool draw from game-data/slayer_link_rewards.json, the levels, and a
// link's life against a temporary SQLite realm (request, answers, XP while partied, the end, the rewards, the delete).

import assert from "node:assert/strict";
import test, { after, before, beforeEach } from "node:test";
import { UsePersistenceForTest } from "../persistence";
import { OpenTestRealm, TestRealm } from "../persistence/sqlite/testSupport";
import {
    AnswerSlayerLinkInvite, ApplyLinkXp, ClaimSlayerLinkRewards, DeleteSlayerLinks, DrawPrizePool, GetSlayerLinkStatus, LinkLevel,
    LINK_DURATION_HOURS, SendSlayerLinkInvite, SlayerLinkAvailability, SlayerLinkError, SlayerLinkHuntPassXp, SlayerLinkRewardTableData,
    SlayerLinkTrackProgress, UseSlayerLinkDepsForTest,
} from "./slayerLink";
import type { SlayerLinkPrize, SlayerLinkSlotRecord } from "../persistence";

let Realm: TestRealm;
const HOUR = 60 * 60 * 1000;
let Now = Date.parse("2026-11-04T12:00:00Z");
const Friends = new Set(["alice|bob", "bob|alice", "alice|carol", "carol|alice"]);
let Parties: Record<string, string[]> = {};
const Grants: { userId: string; linkId: string; prizes: SlayerLinkPrize[] }[] = [];

/** A small deterministic generator, so a draw is the same on every run. */
function Seeded(seed: number): () => number {
    let State = seed >>> 0;
    return () => {
        State = (State * 1664525 + 1013904223) >>> 0;
        return State / 0x100000000;
    };
}

before(() => {
    Realm = OpenTestRealm("slayer-link");
    UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
});

after(async () => {
    UseSlayerLinkDepsForTest(undefined);
    UsePersistenceForTest(undefined);
    await Realm.cleanup();
});

beforeEach(() => {
    Parties = {};
    Grants.length = 0;
    UseSlayerLinkDepsForTest({
        now: () => Now,
        random: Seeded(7),
        areFriends: async (a, b) => Friends.has(`${a}|${b}`),
        partyMembers: async (userId) => Parties[userId] ?? [userId],
        heldAccessories: async () => new Set<string>(),
        grant: async (userId, linkId, prizes) => { Grants.push({ userId, linkId, prizes }); return true; },
    });
});

async function Refusal(work: Promise<unknown>): Promise<string> {
    try { await work; } catch (Err) { if (Err instanceof SlayerLinkError) return Err.code; throw Err; }
    return "accepted";
}

test("the pool is the game's: 5, 4, 2 and 1 prizes of classes 0-3, no row twice, a held accessory left out", (t) => {
    const Table = SlayerLinkRewardTableData();
    if (Table === undefined) { t.skip("game-data/slayer_link_rewards.json is not present"); return; }
    assert.deepEqual(Table.classesToDraw, [5, 4, 2, 1]);
    assert.equal(Table.maxRewards, 4);
    // The same item and amount can sit in two classes (Aetherdust 60, patrol chest tokens 5, bounty tokens 2 and 3), so the classes are
    // counted on a copy whose rows carry their own ids.
    const Tagged = { ...Table, rewards: Table.rewards.map((Row) => ({ ...Row, catalogId: `${Row.class}|${Row.id}|${Row.catalogId}` })) };
    for (let Seed = 1; Seed <= 50; Seed++) {
        const Pool = DrawPrizePool(Tagged, Seeded(Seed), (Id) => Id.endsWith("|AC_HEAD_CROWN"));
        assert.equal(Pool.length, 12);
        assert.ok(Pool.every((Prize) => Prize.received_for_level === -1));
        assert.ok(!Pool.some((Prize) => Prize.catalog_id.endsWith("|AC_HEAD_CROWN")), "a crown already held is never drawn");
        assert.equal(new Set(Pool.map((Prize) => Prize.catalog_id)).size, 12, "no row twice");
        const Counts = [0, 0, 0, 0];
        for (const Prize of Pool) Counts[Number(Prize.catalog_id.split("|")[0])]++;
        assert.deepEqual(Counts, [5, 4, 2, 1], `seed ${Seed}`);
    }
    assert.equal(DrawPrizePool(Table, Seeded(3), () => false).length, 12);
    const WithCrown = Array.from({ length: 400 }, (_, Seed) => DrawPrizePool(Table, Seeded(Seed + 1000), () => false))
        .filter((Pool) => Pool.some((Prize) => Prize.catalog_id === "AC_HEAD_CROWN")).length;
    assert.ok(WithCrown > 40 && WithCrown < 130, `about 1 pool in 5 holds the crown (${WithCrown} of 400)`);
});

test("levels are 5, 400, 800 and 1,600 XP; each level draws the next prize; XP stops at 1,600", () => {
    assert.deepEqual([0, 4, 5, 399, 400, 799, 800, 1599, 1600, 9999].map(LinkLevel), [0, 0, 1, 1, 2, 2, 3, 3, 4, 4]);
    const Slot: SlayerLinkSlotRecord = {
        slot: 1, linkId: "l", partnerId: "p", partnerSlot: 1, startedAt: "", endsAt: "", xp: 0,
        prizePool: Array.from({ length: 12 }, (_, Index) => ({ catalog_id: `I${Index}`, quantity: 1, received_for_level: -1 })),
    };
    assert.deepEqual(ApplyLinkXp(Slot, 5, 4), [1]);
    assert.deepEqual(ApplyLinkXp(Slot, 5000, 4), [2, 3, 4]);
    assert.equal(Slot.xp, 1600);
    assert.deepEqual(ApplyLinkXp(Slot, 100, 4), []);
    assert.deepEqual(Slot.prizePool.map((Prize) => Prize.received_for_level), [1, 2, 3, 4, -1, -1, -1, -1, -1, -1, -1, -1]);
});

test("a link's life: request, accept, XP only while partied, the end, the rewards once, the delete", async (t) => {
    if (SlayerLinkRewardTableData() === undefined) { t.skip("game-data/slayer_link_rewards.json is not present"); return; }
    Now = Date.parse("2026-11-04T12:00:00Z");
    assert.deepEqual(await SlayerLinkAvailability("alice", ["bob", "dave"]), [
        { account_id: "bob", available: true }, { account_id: "dave", available: false }]);

    const LinkId = await SendSlayerLinkInvite("alice", "bob", 2);
    const AliceStatus = await GetSlayerLinkStatus("alice");
    assert.deepEqual(AliceStatus.config, { invite_expiry_hours: 48, link_duration_hours: 168 });
    assert.deepEqual(AliceStatus.invites, [{ account_id: "bob", direction: "sent", expires: "2026-11-06T12:00:00.000Z", link_id: LinkId, slot: 2, status: "pending" }]);
    assert.equal((await GetSlayerLinkStatus("bob")).invites[0].direction, "received");
    assert.equal(await Refusal(SendSlayerLinkInvite("bob", "alice", 1)), "SLAYER_LINK_EXISTS", "one request between two Slayers");
    assert.deepEqual(await SlayerLinkAvailability("alice", ["bob"]), [{ account_id: "bob", available: false }]);

    await AnswerSlayerLinkInvite("bob", "alice", "accept", 3);
    const [Alice, Bob] = [await GetSlayerLinkStatus("alice"), await GetSlayerLinkStatus("bob")];
    assert.equal(Alice.invites.length + Bob.invites.length, 0);
    assert.equal(Alice.links.length, 1);
    assert.deepEqual({ ...Alice.links[0], prize_pool: undefined }, {
        account_id: "bob", linked_account_id: "bob", link_id: LinkId, ends: new Date(Now + LINK_DURATION_HOURS * HOUR).toISOString(), slot: 2, prize_pool: undefined });
    assert.equal(Bob.links[0].slot, 3);
    assert.equal(Alice.links[0].prize_pool.length, 12);
    assert.equal(Bob.links[0].prize_pool.length, 12);

    await SlayerLinkHuntPassXp("alice", 500);
    assert.equal(await SlayerLinkTrackProgress("alice", "Linked_Slayer_Slot_2"), 0, "not partied: nothing");
    Parties = { alice: ["alice", "bob"], bob: ["alice", "bob"] };
    await SlayerLinkHuntPassXp("alice", 500);
    await SlayerLinkHuntPassXp("bob", 2000);
    assert.equal(await SlayerLinkTrackProgress("alice", "Linked_Slayer_Slot_2"), 500);
    assert.equal(await SlayerLinkTrackProgress("bob", "Linked_Slayer_Slot_3"), 1600);
    assert.equal(await SlayerLinkTrackProgress("alice", "Linked_Slayer_Slot_1"), 0, "an empty slot reads 0");
    assert.equal(await SlayerLinkTrackProgress("alice", "season43"), undefined, "other tracks are not the link's");
    const AlicePool = (await GetSlayerLinkStatus("alice")).links[0].prize_pool;
    assert.deepEqual(AlicePool.filter((Prize) => Prize.received_for_level > 0).map((Prize) => Prize.received_for_level), [1, 2]);

    assert.equal(await Refusal(ClaimSlayerLinkRewards("alice", "bob", 2)), "SLAYER_LINK_NOT_ENDED");
    Now += LINK_DURATION_HOURS * HOUR;
    await SlayerLinkHuntPassXp("alice", 1000);
    assert.equal(await SlayerLinkTrackProgress("alice", "Linked_Slayer_Slot_2"), 500, "no XP after the end");

    const Claim = await ClaimSlayerLinkRewards("alice", "bob", 2);
    assert.equal(Claim.is_service_granting, true);
    assert.deepEqual(Claim.rewards.map((Prize) => Prize.received_for_level), [1, 2]);
    assert.equal(Grants.length, 1);
    assert.deepEqual((await ClaimSlayerLinkRewards("alice", "bob", 2)).rewards, Claim.rewards, "a second claim answers the same");
    assert.equal(Grants.length, 1, "and grants nothing again");

    // Alice's game deletes the pair: Bob's ended link is granted first, then both slots are free.
    assert.equal(await DeleteSlayerLinks("alice", [{ accountId: "bob", slot: 2, deletePair: true }]), 1);
    assert.equal(Grants.length, 2);
    assert.equal(Grants[1].userId, "bob");
    assert.equal(Grants[1].prizes.length, 4, "Bob reached level 4");
    assert.equal((await GetSlayerLinkStatus("alice")).links.length, 0);
    assert.equal((await GetSlayerLinkStatus("bob")).links.length, 0);
});

test("a refused request: not a friend, oneself, a slot that does not exist", async () => {
    assert.equal(await Refusal(SendSlayerLinkInvite("alice", "dave", 1)), "SLAYER_LINK_NOT_FRIENDS");
    assert.equal(await Refusal(SendSlayerLinkInvite("alice", "alice", 1)), "SLAYER_LINK_SELF");
    assert.equal(await Refusal(SendSlayerLinkInvite("alice", "carol", 9)), "SLAYER_LINK_BAD_SLOT");
    assert.deepEqual(await SlayerLinkAvailability("alice", ["dave"]), [{ account_id: "dave", available: false }], "not a friend");
});

test("rejected, cancelled and expired requests: the other side is told, then the request is dropped", async (t) => {
    if (SlayerLinkRewardTableData() === undefined) { t.skip("game-data/slayer_link_rewards.json is not present"); return; }
    Now = Date.parse("2026-11-20T00:00:00Z");
    await SendSlayerLinkInvite("carol", "alice", 1);
    await AnswerSlayerLinkInvite("alice", "carol", "reject", 0);
    assert.deepEqual((await GetSlayerLinkStatus("carol")).invites.map((Invite) => Invite.status), ["rejected"]);
    assert.equal((await GetSlayerLinkStatus("alice")).invites.length, 0);

    Now += 25 * HOUR;
    assert.equal((await GetSlayerLinkStatus("carol")).invites.length, 0, "a closed request is dropped after a day");

    await SendSlayerLinkInvite("carol", "alice", 1);
    await AnswerSlayerLinkInvite("carol", "alice", "cancel", 1);
    assert.equal((await GetSlayerLinkStatus("carol")).invites.length, 0);
    assert.deepEqual((await GetSlayerLinkStatus("alice")).invites.map((Invite) => Invite.status), ["cancelled"]);

    Now += 25 * HOUR;
    await SendSlayerLinkInvite("carol", "alice", 1);
    Now += 49 * HOUR;
    assert.deepEqual((await GetSlayerLinkStatus("alice")).invites.map((Invite) => Invite.status), ["expired"]);
    assert.equal(await Refusal(AnswerSlayerLinkInvite("alice", "carol", "accept", 1)), "SLAYER_LINK_NO_REQUEST", "an expired request cannot be accepted");
});
