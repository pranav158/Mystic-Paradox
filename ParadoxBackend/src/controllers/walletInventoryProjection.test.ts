/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { MergeWalletIntoStacked } from "./wallet";
import { UsePersistenceForTest } from "../persistence";
import { OpenTestRealm, TestRealm } from "../persistence/sqlite/testSupport";

// [2026-11-07] The game gives an item it loads with quantity 0 a quantity of 1, so the inventory a game server loads must not list a
// currency the wallet holds 0 of (a spent-out Aetherheart showed as 1/1 on the surge screen).

const USER = "projection-user";
let Realm: TestRealm;

beforeEach(() => {
    Realm = OpenTestRealm("wallet-projection");
    UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
});

afterEach(async () => {
    UsePersistenceForTest(undefined);
    await Realm.cleanup();
});

test("a currency the wallet holds 0 of is left out of the inventory, and a stale row of it is removed", async () => {
    await Realm.repos.wallets.createIfMissing({ userId: USER, balances: { CURRENCY_NOTES: 1200, CURRENCY_PJM_PRESTIGE_FILLED: 0 } });
    const Out = await MergeWalletIntoStacked(USER, [
        { catalogId: "TOKEN_DAILY_CHALLENGE_DRAFT", quantity: 3 },
        { catalogId: "CURRENCY_PJM_PRESTIGE_FILLED", quantity: 1 },
    ]);
    assert.deepEqual(Out.map((Item) => [Item.catalogId, Item.quantity]), [
        ["TOKEN_DAILY_CHALLENGE_DRAFT", 3],
        ["CURRENCY_NOTES", 1200],
    ]);
});

test("a currency above 0 is listed with the wallet's balance", async () => {
    await Realm.repos.wallets.createIfMissing({ userId: USER, balances: { CURRENCY_PJM_PRESTIGE_FILLED: 2 } });
    const Out = await MergeWalletIntoStacked(USER, [{ catalogId: "CURRENCY_PJM_PRESTIGE_FILLED", quantity: 9 }]);
    assert.deepEqual(Out, [{ catalogId: "CURRENCY_PJM_PRESTIGE_FILLED", quantity: 2 }]);
});
