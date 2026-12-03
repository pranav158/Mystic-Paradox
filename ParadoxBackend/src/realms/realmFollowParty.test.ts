/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { SetupRealms } from "./realmsTestKit";

// [2026-10-21] A party member from another realm follows its party in: a member like any other, unless banned, SOLO or full. A
// non-member joins an allowlisted realm only with its host in the party (the list stays the host's), a PUBLIC realm without it.

test("followParty: an allowlisted realm takes a non-member only with its host in the party; then it is a member (once)", async () => {
    const { service, create } = SetupRealms();
    const realm = await create("host-1", "Hosty");
    assert.deepEqual(await service.followParty(realm.realmId, "friend-1"), { ok: false, reason: "REALM_NOT_ALLOWLISTED" });
    assert.equal(await service.isMember(realm.realmId, "friend-1"), false, "another member cannot put it on the host's list");
    assert.deepEqual(await service.followParty(realm.realmId, "friend-1", { hostInParty: true }), { ok: true, joined: true });
    assert.equal(await service.isMember(realm.realmId, "friend-1"), true);
    assert.deepEqual(await service.followParty(realm.realmId, "friend-1"), { ok: true, joined: false }, "on the list, it follows without the host");
    assert.deepEqual(await service.followParty(realm.realmId, "host-1"), { ok: true, joined: false }, "the host is a member already");
});

test("followParty: a PUBLIC realm takes a party member along without its host", async () => {
    const { service, create } = SetupRealms();
    const realm = await create("host-1", "Hosty", { joinPolicy: "PUBLIC" });
    assert.deepEqual(await service.followParty(realm.realmId, "friend-1"), { ok: true, joined: true });
    assert.equal(await service.isMember(realm.realmId, "friend-1"), true);
});

test("followParty refuses a banned account, a SOLO realm (its host excepted) and a realm that does not exist", async () => {
    const { service, create } = SetupRealms();
    const realm = await create("host-1", "Hosty");
    await service.followParty(realm.realmId, "friend-1", { hostInParty: true });
    await service.ban("host-1", "friend-1", "griefing");
    assert.deepEqual(await service.followParty(realm.realmId, "friend-1"), { ok: false, reason: "REALM_BANNED" });

    const solo = await create("host-2", "Hosty Two", { joinPolicy: "SOLO" });
    assert.deepEqual(await service.followParty(solo.realmId, "friend-2"), { ok: false, reason: "REALM_SOLO" });
    assert.deepEqual(await service.followParty(solo.realmId, "host-2"), { ok: true, joined: false });
    assert.deepEqual(await service.followParty("realm-missing", "friend-2"), { ok: false, reason: "REALM_NOT_FOUND" });
});

test("followParty leaves the presence alone; bindPresence moves it (what the p2p module does once the hunt exists)", async () => {
    const { service, create } = SetupRealms();
    const realm = await create("host-1", "Hosty");
    await service.followParty(realm.realmId, "friend-1", { hostInParty: true });
    assert.equal(await service.presenceOf("friend-1"), undefined);
    await service.bindPresence("friend-1", realm.realmId);
    assert.equal((await service.presenceOf("friend-1"))?.realmId, realm.realmId);
});
