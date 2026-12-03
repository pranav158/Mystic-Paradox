/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { GetGauntletLeaderboard, GetPlaytimeLeaderboard, GetHostLeaderboard, GetTrialsLeaderboards } from "../controllers/adminLeaderboards";
import { Router } from "express";
import { logger } from "../logger";
import { HasAdminAuth } from "../middleware/HasAdminAuth";
import { AdminLogin, AdminLogout, AdminMe, DeletePlayer, KickPlayer, ListAudit, ListOnlinePlayers, ListPlayers, SetPlayerTestChannel, UpdatePlayerAccess, UpdatePlayerRoles } from "../controllers/admin";
import {
    ADMIN_DISCORD_BINDING_COOKIE_NAME,
    AdminDiscordBindingCookie,
    StartAdminDiscordAuth,
    HandleAdminDiscordCallback
} from "../controllers/adminDiscordAuth";
import { GetOperationsOverview, UpdateOperationsPolicy } from "../controllers/adminOperations";
import { GetGuardSession, ListGuardFindings, ListGuardSessions } from "../controllers/adminGuard";
import { AcknowledgeActivityFlag, GetActivityOverview, GetActivityPlayer, ListActivityFlags } from "../controllers/adminActivity";
import { GetPlayerProfile } from "../controllers/adminProfile";
import { GetPlayerPet, SetPlayerPet } from "../controllers/adminPets";
import { TesterMaxPlayer, TesterMaxStatus } from "../controllers/testerMax";
import { GetLogUploads, UpdateLogUploads } from "../controllers/adminLogUploads";
import { GetTestServerStatus, ImportToTestServer } from "../testServer/testServerAdmin";
import { ApplyGrant, ApplyWeapon, GetGrantsStop, GetPlayerBalances, PreviewGrant, PreviewWeapon, RevertGrant, UpdateGrantsStop } from "../controllers/adminGrants";
// [2026-10-15] The launcher notices (controllers/launcherNotices.ts): the manager's read and versioned save.
import { GetAdminLauncherNotices, UpdateLauncherNotices } from "../controllers/launcherNotices";
// [2026-10-15] Player logs: the tester uploads, listed, read and deleted (controllers/adminPlayerLogs.ts; the delete is audited).
import { DeletePlayerLogSessionRoute, ListPlayerLogs, ReadPlayerLogFileRoute } from "../controllers/adminPlayerLogs";
// [2026-10-24] Support a Creator: creators, codes, reward kits and claims (controllers/adminCreators.ts; every write is audited).
import {
    CreateCreator, CreateCreatorCode, CreateCreatorKit, DeleteCreator, DeleteCreatorCode, GetCreatorProgramOverview, ListCreatorClaims, ListCreatorSupporters, RetryCreatorClaim,
    SaveCreatorSettings, UpdateCreator, UpdateCreatorCode, UpdateCreatorKit
} from "../controllers/adminCreators";
// [2026-10-27] Item packs (the starter pack, compensation, staff grants) (controllers/adminPacks.ts).
import {
    CancelPackDeliveryRoute, GetPacksRoute, GivePackRoute, ListPackDeliveriesRoute, PlaytimePreviewRoute, QueuePlayerPackRoute,
    RetryPackDeliveryRoute, SearchGearRoute, UpdatePacksRoute
} from "../controllers/adminPacks";

export const adminRouter = Router();

function AllowedOrigins(): string[] {
    const Configured = process.env.ADMIN_ALLOWED_ORIGINS;
    if (Configured == undefined || Configured.trim().length === 0) {
        // Production must explicitly name the dashboard origin. Local development
        // retains the two documented Vite origins for a frictionless dev startup.
        return process.env.NODE_ENV === "production"
            ? []
            : ["http://localhost:4173", "http://localhost:5174"];
    }
    return Configured.split(",").map((Value) => Value.trim()).filter(Boolean);
}

function ReadCookieValue(header: string | undefined, name: string): string | undefined {
    if (!header) return undefined;
    for (const Part of header.split(";")) {
        const [Key, ...Value] = Part.trim().split("=");
        if (Key !== name) continue;
        try {
            return decodeURIComponent(Value.join("="));
        } catch {
            return undefined;
        }
    }
    return undefined;
}

adminRouter.use("/admin/v1", (req, res, next) => {
    const Origin = req.headers.origin;
    if (typeof Origin === "string") {
        if (!AllowedOrigins().includes(Origin)) {
            logger.warn(`[ADMIN] rejected origin ${Origin}`);
            res.status(403).send();
            return;
        }
        res.header("Access-Control-Allow-Origin", Origin);
        res.header("Access-Control-Allow-Credentials", "true");
        res.header("Access-Control-Allow-Headers", "Content-Type, X-CSRF-Token");
        // [2026-10-15] PUT is the launcher notices save (PUT /admin/v1/launcher-notices).
        res.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
        res.header("Vary", "Origin");
    }
    res.header("Cache-Control", "no-store");
    res.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    if (req.method === "OPTIONS") {
        res.sendStatus(204);
        return;
    }
    next();
});

adminRouter.post("/admin/v1/auth/login", AdminLogin);
adminRouter.post("/admin/v1/auth/logout", HasAdminAuth, AdminLogout);

// Browser-navigation flow (not fetch/JSON): the button is a plain link, Discord's
// redirect back is a top-level GET, so both ends work with a 302 rather than the
// launcher's JSON-start/deep-link-completion dance (routes/launcherAuth.ts).
adminRouter.get("/admin/v1/auth/discord/start", async (req, res) => {
    try {
        const Started = await StartAdminDiscordAuth(req.ip ?? "unknown");
        if (Started.setCookie) res.setHeader("Set-Cookie", Started.setCookie);
        res.redirect(302, Started.authorizeUrl);
    } catch (error) {
        logger.error(`[ADMIN] Discord auth start failed: ${error instanceof Error ? error.message : String(error)}`);
        res.status(503).json({ error: { code: "ADMIN_DISCORD_NOT_CONFIGURED", message: "Discord sign-in isn't configured safely on this server yet." } });
    }
});

adminRouter.get("/admin/v1/auth/discord/callback", async (req, res) => {
    try {
        const BrowserBinding = ReadCookieValue(req.headers.cookie, ADMIN_DISCORD_BINDING_COOKIE_NAME);
        const { redirectUrl, setCookie } = await HandleAdminDiscordCallback(
            req.query.code as string | undefined,
            req.query.state as string | undefined,
            BrowserBinding,
            req.ip ?? "unknown",
            String(req.headers["user-agent"] ?? "discord-oauth")
        );
        // Always burn the transient browser binding, including cancellation/mismatch paths.
        const Cookies = [AdminDiscordBindingCookie()];
        if (setCookie) Cookies.push(setCookie);
        res.setHeader("Set-Cookie", Cookies);
        res.redirect(302, redirectUrl);
    } catch (error) {
        logger.error(`[ADMIN] Discord auth callback configuration failed: ${error instanceof Error ? error.message : String(error)}`);
        res.setHeader("Set-Cookie", AdminDiscordBindingCookie());
        res.status(503).json({ error: { code: "ADMIN_DISCORD_NOT_CONFIGURED", message: "Discord sign-in isn't configured safely on this server yet." } });
    }
});

adminRouter.get("/admin/v1/me", HasAdminAuth, AdminMe);
adminRouter.get("/admin/v1/online-players", HasAdminAuth, ListOnlinePlayers);
adminRouter.get("/admin/v1/players", HasAdminAuth, ListPlayers);
// [2026-10-18] Operator grants (controllers/adminGrants.ts): find an account, preview -> apply -> revert, and the grant emergency stop.
adminRouter.post("/admin/v1/players/:userId/grants/preview", HasAdminAuth, PreviewGrant);
// [2026-10-21] The balances a grant starts from (the grant form shows them; read-only).
adminRouter.get("/admin/v1/players/:userId/balances", HasAdminAuth, GetPlayerBalances);
adminRouter.post("/admin/v1/grants/:previewId/apply", HasAdminAuth, ApplyGrant);
adminRouter.post("/admin/v1/players/:userId/grants/:grantId/revert", HasAdminAuth, RevertGrant);
adminRouter.get("/admin/v1/operations/grants-stop", HasAdminAuth, GetGrantsStop);
// [2026-10-19] The test server's copy-from-main routes (testServer/testServerAdmin.ts; 404 on the main server).
adminRouter.get("/admin/v1/test-server", HasAdminAuth, GetTestServerStatus);
adminRouter.post("/admin/v1/test-server/import", HasAdminAuth, ImportToTestServer);
adminRouter.patch("/admin/v1/operations/grants-stop", HasAdminAuth, UpdateGrantsStop);
adminRouter.post("/admin/v1/players/:userId/weapons/preview", HasAdminAuth, PreviewWeapon);
adminRouter.post("/admin/v1/weapons/:previewId/apply", HasAdminAuth, ApplyWeapon);
adminRouter.patch("/admin/v1/players/:userId/access", HasAdminAuth, UpdatePlayerAccess);
// [2026-10-25] Takes a player out of the game now (every realm hub and hunt; its own hubs end); the account is not touched.
adminRouter.post("/admin/v1/players/:userId/kick", HasAdminAuth, KickPlayer);
adminRouter.patch("/admin/v1/players/:userId/roles", HasAdminAuth, UpdatePlayerRoles);
// [2026-10-21] The test (dev) channel for one account, from the dashboard (services/testChannelGrants.ts).
adminRouter.put("/admin/v1/players/:userId/test-channel", HasAdminAuth, SetPlayerTestChannel);
// [2026-10-31] One player's pet, read and set from the dashboard (controllers/adminPets.ts; a change is audited).
adminRouter.get("/admin/v1/players/:userId/pet", HasAdminAuth, GetPlayerPet);
adminRouter.put("/admin/v1/players/:userId/pet", HasAdminAuth, SetPlayerPet);
adminRouter.delete("/admin/v1/players/:userId", HasAdminAuth, DeletePlayer);
adminRouter.get("/admin/v1/audit", HasAdminAuth, ListAudit);
adminRouter.get("/admin/v1/operations/overview", HasAdminAuth, GetOperationsOverview);
adminRouter.patch("/admin/v1/operations/policy", HasAdminAuth, UpdateOperationsPolicy);
// [2026-10-15] The launcher notices (SteamDocs/LAUNCHER_NOTICES_2026_10_15.md): the whole document, and the versioned save.
adminRouter.get("/admin/v1/launcher-notices", HasAdminAuth, GetAdminLauncherNotices);
adminRouter.put("/admin/v1/launcher-notices", HasAdminAuth, UpdateLauncherNotices);
// [2026-10-14] Launcher Guard sessions and module findings (read-only).
adminRouter.get("/admin/v1/guard/sessions", HasAdminAuth, ListGuardSessions);
adminRouter.get("/admin/v1/guard/sessions/:guardSessionId", HasAdminAuth, GetGuardSession);
adminRouter.get("/admin/v1/guard/findings", HasAdminAuth, ListGuardFindings);
// [2026-10-14] Activity monitor (src/activity): read-only player and overview views, and the flag review (PATCH, audited).
adminRouter.get("/admin/v1/activity/players/:userId", HasAdminAuth, GetActivityPlayer);
// [2026-10-30] A player's profile: playtime, recent sessions, hunts, who they played with, risk score.
adminRouter.get("/admin/v1/players/:userId/profile", HasAdminAuth, GetPlayerProfile);
adminRouter.get("/admin/v1/activity/overview", HasAdminAuth, GetActivityOverview);
adminRouter.get("/admin/v1/activity/flags", HasAdminAuth, ListActivityFlags);
// [2026-10-26] The Trials and Gauntlet boards, read only (controllers/adminLeaderboards.ts).
adminRouter.get("/admin/v1/leaderboards/trials", HasAdminAuth, GetTrialsLeaderboards);
adminRouter.get("/admin/v1/leaderboards/gauntlet", HasAdminAuth, GetGauntletLeaderboard);
// [2026-10-30] Playtime (minutes in hunts) and realm hosts (hunts and hubs hosted), kept apart.
adminRouter.get("/admin/v1/leaderboards/playtime", HasAdminAuth, GetPlaytimeLeaderboard);
adminRouter.get("/admin/v1/leaderboards/hosts", HasAdminAuth, GetHostLeaderboard);
adminRouter.patch("/admin/v1/activity/flags/:id", HasAdminAuth, AcknowledgeActivityFlag);
// [2026-10-14, launch plan section 5] Max a tester account (controllers/testerMax.ts; the kit is game-data/tester_max_kit.json).
adminRouter.post("/admin/v1/players/:userId/tester-max", HasAdminAuth, TesterMaxPlayer);
adminRouter.get("/admin/v1/players/:userId/tester-max/status", HasAdminAuth, TesterMaxStatus);
// [2026-10-15] Player logs (controllers/adminPlayerLogs.ts): the list (newest first, paged), one file (?download=1 as an attachment), and the
// audited delete of one session.
adminRouter.get("/admin/v1/player-logs", HasAdminAuth, ListPlayerLogs);
// [2026-11-01] Who may send "Upload logs": testers or everyone (controllers/adminLogUploads.ts).
adminRouter.get("/admin/v1/operations/log-uploads", HasAdminAuth, GetLogUploads);
adminRouter.patch("/admin/v1/operations/log-uploads", HasAdminAuth, UpdateLogUploads);
adminRouter.get("/admin/v1/player-logs/:userId/:launchSessionId/:fileName", HasAdminAuth, ReadPlayerLogFileRoute);
adminRouter.delete("/admin/v1/player-logs/:userId/:launchSessionId", HasAdminAuth, DeletePlayerLogSessionRoute);
// [2026-10-24] Support a Creator (controllers/adminCreators.ts).
adminRouter.get("/admin/v1/creator-program", HasAdminAuth, GetCreatorProgramOverview);
adminRouter.put("/admin/v1/creator-program/settings", HasAdminAuth, SaveCreatorSettings);
adminRouter.post("/admin/v1/creator-program/kits", HasAdminAuth, CreateCreatorKit);
adminRouter.put("/admin/v1/creator-program/kits/:kitId", HasAdminAuth, UpdateCreatorKit);
adminRouter.post("/admin/v1/creator-program/creators", HasAdminAuth, CreateCreator);
adminRouter.put("/admin/v1/creator-program/creators/:creatorId", HasAdminAuth, UpdateCreator);
adminRouter.get("/admin/v1/creator-program/creators/:creatorId/supporters", HasAdminAuth, ListCreatorSupporters);
adminRouter.post("/admin/v1/creator-program/codes", HasAdminAuth, CreateCreatorCode);
adminRouter.put("/admin/v1/creator-program/codes/:code", HasAdminAuth, UpdateCreatorCode);
// [2026-11-07] Delete a creator or code that has no history (no supporters, claims or remaining codes).
adminRouter.delete("/admin/v1/creator-program/creators/:creatorId", HasAdminAuth, DeleteCreator);
adminRouter.delete("/admin/v1/creator-program/codes/:code", HasAdminAuth, DeleteCreatorCode);
adminRouter.get("/admin/v1/creator-program/claims", HasAdminAuth, ListCreatorClaims);
adminRouter.post("/admin/v1/creator-program/claims/:claimId/retry", HasAdminAuth, RetryCreatorClaim);
// [2026-10-27] Item packs (controllers/adminPacks.ts).
adminRouter.get("/admin/v1/packs", HasAdminAuth, GetPacksRoute);
adminRouter.put("/admin/v1/packs", HasAdminAuth, UpdatePacksRoute);
adminRouter.get("/admin/v1/pack-deliveries", HasAdminAuth, ListPackDeliveriesRoute);
adminRouter.post("/admin/v1/players/:userId/packs", HasAdminAuth, QueuePlayerPackRoute);
adminRouter.post("/admin/v1/packs/:packId/give", HasAdminAuth, GivePackRoute);
adminRouter.get("/admin/v1/packs/playtime", HasAdminAuth, PlaytimePreviewRoute);
adminRouter.post("/admin/v1/pack-deliveries/:deliveryId/retry", HasAdminAuth, RetryPackDeliveryRoute);
adminRouter.post("/admin/v1/pack-deliveries/:deliveryId/cancel", HasAdminAuth, CancelPackDeliveryRoute);
adminRouter.get("/admin/v1/gear", HasAdminAuth, SearchGearRoute);
