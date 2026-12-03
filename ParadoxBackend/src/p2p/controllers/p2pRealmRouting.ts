/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import crypto from "node:crypto";
import type { MatchmakingResult } from "../../controllers/matchmaking";
import type { HuntRouteContext, HuntRouteOutcome } from "../../extensions/p2p";
import { logger } from "../../logger";
import { P2PRuntimeChannelForAccount } from "../config/p2pHostPolicy";
import { IsKnownRuntimeIncompatible } from "../config/p2pPolicy";
import { GetP2PRepositories, P2PHuntSessionRecord, RealmHubKind } from "../persistence";
import { EncryptionKeys } from "../../encryptionKeyStore";
import {
    ClassifyRealmRequest,
    DecideEntryRequest,
    EntryExpiresAt,
    HubPartyKey,
    IsHubLive,
    IsKeptEntryUnused,
    IsRealmHub,
    PresencePurgeAt,
    RealmRequestClass
} from "../realm/realmHubRules";
import { GetRealmsPort, RealmSummary } from "../realm/realmsPort";
import { InvalidateHubPresence } from "../security/hostCapabilities";
import { LauncherApiError } from "../security/p2pErrors";
import { DeriveIcePeerId } from "../security/transportPeerIds";
import { CreateRealmHubSession, EnqueueHubJoin, RequireRealmHosting } from "./realmHubLifecycle";
import { ClassifyExistingPartySession, CloseRecoveredSessionForParty, NoteHubReturn } from "./p2pHostLifecycle";
import {
    FindOpenHunt, IsLateJoinKind, JoinLateHunt, LateJoinFor, LateJoinOption, LeaveJoinedHunt, OpenHuntsEnabled, ReleasePartySession
} from "./openHunts";

// [2026-10-14 realms S2] A realm member's matchmaking request (SteamDocs/PARADOX_REALMS_HUB_DESIGN_2026_10_13.md sections 3.1-3.4):
// a request of a member of a realm whose presence is bound to it is answered here and never falls back to a dedicated server.
// The realm's Ramsgate and Training hubs take the member and its party (the members present in the realm; [2026-10-21] for Training,
// and for a hunt, also the party's members from other realms, who switch to this realm: PartyInRealm); a hunt goes to the realm's
// host through the shared hunt creation. Membership, bans and the host's state come from the realms module (GetRealmsPort).

/** A Training hub that is not running this long after it was asked for is refused (REALM_HUB_START_TIMEOUT). */
export const REALM_HUB_START_TIMEOUT_MS = 90_000;
// [2026-10-14] Every hunt class routes as a realm hunt (owner decision; design section 12 D2 is superseded). Gauntlet is refused
// before this route by RouteP2PHunt (MYSTICPARADOX_GAUNTLET), and FTUE stays refused (IsKnownRuntimeIncompatible).
const CONTROL_MESSAGE_LIFETIME_MS = 10 * 60_000;
const HOST_LOOPBACK = "127.0.0.1";

/** What a realm hunt is created with (the shared hunt creation, with the realm option). */
export interface RealmHuntStart {
    gameMode: string;
    huntId: string;
    partyId: string;
    partyRevision: number;
    /** The party's members who are in the realm, the requester first. The rest of the party is left alone. */
    members: string[];
    realmId: string;
    hostAccountId: string;
    /** [2026-11-09 open hunts] The hunt takes players while it runs (controllers/openHunts.ts); absent: a fixed roster. */
    lateJoin?: LateJoinOption;
}

export interface RealmRouteDeps {
    /** Starts the realm hunt (CreatePlayerHostedMatchmaking with the realm option); a refusal is the cancel reason. */
    createRealmHunt(Context: HuntRouteContext, start: RealmHuntStart): Promise<{ created: true } | { created: false; reason: string }>;
    /**
     * [2026-10-14 realms S5] The requester's own solo party, for a request that carries no party state: the party POST /party creates
     * for a player on first use (controllers/party.ts GetOrCreateParty).
     */
    soloParty(accountId: string, buildId: string): Promise<{ partyId: string; revision: number }>;
}

/** The candidate of a hub entry: the matchmaker answers its status from the hub session (Source REALM_HUB, see candidate status). */
export function HubCandidate(hub: P2PHuntSessionRecord, candidateId: string, ready: boolean, port?: number): MatchmakingResult {
    return {
        Ready: ready,
        CandidateId: candidateId,
        GameSessionId: hub.hubRoomId ?? "",
        HuntId: hub.huntDefinitionId,
        Host: ready ? HOST_LOOPBACK : "",
        Port: ready ? (port ?? 0) : 0,
        ReadyAt: 0,
        Source: "REALM_HUB",
        SourceSessionId: hub.sessionId
    };
}

function Refuse(Context: HuntRouteContext, accountIds: readonly string[], reason: string): HuntRouteOutcome {
    return { handled: true, result: Context.cancel(Context.huntId, accountIds, reason) };
}

/** The live hub of one kind of a realm (a RUNNING, STARTING or otherwise live session), or undefined. */
async function LiveHub(realmId: string, kind: RealmHubKind): Promise<P2PHuntSessionRecord | undefined> {
    const hub = await GetP2PRepositories().p2pHunts.findActiveHuntForParty(HubPartyKey(realmId, kind));
    return hub != undefined && IsRealmHub(hub) && IsHubLive(hub.state) ? hub : undefined;
}

/**
 * The party's members for a request in this realm: the requester (checked by the caller) plus each other member who is in the realm.
 * [2026-10-21] For a hunt or Training (`follow`), a
 * member who plays in another realm follows the party: it is on the roster with everyone else, so it gets the same load-in, when it is a
 * member of this realm already or becomes one (realms followParty: only when the realm is PUBLIC or its host is in the party, so the
 * host's allowlist stays the host's; never when banned, the realm is SOLO or its member list is full). Its presence
 * moves here once the hunt or Training exists (MoveFollowersIn), so it returns to this realm's Ramsgate and is an ordinary member
 * from then on. Before, such a member was silently left out and never saw the prompt. A member with no realm presence (not in a game)
 * stays out. Whoever stays out is logged with the reason. A Ramsgate request takes only the members already here.
 * [2026-10-23] A member still playing the party's realm hunt is placed with the first player back, as before 22 Oct: its game follows
 * the party's return (Hunting Grounds travel at once; after a results screen the party poll names the return to Ramsgate, see
 * controllers/party.ts PartyCityReturnFor). The 22 Oct leave-out (STILL_IN_HUNT) gave such a member nothing to follow, so its game
 * waited for the party's return and then left the party (the game's own end-of-hunt check, Ghidra 0x141CC9750).
 * [2026-10-23] A member on another runtime channel than the realm's host stays out (CHANNEL_MISMATCH): the hub and the realm's hunts
 * run the host's channel files, and a launcher with the other channel's files cannot join them (it stops before its relay setup and
 * the entry expires minutes later).
 */
async function PartyInRealm(Context: HuntRouteContext, realm: RealmSummary, follow: boolean):
    Promise<{ members: string[]; followed: string[] }> {
    const realms = GetRealmsPort();
    const members = [Context.playerId];
    const followed: string[] = [];
    const leftOut: string[] = [];
    const hostInParty = Context.playerId === realm.hostAccountId || (Context.partyMembers ?? []).includes(realm.hostAccountId);
    const hostChannel = P2PRuntimeChannelForAccount(realm.hostAccountId);
    for (const accountId of new Set(Context.partyMembers ?? [])) {
        if (accountId === Context.playerId) continue;
        if (accountId !== realm.hostAccountId && P2PRuntimeChannelForAccount(accountId) !== hostChannel) {
            leftOut.push(`${accountId}:CHANNEL_MISMATCH`);
            continue;
        }
        const presence = await realms.presenceOf(accountId);
        if (presence == undefined) {
            leftOut.push(`${accountId}:NOT_IN_GAME`);
            continue;
        }
        if (presence.realmId === realm.realmId && !(await realms.isBanned(realm.realmId, accountId))
            && await realms.isMember(realm.realmId, accountId)) {
            members.push(accountId);
            continue;
        }
        if (!follow) {
            leftOut.push(`${accountId}:${presence.realmId === realm.realmId ? "NOT_MEMBER_OR_BANNED" : "OTHER_REALM"}`);
            continue;
        }
        let outcome: Awaited<ReturnType<typeof realms.followParty>>;
        try {
            outcome = await realms.followParty(realm.realmId, accountId, { hostInParty });
        } catch (error) {
            logger.warn(`[RealmRoute] ${accountId} could not follow the party into realm ${realm.realmId}: ${error}`);
            outcome = { ok: false, reason: "REALM_UNAVAILABLE" };
        }
        if (!outcome.ok) {
            leftOut.push(`${accountId}:${outcome.reason}`);
            continue;
        }
        members.push(accountId);
        if (presence.realmId !== realm.realmId) followed.push(accountId);
    }
    if (followed.length > 0 || leftOut.length > 0) {
        logger.info({ event: "realm_party_members", realmId: realm.realmId, requester: Context.playerId, members: members.length,
            followed, leftOut },
        `[RealmRoute] party of ${Context.playerId} in realm ${realm.realmId}: members=${members.length} `
            + `followed=${followed.join(",") || "-"} leftOut=${leftOut.join(",") || "-"}`);
    }
    return { members, followed };
}

/** [2026-10-21] The followers' presence moves to this realm once their hunt or Training exists, so a refused start moves nobody. */
async function MoveFollowersIn(realm: RealmSummary, followed: readonly string[]): Promise<void> {
    for (const accountId of followed) {
        try {
            await GetRealmsPort().bindPresence(accountId, realm.realmId);
            logger.info(`[RealmRoute] ${accountId} switched to realm ${realm.realmId} with its party`);
        } catch (error) {
            // It still plays with the party; only its return lands in its old realm's Ramsgate.
            logger.warn(`[RealmRoute] presence of ${accountId} not moved to realm ${realm.realmId}: ${error}`);
        }
    }
}

/**
 * Starts a Training hub on demand (the realm's host runs it): the hub session is created, and the host's launcher is told to
 * bootstrap it (HUNT_BOOTSTRAP, the backend-initiated start). A concurrent start that won the activePartyKey is joined instead.
 */
async function StartTrainingHub(realm: RealmSummary): Promise<P2PHuntSessionRecord> {
    try {
        const started = await CreateRealmHubSession(realm.hostAccountId, { hubKind: "TRAINING", maxPlayers: realm.hosting?.maxPlayers });
        const hub = await GetP2PRepositories().p2pHunts.findHunt(started.sessionId);
        if (hub == undefined) throw new LauncherApiError("REALM_HOST_OFFLINE", "The realm's Training hub could not be started.");
        await GetP2PRepositories().p2pHunts.enqueueControlMessage({
            accountId: realm.hostAccountId,
            messageType: "HUNT_BOOTSTRAP",
            sessionId: started.sessionId,
            generation: started.generation,
            payload: { sessionId: started.sessionId, generation: started.generation, role: "HOST", hubKind: "TRAINING" },
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + CONTROL_MESSAGE_LIFETIME_MS).toISOString()
        });
        logger.info({ event: "realm_training_started", sessionId: started.sessionId, realmId: realm.realmId },
            `[RealmRoute] Training hub ${started.sessionId} started on demand for realm ${realm.realmId}`);
        return hub;
    } catch (error) {
        if (error instanceof LauncherApiError && error.code === "REALM_HUB_EXISTS") {
            const existing = await LiveHub(realm.realmId, "TRAINING");
            if (existing != undefined) return existing;
        }
        throw error;
    }
}

/**
 * Places the requester's realm members in a hub (section 3.2). The host's own entry is ready at once on its loopback port
 * (a host has no join); a member gets a fresh entry (PENDING) and, when the hub is running, a JOIN_RENDEZVOUS. The host is told
 * once that peers are expected. A capacity refusal places nobody.
 * [2026-10-18] A member already admitted with its route up (KEPT) keeps that entry: its candidate is ready at once on the port
 * its launcher already publishes, and it gets no new JOIN_RENDEZVOUS (a new one made its launcher rebuild a working link).
 */
async function PlaceInHub(Context: HuntRouteContext, hub: P2PHuntSessionRecord, members: string[]): Promise<void> {
    const repos = GetP2PRepositories();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const maxPeers = hub.maxPeers ?? 1;
    for (const accountId of members) await DropStaleKeptEntry(accountId, hub, now, accountId === Context.playerId);
    // [realms wave 2, capacity] The seats are taken in one repository step: the hub's live count and the members who are not live
    // yet are checked against maxPeers and written together, so concurrent requests cannot overshoot it, and a full hub places
    // nobody. A member already present never needs a seat (the host always holds one).
    const requests = members.filter((accountId) => accountId !== hub.hostAccountId)
        .map((accountId) => ({ accountId, peerId: DeriveIcePeerId(accountId), candidateId: crypto.randomUUID() }));
    const batch = requests.length > 0 ? await repos.realmHub.requestEntries({
        sessionId: hub.sessionId,
        generation: hub.generation,
        realmId: hub.realmId!,
        maxPeers,
        entries: requests,
        now: nowIso,
        expiresAt: EntryExpiresAt(now)
    }) : undefined;
    // The repository does not touch the one-second presence cache: this process forgets the hub's list after the entries.
    InvalidateHubPresence(hub.sessionId);
    if (batch !== undefined && !batch.placed) throw new LauncherApiError("REALM_HUB_FULL", "This realm's hub is full right now.");

    const running = hub.state === "RUNNING";
    const placed: Array<{ accountId: string; candidateId: string }> = [];
    let kept = 0;
    for (const accountId of members) {
        if (accountId === hub.hostAccountId) {
            const port = hub.hostLocalBridgePort;
            Context.setCandidate(accountId, HubCandidate(hub, crypto.randomUUID(), running && port != undefined, port));
        }
    }
    for (const entry of batch?.placed ? batch.entries : []) {
        if (entry.outcome === "KEPT") {
            const port = entry.record.localBridgePort;
            Context.setCandidate(entry.accountId, HubCandidate(hub, entry.record.candidateId, running && port != undefined, port));
            kept += 1;
            continue;
        }
        Context.setCandidate(entry.accountId, HubCandidate(hub, entry.record.candidateId, false));
        placed.push({ accountId: entry.accountId, candidateId: entry.record.candidateId });
    }
    if (placed.length > 0) {
        await repos.p2pHunts.enqueueControlMessage({
            accountId: hub.hostAccountId,
            messageType: "REALM_PEER_EXPECTED",
            sessionId: hub.sessionId,
            generation: hub.generation,
            payload: { sessionId: hub.sessionId, generation: hub.generation },
            createdAt: nowIso,
            expiresAt: new Date(now + CONTROL_MESSAGE_LIFETIME_MS).toISOString()
        });
    }
    if (running) {
        for (const member of placed) await EnqueueHubJoin(repos.p2pHunts, hub, member.accountId, member.candidateId);
    }
    logger.info({ event: "realm_hub_entry", sessionId: hub.sessionId, realmId: hub.realmId, hubKind: hub.hubKind, placed: placed.length,
        kept, host: members.includes(hub.hostAccountId), running },
    `[RealmRoute] ${placed.length} member(s) placed in ${hub.hubKind} hub ${hub.sessionId} running=${running}`
        + (kept > 0 ? `; ${kept} already admitted, kept on their working route` : ""));
}

/**
 * An entry that would be kept (admitted, route up) but that the game will not travel on is marked LOST, so the placement below starts
 * it over with a new candidate and a new join (the member's launcher replaces its hub join for a new entry), and the game travels on
 * that once it is ready:
 *  - [2026-10-28] the requester's own entry, handed to its game and never used (IsKeptEntryUnused);
 *  - [2026-10-29] any placed member's entry its game used and then left: the game has since arrived on another server (another hub
 *    of the realm, whose join its launcher started beside this one). A game never travels on a candidate it already used; re-offering
 *    it closed the matchmaking screen at once, every time (for example Ramsgate -> Training -> Ramsgate). A member whose newest arrival
 *    is this entry is in this hub and keeps it.
 */
async function DropStaleKeptEntry(accountId: string, hub: P2PHuntSessionRecord, nowMs: number, requester: boolean): Promise<void> {
    if (accountId === hub.hostAccountId) return;
    const repos = GetP2PRepositories();
    const row = await repos.realmHub.findPresence(hub.sessionId, accountId);
    const nowIso = new Date(nowMs).toISOString();
    if (row == undefined || DecideEntryRequest(row, nowIso, hub.generation) !== "KEEP") return;
    const keyUse = EncryptionKeys.candidateUse(row.candidateId, nowMs);
    const unused = requester && IsKeptEntryUnused(keyUse, nowMs);
    const elsewhere = unused ? undefined : EncryptionKeys.arrivedElsewhereSince(row.candidateId, accountId, nowMs);
    if (!unused && elsewhere === undefined) return;
    await repos.realmHub.markLost({ sessionId: hub.sessionId, generation: hub.generation, accountId, admissionId: row.admissionId,
        lostAt: nowIso, purgeAt: PresencePurgeAt(nowMs) });
    if (unused) {
        logger.info({ event: "realm_hub_entry_unused", sessionId: hub.sessionId, realmId: hub.realmId, accountId, candidateId: row.candidateId },
            `[RealmRoute] ${accountId} asked for ${hub.hubKind} hub ${hub.sessionId} again; its kept entry ${row.candidateId} was handed `
            + `to its game ${Math.round((nowMs - keyUse!.issuedAt) / 1000)} s ago and never used: a fresh entry`);
        return;
    }
    logger.info({ event: "realm_hub_entry_left", sessionId: hub.sessionId, realmId: hub.realmId, accountId, candidateId: row.candidateId,
        laterCandidateId: elsewhere!.candidateId },
    `[RealmRoute] ${accountId}'s kept entry ${row.candidateId} in ${hub.hubKind} hub ${hub.sessionId} was left: its game arrived on `
        + `another server ${Math.round((nowMs - elsewhere!.at) / 1000)} s ago (${elsewhere!.candidateId}): a fresh entry`);
}

async function RouteRealmHub(Context: HuntRouteContext, realm: RealmSummary, members: string[], kind: RealmHubKind,
    followed: readonly string[] = []): Promise<HuntRouteOutcome> {
    // The member asks for a hub: it has left any realm hunt it was in (the last one out ends that hunt, as for any hub request).
    try {
        await NoteHubReturn(Context.playerId);
    } catch (error) {
        logger.warn(`[RealmRoute] hub return of ${Context.playerId} not recorded: ${error}`);
    }
    let hub: P2PHuntSessionRecord | undefined;
    if (kind === "RAMSGATE") {
        if (!realm.serving) throw new LauncherApiError("REALM_HOST_OFFLINE", "The realm's host is not online right now.");
        hub = await LiveHub(realm.realmId, "RAMSGATE");
        if (hub == undefined || hub.state !== "RUNNING") throw new LauncherApiError("REALM_HOST_OFFLINE", "The realm's Ramsgate is not running right now.");
    } else {
        // Training starts on demand, so the host need only be online (not serving).
        if (!realm.online) throw new LauncherApiError("REALM_HOST_OFFLINE", "The realm's host is not online right now.");
        hub = await LiveHub(realm.realmId, "TRAINING") ?? await StartTrainingHub(realm);
        if (hub.state === "SUSPECT") throw new LauncherApiError("REALM_HOST_OFFLINE", "The realm's Training hub is recovering.");
    }
    await PlaceInHub(Context, hub, members);
    await MoveFollowersIn(realm, followed);
    return { handled: true, result: true };
}

async function RouteRealmHunt(Context: HuntRouteContext, realm: RealmSummary, members: string[], deps: RealmRouteDeps,
    followed: readonly string[] = []): Promise<HuntRouteOutcome> {
    if (!realm.serving) throw new LauncherApiError("REALM_HOST_OFFLINE", "The realm's host is not online right now.");
    if (IsKnownRuntimeIncompatible(Context.huntId)) {
        throw new LauncherApiError("REALM_HUNT_RUNTIME_INCOMPATIBLE", "This hunt does not run on the realm's server.");
    }
    // [2026-10-14 realms S5, design section 13] A request with no party state (the main Start Hunt sends none) is the requester's own
    // solo party, which POST /party would have created: the realm hunt is then a Private Hunt's with a one-member roster. Joining
    // another member's forming hunt inside the realm is not done (section 13 TODO).
    let partyId = Context.partyId;
    let partyRevision = Context.partyRevision;
    let huntMembers = members;
    if (partyId == undefined || partyRevision == undefined) {
        const solo = await deps.soloParty(Context.playerId, Context.buildId ?? "");
        partyId = solo.partyId;
        partyRevision = solo.revision;
        huntMembers = [Context.playerId];
    }
    // [2026-11-09 open hunts] A public request for an island whose public hunt already runs in this realm joins that hunt, as in the
    // original Hunting Grounds; the party's own hunt (forming or running) keeps its own path in createRealmHunt.
    // [2026-11-09 evening, main] "The party's own hunt" is only one this request belongs to: the party's forming hunt its members follow
    // (REUSE) or its running hunt a late member joins (ROSTER_FROZEN). A hunt the party has left - one its requester started and walked away
    // from, or another island - is released first (a public one that others still play stays open: ReleasePartySession) and the request then
    // looks for a running public hunt like anyone's. Before, any hunt the party still held skipped the search: a player who had started a
    // public hunt got a new island of its own on every later request (seen live: several hunts on one island within minutes).
    // [2026-11-09 evening] A party that joined another party's running hunt and now asks for another island leaves that hunt's seats.
    if (OpenHuntsEnabled()) {
        await LeaveJoinedHunt({ partyId, members: huntMembers, requesterId: Context.playerId, huntId: Context.huntId });
    }
    let ownPath = false;
    if (OpenHuntsEnabled() && Context.privateMatch === false && IsLateJoinKind(Context.huntId, Context)) {
        const own = await GetP2PRepositories().p2pHunts.findActiveHuntForParty(partyId);
        if (own != undefined) {
            const disposition = ClassifyExistingPartySession(own, Context.huntId, Context.playerId);
            if (disposition.action === "DRAIN" || disposition.action === "SUPERSEDE") {
                const released = await ReleasePartySession(own, disposition, { partyId, huntId: Context.huntId, requesterId: Context.playerId,
                    members: huntMembers });
                if (released.partyRevision != undefined) partyRevision = released.partyRevision;
            } else {
                ownPath = true;
            }
        }
    }
    if (OpenHuntsEnabled() && Context.privateMatch === false && IsLateJoinKind(Context.huntId, Context) && !ownPath) {
        const target = await FindOpenHunt({ realmId: realm.realmId, hostAccountId: realm.hostAccountId, huntId: Context.huntId,
            members: huntMembers, partyId });
        if (target != undefined) {
            const joined = await JoinLateHunt(Context, target, huntMembers, "OPEN_HUNT", partyId);
            if (joined.joined) {
                await MoveFollowersIn(realm, followed.filter((accountId) => huntMembers.includes(accountId)));
                return { handled: true, result: true };
            }
            logger.info(`[OpenHunts] ${Context.playerId} could not join ${target.sessionId} (${joined.reason}); starting its own hunt`);
        }
    }
    // A recovering session of the party is closed first, as for any hunt request.
    const revision = (await CloseRecoveredSessionForParty(partyId)) ?? partyRevision;
    const lateJoin = await LateJoinFor({ hostAccountId: realm.hostAccountId, huntId: Context.huntId, privateMatch: Context.privateMatch,
        gauntletLevel: Context.gauntletLevel });
    const started = await deps.createRealmHunt(Context, {
        gameMode: Context.gameMode,
        huntId: Context.huntId,
        partyId,
        partyRevision: revision,
        members: huntMembers,
        realmId: realm.realmId,
        hostAccountId: realm.hostAccountId,
        ...(lateJoin !== undefined ? { lateJoin } : {})
    });
    if (!started.created) return Refuse(Context, huntMembers, started.reason);
    await MoveFollowersIn(realm, followed.filter((accountId) => huntMembers.includes(accountId)));
    return { handled: true, result: true };
}

async function RouteRealmRequestChecked(Context: HuntRouteContext, presence: { realmId: string }, deps: RealmRouteDeps,
    setMembers: (members: string[]) => void): Promise<HuntRouteOutcome> {
    const requester = Context.playerId;
    const realms = GetRealmsPort();
    const realm = await realms.findRealm(presence.realmId);
    if (realm == undefined) throw new LauncherApiError("REALM_NOT_FOUND", "This realm no longer exists.");
    if (await realms.isBanned(realm.realmId, requester)) throw new LauncherApiError("REALM_BANNED", "You cannot join this realm.");
    // [2026-10-16] A SOLO realm takes nobody but its host: a member already inside cannot start a hunt or move to Training there.
    if (realm.joinPolicy === "SOLO" && requester !== realm.hostAccountId) {
        throw new LauncherApiError("REALM_SOLO", "This realm is in solo mode: its host is playing alone right now.");
    }
    if (!(await realms.isMember(realm.realmId, requester))) throw new LauncherApiError("REALM_NOT_MEMBER", "You are not a member of this realm.");
    // [2026-10-23] The realm's hub and hunts run its host's channel files (a test-channel host runs the test build): a player on the
    // other channel is refused at once instead of waiting minutes for an entry its launcher cannot join (PartyInRealm).
    if (requester !== realm.hostAccountId && P2PRuntimeChannelForAccount(requester) !== P2PRuntimeChannelForAccount(realm.hostAccountId)) {
        throw new LauncherApiError("REALM_CHANNEL_MISMATCH", "This realm's host plays another game build right now.");
    }
    await RequireRealmHosting();
    const kind: RealmRequestClass = ClassifyRealmRequest(Context.gameMode, Context.huntId);
    // [2026-10-21] A hunt or Training takes the party's members from other realms along; a Ramsgate request only those here.
    const { members, followed } = await PartyInRealm(Context, realm, kind !== "RAMSGATE");
    setMembers(members);
    if (kind === "HUNT") return RouteRealmHunt(Context, realm, members, deps, followed);
    return RouteRealmHub(Context, realm, members, kind, followed);
}

/**
 * The route of one request by a member whose presence is bound to a realm (RouteP2PHunt calls this first, and only when realm
 * hosting is on). Always handled: a refusal cancels the requester's (and the in-realm party's) travel with a REALM_* reason and
 * never falls back to a dedicated server.
 */
export async function RouteRealmRequest(Context: HuntRouteContext, presence: { realmId: string }, deps: RealmRouteDeps): Promise<HuntRouteOutcome> {
    let members = [Context.playerId];
    try {
        return await RouteRealmRequestChecked(Context, presence, deps, (placed) => { members = placed; });
    } catch (error) {
        const reason = error instanceof LauncherApiError ? error.code : "REALM_UNAVAILABLE";
        if (!(error instanceof LauncherApiError)) logger.error(`[RealmRoute] request of ${Context.playerId} failed: ${error}`);
        logger.warn({ event: "realm_route_refused", realmId: presence.realmId, huntId: Context.huntId, reason },
            `[RealmRoute] request of ${Context.playerId} for ${Context.huntId} refused reason=${reason}`);
        return Refuse(Context, members, reason);
    }
}
