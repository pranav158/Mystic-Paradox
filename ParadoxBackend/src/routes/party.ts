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

import { Router } from "express";
import { HasParadoxBackendAuth } from "../middleware/HasParadoxBackendAuth";
import { logger } from "../logger";
import { GetUsernameForUserId } from "../controllers/login";
import {
    GetOrCreateParty,
    InviteToParty,
    GetInvitesForPlayer,
    AcceptInvite,
    CITY_RETURN_HUNT_ID,
    LeaveParty,
    PartyCityReturnFor,
    KickMember,
    PartyHuntFor,
    PartyHuntRoster,
    PromoteMember
} from "../controllers/party";
import { GetPartyInstance, GetPlayerCandidate } from "../controllers/matchmaking";
import { NotePartyViewChange } from "../controllers/partyView";
import { GetP2PExtension } from "../extensions/p2p";
import { sharePresenceBeforePartyJoin } from "../realtime/PresenceService";

// mm2-prod party service. Shapes captured in
// DauntlessEndpointDocumentation/Matchmaking/{GetParty,Party/*}.md. The response contract is
// unchanged, but Mongo now owns membership/revisions and a transactional outbox publishes changes.
export const partyRouter = Router();

const PLATFORM = "win";
const LastPartyViews = new Map<string, string>();

// POST /party — own party state (implicitly creates a solo party on first call). Reflects the
// party's shared matchmaking state so members polling this follow the leader into the hunt.
partyRouter.post("/party", HasParadoxBackendAuth, async (req: any, res) => {
    const UserId: string = req.AuthData.userId;
    const BuildId: string = req.body?.buildId ?? "";

    const Party = await GetOrCreateParty(UserId, BuildId);
    res.setHeader("X-Mystic-Party-Revision", Party.revision.toString());
    // [2026-10-21] A member left out of the party's player-hosted hunt reads the party as idle (PartyHuntFor).
    // [2026-11-01] So does, for a few seconds, a member who had not arrived when the leader started the hunt again: its game lets its
    // old search go and then follows the new hunt (p2p/controllers/p2pMatchmaking.ts PartyRestartNotice).
    const RestartIdle = GetP2PExtension().matchmaking.partyRestartIdle(UserId);
    const SharedInstance = RestartIdle ? undefined : await GetPartyInstance(Party.partyId);
    const Instance = PartyHuntFor(UserId, SharedInstance,
        SharedInstance == undefined ? undefined : await PartyHuntRoster(Party.partyId));
    const InHunt = Instance != undefined;
    // PartyInstance carries the shared destination/session. MatchmakingResultMap carries this
    // member's independently consumable candidate. Prefer the latter so followers do not receive
    // the leader's already-consumed candidate while still reporting party-wide state below.
    const Candidate = RestartIdle ? undefined : (await GetPlayerCandidate(UserId)) ?? Instance;

    const PlayerStates = await Promise.all(Party.members.map(async (Member) => ({
        consoleSessionId: null,
        displayName: await GetUsernameForUserId(Member),
        isMemberOfCandidate: InHunt ? true : Member === Party.leaderPlayerId,
        platform: PLATFORM,
        playerId: Member
    })));

    // [2026-10-23] After a results screen this member's return to Ramsgate is named as the party's, so its game follows it as a city
    // session and travels with the party instead of leaving it (controllers/party.ts PartyCityReturnFor).
    const CityReturn = PartyCityReturnFor(Candidate, Instance);
    const Answer = {
        candidateId: Candidate?.CandidateId ?? null,
        candidateState: CityReturn
            ? (Candidate!.Ready ? "IN_PROGRESS" : "MATCHING")
            : Instance ? (Instance.Ready ? "IN_PROGRESS" : "MATCHING") : "QUEUED_FOR_START",
        gauntletLevel: null,
        leaderPlayerId: Party.leaderPlayerId,
        partyId: Party.partyId,
        playerHuntId: CityReturn ? CITY_RETURN_HUNT_ID : Instance?.HuntId ?? null,
        playerStates: PlayerStates
    };
    // [2026-10-23] What this member's game read, when it changed (controllers/partyView.ts).
    const ViewLine = NotePartyViewChange(LastPartyViews, UserId, {
        partyId: Answer.partyId, leaderPlayerId: Answer.leaderPlayerId, members: Party.members.length, candidateId: Answer.candidateId,
        candidateState: Answer.candidateState, playerHuntId: Answer.playerHuntId, inHunt: InHunt,
    });
    if (ViewLine !== undefined) logger.info(ViewLine);
    res.status(200).json(Answer);
});

// PUT /party/invite — invite a player to my party (recipientPlayerId in body).
partyRouter.put("/party/invite", HasParadoxBackendAuth, async (req: any, res) => {
    const UserId: string = req.AuthData.userId;
    const RecipientId: unknown = req.body?.recipientPlayerId;
    const BuildId: string = req.body?.buildId ?? "";

    if (typeof RecipientId === "string" && RecipientId.length > 0) {
        const SenderName = await GetUsernameForUserId(UserId);
        await InviteToParty(UserId, RecipientId, BuildId, SenderName, PLATFORM);
        logger.info(`${UserId} invited ${RecipientId} to their party`);
    }

    res.status(200).json({});
});

// GET /party/invites — my incoming invites.
partyRouter.get("/party/invites", HasParadoxBackendAuth, async (req: any, res) => {
    const UserId: string = req.AuthData.userId;
    const Invitations = (await GetInvitesForPlayer(UserId)).map((Invite) => ({
        partyId: Invite.partyId,
        recipientPlayerId: UserId,
        sendingDisplayName: Invite.sendingDisplayName,
        sendingPlatform: Invite.sendingPlatform,
        sendingPlayerId: Invite.sendingPlayerId
    }));

    res.status(200).json({ invitations: Invitations });
});

// PUT /party/invite/accept/:inviterId — accept an invite, joining the inviter's party.
partyRouter.put("/party/invite/accept/:inviterId", HasParadoxBackendAuth, async (req: any, res) => {
    const UserId: string = req.AuthData.userId;
    const InviterId: string = req.params.inviterId;
    const BuildId: string = req.body?.buildId ?? "";

    // [2026-10-31] Presence first: a game whose party shows a member it has no presence for leaves the party at once when they are
    // in different places (realtime/PresenceService.ts). The join is stored after the frames are sent.
    await sharePresenceBeforePartyJoin(UserId, InviterId);
    await AcceptInvite(UserId, InviterId, BuildId);
    logger.info(`${UserId} accepted party invite from ${InviterId}`);

    res.status(200).json({});
});

// DELETE /party/member — leave my party.
partyRouter.delete("/party/member", HasParadoxBackendAuth, async (req: any, res) => {
    const UserId: string = req.AuthData.userId;
    await LeaveParty(UserId);
    // [2026-10-23] with the party state this member's game last read (controllers/partyView.ts)
    logger.info(`${UserId} left their party; last view: ${LastPartyViews.get(UserId) ?? "-"}`);
    res.status(200).json({});
});

// DELETE /party/member/:targetId — kick a member.
partyRouter.delete("/party/member/:targetId", HasParadoxBackendAuth, async (req: any, res) => {
    const UserId: string = req.AuthData.userId;
    await KickMember(UserId, req.params.targetId);
    logger.info(`${UserId} kicked ${req.params.targetId} from the party`);
    res.status(200).json({});
});

// PUT /party/member/promote/:targetId — promote a member to leader.
partyRouter.put("/party/member/promote/:targetId", HasParadoxBackendAuth, async (req: any, res) => {
    const UserId: string = req.AuthData.userId;
    await PromoteMember(UserId, req.params.targetId);
    logger.info(`${UserId} promoted ${req.params.targetId} to party leader`);
    res.status(200).json({});
});
