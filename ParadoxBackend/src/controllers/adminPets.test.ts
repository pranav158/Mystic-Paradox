/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test, { after } from "node:test";
import { LauncherAccountRecord, UsePersistenceForTest } from "../persistence";
import { OpenTestRealm } from "../persistence/sqlite/testSupport";
import { GetPlayerPet, SetPlayerPet } from "./adminPets";

// [2026-10-31] The dashboard's pet for one player: read, set, taken away (stored as "off"), refused for an unknown pet or account.

const Cleanups: Array<() => Promise<void>> = [];
after(async () => {
    UsePersistenceForTest(undefined);
    for (const Cleanup of Cleanups) await Cleanup();
});

class FakeResponse {
    statusCode = 200;
    body: any;
    status(code: number): this { this.statusCode = code; return this; }
    json(body: unknown): this { this.body = body; return this; }
}

const ADMIN = { userId: "admin-1", displayName: "Owner" } as LauncherAccountRecord;
const Req = (userId: string, body: unknown = undefined): any => ({ params: { userId }, body, ip: "203.0.113.9", AdminAuth: { account: ADMIN } });

async function Call(handler: typeof GetPlayerPet, req: any): Promise<FakeResponse> {
    const Res = new FakeResponse();
    await handler(req, Res as any);
    return Res;
}

test("a player's pet is read, set, taken away and audited; bad input changes nothing", async () => {
    const Realm = OpenTestRealm("admin-pets");
    Cleanups.push(Realm.cleanup);
    UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
    await Realm.repos.launcherAccounts.create({
        userId: "u-pet", displayName: "PetOwner", displayNameNormalized: "petowner", status: "active", approvalStatus: "approved",
        roles: ["player"], createdAt: new Date().toISOString(), usernameSet: true,
    } as LauncherAccountRecord);

    const First = await Call(GetPlayerPet, Req("u-pet"));
    assert.equal(First.statusCode, 200);
    assert.equal(First.body.pet, null, "never chosen");
    assert.deepEqual(First.body.pets.find((Pet: any) => Pet.name === "bunny"), { name: "bunny", label: "Pufflehop", givenNow: true });
    assert.equal(First.body.pets.find((Pet: any) => Pet.name === "riftstalker").givenNow, false);

    const Given = await Call(SetPlayerPet, Req("u-pet", { pet: "SpringBunny", reason: "quest tester" }));
    assert.equal(Given.statusCode, 200, JSON.stringify(Given.body));
    assert.deepEqual({ pet: Given.body.pet, changed: Given.body.changed }, { pet: "springbunny", changed: true });
    assert.equal((await Realm.repos.launcherAccounts.findByUserId("u-pet"))?.petChoice, "springbunny");
    // [2026-11-01] A given pet is owned (pet_<name>), so `!pet` can bring it back after a switch.
    assert.deepEqual((await Realm.repos.entitlements.findByUserId("u-pet"))?.entitlements.map((Entry) => Entry.name), ["pet_springbunny"]);

    const Again = await Call(SetPlayerPet, Req("u-pet", { pet: "springbunny" }));
    assert.equal(Again.body.changed, false, "the same pet again is no change");

    const Off = await Call(SetPlayerPet, Req("u-pet", { pet: "off" }));
    assert.deepEqual({ pet: Off.body.pet, changed: Off.body.changed }, { pet: "off", changed: true });
    const AfterOff = (await Call(GetPlayerPet, Req("u-pet"))).body;
    assert.deepEqual({ pet: AfterOff.pet, owned: AfterOff.owned }, { pet: "off", owned: ["springbunny"] }, "off keeps what they own");

    const Audit = await Realm.repos.admin.listAudit("u-pet", 0, 10);
    assert.deepEqual(Audit.records.map((Record) => Record.action).sort(), ["player.pet.off", "player.pet.set"]);
    const Set = Audit.records.find((Record) => Record.action === "player.pet.set");
    assert.deepEqual({ old: Set?.oldState, now: Set?.newState, reason: Set?.reason, actor: Set?.actorUserId },
        { old: { pet: null }, now: { pet: "springbunny" }, reason: "quest tester", actor: "admin-1" });

    const Unknown = await Call(SetPlayerPet, Req("u-pet", { pet: "dragon" }));
    assert.equal(Unknown.statusCode, 400);
    assert.equal((await Realm.repos.launcherAccounts.findByUserId("u-pet"))?.petChoice, "off");
    assert.equal((await Call(SetPlayerPet, Req("u-pet", {}))).statusCode, 400);
    assert.equal((await Call(SetPlayerPet, Req("u-nobody", { pet: "bunny" }))).statusCode, 404);
    assert.equal((await Call(GetPlayerPet, Req("u-nobody"))).statusCode, 404);
});
