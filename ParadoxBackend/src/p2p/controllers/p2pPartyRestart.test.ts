/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import test, { after, afterEach, before } from "node:test";
import type { MatchmakingResult } from "../../controllers/matchmaking";
import type { HuntRouteContext } from "../../extensions/p2p";
import { P2PHostCapabilityRecord, P2PHuntParticipantRecord, P2PHuntSessionRecord } from "../persistence";
import { CreateHubKit, FRIEND, HOST, HubKit, InstallHubTestEnvironment, MEMBER, REALM_ID } from "../realm/realmHubTestKit";
import { ConsumeAdmissionTicket, MarkHostReady } from "./p2pAdmission";
import { CreateHostBootstrap, CreateJoinBootstrap, MarkJoinFailed, MarkLocalRouteReady } from "./p2pLauncher";
import {
    NotePartyRestart, P2PCandidateStatus, PARTY_RESTART_CANCEL_WINDOW_MS, PARTY_RESTART_POLL_RECENT_MS, PartyRestartIdle,
    PartyRestartIdleMs, ResetPartyRestartNoticesForTest, RouteP2PHunt
} from "./p2pMatchmaking";
import { RespondToHostOffer } from "./p2pHostLifecycle";
import { HashHostCapabilitySecret } from "../security/hostCapabilities";
import { DeriveIcePeerId } from "../security/transportPeerIds";

// [2026-11-01] A party's leader starts its hunt again while a member has not arrived, and a member's launcher cannot join (1 Nov,
// the member's game kept its first search and travelled 80 s after its route into the new hunt was ready).

let restoreEnvironment: () => void;
before(() => { restoreEnvironment = InstallHubTestEnvironment(); });
after(() => { restoreEnvironment(); });
afterEach(() => { ResetPartyRestartNoticesForTest(); });

async function WithKit(body: (kit: HubKit) => Promise<void>): Promise<void> {
    const kit = CreateHubKit();
    try { await body(kit); } finally { kit.dispose(); }
}

function Harness(playerId: string, overrides: Partial<HuntRouteContext> = {}) {
    const candidates = new Map<string, MatchmakingResult>();
    const context: HuntRouteContext = {
        gameMode: "ISLAND",
        huntId: "ShatteredIsles_IslandE",
        playerId,
        isHub: false,
        setCandidate: (accountId, result) => { candidates.set(accountId, result); },
        cancel: () => true,
        ...overrides
    };
    return { context, candidates };
}

/** A realm hunt of [MEMBER, FRIEND] (MEMBER asks), RUNNING with MEMBER admitted; FRIEND has its join ticket but no route yet. */
async function HuntWithFriendJoining(kit: HubKit, partyId: string) {
    const members = [MEMBER, FRIEND];
    kit.addParty(partyId, members);
    for (const member of members) {
        kit.linkAccount(member);
        kit.realms.bindPresence(member, REALM_ID);
    }
    const harness = Harness(MEMBER, { partyId, partyMembers: members, partyRevision: 1 });
    await RouteP2PHunt(harness.context);
    const hunt = [...kit.hunts.hunts.values()].find((entry) => entry.partyId === partyId)!;
    await RespondToHostOffer(HOST, hunt.hostOfferId!, { accept: true });
    const bootstrap = await CreateHostBootstrap(HOST, hunt.sessionId);
    const capability: P2PHostCapabilityRecord = (await kit.hunts.findHostCapabilityByDigest(HashHostCapabilitySecret(bootstrap.capability)))!;
    await MarkHostReady({ sessionId: hunt.sessionId, lobbyId: undefined, transport: "ICE", virtualPort: bootstrap.virtualPort,
        bridgeInstanceId: bootstrap.bridgeInstanceId, capability });
    const join = await CreateJoinBootstrap(MEMBER, hunt.sessionId);
    await ConsumeAdmissionTicket({
        sessionId: hunt.sessionId, ticket: join.ticket, authenticatedSteamId: DeriveIcePeerId(MEMBER), bridgeInstanceId: bootstrap.bridgeInstanceId,
        connectionHandle: "handle-member", requestId: crypto.randomUUID(), capability
    });
    await CreateJoinBootstrap(FRIEND, hunt.sessionId);
    return { hunt: kit.hunts.hunts.get(hunt.sessionId)!, harness, bootstrap };
}

/** MEMBER asks for the same island again (the leader restarts); returns the new hunt and the new candidates. */
async function Restart(kit: HubKit, partyId: string, oldSessionId: string) {
    const again = Harness(MEMBER, { partyId, partyMembers: [MEMBER, FRIEND], partyRevision: kit.parties.get(partyId)!.revision });
    assert.deepEqual(await RouteP2PHunt(again.context), { handled: true, result: true });
    const fresh = [...kit.hunts.hunts.values()].find((entry) => entry.partyId === partyId && entry.sessionId !== oldSessionId)!;
    return { fresh, again };
}

test("a member still asking about the old search reads it cancelled once after the leader's restart, then the new hunt", async () => {
    await WithKit(async (kit) => {
        const { hunt, harness } = await HuntWithFriendJoining(kit, "party-restart");
        const oldCandidate = harness.candidates.get(FRIEND)!;
        const waiting = await P2PCandidateStatus(FRIEND, oldCandidate);
        assert.equal(waiting?.Ready, false, "the member's route is not ready");
        assert.equal(waiting?.Canceled, undefined);

        const { fresh, again } = await Restart(kit, "party-restart", hunt.sessionId);
        assert.equal(kit.hunts.hunts.get(hunt.sessionId)?.state, "DRAINING", "the old hunt drains (the requester had been admitted)");
        assert.equal(PartyRestartIdle(FRIEND), true, "the member reads the party as idle for a moment");
        assert.equal(PartyRestartIdle(MEMBER), false, "the requester does not");

        const newCandidate = again.candidates.get(FRIEND)!;
        assert.equal(newCandidate.GameSessionId, fresh.sessionId);
        const first = await P2PCandidateStatus(FRIEND, newCandidate);
        assert.equal(first?.Canceled, true);
        assert.equal(first?.StatusReason, "PARTY_HUNT_RESTARTED");
        assert.equal(first?.CandidateId, oldCandidate.CandidateId, "the old search is the one cancelled");
        const second = await P2PCandidateStatus(FRIEND, newCandidate);
        assert.equal(second?.Canceled, undefined, "once only: the new search goes on");
        assert.equal(second?.CandidateId, newCandidate.CandidateId);
    });
});

test("a member whose game stopped asking gets no cancel, only the idle party; nothing after the windows", async () => {
    await WithKit(async (kit) => {
        const { hunt, harness } = await HuntWithFriendJoining(kit, "party-quiet");
        void harness;
        const { again } = await Restart(kit, "party-quiet", hunt.sessionId);
        const status = await P2PCandidateStatus(FRIEND, again.candidates.get(FRIEND)!);
        assert.equal(status?.Canceled, undefined, "no status poll before the restart: no cancel");
        assert.equal(PartyRestartIdle(FRIEND), true);
        assert.equal(PartyRestartIdle(FRIEND, Date.now() + PartyRestartIdleMs()), false, "the idle view ends");
    });
});

function Record(sessionId: string, roster: Array<Partial<P2PHuntParticipantRecord> & { accountId: string }>): P2PHuntSessionRecord {
    return {
        sessionId,
        roster: roster.map((entry) => ({ steamId: `steam-${entry.accountId}`, candidateId: `candidate-${entry.accountId}-${sessionId}`,
            reconnectEpoch: 0, admissionState: "PENDING", ...entry }))
    } as unknown as P2PHuntSessionRecord;
}

test("only members who never arrived, are not the requester, are not removed and are in the new roster get a notice", () => {
    const now = Date.now();
    const old = Record("old", [
        { accountId: "leader", admissionState: "ADMITTED" },
        { accountId: "issued", admissionState: "ISSUED" },
        { accountId: "pending" },
        { accountId: "admitted", admissionState: "ADMITTED" },
        { accountId: "lost", admissionState: "LOST" },
        { accountId: "removed", admissionState: "ISSUED", removedAt: new Date(now).toISOString() },
        { accountId: "gone", admissionState: "ISSUED" }
    ]);
    const next = Record("new", ["leader", "issued", "pending", "admitted", "lost", "removed"].map((accountId) => ({ accountId })));
    const restart = NotePartyRestart(old, next, "leader", now);
    assert.deepEqual(restart.noticed, ["issued", "pending"]);
    assert.deepEqual(restart.cancelled, [], "no game asked about the old search");
    for (const accountId of ["leader", "admitted", "lost", "removed", "gone"]) assert.equal(PartyRestartIdle(accountId, now), false, accountId);
    assert.equal(PartyRestartIdle("issued", now), true);
});

test("the cancel window and the recent-poll rule hold their limits", () => {
    assert.ok(PARTY_RESTART_CANCEL_WINDOW_MS > PartyRestartIdleMs(), "the cancel outlives the idle view");
    assert.ok(PARTY_RESTART_POLL_RECENT_MS >= 10_000, "a game polling every 10 s still counts as asking");
});

test("a member whose launcher gave up joining reads the search as over, until a route of its own is ready", async () => {
    await WithKit(async (kit) => {
        const { hunt, harness, bootstrap } = await HuntWithFriendJoining(kit, "party-joinfail");
        const candidate = harness.candidates.get(FRIEND)!;
        assert.deepEqual(await MarkJoinFailed(FRIEND, hunt.sessionId, { generation: hunt.generation, attempts: 3, reason: "not connected after 30s" }),
            { recorded: true });
        assert.equal(kit.hunts.hunts.get(hunt.sessionId)!.roster.find((entry) => entry.accountId === FRIEND)?.joinFailureReason,
            "not_connected_after_30s");
        const over = await P2PCandidateStatus(FRIEND, candidate);
        assert.equal(over?.Canceled, true);
        assert.equal(over?.StatusReason, "P2P_JOIN_FAILED");

        await MarkLocalRouteReady(FRIEND, hunt.sessionId, { generation: hunt.generation, bridgeInstanceId: bootstrap.bridgeInstanceId,
            localHost: "127.0.0.1", localPort: 61000 });
        const released = await P2PCandidateStatus(FRIEND, candidate);
        assert.equal(released?.Canceled, undefined, "a later join that worked wins");
        assert.equal(released?.Ready, true);
    });
});

test("a join failure is not recorded for an admitted member, a stale generation or a malformed report", async () => {
    await WithKit(async (kit) => {
        const { hunt } = await HuntWithFriendJoining(kit, "party-joinfail-no");
        assert.deepEqual(await MarkJoinFailed(MEMBER, hunt.sessionId, { generation: hunt.generation, attempts: 1, reason: "x" }), { recorded: false },
            "MEMBER is admitted");
        assert.deepEqual(await MarkJoinFailed(FRIEND, hunt.sessionId, { generation: hunt.generation + 1, attempts: 1, reason: "x" }), { recorded: false });
        await assert.rejects(MarkJoinFailed(FRIEND, hunt.sessionId, { attempts: 1 }), /malformed/);
    });
});
