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
import test from "node:test";

import { parseRoomJid, RealmHubRoomAuthority, RoomService } from "./RoomService";
import type { RegisteredConnection } from "./SessionRegistry";

/** A realm directory in memory: which hub room ids belong to which realm, its members and its bans. */
class FakeRealmHubs implements RealmHubRoomAuthority {
    readonly rooms = new Map<string, string>(); // hub room uuid -> realm id
    readonly members = new Set<string>(); // `${realmId}:${accountId}`
    readonly bans = new Set<string>();
    failLookup = false;
    readonly huntMembers = new Set<string>(); // `${sessionId}:${accountId}` of live hosted hunts
    failHuntLookup = false;

    async isHuntSessionMember(sessionId: string, accountId: string): Promise<boolean> {
        if (this.failHuntLookup) throw new Error("hunts unavailable");
        return this.huntMembers.has(`${sessionId}:${accountId}`);
    }
    async realmOfHubRoom(hubRoomId: string): Promise<string | undefined> {
        if (this.failLookup) throw new Error("realms unavailable");
        return this.rooms.get(hubRoomId);
    }
    async isMember(realmId: string, accountId: string): Promise<boolean> { return this.members.has(`${realmId}:${accountId}`); }
    async isBanned(realmId: string, accountId: string): Promise<boolean> { return this.bans.has(`${realmId}:${accountId}`); }
    hubRoomIds(realmId: string): string[] {
        return [...this.rooms.entries()].filter(([, owner]) => owner === realmId).map(([id]) => id);
    }
}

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

const CITY = "City-c069ba56-fe67-40b7-8e19-cb4a4813dc22";
const CITY_BARE = `${CITY}@muc.prod.ol.epicgames.com`;

test("room parser: accepts only the owned MUC domain and a nonempty nick", () => {
    assert.deepEqual(parseRoomJid(`${CITY_BARE}/MysticFox:alice:r1`), {
        roomBare: CITY_BARE,
        roomLocal: CITY,
        nick: "MysticFox:alice:r1",
    });
    assert.equal(parseRoomJid(`${CITY}@evil.example/MysticFox:alice:r1`), undefined);
    assert.deepEqual(parseRoomJid(CITY_BARE), { roomBare: CITY_BARE, roomLocal: CITY, nick: "" });
});

test("dev City MUC: join returns status 110 and groupchat fans out to occupants", async () => {
    const service = new RoomService(true);
    const alice = new FakeConnection("ca", "alice", "ra");
    const bob = new FakeConnection("cb", "bob", "rb");

    const aliceJoin = await service.joinRoom(alice, `${CITY_BARE}/Alice:alice:ra`);
    assert.equal(aliceJoin.length, 1);
    assert.match(aliceJoin[0], /status code="110"/);

    const bobJoin = await service.joinRoom(bob, `${CITY_BARE}/Bob:bob:rb`);
    assert.equal(bobJoin.length, 2); // Alice's occupant presence, then Bob self-presence.
    assert.match(bobJoin[1], /status code="110"/);
    assert.equal(alice.sent.length, 1); // newcomer presence

    service.groupMessage(alice, CITY_BARE, "g1", "hello <city>");
    assert.equal(alice.sent.length, 2);
    assert.equal(bob.sent.length, 1);
    assert.match(bob.sent[0], /type="groupchat"/);
    assert.match(bob.sent[0], /hello &lt;city&gt;/);
});

test("[2026-10-24] a leave is answered to the leaver with its own unavailable presence, so it can join the same room again", async () => {
    const service = new RoomService(true);
    const alice = new FakeConnection("ca", "alice", "ra");
    const bob = new FakeConnection("cb", "bob", "rb");
    await service.joinRoom(alice, `${CITY_BARE}/Alice:alice:ra`);
    await service.joinRoom(bob, `${CITY_BARE}/Bob:bob:rb`);
    alice.sent.length = 0;

    service.leaveRoom(alice, `${CITY_BARE}/Alice:alice:ra`);
    assert.equal(alice.sent.length, 1, "the leaver hears its own exit");
    assert.match(alice.sent[0], /^<presence type="unavailable" from="City-[^"]+\/Alice:alice:ra" to="alice@prod\.ol\.epicgames\.com\/ra">/);
    assert.match(alice.sent[0], /jid="alice@prod\.ol\.epicgames\.com\/ra"/, "the game finds its own user id in the item jid");
    assert.match(alice.sent[0], /<status code="110"\/>/);
    assert.equal(bob.sent.length, 1, "the others hear the leave as before");
    assert.match(bob.sent[0], /type="unavailable"/);
    assert.doesNotMatch(bob.sent[0], /status code="110"/);

    // A leave from a room it is not in (left already, or the server lost it) is answered too: the game's exit never stays pending.
    service.leaveRoom(alice, `${CITY_BARE}/Alice:alice:ra`);
    assert.equal(alice.sent.length, 2);
    assert.match(alice.sent[1], /type="unavailable"[\s\S]*status code="110"/);

    // The same room id joined again (a realm's Ramsgate after a hunt): an occupant again, and its messages are delivered.
    assert.match((await service.joinRoom(alice, `${CITY_BARE}/Alice:alice:ra`)).at(-1) ?? "", /status code="110"/);
    service.groupMessage(alice, CITY_BARE, "g2", "back from the hunt");
    assert.match(bob.sent.at(-1) ?? "", /back from the hunt/);
});

test("City MUC can be disabled outside development", async () => {
    const service = new RoomService(false);
    const alice = new FakeConnection("ca", "alice", "ra");
    const reply = await service.joinRoom(alice, `${CITY_BARE}/Alice:alice:ra`);
    assert.equal(reply.length, 1);
    assert.match(reply[0], /type="error"/);
    assert.match(reply[0], /<not-allowed /);
});

// [2026-10-14 realms S2, design section 7.5] A realm's hub room (City-<hubRoomId>) belongs to its realm.
const HUB = "5f1c0e7a-3d2b-4a6c-9e8f-0123456789ab";
const HUB_BARE = `City-${HUB}@muc.prod.ol.epicgames.com`;

test("a realm's hub room admits its members only, and never a banned one, even with the dev City rule on", async () => {
    const realms = new FakeRealmHubs();
    realms.rooms.set(HUB, "realm-1");
    realms.members.add("realm-1:alice");
    realms.members.add("realm-1:banned");
    realms.bans.add("realm-1:banned");
    const service = new RoomService(true, true, realms);
    const alice = new FakeConnection("ca", "alice", "ra");
    const stranger = new FakeConnection("cs", "stranger", "rs");
    const banned = new FakeConnection("cb", "banned", "rb");

    assert.match((await service.joinRoom(alice, `${HUB_BARE}/A:alice:ra`))[0], /status code="110"/);
    assert.match((await service.joinRoom(stranger, `${HUB_BARE}/S:stranger:rs`))[0], /<not-allowed /);
    assert.match((await service.joinRoom(banned, `${HUB_BARE}/B:banned:rb`))[0], /<not-allowed /);
});

test("a realm's hub room refuses a non-member when the dev City rule is off too; a member still joins", async () => {
    const realms = new FakeRealmHubs();
    realms.rooms.set(HUB, "realm-1");
    realms.members.add("realm-1:alice");
    const service = new RoomService(false, true, realms);
    const alice = new FakeConnection("ca", "alice", "ra");
    const stranger = new FakeConnection("cs", "stranger", "rs");
    assert.match((await service.joinRoom(alice, `${HUB_BARE}/A:alice:ra`))[0], /status code="110"/);
    assert.match((await service.joinRoom(stranger, `${HUB_BARE}/S:stranger:rs`))[0], /<not-allowed /);
});

test("other City rooms keep the dev rule: any user joins with it on, nobody with it off", async () => {
    const realms = new FakeRealmHubs();
    realms.rooms.set(HUB, "realm-1");
    const stranger = new FakeConnection("cs", "stranger", "rs");
    const open = new RoomService(true, true, realms);
    assert.match((await open.joinRoom(stranger, `${CITY_BARE}/S:stranger:rs`))[0], /status code="110"/);
    const closed = new RoomService(false, true, realms);
    assert.match((await closed.joinRoom(stranger, `${CITY_BARE}/S:stranger:rs`))[0], /<not-allowed /);
});

test("a failed realm lookup refuses a City room; it never falls back to the dev rule", async () => {
    const realms = new FakeRealmHubs();
    realms.failLookup = true;
    const service = new RoomService(true, true, realms);
    const stranger = new FakeConnection("cs", "stranger", "rs");
    assert.match((await service.joinRoom(stranger, `${HUB_BARE}/S:stranger:rs`))[0], /<not-allowed /);
});

test("evicting a realm member takes it out of the realm's hub room: the others see it leave, and it can no longer speak there", async () => {
    const realms = new FakeRealmHubs();
    realms.rooms.set(HUB, "realm-1");
    realms.members.add("realm-1:alice");
    realms.members.add("realm-1:bob");
    const service = new RoomService(false, true, realms);
    const alice = new FakeConnection("ca", "alice", "ra");
    const bob = new FakeConnection("cb", "bob", "rb");
    await service.joinRoom(alice, `${HUB_BARE}/A:alice:ra`);
    await service.joinRoom(bob, `${HUB_BARE}/B:bob:rb`);
    const aliceSent = alice.sent.length;

    const bobSent = bob.sent.length;
    service.evictRealmMember("realm-1", "bob");

    assert.equal(alice.sent.length, aliceSent + 1);
    assert.match(alice.sent[alice.sent.length - 1], /type="unavailable"/);
    assert.match(alice.sent[alice.sent.length - 1], /\/B:bob:rb"/);
    // [2026-11-04] The evicted game is told too (its own unavailable presence, status 110), or its MUC client keeps the room as joined.
    assert.equal(bob.sent.length, bobSent + 1);
    assert.match(bob.sent[bob.sent.length - 1], /type="unavailable"[^>]*\/B:bob:rb"[^>]*to="bob@[^"]*\/rb"/);
    assert.match(bob.sent[bob.sent.length - 1], /<status code="110"\/>/);
    service.groupMessage(bob, HUB_BARE, "b1", "still here?");
    assert.equal(alice.sent.length, aliceSent + 1, "the evicted member's message is not delivered");
    // Its rejoin is refused by the membership rule.
    realms.members.delete("realm-1:bob");
    assert.match((await service.joinRoom(bob, `${HUB_BARE}/B:bob:rb`))[0], /<not-allowed /);
});

test("evicting a member of one realm leaves the other realm's rooms and members alone", async () => {
    const realms = new FakeRealmHubs();
    realms.rooms.set(HUB, "realm-1");
    realms.rooms.set("9a7b6c5d-4e3f-4a2b-8c1d-0f9e8d7c6b5a", "realm-2");
    const service = new RoomService(false, true, realms);
    const alice = new FakeConnection("ca", "alice", "ra");
    realms.members.add("realm-2:alice");
    await service.joinRoom(alice, `City-9a7b6c5d-4e3f-4a2b-8c1d-0f9e8d7c6b5a@muc.prod.ol.epicgames.com/A:alice:ra`);
    const before = alice.sent.length;
    service.evictRealmMember("realm-1", "alice");
    assert.equal(alice.sent.length, before);
});

// [2026-10-17] A player-hosted hunt's own city room: the game joins City-<game session id>, which for a hosted hunt is its session id.
const HUNT_SESSION = "cf1f9cbd-5d9e-4952-8ac6-e8fe5e2bdd4b";
const HUNT_CITY_BARE = `City-${HUNT_SESSION}@muc.prod.ol.epicgames.com`;

test("a hosted hunt's city room admits the hunt's players with the dev City rule off, and nobody else", async () => {
    const hunts = new FakeRealmHubs();
    hunts.huntMembers.add(`${HUNT_SESSION}:alice`);
    hunts.huntMembers.add(`${HUNT_SESSION}:bob`);
    const service = new RoomService(false, true, hunts);
    const alice = new FakeConnection("ca", "alice", "ra");
    const bob = new FakeConnection("cb", "bob", "rb");
    const eve = new FakeConnection("ce", "eve", "re");

    assert.match((await service.joinRoom(alice, `${HUNT_CITY_BARE}/Alice:alice:ra`))[0], /status code="110"/);
    const bobJoin = await service.joinRoom(bob, `${HUNT_CITY_BARE}/Bob:bob:rb`);
    assert.match(bobJoin[bobJoin.length - 1], /status code="110"/);
    const eveJoin = await service.joinRoom(eve, `${HUNT_CITY_BARE}/Eve:eve:re`);
    assert.match(eveJoin[0], /type="error"/);

    service.groupMessage(alice, HUNT_CITY_BARE, "g1", "hi");
    assert.ok(bob.sent.some((frame) => /type="groupchat"/.test(frame)), "the other hunt player gets the message");
    assert.equal(eve.sent.length, 0);
});

test("a failed hunt lookup refuses the hunt city room (dev City rule off)", async () => {
    const hunts = new FakeRealmHubs();
    hunts.huntMembers.add(`${HUNT_SESSION}:alice`);
    hunts.failHuntLookup = true;
    const service = new RoomService(false, true, hunts);
    const reply = await service.joinRoom(new FakeConnection("ca", "alice", "ra"), `${HUNT_CITY_BARE}/Alice:alice:ra`);
    assert.match(reply[0], /type="error"/);
});


// [2026-10-21] Server notices: one line from the server to every game in a room, Ramsgate or hunt room first; nobody joins as the server.

test("a server line reaches each game once, in its Ramsgate or hunt room before its party room", async () => {
    const service = new RoomService(true, true);
    const alice = new FakeConnection("ca", "alice", "ra");
    const bob = new FakeConnection("cb", "bob", "rb");
    await service.joinRoom(alice, `${CITY_BARE}/Alice:alice:ra`);
    await service.joinRoom(bob, `${CITY_BARE}/Bob:bob:rb`);
    alice.sent.length = 0;
    bob.sent.length = 0;

    assert.equal(service.broadcastSystemLine("Server restart in 10 minutes"), 2);
    for (const game of [alice, bob]) {
        assert.equal(game.sent.length, 1);
        assert.match(game.sent[0], /type="groupchat"/);
        assert.match(game.sent[0], /from="City-[^"]*\/Mystic%20Paradox:server:system"/);
        assert.match(game.sent[0], /<body>Server restart in 10 minutes<\/body>/);
    }
    assert.equal(service.broadcastSystemLine("   "), 0, "an empty line is not sent");
    assert.equal(new RoomService(true, true).broadcastSystemLine("nobody in a room"), 0);
});

test("[2026-10-26] a server line to named rooms reaches only their games, the room name matched without case", async () => {
    const service = new RoomService(true, true);
    const alice = new FakeConnection("ca", "alice", "ra");
    const bob = new FakeConnection("cb", "bob", "rb");
    const OTHER_BARE = "City-11111111-2222-4333-8444-555555555555@muc.prod.ol.epicgames.com";
    await service.joinRoom(alice, `${CITY_BARE}/Alice:alice:ra`);
    await service.joinRoom(bob, `${OTHER_BARE}/Bob:bob:rb`);
    alice.sent.length = 0;
    bob.sent.length = 0;

    assert.equal(service.broadcastRoomsLine([CITY.toUpperCase().replace("CITY-", "City-")], "[Difficulty] Hard"), 1);
    assert.equal(alice.sent.length, 1);
    assert.match(alice.sent[0], /from="City-[^"]*\/Mystic%20Paradox:server:system"/);
    assert.match(alice.sent[0], /<body>\[Difficulty\] Hard<\/body>/);
    assert.equal(bob.sent.length, 0, "a game in another room is not told");
    assert.equal(service.broadcastRoomsLine([CITY], "  "), 0);
});

test("no game may join as the server", async () => {
    const service = new RoomService(true, true);
    for (const nick of ["Mystic%20Paradox:server:system", "mystic paradox:eve:re", "Eve:server:re", "MYSTIC%20PARADOX:eve:re"]) {
        const reply = await service.joinRoom(new FakeConnection("ce", "eve", "re"), `${CITY_BARE}/${nick}`);
        assert.match(reply[0], /type="error"/, nick);
    }
    const ok = await service.joinRoom(new FakeConnection("ca", "alice", "ra"), `${CITY_BARE}/Alice:alice:ra`);
    assert.match(ok[0], /status code="110"/);
});

// [2026-11-04] A game that reconnects joins again over its new connection; when the old connection is closed later (an idle timeout),
// its teardown must not take the new connection's place in the room (same account, same game resource).
test("closing an old connection leaves a newer connection of the same game in the room", async () => {
    const service = new RoomService(true);
    const alice = new FakeConnection("ca", "alice", "ra");
    const bobOld = new FakeConnection("cb1", "bob", "rb");
    const bobNew = new FakeConnection("cb2", "bob", "rb");
    await service.joinRoom(alice, `${CITY_BARE}/A:alice:ra`);
    await service.joinRoom(bobOld, `${CITY_BARE}/B:bob:rb`);
    await service.joinRoom(bobNew, `${CITY_BARE}/B:bob:rb`);

    service.onConnectionClosed(bobOld);
    const aliceSent = alice.sent.length;
    service.groupMessage(bobNew, CITY_BARE, "n1", "still in");
    assert.equal(alice.sent.length, aliceSent + 1, "the new connection still speaks in the room");
    assert.match(alice.sent[alice.sent.length - 1], /still in/);

    service.onConnectionClosed(bobNew);
    service.groupMessage(bobNew, CITY_BARE, "n2", "gone");
    assert.equal(alice.sent.length, aliceSent + 2, "its own close removes it (one unavailable presence to alice, no message)");
    assert.match(alice.sent[alice.sent.length - 1], /type="unavailable"/);
});
