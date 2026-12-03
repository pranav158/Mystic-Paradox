/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import test, { after, before } from "node:test";
import { UsePersistenceForTest } from "../persistence";
import { OpenTestRealm, TestRealm } from "../persistence/sqlite/testSupport";
import type { LauncherAccountRecord } from "../persistence/contracts/LauncherAccountRepository";
import { LauncherApiError } from "../security/launcherErrors";
import { MainAnswer, MainApiBaseUrl, MainHandoffDeps, SignInFromMain } from "./mainHandoff";

// [2026-10-21] The switch to the test server signs in with the main server's sign-in: the main server confirms the account and offers it
// the test server; a missing account is copied first; the test server's own checks still apply; the main server is never trusted
// beyond its two answers.

const ENV_KEYS = ["AUTH_SIGNING_PRIVKEY_B64", "AUTH_SIGNING_PUBKEY_B64", "MYSTICPARADOX_SERVER_INSTANCE"] as const;
const SAVED_ENV = new Map<string, string | undefined>();
let Realm: TestRealm;
const TOKEN = "main-access-token-0123456789";

function Account(userId: string, extra: Partial<LauncherAccountRecord> = {}): LauncherAccountRecord {
    return {
        userId, email: `${userId}@example.test`, displayNameNormalized: userId.toLowerCase(), displayName: userId, status: "active",
        approvalStatus: "approved", roles: ["player", "staff"], createdAt: "2026-07-01T00:00:00.000Z", usernameSet: true, ...extra,
    } as LauncherAccountRecord;
}

before(() => {
    for (const key of ENV_KEYS) SAVED_ENV.set(key, process.env[key]);
    const Keys = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" },
    });
    process.env.AUTH_SIGNING_PRIVKEY_B64 = Buffer.from(Keys.privateKey).toString("base64");
    process.env.AUTH_SIGNING_PUBKEY_B64 = Buffer.from(Keys.publicKey).toString("base64");
    process.env.MYSTICPARADOX_SERVER_INSTANCE = "test";
    Realm = OpenTestRealm("main-handoff");
    UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
});

after(async () => {
    UsePersistenceForTest(undefined);
    await Realm.cleanup();
    for (const [key, value] of SAVED_ENV) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
});

/** The main server's answers for one account; `calls` records the paths asked. */
function Main(userId: string, offered: boolean, status = 200): { deps: MainHandoffDeps; calls: string[]; copies: string[] } {
    const calls: string[] = [];
    const copies: string[] = [];
    return {
        calls, copies,
        deps: {
            fetchMain: async (path, token): Promise<MainAnswer> => {
                calls.push(path);
                assert.equal(token, TOKEN, "the main token goes only to the main server, as given");
                if (status !== 200) return { status, json: { error: { code: "AUTH_UNAUTHORIZED" } } };
                return path === "/launcher/v1/me"
                    ? { status: 200, json: { userId, displayName: userId } }
                    : { status: 200, json: offered ? { testServer: { offered: true, current: false } } : {} };
            },
            importAccount: async (id) => {
                copies.push(id);
                await Realm.repos.launcherAccounts.create(Account(id));
                return "copied";
            },
        },
    };
}

async function Refused(promise: Promise<unknown>, code: string): Promise<void> {
    await assert.rejects(promise, (error: unknown) => error instanceof LauncherApiError && error.code === code);
}

test("an offered account already on the test server gets a test session at once, with no copy", async () => {
    await Realm.repos.launcherAccounts.create(Account("staff-1"));
    const main = Main("staff-1", true);
    const Session = await SignInFromMain(TOKEN, "dev-1", "PC", "198.51.100.1", main.deps);
    assert.equal(Session.account.userId, "staff-1");
    assert.ok(Session.accessToken.length > 20 && Session.refreshToken.length > 20);
    assert.deepEqual(main.calls, ["/launcher/v1/me", "/launcher/v1/policy"]);
    assert.deepEqual(main.copies, []);
    assert.ok((await Realm.repos.launcherAccounts.findByUserId("staff-1"))?.lastLoginAt, "the sign-in is recorded");
});

test("an offered account the test server does not have is copied from the main server first", async () => {
    const main = Main("staff-new", true);
    const Session = await SignInFromMain(TOKEN, "dev-1", "PC", "198.51.100.2", main.deps);
    assert.equal(Session.account.userId, "staff-new");
    assert.deepEqual(main.copies, ["staff-new"]);
});

test("refusals: not offered, an expired main sign-in, a bad token, the main server's own instance, a banned copy", async () => {
    await Realm.repos.launcherAccounts.create(Account("player-1", { roles: ["player"] }));
    await Refused(SignInFromMain(TOKEN, "d", "PC", "198.51.100.3", Main("player-1", false).deps), "AUTH_TESTER_REQUIRED");
    await Refused(SignInFromMain(TOKEN, "d", "PC", "198.51.100.3", Main("player-1", true, 401).deps), "AUTH_UNAUTHORIZED");
    await Refused(SignInFromMain("short", "d", "PC", "198.51.100.3", Main("player-1", true).deps), "AUTH_VALIDATION_FAILED");
    const unreachable: MainHandoffDeps = { fetchMain: async () => { throw new Error("timeout"); }, importAccount: async () => "not_found" };
    await Refused(SignInFromMain(TOKEN, "d", "PC", "198.51.100.3", unreachable), "TEST_SERVER_HANDOFF_FAILED");
    const notConfigured = { ...Main("staff-x", true).deps, importAccount: async () => "not_configured" as const };
    await Refused(SignInFromMain(TOKEN, "d", "PC", "198.51.100.3", notConfigured), "TEST_SERVER_HANDOFF_FAILED");

    await Realm.repos.launcherAccounts.create(Account("banned-1", { status: "banned" }));
    await Refused(SignInFromMain(TOKEN, "d", "PC", "198.51.100.4", Main("banned-1", true).deps), "AUTH_ACCOUNT_BANNED");

    process.env.MYSTICPARADOX_SERVER_INSTANCE = "main";
    try {
        await Refused(SignInFromMain(TOKEN, "d", "PC", "198.51.100.5", Main("staff-1", true).deps), "NOT_FOUND");
    } finally {
        process.env.MYSTICPARADOX_SERVER_INSTANCE = "test";
    }
});

test("the main server's address: the public one by default, https only when set", () => {
    assert.equal(MainApiBaseUrl({}), "https://paradox.example.com");
    assert.equal(MainApiBaseUrl({ MYSTICPARADOX_MAIN_API_BASE_URL: "https://main.example.test/" }), "https://main.example.test");
    assert.throws(() => MainApiBaseUrl({ MYSTICPARADOX_MAIN_API_BASE_URL: "http://127.0.0.1:5300" }));
});
