/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { RunInventoryTransaction } from "./inventory";
import { BuildStarterManifest, StarterStackedQuantity } from "./starterManifest";
import { UsePersistenceForTest } from "../persistence";
import { OpenTestRealm, TestRealm } from "../persistence/sqlite/testSupport";

// [2026-10-30] The daily draft token is kept at 0 as a present stack: never seeded or refilled as 1, and a removal down to 0 keeps the
// stack, so the game does not see it missing (and re-grant it) on the next hub arrival.

const TOKEN = "TOKEN_DAILY_CHALLENGE_DRAFT";
const USER = "daily-token-user";
const CHARACTER = "daily-token-character";
let Realm: TestRealm;

beforeEach(async () => {
    Realm = OpenTestRealm("daily-token");
    UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
    await Realm.repos.inventories.create({ characterId: CHARACTER, userId: USER, instancedItems: "[]", stackedItems: "[]", revision: 0 });
});

afterEach(async () => {
    UsePersistenceForTest(undefined);
    await Realm.cleanup();
});

async function Stacked(): Promise<Array<{ catalogId: string; quantity: number }>> {
    return JSON.parse((await Realm.repos.inventories.findByCharacterId(CHARACTER))!.stackedItems);
}

test("a new account's starter stack holds the daily draft token at 0; other starter items stay at 1", () => {
    assert.equal(StarterStackedQuantity(TOKEN), 0);
    assert.equal(StarterStackedQuantity("QI_BASIC_FLARE_DURABLE"), 1);
    const Stack = BuildStarterManifest().stackedItems;
    assert.deepEqual(Stack.find((Item) => Item.catalogId === TOKEN), { catalogId: TOKEN, quantity: 0 });
});

test("spending the daily draft tokens down to 0 keeps the stack at 0; another item spent to 0 is dropped", async () => {
    const Options = { ownershipAlreadyValidated: true };
    await RunInventoryTransaction(USER, CHARACTER, "grant-1", [], [{ catalogId: TOKEN, quantity: 4 }, { catalogId: "TOKEN_BOUNTY_DRAFT", quantity: 2 }],
        [], [], [], Options);
    await RunInventoryTransaction(USER, CHARACTER, "spend-1", [], [], [], [{ catalogId: TOKEN, quantity: 4 }, { catalogId: "TOKEN_BOUNTY_DRAFT", quantity: 2 }],
        [], Options);
    const After = await Stacked();
    assert.deepEqual(After.find((Item) => Item.catalogId === TOKEN), { catalogId: TOKEN, quantity: 0 }, "present at 0");
    assert.equal(After.some((Item) => Item.catalogId === "TOKEN_BOUNTY_DRAFT"), false);
    await assert.rejects(() => RunInventoryTransaction(USER, CHARACTER, "spend-2", [], [], [], [{ catalogId: TOKEN, quantity: 1 }], [], Options),
        "a removal beyond 0 is still refused");
});
