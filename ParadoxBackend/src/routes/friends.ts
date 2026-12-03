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

import express from "express";
import { logger } from "../logger";
import { GetRepositories, FriendEdgeRecord } from "../persistence";
import { HasParadoxBackendAuth } from "../middleware/HasParadoxBackendAuth";
import { realtimeEventBus } from "../realtime/RealtimeEventBus";
import {
    AnswerSlayerLinkInvite, ClaimSlayerLinkRewards, DeleteSlayerLinkInvites, DeleteSlayerLinks, GetSlayerLinkStatus, SendSlayerLinkInvite,
    SlayerLinkAvailability, SlayerLinkError,
} from "../services/slayerLink";

// Epic MCP "friends-public-service" endpoints. The in-process DLL redirect rewrites
// friends-public-service-*.ol.epicgames.com to paradox.mysticfox.dev/__origin/<host>/...,
// and app.ts strips the prefix, leaving these /friends/api/... paths.
//
// Backed by the Mongo friendship graph (FriendshipRepository): friend list + send/accept/
// reject/remove invites. Invite-by-name resolves a display name to an accountId via the
// account service (routes/eos.ts GET /account/api/public/account/displayName/:name).
// Blocklist/recentPlayers/settings remain benign stubs. See
// Plans/MULTIPLAYER_AUTH_SOCIAL_LAUNCHER_PLAN.md.
// [2026-10-21] Each change is published on the realtime bus after it is stored.
export const friendsRouter = express.Router();

// Map an internal directed edge to Epic's friends-list entry shape.
function ToEpicFriend(edge: FriendEdgeRecord) {
    return {
        accountId: edge.otherId,
        status: edge.status === "ACCEPTED" ? "ACCEPTED" : "PENDING",
        direction: edge.direction ?? "OUTBOUND",
        created: edge.created,
        favorite: edge.favorite ?? false
    };
}

// Friends list. ?includePending=true also returns pending invites (both directions),
// which is how the client separates "friends" from "incoming/outgoing invites".
friendsRouter.get("/friends/api/public/friends/:accountId", HasParadoxBackendAuth, async (req: any, res) => {
    const Owner: string = req.AuthData.userId;
    const IncludePending = String(req.query.includePending ?? "") === "true";

    const Edges = await GetRepositories().friendships.listForOwner(Owner);
    const Friends = Edges
        .filter((e) => e.status === "ACCEPTED" || (IncludePending && e.status === "PENDING"))
        .map(ToEpicFriend);

    logger.info(`Friends list for ${Owner}: ${Friends.length} (includePending=${IncludePending})`);
    res.json(Friends);
});

export type FriendInviteOutcome = "invited" | "accepted" | "already-friends" | "self";

/**
 * Sends a friend invite from `Owner` to `Friend`, or accepts one already pending from `Friend`. Shared by the friends route and the
 * chat command `!friend <name>` (realtime/ChatCommands.ts). Each change is published on the realtime bus (both games hear of it).
 */
export async function SendFriendInvite(Owner: string, Friend: string): Promise<FriendInviteOutcome> {
    if (!Friend || Friend === Owner) return "self";
    const Friendships = GetRepositories().friendships;
    const Existing = await Friendships.find(Owner, Friend);
    const Now = new Date().toISOString();

    if (Existing?.status === "ACCEPTED") return "already-friends";

    if (Existing?.status === "PENDING" && Existing.direction === "INBOUND") {
        // They already invited us — accept: both edges become ACCEPTED.
        await Friendships.upsert({ ownerId: Owner, otherId: Friend, status: "ACCEPTED", created: Existing.created });
        await Friendships.upsert({ ownerId: Friend, otherId: Owner, status: "ACCEPTED", created: Now });
        logger.info(`${Owner} accepted friend invite from ${Friend}`);
        realtimeEventBus.publish("friend.accepted", { ownerId: Owner, otherId: Friend, created: Now });
        return "accepted";
    }

    // New/outbound invite: OUTBOUND edge on us, INBOUND edge on them.
    await Friendships.upsert({ ownerId: Owner, otherId: Friend, status: "PENDING", direction: "OUTBOUND", created: Now });
    await Friendships.upsert({ ownerId: Friend, otherId: Owner, status: "PENDING", direction: "INBOUND", created: Now });
    logger.info(`${Owner} sent friend invite to ${Friend}`);
    realtimeEventBus.publish("friend.invited", { ownerId: Owner, otherId: Friend, created: Now });
    return "invited";
}

// Send a friend invite, or accept one already pending from :friendId. Epic uses POST for both.
friendsRouter.post("/friends/api/public/friends/:accountId/:friendId", HasParadoxBackendAuth, async (req: any, res) => {
    const Outcome = await SendFriendInvite(req.AuthData.userId, req.params.friendId);
    res.status(Outcome === "self" ? 400 : 204).send();
});

// Reject a pending invite, or remove an existing friend — drops both directed edges.
friendsRouter.delete("/friends/api/public/friends/:accountId/:friendId", HasParadoxBackendAuth, async (req: any, res) => {
    const Owner: string = req.AuthData.userId;
    const Friend: string = req.params.friendId;

    const Friendships = GetRepositories().friendships;
    const Existing = await Friendships.find(Owner, Friend);
    await Friendships.remove(Owner, Friend);
    await Friendships.remove(Friend, Owner);

    logger.info(`${Owner} removed/rejected friend ${Friend}`);
    // A friend removed (DELETED), their request turned down (REJECTED) or our own request withdrawn (ABORTED); nothing stored, nothing sent.
    if (Existing != undefined) {
        const Reason = Existing.status === "ACCEPTED" ? "DELETED" : Existing.direction === "INBOUND" ? "REJECTED" : "ABORTED";
        realtimeEventBus.publish("friend.removed", { ownerId: Owner, otherId: Friend, reason: Reason });
    }
    res.status(204).send();
});

// Blocklist — no blocked players yet (blocking is a later addition).
friendsRouter.get("/friends/api/public/blocklist/:accountId", (req, res) => {
    res.json([]);
});

// Recent players — none.
friendsRouter.get("/friends/api/public/list/:namespace/:accountId/recentPlayers", (req, res) => {
    res.json([]);
});

// Friend settings — sane public defaults so the social panel renders.
friendsRouter.get("/friends/api/v1/:accountId/settings", (req, res) => {
    res.json({ acceptInvites: "public", mutualPrivacy: "ALL" });
});

// [2026-10-15] Slayer Link (social-prod).
// [2026-11-04] Links work (services/slayerLink.ts, the game's rules). The game's requests, read
// from the 1.14.7 client: status, invites and links are GETs answered with the same payload (config, invites, links); a request is a
// PUT /slayerlink/invite {account_id, slot, action_source}; accept / reject / cancel are POSTs to the same path with `action`;
// DELETE /slayerlink/invites/{account_id} and DELETE /slayerlink/links {account_id, slot, delete_pair} entries; the player's server
// sends its pool (PUT /slayerlink/links/rewards, logged only: the pool is drawn here) and claims the rewards after the link's end
// (GET /slayerlink/links/rewards/{account_id}/{slot}). Every body but the polled reads is logged ([SlayerLinkBody]) until the live
// test has confirmed the shapes.
export const SLAYER_LINK_MAX_ACCOUNTS = 256;
const SLAYER_LINK_MAX_ID_LENGTH = 128;

function IsAccountIdText(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= SLAYER_LINK_MAX_ID_LENGTH;
}

/** The well-formed account ids of an availability request, at most 256. */
export function SlayerLinkRequestedIds(body: unknown): string[] {
    const Requested: unknown[] = Array.isArray((body as { account_ids?: unknown } | null)?.account_ids)
        ? (body as { account_ids: unknown[] }).account_ids : [];
    return Requested.filter(IsAccountIdText).slice(0, SLAYER_LINK_MAX_ACCOUNTS);
}

/** The entries of DELETE /slayerlink/links: the body itself, its first list, or one entry. */
export function SlayerLinkDeleteEntries(body: unknown): { accountId?: string; slot?: number; deletePair?: boolean }[] {
    const List: unknown[] = Array.isArray(body) ? body
        : typeof body === "object" && body !== null
            ? (Object.values(body).find((Value) => Array.isArray(Value)) as unknown[] | undefined) ?? [body]
            : [];
    return List.slice(0, 3).filter((Entry): Entry is Record<string, unknown> => typeof Entry === "object" && Entry !== null).map((Entry) => ({
        accountId: IsAccountIdText(Entry.account_id) ? Entry.account_id : undefined,
        slot: Number.isInteger(Entry.slot) ? Number(Entry.slot) : undefined,
        deletePair: Entry.delete_pair === true,
    })).filter((Entry) => Entry.accountId !== undefined || Entry.slot !== undefined);
}

function SlayerLinkCaller(req: any): string | undefined {
    return IsAccountIdText(req.AuthData?.userId) ? req.AuthData.userId : undefined;
}

function LogSlayerLinkBody(req: any, caller: string): void {
    let Body = "";
    try { Body = JSON.stringify(req.body ?? null).slice(0, 800); } catch { Body = "(unreadable)"; }
    logger.info(`[SlayerLinkBody] ${req.method} ${req.path} caller=${caller} body=${Body}`);
}

/** Runs a Slayer Link route: no caller is 401; a SlayerLinkError is its status and code; anything else is a 500. */
function SlayerLinkRoute(log: boolean, handler: (req: any, caller: string) => Promise<unknown>): express.RequestHandler {
    return async (req: any, res) => {
        const Caller = SlayerLinkCaller(req);
        if (Caller === undefined) {
            res.status(401).json({ code: "AUTH_UNAUTHORIZED", message: "Sign in required.", payload: null });
            return;
        }
        if (log) LogSlayerLinkBody(req, Caller);
        try {
            res.status(200).json({ code: null, message: "OK", payload: await handler(req, Caller) });
        }
        catch (Err) {
            if (Err instanceof SlayerLinkError) {
                logger.info(`[SlayerLink] ${req.method} ${req.path} refused for ${Caller}: ${Err.code}`);
                res.status(Err.status).json({ code: Err.code, message: Err.message, payload: null });
                return;
            }
            logger.error(`[SlayerLink] ${req.method} ${req.path} failed for ${Caller}: ${Err instanceof Error ? Err.message : String(Err)}`);
            res.status(500).json({ code: "SLAYER_LINK_FAILED", message: "Slayer Link failed; try again.", payload: null });
        }
    };
}

friendsRouter.get(["/slayerlink/status_good", "/slayerlink/invites", "/slayerlink/links"], HasParadoxBackendAuth,
    SlayerLinkRoute(false, (_req, caller) => GetSlayerLinkStatus(caller)));

friendsRouter.post("/slayerlink/availability", HasParadoxBackendAuth,
    SlayerLinkRoute(false, async (req, caller) => ({ availability: await SlayerLinkAvailability(caller, SlayerLinkRequestedIds(req.body)) })));

friendsRouter.put("/slayerlink/invite", HasParadoxBackendAuth, SlayerLinkRoute(true, async (req, caller) => {
    if (!IsAccountIdText(req.body?.account_id)) throw new SlayerLinkError("SLAYER_LINK_BAD_REQUEST", "Name the Slayer to link with.", 400);
    return { link_id: await SendSlayerLinkInvite(caller, req.body.account_id, Number(req.body?.slot)) };
}));

friendsRouter.post("/slayerlink/invite", HasParadoxBackendAuth, SlayerLinkRoute(true, async (req, caller) => {
    if (!IsAccountIdText(req.body?.account_id)) throw new SlayerLinkError("SLAYER_LINK_BAD_REQUEST", "Name the Slayer of the request.", 400);
    await AnswerSlayerLinkInvite(caller, req.body.account_id, String(req.body?.action ?? ""), Number(req.body?.slot));
    return {};
}));

friendsRouter.delete("/slayerlink/invites/:accountId", HasParadoxBackendAuth, SlayerLinkRoute(true, async (req, caller) => {
    if (!IsAccountIdText(req.params.accountId)) throw new SlayerLinkError("SLAYER_LINK_BAD_REQUEST", "Name the Slayer.", 400);
    return { deleted: await DeleteSlayerLinkInvites(caller, req.params.accountId) };
}));

friendsRouter.delete("/slayerlink/links", HasParadoxBackendAuth, SlayerLinkRoute(true, async (req, caller) =>
    ({ deleted: await DeleteSlayerLinks(caller, SlayerLinkDeleteEntries(req.body)) })));

friendsRouter.put("/slayerlink/links/rewards", HasParadoxBackendAuth, SlayerLinkRoute(true, async () => ({})));

friendsRouter.get("/slayerlink/links/rewards/:accountId/:slot", HasParadoxBackendAuth, SlayerLinkRoute(true, async (req, caller) => {
    const Slot = Number(req.params.slot);
    if (!IsAccountIdText(req.params.accountId) || !Number.isInteger(Slot)) throw new SlayerLinkError("SLAYER_LINK_BAD_REQUEST", "Name the link.", 400);
    return ClaimSlayerLinkRewards(caller, req.params.accountId, Slot);
}));
