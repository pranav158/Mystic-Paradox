/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-10-23] Discord pictures in the realm views: the host in the public info, and the members, bans, invites and join requests
// in the host's view. An account without a picture has no avatarUrl, and a failed lookup leaves every view intact.
import assert from "node:assert/strict";
import test from "node:test";
import { SetupRealms } from "./realmsTestKit";

const HOST_PICTURE = "https://cdn.discordapp.com/avatars/111111/0123456789abcdef0123456789abcdef.png?size=128";
const FRIEND_PICTURE = "https://cdn.discordapp.com/avatars/222222/a_0123456789abcdef0123456789abcdef.gif?size=128";
const PICTURES = new Map([["host-1", HOST_PICTURE], ["friend-1", FRIEND_PICTURE]]);

test("the realm views carry each person's Discord picture, and only for accounts that have one", async () => {
    const asked: string[][] = [];
    const { service, create } = SetupRealms({
        avatars: async (ids) => { asked.push(ids); return new Map(ids.filter((id) => PICTURES.has(id)).map((id) => [id, PICTURES.get(id)!])); },
        resolveUsername: async (username) => ({ friendly: "friend-1", pal: "friend-2" } as Record<string, string>)[username.toLowerCase()]
    });
    await create("host-1", "hosty");

    const lookup = await service.getByName("friend-2", "hosty");
    assert.equal(lookup.realm.host.avatarUrl, HOST_PICTURE);

    await service.invitePlayerByUsername("host-1", "Friendly");
    await service.invitePlayerByUsername("host-1", "Pal");
    const hosted = (await service.getMine("host-1")).hosted!;
    assert.equal(hosted.members.find((member) => member.accountId === "host-1")?.avatarUrl, HOST_PICTURE);
    const invites = new Map(hosted.playerInvites.map((invite) => [invite.accountId, invite]));
    assert.equal(invites.get("friend-1")?.avatarUrl, FRIEND_PICTURE);
    assert.equal(invites.get("friend-2")?.avatarUrl, undefined, "no picture: no field");
    assert.ok(!("avatarUrl" in invites.get("friend-2")!));

    const received = await service.listMyPlayerInvites("friend-1");
    assert.equal(received.invites[0].realm.host.avatarUrl, HOST_PICTURE, "the invited player sees the host's picture");

    await service.ban("host-1", "friend-1", "griefing");
    const banned = (await service.getMine("host-1")).hosted!.bans.find((ban) => ban.accountId === "friend-1");
    assert.equal(banned?.avatarUrl, FRIEND_PICTURE);
    assert.ok(asked.length > 0);
});

test("a picture lookup that fails leaves the realm views without pictures, never an error", async () => {
    const { service, create } = SetupRealms({ avatars: async () => { throw new Error("database down"); } });
    await create("host-1", "hosty");
    const hosted = (await service.getMine("host-1")).hosted!;
    assert.equal(hosted.host.displayName, "Hosty");
    assert.equal(hosted.host.avatarUrl, undefined);
    assert.equal((await service.listJoinRequests("host-1")).requests.length, 0);
});
