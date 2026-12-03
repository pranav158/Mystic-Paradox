/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import express, { Router, Request, Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { HasLauncherAuth } from "../middleware/HasLauncherAuth";
import { GetRepositories, LauncherAccountRecord } from "../persistence";
import { LauncherApiError, SendLauncherError } from "../security/launcherErrors";
import { IsRateLimited } from "../security/rateLimit";
import { logger } from "../logger";
// [2026-10-15] The allowed names and the session id pattern live in services/launcherLogNames.ts (shared with the admin reads).
import { isAllowedLauncherLogFileName, LAUNCHER_LOG_SESSION_ID_PATTERN } from "../services/launcherLogNames";
// [2026-10-17] The limits, raised for the wider upload (services/launcherLogQuota.ts).
import { LogStorageUsage, LogUploadQuotaRefusal, MAX_REQUEST_BYTES, TrimmedLogUpload } from "../services/launcherLogQuota";
// [2026-11-01] Who may upload, and each one's limits (services/logUploadAccess.ts).
import { LogStoreBytes, LogStoreCapBytes, LogUploadAccessFor, LogUploadModeOf, NoteLogStoreWrite } from "../services/logUploadAccess";
import { GetOperationsPolicy } from "../services/operationsPolicy";

// Stored on this backend's own host — it's already the authenticated, publicly-reachable
// service the launcher talks to (paradox.mysticfox.dev), so a session-log upload endpoint
// here needs no new service, deployment, certs, or firewall rules. Sibling-directory
// convention matches LAUNCHER_UPDATE_ROOT (see routes/launcherUpdates.ts / .env) — kept
// outside dist/ so `npm run build`'s clean step and any redeploy never touch it.
export const LOG_STORAGE_ROOT = path.resolve(process.env.LAUNCHER_LOG_STORAGE_DIR ?? path.join(process.cwd(), "..", "MysticLauncherLogs"));

// Per-account and per-upload caps so an uploader can't fill the disk by minting unlimited session ids or re-uploading indefinitely
// (services/launcherLogQuota.ts); [2026-11-01] smaller for players than for testers (services/logUploadAccess.ts).
function accountStorageUsage(userId: string, launchSessionId: string, fileName: string): LogStorageUsage {
    const Usage: LogStorageUsage = { totalBytes: 0, sessionCount: 0, sessionBytes: 0, replacedBytes: 0 };
    const userDir = path.join(LOG_STORAGE_ROOT, userId);
    if (!fs.existsSync(userDir)) return Usage;

    for (const sessionId of fs.readdirSync(userDir)) {
        const sessionDir = path.join(userDir, sessionId);
        if (!fs.statSync(sessionDir).isDirectory()) continue;
        Usage.sessionCount += 1;
        for (const name of fs.readdirSync(sessionDir)) {
            const Size = fs.statSync(path.join(sessionDir, name)).size;
            Usage.totalBytes += Size;
            if (sessionId !== launchSessionId) continue;
            Usage.sessionBytes += Size;
            if (name === fileName) Usage.replacedBytes = Size;
        }
    }
    return Usage;
}

export const launcherLogsRouter = Router();

launcherLogsRouter.put(
    "/launcher/v1/logs/sessions/:launchSessionId/:fileName",
    HasLauncherAuth,
    express.raw({ type: "application/octet-stream", limit: `${MAX_REQUEST_BYTES}b` }),
    async (req: Request, res: Response) => {
        const AuthData = (req as any).LauncherAuthData;
        const Account = await GetRepositories().launcherAccounts.findByUserId(AuthData.userId) as LauncherAccountRecord | undefined;
        // [2026-11-01] Testers always; every player too once the operator opens uploads (services/logUploadAccess.ts), after accepting the
        // Privacy Policy that says so.
        const Access = Account === undefined ? undefined : LogUploadAccessFor(Account, LogUploadModeOf(await GetOperationsPolicy()));
        if (!Account || !Access || !Access.allowed) {
            if (Access?.refusal === "LOG_UPLOAD_PRIVACY_REQUIRED") {
                res.status(403).json({ error: { code: "LOG_UPLOAD_PRIVACY_REQUIRED",
                    message: "Accept the updated Privacy Policy in the launcher to send logs." } });
                return;
            }
            SendLauncherError(res, new LauncherApiError("AUTH_TESTER_REQUIRED", "Tester access is required to upload logs."));
            return;
        }

        if (IsRateLimited(`log-upload:${Account.userId}`, Access.limits.filesPerHour, 60 * 60 * 1000)) {
            res.status(429).json({ error: { code: "LOG_UPLOAD_RATE_LIMITED", message: "Too many uploads. Try again later." } });
            return;
        }
        if (IsRateLimited(`log-upload-ip:${req.ip ?? "unknown"}`, 300, 60 * 60 * 1000)) {
            res.status(429).json({ error: { code: "LOG_UPLOAD_RATE_LIMITED", message: "Too many uploads. Try again later." } });
            return;
        }

        const LaunchSessionId = String(req.params.launchSessionId ?? "");
        const FileName = String(req.params.fileName ?? "");
        if (!LAUNCHER_LOG_SESSION_ID_PATTERN.test(LaunchSessionId) || !isAllowedLauncherLogFileName(FileName)) {
            SendLauncherError(res, new LauncherApiError("AUTH_VALIDATION_FAILED", "Invalid session id or file name."));
            return;
        }
        // byteLength, not length: unlike a string or an array, only a binary body has it.
        if (!Buffer.isBuffer(req.body) || req.body.byteLength === 0) {
            SendLauncherError(res, new LauncherApiError("AUTH_VALIDATION_FAILED", "The uploaded file was empty."));
            return;
        }
        // [2026-10-17] An older launcher's whole game log is kept as its newest part; any other oversized file is refused.
        const Stored = TrimmedLogUpload(FileName, req.body as Buffer);
        if (Stored === null) {
            SendLauncherError(res, new LauncherApiError("AUTH_VALIDATION_FAILED", "The uploaded file is too large."));
            return;
        }

        const SessionDir = path.join(LOG_STORAGE_ROOT, Account.userId, LaunchSessionId);
        const IsNewSession = !fs.existsSync(SessionDir);
        const Refusal = LogUploadQuotaRefusal(
            accountStorageUsage(Account.userId, LaunchSessionId, FileName),
            IsNewSession,
            Stored.byteLength,
            Access.limits
        );
        if (Refusal !== null) {
            res.status(413).json({ error: { code: "LOG_UPLOAD_QUOTA", message: Refusal } });
            return;
        }
        // [2026-11-01] A player's upload (not a tester's) stops when the whole store is full (LAUNCHER_LOG_STORAGE_MAX_GB, default 10).
        if (!Access.tester && LogStoreBytes(LOG_STORAGE_ROOT) + Stored.byteLength > LogStoreCapBytes()) {
            logger.warn(`[LogUpload] store full: refused ${Account.userId}'s ${FileName} (cap ${LogStoreCapBytes()} bytes)`);
            res.status(413).json({ error: { code: "LOG_UPLOAD_QUOTA", message: "The server's log storage is full. Try again later." } });
            return;
        }

        fs.mkdirSync(SessionDir, { recursive: true });
        const UploadedAt = new Date().toISOString();
        fs.writeFileSync(path.join(SessionDir, FileName), Stored);
        NoteLogStoreWrite(LOG_STORAGE_ROOT, Stored.byteLength);
        fs.writeFileSync(
            path.join(SessionDir, ".uploaded-at.json"),
            `${JSON.stringify({ lastUploadedAt: UploadedAt })}\n`
        );

        res.status(201).json({ uploadedAt: UploadedAt });
    }
);
