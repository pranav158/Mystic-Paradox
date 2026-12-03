/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PRIVACY_VERSION } from "../legal/legalPolicy";
import { LogUploadPolicyField } from "../controllers/launcherPolicy";
import { LogUploadQuotaRefusal } from "./launcherLogQuota";
import {
    ForgetLogStoreSizeForTest, LOG_UPLOAD_PRIVACY_VERSION, LogStoreBytes, LogStoreCapBytes, LogUploadAccessFor, LogUploadModeOf,
    NoteLogStoreWrite, PLAYER_LOG_LIMITS, TESTER_LOG_LIMITS
} from "./logUploadAccess";

// [2026-11-01] "Upload logs" for everyone (services/logUploadAccess.ts).

const TESTER = { roles: ["tester"] };
const PLAYER_NEW = { roles: [], consent: { privacyVersion: LOG_UPLOAD_PRIVACY_VERSION } };
const PLAYER_OLD = { roles: [], consent: { privacyVersion: "2026-10-23" } };

test("testers always upload with their own limits; with testers only, nobody else does", () => {
    for (const mode of ["testers", "everyone"] as const) {
        const access = LogUploadAccessFor(TESTER, mode);
        assert.equal(access.allowed, true);
        assert.equal(access.tester, true);
        assert.deepEqual(access.limits, TESTER_LOG_LIMITS);
    }
    const refused = LogUploadAccessFor(PLAYER_NEW, "testers");
    assert.equal(refused.allowed, false);
    assert.equal(refused.refusal, "AUTH_TESTER_REQUIRED");
    assert.equal(refused.privacyNeeded, false);
});

test("open to everyone: a player who accepted the new Privacy Policy uploads with the player limits, one who did not is asked to", () => {
    const allowed = LogUploadAccessFor(PLAYER_NEW, "everyone");
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.tester, false);
    assert.deepEqual(allowed.limits, PLAYER_LOG_LIMITS);
    assert.equal(LogUploadAccessFor({ roles: [], consent: { privacyVersion: "2026-12-01" } }, "everyone").allowed, true, "a later version counts");

    for (const account of [PLAYER_OLD, { roles: [] }, { roles: [], consent: null }]) {
        const asked = LogUploadAccessFor(account, "everyone");
        assert.equal(asked.allowed, false);
        assert.equal(asked.privacyNeeded, true);
        assert.equal(asked.refusal, "LOG_UPLOAD_PRIVACY_REQUIRED");
    }
});

test("anything but everyone is testers only", () => {
    assert.equal(LogUploadModeOf({ logUploads: "everyone" }), "everyone");
    for (const value of [undefined, "testers", "EVERYONE", 1, null]) assert.equal(LogUploadModeOf({ logUploads: value }), "testers");
});

test("the launcher's policy field says whether this account may upload and what it must accept", () => {
    assert.deepEqual(LogUploadPolicyField(PLAYER_OLD, { logUploads: "everyone" }),
        { allowed: false, privacyNeeded: true, privacyVersion: LOG_UPLOAD_PRIVACY_VERSION });
    assert.deepEqual(LogUploadPolicyField(PLAYER_NEW, { logUploads: "everyone" }),
        { allowed: true, privacyNeeded: false, privacyVersion: LOG_UPLOAD_PRIVACY_VERSION });
    assert.deepEqual(LogUploadPolicyField(PLAYER_NEW, {}), { allowed: false, privacyNeeded: false, privacyVersion: LOG_UPLOAD_PRIVACY_VERSION });
    assert.equal(LogUploadPolicyField(TESTER, {}).allowed, true);
});

test("a player's limits are smaller than a tester's", () => {
    const usage = { totalBytes: 90 * 1024 * 1024, sessionCount: 3, sessionBytes: 0, replacedBytes: 0 };
    const file = 20 * 1024 * 1024;
    assert.equal(LogUploadQuotaRefusal(usage, true, file, TESTER_LOG_LIMITS), null);
    assert.equal(LogUploadQuotaRefusal(usage, true, file, PLAYER_LOG_LIMITS), "Storage quota reached for this account.");
    assert.equal(LogUploadQuotaRefusal({ ...usage, totalBytes: 0, sessionCount: PLAYER_LOG_LIMITS.sessions }, true, 1, PLAYER_LOG_LIMITS),
        "Session limit reached for this account.");
    assert.equal(LogUploadQuotaRefusal({ ...usage, totalBytes: 0 }, false, 1), null, "the default limits are a tester's");
});

test("the store cap reads LAUNCHER_LOG_STORAGE_MAX_GB (1-500, default 10)", () => {
    const GiB = 1024 * 1024 * 1024;
    assert.equal(LogStoreCapBytes({}), 10 * GiB);
    assert.equal(LogStoreCapBytes({ LAUNCHER_LOG_STORAGE_MAX_GB: "25" }), 25 * GiB);
    assert.equal(LogStoreCapBytes({ LAUNCHER_LOG_STORAGE_MAX_GB: "0" }), 10 * GiB);
    assert.equal(LogStoreCapBytes({ LAUNCHER_LOG_STORAGE_MAX_GB: "x" }), 10 * GiB);
});

test("the store size is the files under it, read again once a minute and grown by each write", () => {
    ForgetLogStoreSizeForTest();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "log-store-"));
    try {
        fs.mkdirSync(path.join(root, "user-a", "session-1"), { recursive: true });
        fs.writeFileSync(path.join(root, "user-a", "session-1", "launcher.log"), Buffer.alloc(1000));
        fs.writeFileSync(path.join(root, "user-a", "session-1", ".uploaded-at.json"), Buffer.alloc(24));
        assert.equal(LogStoreBytes(root, 1_000), 1024);
        fs.writeFileSync(path.join(root, "user-a", "session-1", "more.log"), Buffer.alloc(500));
        assert.equal(LogStoreBytes(root, 30_000), 1024, "cached for a minute");
        NoteLogStoreWrite(root, 500);
        assert.equal(LogStoreBytes(root, 30_000), 1524);
        assert.equal(LogStoreBytes(root, 62_000), 1524, "walked again");
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
        ForgetLogStoreSizeForTest();
    }
});
