/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// The operator's view of realm hosts (admins only):
//   GET  /admin/v1/realm-hosts/live                                          [2026-10-18] each host's live hubs and hunts and who
//        is connected to them now, observability/realmHostLive.ts
//   POST /admin/v1/realm-hosts/:hostAccountId/command  { action: stop|restart, reason, message? }   [2026-10-26] the host's launcher
//        stops or restarts its realm (controllers/operatorRealmCommand.ts); message = what the host is told, reason = the audit's
//   POST /admin/v1/realm-hosts/command-all             { action: stop|restart, reason, message? }   the same for every host running a
//        realm hub now (before a release)

import { CurrentVersionsQuietly, HostVersionsQuietly } from "../observability/hostVersions";
import { Request, Response, Router } from "express";
import { logger } from "../../logger";
import { HasAdminAuth } from "../../middleware/HasAdminAuth";
import { LoadRealmHostLive, MongoRealmHostLiveSource } from "../observability/realmHostLive";
import { IsRealmHostAction, LiveRealmHosts, REALM_HOST_MESSAGE_MAX, SendRealmHostCommand } from "../controllers/operatorRealmCommand";
import { GetRepositories } from "../../persistence";
import crypto from "node:crypto";

export const realmHostAdminRouter = Router();

const ID = /^[A-Za-z0-9_-]{1,64}$/;

function Fail(res: Response, status: number, code: string, message: string): void {
    res.status(status).json({ error: { code, message } });
}

realmHostAdminRouter.get("/admin/v1/realm-hosts/live", HasAdminAuth, async (_req: Request, res: Response) => {
    try {
        const live = await LoadRealmHostLive(MongoRealmHostLiveSource);
        // [2026-10-27] Each host's launcher and runtime (its live presence) and what the server serves now.
        const versions = await HostVersionsQuietly(live.hosts.map((host) => host.hostAccountId));
        res.status(200).json({ ...live, current: CurrentVersionsQuietly(),
            hosts: live.hosts.map((host) => ({ ...host, versions: versions.get(host.hostAccountId) ?? null })) });
    } catch (error) {
        logger.error(`[RealmHostLive] failed: ${error instanceof Error ? error.message : String(error)}`);
        Fail(res, 500, "LIVE_VIEW_FAILED", "The live view could not be built.");
    }
});

/** [2026-10-26] The operator's stop or restart: the action, the audit reason and the host's sentence, or an error text. */
function RealmHostCommandOf(body: any): { action: "stop" | "restart"; reason: string; message: string } | string {
    const action = body?.action;
    const reason = typeof body?.reason === "string" ? body.reason.replace(/[\r\n\t]/g, " ").trim().slice(0, 300) : "";
    const message = typeof body?.message === "string" ? body.message.slice(0, REALM_HOST_MESSAGE_MAX) : "";
    if (!IsRealmHostAction(action) || reason.length < 3) return "Send action (stop or restart) and a reason of at least 3 characters.";
    return { action, reason, message };
}

async function AuditRealmHostCommand(req: Request, hosts: string[], command: { action: string; reason: string; message: string }) {
    const actor = String((req as any).AdminAuth?.account?.userId ?? "unknown").slice(0, 96);
    await GetRepositories().admin.appendAudit({
        id: crypto.randomUUID(), actorUserId: actor, action: `realm_host.${command.action}`,
        ...(hosts.length === 1 ? { targetUserId: hosts[0] } : {}),
        newState: { hosts: hosts.length, message: command.message }, reason: command.reason,
        ip: req.ip ?? "unknown", requestId: crypto.randomUUID(), createdAt: new Date().toISOString()
    });
}

realmHostAdminRouter.post("/admin/v1/realm-hosts/command-all", HasAdminAuth, async (req: Request, res: Response) => {
    const command = RealmHostCommandOf(req.body);
    if (typeof command === "string") return Fail(res, 400, "REALM_HOST_COMMAND_BAD_REQUEST", command);
    try {
        const hosts = await SendRealmHostCommand(await LiveRealmHosts(), command.action, command.message);
        await AuditRealmHostCommand(req, hosts, command);
        res.status(200).json({ action: command.action, hosts: hosts.length });
    } catch (error) {
        logger.error(`[RealmHostCommand] command-all failed: ${error instanceof Error ? error.message : String(error)}`);
        Fail(res, 500, "REALM_HOST_COMMAND_FAILED", "The command could not be sent.");
    }
});

realmHostAdminRouter.post("/admin/v1/realm-hosts/:hostAccountId/command", HasAdminAuth, async (req: Request, res: Response) => {
    const hostAccountId = String(req.params.hostAccountId ?? "");
    if (!ID.test(hostAccountId)) return Fail(res, 400, "HOST_INVALID", "Unknown host account id.");
    const command = RealmHostCommandOf(req.body);
    if (typeof command === "string") return Fail(res, 400, "REALM_HOST_COMMAND_BAD_REQUEST", command);
    try {
        const hosts = await SendRealmHostCommand([hostAccountId], command.action, command.message);
        await AuditRealmHostCommand(req, hosts, command);
        res.status(200).json({ action: command.action, hosts: hosts.length });
    } catch (error) {
        logger.error(`[RealmHostCommand] command failed host=${hostAccountId}: ${error instanceof Error ? error.message : String(error)}`);
        Fail(res, 500, "REALM_HOST_COMMAND_FAILED", "The command could not be sent.");
    }
});
