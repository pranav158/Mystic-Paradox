/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { ChooseBoughtPet, HandlePetCommand, NormalizePetChoice, OwnedPets, PetCommandDeps, PETS, PetsRouter, ResolvePetChoice } from "./pets";

function Deps(): PetCommandDeps & { store: Map<string, string>; entitlements: Map<string, string[]> } {
    const store = new Map<string, string>();
    const entitlements = new Map<string, string[]>();
    return {
        store,
        entitlements,
        getStored: async (accountId) => NormalizePetChoice(store.get(accountId)),
        getEntitlements: async (accountId) => entitlements.get(accountId) ?? [],
        setChoice: async (accountId, choice) => { store.set(accountId, choice); },
        grantPet: async (accountId, pet) => { entitlements.set(accountId, [...(entitlements.get(accountId) ?? []), `pet_${pet}`]); },
    };
}

test("a stored choice is a known pet or off; anything else is the default", () => {
    assert.equal(NormalizePetChoice("riftstalker"), "riftstalker");
    assert.equal(NormalizePetChoice(" Gnasher "), "gnasher");
    assert.equal(NormalizePetChoice("off"), "off");
    assert.equal(NormalizePetChoice("dragon"), undefined);
    assert.equal(NormalizePetChoice("constructor"), undefined);
    assert.equal(NormalizePetChoice(undefined), undefined);
    assert.equal(NormalizePetChoice(7), undefined);
});

test("a pet bought in the store (pet_bunny) gives the Pufflehop to an account with no stored choice; a stored choice wins", async () => {
    const owns = (...names: string[]) => async () => names;
    assert.equal(await ResolvePetChoice(undefined, owns("ent_boost_vip", "pet_bunny")), "bunny");
    assert.equal(await ResolvePetChoice(undefined, owns("ent_boost_vip")), undefined, "no stored choice, no pet bought: none");
    assert.equal(await ResolvePetChoice("springbunny", owns("pet_bunny")), "springbunny");
    assert.equal(await ResolvePetChoice("off", owns("pet_bunny")), "off", "staff took the pet away");
    assert.equal(await ResolvePetChoice("dragon", owns("pet_bunny")), "bunny", "an unknown stored name counts as none");
    assert.equal(await ResolvePetChoice(undefined, owns("constructor", "toString")), undefined);
    let read = false;
    assert.equal(await ResolvePetChoice("max", async () => { read = true; return []; }), "max");
    assert.equal(read, false, "a stored choice needs no entitlement read");
});

test("buying a pet makes it the account's pet, also over a pet staff set; other purchases store nothing", async () => {
    const stored = new Map<string, string>([["acc-me", "springbunny"]]);
    const setChoice = async (accountId: string, choice: string) => { stored.set(accountId, choice); };
    assert.equal(await ChooseBoughtPet("acc-me", ["pet_bunny"], setChoice), "bunny");
    assert.equal(stored.get("acc-me"), "bunny");
    assert.equal(await ChooseBoughtPet("acc-other", ["ent_boost_vip"], setChoice), undefined);
    assert.equal(stored.has("acc-other"), false);
    assert.equal(await ChooseBoughtPet("acc-me", ["pet_bunny"], async () => { throw new Error("db down"); }), undefined,
        "a failed store is logged, never thrown into the purchase");
});

test("the pets an account owns: its pet entitlements and its stored pet, in the catalogue's order", () => {
    assert.deepEqual(OwnedPets(undefined, ["ent_boost_vip", "pet_springbunny", "pet_bunny"]), ["bunny", "springbunny"]);
    assert.deepEqual(OwnedPets("springbunny", []), ["springbunny"], "a pet staff gave before 1 Nov, stored as the choice alone");
    assert.deepEqual(OwnedPets("off", ["pet_bunny"]), ["bunny"]);
    assert.deepEqual(OwnedPets(undefined, ["constructor", "pet_dragon"]), []);
});

// [2026-11-01] "add !pet command again but it should only spawn owned pet ... it should not grant any other pet".
test("!pet lists the owned pets, !pet <name> brings out an owned one only, !pet off hides it; other lines are not commands", async () => {
    const deps = Deps();
    assert.equal(await HandlePetCommand("acc-new", "!pet", deps, true), "[Pet] You have no pet yet. The Pufflehop is in the Store (Featured).");
    assert.equal(await HandlePetCommand("acc-new", "!pet bunny", deps, true), "[Pet] You do not have the Pufflehop. Your pets: none yet.");
    assert.equal(deps.store.has("acc-new"), false, "the command never gives a pet");

    // A test case: the Springtide bunny given by staff (stored choice alone), then the Pufflehop bought (stored as the pet).
    deps.store.set("acc-me", "bunny");
    deps.entitlements.set("acc-me", ["pet_bunny"]);
    deps.store.set("acc-me", "springbunny");
    const list = await HandlePetCommand("acc-me", "!pet", deps, true);
    assert.equal(list, "[Pet] Out now: Spring Pufflehop. Your pets: bunny (Pufflehop), springbunny (Spring Pufflehop)."
        + " Choose: !pet bunny | !pet springbunny | !pet off");
    assert.equal(await HandlePetCommand("acc-me", "!pet Bunny", deps, true), `[Pet] ${PETS.bunny} joins you in Ramsgate.`);
    assert.equal(deps.store.get("acc-me"), "bunny");
    assert.deepEqual(deps.entitlements.get("acc-me"), ["pet_bunny", "pet_springbunny"], "the staff-given pet stays owned");
    assert.equal(await HandlePetCommand("acc-me", "!pet springbunny", deps, true), `[Pet] ${PETS.springbunny} joins you in Ramsgate.`);
    assert.equal(await HandlePetCommand("acc-me", "!pet riftstalker", deps, true),
        "[Pet] You do not have the Mini Riftstalker. Your pets: bunny (Pufflehop), springbunny (Spring Pufflehop).");
    assert.equal(deps.store.get("acc-me"), "springbunny", "an unowned pet changes nothing");
    assert.equal(await HandlePetCommand("acc-me", "  !PETS off ", deps, true), "[Pet] Pet hidden. !pet <name> brings it back.");
    assert.equal(deps.store.get("acc-me"), "off");
    assert.match((await HandlePetCommand("acc-me", "!pet", deps, true)) ?? "", /^\[Pet\] Out now: no pet\. Your pets: bunny/);
    assert.match((await HandlePetCommand("acc-me", "!pet dragon", deps, true)) ?? "", /^\[Pet\] No pet called that\. Your pets: bunny/);
    assert.equal(await HandlePetCommand("acc-me", "nice pet!", deps, true), undefined);
    assert.equal(await HandlePetCommand("acc-me", "!pet bunny please", deps, true), undefined);
    assert.equal(await HandlePetCommand("acc-me", "!petting", deps, true), undefined);
});

test("while the pet command is off no !pet line is a command", async () => {
    const deps: PetCommandDeps = {
        getStored: async () => { throw new Error("not read"); }, getEntitlements: async () => { throw new Error("not read"); },
        setChoice: async () => { throw new Error("not stored"); }, grantPet: async () => { throw new Error("not granted"); },
    };
    for (const line of ["!pet", "!pet bunny", "!pet off"]) assert.equal(await HandlePetCommand("acc-me", line, deps, false), undefined);
});

test("a failed store posts nothing", async () => {
    const deps = Deps();
    deps.entitlements.set("acc-me", ["pet_max"]);
    deps.setChoice = async () => { throw new Error("db down"); };
    assert.equal(await HandlePetCommand("acc-me", "!pet max", deps, true), "");
});

test("GET /mystic/v1/pets answers the named accounts' pets; the others get none", async () => {
    const deps = Deps();
    deps.store.set("acc-a", "hellion");
    deps.store.set("acc-b", "off");
    deps.store.set("acc-c", "not-a-pet");
    const app = express();
    app.use("/", PetsRouter(async (accountId) => NormalizePetChoice(deps.store.get(accountId))));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mystic/v1/pets`;
        const reply = await fetch(`${base}?accounts=acc-a,acc-b,acc-c,acc-d,acc-a`);
        assert.equal(reply.status, 200);
        assert.equal(reply.headers.get("cache-control"), "no-store");
        assert.equal(await reply.text(), "acc-a=hellion\nacc-b=off");
        assert.equal((await fetch(base)).status, 400);
        assert.equal((await fetch(`${base}?accounts=bad%20id`)).status, 400);
        const many = Array.from({ length: 33 }, (_, i) => `acc-${i}`).join(",");
        assert.equal((await fetch(`${base}?accounts=${many}`)).status, 400);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});
