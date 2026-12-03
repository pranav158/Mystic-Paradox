/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import type { AddressInfo } from "node:net";
import express, { NextFunction, Request, Response } from "express";
import { UsePersistenceForTest } from "../persistence";
import { CreateRealmsAdminRouter } from "./routes/realmsAdmin";
import { Rejects, SetupRealms, T0 } from "./realmsTestKit";

// [2026-10-26] The manager's Discover page: featured realms come first, hidden ones are left out for players, and every listed realm
// (hidden ones too) is on the page with the operator's marks.

after(() => UsePersistenceForTest(undefined));

async function ListedThree() {
    const kit = SetupRealms();
    const alpha = await kit.create("host-1", "alpha", { listed: true });
    const bravo = await kit.create("host-2", "bravo", { listed: true });
    await kit.create("friend-1", "charlie", { listed: true });
    await kit.create("friend-2", "delta", { listed: false });
    kit.clock.now = T0 + 1000;
    await kit.service.heartbeat("friend-1", {});
    return { ...kit, alpha, bravo };
}

test("a featured realm comes first on Discover and says so; a hidden one is not shown to players", async () => {
    const { service, alpha, bravo } = await ListedThree();
    assert.deepEqual((await service.listListed("friend-2", { limit: 10, offset: 0 })).realms.map((realm) => realm.name), ["charlie", "alpha", "bravo"]);

    await service.adminSetCuration(bravo.realmId, { featured: true, hidden: false, reason: "good host" }, "admin-1");
    await service.adminSetCuration(alpha.realmId, { featured: false, hidden: true, reason: "offensive name" }, "admin-1");
    const shown = (await service.listListed("friend-2", { limit: 10, offset: 0 })).realms;
    assert.deepEqual(shown.map((realm) => realm.name), ["bravo", "charlie"]);
    assert.equal(shown[0].featured, true);
    assert.equal(shown[1].featured, undefined, "only a featured realm carries the mark");

    const page = (await service.adminListListed()).realms;
    assert.deepEqual(page.map((realm) => [realm.name, realm.hidden, realm.featured === true]),
        [["bravo", false, true], ["charlie", false, false], ["alpha", true, false]], "hidden realms stay on the manager's page");
    assert.equal(page[0].hostAccountId, "host-2");
    assert.equal(page[0].curatedBy, "admin-1");
    assert.equal(page[0].curationReason, "good host");
    assert.equal(page.every((realm) => realm.membership === null), true, "the page sees realms as nobody in particular");

    await service.adminSetCuration(alpha.realmId, { featured: false, hidden: false }, "admin-1");
    assert.deepEqual((await service.listListed("friend-2", { limit: 10, offset: 0 })).realms.map((realm) => realm.name), ["bravo", "charlie", "alpha"],
        "clearing both marks shows the realm again");
    await Rejects(service.adminSetCuration("realm-missing", { featured: true, hidden: false }, "admin-1"), "REALM_NOT_FOUND");
});

test("the curation route wants both marks and a reason, refuses both at once, and writes an audit line", async () => {
    const { service, bravo } = await ListedThree();
    const audits: Array<{ action: string; reason?: string }> = [];
    UsePersistenceForTest({ repos: { admin: { appendAudit: async (entry: any) => { audits.push(entry); } } } as any, uow: undefined as any });
    const app = express();
    app.use(express.json());
    const fakeAdmin = (req: Request, _res: Response, next: NextFunction) => { (req as any).AdminAuth = { account: { userId: "admin-1" } }; next(); };
    app.use("/", CreateRealmsAdminRouter({ service, auth: fakeAdmin }));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const patch = (realmId: string, body: unknown) => fetch(`${base}/admin/v1/realms/${realmId}/curation`, {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    try {
        assert.equal((await patch(bravo.realmId, { featured: true, hidden: false })).status, 400, "no reason");
        assert.equal((await patch(bravo.realmId, { featured: true, hidden: true, reason: "both" })).status, 400, "both marks");
        assert.equal((await patch("realm-missing", { featured: true, hidden: false, reason: "test" })).status, 404);
        const done = await patch(bravo.realmId, { featured: true, hidden: false, reason: "good host" });
        assert.equal(done.status, 200);
        assert.deepEqual(audits.map((entry) => [entry.action, entry.reason]), [["realms.curation.update", "good host"]]);
        const listed = await (await fetch(`${base}/admin/v1/realms/listed`)).json() as { realms: Array<{ name: string; featured?: boolean }> };
        assert.equal(listed.realms[0].name, "bravo");
        assert.equal(listed.realms[0].featured, true);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

test("hosted time counts only while the realm serves with someone in it, and not across a long gap", async () => {
    const { clock, service, create } = SetupRealms();
    const realm = await create("host-1", "friends", { listed: true });
    const Minutes = async () => (await service.listListed("friend-2", { limit: 10, offset: 0 })).realms[0].hostedMinutes;
    const Beat = async (atMs: number) => { clock.now = atMs; await service.heartbeat("host-1", {}); };

    await Beat(T0);
    await service.setHosting(realm.realmId, { hubState: "RUNNING" });
    await Beat(T0 + 30_000);
    assert.equal(await Minutes(), 0, "serving, but nobody plays");

    await service.bindPresence("friend-1", realm.realmId);
    await Beat(T0 + 60_000);
    await service.bindPresence("friend-1", realm.realmId);
    await Beat(T0 + 90_000);
    assert.equal(await Minutes(), 1, "two heartbeats with a player: 60 s");

    await service.bindPresence("friend-1", realm.realmId);
    await Beat(T0 + 90_000 + 10 * 60_000);
    assert.equal(await Minutes(), 1, "a 10-minute gap (the host was away) does not count");

    const top = (await service.adminTopHosted()).realms;
    assert.deepEqual(top.map((entry) => [entry.name, entry.hostedMinutes]), [["friends", 1]]);
});
