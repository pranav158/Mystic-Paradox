/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import fs from "node:fs";
import path from "node:path";
import { TESTER_ROLE } from "../security/testerFeatures";
import { LOG_UPLOAD_FILES_PER_HOUR, MAX_ACCOUNT_STORAGE_BYTES, MAX_SESSIONS_PER_ACCOUNT } from "./launcherLogQuota";

// [2026-11-01] Who may send the launcher's "Upload logs"
// (routes/launcherLogs.ts): testers only (as before), or every player once the operator opens it on the manager's Player logs page
// (operations policy `logUploads`). A player without the tester role must have accepted the Privacy Policy that describes the open
// upload (LOG_UPLOAD_PRIVACY_VERSION or later); an upload from a tester account needs nothing new. Players get smaller limits than testers, and the
// whole log store has a cap that only their uploads are refused at.

export type LogUploadMode = "testers" | "everyone";
export const LOG_UPLOAD_MODES: readonly LogUploadMode[] = ["testers", "everyone"];

/** The operations policy's mode: anything but "everyone" (absent, damaged) is testers only. */
export function LogUploadModeOf(policy: { logUploads?: unknown }): LogUploadMode {
    return policy.logUploads === "everyone" ? "everyone" : "testers";
}

/** The first Privacy Policy version that says every player may send logs (legal/legalPolicy.ts PRIVACY_VERSION since 1 Nov). */
export const LOG_UPLOAD_PRIVACY_VERSION = "2026-11-01";

export interface LogUploadLimits {
    accountBytes: number;
    sessions: number;
    filesPerHour: number;
}

export const TESTER_LOG_LIMITS: LogUploadLimits = {
    accountBytes: MAX_ACCOUNT_STORAGE_BYTES, sessions: MAX_SESSIONS_PER_ACCOUNT, filesPerHour: LOG_UPLOAD_FILES_PER_HOUR
};
/** About two full uploads kept, ten sessions, a quarter of a tester's hourly rate. */
export const PLAYER_LOG_LIMITS: LogUploadLimits = { accountBytes: 100 * 1024 * 1024, sessions: 10, filesPerHour: 60 };

export interface LogUploadAccess {
    allowed: boolean;
    tester: boolean;
    /** Uploads are open, but this player has not accepted LOG_UPLOAD_PRIVACY_VERSION yet. */
    privacyNeeded: boolean;
    refusal?: "AUTH_TESTER_REQUIRED" | "LOG_UPLOAD_PRIVACY_REQUIRED";
    limits: LogUploadLimits;
}

/** Pure: what this account may do under `mode`. Version strings are dates ("2026-10-14.2" style), so later ones sort after. */
export function LogUploadAccessFor(account: { roles: readonly string[]; consent?: { privacyVersion?: string } | null },
    mode: LogUploadMode): LogUploadAccess {
    if (account.roles.includes(TESTER_ROLE)) return { allowed: true, tester: true, privacyNeeded: false, limits: TESTER_LOG_LIMITS };
    if (mode !== "everyone") {
        return { allowed: false, tester: false, privacyNeeded: false, refusal: "AUTH_TESTER_REQUIRED", limits: PLAYER_LOG_LIMITS };
    }
    const Accepted = account.consent?.privacyVersion;
    if (typeof Accepted === "string" && Accepted >= LOG_UPLOAD_PRIVACY_VERSION) {
        return { allowed: true, tester: false, privacyNeeded: false, limits: PLAYER_LOG_LIMITS };
    }
    return { allowed: false, tester: false, privacyNeeded: true, refusal: "LOG_UPLOAD_PRIVACY_REQUIRED", limits: PLAYER_LOG_LIMITS };
}

/** The whole log store's size past which a player's (not a tester's) upload is refused: LAUNCHER_LOG_STORAGE_MAX_GB, default 10. */
export function LogStoreCapBytes(environment: NodeJS.ProcessEnv = process.env): number {
    const Gb = Number(environment.LAUNCHER_LOG_STORAGE_MAX_GB);
    return (Number.isFinite(Gb) && Gb >= 1 && Gb <= 500 ? Gb : 10) * 1024 * 1024 * 1024;
}

const STORE_SIZE_CACHE_MS = 60_000;
let StoreSize: { root: string; bytes: number; at: number } | undefined;

/** Every file under the log store, read again at most once a minute (a walk of every account's folders). */
export function LogStoreBytes(root: string, nowMs: number = Date.now()): number {
    if (StoreSize !== undefined && StoreSize.root === root && nowMs - StoreSize.at < STORE_SIZE_CACHE_MS) return StoreSize.bytes;
    let Bytes = 0;
    const Walk = (dir: string, depth: number) => {
        let Entries: fs.Dirent[];
        try { Entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const Entry of Entries) {
            const Full = path.join(dir, Entry.name);
            if (Entry.isDirectory()) { if (depth < 3) Walk(Full, depth + 1); }
            else if (Entry.isFile()) { try { Bytes += fs.statSync(Full).size; } catch { /* removed meanwhile */ } }
        }
    };
    Walk(root, 0);
    StoreSize = { root, bytes: Bytes, at: nowMs };
    return Bytes;
}

/** A stored file makes the cached size grow at once (the next walk corrects it). */
export function NoteLogStoreWrite(root: string, bytes: number): void {
    if (StoreSize !== undefined && StoreSize.root === root) StoreSize.bytes += bytes;
}

export function ForgetLogStoreSizeForTest(): void {
    StoreSize = undefined;
}
