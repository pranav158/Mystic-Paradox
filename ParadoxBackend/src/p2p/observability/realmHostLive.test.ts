/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { LivePresenceRow, LiveSessionRow, LoadRealmHostLive, RealmHostLiveSource } from "./realmHostLive";

// [2026-10-18] The operator's live view of realm hosts: each host's hubs and hunts and who is connected to them now.

const NOW = new Date("2026-10-18T06:00:00.000Z");

const HUB: LiveSessionRow = { sessionId: "hub-1", generation: 2, state: "RUNNING", hostAccountId: "host-1", realmId: "realm-1",
    sessionKind: "REALM_HUB", hubKind: "RAMSGATE", createdAt: "2026-10-18T05:00:00.000Z", roster: [] };
const HUNT: LiveSessionRow = { sessionId: "hunt-1", generation: 1, state: "RUNNING", hostAccountId: "host-1", realmId: "realm-1",
    mapPath: "/Game/Maps/Island", createdAt: "2026-10-18T05:30:00.000Z", roster: [
        { accountId: "host-1", admissionState: "ADMITTED" },
        { accountId: "member-2", admissionState: "ADMITTED" },
        { accountId: "member-3", admissionState: "ADMITTED", returnedToHubAt: "2026-10-18T05:50:00.000Z" },
        { accountId: "member-4", admissionState: "LOST", disconnectedAt: "2026-10-18T05:55:00.000Z" }
    ] };
const OTHER: LiveSessionRow = { sessionId: "hub-2", generation: 1, state: "STARTING", hostAccountId: "host-2", sessionKind: "REALM_HUB",
    hubKind: "TRAINING", roster: [] };

function Source(sessions: LiveSessionRow[], presence: LivePresenceRow[]): RealmHostLiveSource & { asked: unknown[] } {
    const asked: unknown[] = [];
    return {
        asked,
        async liveSessions() { return sessions; },
        async hubPresence(pairs) {
            asked.push(pairs);
            return presence.filter((row) => pairs.some((pair) => pair.sessionId === row.sessionId && pair.generation === row.generation));
        },
        async displayNames(ids) { return new Map(ids.filter((id) => id !== "member-4").map((id) => [id, `Name of ${id}`])); }
    };
}

test("a hub lists its live presence rows, a hunt its roster less the members back in a hub; hosts are ordered by players", async () => {
    const source = Source([OTHER, HUB, HUNT], [
        { sessionId: "hub-1", generation: 2, accountId: "host-1", state: "ADMITTED", requestedAt: "2026-10-18T05:00:00.000Z", admittedAt: "2026-10-18T05:00:01.000Z" },
        { sessionId: "hub-1", generation: 2, accountId: "member-3", state: "ADMITTED", requestedAt: "2026-10-18T05:50:00.000Z", admittedAt: "2026-10-18T05:50:05.000Z" },
        { sessionId: "hub-1", generation: 2, accountId: "member-5", state: "TICKETED", requestedAt: "2026-10-18T05:59:00.000Z", expiresAt: "2026-10-18T06:01:00.000Z" },
        { sessionId: "hub-1", generation: 2, accountId: "member-6", state: "PENDING", requestedAt: "2026-10-18T05:40:00.000Z", expiresAt: "2026-10-18T05:41:00.000Z" },
        { sessionId: "hub-1", generation: 1, accountId: "member-7", state: "ADMITTED", requestedAt: "2026-10-18T04:00:00.000Z" }
    ]);
    const view = await LoadRealmHostLive(source, NOW);
    assert.equal(view.observedAt, NOW.toISOString());
    assert.deepEqual(view.hosts.map((host) => host.hostAccountId), ["host-1", "host-2"]);
    const [host] = view.hosts;
    assert.equal(host.hostName, "Name of host-1");
    assert.equal(host.connected, 3, "host-1, member-2 and member-3, each counted once");

    const hub = host.sessions.find((session) => session.sessionId === "hub-1")!;
    assert.equal(hub.kind, "RAMSGATE");
    assert.deepEqual(hub.players.map((player) => [player.accountId, player.state, player.connected, player.isHost]), [
        ["host-1", "ADMITTED", true, true],
        ["member-3", "ADMITTED", true, false],
        ["member-5", "TICKETED", false, false]
    ], "the expired PENDING row and the old generation's row are left out");
    assert.equal(hub.connected, 2);

    const hunt = host.sessions.find((session) => session.sessionId === "hunt-1")!;
    assert.equal(hunt.kind, "HUNT");
    assert.equal(hunt.mapPath, "/Game/Maps/Island");
    assert.deepEqual(hunt.players.map((player) => [player.accountId, player.connected]), [["host-1", true], ["member-2", true], ["member-4", false]]);
    assert.equal(hunt.players[2].displayName, null, "an account without a name keeps its id only");
    assert.equal(hunt.players[2].since, "2026-10-18T05:55:00.000Z");

    assert.equal(view.hosts[1].sessions[0].kind, "TRAINING");
    assert.equal(view.hosts[1].connected, 0);
    assert.deepEqual(source.asked, [[{ sessionId: "hub-2", generation: 1 }, { sessionId: "hub-1", generation: 2 }]], "presence is read for hubs only");
    assert.equal(view.truncated, false);
});

test("no live session: no hosts, and no presence read", async () => {
    const source = Source([], []);
    const view = await LoadRealmHostLive(source, NOW);
    assert.deepEqual(view.hosts, []);
    assert.deepEqual(source.asked, []);
});
