/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test, { after } from "node:test";
import { AcceptGuildInvite, CreateGuild, SendGuildInvite } from "../controllers/guild";
import { UsePersistenceForTest } from "../persistence";
import { OpenTestRealm } from "../persistence/sqlite/testSupport";
import { Tables } from "../persistence/sqlite/tables";
import { RoomService } from "./RoomService";
import type { RegisteredConnection } from "./SessionRegistry";

// [2026-10-21] The guild chat room Guild-<guild id>: members of that guild only, by the authenticated account (never the nick),
// and a member who leaves, is removed or whose guild is disbanded leaves the room.

const Opened = OpenTestRealm("guild-rooms");
after(async () => {
    UsePersistenceForTest(undefined);
    await Opened.cleanup();
});
UsePersistenceForTest({ repos: Opened.repos, uow: Opened.uow });

class FakeConnection implements RegisteredConnection {
    readonly sent: string[] = [];
    constructor(readonly connId: string, readonly accountId: string, readonly resource: string) {}
    send(frame: string): void { this.sent.push(frame); }
    close(): void { /* no-op */ }
}

const MUC = "muc.prod.ol.epicgames.com";

async function GuildOfTwo(): Promise<string> {
    await Opened.db.write(undefined, (c) => {
        for (const Id of ["lead", "member", "outsider"]) Tables.accounts.insertIfAbsent(c, Id, { userId: Id, name: Id });
    });
    const Existing = await Opened.repos.guilds.findByMember("lead");
    if (Existing !== undefined) return Existing.guildId;
    const Guild = await CreateGuild("lead", "Chatters", "CHAT");
    await AcceptGuildInvite("member", String((await SendGuildInvite("lead", "member")).id));
    return Guild.guildId;
}

test("a guild room admits the guild's members whatever nick they show, and refuses everyone else", async () => {
    const GuildId = await GuildOfTwo();
    const Room = `Guild-${GuildId}@${MUC}`;
    const service = new RoomService(true, true);
    const lead = new FakeConnection("c1", "lead", "r1");
    const member = new FakeConnection("c2", "member", "r2");
    const outsider = new FakeConnection("c3", "outsider", "r3");

    assert.match((await service.joinRoom(lead, `${Room}/Lead:lead:r1`))[0], /status code="110"/);
    assert.match((await service.joinRoom(member, `${Room}/Member:member:r2`)).at(-1)!, /status code="110"/);
    // The nick claims a member; the account is not one.
    assert.match((await service.joinRoom(outsider, `${Room}/Member:member:r3`))[0], /<not-allowed /);
    assert.match((await service.joinRoom(lead, `Guild-not-this-guild@${MUC}/Lead:lead:r1`))[0], /<not-allowed /);

    const before = member.sent.length;
    service.groupMessage(lead, Room, "m1", "hello guild");
    assert.equal(member.sent.length, before + 1);
    assert.match(member.sent.at(-1)!, /<body>hello guild<\/body>/);
});

test("a removed member leaves the guild room, and a disbanded guild's room empties", async () => {
    const GuildId = await GuildOfTwo();
    const Room = `Guild-${GuildId}@${MUC}`;
    const service = new RoomService(true, true);
    const lead = new FakeConnection("c1", "lead", "r1");
    const member = new FakeConnection("c2", "member", "r2");
    await service.joinRoom(lead, `${Room}/Lead:lead:r1`);
    await service.joinRoom(member, `${Room}/Member:member:r2`);

    const leadBefore = lead.sent.length;
    service.evictGuildMember(GuildId, "member");
    assert.match(lead.sent.at(-1)!, /type="unavailable"/);
    assert.equal(lead.sent.length, leadBefore + 1);
    service.groupMessage(member, Room, "m2", "still here?");
    assert.equal(lead.sent.length, leadBefore + 1, "an evicted member's message is not delivered");

    await service.joinRoom(member, `${Room}/Member:member:r2`);
    service.evictGuildRoom(GuildId);
    const memberBefore = member.sent.length;
    service.groupMessage(lead, Room, "m3", "anyone?");
    assert.equal(member.sent.length, memberBefore, "nobody is left in a disbanded guild's room");
});
