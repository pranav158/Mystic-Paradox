/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-10-17] The limits of a tester's launcher log uploads (routes/launcherLogs.ts). One upload now sends about 15 files (the launcher
// and game logs, the hosted servers' logs, connection logs, settings files and a manifest), each at most 10 MB, and the launcher keeps
// one upload under 56 MB. A file sent again replaces the earlier copy, so the copy it replaces is not counted twice.

/** The largest single file. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/**
 * [2026-10-17] The largest request body. Launchers before 0.1.77 send a whole game log, which can be well over MAX_UPLOAD_BYTES;
 * such a .log file is accepted and only its newest MAX_UPLOAD_BYTES are kept (TrimmedLogUpload). Below the proxy's own body limit.
 */
export const MAX_REQUEST_BYTES = 56 * 1024 * 1024;
/** Everything one account keeps. */
export const MAX_ACCOUNT_STORAGE_BYTES = 500 * 1024 * 1024;
/** Everything one upload (one session folder) keeps. */
export const MAX_SESSION_STORAGE_BYTES = 64 * 1024 * 1024;
export const MAX_SESSIONS_PER_ACCOUNT = 200;
/** Files one account may upload per hour. */
export const LOG_UPLOAD_FILES_PER_HOUR = 240;

export interface LogStorageUsage {
    /** Every file the account keeps. */
    totalBytes: number;
    sessionCount: number;
    /** Every file of the session the new file goes to. */
    sessionBytes: number;
    /** The earlier copy of the same file in that session, which the new one replaces (0 when there is none). */
    replacedBytes: number;
}

/**
 * What is stored for an uploaded file: the body itself up to MAX_UPLOAD_BYTES; for a larger .log file its newest MAX_UPLOAD_BYTES,
 * starting after the first line break (no half line), under one line that says how much was dropped; null for any other larger file.
 */
export function TrimmedLogUpload(fileName: string, body: Buffer): Buffer | null {
    if (body.byteLength <= MAX_UPLOAD_BYTES) return body;
    if (!fileName.toLowerCase().endsWith(".log")) return null;
    const Note = (dropped: number) => Buffer.from(`[upload trimmed by the server: the oldest ${dropped} of ${body.byteLength} bytes dropped]\n`);
    let Start = body.byteLength - (MAX_UPLOAD_BYTES - Note(body.byteLength).byteLength);
    const LineBreak = body.indexOf(0x0a, Start);
    if (LineBreak !== -1 && LineBreak + 1 < body.byteLength) Start = LineBreak + 1;
    return Buffer.concat([Note(Start), body.subarray(Start)]);
}

/**
 * Why a file cannot be stored, or null when it can. [2026-11-01] `limits`: the account's own (services/logUploadAccess.ts: a tester's are
 * the constants above, a player's smaller).
 */
export function LogUploadQuotaRefusal(usage: LogStorageUsage, isNewSession: boolean, fileBytes: number,
    limits: { accountBytes: number; sessions: number } = { accountBytes: MAX_ACCOUNT_STORAGE_BYTES, sessions: MAX_SESSIONS_PER_ACCOUNT }): string | null {
    if (isNewSession && usage.sessionCount >= limits.sessions) return "Session limit reached for this account.";
    if (usage.totalBytes - usage.replacedBytes + fileBytes > limits.accountBytes) return "Storage quota reached for this account.";
    if (usage.sessionBytes - usage.replacedBytes + fileBytes > MAX_SESSION_STORAGE_BYTES) return "Storage limit reached for this upload.";
    return null;
}
