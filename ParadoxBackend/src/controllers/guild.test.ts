/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test, { after } from "node:test";
import { GuildRecord, UsePersistenceForTest } from "../persistence";
import { GuildWithoutAccount } from "../persistence/mapping/guildMembership";
import { Collections } from "../persistence/mongo/collections";
import { AccountDeletionContext, CoreAccountDeletionSteps } from "../persistence/mongo/accountDeletionPlan";
import { RemoveAccountFromGuilds } from "../persistence/sqlite/repositories/SqliteGuildRepository";
import { OpenTestRealm, TestRealm } from "../persistence/sqlite/testSupport";
import { Tables } from "../persistence/sqlite/tables";
import {
    AcceptGuildInvite,
    ChangeGuildRank,
    CheckGuildNameRules,
    CreateGuild,
    DeleteGuildInvite,
    DisbandGuild,
    GuildActingAccount,
    GetGuildForAccount,
    GuildApiError,
    GuildErrorCodes,
    GuildPayload,
    KickGuildMember,
    LeaveGuild,
    ListReceivedGuildInvites,
    ListSentGuildInvites,
    SendGuildInvite,
    ValidateGuildCreate
} from "./guild";

// [2026-10-21] Guilds (controllers/guild.ts) on a SQLite realm: the name rules and the original service's error codes, the invite,
// rank and membership rules, disbanding, and what an account deletion does to a guild.

const Cleanups: Array<() => Promise<void>> = [];
after(async () => {
    UsePersistenceForTest(undefined);
    for (const Cleanup of Cleanups) await Cleanup();
});

async function Realm(label: string, accounts: string[]): Promise<TestRealm> {
    const Opened = OpenTestRealm(label);
    Cleanups.push(Opened.cleanup);
    UsePersistenceForTest({ repos: Opened.repos, uow: Opened.uow });
    await Opened.db.write(undefined, (c) => {
        for (const Id of accounts) Tables.accounts.insert(c, Id, { userId: Id, name: Id });
    });
    return Opened;
}

async function Code(run: () => Promise<unknown>): Promise<{ status: number; code: string; message: string }> {
    try {
        await run();
    } catch (error) {
        if (error instanceof GuildApiError) return { status: error.status, code: error.code, message: error.message };
        throw error;
    }
    assert.fail("expected a guild refusal");
}

function SyncCode(run: () => void): string {
    try {
        run();
    } catch (error) {
        if (error instanceof GuildApiError) return error.code;
        throw error;
    }
    return "accepted";
}

test("name rules: the original service's lengths, characters, repeated letters and word filter, each with its own code", () => {
    assert.equal(SyncCode(() => CheckGuildNameRules("Emberhold", "EMBR")), "accepted");
    assert.equal(SyncCode(() => CheckGuildNameRules("Abc", "EMBR")), GuildErrorCodes.NameInvalid);
    assert.equal(SyncCode(() => CheckGuildNameRules("ThisNameIsTooLong", "EMBR")), GuildErrorCodes.NameInvalid);
    assert.equal(SyncCode(() => CheckGuildNameRules("Ember Hold", "EMBR")), GuildErrorCodes.NameInvalid);
    assert.equal(SyncCode(() => CheckGuildNameRules("Aaaaaaab", "EMBR")), GuildErrorCodes.NameRepeatedLetters);
    assert.equal(SyncCode(() => CheckGuildNameRules("Aaaaaab", "EMBR")), "accepted");
    assert.equal(SyncCode(() => CheckGuildNameRules("Emberhold", "E")), GuildErrorCodes.NameplateInvalid);
    assert.equal(SyncCode(() => CheckGuildNameRules("Emberhold", "EMBERS7")), GuildErrorCodes.NameplateInvalid);
    assert.equal(SyncCode(() => CheckGuildNameRules("Emberhold", "EM-B")), GuildErrorCodes.NameplateInvalid);
    assert.equal(SyncCode(() => CheckGuildNameRules("Sh1tLords", "EMBR")), GuildErrorCodes.NameProfane);
    assert.equal(SyncCode(() => CheckGuildNameRules("Emberhold", "SH1T")), GuildErrorCodes.NameplateProfane);
});

test("create: the guild payload has the captured shape; names are unique in any case; one guild per account", async () => {
    await Realm("guild-create", ["account-a", "account-b"]);
    await ValidateGuildCreate("account-a", "Emberhold", "EMBR");
    const Guild = await CreateGuild("account-a", " Emberhold ", "EMBR", "2026-10-21T10:00:00.123Z");
    const Payload = GuildPayload(Guild) as any;
    assert.equal(Payload.name, "Emberhold");
    assert.equal(Payload.nameplate, "EMBR");
    assert.equal(Payload.leader_account_id, "account-a");
    assert.equal(Payload.maximum_guild_members, 100);
    assert.equal(Payload.created_date, "2026-10-21T10:00:00");
    assert.deepEqual(Payload.members, [
        { joined_date: "2026-10-21T10:00:00", last_modified_date: "2026-10-21T10:00:00", phx_account_id: "account-a", rank: "leader" }
    ]);
    assert.equal((await GetGuildForAccount("account-a"))?.guildId, Guild.guildId);
    assert.equal(await GetGuildForAccount("account-b"), undefined);

    assert.deepEqual(await Code(() => ValidateGuildCreate("account-b", "EMBERHOLD", "XYZ")), {
        status: 409, code: GuildErrorCodes.NameTaken, message: "Guild name EMBERHOLD is already in use."
    });
    assert.equal((await Code(() => CreateGuild("account-b", "Other", "embr"))).code, GuildErrorCodes.NameplateTaken);
    assert.equal((await Code(() => CreateGuild("account-a", "Second", "SEC"))).code, GuildErrorCodes.AlreadyInAGuild);
    assert.equal((await Code(() => ValidateGuildCreate("account-a", "Second", "SEC"))).code, GuildErrorCodes.AlreadyInAGuild);
    await CreateGuild("account-b", "Second", "SEC");
});

test("invites: officers and the leader send them; duplicates, members and unknown accounts are refused; accept and decline", async () => {
    await Realm("guild-invites", ["lead", "officer", "member", "guest", "other"]);
    const Guild = await CreateGuild("lead", "Ironclad", "IRON");

    assert.equal((await Code(() => SendGuildInvite("guest", "other"))).code, GuildErrorCodes.NotInGuild);
    const ToOfficer = await SendGuildInvite("lead", "officer");
    assert.equal(ToOfficer.guild, Guild.guildId);
    assert.equal(ToOfficer.phx_account_id, "officer");
    assert.equal((await Code(() => SendGuildInvite("lead", "officer"))).code, GuildErrorCodes.AlreadyInvited);
    assert.equal((await Code(() => SendGuildInvite("lead", "lead"))).code, GuildErrorCodes.AlreadyInThisGuild);
    assert.deepEqual(await Code(() => SendGuildInvite("lead", "nobody")), {
        status: 404, code: GuildErrorCodes.NotInGuild, message: "Account nobody not found."
    });

    const Received = await ListReceivedGuildInvites("officer");
    assert.equal(Received.length, 1);
    assert.equal(Received[0].guild_name, "Ironclad");
    assert.equal(Received[0].inviter_account_id, "lead");
    assert.equal((await ListSentGuildInvites("lead")).invites.length, 1);

    assert.equal((await Code(() => AcceptGuildInvite("other", String(ToOfficer.id)))).code, GuildErrorCodes.InviteNotFound);
    const Joined = await AcceptGuildInvite("officer", String(ToOfficer.id));
    assert.deepEqual(Joined.members.map((m) => [m.accountId, m.rank]), [["lead", "leader"], ["officer", "member"]]);
    assert.deepEqual(await ListReceivedGuildInvites("officer"), []);
    await ChangeGuildRank("lead", "officer", "officer");

    // A member may not invite or see the guild's invites; an officer may.
    const ToMember = await SendGuildInvite("officer", "member");
    await AcceptGuildInvite("member", String(ToMember.id));
    assert.equal((await Code(() => SendGuildInvite("member", "guest"))).code, GuildErrorCodes.InsufficientPrivileges);
    assert.equal((await Code(() => ListSentGuildInvites("member"))).code, GuildErrorCodes.InsufficientPrivileges);

    // Decline (the invited account), withdraw (an officer), and a member cannot withdraw.
    const ToGuest = await SendGuildInvite("officer", "guest");
    assert.equal((await Code(() => DeleteGuildInvite("member", String(ToGuest.id)))).code, GuildErrorCodes.InsufficientPrivileges);
    assert.equal((await Code(() => DeleteGuildInvite("other", String(ToGuest.id)))).code, GuildErrorCodes.InviteNotFound);
    await DeleteGuildInvite("guest", String(ToGuest.id));
    assert.equal((await Code(() => DeleteGuildInvite("guest", String(ToGuest.id)))).code, GuildErrorCodes.InviteNotFound);
    const Again = await SendGuildInvite("lead", "guest");
    await DeleteGuildInvite("officer", String(Again.id));

    // An account in another guild may be invited, but must leave before it can accept.
    await CreateGuild("other", "Elsewhere", "ELSE");
    const ToOther = await SendGuildInvite("lead", "other");
    assert.equal((await Code(() => AcceptGuildInvite("other", String(ToOther.id)))).code, GuildErrorCodes.AlreadyInAGuild);
});

test("a full guild refuses invites and joins", async () => {
    const Opened = await Realm("guild-full", ["lead", "first", "second"]);
    const Guild = await CreateGuild("lead", "Smallhall", "SMAL");
    const Invite = await SendGuildInvite("lead", "first");
    const Second = await SendGuildInvite("lead", "second");
    await Opened.uow.withTransaction(async (repos, session) => {
        const Current = (await repos.guilds.findById(Guild.guildId, session))!;
        await repos.guilds.replace(Current, { ...Current, maximumMembers: 2, revision: Current.revision + 1 }, session);
    });
    await AcceptGuildInvite("first", String(Invite.id));
    assert.equal((await Code(() => AcceptGuildInvite("second", String(Second.id)))).code, GuildErrorCodes.GuildFull);
    await Opened.db.write(undefined, (c) => Tables.accounts.insert(c, "third", { userId: "third" }));
    assert.equal((await Code(() => SendGuildInvite("lead", "third"))).code, GuildErrorCodes.GuildFull);
});

test("leave, kick and ranks follow the permission table; making someone leader hands the guild over", async () => {
    await Realm("guild-ranks", ["lead", "officer", "member", "member2", "outsider"]);
    await CreateGuild("lead", "Stormwall", "STRM");
    for (const Id of ["officer", "member", "member2"]) await AcceptGuildInvite(Id, String((await SendGuildInvite("lead", Id)).id));
    await ChangeGuildRank("lead", "officer", "officer");

    const Invalid = await Code(() => ChangeGuildRank("lead", "member", "captain"));
    assert.equal(Invalid.code, GuildErrorCodes.InvalidRank);
    assert.match(Invalid.message, /^Invalid rank captain\. Valid values are \[\{'leader': \['members.view'/);
    assert.equal((await Code(() => ChangeGuildRank("officer", "member", "officer"))).code, GuildErrorCodes.InsufficientPrivileges);
    assert.equal((await Code(() => ChangeGuildRank("lead", "outsider", "officer"))).code, GuildErrorCodes.NotInGuild);
    assert.equal((await Code(() => ChangeGuildRank("lead", "lead", "member"))).code, GuildErrorCodes.LeaderCannotLeave);

    // Kicks: a member never, an officer only members, never yourself or the leader.
    assert.equal((await Code(() => KickGuildMember("member", "member2"))).code, GuildErrorCodes.InsufficientPrivileges);
    assert.equal((await Code(() => KickGuildMember("officer", "lead"))).code, GuildErrorCodes.InsufficientPrivileges);
    assert.equal((await Code(() => KickGuildMember("officer", "officer"))).code, GuildErrorCodes.InsufficientPrivileges);
    assert.equal((await Code(() => KickGuildMember("officer", "outsider"))).code, GuildErrorCodes.NotInGuild);
    await KickGuildMember("officer", "member2");
    assert.equal(await GetGuildForAccount("member2"), undefined);

    // Leaving: the leader must hand over first.
    assert.deepEqual(await Code(() => LeaveGuild("lead")), {
        status: 400, code: GuildErrorCodes.LeaderCannotLeave, message: "Guild leader cannot leave the guild. Use /guild/rank to change leaders."
    });
    assert.equal((await Code(() => LeaveGuild("outsider"))).code, GuildErrorCodes.NotInGuild);

    const Handover = await ChangeGuildRank("lead", "member", "leader");
    assert.equal(Handover.rank, "leader");
    const After = (await GetGuildForAccount("lead"))!;
    assert.equal(After.leaderAccountId, "member");
    assert.deepEqual(After.members.map((m) => [m.accountId, m.rank]), [["lead", "officer"], ["officer", "officer"], ["member", "leader"]]);
    await LeaveGuild("lead");
    assert.equal(await GetGuildForAccount("lead"), undefined);
    assert.equal((await GetGuildForAccount("member"))?.members.length, 2);
});

test("disband: the leader only, its own guild only; members, invites and the names are freed", async () => {
    await Realm("guild-disband", ["lead", "member", "guest", "outsider"]);
    const Guild = await CreateGuild("lead", "Ashfall", "ASH");
    await AcceptGuildInvite("member", String((await SendGuildInvite("lead", "member")).id));
    await SendGuildInvite("lead", "guest");

    assert.equal((await Code(() => DisbandGuild("member", Guild.guildId))).code, GuildErrorCodes.InsufficientPrivileges);
    assert.deepEqual(await Code(() => DisbandGuild("outsider", Guild.guildId)), {
        status: 404, code: GuildErrorCodes.NotInGuild, message: `Account outsider is not in guild ${Guild.guildId}.`
    });
    assert.deepEqual((await DisbandGuild("lead", Guild.guildId)).sort(), ["lead", "member"]);
    assert.equal(await GetGuildForAccount("lead"), undefined);
    assert.equal(await GetGuildForAccount("member"), undefined);
    assert.deepEqual(await ListReceivedGuildInvites("guest"), []);
    await CreateGuild("member", "Ashfall", "ASH");
});

function SampleGuild(): GuildRecord {
    const At = "2026-10-21T10:00:00.000Z";
    return {
        guildId: "guild-1", name: "Sample", nameNormalized: "sample", nameplate: "SMP", nameplateNormalized: "smp",
        leaderAccountId: "lead", maximumMembers: 100, revision: 4, createdAt: At, updatedAt: At,
        members: [
            { accountId: "lead", rank: "leader", joinedAt: At, updatedAt: At },
            { accountId: "early", rank: "member", joinedAt: At, updatedAt: At },
            { accountId: "officer", rank: "officer", joinedAt: At, updatedAt: At }
        ]
    };
}

test("account deletion: a leader is replaced by the first officer, else the first member; the last member takes the guild along", () => {
    const Now = "2026-10-22T00:00:00.000Z";
    const WithoutLeader = GuildWithoutAccount(SampleGuild(), "lead", Now)!;
    assert.equal(WithoutLeader.leaderAccountId, "officer");
    assert.deepEqual(WithoutLeader.members.map((m) => [m.accountId, m.rank]), [["early", "member"], ["officer", "leader"]]);
    assert.equal(WithoutLeader.revision, 5);

    const NoOfficer = { ...SampleGuild(), members: SampleGuild().members.filter((m) => m.rank !== "officer") };
    assert.equal(GuildWithoutAccount(NoOfficer, "lead", Now)!.leaderAccountId, "early");
    assert.equal(GuildWithoutAccount(SampleGuild(), "early", Now)!.leaderAccountId, "lead");
    const Alone = { ...SampleGuild(), members: [SampleGuild().members[0]] };
    assert.equal(GuildWithoutAccount(Alone, "lead", Now), undefined);
});

test("account deletion on SQLite: the account leaves its guild and its invites go; a guild of one goes with it", async () => {
    const Opened = await Realm("guild-erase", ["lead", "officer", "guest", "solo"]);
    const Guild = await CreateGuild("lead", "Keepers", "KEEP");
    await AcceptGuildInvite("officer", String((await SendGuildInvite("lead", "officer")).id));
    await ChangeGuildRank("lead", "officer", "officer");
    await SendGuildInvite("lead", "guest");
    const Solo = await CreateGuild("solo", "Lonely", "LONE");

    await Opened.db.write(undefined, (c) => RemoveAccountFromGuilds(c, "lead", "2026-10-22T00:00:00.000Z"));
    const After = (await GetGuildForAccount("officer"))!;
    assert.equal(After.guildId, Guild.guildId);
    assert.equal(After.leaderAccountId, "officer");
    assert.equal(await GetGuildForAccount("lead"), undefined);
    assert.deepEqual(await ListReceivedGuildInvites("guest"), []);

    await Opened.db.write(undefined, (c) => RemoveAccountFromGuilds(c, "solo", "2026-10-22T00:00:00.000Z"));
    assert.equal(await Opened.repos.guilds.findById(Solo.guildId), undefined);
    await CreateGuild("guest", "Lonely", "LONE");
});

test("account deletion on MongoDB: the plan removes or updates guilds, the membership and the invites, all keyed to the account", () => {
    const Context: AccountDeletionContext = { userId: "user-1", characterIds: [], ownedRealmIds: [], pseudonymousId: "p-1", now: "2026-10-22T00:00:00.000Z" };
    const Steps = CoreAccountDeletionSteps().filter((step) => [Collections.Guilds, Collections.GuildMemberships, Collections.GuildInvites]
        .includes(step.collection as never));
    assert.deepEqual(Steps.map((step) => `${step.kind}:${step.collection}`), [
        "delete:guilds", "update:guilds", "delete:guildMemberships", "delete:guildInvites"
    ]);
    assert.deepEqual(Steps[0].match(Context), { members: { $size: 1 }, "members.accountId": "user-1" });
    assert.deepEqual(Steps[2].match(Context), { _id: "user-1" });
    assert.deepEqual(Steps[3].match(Context), { $or: [{ accountId: "user-1" }, { inviterAccountId: "user-1" }] });
    const Pipeline = JSON.stringify((Steps[1] as { update(c: AccountDeletionContext): unknown }).update(Context));
    assert.match(Pipeline, /"officer"/);
    assert.match(Pipeline, /\$revision/);
});

// Who a guild create or validate acts for: the hub server sends the create for the player it hosts.
const HOST = { IsPlayerHostRuntime: true, IsGameserver: false, userId: "host-1", RuntimeRosterAccountIds: ["host-1", "player-1"] };

test("a realm host acts for a player of its session, never for anyone else or without naming one", () => {
    assert.equal(GuildActingAccount(HOST, "player-1"), "player-1");
    for (const Claimed of ["stranger", undefined, ""]) {
        const Result = GuildActingAccount(HOST, Claimed);
        assert.ok(Result instanceof GuildApiError);
        assert.equal(Result.code, GuildErrorCodes.InsufficientPrivileges);
        assert.equal(Result.status, 403);
    }
    assert.ok(GuildActingAccount({ ...HOST, RuntimeRosterAccountIds: undefined }, "player-1") instanceof GuildApiError);
});

test("a player acts for itself only; naming nobody means itself", () => {
    assert.equal(GuildActingAccount({ userId: "player-1" }, "player-1"), "player-1");
    assert.equal(GuildActingAccount({ userId: "player-1" }, undefined), "player-1");
    assert.ok(GuildActingAccount({ userId: "player-1" }, "player-2") instanceof GuildApiError);
    assert.ok(GuildActingAccount({}, undefined) instanceof GuildApiError);
});

test("a trusted game server names the leader", () => {
    assert.equal(GuildActingAccount({ IsGameserver: true }, "player-3"), "player-3");
});
