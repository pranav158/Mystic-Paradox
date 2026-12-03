import { NextFunction, Request, Response } from "express";
import { JwtPayload } from "jsonwebtoken";
import { ValidateMetagameJWTAndGetPayload } from "../../controllers/auth";
import { logger } from "../../logger";
import { IsCurrentLauncherAccountEligible } from "../../middleware/HasParadoxBackendAuth";
import { GetP2POperationsPolicy } from "../services/p2pOperationsPolicy";
import {
    BuildPlayerHostRuntimeAuthData,
    ParseOptionalHostRuntimeBearerToken,
    ResolveActiveHostRuntimeContext,
    ResolvePlayerHostRuntimeRequestIdentity
} from "./hostCapabilities";

// A player-hosted hunt may use its opaque, short-lived capability only to run the
// local game-server's normal per-player API calls.  It is deliberately represented
// as the selected host with ordinary player authority, never as IsGameserver.
//
// UE's server-side player-data loaders are inconsistent about forwarding the
// client's Authorization header. For the requests that carry an acting account in
// their route (or in the well-known inventory/character bodies), preserve that
// identity so the host process cannot accidentally read the host's data for P2.
// Do not inspect arbitrary body.accountId fields: several social lookup endpoints
// use that field as an object, not the caller identity.
//
/**
 * [2026-10-17] Whether a host runtime request that names no player may still proceed as the host's identity: a read (GET, HEAD,
 * OPTIONS), or one of the two matchmaking calls the game makes without a player (POST .../key/consume and
 * .../candidate/player/alive), the only writes the game sends without one. Pure.
 */
export function IsReadOrNoPlayerMatchmakingCall(req: Pick<Request, "method" | "originalUrl">): boolean {
    const Method = (req.method ?? "").toUpperCase();
    if (Method === "GET" || Method === "HEAD" || Method === "OPTIONS") return true;
    const Path = (req.originalUrl ?? "").split("?")[0];
    // [2026-10-18] The Gauntlet level-completed report (PUT /process_run) names its players in the body; the route authorizes a GAUNTLET
    // host write for each of them (routes/system.ts).
    if (Method === "PUT" && /\/process_run\/?$/i.test(Path)) return true;
    // [2026-10-23] The Trials won-trial report (POST /trials/leaderboards) names its party in the body; the route authorizes a TRIALS
    // host write for each of them (routes/system.ts).
    if (Method === "POST" && /\/trials\/leaderboards\/?$/i.test(Path)) return true;
    return Method === "POST" && /\/(key\/consume|candidate\/player\/alive)\/?$/.test(Path);
}

// Returns false when the request carries no host capability (the shared middleware continues).
export async function AuthenticateHostRuntimeRequest(req: Request, res: Response, next: NextFunction): Promise<boolean> {
    const HostRuntimeCapability = req.headers["x-mystic-host-capability"];
    if (HostRuntimeCapability === undefined) return false;
    const AuthHeader = req.headers.authorization;

    const context = await ResolveActiveHostRuntimeContext(HostRuntimeCapability);
    if (context == undefined) {
        res.status(401).send();
        logger.warn(`Invalid or inactive player-host runtime capability for ${req.method} ${req.path}`);
        return true;
    }

    // The durable operator stop blocks all player-host API activity, including the
    // game's ordinary inventory/profile calls made through this capability.
    if ((await GetP2POperationsPolicy()).p2pEmergencyStop) {
        res.status(503).json({ error: { code: "P2P_EMERGENCY_STOP",
            message: "Player-hosted hunts are temporarily stopped by operations policy." } });
        return true;
    }

    let Payload: JwtPayload | undefined;
    try {
        const Token = ParseOptionalHostRuntimeBearerToken(AuthHeader);
        if (Token != undefined) {
            const Verified = ValidateMetagameJWTAndGetPayload(Token);
            if (typeof Verified === "string") throw new Error("invalid JWT payload");
            Payload = Verified as JwtPayload;
        }
    } catch {
        res.status(401).send();
        logger.warn(`Player-host runtime request carried bad Metagame auth for ${req.method} ${req.path}`);
        return true;
    }

    const requestedUserId = ResolvePlayerHostRuntimeRequestIdentity(req);
    const AuthData = BuildPlayerHostRuntimeAuthData(context, Payload, { requestedUserId });
    if (AuthData == undefined) {
        res.status(403).send();
        logger.warn(`Player-host runtime request was outside its admitted hunt roster for ${req.method} ${req.path}` +
            (requestedUserId == undefined ? "" : ` requestedUserId=${requestedUserId}`));
        return true;
    }
    if (!(await IsCurrentLauncherAccountEligible(AuthData))) {
        res.status(403).send();
        return true;
    }

    const identitySource = Payload != undefined ? "bearer" :
        requestedUserId != undefined ? "request" : "host-fallback";
    // [2026-10-17] A write that names no player is refused: it would land on the host's own account. Reads stay as they are (the
    // game's config, Gauntlet and mailbox reads do not depend on the account), and so do the two matchmaking calls that name no player.
    if (identitySource === "host-fallback" && !IsReadOrNoPlayerMatchmakingCall(req)) {
        logger.warn(`[HostIdentity] refused a write that names no player: ${req.method} ${req.originalUrl.split("?")[0]}` +
            ` session=${AuthData.p2pSessionId} generation=${AuthData.p2pGeneration} host=${context.capability.hostAccountId}`);
        res.status(403).json({ error: { code: "P2P_HOST_WRITE_NEEDS_PLAYER",
            message: "A player host's write must name the player it is for.", payload: null } });
        return true;
    }
    // [2026-11-02] Debug only: one line per host request (~5,000 an hour); the [RES] line carries runtimeUserId and the source.
    logger.debug(`Player-host runtime identity userId=${AuthData.userId} source=${identitySource}` +
        ` sessionId=${AuthData.p2pSessionId} generation=${AuthData.p2pGeneration}` +
        ` request=${req.method} ${req.path}`);
    res.locals.responseLogTags = ` runtimeUserId=${AuthData.userId} runtimeIdentitySource=${identitySource}`;
    // [2026-10-14 realms wave 2] The host route census (observability/hostRouteCensus.ts) counts the session kind; a hunt has none.
    res.locals.hostRouteSession = { sessionKind: context.hunt.sessionKind ?? "HUNT", hubKind: context.hunt.hubKind };
    (req as any).AuthData = AuthData;
    next();
    return true;
}
