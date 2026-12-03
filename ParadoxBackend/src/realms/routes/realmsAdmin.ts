/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import crypto from "node:crypto";
import { Request, RequestHandler, Response, Router } from "express";
import { logger } from "../../logger";
import { HasAdminAuth } from "../../middleware/HasAdminAuth";
import { GetRepositories, LauncherAccountRecord } from "../../persistence";
import { LauncherApiError } from "../../security/launcherErrors";
import type { RealmsService } from "../realmsService";

// [2026-10-26] The manager's Discover page:
//   GET   /admin/v1/realms/listed                     every listed realm (hidden ones too), featured first, as players see it, plus
//                                                     the host account and the operator's marks
//   PATCH /admin/v1/realms/:realmId/curation          { featured: boolean, hidden: boolean, reason }: a featured realm comes first on
//                                                     Discover; a hidden one is not shown to players (its host's switch stays as it is)
//   GET   /admin/v1/realms/hosting                    the hosting leaderboard: realms by the time they served with someone playing
//                                                     (listed or not), at most 100
// Only real realms are listed and featured: nothing here makes up a realm or its player count.

const REALM_ID = /^[A-Za-z0-9-]{1,64}$/;

function Fail(res: Response, status: number, code: string, message: string): void {
    res.status(status).json({ error: { code, message } });
}

export function CreateRealmsAdminRouter(deps: { service: RealmsService; auth?: RequestHandler }): Router {
    const router = Router();
    const auth = deps.auth ?? HasAdminAuth;

    router.get("/admin/v1/realms/listed", auth, async (_req: Request, res: Response) => {
        try {
            res.json(await deps.service.adminListListed());
        } catch (error) {
            logger.error(`[RealmsAdmin] listed realms failed: ${error instanceof Error ? error.message : String(error)}`);
            Fail(res, 500, "REALMS_LIST_FAILED", "The listed realms could not be read.");
        }
    });

    router.get("/admin/v1/realms/hosting", auth, async (_req: Request, res: Response) => {
        try {
            res.json(await deps.service.adminTopHosted());
        } catch (error) {
            logger.error(`[RealmsAdmin] hosting leaderboard failed: ${error instanceof Error ? error.message : String(error)}`);
            Fail(res, 500, "REALMS_LIST_FAILED", "The hosting leaderboard could not be read.");
        }
    });

    router.patch("/admin/v1/realms/:realmId/curation", auth, async (req: Request, res: Response) => {
        const actor = (req as any).AdminAuth?.account as LauncherAccountRecord | undefined;
        const realmId = String(req.params.realmId ?? "");
        const featured = req.body?.featured;
        const hidden = req.body?.hidden;
        const reason = typeof req.body?.reason === "string" ? req.body.reason.replace(/[\r\n\t]/g, " ").trim().slice(0, 300) : "";
        if (!REALM_ID.test(realmId) || typeof featured !== "boolean" || typeof hidden !== "boolean" || reason.length < 3) {
            return Fail(res, 400, "REALM_CURATION_BAD_REQUEST", "Send featured and hidden (true or false) and a reason of at least 3 characters.");
        }
        if (featured && hidden) return Fail(res, 400, "REALM_CURATION_BAD_REQUEST", "A realm cannot be featured and hidden at once.");
        try {
            const result = await deps.service.adminSetCuration(realmId, { featured, hidden, reason }, actor?.userId ?? "unknown");
            const requestId = crypto.randomUUID();
            await GetRepositories().admin.appendAudit({
                id: crypto.randomUUID(), actorUserId: actor?.userId ?? "unknown", action: "realms.curation.update",
                newState: { realmId, featured, hidden }, reason, ip: req.ip ?? "unknown", requestId, createdAt: new Date().toISOString()
            });
            res.json({ ...result, requestId });
        } catch (error) {
            if (error instanceof LauncherApiError && error.code === "REALM_NOT_FOUND") return Fail(res, 404, "REALM_NOT_FOUND", error.message);
            logger.error(`[RealmsAdmin] curation failed: ${error instanceof Error ? error.message : String(error)}`);
            Fail(res, 500, "REALM_CURATION_FAILED", "The realm could not be changed.");
        }
    });

    return router;
}
