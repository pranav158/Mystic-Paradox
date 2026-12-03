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
import { P2PControlMessageRecord, P2PHostCapabilityRecord, P2PHuntSessionRecord } from "../persistence";
import { CreateHubKit, FRIEND, HOST, HubKit, InstallHubTestEnvironment, MEMBER, REALM_ID, STRANGER } from "../realm/realmHubTestKit";
import { HashHostCapabilitySecret } from "../security/hostCapabilities";
import { DeriveIcePeerId } from "../security/transportPeerIds";
import { ConsumeAdmissionTicket, MarkHostReady } from "./p2pAdmission";
import { NoteHubReturn, RenewHostLease, RespondToHostOffer } from "./p2pHostLifecycle";
import { CreateHostBootstrap, CreateJoinBootstrap, MarkLocalRouteReady } from "./p2pLauncher";
import { P2PCandidateStatus, P2PPartyHuntRoster, P2PPartyInstance, RouteP2PHunt } from "./p2pMatchmaking";
import { ListHubPeers } from "./realmHubAdmission";
import { ActiveJoiners, ResolveIceRole } from "../security/iceSessionRules";
import {
    DetachedOpenHuntKey, FindOpenHunt, HoldsSeat, IsJoinable, IsLateJoinKind, KeepsOpenHuntForOthers, LateJoinMaxPlayers,
    OpenHuntMaxPlayers, PickOpenHunt, SeatsTaken, SetHostDoorCheckForTest, SetLateJoinHostCheckForTest
} from "./openHunts";

/*
 * [2026-11-09 open hunts] Joining a realm hunt while it runs: the pure rules (kinds, caps, which hunt a request joins) and the flows on the
 * in-memory repositories (a public island hunt joined by another party, a private one joined only by its own party's late member, the
 * switch off, a full hunt).
 */

const ISLAND = "ShatteredIsles_IslandB";
const SAVED = ["P2P_OPEN_HUNTS", "P2P_OPEN_HUNT_MAX_PLAYERS"] as const;
let restoreEnvironment: () => void;
const saved = new Map<string, string | undefined>();
before(() => {
    restoreEnvironment = InstallHubTestEnvironment();
    for (const name of SAVED) saved.set(name, process.env[name]);
});
after(() => {
    restoreEnvironment();
    for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
    SetLateJoinHostCheckForTest(undefined);
    SetHostDoorCheckForTest(undefined);
});
afterEach(() => {
    delete process.env.P2P_OPEN_HUNTS;
    delete process.env.P2P_OPEN_HUNT_MAX_PLAYERS;
    SetLateJoinHostCheckForTest(undefined);
    SetHostDoorCheckForTest(undefined);
});

function OpenHuntsOn(maxPlayers?: number): void {
    process.env.P2P_OPEN_HUNTS = "on";
    if (maxPlayers !== undefined) process.env.P2P_OPEN_HUNT_MAX_PLAYERS = String(maxPlayers);
    SetLateJoinHostCheckForTest(async () => true);
    // Hosts keep no loopback door unless a test says so (launcher 0.1.106+).
    SetHostDoorCheckForTest(async () => false);
}

async function WithKit(body: (kit: HubKit) => Promise<void>): Promise<void> {
    const kit = CreateHubKit();
    try { await body(kit); } finally { kit.dispose(); }
}

function Messages(kit: HubKit, accountId: string, messageType: string): P2PControlMessageRecord[] {
    return kit.hunts.controlMessages.filter((message) => message.accountId === accountId && message.messageType === messageType);
}

function Context(playerId: string, candidates: Map<string, MatchmakingResult>, overrides: Partial<HuntRouteContext> = {}): HuntRouteContext {
    return {
        gameMode: "ISLAND", huntId: ISLAND, playerId, isHub: false,
        setCandidate: (accountId, result) => { candidates.set(accountId, result); },
        cancel: () => true,
        ...overrides
    };
}

/** A party's request in the realm (the requester first), public unless `privateMatch` says otherwise; island B unless `huntId` says. */
async function Request(kit: HubKit, partyId: string, members: string[],
    options: { privateMatch?: boolean; revision?: number; huntId?: string } = {}) {
    if (!kit.parties.has(partyId)) kit.addParty(partyId, members);
    for (const member of members) {
        kit.linkAccount(member);
        kit.realms.bindPresence(member, REALM_ID);
    }
    const candidates = new Map<string, MatchmakingResult>();
    const party = kit.parties.get(partyId)!;
    const outcome = await RouteP2PHunt(Context(members[0], candidates, {
        partyId, partyMembers: members, partyRevision: options.revision ?? party.revision, privateMatch: options.privateMatch ?? false,
        ...(options.huntId !== undefined ? { huntId: options.huntId } : {})
    }));
    return { outcome, candidates };
}

function HuntOf(kit: HubKit, partyId: string): P2PHuntSessionRecord | undefined {
    return [...kit.hunts.hunts.values()].find((hunt) => hunt.realmId === REALM_ID && hunt.partyId === partyId && hunt.sessionKind == undefined);
}

/** The realm's host starts the hunt's server and the first member's join takes it to RUNNING (the host does not play it). */
async function RunHunt(kit: HubKit, hunt: P2PHuntSessionRecord, firstMember: string) {
    await RespondToHostOffer(HOST, hunt.hostOfferId!, { accept: true });
    const bootstrap = await CreateHostBootstrap(HOST, hunt.sessionId);
    const capability = (await kit.hunts.findHostCapabilityByDigest(HashHostCapabilitySecret(bootstrap.capability)))!;
    await MarkHostReady({ sessionId: hunt.sessionId, lobbyId: undefined, transport: "ICE", virtualPort: bootstrap.virtualPort,
        bridgeInstanceId: bootstrap.bridgeInstanceId, capability });
    await Join(hunt.sessionId, firstMember, bootstrap.bridgeInstanceId, capability);
    assert.equal(kit.hunts.hunts.get(hunt.sessionId)?.state, "RUNNING");
    return { bootstrap, capability };
}

async function Join(sessionId: string, accountId: string, bridgeInstanceId: string, capability: P2PHostCapabilityRecord) {
    const join = await CreateJoinBootstrap(accountId, sessionId);
    await ConsumeAdmissionTicket({
        sessionId, ticket: join.ticket, authenticatedSteamId: DeriveIcePeerId(accountId), bridgeInstanceId,
        connectionHandle: `handle-${accountId.slice(0, 6)}`, requestId: crypto.randomUUID(), capability
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------------------------------------------

test("seat caps: 12 by default, the env cap 2-12, Island A always 4 (its matchmaker row)", () => {
    assert.equal(OpenHuntMaxPlayers({}), 12);
    assert.equal(OpenHuntMaxPlayers({ P2P_OPEN_HUNT_MAX_PLAYERS: "6" }), 6);
    assert.equal(OpenHuntMaxPlayers({ P2P_OPEN_HUNT_MAX_PLAYERS: "40" }), 12, "above the game's 12: the default");
    assert.equal(OpenHuntMaxPlayers({ P2P_OPEN_HUNT_MAX_PLAYERS: "1" }), 12);
    assert.equal(LateJoinMaxPlayers("ShatteredIsles_IslandA", {}), 4);
    assert.equal(LateJoinMaxPlayers("ShatteredIsles_IslandB", { P2P_OPEN_HUNT_MAX_PLAYERS: "8" }), 8);
});

function Hunt(overrides: Partial<P2PHuntSessionRecord>): P2PHuntSessionRecord {
    const now = Date.now();
    return {
        sessionId: crypto.randomUUID(), activePartyKey: "party-x", generation: 1, state: "RUNNING", stateVersion: 3, partyId: "party-x",
        partyRevision: 2, huntDefinitionId: ISLAND, gameMode: "ISLAND", build: 1, bridgeProtocol: 1, virtualPort: 1, hostAccountId: HOST,
        hostSteamId: "host-peer", bridgeInstanceId: "b".repeat(32), roster: [], createdAt: new Date(now - 60_000).toISOString(),
        expiresAt: new Date(now + 60 * 60_000).toISOString(), realmId: REALM_ID, lateJoin: { maxPlayers: 12, open: true },
        ...overrides
    } as P2PHuntSessionRecord;
}

const Entry = (accountId: string, extra: Record<string, unknown> = {}) =>
    ({ accountId, steamId: `peer-${accountId}`, candidateId: crypto.randomUUID(), reconnectEpoch: 0, admissionState: "ADMITTED", ...extra }) as
    P2PHuntSessionRecord["roster"][number];

test("which public hunt a request joins: same island, open, joinable, a seat for every member; the fullest first, then the oldest", () => {
    const now = Date.now();
    const small = Hunt({ roster: [Entry("a")], createdAt: new Date(now - 10_000).toISOString() });
    const full = Hunt({ roster: [Entry("b"), Entry("c")], lateJoin: { maxPlayers: 2, open: true } });
    const busy = Hunt({ roster: [Entry("d"), Entry("e"), Entry("f")] });
    const privateHunt = Hunt({ roster: [Entry("g"), Entry("h"), Entry("i"), Entry("j")], lateJoin: { maxPlayers: 12, open: false } });
    const otherIsland = Hunt({ huntDefinitionId: "ShatteredIsles_IslandC", roster: [Entry("k"), Entry("l"), Entry("m"), Entry("n")] });
    const ending = Hunt({ expiresAt: new Date(now + 5 * 60_000).toISOString(), roster: [Entry("s"), Entry("t"), Entry("u"), Entry("v")] });
    const finished = Hunt({ guardEncounterState: "COMPLETION_REQUESTED", roster: [Entry("w"), Entry("x"), Entry("y"), Entry("z")] } as never);
    const draining = Hunt({ state: "DRAINING", roster: [Entry("aa"), Entry("ab"), Entry("ac"), Entry("ad")] });
    const hunts = [small, full, busy, privateHunt, otherIsland, ending, finished, draining];
    assert.equal(PickOpenHunt(hunts, { huntId: ISLAND, members: ["me"] }, now)?.sessionId, busy.sessionId, "the fullest one with room");
    assert.equal(PickOpenHunt(hunts, { huntId: ISLAND, members: ["me"], partyId: "party-x" }, now), undefined, "never the party's own");
    assert.equal(PickOpenHunt([small], { huntId: ISLAND, members: Array.from({ length: 12 }, (_, i) => `m${i}`) }, now), undefined,
        "no seat for the whole party");
    const left = Hunt({ roster: [Entry("a"), Entry("gone", { returnedToHubAt: new Date(now).toISOString() })] });
    assert.equal(SeatsTaken(left), 1, "a player who returned to the hub frees its seat");
    assert.equal(IsJoinable(Hunt({ state: "HOST_SELECTING" }), now), true, "a forming public hunt is joined too (its start takes the joiner)");
    assert.equal(IsJoinable(Hunt({ lateJoin: undefined }), now), false);
    const kicked = Hunt({ roster: [Entry("a"), Entry("me", { removedAt: new Date(now).toISOString() })] });
    assert.equal(PickOpenHunt([kicked], { huntId: ISLAND, members: ["me"] }, now), undefined, "a player kicked from it never rejoins");
    // [2026-11-09 evening] A hunt the party started and left (detached: its own key) is open to that party like to anyone.
    const detached = Hunt({ activePartyKey: "open-hunt:x", roster: [Entry("a")] });
    assert.equal(PickOpenHunt([detached], { huntId: ISLAND, members: ["me"], partyId: "party-x" }, now)?.sessionId, detached.sessionId,
        "the starter may come back to the hunt it left");
});

test("a public hunt is kept for others when its party leaves: open, server up, not finished, someone else holding a seat", () => {
    const now = Date.now();
    const shared = Hunt({ roster: [Entry("starter"), Entry("joiner")] });
    assert.equal(KeepsOpenHuntForOthers(shared, ["starter"], now), true);
    assert.equal(KeepsOpenHuntForOthers(Hunt({ roster: [Entry("starter")] }), ["starter"], now), false, "nobody else in it: drained as before");
    assert.equal(KeepsOpenHuntForOthers(Hunt({ roster: [Entry("starter"), Entry("joiner", { returnedToHubAt: new Date(now).toISOString() })] }),
        ["starter"], now), false, "the other player left too");
    assert.equal(KeepsOpenHuntForOthers(Hunt({ roster: [Entry("starter"), Entry("friend")] }), ["starter", "friend"], now), false,
        "the whole party leaves together");
    assert.equal(KeepsOpenHuntForOthers(Hunt({ lateJoin: { maxPlayers: 4, open: false }, roster: [Entry("starter"), Entry("joiner")] }),
        ["starter"], now), false, "a private hunt is drained as before");
    assert.equal(KeepsOpenHuntForOthers(Hunt({ state: "STARTING", roster: [Entry("starter"), Entry("joiner")] }), ["starter"], now), false,
        "its server is not up yet");
    assert.equal(KeepsOpenHuntForOthers(Hunt({ guardEncounterState: "COMPLETION_REQUESTED", roster: [Entry("starter"), Entry("joiner")] } as never),
        ["starter"], now), false, "a finished hunt");
    assert.equal(KeepsOpenHuntForOthers(Hunt({ leaseExpiresAt: new Date(now - 1000).toISOString(), roster: [Entry("starter"), Entry("joiner")] }),
        ["starter"], now), false, "its host's lease lapsed");
    assert.equal(DetachedOpenHuntKey("abc"), "open-hunt:abc");
});

// ---------------------------------------------------------------------------------------------------------------
// Flows
// ---------------------------------------------------------------------------------------------------------------

test("a private island hunt takes only its own party's late member; another party's public request starts its own hunt", async () => {
    OpenHuntsOn();
    await WithKit(async (kit) => {
        await Request(kit, "party-p", [MEMBER], { privateMatch: true });
        const hunt = HuntOf(kit, "party-p")!;
        assert.deepEqual(hunt.lateJoin, { maxPlayers: 4, open: false }, "a private hunt keeps a party's 4 seats");
        await RunHunt(kit, hunt, MEMBER);

        await Request(kit, "party-q", [FRIEND]);
        assert.ok(HuntOf(kit, "party-q"), "a stranger's public request makes its own hunt");
        assert.equal(kit.hunts.hunts.get(hunt.sessionId)!.roster.some((row) => row.accountId === FRIEND), false);
    });
});

test("a party's late member joins the party's running hunt instead of being refused (ROSTER_FROZEN)", async () => {
    OpenHuntsOn();
    await WithKit(async (kit) => {
        await Request(kit, "party-late", [MEMBER], { privateMatch: true });
        const hunt = HuntOf(kit, "party-late")!;
        await RunHunt(kit, hunt, MEMBER);
        // FRIEND joins the party after the start, then asks for the same island.
        const party = kit.parties.get("party-late")!;
        party.members.push(FRIEND);
        const { outcome, candidates } = await Request(kit, "party-late", [FRIEND, MEMBER], { privateMatch: true, revision: party.revision });
        assert.deepEqual(outcome, { handled: true, result: true });
        const running = kit.hunts.hunts.get(hunt.sessionId)!;
        assert.equal(running.state, "RUNNING", "the party's hunt keeps running");
        assert.equal(running.roster.find((row) => row.accountId === FRIEND)?.admissionState, "PENDING");
        assert.equal(candidates.get(FRIEND)?.GameSessionId, hunt.sessionId);
        assert.equal(Messages(kit, FRIEND, "JOIN_RENDEZVOUS").length, 1);
    });
});

test("open hunts off: a realm hunt keeps a fixed roster (no lateJoin, 4 peers at most) and a second party starts its own", async () => {
    await WithKit(async (kit) => {
        await Request(kit, "party-off", [MEMBER]);
        const hunt = HuntOf(kit, "party-off")!;
        assert.equal(hunt.lateJoin, undefined);
        const { bootstrap } = await RunHunt(kit, hunt, MEMBER);
        assert.equal(bootstrap.maximumPeers, 1);
        assert.equal((bootstrap as { lateJoin?: unknown }).lateJoin, undefined);
        await Request(kit, "party-off-2", [FRIEND]);
        assert.ok(HuntOf(kit, "party-off-2"));
    });
});

test("a host whose launcher or runtime cannot take late joiners gets a fixed-roster hunt even with open hunts on", async () => {
    process.env.P2P_OPEN_HUNTS = "on";
    SetLateJoinHostCheckForTest(async () => false);
    await WithKit(async (kit) => {
        await Request(kit, "party-old", [MEMBER]);
        assert.equal(HuntOf(kit, "party-old")?.lateJoin, undefined);
    });
});

test("a full public hunt is not joined: the next public request starts its own", async () => {
    OpenHuntsOn(2);
    await WithKit(async (kit) => {
        await Request(kit, "party-f1", [MEMBER]);
        const hunt = HuntOf(kit, "party-f1")!;
        assert.equal(hunt.lateJoin?.maxPlayers, 2);
        await RunHunt(kit, hunt, MEMBER);
        await Request(kit, "party-f2", [FRIEND]);
        assert.equal(HuntOf(kit, "party-f2"), undefined, "FRIEND took the second seat");
        assert.equal(SeatsTaken(kit.hunts.hunts.get(hunt.sessionId)!), 2);
        assert.equal(await FindOpenHunt({ realmId: REALM_ID, hostAccountId: HOST, huntId: ISLAND, members: ["third-account-0001"] }),
            undefined, "a full hunt is never picked");
    });
});

test("the host of a hunt that takes late joiners may report more than 4 admitted peers in its lease, up to its seats; a fixed hunt may not", async () => {
    OpenHuntsOn(6);
    await WithKit(async (kit) => {
        await Request(kit, "party-lease", [MEMBER]);
        const open = HuntOf(kit, "party-lease")!;
        const { capability } = await RunHunt(kit, open, MEMBER);
        const beat = (count: number, sequence: number) => ({ leaseSequence: sequence, bridgeAlive: true, serverReady: true,
            admittedPeerCount: count, queuePressure: 0 });
        await RenewHostLease(capability, beat(6, 1));
        await assert.rejects(RenewHostLease(capability, beat(7, 2)), /malformed/, "more than its seats");
    });
    delete process.env.P2P_OPEN_HUNTS;
    await WithKit(async (kit) => {
        await Request(kit, "party-fixed", [MEMBER]);
        const fixed = HuntOf(kit, "party-fixed")!;
        const { capability } = await RunHunt(kit, fixed, MEMBER);
        await assert.rejects(RenewHostLease(capability, { leaseSequence: 1, bridgeAlive: true, serverReady: true, admittedPeerCount: 5,
            queuePressure: 0 }), /malformed/);
    });
});

// [2026-11-09 review] The host's 5 s peer sync re-read a kicked joiner and linked it again: a removed member is in no peer list and has no ICE role.
test("a joiner removed by a realm kick leaves the host's peer list and loses its ICE role, so the host's sync does not link it again", async () => {
    OpenHuntsOn();
    await WithKit(async (kit) => {
        await Request(kit, "party-k1", [MEMBER]);
        const hunt = HuntOf(kit, "party-k1")!;
        const { bootstrap, capability } = await RunHunt(kit, hunt, MEMBER);
        await Request(kit, "party-k2", [FRIEND]);
        await Join(hunt.sessionId, FRIEND, bootstrap.bridgeInstanceId, capability);
        await kit.hunts.markParticipantRemoved({ sessionId: hunt.sessionId, generation: 1, accountId: FRIEND, removedAt: new Date().toISOString() });
        const running = kit.hunts.hunts.get(hunt.sessionId)!;
        assert.deepEqual(ActiveJoiners(running), [MEMBER]);
        assert.equal(ResolveIceRole(running, FRIEND), undefined);
        assert.equal(ResolveIceRole(running, MEMBER), "JOIN");
        const peers = await ListHubPeers(HOST, hunt.sessionId, { generation: running.generation });
        assert.deepEqual(peers.peers.map((peer) => peer.accountId), [MEMBER]);
    });
});

/** The non-playing host's transport opens its loopback door: the host ticket is consumed at start, then the door's port is reported. */
async function OpenDoor(kit: HubKit, hunt: P2PHuntSessionRecord, bootstrap: Awaited<ReturnType<typeof CreateHostBootstrap>>,
    capability: P2PHostCapabilityRecord, port: number) {
    const ticket = (bootstrap as { hostTicket?: string }).hostTicket;
    assert.ok(ticket, "the host gets its ticket for the door");
    const consumed = await ConsumeAdmissionTicket({ sessionId: hunt.sessionId, ticket, authenticatedSteamId: hunt.hostSteamId,
        bridgeInstanceId: bootstrap.bridgeInstanceId, connectionHandle: "localhost", requestId: "host-local-1", capability });
    assert.equal(consumed.admitted, true);
    const answer = await MarkLocalRouteReady(HOST, hunt.sessionId, { generation: hunt.generation, bridgeInstanceId: bootstrap.bridgeInstanceId,
        localHost: "127.0.0.1", localPort: port, standby: true });
    assert.equal((answer as { standby?: boolean }).standby, true);
}

test("the realm host joins a public hunt its own PC runs without it through its loopback door (launcher 0.1.106+)", async () => {
    OpenHuntsOn();
    SetHostDoorCheckForTest(async () => true);
    await WithKit(async (kit) => {
        await Request(kit, "party-door", [MEMBER]);
        const hunt = HuntOf(kit, "party-door")!;
        assert.deepEqual(hunt.lateJoin, { maxPlayers: 12, open: true, hostDoor: true });
        const { bootstrap, capability } = await RunHunt(kit, hunt, MEMBER);
        const view = bootstrap as { hostParticipates?: boolean; hostLocalClient?: boolean; hostDoor?: boolean };
        assert.deepEqual([view.hostParticipates, view.hostLocalClient, view.hostDoor], [false, true, true]);
        assert.equal(bootstrap.maximumPeers, 12, "the host is no transport peer: every seat may be a joiner's");
        await OpenDoor(kit, hunt, bootstrap, capability, 51234);
        let running = kit.hunts.hunts.get(hunt.sessionId)!;
        assert.equal(running.state, "RUNNING");
        assert.equal(running.roster.some((row) => row.accountId === HOST), false, "opening the door seats nobody");
        assert.equal(running.hostLocalBridgePort, 51234);

        const { outcome, candidates } = await Request(kit, "party-hostself", [HOST]);
        assert.deepEqual(outcome, { handled: true, result: true });
        assert.equal(HuntOf(kit, "party-hostself"), undefined, "no hunt of its own");
        running = kit.hunts.hunts.get(hunt.sessionId)!;
        const row = running.roster.find((entry) => entry.accountId === HOST);
        assert.equal(row?.admissionState, "ADMITTED");
        assert.equal(row?.localBridgePort, 51234);
        assert.equal(SeatsTaken(running), 2, "the host takes a seat");
        assert.equal(Messages(kit, HOST, "JOIN_RENDEZVOUS").length, 0, "the host joins nothing: its game goes through the door");
        assert.deepEqual(ActiveJoiners(running), [MEMBER], "and it is no transport peer");
        const status = await P2PCandidateStatus(HOST, candidates.get(HOST)!);
        assert.deepEqual([status?.Ready, status?.Host, status?.Port], [true, "127.0.0.1", 51234], "its game is sent to the door at once");
    });
});

test("without an open door the realm host never joins a hunt its PC runs: it gets a hunt of its own", async () => {
    OpenHuntsOn();
    SetHostDoorCheckForTest(async () => false);
    await WithKit(async (kit) => {
        await Request(kit, "party-nodoor", [MEMBER]);
        const hunt = HuntOf(kit, "party-nodoor")!;
        assert.equal(hunt.lateJoin?.hostDoor, undefined);
        const { bootstrap } = await RunHunt(kit, hunt, MEMBER);
        assert.equal((bootstrap as { hostTicket?: string }).hostTicket, undefined, "no door: no host ticket, as before");
        await Request(kit, "party-nodoor-host", [HOST]);
        assert.ok(HuntOf(kit, "party-nodoor-host"), "a hunt of its own");
        assert.equal(kit.hunts.hunts.get(hunt.sessionId)!.roster.some((row) => row.accountId === HOST), false);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// [2026-11-09 evening, main] The party that started a public hunt moves on: the hunt stays open for the others
// ---------------------------------------------------------------------------------------------------------------

const ISLAND_C = "ShatteredIsles_IslandC";

test("the player who started a public hunt leaves it for another island: the hunt keeps running and stays open; the starter joins that island's running hunt", async () => {
    OpenHuntsOn();
    await WithKit(async (kit) => {
        kit.realms.members.add(`${REALM_ID}:${STRANGER}`);
        // MEMBER starts island B and FRIEND joins it; STRANGER starts island C.
        await Request(kit, "party-a", [MEMBER]);
        const islandB = HuntOf(kit, "party-a")!;
        const b = await RunHunt(kit, islandB, MEMBER);
        await Request(kit, "party-b", [FRIEND]);
        await Join(islandB.sessionId, FRIEND, b.bootstrap.bridgeInstanceId, b.capability);
        await Request(kit, "party-c", [STRANGER], { huntId: ISLAND_C });
        const islandC = HuntOf(kit, "party-c")!;
        await RunHunt(kit, islandC, STRANGER);

        // MEMBER leaves island B for island C (main, 9 Nov: a new island of its own every time, and island B closed to joiners).
        const { outcome, candidates } = await Request(kit, "party-a", [MEMBER], { huntId: ISLAND_C });
        assert.deepEqual(outcome, { handled: true, result: true });
        assert.equal([...kit.hunts.hunts.values()].filter((hunt) => hunt.partyId === "party-a").length, 1, "no island of its own");
        assert.equal(candidates.get(MEMBER)?.GameSessionId, islandC.sessionId, "it joins the running island C hunt");
        assert.ok(kit.hunts.hunts.get(islandC.sessionId)!.roster.some((row) => row.accountId === MEMBER && HoldsSeat(row)));
        const left = kit.hunts.hunts.get(islandB.sessionId)!;
        assert.equal(left.state, "RUNNING", "island B keeps running for FRIEND: not drained");
        assert.equal(left.activePartyKey, DetachedOpenHuntKey(islandB.sessionId), "its own key: party-a is free");
        assert.ok(left.roster.find((row) => row.accountId === MEMBER)?.returnedToHubAt, "MEMBER's seat is freed");
        assert.equal(SeatsTaken(left), 1);

        // A later public request for island B still joins it.
        const late = "late-account-0001";
        kit.realms.members.add(`${REALM_ID}:${late}`);
        await Request(kit, "party-late", [late]);
        assert.equal(HuntOf(kit, "party-late"), undefined, "no hunt of its own");
        assert.ok(kit.hunts.hunts.get(islandB.sessionId)!.roster.some((row) => row.accountId === late && HoldsSeat(row)));
        assert.equal(SeatsTaken(kit.hunts.hunts.get(islandB.sessionId)!), 2);
    });
});

test("a public hunt nobody else is in is drained as before when its starter asks for another island", async () => {
    OpenHuntsOn();
    await WithKit(async (kit) => {
        await Request(kit, "party-a", [MEMBER]);
        const hunt = HuntOf(kit, "party-a")!;
        await RunHunt(kit, hunt, MEMBER);
        await Request(kit, "party-a", [MEMBER], { huntId: ISLAND_C });
        const old = kit.hunts.hunts.get(hunt.sessionId)!;
        assert.equal(old.state, "DRAINING");
        assert.equal(old.activePartyKey, undefined);
        assert.ok([...kit.hunts.hunts.values()].some((row) => row.partyId === "party-a" && row.huntDefinitionId === ISLAND_C
            && row.state !== "DRAINING"), "an island C hunt of its own");
    });
});

// [2026-11-09 evening] Seen live: the realm host asked for an island a member had
// started seconds before, before its loopback door opened, and got a hunt of its own.
test("the realm host who asks for an island a member started seconds ago is seated at once and goes in when its loopback door opens", async () => {
    OpenHuntsOn();
    SetHostDoorCheckForTest(async () => true);
    await WithKit(async (kit) => {
        await Request(kit, "party-early", [MEMBER]);
        const hunt = HuntOf(kit, "party-early")!;
        assert.deepEqual(hunt.lateJoin, { maxPlayers: 12, open: true, hostDoor: true });

        // The host asks while the hunt is still forming: no door yet.
        const { outcome, candidates } = await Request(kit, "party-early-host", [HOST]);
        assert.deepEqual(outcome, { handled: true, result: true });
        assert.equal(HuntOf(kit, "party-early-host"), undefined, "no hunt of its own");
        let row = kit.hunts.hunts.get(hunt.sessionId)!.roster.find((entry) => entry.accountId === HOST);
        assert.equal(row?.admissionState, "ADMITTED");
        assert.equal(row?.localBridgePort, undefined, "the seat waits for the door");
        assert.equal((await P2PCandidateStatus(HOST, candidates.get(HOST)!))?.Ready, false, "its game waits");

        // The server starts: the member is told to join, the host is not (it joins nothing); the door opens with the host seated.
        const { bootstrap, capability } = await RunHunt(kit, hunt, MEMBER);
        const view = bootstrap as { hostParticipates?: boolean; hostDoor?: boolean };
        assert.deepEqual([view.hostParticipates, view.hostDoor], [false, true]);
        assert.equal(Messages(kit, HOST, "JOIN_RENDEZVOUS").length, 0);
        assert.equal(Messages(kit, MEMBER, "JOIN_RENDEZVOUS").length, 1);
        await OpenDoor(kit, hunt, bootstrap, capability, 51235);

        const running = kit.hunts.hunts.get(hunt.sessionId)!;
        row = running.roster.find((entry) => entry.accountId === HOST);
        assert.equal(row?.localBridgePort, 51235, "the door's report fills the waiting seat");
        assert.equal(running.hostLocalBridgePort, 51235);
        assert.deepEqual(ActiveJoiners(running), [MEMBER], "the host is no transport peer");
        assert.equal(SeatsTaken(running), 2);
        const status = await P2PCandidateStatus(HOST, candidates.get(HOST)!);
        assert.deepEqual([status?.Ready, status?.Host, status?.Port], [true, "127.0.0.1", 51235], "its game goes in through the door");
    });
});

// [2026-11-09 evening] Seen live: a party joined an island; POST /party showed
// every member QUEUED_FOR_START (no hunt), and three of them were back in Ramsgate ~70 s later.
test("a party that joins another party's running island keeps its party: POST /party shows that hunt; moving on frees its seats there", async () => {
    OpenHuntsOn();
    await WithKit(async (kit) => {
        kit.realms.members.add(`${REALM_ID}:${STRANGER}`);
        await Request(kit, "party-a", [MEMBER]);
        const hunt = HuntOf(kit, "party-a")!;
        await RunHunt(kit, hunt, MEMBER);

        const { candidates } = await Request(kit, "party-b", [FRIEND, STRANGER]);
        assert.equal(HuntOf(kit, "party-b"), undefined, "no hunt of its own");
        assert.equal(candidates.get(FRIEND)?.GameSessionId, hunt.sessionId);
        assert.equal(candidates.get(STRANGER)?.GameSessionId, hunt.sessionId, "the whole party is seated");
        const running = kit.hunts.hunts.get(hunt.sessionId)!;
        assert.deepEqual(running.roster.filter((row) => row.joinedPartyId === "party-b").map((row) => row.accountId).sort(),
            [FRIEND, STRANGER].sort());
        const view = await P2PPartyInstance("party-b");
        assert.deepEqual([view?.GameSessionId, view?.HuntId, view?.Ready], [hunt.sessionId, ISLAND, true], "the party's hunt");
        assert.deepEqual((await P2PPartyHuntRoster("party-b"))?.sort(), [FRIEND, STRANGER].sort());
        assert.equal((await P2PPartyInstance("party-a"))?.GameSessionId, hunt.sessionId, "the starting party's view is unchanged");
        assert.equal(running.roster.find((row) => row.accountId === MEMBER)?.joinedPartyId, undefined);

        // The party moves on to island C: its seats on island B are freed and island B keeps MEMBER.
        await Request(kit, "party-b", [FRIEND, STRANGER], { huntId: ISLAND_C });
        const after = kit.hunts.hunts.get(hunt.sessionId)!;
        assert.equal(after.state, "RUNNING");
        assert.equal(SeatsTaken(after), 1);
        assert.equal((await P2PPartyInstance("party-b"))?.HuntId, ISLAND_C, "the party's view follows it");
    });
});
