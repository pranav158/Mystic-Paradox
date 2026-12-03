/*
 * Original work Copyright (C) 2026 gwog :3 (SyST3MDeV/Undaunted)
 * Modified work Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 *
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { PresenceService } from "./PresenceService";
import type { RegisteredConnection } from "./SessionRegistry";

class FakeConnection implements RegisteredConnection {
    readonly sent: string[] = [];
    constructor(
        readonly connId: string,
        readonly accountId: string,
        readonly resource: string,
    ) {}
    send(frame: string): void { this.sent.push(frame); }
    close(): void { /* no-op */ }
}

class FakeRegistry {
    private readonly byAccount = new Map<string, Map<string, FakeConnection>>();

    bind(conn: FakeConnection): void {
        let resources = this.byAccount.get(conn.accountId);
        if (!resources) {
            resources = new Map<string, FakeConnection>();
            this.byAccount.set(conn.accountId, resources);
        }
        resources.set(conn.resource, conn);
    }

    unbind(conn: FakeConnection): void {
        const resources = this.byAccount.get(conn.accountId);
        if (!resources || resources.get(conn.resource) !== conn) return;
        resources.delete(conn.resource);
        if (resources.size === 0) this.byAccount.delete(conn.accountId);
    }

    isOnline(accountId: string): boolean {
        return (this.byAccount.get(accountId)?.size ?? 0) > 0;
    }

    connectionsFor(accountId: string): RegisteredConnection[] {
        return [...(this.byAccount.get(accountId)?.values() ?? [])];
    }

    connectionFor(accountId: string, resource: string): RegisteredConnection | undefined {
        return this.byAccount.get(accountId)?.get(resource);
    }
}

const friendLookup = async (accountId: string): Promise<string[]> => {
    if (accountId === "alice") return ["bob"];
    if (accountId === "bob") return ["alice"];
    return [];
};

test("additional resources do not replay online presence or snapshots to existing resources", async () => {
    const registry = new FakeRegistry();
    const service = new PresenceService(registry, friendLookup, 1_000);
    const bob = new FakeConnection("cb", "bob", "rb");
    const alice1 = new FakeConnection("ca1", "alice", "ra1");
    const alice2 = new FakeConnection("ca2", "alice", "ra2");
    registry.bind(bob);
    registry.bind(alice1);

    await service.onResourceAvailable("alice", "ra1");
    assert.equal(bob.sent.length, 1, "friend receives the first online transition");
    assert.equal(alice1.sent.length, 1, "new resource receives its friend snapshot");

    registry.bind(alice2);
    await service.onResourceAvailable("alice", "ra2");
    assert.equal(bob.sent.length, 1, "friend does not receive another online transition");
    assert.equal(alice1.sent.length, 1, "existing resource does not receive a repeated snapshot");
    assert.equal(alice2.sent.length, 1, "only the new resource receives the snapshot");
    service.close();
});

test("reconnect within grace preserves logical online state without another friend transition", async () => {
    const registry = new FakeRegistry();
    const service = new PresenceService(registry, friendLookup, 1_000);
    const bob = new FakeConnection("cb", "bob", "rb");
    const alice1 = new FakeConnection("ca1", "alice", "ra1");
    const alice2 = new FakeConnection("ca2", "alice", "ra2");
    registry.bind(bob);
    registry.bind(alice1);

    await service.onResourceAvailable("alice", "ra1");
    registry.unbind(alice1);
    await service.onResourceUnavailable("alice");

    registry.bind(alice2);
    await service.onResourceAvailable("alice", "ra2");
    assert.equal(bob.sent.length, 1, "grace reconnect does not replay Alice's online transition");
    assert.equal(alice2.sent.length, 1, "reconnected resource still receives Bob's snapshot");
    service.close();
});

// [2026-10-21] Rich presence: the game's <status>/<show> are passed on, changes reach friends once, each friend's copy is described
// for that friend, and a new resource learns friends that are inside their reconnect grace.

const CITY = JSON.stringify({ Status: "In the city", bIsPlaying: true });
const HUNT = JSON.stringify({ Status: "In a hunt", bIsPlaying: true });

function StatusOf(frame: string): string | undefined {
    const match = /<status>([^<]*)<\/status>/.exec(frame);
    return match === null ? undefined : match[1].replace(/&quot;/g, "\"");
}

test("the game's status and show reach friends on the online transition, described for each friend", async () => {
    const registry = new FakeRegistry();
    const described: string[] = [];
    const service = new PresenceService(registry, friendLookup, 1_000, async () => {}, async (subject, viewer, status) => {
        described.push(`${subject}->${viewer}`);
        return status.replace("In the city", "In the city (noted)");
    });
    const bob = new FakeConnection("cb", "bob", "rb");
    const alice = new FakeConnection("ca", "alice", "ra");
    registry.bind(bob);
    registry.bind(alice);

    await service.onResourceAvailable("alice", "ra", { status: CITY, show: "away" });
    assert.equal(bob.sent.length, 1);
    assert.match(bob.sent[0], /<show>away<\/show>/);
    assert.equal(JSON.parse(StatusOf(bob.sent[0])!).Status, "In the city (noted)");
    assert.deepEqual(described, ["alice->bob"]);
    service.close();
});

test("a changed presence of an available resource reaches friends once; the same presence again sends nothing", async () => {
    const registry = new FakeRegistry();
    const service = new PresenceService(registry, friendLookup, 1_000);
    const bob = new FakeConnection("cb", "bob", "rb");
    const alice = new FakeConnection("ca", "alice", "ra");
    registry.bind(bob);
    registry.bind(alice);

    await service.onResourceAvailable("alice", "ra", { status: CITY });
    await service.onPresenceUpdate("alice", "ra", { status: CITY });
    assert.equal(bob.sent.length, 1, "the same presence is not sent again");
    await service.onPresenceUpdate("alice", "ra", { status: HUNT });
    assert.equal(bob.sent.length, 2);
    assert.equal(JSON.parse(StatusOf(bob.sent[1])!).Status, "In a hunt");
    assert.equal(alice.sent.length, 1, "Alice's snapshot: Bob's live resource, which sent no presence yet");
    service.close();
});

test("a reconnect within grace with a new activity tells friends; with the same one it tells them nothing", async () => {
    const registry = new FakeRegistry();
    const service = new PresenceService(registry, friendLookup, 1_000);
    const bob = new FakeConnection("cb", "bob", "rb");
    const alice1 = new FakeConnection("ca1", "alice", "ra1");
    const alice2 = new FakeConnection("ca2", "alice", "ra2");
    const alice3 = new FakeConnection("ca3", "alice", "ra3");
    registry.bind(bob);
    registry.bind(alice1);
    await service.onResourceAvailable("alice", "ra1", { status: CITY });

    registry.unbind(alice1);
    await service.onResourceUnavailable("alice");
    registry.bind(alice2);
    await service.onResourceAvailable("alice", "ra2", { status: HUNT });
    assert.equal(bob.sent.length, 2, "travel brought a new activity");
    assert.match(bob.sent[1], /ra2/);

    registry.unbind(alice2);
    await service.onResourceUnavailable("alice");
    registry.bind(alice3);
    await service.onResourceAvailable("alice", "ra3", { status: HUNT });
    assert.equal(bob.sent.length, 2, "same activity: nothing new for Bob");
    service.close();
});

test("a new resource learns a friend who is inside its reconnect grace, with the friend's last presence", async () => {
    const registry = new FakeRegistry();
    const service = new PresenceService(registry, friendLookup, 1_000);
    const bob1 = new FakeConnection("cb1", "bob", "rb1");
    const alice1 = new FakeConnection("ca1", "alice", "ra1");
    const alice2 = new FakeConnection("ca2", "alice", "ra2");
    registry.bind(bob1);
    await service.onResourceAvailable("bob", "rb1", { status: HUNT });
    registry.bind(alice1);
    await service.onResourceAvailable("alice", "ra1", { status: CITY });

    // Bob travels (his socket is gone for a moment) while Alice reconnects too.
    registry.unbind(bob1);
    await service.onResourceUnavailable("bob");
    registry.unbind(alice1);
    await service.onResourceUnavailable("alice");
    registry.bind(alice2);
    await service.onResourceAvailable("alice", "ra2", { status: CITY });

    assert.equal(alice2.sent.length, 1, "Bob is still online for everyone: Alice's new resource is told");
    assert.match(alice2.sent[0], /from="bob@[^"]*\/rb1"/);
    assert.equal(JSON.parse(StatusOf(alice2.sent[0])!).Status, "In a hunt");
    service.close();
});

test("a viewer can be given an online account's last full presence (a new friendship); nothing for an account that is offline", async () => {
    const registry = new FakeRegistry();
    const service = new PresenceService(registry, friendLookup, 1_000, async () => {}, async (subject, viewer, status) =>
        status.replace("In the city", `In the city for ${viewer}`));
    const alice = new FakeConnection("ca", "alice", "ra");
    registry.bind(alice);
    assert.equal(await service.presenceFrameFor("alice", "carol"), undefined, "not online yet");

    await service.onResourceAvailable("alice", "ra", { status: CITY, show: "away" });
    const frame = (await service.presenceFrameFor("alice", "carol"))!;
    assert.match(frame, /from="alice@[^"]*\/ra" to="carol@/);
    assert.match(frame, /<show>away<\/show>/);
    assert.equal(JSON.parse(StatusOf(frame)!).Status, "In the city for carol");
    service.close();
});

// [2026-10-31] Party members who are not friends: the game leaves a party whose other members it has no presence for when they are
// in different places, so they get each other's presence like friends (on every connect, on a change, offline) and when one joins.

/** Alice and Carol share a party (not friends); Alice and Bob are friends and Bob is in it too. */
const partyLookup = async (accountId: string): Promise<string[]> => {
    if (accountId === "alice") return ["bob", "carol"];
    if (accountId === "bob") return ["alice", "carol"];
    if (accountId === "carol") return ["alice", "bob"];
    return [];
};

test("a party member who is not a friend gets the presence on every connect; a friend in the party only on a transition", async () => {
    const registry = new FakeRegistry();
    const service = new PresenceService(registry, friendLookup, 1_000, async () => {}, async (_s, _v, status) => status, partyLookup);
    const bob = new FakeConnection("cb", "bob", "rb");
    const carol = new FakeConnection("cc", "carol", "rc");
    const alice1 = new FakeConnection("ca1", "alice", "ra1");
    const alice2 = new FakeConnection("ca2", "alice", "ra2");
    registry.bind(bob);
    registry.bind(carol);
    registry.bind(alice1);

    await service.onResourceAvailable("alice", "ra1", { status: CITY });
    assert.equal(bob.sent.length, 1, "the friend: the online transition, once");
    assert.equal(carol.sent.length, 1, "the party member who is not a friend gets it too");
    assert.match(carol.sent[0], /from="alice@[^"]*\/ra1" to="carol@/);
    assert.equal(JSON.parse(StatusOf(carol.sent[0])!).Status, "In the city");
    assert.equal(alice1.sent.length, 2, "Alice's new resource learns both: Bob and Carol");
    assert.ok(alice1.sent.some((frame) => /from="carol@/.test(frame)));

    // A travel: the same presence again within grace. Bob hears nothing new; Carol gets it again (she may have joined meanwhile).
    registry.unbind(alice1);
    await service.onResourceUnavailable("alice");
    registry.bind(alice2);
    await service.onResourceAvailable("alice", "ra2", { status: CITY });
    assert.equal(bob.sent.length, 1);
    assert.equal(carol.sent.length, 2);
    assert.match(carol.sent[1], /\/ra2"/);
    service.close();
});

test("a party member who is not a friend gets a changed presence and the offline", async () => {
    const registry = new FakeRegistry();
    const service = new PresenceService(registry, friendLookup, 5, async () => {}, async (_s, _v, status) => status, partyLookup);
    const carol = new FakeConnection("cc", "carol", "rc");
    const alice = new FakeConnection("ca", "alice", "ra");
    registry.bind(carol);
    registry.bind(alice);

    await service.onResourceAvailable("alice", "ra", { status: CITY });
    await service.onPresenceUpdate("alice", "ra", { status: HUNT });
    assert.equal(carol.sent.length, 2);
    assert.equal(JSON.parse(StatusOf(carol.sent[1])!).Status, "In a hunt");

    registry.unbind(alice);
    await service.onResourceUnavailable("alice");
    await delay(20);
    assert.equal(carol.sent.length, 3);
    assert.match(carol.sent[2], /type="unavailable" from="alice@/);
    service.close();
});

test("a join: the joiner and each member who is not its friend learn each other's presence; friends and offline members get nothing", async () => {
    const registry = new FakeRegistry();
    const service = new PresenceService(registry, friendLookup, 1_000);   // no party yet: the join is what tells them
    const bob = new FakeConnection("cb", "bob", "rb");
    const carol = new FakeConnection("cc", "carol", "rc");
    const alice = new FakeConnection("ca", "alice", "ra");
    registry.bind(bob);
    registry.bind(carol);
    registry.bind(alice);
    await service.onResourceAvailable("alice", "ra", { status: CITY, show: "away" });
    const BobBefore = bob.sent.length;
    const CarolBefore = carol.sent.length;
    const AliceBefore = alice.sent.length;
    assert.equal(CarolBefore, 0, "not a friend and not in Alice's party: Carol knows nothing of Alice yet");

    // Alice joins a party of Bob (her friend), Carol (online, has sent no presence) and Dave (offline).
    const Frames = await service.onPartyJoin("alice", ["bob", "carol", "dave", "alice"]);
    assert.equal(Frames, 2, "one frame each way with Carol");
    assert.equal(bob.sent.length, BobBefore, "a friend already has it");
    assert.equal(carol.sent.length, CarolBefore + 1);
    assert.match(carol.sent[CarolBefore], /from="alice@[^"]*\/ra" to="carol@/);
    assert.match(carol.sent[CarolBefore], /<show>away<\/show>/, "Alice's last full presence");
    assert.equal(alice.sent.length, AliceBefore + 1);
    assert.match(alice.sent[AliceBefore], /from="carol@[^"]*\/rc" to="alice@[^"]*"\/>/, "Carol has sent none: a bare frame for her resource");
    service.close();
});

test("a joiner inside its reconnect grace (a travel): the members still get its last presence", async () => {
    const registry = new FakeRegistry();
    const service = new PresenceService(registry, friendLookup, 1_000);
    const carol = new FakeConnection("cc", "carol", "rc");
    const alice = new FakeConnection("ca", "alice", "ra");
    registry.bind(carol);
    registry.bind(alice);
    await service.onResourceAvailable("alice", "ra", { status: HUNT });
    registry.unbind(alice);
    await service.onResourceUnavailable("alice");

    assert.equal(await service.onPartyJoin("alice", ["carol"]), 1, "Carol gets Alice's presence; Alice has no socket to get Carol's");
    assert.equal(JSON.parse(StatusOf(carol.sent[carol.sent.length - 1])!).Status, "In a hunt");
    service.close();
});

test("completed offline transition permits exactly one later online transition", async () => {
    const registry = new FakeRegistry();
    const service = new PresenceService(registry, friendLookup, 5);
    const bob = new FakeConnection("cb", "bob", "rb");
    const alice1 = new FakeConnection("ca1", "alice", "ra1");
    const alice2 = new FakeConnection("ca2", "alice", "ra2");
    registry.bind(bob);
    registry.bind(alice1);

    await service.onResourceAvailable("alice", "ra1");
    registry.unbind(alice1);
    await service.onResourceUnavailable("alice");
    await delay(20);
    assert.match(bob.sent[1], /type="unavailable"/);

    registry.bind(alice2);
    await service.onResourceAvailable("alice", "ra2");
    assert.equal(bob.sent.length, 3);
    assert.doesNotMatch(bob.sent[2], /type="unavailable"/);
    service.close();
});
