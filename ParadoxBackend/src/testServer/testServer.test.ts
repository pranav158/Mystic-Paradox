/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Document } from "mongodb";
import { IsTestServer, ReadServerInstance, TestServerOffered } from "../config/serverInstance";
import { RuntimeChannelForAccount, RuntimeChannelSwitchable } from "../security/runtimeAuthorization";
import { TestServerField } from "../controllers/launcherPolicy";
import { Collections } from "../persistence/mongo/collections";
import { RealmsCollections } from "../realms/persistence/mongo/collections";
import { COPIED_COLLECTIONS, CopySteps, ImportAccountsFromMain, ImportDb, ParseImportUserIds } from "./importFromMain";

// [2026-10-19] The test server: the instance switch, the launcher's offer, every account on the test channel there, and the copy of
// chosen accounts from the main database (replacing the earlier copy, never touching the main database).

test("the instance: main by default, test only when named; the offer only on the main server, only when switched on", () => {
    assert.equal(ReadServerInstance({}), "main");
    assert.equal(ReadServerInstance({ MYSTICPARADOX_SERVER_INSTANCE: " Test " }), "test");
    assert.equal(IsTestServer({ MYSTICPARADOX_SERVER_INSTANCE: "staging" }), false);
    assert.equal(TestServerOffered({}), false);
    assert.equal(TestServerOffered({ MYSTICPARADOX_TEST_SERVER: "on" }), true);
    assert.equal(TestServerOffered({ MYSTICPARADOX_TEST_SERVER: "on", MYSTICPARADOX_SERVER_INSTANCE: "test" }), false);
});

test("the launcher's switch: staff, admins and test-channel accounts on the main server; everyone on the test server", () => {
    const main = { MYSTICPARADOX_TEST_SERVER: "on", MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS: "listed-1" };
    assert.deepEqual(TestServerField("p", ["player", "staff"], main), { testServer: { offered: true, current: false } });
    assert.deepEqual(TestServerField("p", ["player", "admin"], main), { testServer: { offered: true, current: false } });
    assert.deepEqual(TestServerField("listed-1", ["player"], main), { testServer: { offered: true, current: false } });
    assert.deepEqual(TestServerField("p", ["player", "tester"], main), {}, "a tester alone is not offered it");
    assert.deepEqual(TestServerField("p", ["player", "staff"], { MYSTICPARADOX_TEST_SERVER: "off" }), {});
    assert.deepEqual(TestServerField("p", ["player"], { MYSTICPARADOX_SERVER_INSTANCE: "test" }), { testServer: { offered: true, current: true } });
});

test("on the test server every account plays the test channel, with no channel switch", () => {
    const test = { MYSTICPARADOX_SERVER_INSTANCE: "test", MYSTICPARADOX_TEST_CHANNEL: "dev" };
    assert.equal(RuntimeChannelForAccount("anyone", test), "dev");
    assert.equal(RuntimeChannelSwitchable("anyone", { ...test, MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS: "anyone" }), false);
    assert.equal(RuntimeChannelForAccount("anyone", {}), "stable", "the main server is unchanged");
});

// ---- the copy, on an in-memory store ----

function matches(doc: Document, filter: Document): boolean {
    return Object.entries(filter).every(([key, condition]) => {
        if (key === "$or") return (condition as Document[]).some((part) => matches(doc, part));
        const value = key.includes(".")
            ? key.split(".").reduce<any>((current, part) => (Array.isArray(current) ? current.map((item) => item?.[part]) : current?.[part]), doc)
            : doc[key];
        const values = Array.isArray(value) ? value.flat() : [value];
        if (condition !== null && typeof condition === "object" && !Array.isArray(condition)) {
            if ("$in" in condition) return values.some((item) => (condition.$in as unknown[]).includes(item));
            if ("$eq" in condition) return values.includes(condition.$eq);
            if ("$gt" in condition) return values.some((item) => item > condition.$gt);
            return false;
        }
        if (Array.isArray(condition)) return JSON.stringify(value) === JSON.stringify(condition);
        return values.includes(condition);
    });
}

function memoryDb(name: string, data: Record<string, Document[]> = {}): ImportDb & { data: Record<string, Document[]>; writes: number } {
    const store: Record<string, Document[]> = JSON.parse(JSON.stringify(data));
    const db = {
        databaseName: name,
        data: store,
        writes: 0,
        collection(collection: string) {
            const rows = () => (store[collection] ??= []);
            return {
                find: (filter: Document) => ({ toArray: async () => rows().filter((doc) => matches(doc, filter)).map((doc) => ({ ...doc })) }),
                findOne: async (filter: Document) => rows().find((doc) => matches(doc, filter)) ?? null,
                deleteMany: async (filter: Document) => {
                    db.writes += 1;
                    const before = rows().length;
                    store[collection] = rows().filter((doc) => !matches(doc, filter));
                    return { deletedCount: before - store[collection].length };
                },
                bulkWrite: async (operations: Document[]) => {
                    db.writes += 1;
                    for (const operation of operations) {
                        const { filter, replacement } = operation.replaceOne;
                        store[collection] = rows().filter((doc) => doc._id !== filter._id);
                        store[collection].push({ ...replacement });
                    }
                },
            };
        },
    };
    return db;
}

function mainData(): Record<string, Document[]> {
    return {
        [Collections.Accounts]: [{ _id: "u1", userId: "u1", displayName: "Tess", displayNameNormalized: "tess" }, { _id: "u2", userId: "u2", displayName: "Other" }],
        [Collections.Characters]: [{ _id: "c1", characterId: "c1", userId: "u1" }, { _id: "c2", characterId: "c2", userId: "u2" }],
        [Collections.Inventories]: [{ _id: "inv-c1", characterId: "c1", items: [1, 2] }, { _id: "inv-c2", characterId: "c2" }],
        [Collections.Wallets]: [{ _id: "u1", balances: { rams: 5 } }],
        [Collections.AuthIdentities]: [{ _id: "discord:9", userId: "u1", provider: "discord" }],
        [Collections.RefreshSessions]: [{ _id: "s1", userId: "u1" }],
        [RealmsCollections.Realms]: [{ _id: "r1", hostAccountId: "u1", members: [] }],
    };
}

test("the copy takes the account and its game data, not its sessions, and replaces the earlier copy", async () => {
    const main = memoryDb("mystpax", mainData());
    const testDb = memoryDb("mystpax_test", {
        [Collections.Characters]: [{ _id: "old-c", characterId: "old-c", userId: "u1" }],
        [Collections.Inventories]: [{ _id: "inv-old", characterId: "old-c" }],
    });
    const results = await ImportAccountsFromMain(main, testDb, ["u1", "missing"], "2026-10-19T00:00:00.000Z");
    assert.deepEqual(results.map((r) => [r.userId, r.outcome]), [["u1", "copied"], ["missing", "not_found"]]);
    assert.deepEqual(testDb.data[Collections.Accounts].map((doc) => doc._id), ["u1"]);
    assert.deepEqual(testDb.data[Collections.Characters].map((doc) => doc._id), ["c1"], "the old copy's character is gone, the other account's never came");
    assert.deepEqual(testDb.data[Collections.Inventories].map((doc) => doc._id), ["inv-c1"]);
    assert.equal(testDb.data[Collections.Wallets][0].balances.rams, 5);
    assert.equal(testDb.data[Collections.AuthIdentities].length, 1, "Discord sign-in works on the test server");
    assert.equal(testDb.data[RealmsCollections.Realms].length, 1);
    assert.equal(testDb.data[Collections.RefreshSessions], undefined, "sessions are not copied: a tester signs in once");
    assert.equal(main.writes, 0, "nothing was written to the main database");

    // Again: the same rows, no duplicates.
    await ImportAccountsFromMain(main, testDb, ["u1"], "2026-10-19T01:00:00.000Z");
    assert.equal(testDb.data[Collections.Characters].length, 1);
    assert.equal(testDb.data[Collections.Accounts].length, 1);
});

test("the copy refuses the main database as its target, and checks the ids it is sent", async () => {
    const main = memoryDb("mystpax", mainData());
    await assert.rejects(ImportAccountsFromMain(main, memoryDb("mystpax"), ["u1"], "now"), /must not be the main server's/);
    assert.equal(main.writes, 0);
    assert.deepEqual(ParseImportUserIds(["a", "a", "b"]), ["a", "b"]);
    for (const bad of [[], "a", ["bad id"], Array.from({ length: 51 }, (_, i) => `u${i}`)]) assert.throws(() => ParseImportUserIds(bad));
});

test("every copied collection has its account filter in the deletion plan", () => {
    assert.deepEqual(CopySteps().map((step) => step.collection).sort(), [...COPIED_COLLECTIONS].sort());
});
