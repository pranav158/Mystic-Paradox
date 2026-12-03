/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import crypto from "node:crypto";
import type { HuntRouteContext } from "../../extensions/p2p";
import { logger } from "../../logger";
import { VersionAtLeast } from "../../security/launcherVersion";
import { GetApprovedRuntimeAttestation, RuntimeChannelForAccount } from "../../security/runtimeAuthorization";
import { GetOperationsPolicy } from "../../services/operationsPolicy";
import { GetRepositories } from "../../persistence";
import {
    GetP2PRepositories, P2PHostCapabilityRecord, P2PHuntParticipantRecord, P2PHuntSessionRecord, P2PHuntState, WithP2PTransaction
} from "../persistence";
import { LauncherApiError } from "../security/p2pErrors";
import { FenceP2PEmergencyStop } from "../services/p2pOperationsPolicy";
import { FrozenLoadoutOf } from "../services/frozenLoadout";
import { BeginDrainPartySession, SupersedePartySession } from "./p2pHostLifecycle";

// [2026-11-09 open hunts] Joining a realm hunt while it runs. As in the original game's Hunting Grounds:
//  - a PUBLIC island hunt (the client's privateMatch=false) is joined by anyone in the realm who starts the same hunt, up to 12 players;
//  - a PRIVATE one takes only late members of its own party ("only the Slayers in your current party", the original patch 1.5.5);
//  - joinable kinds: the normal hunting rounds of the regular islands (ShatteredIsles_IslandA-U) only: never
//    Trials, Escalations or the Gauntlet.
// A joiner is added to the hunt's roster (a new candidate, a frozen loadout), gets its JOIN_RENDEZVOUS once the host's server is up, and the
// host's launcher adds its transport link from the hunt's peer list (realmHubAdmission.ts ListLateJoinHuntPeers). The game itself scales each
// Behemoth by the players who hit it and credits loot to them; the runtime fills a joiner's empty PlayerHuntId ([HuntIdBackfill]).
// Off unless P2P_OPEN_HUNTS=on, and only for a host whose launcher and runtime take late joiners.

export interface LateJoinOption {
    /** Players the hunt's server holds, the host included when it plays. */
    maxPlayers: number;
    /** A public hunt: anyone in the realm may join. False: only late members of the hunt's own party. */
    open: boolean;
    /**
     * [2026-11-09] A public hunt whose host launcher (0.1.106+)
     * keeps its loopback door open when the host does not play it: the transport starts with the host's local bridge (its ticket checked
     * and consumed at start, nothing on the roster), the launcher reports the door's port (route-ready `standby`), and a later request of
     * the host for the same island seats it through that door (JoinLateHunt) instead of a hunt of its own.
     */
    hostDoor?: boolean;
}

/** The cap (12); the game's own table allows 12 per island (Island A: 4). */
export const OPEN_HUNT_MAX_PLAYERS_DEFAULT = 12;
const OPEN_HUNT_MAX_PLAYERS_LIMIT = 12;
/** A party's size: the seats of a private hunt (its own party only). */
const PARTY_MAX_PLAYERS = 4;
/** Island A's matchmaker row holds 4 players. */
const ISLAND_A = /^ShatteredIsles_IslandA$/;
/** No joiner is sent into a hunt that has less than this left of its session's life. */
export const JOIN_CLOSES_BEFORE_EXPIRY_MS = 10 * 60_000;
/** The hunt states a joiner can be added in: forming (it joins the start) or running (it joins mid-hunt). */
const JOINABLE_STATES: readonly P2PHuntState[] = ["HOST_SELECTING", "HOST_OFFERED", "STARTING", "HOST_READY", "ADMITTING", "RUNNING"];
/** States in which the host's server and transport exist: the host re-reads its peer list. */
const HOST_UP_STATES: readonly P2PHuntState[] = ["HOST_READY", "ADMITTING", "RUNNING"];
/** States in which the joiners were already told to join (MarkLocalRouteReady sends JOIN_RENDEZVOUS when the host's route is ready). */
const RENDEZVOUS_SENT_STATES: readonly P2PHuntState[] = ["ADMITTING", "RUNNING"];
const JOIN_ATTEMPTS = 3;
const CONTROL_MESSAGE_LIFETIME_MS = 10 * 60_000;

/** P2P_OPEN_HUNTS=on turns joining a running hunt on (default off). */
export function OpenHuntsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return (env.P2P_OPEN_HUNTS ?? "").trim().toLowerCase() === "on";
}

/** The seat cap of a public island hunt: P2P_OPEN_HUNT_MAX_PLAYERS (2-12), default 12. */
export function OpenHuntMaxPlayers(env: NodeJS.ProcessEnv = process.env): number {
    const value = Number((env.P2P_OPEN_HUNT_MAX_PLAYERS ?? "").trim());
    return Number.isInteger(value) && value >= 2 && value <= OPEN_HUNT_MAX_PLAYERS_LIMIT ? value : OPEN_HUNT_MAX_PLAYERS_DEFAULT;
}

/** The hunt ids of the regular islands (the Shattered Isles' hunting grounds). */
const REGULAR_ISLAND_HUNT = /^ShatteredIsles_Island([A-U])$/;

/**
 * A hunt kind players may join while it runs: a normal hunting round of a regular island, never a Gauntlet start (Escalations and
 * Trials are not regular islands). Pure.
 */
export function IsLateJoinKind(huntId: string, start: { gauntletLevel?: number } = {}): boolean {
    if (start.gauntletLevel !== undefined) return false;
    return typeof huntId === "string" && REGULAR_ISLAND_HUNT.test(huntId);
}

/** Players one such hunt holds: Island A 4 (its matchmaker row), the others the open-hunt cap. Pure. */
export function LateJoinMaxPlayers(huntId: string, env: NodeJS.ProcessEnv = process.env): number {
    return ISLAND_A.test(huntId) ? 4 : OpenHuntMaxPlayers(env);
}

/** The launcher and runtime versions that take late joiners (env overridable for the test server). */
function MinimumVersions(env: NodeJS.ProcessEnv): { launcher: string; runtime: string } {
    return {
        launcher: (env.P2P_LATE_JOIN_MIN_LAUNCHER ?? "").trim() || "0.1.105",
        // 0.2.330: the first runtime whose hunt servers take MYSTICPARADOX_MAX_PLAYERS (0.2.328 / 0.2.329 are other builds of 9 Nov).
        runtime: (env.P2P_LATE_JOIN_MIN_RUNTIME ?? "").trim() || "0.2.330"
    };
}

/**
 * Whether a realm host can take players while a hunt runs: its launcher syncs a hunt's peers (its latest host presence) and its runtime
 * gives a hunt server more than 4 slots (its channel's published runtime: the game ticket requires exactly that set). False when either
 * cannot be read: the hunt then keeps today's fixed roster.
 */
export async function HostTakesLateJoiners(hostAccountId: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
    if (HostCheckForTest != undefined) return HostCheckForTest(hostAccountId);
    const minimum = MinimumVersions(env);
    try {
        const presences = await GetP2PRepositories().p2pHunts.listHostPresences([hostAccountId], "1970-01-01T00:00:00.000Z");
        const launcher = presences.find((presence) => presence.accountId === hostAccountId)?.launcherVersion;
        if (launcher == undefined || !VersionAtLeast(launcher, minimum.launcher)) return false;
        return VersionAtLeast(GetApprovedRuntimeAttestation(RuntimeChannelForAccount(hostAccountId)).version, minimum.runtime);
    } catch (error) {
        logger.warn(`[OpenHunts] versions of host ${hostAccountId} not read; its hunts keep a fixed roster: ${error}`);
        return false;
    }
}

let HostCheckForTest: ((hostAccountId: string) => Promise<boolean>) | undefined;
let HostDoorCheckForTest: ((hostAccountId: string) => Promise<boolean>) | undefined;

/** Tests replace the host version check (the in-memory kit has no runtime feed); undefined restores it. */
export function SetLateJoinHostCheckForTest(check: ((hostAccountId: string) => Promise<boolean>) | undefined): void {
    HostCheckForTest = check;
}

/** Tests replace the host door check (launcher 0.1.106+); undefined restores it. */
export function SetHostDoorCheckForTest(check: ((hostAccountId: string) => Promise<boolean>) | undefined): void {
    HostDoorCheckForTest = check;
}

/**
 * [2026-11-09] Whether the host's launcher keeps its loopback door open on a public hunt it does not play (P2P_HOST_DOOR_MIN_LAUNCHER,
 * default 0.1.106). False when its version cannot be read: the host then gets a hunt of its own when it asks for that island.
 */
export async function HostOpensDoor(hostAccountId: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
    if (HostDoorCheckForTest != undefined) return HostDoorCheckForTest(hostAccountId);
    const minimum = (env.P2P_HOST_DOOR_MIN_LAUNCHER ?? "").trim() || "0.1.106";
    try {
        const presences = await GetP2PRepositories().p2pHunts.listHostPresences([hostAccountId], "1970-01-01T00:00:00.000Z");
        const launcher = presences.find((presence) => presence.accountId === hostAccountId)?.launcherVersion;
        return launcher != undefined && VersionAtLeast(launcher, minimum);
    } catch (error) {
        logger.warn(`[OpenHunts] launcher version of host ${hostAccountId} not read; no door on its hunts: ${error}`);
        return false;
    }
}

/** The late-join option a new realm hunt is created with, or undefined (today's fixed roster). */
export async function LateJoinFor(input: { hostAccountId: string; huntId: string; privateMatch?: boolean;
    gauntletLevel?: number }, env: NodeJS.ProcessEnv = process.env): Promise<LateJoinOption | undefined> {
    if (!OpenHuntsEnabled(env) || !IsLateJoinKind(input.huntId, input)) return undefined;
    if (!await HostTakesLateJoiners(input.hostAccountId, env)) return undefined;
    const open = input.privateMatch === false;
    // A private hunt takes only its own party's late members: a party's size (4), so its host keeps the transport's hunt role.
    if (!open) return { maxPlayers: PARTY_MAX_PLAYERS, open };
    // The door matters only when the host does not play the hunt (its bootstrap decides); asking costs one presence read.
    return { maxPlayers: LateJoinMaxPlayers(input.huntId, env), open, ...(await HostOpensDoor(input.hostAccountId, env) ? { hostDoor: true } : {}) };
}

/** [2026-11-09] A hunt its host does not play whose loopback door is open (its port reported): the host may be seated through it. Pure. */
export function HostDoorReady(hunt: P2PHuntSessionRecord): boolean {
    return HostDoorExpected(hunt) && hunt.hostLocalBridgePort != undefined;
}

/**
 * [2026-11-09 evening] A public hunt its host does not play that keeps a loopback door for it, open or
 * still to open: the host is seated at once. Its game waits until the door's port is known (the hunt's server reports it when it is up,
 * ~20 s after the start) and goes in through it. Before, the host was seated only once the door was open: a host that asked for the same
 * island in those first seconds got a hunt of its own (seen live). Pure.
 */
export function HostDoorExpected(hunt: P2PHuntSessionRecord): boolean {
    return hunt.hostParticipates === false && hunt.lateJoin?.open === true && hunt.lateJoin.hostDoor === true && hunt.sessionKind !== "REALM_HUB";
}

/** A roster entry that holds a seat: still in the hunt (not returned, removed or given up). Pure. */
export function HoldsSeat(entry: P2PHuntParticipantRecord): boolean {
    return entry.returnedToHubAt == undefined && entry.removedAt == undefined && entry.joinFailedAt == undefined;
}

/** Seats the hunt's players take (the host is on the roster when it plays). Pure. */
export function SeatsTaken(hunt: P2PHuntSessionRecord): number {
    return hunt.roster.filter(HoldsSeat).length;
}

/** Whether a joiner may still be added: a joinable state, not finished, and enough of its session's life left. Pure. */
export function IsJoinable(hunt: P2PHuntSessionRecord, nowMs: number): boolean {
    if (hunt.lateJoin == undefined || hunt.realmId == undefined || hunt.sessionKind === "REALM_HUB") return false;
    if (!JOINABLE_STATES.includes(hunt.state) || typeof hunt.activePartyKey !== "string") return false;
    if (hunt.guardEncounterState === "COMPLETION_REQUESTED" || hunt.guardEncounterState === "ABORTED") return false;
    return Date.parse(hunt.expiresAt) - nowMs > JOIN_CLOSES_BEFORE_EXPIRY_MS;
}

/**
 * The public hunt a request joins, or undefined (it creates its own): the realm's live hunts of the same kind that are open, joinable and
 * have a seat for every member, the hunt the requester's party still holds excluded (that one is the party's path). The fullest first, then
 * the oldest: players are put together rather than spread. A hunt the party started and left (DetachOpenHunt) is a candidate like any other:
 * its starter may come back to it. Pure over the list.
 */
export function PickOpenHunt(hunts: readonly P2PHuntSessionRecord[], input: { huntId: string; members: readonly string[];
    partyId?: string }, nowMs: number): P2PHuntSessionRecord | undefined {
    const candidates = hunts.filter((hunt) => hunt.lateJoin?.open === true && hunt.huntDefinitionId === input.huntId
        && hunt.gauntletLevel == undefined
        && (input.partyId == undefined || hunt.activePartyKey !== input.partyId)
        && IsJoinable(hunt, nowMs)
        // The realm host comes in only through its own loopback door (review 9 Nov: before, it was seated like a joiner of a hunt its
        // own PC runs, with no way in): without one it gets a hunt of its own. A door still opening is enough (HostDoorExpected).
        && (!input.members.includes(hunt.hostAccountId) || HostDoorExpected(hunt))
        && !input.members.some((member) => hunt.roster.some((entry) => entry.accountId === member && entry.removedAt != undefined))
        && SeatsTaken(hunt) + NewSeats(hunt, input.members) <= hunt.lateJoin.maxPlayers);
    return candidates.sort((a, b) => SeatsTaken(b) - SeatsTaken(a) || a.createdAt.localeCompare(b.createdAt))[0];
}

/** Seats these members would add: those not already holding one. Pure. */
export function NewSeats(hunt: P2PHuntSessionRecord, members: readonly string[]): number {
    return members.filter((member) => !hunt.roster.some((entry) => entry.accountId === member && HoldsSeat(entry))).length;
}

/** The realm's live public hunt for these members, or undefined. */
export async function FindOpenHunt(input: { realmId: string; hostAccountId: string; huntId: string; members: readonly string[];
    partyId?: string }): Promise<P2PHuntSessionRecord | undefined> {
    const hunts = await GetP2PRepositories().p2pHunts.listLiveRealmHunts(input.realmId, input.hostAccountId);
    return PickOpenHunt(hunts, input, Date.now());
}

/**
 * [2026-11-09 evening, main] The party key a public hunt keeps once the party that started it has moved on: unique per hunt, so the hunt
 * stays live (joinable, counted against its realm's servers, found for its players' hub returns) while the party is free for its next hunt.
 */
export function DetachedOpenHuntKey(sessionId: string): string {
    return `open-hunt:${sessionId}`;
}

/** States in which a public hunt's server is up and serves its players: it keeps running when the party that started it leaves. */
const DETACH_STATES: readonly P2PHuntState[] = ["HOST_READY", "ADMITTING", "RUNNING"];

/**
 * Whether a party's hunt is a public hunt that other players still hold seats in, so the party's next request detaches it instead of
 * draining or ending it: open, its server up, not finished, its lease not lapsed, and someone other than the leaving members in it. Pure.
 */
export function KeepsOpenHuntForOthers(hunt: P2PHuntSessionRecord, leaving: readonly string[], nowMs: number): boolean {
    if (hunt.lateJoin?.open !== true || hunt.realmId == undefined || hunt.sessionKind === "REALM_HUB") return false;
    if (!DETACH_STATES.includes(hunt.state)) return false;
    if (hunt.guardEncounterState === "COMPLETION_REQUESTED" || hunt.guardEncounterState === "ABORTED") return false;
    if (hunt.leaseExpiresAt != undefined && Date.parse(hunt.leaseExpiresAt) <= nowMs) return false;
    return hunt.roster.some((entry) => !leaving.includes(entry.accountId) && HoldsSeat(entry));
}

/**
 * [2026-11-09 evening, main] A party left a public hunt that other players still play (it asked for another hunt): the hunt keeps running and
 * keeps taking joiners. The leaving members' seats are freed, the hunt's party key becomes its own (DetachedOpenHuntKey) and the party is free.
 * Before, the party's next request drained the hunt like a private one: its server kept the players inside, but it admitted nobody new, so
 * every later public request for that island made a new hunt (seen live: islands closed while players were still in them).
 * Undefined when the hunt is not one to keep (the caller drains or ends it as before) or moved on concurrently.
 */
export async function DetachOpenHunt(existing: P2PHuntSessionRecord, leaving: readonly string[], requesterId: string,
    reason: string): Promise<{ record: P2PHuntSessionRecord; partyRevision?: number } | undefined> {
    for (let attempt = 1; attempt <= JOIN_ATTEMPTS; attempt++) {
        try {
            const detached = await WithP2PTransaction(async (repos, mongoSession) => {
                const hunt = await repos.p2pHunts.findHunt(existing.sessionId, mongoSession);
                const now = Date.now();
                if (hunt == undefined || hunt.generation !== existing.generation || hunt.activePartyKey !== existing.activePartyKey
                    || !KeepsOpenHuntForOthers(hunt, leaving, now)) return undefined;
                const nowIso = new Date(now).toISOString();
                const roster = hunt.roster.map((entry) => leaving.includes(entry.accountId) && HoldsSeat(entry)
                    ? { ...entry, returnedToHubAt: nowIso } : entry);
                const updated = await repos.p2pHunts.compareAndSetHunt({
                    sessionId: hunt.sessionId,
                    generation: hunt.generation,
                    expectedStates: [hunt.state],
                    expectedStateVersion: hunt.stateVersion,
                    set: { roster, activePartyKey: DetachedOpenHuntKey(hunt.sessionId) }
                }, mongoSession);
                if (updated == undefined) throw new RetryJoin();
                await repos.p2pHunts.appendHuntTransition({
                    sessionId: hunt.sessionId,
                    generation: hunt.generation,
                    fromState: hunt.state,
                    toState: updated.state,
                    stateVersion: updated.stateVersion,
                    reason: `OPEN_HUNT_DETACHED_${reason}`,
                    actorType: "PARTICIPANT",
                    actorAccountId: requesterId,
                    at: nowIso
                }, mongoSession);
                // The party is freed as a drain frees it.
                let partyRevision: number | undefined;
                const party = await repos.parties.findById(hunt.partyId, mongoSession);
                if (party != undefined) {
                    partyRevision = party.revision;
                    if (party.activeHuntSessionId === hunt.sessionId) {
                        const idle = await repos.parties.setActivity({
                            partyId: party.partyId,
                            expectedRevision: party.revision,
                            activity: "IDLE",
                            now: nowIso
                        }, mongoSession);
                        partyRevision = idle?.revision ?? partyRevision;
                    }
                }
                return { record: updated, partyRevision };
            });
            if (detached != undefined) {
                logger.info({ event: "open_hunt_detached", sessionId: detached.record.sessionId, realmId: detached.record.realmId,
                    huntId: detached.record.huntDefinitionId, partyId: detached.record.partyId, requester: requesterId, reason,
                    seats: SeatsTaken(detached.record) },
                `[OpenHunts] party ${detached.record.partyId} left ${detached.record.huntDefinitionId} ${detached.record.sessionId} (${reason}); `
                    + `it keeps running for its other players and stays open: ${SeatsTaken(detached.record)}/${detached.record.lateJoin?.maxPlayers} seats`);
            }
            return detached;
        } catch (error) {
            if (error instanceof RetryJoin && attempt < JOIN_ATTEMPTS) continue;
            if (error instanceof RetryJoin) return undefined;
            throw error;
        }
    }
    return undefined;
}

/**
 * [2026-11-09 evening, main] What a party's new request does with the hunt the party still holds once ClassifyExistingPartySession said DRAIN
 * or SUPERSEDE: a public hunt that others still play is detached (DetachOpenHunt); any other is drained or ended as before. Returns the
 * party's revision after the change (undefined: the caller keeps its own).
 */
export async function ReleasePartySession(existing: P2PHuntSessionRecord, disposition: { action: "DRAIN" | "SUPERSEDE"; reason: string },
    input: { partyId: string; huntId: string; requesterId: string; members: readonly string[] }): Promise<{ partyRevision?: number }> {
    const leaving = input.members.includes(input.requesterId) ? input.members : [input.requesterId, ...input.members];
    const detached = await DetachOpenHunt(existing, leaving, input.requesterId, disposition.reason);
    if (detached != undefined) return { partyRevision: detached.partyRevision };
    // [2026-10-15] A running Tier 0 hunt is drained, not fenced: its players keep their server until it ends (BeginDrainPartySession).
    const superseded = disposition.action === "DRAIN"
        ? await BeginDrainPartySession(existing, disposition.reason, input.requesterId)
        : await SupersedePartySession(existing, disposition.reason, input.requesterId);
    const outcome = superseded != undefined ? superseded.record.state : "already-moved-on";
    logger.info(disposition.action === "DRAIN"
        ? `[P2P] party ${input.partyId} request for ${input.huntId} drains session ${existing.sessionId} ` +
            `state=${existing.state} reason=${disposition.reason} outcome=${outcome}`
        : `[P2P] party ${input.partyId} request for ${input.huntId} supersedes session ${existing.sessionId} ` +
            `state=${existing.state} reason=${disposition.reason} ended=${outcome}`);
    if (superseded?.partyRevision != undefined) return { partyRevision: superseded.partyRevision };
    // The session moved on concurrently; the party's current revision.
    const party = await GetP2PRepositories().parties.findById(input.partyId);
    return { partyRevision: party?.revision };
}

/**
 * [2026-11-09 evening] A party that joined another party's running hunt asks for another island: its members leave that hunt, so their seats
 * are freed (else they counted against its 12 until its server stopped). A request for the same island (a late member catching up with its
 * party) changes nothing. The last players out drain the hunt as a hub return does. Errors are logged, never thrown: the request goes on.
 */
export async function LeaveJoinedHunt(input: { partyId: string; members: readonly string[]; requesterId: string; huntId: string }): Promise<void> {
    try {
        for (let attempt = 1; attempt <= JOIN_ATTEMPTS; attempt++) {
            const joined = await GetP2PRepositories().p2pHunts.findLiveHuntJoinedByParty(input.partyId);
            if (joined == undefined || joined.huntDefinitionId === input.huntId) return;
            const leaving = joined.roster.filter((entry) => entry.joinedPartyId === input.partyId && HoldsSeat(entry)
                && (input.members.includes(entry.accountId) || entry.accountId === input.requesterId)).map((entry) => entry.accountId);
            if (leaving.length === 0) return;
            const nowIso = new Date().toISOString();
            const roster = joined.roster.map((entry) => leaving.includes(entry.accountId) && HoldsSeat(entry) ? { ...entry, returnedToHubAt: nowIso } : entry);
            const updated = await GetP2PRepositories().p2pHunts.compareAndSetHunt({
                sessionId: joined.sessionId,
                generation: joined.generation,
                expectedStates: [joined.state],
                expectedStateVersion: joined.stateVersion,
                set: { roster }
            });
            if (updated == undefined) continue;   // a concurrent change (a join, a return): read again
            const left = SeatsTaken(updated);
            logger.info(`[OpenHunts] party ${input.partyId} left ${joined.huntDefinitionId} ${joined.sessionId} for ${input.huntId}: `
                + `${leaving.length} seat(s) freed, ${left} still in it`);
            if (left === 0 && updated.state === "RUNNING" && (updated.trustTier ?? 0) === 0) {
                await BeginDrainPartySession(updated, "PARTY_LEFT_JOINED_HUNT", input.requesterId, "PARTY_LEFT_JOINED_HUNT");
            }
            return;
        }
    } catch (error) {
        logger.warn(`[OpenHunts] party ${input.partyId}'s seats in its joined hunt not freed: ${error instanceof Error ? error.message : String(error)}`);
    }
}

export type LateJoinReason = "OPEN_HUNT" | "PARTY_LATE_MEMBER";
export type LateJoinOutcome = { joined: true; sessionId: string; added: string[] } | { joined: false; reason: string };

class RetryJoin extends Error {}

/**
 * Adds these members to a hunt that takes late joiners and points their games at it. A member already holding a seat keeps it (its
 * candidate is published again); a member that left (returned, gave up) gets a fresh entry; a member a realm kick or ban removed is
 * refused. Seats, links and the hunt's state are checked again inside the transaction; a concurrent change of the hunt is retried.
 */
export async function JoinLateHunt(Context: Pick<HuntRouteContext, "huntId" | "setCandidate" | "playerId">, target: P2PHuntSessionRecord,
    members: readonly string[], reason: LateJoinReason, partyId: string): Promise<LateJoinOutcome> {
    for (let attempt = 1; attempt <= JOIN_ATTEMPTS; attempt++) {
        let outcome: LateJoinOutcome | undefined;
        let joined: P2PHuntSessionRecord | undefined;
        let added: string[] = [];
        try {
            joined = await WithP2PTransaction(async (repos, mongoSession) => {
                if (!await FenceP2PEmergencyStop(mongoSession)) {
                    outcome = { joined: false, reason: "P2P_EMERGENCY_STOP" };
                    return undefined;
                }
                const hunt = await repos.p2pHunts.findHunt(target.sessionId, mongoSession);
                const now = Date.now();
                if (hunt == undefined || hunt.generation !== target.generation || !IsJoinable(hunt, now)) {
                    outcome = { joined: false, reason: "OPEN_HUNT_NOT_JOINABLE" };
                    return undefined;
                }
                if (members.some((member) => hunt.roster.some((entry) => entry.accountId === member && entry.removedAt != undefined))) {
                    outcome = { joined: false, reason: "OPEN_HUNT_MEMBER_REMOVED" };
                    return undefined;
                }
                const newcomers = members.filter((member) => !hunt.roster.some((entry) => entry.accountId === member && HoldsSeat(entry)));
                // The realm host is seated only through its loopback door, open or still opening (HostDoorExpected); otherwise it starts a
                // hunt of its own.
                if (newcomers.includes(hunt.hostAccountId) && !HostDoorExpected(hunt)) {
                    outcome = { joined: false, reason: "OPEN_HUNT_HOST_NO_DOOR" };
                    return undefined;
                }
                if (SeatsTaken(hunt) + newcomers.length > hunt.lateJoin!.maxPlayers) {
                    outcome = { joined: false, reason: "OPEN_HUNT_FULL" };
                    return undefined;
                }
                const links = await Promise.all(newcomers.map((accountId) => repos.p2pHunts.findSteamLink(accountId, mongoSession)));
                if (links.some((link) => link == undefined || link.status !== "VERIFIED")) {
                    outcome = { joined: false, reason: "P2P_STEAM_LINK_REQUIRED" };
                    return undefined;
                }
                const frozen = await Promise.all(newcomers.map((accountId) => FrozenLoadoutOf(repos, accountId, mongoSession)));
                const nowIso = new Date(now).toISOString();
                // The host through its door: admitted already (its transport consumed the host ticket at start) and routed to the door's
                // loopback port, so its game is sent there at once (P2PCandidateStatus). It is no transport peer (ActiveJoiners skips it).
                // [2026-11-09 evening] A door still opening: the seat waits without a route; the door's report fills it (MarkLocalRouteReady
                // standby) and the host's game goes in then.
                const entries: P2PHuntParticipantRecord[] = newcomers.map((accountId, index) => accountId === hunt.hostAccountId ? {
                    accountId,
                    steamId: links[index]!.steamId,
                    candidateId: crypto.randomUUID(),
                    reconnectEpoch: 0,
                    admissionState: "ADMITTED",
                    ...(hunt.hostLocalBridgePort != undefined ? {
                        localBridgeInstanceId: hunt.bridgeInstanceId,
                        localBridgePort: hunt.hostLocalBridgePort,
                        localBridgeReadyAt: nowIso
                    } : {})
                } : {
                    accountId,
                    steamId: links[index]!.steamId,
                    candidateId: crypto.randomUUID(),
                    reconnectEpoch: 0,
                    admissionState: "PENDING"
                });
                // [2026-11-09 evening] Each seat names the party it came with: POST /party
                // shows this hunt as that party's (P2PPartyInstance), so its members follow and stay together. A party's own late member
                // needs no mark (the hunt is still its party's); a party back in a hunt it started and left does (DetachOpenHunt).
                const marked = hunt.activePartyKey === partyId ? entries
                    : entries.map((entry) => ({ ...entry, joinedPartyId: partyId, joinedAt: nowIso }));
                const roster = [...hunt.roster.filter((entry) => !newcomers.includes(entry.accountId)), ...marked];
                const frozenLoadouts = [...(hunt.frozenLoadouts ?? []).filter((row) => !newcomers.includes(row.accountId)), ...frozen];
                const updated = await repos.p2pHunts.compareAndSetHunt({
                    sessionId: hunt.sessionId,
                    generation: hunt.generation,
                    expectedStates: [hunt.state],
                    expectedStateVersion: hunt.stateVersion,
                    set: { roster, frozenLoadouts }
                }, mongoSession);
                if (updated == undefined) throw new RetryJoin();
                const joiners = newcomers.filter((accountId) => accountId !== updated.hostAccountId);
                // Before ADMITTING the host's route-ready tells every roster member to join (MarkLocalRouteReady); after it, nobody else will.
                if (RENDEZVOUS_SENT_STATES.includes(updated.state)) {
                    for (const accountId of joiners) {
                        await repos.p2pHunts.enqueueControlMessage({
                            accountId,
                            messageType: "JOIN_RENDEZVOUS",
                            sessionId: updated.sessionId,
                            generation: updated.generation,
                            payload: { sessionId: updated.sessionId, generation: updated.generation, role: "JOIN" },
                            createdAt: nowIso,
                            expiresAt: new Date(Math.min(Date.parse(updated.expiresAt), now + CONTROL_MESSAGE_LIFETIME_MS)).toISOString()
                        }, mongoSession);
                    }
                }
                // The host's launcher re-reads the hunt's peers now instead of at its next periodic sync.
                if (joiners.length > 0 && HOST_UP_STATES.includes(updated.state)) {
                    await repos.p2pHunts.enqueueControlMessage({
                        accountId: updated.hostAccountId,
                        messageType: "REALM_PEER_EXPECTED",
                        sessionId: updated.sessionId,
                        generation: updated.generation,
                        payload: { sessionId: updated.sessionId, generation: updated.generation },
                        createdAt: nowIso,
                        expiresAt: new Date(now + CONTROL_MESSAGE_LIFETIME_MS).toISOString()
                    }, mongoSession);
                }
                added = newcomers;
                return updated;
            });
        } catch (error) {
            if (error instanceof RetryJoin && attempt < JOIN_ATTEMPTS) continue;
            if (error instanceof RetryJoin) return { joined: false, reason: "OPEN_HUNT_BUSY" };
            throw error;
        }
        if (joined == undefined) return outcome ?? { joined: false, reason: "OPEN_HUNT_NOT_JOINABLE" };
        for (const member of members) {
            const entry = joined.roster.find((row) => row.accountId === member);
            if (entry == undefined) continue;
            Context.setCandidate(member, {
                Ready: false,
                CandidateId: entry.candidateId,
                GameSessionId: joined.sessionId,
                HuntId: Context.huntId,
                Host: "",
                Port: 0,
                ReadyAt: 0
            });
        }
        logger.info({ event: "open_hunt_join", sessionId: joined.sessionId, realmId: joined.realmId, huntId: joined.huntDefinitionId,
            reason, requester: Context.playerId, added, seats: SeatsTaken(joined), maxPlayers: joined.lateJoin?.maxPlayers, state: joined.state },
        `[OpenHunts] ${added.length} player(s) joined ${joined.huntDefinitionId} ${joined.sessionId} (${reason}, state ${joined.state}): `
            + `${SeatsTaken(joined)}/${joined.lateJoin?.maxPlayers} seats`
            + (added.includes(joined.hostAccountId) ? (joined.hostLocalBridgePort != undefined
                ? `; the host through its loopback door (port ${joined.hostLocalBridgePort})`
                : "; the host through its loopback door once it opens") : ""));
        return { joined: true, sessionId: joined.sessionId, added };
    }
    return { joined: false, reason: "OPEN_HUNT_BUSY" };
}
