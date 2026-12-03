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
import { RuntimeChannelForAccount, SetGrantedTestChannelAccounts, TestChannelAccounts } from "../security/runtimeAuthorization";
import { LoadTestChannelGrants } from "../services/testChannelGrants";
import { ListPlayers, SetPlayerTestChannel } from "./admin";
import { GetPlayerBalances } from "./adminGrants";

// [2026-10-21] The Players page's activity filters (never signed in, never played, inactive for N days), the last day played,
// and the dashboard's test (dev) channel grant. On a SQLite realm.

const Cleanups: Array<() => Promise<void>> = [];
after(async () => {
    SetGrantedTestChannelAccounts([]);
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
const Req = (query: Record<string, string>, params: Record<string, string> = {}, body: unknown = undefined): any =>
    ({ query, params, body, ip: "203.0.113.9", AdminAuth: { account: ADMIN } });

const DAY = 86_400_000;
const Iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

async function Seed() {
    const Realm = OpenTestRealm("player-filters");
    Cleanups.push(Realm.cleanup);
    UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
    const Account = (userId: string, name: string, lastLoginAt?: string) => Realm.repos.launcherAccounts.create({
        userId, displayName: name, displayNameNormalized: name.toLowerCase(), status: "active", approvalStatus: "approved",
        roles: ["player"], createdAt: Iso(60 * DAY), usernameSet: true, ...(lastLoginAt ? { lastLoginAt } : {}),
    } as LauncherAccountRecord);
    await Account("u-never", "NeverSigned");                       // registered, never signed in
    await Account("u-noplay", "SignedNoPlay", Iso(1 * DAY));        // signed in yesterday, no character
    await Account("u-active", "ActivePlayer", Iso(1 * DAY));        // played today
    await Account("u-idle", "IdlePlayer", Iso(20 * DAY));           // last signed in 20 days ago, played 15 days ago
    await Account("u-idle2", "QuietLauncher", Iso(10 * DAY));       // signed in 10 days ago, played 2 days ago (not inactive)
    const Character = (userId: string) => Realm.repos.characters.create({ characterId: `c-${userId}`, userId, createdDate: Iso(30 * DAY),
        lastModifiedDate: Iso(DAY), name: "x", updateVersion: 1, data: "{}" });
    for (const UserId of ["u-active", "u-idle", "u-idle2"]) await Character(UserId);
    const Played = (userId: string, msAgo: number) => Realm.repos.activity.addToDaily({ userId, day: new Date(Date.now() - msAgo).toISOString().slice(0, 10) },
        { "playtime.seconds": 600 }, new Date(Date.now() + 30 * DAY));
    await Played("u-active", 0);
    await Played("u-idle", 15 * DAY);
    await Played("u-idle2", 2 * DAY);
    return Realm;
}

async function Names(query: Record<string, string>): Promise<string[]> {
    const Res = new FakeResponse();
    await ListPlayers(Req(query), Res as any);
    assert.equal(Res.statusCode, 200, JSON.stringify(Res.body));
    return (Res.body.accounts as any[]).map((Account) => Account.displayName).sort();
}

test("activity filters: never signed in, never played, inactive 7 (or N) days; every row says its last day played", async () => {
    const Seeded = await Seed();
    assert.deepEqual(await Names({ activity: "never-signed-in" }), ["NeverSigned"]);
    assert.deepEqual(await Names({ activity: "never-played" }), ["NeverSigned", "SignedNoPlay"]);
    assert.deepEqual(await Names({ activity: "inactive" }), ["IdlePlayer"], "played 2 days ago is not inactive; never signed in is its own filter");
    assert.deepEqual(await Names({ activity: "inactive", inactiveDays: "1" }), ["IdlePlayer", "QuietLauncher", "SignedNoPlay"], "a day or more");
    const Plain = new FakeResponse();
    await ListPlayers(Req({ limit: "100" }), Plain as any);
    assert.equal((Plain.body.accounts as any[])[0].lastPlayedDay, undefined, "only include=activity reads the activity (not the role sync's pass)");
    const Res = new FakeResponse();
    await ListPlayers(Req({ limit: "100", include: "activity" }), Res as any);
    const ById = new Map((Res.body.accounts as any[]).map((Account) => [Account.userId, Account]));
    assert.equal(ById.get("u-active").played, true);
    assert.equal(ById.get("u-active").lastPlayedDay, new Date().toISOString().slice(0, 10));
    assert.equal(ById.get("u-active").lastPlayedAt, null, "a row written without a time has the day only");
    assert.equal(ById.get("u-noplay").played, false);
    assert.equal(ById.get("u-noplay").lastPlayedDay, null);
    // [2026-10-26] A game touch's time on the newest row that has one: a later grant-only day does not move it.
    const Today = new Date().toISOString().slice(0, 10);
    const Yesterday = new Date(Date.now() - DAY).toISOString().slice(0, 10);
    await Seeded.repos.activity.addToDaily({ userId: "u-idle2", day: Yesterday }, {}, new Date(Date.now() + 30 * DAY), `${Yesterday}T21:15:00.000Z`);
    await Seeded.repos.activity.addToDaily({ userId: "u-idle2", day: Today }, { "grants.count": 1 }, new Date(Date.now() + 30 * DAY));
    const Timed = new FakeResponse();
    await ListPlayers(Req({ limit: "100", include: "activity" }), Timed as any);
    const Idle2 = (Timed.body.accounts as any[]).find((Account) => Account.userId === "u-idle2");
    assert.equal(Idle2.lastPlayedAt, `${Yesterday}T21:15:00.000Z`);
    assert.equal(Idle2.lastPlayedDay, Today);
    // Paging over a filter.
    const Page = new FakeResponse();
    await ListPlayers(Req({ activity: "never-played", limit: "1", page: "2" }), Page as any);
    assert.equal(Page.body.total, 2);
    assert.equal(Page.body.accounts.length, 1);
});

test("the dashboard's test channel: on and off for one account, at once in the channel checks, audited; the env list stays", async () => {
    const Realm = await Seed();
    const Saved = process.env.MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS;
    process.env.MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS = "u-idle";
    try {
        assert.equal(RuntimeChannelForAccount("u-active"), "stable");
        let Res = new FakeResponse();
        await SetPlayerTestChannel(Req({}, { userId: "u-active" }, { on: true, reason: "staff tester" }), Res as any);
        assert.equal(Res.statusCode, 200);
        assert.equal(Res.body.changed, true);
        assert.equal(Res.body.account.testChannel, true);
        assert.equal(Res.body.account.testChannelFixed, false);
        assert.equal(RuntimeChannelForAccount("u-active"), "dev", "the next Play gets the dev channel");
        assert.ok(TestChannelAccounts().has("u-idle") && TestChannelAccounts().has("u-active"));

        // A restart reads the store again.
        SetGrantedTestChannelAccounts([]);
        assert.equal(await LoadTestChannelGrants(), 1);
        assert.equal(RuntimeChannelForAccount("u-active"), "dev");

        Res = new FakeResponse();
        await SetPlayerTestChannel(Req({}, { userId: "u-active" }, { on: false }), Res as any);
        assert.equal(Res.body.changed, true);
        assert.equal(RuntimeChannelForAccount("u-active"), "stable");
        Res = new FakeResponse();
        await SetPlayerTestChannel(Req({}, { userId: "u-idle" }, { on: false }), Res as any);
        assert.equal(Res.body.account.testChannelFixed, true);
        assert.equal(RuntimeChannelForAccount("u-idle"), "dev", "an env-listed account stays on it");

        Res = new FakeResponse();
        await SetPlayerTestChannel(Req({}, { userId: "nobody" }, { on: true }), Res as any);
        assert.equal(Res.statusCode, 404);
        Res = new FakeResponse();
        await SetPlayerTestChannel(Req({}, { userId: "u-active" }, { on: "yes" }), Res as any);
        assert.equal(Res.statusCode, 400);
        const Actions = (await Realm.repos.admin.listAudit("u-active", 0, 10)).records.map((Record) => Record.action).sort();
        assert.deepEqual(Actions, ["player.test_channel.off", "player.test_channel.on"]);
    } finally {
        if (Saved === undefined) delete process.env.MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS;
        else process.env.MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS = Saved;
        SetGrantedTestChannelAccounts([]);
    }
});

test("the grant form's balances: a player without a character has none; ids are checked", async () => {
    await Seed();
    let Res = new FakeResponse();
    await GetPlayerBalances(Req({ ids: "CURRENCY_TEST,ITEM_X" }, { userId: "u-noplay" }), Res as any);
    assert.deepEqual(Res.body, { userId: "u-noplay", hasCharacter: false, balances: {} });
    Res = new FakeResponse();
    await GetPlayerBalances(Req({ ids: "" }, { userId: "u-active" }), Res as any);
    assert.equal(Res.statusCode, 400);
    Res = new FakeResponse();
    await GetPlayerBalances(Req({ ids: "CURRENCY_TEST,ITEM_X" }, { userId: "u-active" }), Res as any);
    assert.equal(Res.body.hasCharacter, true);
    assert.deepEqual(Object.keys(Res.body.balances).sort(), ["CURRENCY_TEST", "ITEM_X"]);
});
