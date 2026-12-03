/*
 * Original work Copyright (C) 2026 gwog :3 (SyST3MDeV/Undaunted)
 * Modified work Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import crypto from "node:crypto";
import { GetRepositories, GetUnitOfWork, PartyInviteRecord, PartyRecord } from "../persistence";
import { GetP2PExtension } from "../extensions/p2p";
import { logger } from "../logger";

export interface Party {
    partyId: string;
    revision: number;
    leaderPlayerId: string;
    members: string[];
    buildId: string;
    activity: PartyRecord["activity"];
    activeHuntSessionId?: string;
}

export interface PartyInvite {
    partyId: string;
    sendingPlayerId: string;
    sendingDisplayName: string;
    sendingPlatform: string;
}

const INVITE_TTL_MS = 10 * 60 * 1000;
const MAX_PARTY_SIZE = 4;

function IsRetryablePartyConflict(error: unknown): boolean {
    const candidate = error as { code?: number; message?: string };
    return candidate?.code === 11000 || candidate?.message?.includes("PARTY_REVISION_CONFLICT") === true;
}

async function WithPartyTransaction<T>(
    action: Parameters<ReturnType<typeof GetUnitOfWork>["withTransaction"]>[0]
): Promise<T> {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
            return await GetUnitOfWork().withTransaction(action) as T;
        } catch (error) {
            if (attempt === 3 || !IsRetryablePartyConflict(error)) throw error;
        }
    }
    throw new Error("PARTY_REVISION_CONFLICT");
}

function MakePartyId(buildId: string): string {
    return `${crypto.randomBytes(16).toString("hex")}_${Buffer.from(buildId ?? "").toString("base64")}`;
}

function ToParty(record: PartyRecord | undefined): Party | undefined {
    if (record == undefined) return undefined;
    return {
        partyId: record.partyId,
        revision: record.revision,
        leaderPlayerId: record.leaderPlayerId,
        members: record.members,
        buildId: record.buildId,
        activity: record.activity ?? "IDLE",
        activeHuntSessionId: record.activeHuntSessionId
    };
}

function ToInvite(record: PartyInviteRecord): PartyInvite {
    return {
        partyId: record.partyId,
        sendingPlayerId: record.sendingPlayerId,
        sendingDisplayName: record.sendingDisplayName,
        sendingPlatform: record.sendingPlatform
    };
}

/**
 * [2026-10-21] The party's shared hunt as one member sees it (POST /party). A member who is not on the roster of the party's
 * player-hosted hunt (left out: a realm it may not enter, or not in a game) is not part of that hunt, so for it the party reads as idle
 * and it gets no candidate: its game is never sent after a hunt it cannot enter (before, every member was handed the leader's
 * candidate). Members on the roster, and every member when no roster is known (a dedicated hunt), get the shared hunt as before.
 */
export function PartyHuntFor<T>(userId: string, instance: T | undefined, roster: readonly string[] | undefined): T | undefined {
    if (instance === undefined || roster === undefined) return instance;
    return roster.includes(userId) ? instance : undefined;
}

/** The game's own hunt id of the return to Ramsgate (Ghidra: the FString at 0x146D33A38, built from this literal at 0x1406B60BF). */
export const CITY_RETURN_HUNT_ID = "ShatteredIsles_ReturnToRamsgate";

/**
 * [2026-10-23] Whether POST /party names the party's return to Ramsgate for this member. After a hunt that ends on a results screen
 * (Escalation, Gauntlet, Trials, event and quest maps) each member's game waits for a city session of its own and leaves the party when
 * none comes (end-of-hunt check, Ghidra 0x141CC9750: "Party leader failed to initiate matchmaking in a reasonable time. Party member
 * leaving party."). It gets one only by following the party's candidate as a CITY session, which it does when the party's
 * `playerHuntId` is the city's id and it is a member of the candidate (UpdateMatchmakingForPartyMember 0x141C47260 ->
 * JoinMatchmakingSessionToCity 0x141C30E70); any other id is followed as an island session, which never completes that wait. So the
 * party is named as returning to Ramsgate when this member's own candidate is its realm hub's Ramsgate entry (placed with the first
 * player back) while the party's hunt, which it is still in, is an ISLAND hunt. A Hunting Ground (SHARED) has no results screen: its
 * member follows the island id and travels at once, as it always did.
 */
export function PartyCityReturnFor(candidate: { Source?: string; HuntId: string } | undefined,
    partyHunt: { GameMode?: string } | undefined): boolean {
    return candidate?.Source === "REALM_HUB" && candidate.HuntId === CITY_RETURN_HUNT_ID && partyHunt?.GameMode === "ISLAND";
}

/** [2026-10-21] The roster of the party's player-hosted hunt; undefined without one or when it cannot be read (then nothing changes). */
export async function PartyHuntRoster(partyId: string): Promise<string[] | undefined> {
    try {
        return await GetP2PExtension().matchmaking.partyHuntRoster(partyId);
    } catch (error) {
        logger.warn(`[Party] hunt roster of party ${partyId} unavailable: ${error}`);
        return undefined;
    }
}

export async function GetPartyForPlayer(playerId: string): Promise<Party | undefined> {
    return ToParty(await GetRepositories().parties.findByMember(playerId));
}

export async function GetPartyById(partyId: string): Promise<Party | undefined> {
    return ToParty(await GetRepositories().parties.findById(partyId));
}

export async function GetOrCreateParty(playerId: string, buildId: string): Promise<Party> {
    const now = new Date().toISOString();
    const record = await WithPartyTransaction<PartyRecord>((repos, session) =>
        repos.parties.getOrCreateSolo({
            accountId: playerId,
            buildId,
            newPartyId: MakePartyId(buildId),
            now
        }, session)
    );
    return ToParty(record)!;
}

export async function InviteToParty(
    senderId: string,
    recipientId: string,
    buildId: string,
    senderDisplayName: string,
    senderPlatform: string
): Promise<void> {
    if (!recipientId || recipientId === senderId) return;
    const now = new Date();
    await WithPartyTransaction<void>((repos, session) => repos.parties.createInvite({
        senderId,
        recipientId,
        buildId,
        senderDisplayName,
        senderPlatform,
        newPartyId: MakePartyId(buildId),
        now: now.toISOString(),
        expiresAt: new Date(now.getTime() + INVITE_TTL_MS).toISOString()
    }, session));
}

export async function GetInvitesForPlayer(recipientId: string): Promise<PartyInvite[]> {
    const records = await GetRepositories().parties.listPendingInvites(recipientId, new Date().toISOString());
    return records.map(ToInvite);
}

/**
 * [2026-10-14] After a member leaves or is kicked: his forming player-hosted or realm hunt stops waiting for him (the P2P module's
 * hook). A failure is logged and never fails the party change, which has already been written.
 */
async function AfterMemberLeft(accountId: string): Promise<void> {
    try {
        await GetP2PExtension().matchmaking.partyMemberLeft(accountId);
    } catch (error) {
        logger.warn(`[PartyLeave] could not update the forming hunt of ${accountId}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

export async function LeaveParty(playerId: string): Promise<void> {
    const now = new Date().toISOString();
    await WithPartyTransaction<void>((repos, session) => repos.parties.leave(playerId, now, session));
    await AfterMemberLeft(playerId);
}

export async function AcceptInvite(recipientId: string, inviterId: string, buildId: string): Promise<Party | undefined> {
    const now = new Date().toISOString();
    const record = await WithPartyTransaction<PartyRecord | undefined>((repos, session) => repos.parties.acceptInvite({
        recipientId,
        inviterId,
        buildId,
        newPartyId: MakePartyId(buildId),
        now,
        maxPartySize: MAX_PARTY_SIZE
    }, session));
    return ToParty(record);
}

export async function KickMember(actorId: string, targetId: string): Promise<void> {
    const now = new Date().toISOString();
    await WithPartyTransaction<void>((repos, session) => repos.parties.kick(actorId, targetId, now, session));
    await AfterMemberLeft(targetId);
}

export async function PromoteMember(actorId: string, targetId: string): Promise<void> {
    const now = new Date().toISOString();
    await WithPartyTransaction<void>((repos, session) => repos.parties.promote(actorId, targetId, now, session));
}
