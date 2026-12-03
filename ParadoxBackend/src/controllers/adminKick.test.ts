/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { KickPlayer, OperatorKickMessage, UpdatePlayerAccess } from "./admin";
import { GetRepositories, UsePersistenceForTest } from "../persistence";
import { OpenTestRealm, TestRealm } from "../persistence/sqlite/testSupport";
import type { LauncherAccountRecord } from "../persistence/contracts/LauncherAccountRepository";
import { sessionRegistry, RegisteredConnection } from "../realtime/SessionRegistry";

// [2026-10-25] The operator's kick, and the kick a ban or a disable makes.
// The P2P module's part (KickAccount) has its own tests (p2p/controllers/operatorKick.test.ts); here: the route's rules, the audit,
// and which access changes kick and close the chat.

let Realm: TestRealm;
const OPERATOR = "operator-1";

function Account(userId: string, extra: Partial<LauncherAccountRecord> = {}): LauncherAccountRecord {
    return {
        userId, email: `${userId}@example.test`, displayNameNormalized: userId, displayName: userId, passwordHash: "x",
        status: "active", approvalStatus: "approved", roles: ["player"], createdAt: "2026-07-01T00:00:00.000Z", usernameSet: true,
        emailVerifiedAt: "2026-07-01T00:00:00.000Z", ...extra
    } as LauncherAccountRecord;
}

async function Call(handler: (req: any, res: any) => Promise<void>, targetUserId: string, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
    const Reply = { status: 200, body: undefined as any };
    const Res: any = { status(code: number) { Reply.status = code; return this; }, json(value: any) { Reply.body = value; return this; } };
    const Req: any = { params: { userId: targetUserId }, body, ip: "127.0.0.1", AdminAuth: { account: Account(OPERATOR, { roles: ["player", "admin"] }) } };
    await handler(Req, Res);
    return Reply;
}

function ChatConnection(userId: string, closed: string[]): RegisteredConnection {
    return { connId: `conn-${userId}`, accountId: userId, resource: "game", send: () => undefined, close: (code) => { closed.push(`${userId}:${code}`); } };
}

before(() => {
    Realm = OpenTestRealm("admin-kick");
    UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
});

after(async () => {
    UsePersistenceForTest(undefined);
    await Realm.cleanup();
});

test("the kick message is the server's, with the operator's reason", () => {
    assert.equal(OperatorKickMessage("spamming chat"), "You were removed from the game by the server: spamming chat");
    assert.equal(OperatorKickMessage(""), "You were removed from the game by the server.");
});

test("a kick needs a reason, never targets the operator, answers 404 for nobody, and is audited", async () => {
    await GetRepositories().launcherAccounts.create(Account("kick-me"));
    assert.equal((await Call(KickPlayer, "kick-me", { reason: "x" })).status, 400);
    assert.equal((await Call(KickPlayer, OPERATOR, { reason: "testing" })).body.error.code, "ADMIN_SELF_KICK");
    assert.equal((await Call(KickPlayer, "nobody", { reason: "testing" })).status, 404);

    const closed: string[] = [];
    sessionRegistry.bind("kick-me", "game", ChatConnection("kick-me", closed));
    const Reply = await Call(KickPlayer, "kick-me", { reason: "AFK in Ramsgate\nfor an hour" });
    assert.equal(Reply.status, 200);
    assert.equal(typeof Reply.body.kick.realms, "number");
    assert.equal(Reply.body.kick.chatClosed, 0, "a kick leaves the account and its chat alone");
    assert.deepEqual(closed, []);
    const Audit = (await GetRepositories().admin.listAudit("kick-me", 0, 10)).records.find((entry) => entry.action === "player.kick");
    assert.ok(Audit, "audited");
    assert.equal(Audit!.reason, "AFK in Ramsgate for an hour", "control characters become spaces");
    sessionRegistry.closeAccount("kick-me", 1000, "test cleanup");
});

test("a ban and a disable kick and close the chat; an approval change does not; the account change stands", async () => {
    const Repos = GetRepositories();
    await Repos.launcherAccounts.create(Account("ban-me"));
    await Repos.launcherAccounts.create(Account("disable-me"));
    await Repos.launcherAccounts.create(Account("pending-me"));
    const closed: string[] = [];
    for (const id of ["ban-me", "disable-me", "pending-me"]) sessionRegistry.bind(id, "game", ChatConnection(id, closed));

    const Banned = await Call(UpdatePlayerAccess, "ban-me", { status: "banned", reason: "cheating" });
    assert.equal(Banned.status, 200);
    assert.equal(Banned.body.account.status, "banned");
    assert.equal(Banned.body.kick.chatClosed, 1);
    const Disabled = await Call(UpdatePlayerAccess, "disable-me", { status: "disabled", reason: "chargeback" });
    assert.equal(Disabled.body.kick.chatClosed, 1);
    const Pending = await Call(UpdatePlayerAccess, "pending-me", { approvalStatus: "pending", reason: "role removed" });
    assert.equal(Pending.body.kick, undefined, "the Discord role sync's approval changes never kick");
    assert.deepEqual(closed.sort(), ["ban-me:1008", "disable-me:1008"]);

    const Again = await Call(UpdatePlayerAccess, "ban-me", { status: "banned", reason: "still cheating" });
    assert.equal(Again.body.kick, undefined, "already banned: nothing to kick again");
    sessionRegistry.closeAccount("pending-me", 1000, "test cleanup");
});
