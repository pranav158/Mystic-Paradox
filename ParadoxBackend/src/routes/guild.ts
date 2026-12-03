/*
 * Original work Copyright (C) 2026 gwog :3 (SyST3MDeV/Undaunted)
 * Modified work Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 *
 * Licensed under the GNU Affero General Public License v3.0.
 * You may obtain a copy of the License at the root of this repository.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { Request, Response, Router } from "express";
import { logger } from "../logger";
import { HasParadoxBackendAuth } from "../middleware/HasParadoxBackendAuth";
import {
    AcceptGuildInvite,
    ChangeGuildRank,
    CreateGuild,
    DeleteGuildInvite,
    DisbandGuild,
    GetGuildForAccount,
    GuildActingAccount,
    GuildApiError,
    GuildPayload,
    KickGuildMember,
    LeaveGuild,
    ListReceivedGuildInvites,
    ListSentGuildInvites,
    SendGuildInvite,
    ValidateGuildCreate
} from "../controllers/guild";
import { roomService } from "../realtime/RoomService";
import { IsRateLimited } from "../security/rateLimit";

// [2026-10-21] The game's guild service (guild-<env> host). Players call it with their own session; creating a guild is sent by
// the hub server the player stands in (the game's inventory RPC), so POST /guild also accepts a realm host acting for a player
// of its session (security/runtimeRoster.ts). Guild chat is the XMPP room Guild-<guild id> (realtime/RoomService.ts); name
// plates need nothing here, because each game sends its own guild nameplate to the hub it plays on.
export const guildRouter = Router();

/** Guild writes one account may make per minute (on top of the global request budget). */
const WRITES_PER_MINUTE = 30;
/** Invites one account may send per hour. */
const INVITES_PER_HOUR = 60;

function Ok(res: Response, payload: unknown): void {
    res.status(200).json({ code: null, message: "OK", payload });
}

function SendError(res: Response, error: unknown, what: string): void {
    if (error instanceof GuildApiError) {
        res.status(error.status).json({ code: error.code, message: error.message, payload: null });
        return;
    }
    logger.error(`Guild ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    res.status(500).json({ code: null, message: "Internal error.", payload: null });
}

function AccountOf(req: Request): string | undefined {
    const UserId = (req as any).AuthData?.userId;
    return typeof UserId === "string" && UserId.length > 0 ? UserId : undefined;
}

function TooManyWrites(res: Response, accountId: string, kind: "write" | "invite"): boolean {
    const Limited = kind === "invite"
        ? IsRateLimited(`guild-invite:${accountId}`, INVITES_PER_HOUR, 60 * 60_000)
        : IsRateLimited(`guild-write:${accountId}`, WRITES_PER_MINUTE, 60_000);
    if (Limited) res.status(429).json({ code: null, message: "Too many guild requests. Try again later.", payload: null });
    return Limited;
}

/** Runs a route for the signed-in account. */
function ForAccount(what: string, handler: (req: Request, res: Response, accountId: string) => Promise<void>, kind?: "write" | "invite") {
    return async (req: Request, res: Response) => {
        const AccountId = AccountOf(req);
        if (AccountId === undefined) {
            res.status(401).json({ code: null, message: "Missing account.", payload: null });
            return;
        }
        if (kind !== undefined && (TooManyWrites(res, AccountId, "write") || (kind === "invite" && TooManyWrites(res, AccountId, "invite")))) return;
        try {
            await handler(req, res, AccountId);
        } catch (error) {
            SendError(res, error, what);
        }
    };
}

// POST /guild/validate {leader_account_id, name, nameplate}: whether a guild could be created with these names.
guildRouter.post("/guild/validate", HasParadoxBackendAuth, async (req: any, res) => {
    const Leader = GuildActingAccount(req.AuthData, req.body?.leader_account_id);
    if (Leader instanceof GuildApiError) return SendError(res, Leader, "validate");
    try {
        await ValidateGuildCreate(Leader, req.body?.name, req.body?.nameplate);
        Ok(res, {});
    } catch (error) {
        SendError(res, error, "validate");
    }
});

// POST /guild {leader_account_id, name, nameplate}: create (sent by the hub server for the player, or by the player).
guildRouter.post("/guild", HasParadoxBackendAuth, async (req: any, res) => {
    const Leader = GuildActingAccount(req.AuthData, req.body?.leader_account_id);
    if (Leader instanceof GuildApiError) return SendError(res, Leader, "create");
    if (TooManyWrites(res, Leader, "write")) return;
    try {
        const Guild = await CreateGuild(Leader, req.body?.name, req.body?.nameplate);
        logger.info(`[Guild] created guild=${Guild.guildId} leader=${Leader} host=${req.AuthData?.IsPlayerHostRuntime === true}`);
        Ok(res, GuildPayload(Guild));
    } catch (error) {
        SendError(res, error, "create");
    }
});

// GET /guild: the caller's guild, or 204 when it has none.
guildRouter.get("/guild", HasParadoxBackendAuth, ForAccount("read", async (_req, res, accountId) => {
    const Guild = await GetGuildForAccount(accountId);
    if (Guild === undefined) {
        res.status(204).send();
        return;
    }
    Ok(res, GuildPayload(Guild));
}));

// GET /guild/invite/player: invites the caller received.
guildRouter.get("/guild/invite/player", HasParadoxBackendAuth, ForAccount("received invites", async (_req, res, accountId) => {
    Ok(res, { invites: await ListReceivedGuildInvites(accountId) });
}));

// GET /guild/invite/guild: invites the caller's guild sent (officers and the leader).
guildRouter.get("/guild/invite/guild", HasParadoxBackendAuth, ForAccount("sent invites", async (_req, res, accountId) => {
    Ok(res, await ListSentGuildInvites(accountId));
}));

// PUT /guild/invite/:accountId: invite a player.
guildRouter.put("/guild/invite/:accountId", HasParadoxBackendAuth, ForAccount("invite", async (req, res, accountId) => {
    const Invite = await SendGuildInvite(accountId, String(req.params.accountId));
    logger.info(`[Guild] invite guild=${Invite.guild} from=${accountId} to=${Invite.phx_account_id}`);
    Ok(res, Invite);
}, "invite"));

// POST /guild/invite/accept/:inviteId: join the inviting guild.
guildRouter.post("/guild/invite/accept/:inviteId", HasParadoxBackendAuth, ForAccount("accept", async (req, res, accountId) => {
    const Guild = await AcceptGuildInvite(accountId, String(req.params.inviteId));
    logger.info(`[Guild] joined guild=${Guild.guildId} account=${accountId} members=${Guild.members.length}`);
    Ok(res, GuildPayload(Guild));
}, "write"));

// DELETE /guild/invite/:inviteId: decline an invite, or withdraw one the guild sent.
guildRouter.delete("/guild/invite/:inviteId", HasParadoxBackendAuth, ForAccount("decline", async (req, res, accountId) => {
    await DeleteGuildInvite(accountId, String(req.params.inviteId));
    Ok(res, {});
}, "write"));

// DELETE /guild/player: leave the guild.
guildRouter.delete("/guild/player", HasParadoxBackendAuth, ForAccount("leave", async (_req, res, accountId) => {
    const GuildId = await LeaveGuild(accountId);
    roomService.evictGuildMember(GuildId, accountId);
    logger.info(`[Guild] left guild=${GuildId} account=${accountId}`);
    Ok(res, {});
}, "write"));

// DELETE /guild/player/:accountId: remove a member.
guildRouter.delete("/guild/player/:accountId", HasParadoxBackendAuth, ForAccount("kick", async (req, res, accountId) => {
    const Target = String(req.params.accountId);
    const GuildId = await KickGuildMember(accountId, Target);
    roomService.evictGuildMember(GuildId, Target);
    logger.info(`[Guild] kicked guild=${GuildId} account=${Target} by=${accountId}`);
    Ok(res, {});
}, "write"));

// PUT /guild/rank/:accountId/:rank: set a member's rank (leader only); "leader" hands the guild over.
guildRouter.put("/guild/rank/:accountId/:rank", HasParadoxBackendAuth, ForAccount("rank", async (req, res, accountId) => {
    const Member = await ChangeGuildRank(accountId, String(req.params.accountId), String(req.params.rank));
    logger.info(`[Guild] rank guild=${Member.guild} account=${Member.phx_account_id} rank=${Member.rank} by=${accountId}`);
    Ok(res, Member);
}, "write"));

// DELETE /guild/:guildId: disband (leader only).
guildRouter.delete("/guild/:guildId", HasParadoxBackendAuth, ForAccount("disband", async (req, res, accountId) => {
    const GuildId = String(req.params.guildId);
    const Members = await DisbandGuild(accountId, GuildId);
    roomService.evictGuildRoom(GuildId);
    logger.info(`[Guild] disbanded guild=${GuildId} by=${accountId} members=${Members.length}`);
    Ok(res, {});
}, "write"));
