/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import test, { after, before } from "node:test";
import type { MatchmakingResult } from "../../controllers/matchmaking";
import type { HuntRouteContext } from "../../extensions/p2p";
import { GetP2PRepositories, P2PControlMessageRecord, P2PHuntSessionRecord } from "../persistence";
import {
    CreateHubKit, FRIEND, HOST, HubKit, InstallHubTestEnvironment, LOCAL_BRIDGE_PORT, MEMBER, REALM_ID, RunningHub, StartRunningHub, STRANGER
} from "../realm/realmHubTestKit";
import { ConsumeAdmissionTicket, IssueSelfAdmissionTicket, MarkHostReady } from "./p2pAdmission";
import { P2PCandidateStatus, P2PPartyHuntRoster, P2PPartyInstance, RestoreP2PCandidate, RouteP2PHunt } from "./p2pMatchmaking";
import { CreateHostBootstrap, CreateJoinBootstrap, MarkLocalRouteReady } from "./p2pLauncher";
import { EndRealmHub, HandleRealmEvent } from "./realmHubLifecycle";
import { HashHostCapabilitySecret } from "../security/hostCapabilities";
import { HuntRosterRowServed } from "../security/hubAuthorization";
import { DeriveIcePeerId } from "../security/transportPeerIds";
import { roomService } from "../../realtime/RoomService";
import { WithEnvironment } from "../huntManifest/huntTablesTestKit";
import { SetGrantedTestChannelAccounts } from "../../security/runtimeAuthorization";
import { EncryptionKeys } from "../../encryptionKeyStore";

// [2026-10-15] The dedicated route exists only with a DeployServer (DEPLOYSERVER_URL); the two official-route tests below need it.
const DEPLOYSERVER = "deployserver.invalid:8080";

/*
 * A realm member's matchmaking requests (RouteP2PHunt -> RouteRealmRequest) on the in-memory repositories: the Ramsgate and Training
 * hubs (placement, the host's own entry, membership, bans, offline, full, party filtering, the on-demand Training start), the realm
 * hunt's creation and refusals, and the candidate's status (SourceSessionId, the hub's own readiness).
 */

let restoreEnvironment: () => void;
before(() => { restoreEnvironment = InstallHubTestEnvironment(); });
after(() => { restoreEnvironment(); });

const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

async function WithKit(body: (kit: HubKit) => Promise<void>, options: Parameters<typeof CreateHubKit>[0] = {}): Promise<void> {
    const kit = CreateHubKit(options);
    try { await body(kit); } finally { kit.dispose(); }
}

interface Harness {
    context: HuntRouteContext;
    candidates: Map<string, MatchmakingResult>;
    cancels: Array<{ huntId: string; accountIds: string[]; reason: string }>;
}

/** A route context for one request; the candidates it sets and the cancellations it makes are recorded. */
function Harness(playerId: string, overrides: Partial<HuntRouteContext> = {}): Harness {
    const candidates = new Map<string, MatchmakingResult>();
    const cancels: Harness["cancels"] = [];
    const context: HuntRouteContext = {
        gameMode: "CITY",
        huntId: "ShatteredIsles_ReturnToRamsgate",
        playerId,
        isHub: true,
        setCandidate: (accountId, result) => { candidates.set(accountId, result); },
        cancel: (huntId, accountIds, reason) => {
            cancels.push({ huntId, accountIds: [...accountIds], reason });
            return true;
        },
        ...overrides
    };
    return { context, candidates, cancels };
}

function Messages(kit: HubKit, accountId: string, messageType: string): P2PControlMessageRecord[] {
    return kit.hunts.controlMessages.filter((message) => message.accountId === accountId && message.messageType === messageType);
}

/** A member's whole entry into a running hub, as the member's launcher drives it (presence row, join ticket, the host's consume). */
async function Admit(kit: HubKit, hub: RunningHub, accountId: string) {
    kit.linkAccount(accountId);
    await kit.presence.requestEntry({ sessionId: hub.sessionId, generation: hub.generation, realmId: REALM_ID, accountId,
        peerId: DeriveIcePeerId(accountId), candidateId: crypto.randomUUID(), now: iso(), expiresAt: iso(90_000) });
    const join = await CreateJoinBootstrap(accountId, hub.sessionId);
    await ConsumeAdmissionTicket({
        sessionId: hub.sessionId, ticket: join.ticket, authenticatedSteamId: DeriveIcePeerId(accountId),
        bridgeInstanceId: hub.bridgeInstanceId, connectionHandle: "handle-1", requestId: crypto.randomUUID(),
        capability: kit.hunts.capabilities.get(hub.capabilityId)!
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Ramsgate
// ---------------------------------------------------------------------------------------------------------------

test("Ramsgate: a member is placed in the running hub with a fresh entry, asked to join at once, and the host is told a peer is expected", async () => {
    await WithKit(async (kit) => {
        const hub = await StartRunningHub(kit);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        const h = Harness(MEMBER);

        assert.deepEqual(await RouteP2PHunt(h.context), { handled: true, result: true });
        assert.deepEqual(h.cancels, []);
        const candidate = h.candidates.get(MEMBER)!;
        assert.equal(candidate.Source, "REALM_HUB");
        assert.equal(candidate.SourceSessionId, hub.sessionId);
        assert.equal(candidate.GameSessionId, kit.realms.hubRoomId(REALM_ID, "RAMSGATE"));
        assert.equal(candidate.HuntId, "ShatteredIsles_ReturnToRamsgate");
        assert.equal(candidate.Ready, false);

        const row = await kit.presence.findPresence(hub.sessionId, MEMBER);
        assert.equal(row?.state, "PENDING");
        assert.equal(row?.candidateId, candidate.CandidateId);
        const joins = Messages(kit, MEMBER, "JOIN_RENDEZVOUS");
        assert.equal(joins.length, 1);
        assert.equal(joins[0].payload.entryId, candidate.CandidateId);
        assert.equal(joins[0].payload.sessionKind, "REALM_HUB");
        assert.equal(joins[0].payload.hubKind, "RAMSGATE");
        assert.equal(Messages(kit, HOST, "REALM_PEER_EXPECTED").length, 1);
    });
});

test("Ramsgate: the host's own request is ready at once on its loopback port, with no entry of its own", async () => {
    await WithKit(async (kit) => {
        const hub = await StartRunningHub(kit);
        kit.realms.bindPresence(HOST, REALM_ID);
        const h = Harness(HOST);

        assert.deepEqual(await RouteP2PHunt(h.context), { handled: true, result: true });
        const candidate = h.candidates.get(HOST)!;
        assert.equal(candidate.Ready, true);
        assert.equal(candidate.Host, "127.0.0.1");
        assert.equal(candidate.Port, LOCAL_BRIDGE_PORT);
        assert.equal(candidate.Source, "REALM_HUB");
        // The host's presence row is still its admitted one: no entry was requested for it, and no peer is expected.
        assert.equal((await kit.presence.findPresence(hub.sessionId, HOST))?.state, "ADMITTED");
        assert.equal(Messages(kit, HOST, "REALM_PEER_EXPECTED").length, 0);
    });
});

test("Ramsgate: party members who are not in the realm are left alone (neither placed nor cancelled)", async () => {
    await WithKit(async (kit) => {
        await StartRunningHub(kit);
        kit.addParty("party-ramsgate", [MEMBER, FRIEND, STRANGER]);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        kit.realms.bindPresence(FRIEND, REALM_ID);
        const h = Harness(MEMBER, { partyId: "party-ramsgate", partyMembers: [MEMBER, FRIEND, STRANGER], partyRevision: 1 });

        assert.deepEqual(await RouteP2PHunt(h.context), { handled: true, result: true });
        assert.ok(h.candidates.has(MEMBER));
        assert.ok(h.candidates.has(FRIEND));
        assert.equal(h.candidates.has(STRANGER), false);
        assert.deepEqual(h.cancels, []);
    });
});

test("[2026-10-23] Ramsgate: a party member still playing the party's realm hunt is placed with the first player back, and keeps that entry", async () => {
    await WithKit(async (kit) => {
        await StartRunningHub(kit);
        kit.addParty("party-escalation-return", [MEMBER, FRIEND]);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        kit.realms.bindPresence(FRIEND, REALM_ID);
        const now = new Date().toISOString();
        const hunt = {
            sessionId: "hunt-escalation", generation: 1, state: "RUNNING", activePartyKey: "party-escalation-return",
            partyId: "party-escalation-return", hostAccountId: MEMBER, createdAt: now, gameMode: "ISLAND",
            roster: [
                { accountId: MEMBER, admissionState: "ADMITTED", returnedToHubAt: now },
                { accountId: FRIEND, admissionState: "ADMITTED" }
            ]
        } as unknown as P2PHuntSessionRecord;
        await GetP2PRepositories().p2pHunts.createHunt(hunt);
        const first = Harness(MEMBER, { partyId: "party-escalation-return", partyMembers: [MEMBER, FRIEND], partyRevision: 1 });

        assert.deepEqual(await RouteP2PHunt(first.context), { handled: true, result: true });
        assert.ok(first.candidates.has(MEMBER));
        const placed = first.candidates.get(FRIEND);
        assert.ok(placed, "the member still in the hunt gets the party's return to follow");
        assert.equal(placed.Source, "REALM_HUB");
        assert.equal(placed.HuntId, "ShatteredIsles_ReturnToRamsgate");
        assert.deepEqual(first.cancels, []);
        assert.equal((await GetP2PRepositories().p2pHunts.findActiveHuntForParty("party-escalation-return"))?.gameMode, "ISLAND",
            "the party's hunt stays the party's instance (POST /party reads its game mode)");
    });
});

test("[2026-10-23] a realm whose host plays the other runtime channel refuses the requester at once (REALM_CHANNEL_MISMATCH)", async () => {
    await WithKit(async (kit) => {
        await StartRunningHub(kit);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        SetGrantedTestChannelAccounts([MEMBER]);
        try {
            const h = Harness(MEMBER);
            assert.deepEqual(await RouteP2PHunt(h.context), { handled: true, result: true });
            assert.deepEqual(h.cancels, [{ huntId: "ShatteredIsles_ReturnToRamsgate", accountIds: [MEMBER], reason: "REALM_CHANNEL_MISMATCH" }]);
            assert.equal(h.candidates.size, 0);
        } finally {
            SetGrantedTestChannelAccounts([]);
        }
    });
});

test("[2026-10-23] a party member on the other runtime channel than the realm's host stays out (CHANNEL_MISMATCH); the others are placed", async () => {
    await WithKit(async (kit) => {
        await StartRunningHub(kit);
        kit.addParty("party-mixed", [MEMBER, FRIEND]);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        kit.realms.bindPresence(FRIEND, REALM_ID);
        SetGrantedTestChannelAccounts([FRIEND]);
        try {
            const h = Harness(MEMBER, { partyId: "party-mixed", partyMembers: [MEMBER, FRIEND], partyRevision: 1 });
            assert.deepEqual(await RouteP2PHunt(h.context), { handled: true, result: true });
            assert.ok(h.candidates.has(MEMBER));
            assert.equal(h.candidates.has(FRIEND), false);
            assert.deepEqual(h.cancels, []);
        } finally {
            SetGrantedTestChannelAccounts([]);
        }
    });
});

test("a member who is not in the realm is refused with REALM_NOT_MEMBER, the request cancelled for that account", async () => {
    await WithKit(async (kit) => {
        await StartRunningHub(kit);
        kit.realms.bindPresence(STRANGER, REALM_ID);
        const h = Harness(STRANGER);

        assert.deepEqual(await RouteP2PHunt(h.context), { handled: true, result: true });
        assert.deepEqual(h.cancels, [{ huntId: "ShatteredIsles_ReturnToRamsgate", accountIds: [STRANGER], reason: "REALM_NOT_MEMBER" }]);
        assert.equal(h.candidates.size, 0);
    });
});

test("[2026-10-16] a SOLO realm refuses a member's request with REALM_SOLO (no entry); the host's own request is still served", async () => {
    await WithKit(async (kit) => {
        await StartRunningHub(kit);
        kit.realms.realms.get(REALM_ID)!.joinPolicy = "SOLO";
        kit.realms.bindPresence(MEMBER, REALM_ID);
        const member = Harness(MEMBER);
        assert.deepEqual(await RouteP2PHunt(member.context), { handled: true, result: true });
        assert.deepEqual(member.cancels.map((entry) => entry.reason), ["REALM_SOLO"]);
        assert.equal(member.candidates.size, 0);
        assert.equal(Messages(kit, HOST, "REALM_PEER_EXPECTED").length, 0, "the host is not told to expect anyone");

        kit.realms.bindPresence(HOST, REALM_ID);
        const host = Harness(HOST);
        assert.deepEqual(await RouteP2PHunt(host.context), { handled: true, result: true });
        assert.equal(host.candidates.get(HOST)?.Ready, true);
        assert.deepEqual(host.cancels, []);
    });
});

test("a banned member is refused with REALM_BANNED, even though its presence still names the realm", async () => {
    await WithKit(async (kit) => {
        await StartRunningHub(kit);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        kit.realms.bans.add(`${REALM_ID}:${MEMBER}`);
        const h = Harness(MEMBER);

        await RouteP2PHunt(h.context);
        assert.deepEqual(h.cancels.map((entry) => entry.reason), ["REALM_BANNED"]);
        assert.equal(h.candidates.size, 0);
    });
});

test("a hub that is not serving (the realm offline or its Ramsgate not running) cancels with REALM_HOST_OFFLINE", async () => {
    await WithKit(async (kit) => {
        await StartRunningHub(kit);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        kit.realms.setServing(REALM_ID, true, false);
        const h = Harness(MEMBER);

        await RouteP2PHunt(h.context);
        assert.deepEqual(h.cancels.map((entry) => entry.reason), ["REALM_HOST_OFFLINE"]);
    });
});

test("a full hub refuses a new member with REALM_HUB_FULL; a member already present is never refused", async () => {
    await WithKit(async (kit) => {
        const hub = await StartRunningHub(kit, { maxPlayers: 2 });
        await Admit(kit, hub, FRIEND);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        kit.realms.bindPresence(FRIEND, REALM_ID);

        const newcomer = Harness(MEMBER);
        await RouteP2PHunt(newcomer.context);
        assert.deepEqual(newcomer.cancels.map((entry) => entry.reason), ["REALM_HUB_FULL"]);

        const present = Harness(FRIEND);
        assert.deepEqual(await RouteP2PHunt(present.context), { handled: true, result: true });
        assert.deepEqual(present.cancels, []);
        assert.equal(present.candidates.get(FRIEND)?.Ready, false);
    });
});

test("two members racing for the last seat: exactly one is placed, the other is refused REALM_HUB_FULL and gets no entry", async () => {
    await WithKit(async (kit) => {
        const hub = await StartRunningHub(kit, { maxPlayers: 2 }); // the host holds one of the two seats
        kit.realms.bindPresence(MEMBER, REALM_ID);
        kit.realms.bindPresence(FRIEND, REALM_ID);
        const racers = [Harness(MEMBER), Harness(FRIEND)];

        await Promise.all(racers.map((racer) => RouteP2PHunt(racer.context)));

        const refused = racers.filter((racer) => racer.cancels.length > 0);
        const placed = racers.filter((racer) => racer.cancels.length === 0);
        assert.equal(placed.length, 1);
        assert.equal(refused.length, 1);
        assert.deepEqual(refused[0].cancels.map((entry) => entry.reason), ["REALM_HUB_FULL"]);
        assert.equal(refused[0].candidates.size, 0, "a refused member is given no candidate");
        const winner = [MEMBER, FRIEND].find((accountId) => placed[0].candidates.has(accountId))!;
        const loser = winner === MEMBER ? FRIEND : MEMBER;
        assert.equal((await kit.presence.findPresence(hub.sessionId, winner))?.state, "PENDING");
        assert.equal(await kit.presence.findPresence(hub.sessionId, loser), undefined, "no row for the refused member");
        assert.equal(await kit.presence.countByState(hub.sessionId, hub.generation, ["PENDING", "TICKETED", "ADMITTED"]), 2);
    });
});

test("Ramsgate with hosting off: a realm member is routed as before (no realm branch, no presence read)", async () => {
    await WithKit(async (kit) => {
        await StartRunningHub(kit);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        const saved = process.env.MYSTICPARADOX_REALMS_HOSTING;
        process.env.MYSTICPARADOX_REALMS_HOSTING = "off";
        try {
            const h = Harness(MEMBER);
            // The dedicated route (no hunt in the way): RouteP2PHunt answers handled=false for a request it does not own.
            assert.deepEqual(await RouteP2PHunt(h.context), { handled: false });
            assert.equal(h.candidates.size, 0);
            assert.deepEqual(h.cancels, []);
        } finally {
            if (saved === undefined) delete process.env.MYSTICPARADOX_REALMS_HOSTING;
            else process.env.MYSTICPARADOX_REALMS_HOSTING = saved;
        }
    });
});

test("without a realm presence a request is routed as before (the realm branch does not apply)", async () => {
    await WithKit(async (kit) => {
        await StartRunningHub(kit);
        const h = Harness(MEMBER);
        assert.deepEqual(await RouteP2PHunt(h.context), { handled: false });
        assert.equal(h.candidates.size, 0);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Training: on demand
// ---------------------------------------------------------------------------------------------------------------

test("Training: with no Training hub the host is asked to start one; the member waits, and joins once the hub runs", async () => {
    await WithKit(async (kit) => {
        kit.realms.bindPresence(MEMBER, REALM_ID);
        const h = Harness(MEMBER, { gameMode: "SHARED", huntId: "ShatteredIsles_TrainingDojo" });

        assert.deepEqual(await RouteP2PHunt(h.context), { handled: true, result: true });
        const candidate = h.candidates.get(MEMBER)!;
        assert.equal(candidate.Ready, false);
        assert.equal(candidate.HuntId, "ShatteredIsles_TrainingDojo");
        const training = [...kit.hunts.hunts.values()].find((hunt) => hunt.hubKind === "TRAINING")!;
        assert.equal(training.state, "HOST_OFFERED");
        assert.equal(candidate.GameSessionId, kit.realms.hubRoomId(REALM_ID, "TRAINING"));
        assert.equal(candidate.SourceSessionId, training.sessionId);
        assert.equal(Messages(kit, HOST, "HUNT_BOOTSTRAP").length, 1);
        assert.equal(Messages(kit, MEMBER, "JOIN_RENDEZVOUS").length, 0, "no join before the hub runs");

        // The host's launcher brings the hub up: bootstrap, ready, the route-ready. The waiting member is asked to join now.
        const bootstrap = await CreateHostBootstrap(HOST, training.sessionId);
        const capability = (await kit.hunts.findHostCapabilityByDigest(HashHostCapabilitySecret(bootstrap.capability)))!;
        await MarkHostReady({ sessionId: training.sessionId, lobbyId: undefined, transport: "ICE", virtualPort: bootstrap.virtualPort,
            bridgeInstanceId: bootstrap.bridgeInstanceId, capability });
        await MarkLocalRouteReady(HOST, training.sessionId, { generation: 1, bridgeInstanceId: bootstrap.bridgeInstanceId,
            localHost: "127.0.0.1", localPort: LOCAL_BRIDGE_PORT });
        assert.equal(kit.hunts.hunts.get(training.sessionId)?.state, "RUNNING");
        const joins = Messages(kit, MEMBER, "JOIN_RENDEZVOUS");
        assert.equal(joins.length, 1);
        assert.equal(joins[0].payload.entryId, candidate.CandidateId);
        assert.equal(joins[0].payload.hubKind, "TRAINING");

        // Still waiting for its own join: not ready, not cancelled.
        const status = await P2PCandidateStatus(MEMBER, candidate);
        assert.equal(status?.Canceled, undefined);
        assert.equal(status?.Ready, false);
    });
});

test("Training: a hub that did not start within 90 s cancels the waiting member with REALM_HUB_START_TIMEOUT", async () => {
    await WithKit(async (kit) => {
        kit.realms.bindPresence(MEMBER, REALM_ID);
        const h = Harness(MEMBER, { gameMode: "SHARED", huntId: "ShatteredIsles_TrainingDojo" });
        await RouteP2PHunt(h.context);
        const candidate = h.candidates.get(MEMBER)!;
        const training = [...kit.hunts.hunts.values()].find((hunt) => hunt.hubKind === "TRAINING")!;
        kit.hunts.hunts.get(training.sessionId)!.createdAt = iso(-100_000);

        const status = await P2PCandidateStatus(MEMBER, candidate);
        assert.equal(status?.Canceled, true);
        assert.equal(status?.StatusReason, "REALM_HUB_START_TIMEOUT");
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Hunts
// ---------------------------------------------------------------------------------------------------------------

/** A realm hunt of the party (the requester first); the host is the realm's host and is not in the party. */
async function RealmHunt(kit: HubKit, partyId: string, members: string[], huntId = "ShatteredIsles_IslandA",
    extra: Partial<HuntRouteContext> = {}) {
    kit.addParty(partyId, members);
    for (const member of members) {
        kit.linkAccount(member);
        kit.realms.bindPresence(member, REALM_ID);
    }
    const h = Harness(members[0], { gameMode: "ISLAND", huntId, isHub: false, partyId, partyMembers: members, partyRevision: 1, ...extra });
    const outcome = await RouteP2PHunt(h.context);
    const hunt = [...kit.hunts.hunts.values()].find((entry) => entry.realmId === REALM_ID && entry.partyId === partyId);
    return { outcome, harness: h, hunt };
}

test("a realm hunt is created with the realm's host (a non-playing host) and offered to it; the members are on the frozen roster", async () => {
    await WithKit(async (kit) => {
        const { outcome, harness, hunt } = await RealmHunt(kit, "party-hunt", [MEMBER, FRIEND]);
        assert.deepEqual(outcome, { handled: true, result: true });
        assert.deepEqual(harness.cancels, []);
        assert.ok(hunt, "a realm hunt exists");
        assert.equal(hunt!.state, "HOST_OFFERED");
        assert.equal(hunt!.hostAccountId, HOST);
        assert.equal(hunt!.hostSteamId, DeriveIcePeerId(HOST));
        assert.equal(hunt!.hostParticipates, false);
        assert.deepEqual(hunt!.roster.map((entry) => entry.accountId), [MEMBER, FRIEND]);
        assert.equal(Messages(kit, HOST, "HOST_OFFERED").length, 1);
        for (const member of [MEMBER, FRIEND]) {
            const candidate = harness.candidates.get(member)!;
            assert.equal(candidate.GameSessionId, hunt!.sessionId);
            assert.equal(candidate.Source, undefined, "a hunt candidate is not a hub candidate");
        }
    });
});

test("a realm hunt needs its realm's Ramsgate serving (REALM_HOST_OFFLINE otherwise), and no hunt is created", async () => {
    await WithKit(async (kit) => {
        kit.realms.setServing(REALM_ID, true, false);
        const { harness, hunt } = await RealmHunt(kit, "party-offline", [MEMBER, FRIEND]);
        assert.deepEqual(harness.cancels.map((entry) => entry.reason), ["REALM_HOST_OFFLINE"]);
        assert.equal(hunt, undefined);
    });
});

test("every hunt class routes as a realm hunt (Trials, arena, leaderboard, race, competitive, escalation, heroic, patrol); FTUE stays refused", async () => {
    // The race, competitive and leaderboard ids are labelled stand-ins: the 1.14.7 hunt tables have no such hunt ids. One kit per
    // class, because a realm's hunts share its host's capacity and this test is about the routing decision.
    const classes: Array<[string, string]> = [
        ["trials", "Trials_Island_01"],
        ["arena", "CR19_PlayerHunt_Arena_Elite"],
        ["leaderboard", "CR19_PlayerHunt_Leaderboard_Synthetic"],
        ["race", "CR19_PlayerHunt_Race_Synthetic"],
        ["competitive", "CR19_PlayerHunt_Competitive_Synthetic"],
        ["escalation", "CR19_MatchmakerHunt_Escalation_Thunderbird"],
        ["heroic", "CR19_MatchmakerHunt_Beaver_Heroic"],
        ["patrol", "AdventurePatrol_Blaze"]
    ];
    for (const [name, huntId] of classes) {
        await WithKit(async (kit) => {
            const { harness, hunt } = await RealmHunt(kit, `party-${name}`, [MEMBER], huntId);
            assert.deepEqual(harness.cancels, [], `${name} (${huntId}) is not refused`);
            assert.equal(hunt?.realmId, REALM_ID, `${name} (${huntId}) is a realm hunt`);
            assert.equal(hunt?.huntDefinitionId, huntId);
        });
    }
    await WithKit(async (kit) => {
        const ftue = await RealmHunt(kit, "party-ftue", [MEMBER], "CR19_PlayerHunt_FTUE_Pursuit_Beta_Beaver");
        assert.deepEqual(ftue.harness.cancels.map((entry) => entry.reason), ["REALM_HUNT_RUNTIME_INCOMPATIBLE"]);
        assert.equal(ftue.hunt, undefined);
    });
});

test("Gauntlet is refused for realm members with MYSTICPARADOX_GAUNTLET off (GAUNTLET_DISABLED, no hunt) and is a realm hunt with it on", async () => {
    const saved = process.env.MYSTICPARADOX_GAUNTLET;
    try {
        for (const huntId of ["CR19_PlayerHunt_Gauntlet", "CR19_MatchmakerHunt_Gauntlet"]) {
            await WithKit(async (kit) => {
                process.env.MYSTICPARADOX_GAUNTLET = "off";
                const refused = await RealmHunt(kit, "party-gauntlet-off", [MEMBER], huntId);
                assert.deepEqual(refused.harness.cancels, [{ huntId, accountIds: [MEMBER], reason: "GAUNTLET_DISABLED" }]);
                assert.equal(refused.hunt, undefined, `${huntId} creates no hunt while it is disabled`);

                process.env.MYSTICPARADOX_GAUNTLET = "on";
                const allowed = await RealmHunt(kit, "party-gauntlet-on", [MEMBER], huntId);
                assert.deepEqual(allowed.harness.cancels, []);
                assert.equal(allowed.hunt?.realmId, REALM_ID, `${huntId} is a realm hunt with the switch on`);
            });
        }
    } finally {
        if (saved === undefined) delete process.env.MYSTICPARADOX_GAUNTLET;
        else process.env.MYSTICPARADOX_GAUNTLET = saved;
    }
});

test("[2026-10-18] a Gauntlet realm hunt carries its approved level in the map URL and on the hunt record; other hunts do not", async () => {
    const saved = process.env.MYSTICPARADOX_GAUNTLET;
    try {
        process.env.MYSTICPARADOX_GAUNTLET = "on";
        await WithKit(async (kit) => {
            const { hunt } = await RealmHunt(kit, "party-gauntlet-level", [MEMBER], "CR19_PlayerHunt_Gauntlet", { gauntletLevel: 50000003 });
            assert.ok(hunt, "a realm hunt exists");
            assert.equal(hunt!.gauntletLevel, 50000003);
            assert.match(hunt!.mapPath ?? "", /\?GauntletLevel=50000003$/);
        });
        await WithKit(async (kit) => {
            const { hunt } = await RealmHunt(kit, "party-plain", [MEMBER]);
            assert.equal(hunt!.gauntletLevel, undefined);
            assert.doesNotMatch(hunt!.mapPath ?? "", /GauntletLevel/);
        });
    } finally {
        if (saved === undefined) delete process.env.MYSTICPARADOX_GAUNTLET;
        else process.env.MYSTICPARADOX_GAUNTLET = saved;
    }
});

test("Gauntlet is refused on the player-hosted route for a player with no realm (GAUNTLET_DISABLED); with the switch on it stays on the dedicated route", async () => {
    const saved = process.env.MYSTICPARADOX_GAUNTLET;
    try {
        await WithEnvironment({ DEPLOYSERVER_URL: DEPLOYSERVER }, () => WithKit(async (kit) => {
            kit.addParty("party-p2p-gauntlet", [STRANGER]);
            kit.linkAccount(STRANGER);
            const request = () => Harness(STRANGER, { gameMode: "ISLAND", huntId: "CR19_PlayerHunt_Gauntlet", isHub: false,
                partyId: "party-p2p-gauntlet", partyMembers: [STRANGER], partyRevision: 1 });

            process.env.MYSTICPARADOX_GAUNTLET = "off";
            const refused = request();
            assert.deepEqual(await RouteP2PHunt(refused.context), { handled: true, result: true });
            assert.deepEqual(refused.cancels.map((entry) => entry.reason), ["GAUNTLET_DISABLED"]);

            // With the switch on, the account is not on the player-hosted allowlist, so the request is the dedicated route's, as before.
            process.env.MYSTICPARADOX_GAUNTLET = "on";
            const allowed = request();
            assert.deepEqual(await RouteP2PHunt(allowed.context), { handled: false });
            assert.deepEqual(allowed.cancels, []);
        }));
    } finally {
        if (saved === undefined) delete process.env.MYSTICPARADOX_GAUNTLET;
        else process.env.MYSTICPARADOX_GAUNTLET = saved;
    }
});

test("official routing is unchanged for a player with no realm: a solo request and a Trials request stay on the dedicated route", async () => {
    await WithEnvironment({ DEPLOYSERVER_URL: DEPLOYSERVER }, () => WithKit(async (kit) => {
        kit.linkAccount(STRANGER);
        const solo = Harness(STRANGER, { gameMode: "ISLAND", huntId: "ShatteredIsles_IslandA", isHub: false });
        assert.deepEqual(await RouteP2PHunt(solo.context), { handled: false });
        assert.deepEqual(solo.cancels, []);

        kit.addParty("party-official-trial", [STRANGER]);
        const trial = Harness(STRANGER, { gameMode: "ISLAND", huntId: "Trials_Island_01", isHub: false,
            partyId: "party-official-trial", partyMembers: [STRANGER], partyRevision: 1 });
        assert.deepEqual(await RouteP2PHunt(trial.context), { handled: false });
        assert.deepEqual(trial.cancels, []);
    }));
});

test("a realm member's request with no party state becomes a realm hunt with a one-member roster, on its own solo party", async () => {
    await WithKit(async (kit) => {
        kit.linkAccount(MEMBER);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        const h = Harness(MEMBER, { gameMode: "ISLAND", huntId: "ShatteredIsles_IslandA", isHub: false, buildId: "647472_rel-1.14.7_shipping" });
        assert.deepEqual(await RouteP2PHunt(h.context), { handled: true, result: true });
        assert.deepEqual(h.cancels, []);

        const hunt = [...kit.hunts.hunts.values()].find((entry) => entry.realmId === REALM_ID);
        assert.ok(hunt, "a realm hunt exists");
        assert.equal(hunt!.state, "HOST_OFFERED");
        assert.equal(hunt!.hostAccountId, HOST);
        assert.equal(hunt!.hostParticipates, false);
        assert.equal(hunt!.partyId, `solo-${MEMBER}`);
        assert.deepEqual(hunt!.roster.map((entry) => entry.accountId), [MEMBER]);
        assert.equal(h.candidates.get(MEMBER)?.GameSessionId, hunt!.sessionId);
        assert.equal(h.candidates.get(MEMBER)?.Source, undefined, "a hunt candidate is not a hub candidate");
    });
});

test("a realm host whose server cap is reached refuses the hunt with REALM_FULL at once, and the member's status says so", async () => {
    await WithKit(async (kit) => {
        const realm = kit.realms.realms.get(REALM_ID)!;
        kit.realms.realms.set(REALM_ID, { ...realm, hosting: { maxServers: 1, maxPlayers: 16 } });
        const first = await RealmHunt(kit, "party-one", [MEMBER]);
        assert.ok(first.hunt);
        assert.equal(first.hunt!.state, "HOST_OFFERED");

        const second = await RealmHunt(kit, "party-two", [FRIEND]);
        assert.equal(second.hunt?.state, "ABORTED");
        assert.equal(second.hunt?.failureReason, "REALM_FULL");
        const status = await P2PCandidateStatus(FRIEND, second.harness.candidates.get(FRIEND)!);
        assert.equal(status?.Canceled, true);
        assert.equal(status?.StatusReason, "REALM_FULL");
    });
});

test("a realm member's hunt is started only with its realm's party state and never with a stale revision", async () => {
    await WithKit(async (kit) => {
        kit.addParty("party-stale", [MEMBER], 5);
        kit.linkAccount(MEMBER);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        const h = Harness(MEMBER, { gameMode: "ISLAND", huntId: "ShatteredIsles_IslandA", isHub: false, partyId: "party-stale",
            partyMembers: [MEMBER], partyRevision: 1 });
        await RouteP2PHunt(h.context);
        assert.deepEqual(h.cancels.map((entry) => entry.reason), ["PARTY_REVISION_CONFLICT"]);
    });
});

test("the candidate is released once the member is admitted with its route published, and is restored from the live entry after a restart", async () => {
    await WithKit(async (kit) => {
        const hub = await StartRunningHub(kit);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        const h = Harness(MEMBER);
        await RouteP2PHunt(h.context);
        const candidate = h.candidates.get(MEMBER)!;

        // The entry is pending: no route yet, not ready, not cancelled.
        const pending = await P2PCandidateStatus(MEMBER, candidate);
        assert.equal(pending?.Ready, false);
        assert.equal(pending?.Canceled, undefined);

        // The member's launcher publishes its loopback route, then the host admits it (its ticket is consumed).
        await kit.presence.markRouteReady({ sessionId: hub.sessionId, generation: hub.generation, accountId: MEMBER,
            localBridgePort: 56000, readyAt: iso(), now: iso() });
        assert.equal(((await kit.presence.findPresence(hub.sessionId, MEMBER))?.state), "PENDING");
        await Admit(kit, hub, MEMBER);
        assert.equal(((await kit.presence.findPresence(hub.sessionId, MEMBER))?.state), "ADMITTED");
        assert.equal(((await kit.presence.findPresence(hub.sessionId, MEMBER))?.candidateId), candidate.CandidateId);

        const released = await P2PCandidateStatus(MEMBER, candidate);
        assert.equal(released?.Ready, true);
        assert.equal(released?.Host, "127.0.0.1");
        assert.equal(released?.Port, 56000);

        // After a restart the candidate is restored from the member's live entry, with the hub as its source.
        h.candidates.clear();
        const restored = await RestoreP2PCandidate(MEMBER);
        assert.equal(restored?.Source, "REALM_HUB");
        assert.equal(restored?.SourceSessionId, hub.sessionId);
        assert.equal(restored?.GameSessionId, kit.realms.hubRoomId(REALM_ID, "RAMSGATE"));
        assert.equal(restored?.CandidateId, candidate.CandidateId);
        assert.equal(await RestoreP2PCandidate(STRANGER), undefined);
    });
});

// [2026-10-18] The end of a co-op hunt: the host (the party leader) asks for Ramsgate first and its request places the member, whose
// launcher joins and is admitted while the member's game is still on the results screen; then the member's own game asks too.
test("the member's own request after the leader's keeps its admitted entry: ready at once on the same port, no new join", async () => {
    await WithKit(async (kit) => {
        const hub = await StartRunningHub(kit);
        kit.addParty("party-hunt", [HOST, MEMBER]);
        kit.realms.bindPresence(HOST, REALM_ID);
        kit.realms.bindPresence(MEMBER, REALM_ID);

        const leader = Harness(HOST, { partyId: "party-hunt", partyMembers: [HOST, MEMBER], partyRevision: 1 });
        assert.deepEqual(await RouteP2PHunt(leader.context), { handled: true, result: true });
        const placed = leader.candidates.get(MEMBER)!;
        assert.equal(placed.Ready, false);
        assert.equal(Messages(kit, MEMBER, "JOIN_RENDEZVOUS").length, 1, "the leader's request asks the member's launcher to join");

        await Admit(kit, hub, MEMBER);
        await kit.presence.markRouteReady({ sessionId: hub.sessionId, generation: hub.generation, accountId: MEMBER,
            localBridgePort: 56010, readyAt: iso(), now: iso() });
        assert.equal((await P2PCandidateStatus(MEMBER, placed))?.Port, 56010, "the placed candidate is ready on the member's route");

        const own = Harness(MEMBER, { partyId: "party-hunt", partyMembers: [HOST, MEMBER], partyRevision: 1 });
        assert.deepEqual(await RouteP2PHunt(own.context), { handled: true, result: true });
        assert.deepEqual(own.cancels, []);
        const kept = own.candidates.get(MEMBER)!;
        assert.equal(kept.Ready, true, "ready at once: the game is told to travel on its next poll");
        assert.equal(kept.Host, "127.0.0.1");
        assert.equal(kept.Port, 56010, "on the route that already works");
        assert.equal(kept.CandidateId, placed.CandidateId);
        const row = await kit.presence.findPresence(hub.sessionId, MEMBER);
        assert.equal(row?.state, "ADMITTED");
        assert.equal(row?.localBridgePort, 56010);
        assert.equal(Messages(kit, MEMBER, "JOIN_RENDEZVOUS").length, 1, "no second join: the launcher keeps its working link");
        assert.equal(Messages(kit, HOST, "REALM_PEER_EXPECTED").length, 1, "no new peer for the host");
        assert.equal((await P2PCandidateStatus(MEMBER, kept))?.Ready, true);

        // A member who left the hub (went to a hunt) asks again: a new entry and a new join, as before.
        await kit.presence.markLeft({ sessionId: hub.sessionId, generation: hub.generation, accountId: MEMBER, reason: "TRAVEL",
            leftAt: iso(), purgeAt: iso(86_400_000) });
        const back = Harness(MEMBER);
        await RouteP2PHunt(back.context);
        assert.equal(back.candidates.get(MEMBER)?.Ready, false);
        assert.notEqual(back.candidates.get(MEMBER)?.CandidateId, placed.CandidateId);
        assert.equal(Messages(kit, MEMBER, "JOIN_RENDEZVOUS").length, 2);
    });
});

// [2026-10-28] A member whose game was handed its entry (it fetched the entry's key) and never travelled on it (the player closed
// the matchmaking screen, then retried): kept, every retry got the same candidate and the game never travelled. The retry now starts
// a fresh entry with a new join; an entry the game did travel on (its key collected by the hub's server) is still kept.
test("the member's retry after its game left its kept entry unused gets a fresh entry and a new join; a used entry stays kept", async () => {
    await WithKit(async (kit) => {
        const hub = await StartRunningHub(kit);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        const token = `BEARER retry-test-${crypto.randomUUID()}`;

        const first = Harness(MEMBER);
        await RouteP2PHunt(first.context);
        const offered = first.candidates.get(MEMBER)!;
        await Admit(kit, hub, MEMBER);
        await kit.presence.markRouteReady({ sessionId: hub.sessionId, generation: hub.generation, accountId: MEMBER,
            localBridgePort: 56020, readyAt: iso(), now: iso() });
        // The game fetched this entry's key 15 s ago; no server collected it.
        EncryptionKeys.issue(offered.CandidateId, { key: "k1", nonce: "n", token, at: Date.now() - 15_000, accountId: MEMBER });

        const retry = Harness(MEMBER);
        assert.deepEqual(await RouteP2PHunt(retry.context), { handled: true, result: true });
        assert.deepEqual(retry.cancels, []);
        const fresh = retry.candidates.get(MEMBER)!;
        assert.notEqual(fresh.CandidateId, offered.CandidateId, "a new candidate, not the one the game would not travel on");
        assert.equal(fresh.Ready, false, "the game waits for the new route");
        const row = await kit.presence.findPresence(hub.sessionId, MEMBER);
        assert.equal(row?.state, "PENDING");
        assert.equal(row?.entryEpoch, 2);
        assert.equal(row?.localBridgePort, undefined);
        const joins = Messages(kit, MEMBER, "JOIN_RENDEZVOUS");
        assert.equal(joins.length, 2, "a new join: the launcher replaces its hub join for the new entry");
        assert.equal(joins[1].payload.entryId, fresh.CandidateId);

        // The new entry is admitted and the game travels on it: the hub's server collects its key. Asking again keeps it.
        await Admit(kit, hub, MEMBER);
        await kit.presence.markRouteReady({ sessionId: hub.sessionId, generation: hub.generation, accountId: MEMBER,
            localBridgePort: 56021, readyAt: iso(), now: iso() });
        EncryptionKeys.issue(fresh.CandidateId, { key: "k2", nonce: "n", token, at: Date.now() - 15_000, accountId: MEMBER });
        EncryptionKeys.markConsumed(EncryptionKeys.lookup("", token, Date.now()).issued!, Date.now() - 14_000);
        const again = Harness(MEMBER);
        await RouteP2PHunt(again.context);
        const kept = again.candidates.get(MEMBER)!;
        assert.equal(kept.CandidateId, fresh.CandidateId);
        assert.equal(kept.Ready, true);
        assert.equal(kept.Port, 56021);
        assert.equal(Messages(kit, MEMBER, "JOIN_RENDEZVOUS").length, 2, "no third join");
    });
});

// [2026-10-29] Ramsgate -> Training -> Ramsgate in one realm: the member's launcher keeps its Ramsgate join beside the Training one,
// so its Ramsgate row stays admitted with a route. Asking for Ramsgate again was answered with that used entry, which the game never
// travels on. An entry the game used and then left for another server now starts over; a member still in the hub keeps its entry.
test("an entry the game used and then left for another hub starts over; a member whose newest arrival is the hub keeps it", async () => {
    await WithKit(async (kit) => {
        const ramsgate = await StartRunningHub(kit);
        const training = await StartRunningHub(kit, { hubKind: "TRAINING" });
        kit.realms.bindPresence(MEMBER, REALM_ID);
        kit.realms.bindPresence(HOST, REALM_ID);
        const token = `BEARER arrival-test-${crypto.randomUUID()}`;
        const arrive = (candidateId: string, agoMs: number) => {
            EncryptionKeys.issue(candidateId, { key: "k", nonce: "n", token, at: Date.now() - agoMs - 1_000, accountId: MEMBER });
            EncryptionKeys.markConsumed(EncryptionKeys.lookup("", token, Date.now()).issued!, Date.now() - agoMs);
        };

        // In Ramsgate: placed, admitted, and its game arrived there.
        const first = Harness(MEMBER);
        await RouteP2PHunt(first.context);
        const inRamsgate = first.candidates.get(MEMBER)!;
        await Admit(kit, ramsgate, MEMBER);
        await kit.presence.markRouteReady({ sessionId: ramsgate.sessionId, generation: ramsgate.generation, accountId: MEMBER,
            localBridgePort: 56030, readyAt: iso(), now: iso() });
        arrive(inRamsgate.CandidateId, 60_000);

        // Then to Training: placed, admitted, and its game arrived there. The Ramsgate row stays admitted (its join still runs).
        const toTraining = Harness(MEMBER, { gameMode: "SHARED", huntId: "ShatteredIsles_TrainingDojo" });
        await RouteP2PHunt(toTraining.context);
        const inTraining = toTraining.candidates.get(MEMBER)!;
        assert.equal(inTraining.SourceSessionId, training.sessionId);
        await Admit(kit, training, MEMBER);
        await kit.presence.markRouteReady({ sessionId: training.sessionId, generation: training.generation, accountId: MEMBER,
            localBridgePort: 56031, readyAt: iso(), now: iso() });
        arrive(inTraining.CandidateId, 30_000);
        assert.equal((await kit.presence.findPresence(ramsgate.sessionId, MEMBER))?.state, "ADMITTED");

        // The party leader takes the party to Training, where the member is: its entry is kept, no new join.
        kit.addParty("party-training", [HOST, MEMBER]);
        const trainingJoins = Messages(kit, MEMBER, "JOIN_RENDEZVOUS").filter((message) => message.sessionId === training.sessionId).length;
        const leader = Harness(HOST, { gameMode: "SHARED", huntId: "ShatteredIsles_TrainingDojo", partyId: "party-training",
            partyMembers: [HOST, MEMBER], partyRevision: 1 });
        await RouteP2PHunt(leader.context);
        assert.equal(leader.candidates.get(MEMBER)?.CandidateId, inTraining.CandidateId, "the member in Training keeps its entry");
        assert.equal(leader.candidates.get(MEMBER)?.Port, 56031);
        assert.equal(Messages(kit, MEMBER, "JOIN_RENDEZVOUS").filter((message) => message.sessionId === training.sessionId).length,
            trainingJoins, "no new Training join");

        // Back to Ramsgate: the used Ramsgate entry was left for Training, so it starts over with a new candidate and a new join.
        const ramsgateJoins = Messages(kit, MEMBER, "JOIN_RENDEZVOUS").filter((message) => message.sessionId === ramsgate.sessionId).length;
        const back = Harness(MEMBER);
        assert.deepEqual(await RouteP2PHunt(back.context), { handled: true, result: true });
        assert.deepEqual(back.cancels, []);
        const fresh = back.candidates.get(MEMBER)!;
        assert.notEqual(fresh.CandidateId, inRamsgate.CandidateId, "not the entry the game already used");
        assert.equal(fresh.Ready, false, "the game waits for the new route");
        assert.equal(fresh.SourceSessionId, ramsgate.sessionId);
        const row = await kit.presence.findPresence(ramsgate.sessionId, MEMBER);
        assert.equal(row?.state, "PENDING");
        assert.equal(row?.localBridgePort, undefined);
        const joins = Messages(kit, MEMBER, "JOIN_RENDEZVOUS").filter((message) => message.sessionId === ramsgate.sessionId);
        assert.equal(joins.length, ramsgateJoins + 1, "a new Ramsgate join for the new entry");
        assert.equal(joins[joins.length - 1].payload.entryId, fresh.CandidateId);
    });
});

test("a candidate whose hub ended is cancelled with the hub's reason; a lost entry is cancelled with REALM_ENTRY_LOST", async () => {
    await WithKit(async (kit) => {
        const hub = await StartRunningHub(kit);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        kit.realms.bindPresence(FRIEND, REALM_ID);
        const h = Harness(MEMBER);
        await RouteP2PHunt(h.context);
        const candidate = h.candidates.get(MEMBER)!;

        // A member's entry lost (its link closed before it was admitted): cancelled as lost.
        await kit.presence.endSession({ sessionId: hub.sessionId, generation: hub.generation, at: iso(), purgeAt: iso(1_000_000) });
        const lost = await P2PCandidateStatus(MEMBER, candidate);
        assert.equal(lost?.Canceled, true);
        assert.equal(lost?.StatusReason, "REALM_ENTRY_LOST");
    });

    await WithKit(async (kit) => {
        const hub = await StartRunningHub(kit);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        const h = Harness(MEMBER);
        await RouteP2PHunt(h.context);
        const candidate = h.candidates.get(MEMBER)!;

        // The hub itself ended (the host stopped it): the candidate is cancelled with the hub's reason.
        await EndRealmHub(hub.sessionId, hub.generation, "HOST_STOPPED", "COMPLETED", { actorType: "HOST", actorAccountId: HOST });
        const ended = await P2PCandidateStatus(MEMBER, candidate);
        assert.equal(ended?.Canceled, true);
        assert.equal(ended?.StatusReason, "HOST_STOPPED");
    });
});

test("a waiting entry that expired is cancelled with REALM_ENTRY_EXPIRED", async () => {
    await WithKit(async (kit) => {
        const hub = await StartRunningHub(kit);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        const h = Harness(MEMBER);
        await RouteP2PHunt(h.context);
        const candidate = h.candidates.get(MEMBER)!;
        // The stored row's wait lapses (findPresence answers copies, so the stored row is changed directly).
        for (const row of kit.presence.rows.values()) if (row.accountId === MEMBER && row.sessionId === hub.sessionId) row.expiresAt = iso(-1_000);
        const status = await P2PCandidateStatus(MEMBER, candidate);
        assert.equal(status?.StatusReason, "REALM_ENTRY_EXPIRED");
    });
});

test("a kick, a ban or a leave of a realm member reaches the chat: the realm event sink evicts it from the realm's hub rooms", async () => {
    await WithKit(async (kit) => {
        await StartRunningHub(kit);
        const evicted: string[] = [];
        const original = roomService.evictRealmMember;
        roomService.evictRealmMember = (realmId: string, accountId: string) => { evicted.push(`${realmId}:${accountId}`); };
        try {
            await HandleRealmEvent({ type: "MEMBER_REMOVED", realmId: REALM_ID, accountId: MEMBER, reason: "KICK" });
            await HandleRealmEvent({ type: "MEMBER_REMOVED", realmId: REALM_ID, accountId: FRIEND, reason: "BAN" });
            await HandleRealmEvent({ type: "MEMBER_REMOVED", realmId: REALM_ID, accountId: STRANGER, reason: "LEAVE" });
            await HandleRealmEvent({ type: "HOST_OFFLINE", realmId: REALM_ID, hostAccountId: HOST });
        } finally {
            roomService.evictRealmMember = original;
        }
        assert.deepEqual(evicted, [`${REALM_ID}:${MEMBER}`, `${REALM_ID}:${FRIEND}`, `${REALM_ID}:${STRANGER}`]);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// [2026-10-21] Party members from other realms (take them along, they switch realm, it works like dedicated)
// ---------------------------------------------------------------------------------------------------------------

const OTHER_REALM = "realm-0002";

/**
 * MEMBER plays in the realm and leads; STRANGER (not a member of it) plays in its own realm, which it hosts, and is in MEMBER's party.
 * The realm is PUBLIC unless the test says otherwise (an allowlisted realm takes a non-member only with its host in the party).
 */
function CrossRealmParty(kit: HubKit, partyId: string, members: string[] = [MEMBER, STRANGER], joinPolicy = "PUBLIC") {
    kit.realms.realms.get(REALM_ID)!.joinPolicy = joinPolicy;
    kit.realms.addRealm({ realmId: OTHER_REALM, hostAccountId: STRANGER });
    kit.addParty(partyId, members);
    for (const member of members) kit.linkAccount(member);
    kit.realms.bindPresence(MEMBER, REALM_ID);
    kit.realms.bindPresence(STRANGER, OTHER_REALM);
}

test("a hunt takes a party member from another realm along: on the roster, made a member, and switched to this realm", async () => {
    await WithKit(async (kit) => {
        CrossRealmParty(kit, "party-cross");
        const h = Harness(MEMBER, { gameMode: "SHARED", huntId: "ShatteredIsles_IslandU", isHub: false, partyId: "party-cross",
            partyMembers: [MEMBER, STRANGER], partyRevision: 1 });

        assert.deepEqual(await RouteP2PHunt(h.context), { handled: true, result: true });
        assert.deepEqual(h.cancels, []);
        const hunt = [...kit.hunts.hunts.values()].find((entry) => entry.realmId === REALM_ID && entry.partyId === "party-cross")!;
        assert.deepEqual(hunt.roster.map((entry) => entry.accountId), [MEMBER, STRANGER], "the member from the other realm is on the roster");
        assert.equal(h.candidates.get(STRANGER)?.GameSessionId, hunt.sessionId, "and gets the same load-in as the leader");
        assert.ok(kit.realms.members.has(`${REALM_ID}:${STRANGER}`), "it is now a member of the leader's realm");
        assert.equal((await kit.realms.presenceOf(STRANGER))?.realmId, REALM_ID, "its return lands in the leader's realm");
    });
});

test("a member who is not the realm's host may lead: the realm host stays in its Ramsgate, the party hunts on its server", async () => {
    await WithKit(async (kit) => {
        CrossRealmParty(kit, "party-lead");
        const h = Harness(MEMBER, { gameMode: "ISLAND", huntId: "CR19_PlayerHunt_Escalation_Armstrong_Easy", isHub: false,
            partyId: "party-lead", partyMembers: [MEMBER, STRANGER], partyRevision: 1 });
        await RouteP2PHunt(h.context);
        const hunt = [...kit.hunts.hunts.values()].find((entry) => entry.partyId === "party-lead")!;
        assert.equal(hunt.hostAccountId, HOST);
        assert.equal(hunt.hostParticipates, false);
        assert.deepEqual(hunt.roster.map((entry) => entry.accountId), [MEMBER, STRANGER]);
    });
});

test("a banned, a SOLO-realm or a full-list follower stays out; the hunt goes on with the rest and nobody else moves", async () => {
    for (const [label, setUp, ] of [
        ["banned", (kit: HubKit) => { kit.realms.bans.add(`${REALM_ID}:${STRANGER}`); }],
        ["full", (kit: HubKit) => { kit.realms.full.add(REALM_ID); }],
    ] as Array<[string, (kit: HubKit) => void]>) {
        await WithKit(async (kit) => {
            CrossRealmParty(kit, `party-${label}`);
            setUp(kit);
            const h = Harness(MEMBER, { gameMode: "ISLAND", huntId: "ShatteredIsles_IslandA", isHub: false, partyId: `party-${label}`,
                partyMembers: [MEMBER, STRANGER], partyRevision: 1 });
            assert.deepEqual(await RouteP2PHunt(h.context), { handled: true, result: true });
            const hunt = [...kit.hunts.hunts.values()].find((entry) => entry.partyId === `party-${label}`)!;
            assert.deepEqual(hunt.roster.map((entry) => entry.accountId), [MEMBER], `${label}: left out`);
            assert.equal((await kit.realms.presenceOf(STRANGER))?.realmId, OTHER_REALM, `${label}: still in its own realm`);
        });
    }
    // A SOLO realm takes nobody but its host: its host's party member elsewhere stays there.
    await WithKit(async (kit) => {
        kit.realms.realms.get(REALM_ID)!.joinPolicy = "SOLO";
        kit.realms.addRealm({ realmId: OTHER_REALM, hostAccountId: STRANGER });
        kit.addParty("party-solo", [HOST, STRANGER]);
        kit.linkAccount(STRANGER);
        kit.realms.bindPresence(HOST, REALM_ID);
        kit.realms.bindPresence(STRANGER, OTHER_REALM);
        const h = Harness(HOST, { gameMode: "ISLAND", huntId: "ShatteredIsles_IslandA", isHub: false, partyId: "party-solo",
            partyMembers: [HOST, STRANGER], partyRevision: 1 });
        await RouteP2PHunt(h.context);
        const hunt = [...kit.hunts.hunts.values()].find((entry) => entry.partyId === "party-solo")!;
        assert.deepEqual(hunt.roster.map((entry) => entry.accountId), [HOST]);
        assert.equal((await kit.realms.presenceOf(STRANGER))?.realmId, OTHER_REALM);
    });
});

test("an allowlisted realm takes a non-member along only with its host in the party; a member on its list follows without the host", async () => {
    // Not on the list, the host not in the party: the follower stays out and is not put on the host's list.
    await WithKit(async (kit) => {
        CrossRealmParty(kit, "party-allowlist", [MEMBER, STRANGER], "INVITE_ONLY");
        const h = Harness(MEMBER, { gameMode: "ISLAND", huntId: "ShatteredIsles_IslandA", isHub: false, partyId: "party-allowlist",
            partyMembers: [MEMBER, STRANGER], partyRevision: 1 });
        assert.deepEqual(await RouteP2PHunt(h.context), { handled: true, result: true });
        const hunt = [...kit.hunts.hunts.values()].find((entry) => entry.partyId === "party-allowlist")!;
        assert.deepEqual(hunt.roster.map((entry) => entry.accountId), [MEMBER], "left out of the hunt");
        assert.equal(h.candidates.has(STRANGER), false, "and given no load-in");
        assert.deepEqual(await P2PPartyHuntRoster("party-allowlist"), [MEMBER], "POST /party gives the party's hunt to the roster only");
        assert.equal(kit.realms.members.has(`${REALM_ID}:${STRANGER}`), false, "not added to the host's list");
        assert.equal((await kit.realms.presenceOf(STRANGER))?.realmId, OTHER_REALM, "still in its own realm");
    });
    // The host is in the party (it chose to play with the follower): the follower comes along and goes on the list.
    await WithKit(async (kit) => {
        CrossRealmParty(kit, "party-with-host", [MEMBER, STRANGER, HOST], "INVITE_ONLY");
        const h = Harness(MEMBER, { gameMode: "ISLAND", huntId: "ShatteredIsles_IslandA", isHub: false, partyId: "party-with-host",
            partyMembers: [MEMBER, STRANGER, HOST], partyRevision: 1 });
        assert.deepEqual(await RouteP2PHunt(h.context), { handled: true, result: true });
        const hunt = [...kit.hunts.hunts.values()].find((entry) => entry.partyId === "party-with-host")!;
        assert.ok(hunt.roster.some((entry) => entry.accountId === STRANGER), "the follower is on the roster");
        assert.ok(kit.realms.members.has(`${REALM_ID}:${STRANGER}`), "and on the host's list");
        assert.equal((await kit.realms.presenceOf(STRANGER))?.realmId, REALM_ID);
    });
    // Already on the list: it follows without the host.
    await WithKit(async (kit) => {
        CrossRealmParty(kit, "party-listed", [MEMBER, STRANGER], "INVITE_ONLY");
        kit.realms.members.add(`${REALM_ID}:${STRANGER}`);
        const h = Harness(MEMBER, { gameMode: "ISLAND", huntId: "ShatteredIsles_IslandA", isHub: false, partyId: "party-listed",
            partyMembers: [MEMBER, STRANGER], partyRevision: 1 });
        await RouteP2PHunt(h.context);
        const hunt = [...kit.hunts.hunts.values()].find((entry) => entry.partyId === "party-listed")!;
        assert.deepEqual(hunt.roster.map((entry) => entry.accountId), [MEMBER, STRANGER]);
        assert.equal((await kit.realms.presenceOf(STRANGER))?.realmId, REALM_ID);
    });
});

test("the host may always remove a player: a kick mid-hunt drops its link and tickets, and it is not let back in; a leave changes no hunt", async () => {
    await WithKit(async (kit) => {
        CrossRealmParty(kit, "party-kicked");
        const h = Harness(MEMBER, { gameMode: "ISLAND", huntId: "ShatteredIsles_IslandA", isHub: false, partyId: "party-kicked",
            partyMembers: [MEMBER, STRANGER], partyRevision: 1 });
        await RouteP2PHunt(h.context);
        const hunt = [...kit.hunts.hunts.values()].find((entry) => entry.partyId === "party-kicked")!;
        kit.hunts.hunts.get(hunt.sessionId)!.state = "RUNNING";
        const stranger = hunt.roster.find((entry) => entry.accountId === STRANGER)!;

        // The realms module removed the follower (a kick) and told this module.
        kit.realms.members.delete(`${REALM_ID}:${STRANGER}`);
        await HandleRealmEvent({ type: "MEMBER_REMOVED", realmId: REALM_ID, accountId: STRANGER, reason: "KICK", realmName: "Hosty", reasonText: "afk" });
        const drops = Messages(kit, HOST, "REALM_HUNT_PEER_REMOVE");
        assert.deepEqual(drops.map((entry) => [entry.sessionId, entry.payload.accountId, entry.payload.peerId, entry.payload.reason]),
            [[hunt.sessionId, STRANGER, stranger.steamId, "KICKED"]], "the host's launcher drops the player's link");
        assert.deepEqual(Messages(kit, STRANGER, "REALM_REMOVAL_NOTICE").map((entry) => entry.payload.message),
            ["You were kicked from the realm Hosty: afk"]);
        await assert.rejects(IssueSelfAdmissionTicket(STRANGER, hunt.sessionId), (error: any) => error?.code === "REALM_NOT_MEMBER",
            "no new ticket for the hunt");
        // [2026-10-30] Its roster row is marked removed: the host's writes for it are refused at once, with no departed-member grace.
        const removed = kit.hunts.hunts.get(hunt.sessionId)!.roster.find((entry) => entry.accountId === STRANGER)!;
        assert.equal(typeof removed.removedAt, "string");
        assert.equal(HuntRosterRowServed({ ...removed, admissionState: "LOST", disconnectedAt: new Date().toISOString() }, Date.now()), false);

        // A member who only leaves the realm's list keeps its hunt.
        await HandleRealmEvent({ type: "MEMBER_REMOVED", realmId: REALM_ID, accountId: MEMBER, reason: "LEAVE" });
        assert.equal(Messages(kit, HOST, "REALM_HUNT_PEER_REMOVE").length, 1);
        assert.equal(kit.hunts.hunts.get(hunt.sessionId)!.roster.find((entry) => entry.accountId === MEMBER)!.removedAt, undefined,
            "a leave marks no one removed");
    });
});

test("a refused hunt moves nobody: the follower keeps its own realm when the leader's realm cannot start the hunt", async () => {
    await WithKit(async (kit) => {
        CrossRealmParty(kit, "party-refused");
        kit.realms.setServing(REALM_ID, true, false);
        const h = Harness(MEMBER, { gameMode: "ISLAND", huntId: "ShatteredIsles_IslandA", isHub: false, partyId: "party-refused",
            partyMembers: [MEMBER, STRANGER], partyRevision: 1 });
        await RouteP2PHunt(h.context);
        assert.deepEqual(h.cancels.map((entry) => entry.reason), ["REALM_HOST_OFFLINE"]);
        assert.deepEqual(h.cancels[0].accountIds, [MEMBER, STRANGER], "both are told the hunt did not start");
        assert.equal((await kit.realms.presenceOf(STRANGER))?.realmId, OTHER_REALM);
    });
});

test("a party member who is not in a game (no realm presence) stays out of the hunt", async () => {
    await WithKit(async (kit) => {
        kit.addParty("party-away", [MEMBER, FRIEND]);
        kit.linkAccount(MEMBER);
        kit.linkAccount(FRIEND);
        kit.realms.bindPresence(MEMBER, REALM_ID);
        const h = Harness(MEMBER, { gameMode: "ISLAND", huntId: "ShatteredIsles_IslandA", isHub: false, partyId: "party-away",
            partyMembers: [MEMBER, FRIEND], partyRevision: 1 });
        await RouteP2PHunt(h.context);
        const hunt = [...kit.hunts.hunts.values()].find((entry) => entry.partyId === "party-away")!;
        assert.deepEqual(hunt.roster.map((entry) => entry.accountId), [MEMBER]);
        assert.equal(await kit.realms.presenceOf(FRIEND), undefined, "it is not put into the realm either");
    });
});

test("Training takes a follower along too; a Ramsgate request takes only the members already in the realm", async () => {
    await WithKit(async (kit) => {
        CrossRealmParty(kit, "party-training");
        const training = Harness(MEMBER, { gameMode: "SHARED", huntId: "ShatteredIsles_TrainingDojo", partyId: "party-training",
            partyMembers: [MEMBER, STRANGER], partyRevision: 1 });
        assert.deepEqual(await RouteP2PHunt(training.context), { handled: true, result: true });
        assert.ok(training.candidates.has(STRANGER), "the follower waits for the Training hub with the leader");
        assert.equal((await kit.realms.presenceOf(STRANGER))?.realmId, REALM_ID);
    });
    await WithKit(async (kit) => {
        await StartRunningHub(kit);
        CrossRealmParty(kit, "party-ramsgate-cross");
        const ramsgate = Harness(MEMBER, { partyId: "party-ramsgate-cross", partyMembers: [MEMBER, STRANGER], partyRevision: 1 });
        assert.deepEqual(await RouteP2PHunt(ramsgate.context), { handled: true, result: true });
        assert.equal(ramsgate.candidates.has(STRANGER), false, "Ramsgate does not pull a player out of its own realm");
        assert.equal((await kit.realms.presenceOf(STRANGER))?.realmId, OTHER_REALM);
        assert.equal(kit.realms.members.has(`${REALM_ID}:${STRANGER}`), false);
    });
});

