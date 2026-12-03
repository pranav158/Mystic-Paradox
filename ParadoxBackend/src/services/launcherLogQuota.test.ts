/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-10-17] The launcher log upload limits (services/launcherLogQuota.ts).
import assert from "node:assert/strict";
import test from "node:test";
import {
    LOG_UPLOAD_FILES_PER_HOUR,
    LogUploadQuotaRefusal,
    MAX_ACCOUNT_STORAGE_BYTES,
    MAX_SESSION_STORAGE_BYTES,
    MAX_REQUEST_BYTES,
    MAX_SESSIONS_PER_ACCOUNT,
    MAX_UPLOAD_BYTES,
    TrimmedLogUpload,
} from "./launcherLogQuota";

const MB = 1024 * 1024;

test("the limits: 10 MB a file, 64 MB an upload, 500 MB an account, 240 files an hour", () => {
    assert.equal(MAX_UPLOAD_BYTES, 10 * MB);
    assert.equal(MAX_SESSION_STORAGE_BYTES, 64 * MB);
    assert.equal(MAX_ACCOUNT_STORAGE_BYTES, 500 * MB);
    assert.equal(LOG_UPLOAD_FILES_PER_HOUR, 240);
});

test("a file within every limit is stored", () => {
    assert.equal(LogUploadQuotaRefusal({ totalBytes: 100 * MB, sessionCount: 3, sessionBytes: 20 * MB, replacedBytes: 0 }, false, 8 * MB), null);
});

test("a file sent again replaces its earlier copy, which is not counted twice", () => {
    const Usage = { totalBytes: MAX_ACCOUNT_STORAGE_BYTES - 2 * MB, sessionCount: 3, sessionBytes: 30 * MB, replacedBytes: 8 * MB };
    assert.equal(LogUploadQuotaRefusal(Usage, false, 8 * MB), null);
    assert.equal(LogUploadQuotaRefusal({ ...Usage, replacedBytes: 0 }, false, 8 * MB), "Storage quota reached for this account.");
    // The same for one upload: re-sending its 8 MB client log into a 60 MB upload still fits.
    assert.equal(LogUploadQuotaRefusal({ totalBytes: 60 * MB, sessionCount: 1, sessionBytes: 60 * MB, replacedBytes: 8 * MB }, false, 8 * MB), null);
});

test("an upload over 64 MB, an account over 500 MB and a 201st session are refused", () => {
    assert.equal(
        LogUploadQuotaRefusal({ totalBytes: 60 * MB, sessionCount: 1, sessionBytes: 60 * MB, replacedBytes: 0 }, false, 5 * MB),
        "Storage limit reached for this upload.",
    );
    assert.equal(
        LogUploadQuotaRefusal({ totalBytes: 498 * MB, sessionCount: 9, sessionBytes: 0, replacedBytes: 0 }, true, 3 * MB),
        "Storage quota reached for this account.",
    );
    assert.equal(
        LogUploadQuotaRefusal({ totalBytes: 0, sessionCount: MAX_SESSIONS_PER_ACCOUNT, sessionBytes: 0, replacedBytes: 0 }, true, 1),
        "Session limit reached for this account.",
    );
    // An existing session takes more files even at the session count limit.
    assert.equal(LogUploadQuotaRefusal({ totalBytes: 0, sessionCount: MAX_SESSIONS_PER_ACCOUNT, sessionBytes: 0, replacedBytes: 0 }, false, 1), null);
});

// [2026-10-17] Launchers before 0.1.77 send a whole game log (a 14 MB one was refused with 413 on 17 Oct).
test("a file within 10 MB is stored as sent", () => {
    const Body = Buffer.from("line one\nline two\n");
    assert.equal(TrimmedLogUpload("launcher.log", Body), Body);
    assert.equal(TrimmedLogUpload("metadata.json", Body), Body);
});

test("a larger .log file keeps its newest 10 MB from a whole line, under a note; a larger non-log file is refused", () => {
    assert.ok(MAX_REQUEST_BYTES > MAX_UPLOAD_BYTES && MAX_REQUEST_BYTES < 64 * MB, "the request limit stays under the proxy's 64 MB");
    const Line = "[22:40:10.653] pid=30640 [MovementDiag] a line of a game log\n";
    const Body = Buffer.from(Line.repeat(Math.ceil((14 * MB) / Line.length)));
    const Stored = TrimmedLogUpload("runtime-mysticparadox_dll_port0.log", Body);
    assert.ok(Stored !== null);
    assert.ok(Stored.byteLength <= MAX_UPLOAD_BYTES, "within the per-file limit");
    const Text = Stored.toString("utf8");
    const FirstBreak = Text.indexOf("\n");
    assert.match(Text.slice(0, FirstBreak), /^\[upload trimmed by the server: the oldest \d+ of \d+ bytes dropped\]$/);
    assert.ok(Text.slice(FirstBreak + 1).startsWith(Line), "the kept part starts at a whole line");
    assert.ok(Body.toString("utf8").endsWith(Text.slice(FirstBreak + 1)), "the kept part is the newest part");
    const Dropped = Number(/oldest (\d+) of/.exec(Text)![1]);
    assert.equal(Dropped + (Stored.byteLength - FirstBreak - 1), Body.byteLength, "the note counts exactly what was dropped");
    assert.equal(TrimmedLogUpload("config-Game.ini", Body), null);
    assert.equal(TrimmedLogUpload("upload-manifest.json", Body), null);
});
