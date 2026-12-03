/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import crypto from "node:crypto";
import { Request, Response } from "express";
import { GetRepositories, GetUnitOfWork, LauncherAccountRecord } from "../persistence";
import { logger } from "../logger";
import { GetOperationsPolicy, SetLogUploadMode } from "../services/operationsPolicy";
import {
    LOG_UPLOAD_MODES, LOG_UPLOAD_PRIVACY_VERSION, LogStoreBytes, LogStoreCapBytes, LogUploadMode, LogUploadModeOf, PLAYER_LOG_LIMITS,
    TESTER_LOG_LIMITS
} from "../services/logUploadAccess";
import { LOG_STORAGE_ROOT } from "../routes/launcherLogs";

// [2026-11-01] Who may send the launcher's "Upload logs" (services/logUploadAccess.ts), set from the manager's Player logs page:
//   GET   /admin/v1/operations/log-uploads   { mode, updatedAt, updatedBy, version, privacyVersion, limits, store: { bytes, capBytes } }
//   PATCH /admin/v1/operations/log-uploads   { mode: testers|everyone, reason }
// No restart: each upload reads it. A player's launcher shows the button from its next policy read (launcher 0.1.100+).

type Policy = Awaited<ReturnType<typeof GetOperationsPolicy>>;

function View(policy: Policy) {
    return {
        mode: LogUploadModeOf(policy),
        updatedAt: policy.logUploadsUpdatedAt ?? null,
        updatedBy: policy.logUploadsUpdatedBy ?? null,
        version: policy.version,
        privacyVersion: LOG_UPLOAD_PRIVACY_VERSION,
        limits: { tester: TESTER_LOG_LIMITS, player: PLAYER_LOG_LIMITS },
        store: { bytes: LogStoreBytes(LOG_STORAGE_ROOT), capBytes: LogStoreCapBytes() },
    };
}

function OneLine(value: unknown, max: number): string {
    return typeof value === "string" ? value.replace(/[\r\n\t]/g, " ").trim().slice(0, max) : "";
}

export async function GetLogUploads(_req: Request, res: Response): Promise<void> {
    res.json(View(await GetOperationsPolicy()));
}

export async function UpdateLogUploads(req: Request, res: Response): Promise<void> {
    const Actor = (req as any).AdminAuth.account as LauncherAccountRecord;
    const Mode = req.body?.mode;
    const Reason = OneLine(req.body?.reason, 500);
    if (!LOG_UPLOAD_MODES.includes(Mode) || Reason.length < 3) {
        res.status(400).json({ error: { code: "LOG_UPLOADS_BAD_REQUEST", message: "Send mode (testers or everyone) and a reason of at least 3 characters." } });
        return;
    }
    for (let Attempt = 0; Attempt < 4; Attempt++) {
        const Outcome = await GetUnitOfWork().withTransaction(async (_repos, session) => {
            const Before = await GetOperationsPolicy(session);
            if (LogUploadModeOf(Before) === Mode) return { kind: "UNCHANGED" as const, before: Before };
            const After = await SetLogUploadMode(Mode as LogUploadMode, Actor.userId, Before.version, session);
            return After === undefined ? { kind: "RACED" as const, before: Before } : { kind: "UPDATED" as const, before: Before, after: After };
        });
        if (Outcome.kind === "RACED") continue;
        if (Outcome.kind === "UNCHANGED") return void res.json({ ...View(Outcome.before), changed: false });
        const RequestId = crypto.randomUUID();
        await GetRepositories().admin.appendAudit({
            id: crypto.randomUUID(), actorUserId: Actor.userId, action: "operations.log_uploads.update",
            oldState: { logUploads: LogUploadModeOf(Outcome.before) }, newState: { logUploads: Mode },
            reason: Reason, ip: req.ip ?? "unknown", requestId: RequestId, createdAt: new Date().toISOString(),
        });
        logger.warn(`[LogUploads] ${LogUploadModeOf(Outcome.before)} -> ${Mode} actor=${Actor.userId}`);
        return void res.json({ ...View(Outcome.after), changed: true, requestId: RequestId });
    }
    res.status(409).json({ error: { code: "ADMIN_POLICY_CONFLICT", message: "The operations policy kept changing; try again." } });
}
