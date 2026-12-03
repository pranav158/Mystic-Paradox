/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import fs from "node:fs";
import path from "node:path";
import { isAllowedLauncherLogFileName, isSafeSegment, LAUNCHER_LOG_SESSION_ID_PATTERN } from "./launcherLogNames";
import { ListUploadedLogSessions, UploadedAtOf, UploadedLogSession } from "./launcherLogRetention";

// [2026-10-15] The operator's view of the tester uploads (routes: controllers/adminPlayerLogs.ts). Every function takes the upload root
// as an argument, so the tests use a temporary folder. Paths are checked before any file is touched: a segment must be a plain name, a
// file must carry one of the launcher's names, a folder or file that is a symbolic link is never followed, and the session must resolve
// inside the root. Contents are returned as bytes; nothing here logs them.

/** The largest file the admin view serves. An upload is capped at the same size, so a larger file is not one the launcher wrote. */
export const PLAYER_LOG_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const PLAYER_LOG_LIST_DEFAULT_LIMIT = 50;
export const PLAYER_LOG_LIST_MAX_LIMIT = 200;
/** The reason an operator gives for a deletion (trimmed length), written to the audit record. */
export const PLAYER_LOG_REASON_MIN = 8;
export const PLAYER_LOG_REASON_MAX = 200;

const TEXT_TYPE = "text/plain; charset=utf-8";
const JSON_TYPE = "application/json; charset=utf-8";

export interface PlayerLogFile {
    name: string;
    size: number;
}

/**
 * [2026-11-08] What an upload says about its session, read from its metadata.json and upload-manifest.json, so a reader can tell an
 * earlier session sent today from the latest one. A field the upload did not carry is absent (launchers before 0.1.105 send no
 * selection, note or server name).
 */
export interface PlayerLogSessionDetails {
    /** The upload's short code (`XXXX-XXXX`), the one the launcher shows the player. */
    reference: string;
    /** When the session was played, and how it ended (metadata.json). */
    playedAt?: string;
    endedAt?: string;
    exitCode?: number;
    channel?: string;
    serverName?: string;
    realmName?: string;
    launcherVersion?: string;
    runtimeVersion?: string;
    /** `play` (a Play session) or `host` (no Play session on that PC: the host's logs of the last day). */
    uploadKind?: "play" | "host";
    /** `latest` (the account's newest session on that PC when sent) or `older` (an earlier one the player chose). */
    selection?: "latest" | "older";
    /** How many of the account's sessions on that PC began after this one. */
    newerSessions?: number;
    /** The player's own words about the problem. */
    note?: string;
    /** How many times the player sent this session (each send replaces the files). */
    sendCount?: number;
    /** Whether the game was still running when the logs were sent. */
    gameRunning?: boolean;
}

export interface PlayerLogSession {
    userId: string;
    launchSessionId: string;
    /** The last upload of the session (UTC, milliseconds). */
    uploadedAt: string;
    /** The launcher's files that are present (other names are never listed). */
    files: PlayerLogFile[];
    totalBytes: number;
    details: PlayerLogSessionDetails;
}

export interface PlayerLogPage {
    sessions: PlayerLogSession[];
    /** Pass as `before` to get the sessions uploaded earlier than this page; null when this page is the last. */
    nextBefore: string | null;
}

export interface PlayerLogRefusal {
    ok: false;
    status: 400 | 404 | 413;
    code: string;
    message: string;
}

export interface PlayerLogFileBytes {
    ok: true;
    name: string;
    contentType: string;
    bytes: Buffer;
}

function Refuse(status: 400 | 404 | 413, code: string, message: string): PlayerLogRefusal {
    return { ok: false, status, code, message };
}

function LStatOrUndefined(target: string): fs.Stats | undefined {
    try {
        return fs.lstatSync(target);
    } catch {
        return undefined;
    }
}

function CompareText(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

/** The launcher's files in one session folder, by name. Other names and links are left out. */
function FilesOf(sessionDir: string): PlayerLogFile[] {
    const Files: PlayerLogFile[] = [];
    for (const Name of fs.readdirSync(sessionDir)) {
        if (!isAllowedLauncherLogFileName(Name)) continue;
        const Stat = LStatOrUndefined(path.join(sessionDir, Name));
        if (Stat === undefined || !Stat.isFile()) continue;
        Files.push({ name: Name, size: Stat.size });
    }
    return Files.sort((a, b) => CompareText(a.name, b.name));
}

/** The largest metadata.json or manifest the list reads for a session's details. */
const DETAILS_FILE_MAX_BYTES = 1024 * 1024;
const PLAYER_NOTE_MAX = 1000;

/** A small JSON object file of a session folder, or undefined (missing, a link, too large, not an object). */
function ReadJsonObject(file: string): Record<string, unknown> | undefined {
    const Stat = LStatOrUndefined(file);
    if (Stat === undefined || !Stat.isFile() || Stat.size > DETAILS_FILE_MAX_BYTES) return undefined;
    try {
        const Value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
        return Value !== null && typeof Value === "object" && !Array.isArray(Value) ? Value as Record<string, unknown> : undefined;
    } catch {
        return undefined;
    }
}

function TextField(value: unknown, max = 200): string | undefined {
    if (typeof value !== "string") return undefined;
    const Clean = value.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "").trim();
    return Clean === "" ? undefined : Clean.slice(0, max);
}

function TimeField(value: unknown): string | undefined {
    const Text = TextField(value, 40);
    return Text !== undefined && Number.isFinite(Date.parse(Text)) ? Text : undefined;
}

function CountField(value: unknown): number | undefined {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xFFFFFFFF ? value : undefined;
}

/** The launcher's short code for an upload id: its first 8 letters or digits, upper case, as `XXXX-XXXX` (log_upload.rs upload_reference). */
export function UploadReferenceOf(launchSessionId: string): string {
    const Compact = launchSessionId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8).toUpperCase();
    return Compact.length <= 4 ? Compact : `${Compact.slice(0, 4)}-${Compact.slice(4)}`;
}

/** [2026-11-08] The session's details from the upload's own files (never trusted for anything but display). */
export function DetailsOf(sessionDir: string, launchSessionId: string): PlayerLogSessionDetails {
    const Metadata = ReadJsonObject(path.join(sessionDir, "metadata.json")) ?? {};
    const Manifest = ReadJsonObject(path.join(sessionDir, "upload-manifest.json")) ?? {};
    const Kind = TextField(Manifest.uploadKind) ?? TextField(Metadata.uploadKind);
    const Selection = TextField(Manifest.selection);
    const Details: PlayerLogSessionDetails = {
        reference: UploadReferenceOf(launchSessionId),
        playedAt: TimeField(Manifest.sessionStartedAt) ?? TimeField(Metadata.startedAt),
        endedAt: TimeField(Manifest.sessionExitedAt) ?? TimeField(Metadata.exitedAt),
        exitCode: CountField(Manifest.sessionExitCode) ?? CountField(Metadata.exitCode),
        channel: TextField(Metadata.channel, 40),
        serverName: TextField(Metadata.serverName, 80),
        realmName: TextField(Metadata.realmName, 40),
        launcherVersion: TextField(Manifest.launcherVersion, 40) ?? TextField(Metadata.launcherVersion, 40),
        runtimeVersion: TextField(Metadata.runtimeVersion, 40),
        uploadKind: Kind === "play" || Kind === "host" ? Kind : undefined,
        selection: Selection === "latest" || Selection === "older" ? Selection : undefined,
        newerSessions: CountField(Manifest.newerSessions),
        note: typeof Manifest.playerNote === "string" ? Manifest.playerNote.trim().slice(0, PLAYER_NOTE_MAX) || undefined : undefined,
        sendCount: CountField(Manifest.sendCount),
        gameRunning: typeof Manifest.gameRunning === "boolean" ? Manifest.gameRunning : undefined,
    };
    for (const Key of Object.keys(Details) as (keyof PlayerLogSessionDetails)[]) {
        if (Details[Key] === undefined) delete Details[Key];
    }
    return Details;
}

function SummaryOf(session: UploadedLogSession, uploadedMs: number): PlayerLogSession {
    const Files = FilesOf(session.dir);
    return {
        userId: session.userId,
        launchSessionId: session.sessionId,
        uploadedAt: new Date(uploadedMs).toISOString(),
        files: Files,
        totalBytes: Files.reduce((sum, file) => sum + file.size, 0),
        details: DetailsOf(session.dir, session.sessionId),
    };
}

/**
 * The uploaded sessions, newest first. `userId` limits the list to one account; `before` (milliseconds) keeps only the sessions uploaded
 * strictly earlier. A page never splits a group of sessions with the same upload time, so `nextBefore` loses none of them.
 */
export function ListPlayerLogSessions(root: string, options: { userId?: string; limit: number; before?: number }): PlayerLogPage {
    if (options.userId !== undefined && !isSafeSegment(options.userId)) return { sessions: [], nextBefore: null };
    // Whole milliseconds: the cursor is an ISO string, and a fraction would move a session across the boundary.
    const Sorted = ListUploadedLogSessions(root, options.userId)
        .map((session) => ({ session, uploadedMs: Math.floor(session.uploadedAtMs) }))
        .filter((entry) => options.before === undefined || entry.uploadedMs < options.before)
        .sort((a, b) => (b.uploadedMs - a.uploadedMs)
            || CompareText(a.session.userId, b.session.userId)
            || CompareText(a.session.sessionId, b.session.sessionId));
    let Take = Math.min(options.limit, Sorted.length);
    if (Sorted.length > options.limit) {
        const Edge = Sorted[options.limit - 1].uploadedMs;
        while (Take < Sorted.length && Sorted[Take].uploadedMs === Edge) Take += 1;
    }
    const Page = Sorted.slice(0, Take).map((entry) => SummaryOf(entry.session, entry.uploadedMs));
    const NextBefore = Take < Sorted.length ? new Date(Sorted[Take - 1].uploadedMs).toISOString() : null;
    return { sessions: Page, nextBefore: NextBefore };
}

/** Resolves a session folder under the root, or refuses. Nothing below the root is a link, and the folder resolves inside the root. */
function LocateSession(root: string, userId: string, launchSessionId: string): { ok: true; sessionDir: string } | PlayerLogRefusal {
    if (!isSafeSegment(userId) || !isSafeSegment(launchSessionId) || !LAUNCHER_LOG_SESSION_ID_PATTERN.test(launchSessionId)) {
        return Refuse(400, "PLAYER_LOG_PATH", "The account or session id is not a valid folder name.");
    }
    const Missing = Refuse(404, "PLAYER_LOG_NOT_FOUND", "No such uploaded session.");
    if (!fs.existsSync(root)) return Missing;
    const UserDir = path.join(root, userId);
    const SessionDir = path.join(UserDir, launchSessionId);
    const UserStat = LStatOrUndefined(UserDir);
    const SessionStat = LStatOrUndefined(SessionDir);
    if (UserStat === undefined || !UserStat.isDirectory() || SessionStat === undefined || !SessionStat.isDirectory()) return Missing;
    const RootReal = fs.realpathSync(root);
    const SessionReal = fs.realpathSync(SessionDir);
    const Relative = path.relative(RootReal, SessionReal);
    if (Relative === "" || path.isAbsolute(Relative) || Relative.split(path.sep)[0] === "..") return Missing;
    return { ok: true, sessionDir: SessionDir };
}

/** The bytes of one launcher file of one uploaded session. Only the launcher's names; at most PLAYER_LOG_FILE_MAX_BYTES. */
export function ReadPlayerLogFile(root: string, userId: string, launchSessionId: string, fileName: string): PlayerLogFileBytes | PlayerLogRefusal {
    if (!isSafeSegment(fileName)) return Refuse(400, "PLAYER_LOG_PATH", "The file name is not a valid file name.");
    if (!isAllowedLauncherLogFileName(fileName)) {
        return Refuse(400, "PLAYER_LOG_NAME_REFUSED", "Only the files a launcher uploads can be read (its logs, the game's logs and settings, the manifest).");
    }
    const Located = LocateSession(root, userId, launchSessionId);
    if (!Located.ok) return Located;
    const FilePath = path.join(Located.sessionDir, fileName);
    const Stat = LStatOrUndefined(FilePath);
    if (Stat === undefined || !Stat.isFile()) return Refuse(404, "PLAYER_LOG_NOT_FOUND", "No such file in that session.");
    if (Stat.size > PLAYER_LOG_FILE_MAX_BYTES) return Refuse(413, "PLAYER_LOG_TOO_LARGE", "That file is larger than the admin view serves.");
    let Bytes: Buffer;
    try {
        Bytes = fs.readFileSync(FilePath);
    } catch {
        return Refuse(404, "PLAYER_LOG_NOT_FOUND", "No such file in that session.");
    }
    if (Bytes.length > PLAYER_LOG_FILE_MAX_BYTES) return Refuse(413, "PLAYER_LOG_TOO_LARGE", "That file is larger than the admin view serves.");
    // [2026-10-17] metadata.json and the upload's manifest are JSON; the logs and settings files are text.
    return { ok: true, name: fileName, contentType: fileName.endsWith(".json") ? JSON_TYPE : TEXT_TYPE, bytes: Bytes };
}

/** Removes one uploaded session folder and returns what it held (for the audit record). The folder is never followed through a link. */
export function DeletePlayerLogSession(root: string, userId: string, launchSessionId: string): { ok: true; session: PlayerLogSession } | PlayerLogRefusal {
    const Located = LocateSession(root, userId, launchSessionId);
    if (!Located.ok) return Located;
    const Uploaded = Math.floor(UploadedAtOf(Located.sessionDir));
    const Summary = SummaryOf({ userId, sessionId: launchSessionId, dir: Located.sessionDir, uploadedAtMs: Uploaded }, Uploaded);
    fs.rmSync(Located.sessionDir, { recursive: true, force: true });
    return { ok: true, session: Summary };
}
