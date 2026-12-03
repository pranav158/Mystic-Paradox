/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import crypto from "node:crypto";
import type { ClientSession } from "mongodb";
import {
    GetRepositories,
    GetUnitOfWork,
    GuildConflictError,
    GuildInviteRecord,
    GuildMemberRecord,
    GuildRank,
    GuildRecord,
    RepositoryProvider
} from "../persistence";
import { IsRuntimeRosterTarget } from "../security/runtimeRoster";
import { AssertUsernameAllowed } from "../security/usernamePolicy";

// [2026-10-21] The game's guild service (routes/guild.ts). The rules and the error codes follow the original service: the game
// maps each `code` string to its own guild error (name taken, nameplate invalid, not in a guild, ...), so the codes must be
// exactly these. Ranks and what each may do are the original service's permission table.

export const GUILD_MAXIMUM_MEMBERS = 100;
/** Pending invites one guild may have out at once. */
export const GUILD_MAXIMUM_PENDING_INVITES = 50;

export const GUILD_NAME_PATTERN = /^[A-Za-z0-9]{4,15}$/;
export const GUILD_NAMEPLATE_PATTERN = /^[A-Za-z0-9]{2,6}$/;
/** More than six of one letter in a row. */
const REPEATED_LETTERS = /([a-z])\1{6}/i;

export const GUILD_RANKS: readonly GuildRank[] = ["member", "officer", "leader"];

export const GUILD_PERMISSIONS: Record<GuildRank, readonly string[]> = {
    leader: ["members.view", "members.update", "members.delete", "invites.view", "invites.create", "invites.delete", "guild.delete"],
    officer: ["members.view", "invites.view", "invites.create", "invites.delete", "members.delete"],
    member: ["members.view"]
};

const RANK_ORDER: Record<GuildRank, number> = { member: 1, officer: 2, leader: 3 };

export const GuildErrorCodes = {
    InsufficientPrivileges: "SlyAdorableQuillshot",
    NotInGuild: "ExcludedAdorableQuillshot",
    NameInvalid: "ObedientAdorableQuillshot",
    NameTaken: "SeizedAdorableQuillshot",
    NameProfane: "NastyAdorableQuillshot",
    NameRepeatedLetters: "LetteredAdorableQuillshot",
    NameplateInvalid: "DutifulAdorableQuillshot",
    NameplateTaken: "CapturedAdorableQuillshot",
    NameplateProfane: "DirtyAdorableQuillshot",
    AlreadyInAGuild: "OccupiedAdorableQuillshot",
    AlreadyInThisGuild: "ClonedAdorableQuillshot",
    AlreadyInvited: "RedundantAdorableQuillshot",
    GuildFull: "StuffedAdorableQuillshot",
    InviteNotFound: "UninvitedAdorableQuillshot",
    LeaderCannotLeave: "ChiefAdorableQuillshot",
    InvalidRank: "DocileAdorableQuillshot"
} as const;

/** A refusal the route sends as `{ code, message, payload: null }` with this status. */
export class GuildApiError extends Error {
    constructor(readonly status: number, readonly code: string, message: string) {
        super(message);
        this.name = "GuildApiError";
    }
}

const Refuse = {
    privileges: () => new GuildApiError(403, GuildErrorCodes.InsufficientPrivileges, "Insufficient guild privileges."),
    notInAGuild: (accountId: string) => new GuildApiError(404, GuildErrorCodes.NotInGuild, `Account ${accountId} is not in a guild.`),
    notInGuild: (accountId: string, guildId: string) =>
        new GuildApiError(404, GuildErrorCodes.NotInGuild, `Account ${accountId} is not in guild ${guildId}.`),
    accountNotFound: (accountId: string) => new GuildApiError(404, GuildErrorCodes.NotInGuild, `Account ${accountId} not found.`),
    alreadyInAGuild: (accountId: string) => new GuildApiError(409, GuildErrorCodes.AlreadyInAGuild, `Account ${accountId} is already in a guild.`),
    alreadyInThisGuild: (accountId: string, guildId: string) =>
        new GuildApiError(409, GuildErrorCodes.AlreadyInThisGuild, `Account ${accountId} is already in guild ${guildId}.`),
    alreadyInvited: (accountId: string, guildId: string) =>
        new GuildApiError(409, GuildErrorCodes.AlreadyInvited, `Account ${accountId} is already invited to guild ${guildId}.`),
    full: (guildId: string) => new GuildApiError(409, GuildErrorCodes.GuildFull, `Guild ${guildId} is full.`),
    inviteNotFound: (inviteId: string) => new GuildApiError(404, GuildErrorCodes.InviteNotFound, `Guild invitation ${inviteId} not found.`),
    nameTaken: (name: string) => new GuildApiError(409, GuildErrorCodes.NameTaken, `Guild name ${name} is already in use.`),
    nameplateTaken: (nameplate: string) => new GuildApiError(409, GuildErrorCodes.NameplateTaken, `Guild nameplate ${nameplate} is already in use.`)
};

function Can(rank: GuildRank, permission: string): boolean {
    return GUILD_PERMISSIONS[rank]?.includes(permission) === true;
}

/** The game's date form: ISO 8601 to the second, UTC, without a zone suffix. */
export function GuildApiDate(iso: string): string {
    return iso.slice(0, 19);
}

function MemberOf(guild: GuildRecord, accountId: string): GuildMemberRecord | undefined {
    return guild.members.find((member) => member.accountId === accountId);
}

/**
 * The account a guild create or validate acts for, or the refusal. The game's hub server sends the create for the player it hosts:
 * a realm host may name a player of its own session only; a trusted game server names the leader; a player acts for itself.
 */
export function GuildActingAccount(authData: any, claimed: unknown): string | GuildApiError {
    const Claimed = typeof claimed === "string" && claimed.length > 0 ? claimed : undefined;
    if (authData?.IsPlayerHostRuntime === true) {
        return Claimed !== undefined && IsRuntimeRosterTarget(authData, Claimed) ? Claimed : Refuse.privileges();
    }
    if (authData?.IsGameserver === true && Claimed !== undefined) return Claimed;
    const Own = typeof authData?.userId === "string" && authData.userId.length > 0 ? authData.userId as string : undefined;
    if (Own === undefined || (Claimed !== undefined && Claimed !== Own)) return Refuse.privileges();
    return Own;
}

// ---- payloads (the captured shapes) ----

export function GuildPayload(guild: GuildRecord): Record<string, unknown> {
    return {
        created_date: GuildApiDate(guild.createdAt),
        id: guild.guildId,
        last_modified_date: GuildApiDate(guild.updatedAt),
        leader_account_id: guild.leaderAccountId,
        maximum_guild_members: guild.maximumMembers,
        members: guild.members.map((member) => ({
            joined_date: GuildApiDate(member.joinedAt),
            last_modified_date: GuildApiDate(member.updatedAt),
            phx_account_id: member.accountId,
            rank: member.rank
        })),
        name: guild.name,
        nameplate: guild.nameplate
    };
}

function MemberPayload(guildId: string, member: GuildMemberRecord): Record<string, unknown> {
    return {
        guild: guildId,
        joined_date: GuildApiDate(member.joinedAt),
        last_modified_date: GuildApiDate(member.updatedAt),
        phx_account_id: member.accountId,
        rank: member.rank
    };
}

// ---- name rules ----

function IsInappropriate(text: string): boolean {
    try {
        AssertUsernameAllowed(text);
        return false;
    } catch {
        return true;
    }
}

/** Pure: the format and word rules for a name and nameplate (no uniqueness). Throws the first refusal. */
export function CheckGuildNameRules(name: string, nameplate: string): void {
    if (!GUILD_NAME_PATTERN.test(name)) {
        throw new GuildApiError(400, GuildErrorCodes.NameInvalid, "Guild name must contain 4-15 english letters and digits.");
    }
    if (REPEATED_LETTERS.test(name)) {
        throw new GuildApiError(400, GuildErrorCodes.NameRepeatedLetters, "Guild name may not contain more than 6 of the same letter in a row.");
    }
    if (!GUILD_NAMEPLATE_PATTERN.test(nameplate)) {
        throw new GuildApiError(400, GuildErrorCodes.NameplateInvalid, "Guild nameplate must contain 2-6 english letters and digits.");
    }
    if (IsInappropriate(name)) throw new GuildApiError(400, GuildErrorCodes.NameProfane, "Guild name is inappropriate.");
    if (IsInappropriate(nameplate)) throw new GuildApiError(400, GuildErrorCodes.NameplateProfane, "Guild nameplate is inappropriate.");
}

function Text(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

// ---- transactions ----

function IsRetryable(error: unknown): boolean {
    return error instanceof GuildConflictError && error.reason === "REVISION_CONFLICT";
}

/** Runs one guild change in the unit of work; a concurrent change to the same guild is retried twice. */
async function WithGuildTransaction<T>(action: (repos: RepositoryProvider, session: ClientSession) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
        try {
            return await GetUnitOfWork().withTransaction(action);
        } catch (error) {
            if (attempt >= 3 || !IsRetryable(error)) throw error;
        }
    }
}

function Next(guild: GuildRecord, now: string, change: Partial<GuildRecord>): GuildRecord {
    return { ...guild, ...change, revision: guild.revision + 1, updatedAt: now };
}

async function AccountExists(accountId: string): Promise<boolean> {
    const Repos = GetRepositories();
    if ((await Repos.launcherAccounts.findByUserId(accountId)) !== undefined) return true;
    return (await Repos.accounts.findByUserId(accountId)) !== undefined;
}

// ---- operations ----

/** POST /guild/validate: the name rules, both names free, and the leader not in a guild. */
export async function ValidateGuildCreate(leaderId: string, rawName: unknown, rawNameplate: unknown): Promise<void> {
    const Name = Text(rawName);
    const Nameplate = Text(rawNameplate);
    CheckGuildNameRules(Name, Nameplate);
    const Guilds = GetRepositories().guilds;
    if ((await Guilds.findByNameNormalized(Name.toLowerCase())) !== undefined) throw Refuse.nameTaken(Name);
    if ((await Guilds.findByNameplateNormalized(Nameplate.toLowerCase())) !== undefined) throw Refuse.nameplateTaken(Nameplate);
    if ((await Guilds.findByMember(leaderId)) !== undefined) throw Refuse.alreadyInAGuild(leaderId);
}

/** POST /guild: a new guild led by `leaderId`. */
export async function CreateGuild(leaderId: string, rawName: unknown, rawNameplate: unknown, now = new Date().toISOString()): Promise<GuildRecord> {
    const Name = Text(rawName);
    const Nameplate = Text(rawNameplate);
    CheckGuildNameRules(Name, Nameplate);
    const Guild: GuildRecord = {
        guildId: crypto.randomUUID(),
        name: Name,
        nameNormalized: Name.toLowerCase(),
        nameplate: Nameplate,
        nameplateNormalized: Nameplate.toLowerCase(),
        leaderAccountId: leaderId,
        maximumMembers: GUILD_MAXIMUM_MEMBERS,
        members: [{ accountId: leaderId, rank: "leader", joinedAt: now, updatedAt: now }],
        revision: 1,
        createdAt: now,
        updatedAt: now
    };
    try {
        await WithGuildTransaction(async (repos, session) => {
            if ((await repos.guilds.findByMember(leaderId, session)) !== undefined) throw Refuse.alreadyInAGuild(leaderId);
            await repos.guilds.create(Guild, session);
            // A new guild's leader no longer needs the invites it had.
            for (const Invite of await repos.guilds.listInvitesForAccount(leaderId, session)) await repos.guilds.deleteInvite(Invite.inviteId, session);
        });
    } catch (error) {
        if (error instanceof GuildConflictError) {
            if (error.reason === "NAME_TAKEN") throw Refuse.nameTaken(Name);
            if (error.reason === "NAMEPLATE_TAKEN") throw Refuse.nameplateTaken(Nameplate);
            if (error.reason === "ALREADY_IN_GUILD") throw Refuse.alreadyInAGuild(leaderId);
        }
        throw error;
    }
    return Guild;
}

/** GET /guild: the account's guild, or undefined (204). */
export async function GetGuildForAccount(accountId: string): Promise<GuildRecord | undefined> {
    return GetRepositories().guilds.findByMember(accountId);
}

/** GET /guild/invite/player: the invites the account received, with each guild's name. */
export async function ListReceivedGuildInvites(accountId: string): Promise<Record<string, unknown>[]> {
    const Guilds = GetRepositories().guilds;
    const Out: Record<string, unknown>[] = [];
    for (const Invite of await Guilds.listInvitesForAccount(accountId)) {
        const Guild = await Guilds.findById(Invite.guildId);
        if (Guild === undefined) continue;
        Out.push({
            guild_id: Invite.guildId,
            guild_name: Guild.name,
            id: Invite.inviteId,
            invite_date: GuildApiDate(Invite.createdAt),
            inviter_account_id: Invite.inviterAccountId
        });
    }
    return Out;
}

/** GET /guild/invite/guild: the invites the account's guild sent (officers and the leader). */
export async function ListSentGuildInvites(accountId: string): Promise<{ guild_id: string; invites: Record<string, unknown>[] }> {
    const Guilds = GetRepositories().guilds;
    const Guild = await Guilds.findByMember(accountId);
    if (Guild === undefined) throw Refuse.notInAGuild(accountId);
    if (!Can(MemberOf(Guild, accountId)?.rank ?? "member", "invites.view")) throw Refuse.privileges();
    return {
        guild_id: Guild.guildId,
        invites: (await Guilds.listInvitesForGuild(Guild.guildId)).map((Invite) => ({
            id: Invite.inviteId,
            invite_date: GuildApiDate(Invite.createdAt),
            inviter_account_id: Invite.inviterAccountId,
            phx_account_id: Invite.accountId
        }))
    };
}

/** PUT /guild/invite/:accountId */
export async function SendGuildInvite(actorId: string, targetId: string, now = new Date().toISOString()): Promise<Record<string, unknown>> {
    if (!(await AccountExists(targetId))) {
        // Checked first so an unknown id never reaches storage.
        const Guild = await GetRepositories().guilds.findByMember(actorId);
        if (Guild === undefined) throw Refuse.notInAGuild(actorId);
        throw Refuse.accountNotFound(targetId);
    }
    const Invite = await WithGuildTransaction(async (repos, session) => {
        const Guild = await repos.guilds.findByMember(actorId, session);
        if (Guild === undefined) throw Refuse.notInAGuild(actorId);
        if (!Can(MemberOf(Guild, actorId)?.rank ?? "member", "invites.create")) throw Refuse.privileges();
        if (MemberOf(Guild, targetId) !== undefined) throw Refuse.alreadyInThisGuild(targetId, Guild.guildId);
        if (Guild.members.length >= Guild.maximumMembers) throw Refuse.full(Guild.guildId);
        const Pending = await repos.guilds.listInvitesForGuild(Guild.guildId, session);
        if (Pending.some((invite) => invite.accountId === targetId)) throw Refuse.alreadyInvited(targetId, Guild.guildId);
        if (Pending.length >= GUILD_MAXIMUM_PENDING_INVITES) throw Refuse.full(Guild.guildId);
        const Record_: GuildInviteRecord = {
            inviteId: crypto.randomUUID(),
            guildId: Guild.guildId,
            accountId: targetId,
            inviterAccountId: actorId,
            createdAt: now
        };
        try {
            await repos.guilds.createInvite(Record_, session);
        } catch (error) {
            if (error instanceof GuildConflictError && error.reason === "ALREADY_INVITED") throw Refuse.alreadyInvited(targetId, Guild.guildId);
            throw error;
        }
        return Record_;
    });
    return {
        guild: Invite.guildId,
        id: Invite.inviteId,
        invite_date: GuildApiDate(Invite.createdAt),
        inviter_account_id: Invite.inviterAccountId,
        phx_account_id: Invite.accountId
    };
}

/** POST /guild/invite/accept/:inviteId: the account joins as a member. */
export async function AcceptGuildInvite(accountId: string, inviteId: string, now = new Date().toISOString()): Promise<GuildRecord> {
    try {
        return await WithGuildTransaction(async (repos, session) => {
            const Invite = await repos.guilds.findInvite(inviteId, session);
            if (Invite === undefined || Invite.accountId !== accountId) throw Refuse.inviteNotFound(inviteId);
            if ((await repos.guilds.findByMember(accountId, session)) !== undefined) throw Refuse.alreadyInAGuild(accountId);
            const Guild = await repos.guilds.findById(Invite.guildId, session);
            if (Guild === undefined) throw Refuse.inviteNotFound(inviteId);
            if (Guild.members.length >= Guild.maximumMembers) throw Refuse.full(Guild.guildId);
            const Joined = Next(Guild, now, {
                members: [...Guild.members, { accountId, rank: "member", joinedAt: now, updatedAt: now }]
            });
            await repos.guilds.replace(Guild, Joined, session);
            await repos.guilds.deleteInvite(inviteId, session);
            return Joined;
        });
    } catch (error) {
        if (error instanceof GuildConflictError && error.reason === "ALREADY_IN_GUILD") throw Refuse.alreadyInAGuild(accountId);
        throw error;
    }
}

/** DELETE /guild/invite/:inviteId: the invited account declines, or an officer or the leader withdraws it. */
export async function DeleteGuildInvite(accountId: string, inviteId: string): Promise<void> {
    await WithGuildTransaction(async (repos, session) => {
        const Invite = await repos.guilds.findInvite(inviteId, session);
        if (Invite === undefined) throw Refuse.inviteNotFound(inviteId);
        if (Invite.accountId !== accountId) {
            const Guild = await repos.guilds.findById(Invite.guildId, session);
            const Rank = Guild === undefined ? undefined : MemberOf(Guild, accountId)?.rank;
            if (Rank === undefined) throw Refuse.inviteNotFound(inviteId);
            if (!Can(Rank, "invites.delete")) throw Refuse.privileges();
        }
        await repos.guilds.deleteInvite(inviteId, session);
    });
}

/** DELETE /guild/player: the account leaves (a leader hands over first). Returns the guild left. */
export async function LeaveGuild(accountId: string, now = new Date().toISOString()): Promise<string> {
    return WithGuildTransaction(async (repos, session) => {
        const Guild = await repos.guilds.findByMember(accountId, session);
        if (Guild === undefined) throw Refuse.notInAGuild(accountId);
        if (Guild.leaderAccountId === accountId) {
            throw new GuildApiError(400, GuildErrorCodes.LeaderCannotLeave, "Guild leader cannot leave the guild. Use /guild/rank to change leaders.");
        }
        await repos.guilds.replace(Guild, Next(Guild, now, { members: Guild.members.filter((member) => member.accountId !== accountId) }), session);
        return Guild.guildId;
    });
}

/** DELETE /guild/player/:accountId: an officer removes a member, the leader anyone else. Returns the guild. */
export async function KickGuildMember(actorId: string, targetId: string, now = new Date().toISOString()): Promise<string> {
    return WithGuildTransaction(async (repos, session) => {
        const Guild = await repos.guilds.findByMember(actorId, session);
        if (Guild === undefined) throw Refuse.notInAGuild(actorId);
        const ActorRank = MemberOf(Guild, actorId)?.rank ?? "member";
        if (!Can(ActorRank, "members.delete")) throw Refuse.privileges();
        const Target = MemberOf(Guild, targetId);
        if (Target === undefined) throw Refuse.notInAGuild(targetId);
        if (targetId === actorId || RANK_ORDER[Target.rank] >= RANK_ORDER[ActorRank]) throw Refuse.privileges();
        await repos.guilds.replace(Guild, Next(Guild, now, { members: Guild.members.filter((member) => member.accountId !== targetId) }), session);
        return Guild.guildId;
    });
}

/** PUT /guild/rank/:accountId/:rank: the leader sets a rank; making someone leader hands the guild over (the old leader becomes an officer). */
export async function ChangeGuildRank(actorId: string, targetId: string, rawRank: string, now = new Date().toISOString()): Promise<Record<string, unknown>> {
    const Rank = rawRank.toLowerCase() as GuildRank;
    if (!GUILD_RANKS.includes(Rank)) {
        const Valid = GUILD_RANKS.slice().reverse().map((rank) => `'${rank}': [${GUILD_PERMISSIONS[rank].map((p) => `'${p}'`).join(", ")}]`).join(", ");
        throw new GuildApiError(400, GuildErrorCodes.InvalidRank, `Invalid rank ${rawRank}. Valid values are [{${Valid}}].`);
    }
    return WithGuildTransaction(async (repos, session) => {
        const Guild = await repos.guilds.findByMember(actorId, session);
        if (Guild === undefined) throw Refuse.notInAGuild(actorId);
        if (!Can(MemberOf(Guild, actorId)?.rank ?? "member", "members.update")) throw Refuse.privileges();
        const Target = MemberOf(Guild, targetId);
        if (Target === undefined) throw Refuse.notInAGuild(targetId);
        if (Target.accountId === Guild.leaderAccountId) {
            if (Rank !== "leader") {
                throw new GuildApiError(400, GuildErrorCodes.LeaderCannotLeave, "Guild leader cannot be demoted. Promote a different member to leader instead.");
            }
            return MemberPayload(Guild.guildId, Target);
        }
        if (Target.rank === Rank) return MemberPayload(Guild.guildId, Target);

        const Members = Guild.members.map((member) => {
            if (member.accountId === targetId) return { ...member, rank: Rank, updatedAt: now };
            if (Rank === "leader" && member.accountId === Guild.leaderAccountId) return { ...member, rank: "officer" as const, updatedAt: now };
            return member;
        });
        const Changed = Next(Guild, now, { members: Members, leaderAccountId: Rank === "leader" ? targetId : Guild.leaderAccountId });
        await repos.guilds.replace(Guild, Changed, session);
        return MemberPayload(Guild.guildId, MemberOf(Changed, targetId)!);
    });
}

/** DELETE /guild/:guildId: the leader disbands the guild. Returns the accounts that were in it. */
export async function DisbandGuild(actorId: string, guildId: string): Promise<string[]> {
    return WithGuildTransaction(async (repos, session) => {
        const Guild = await repos.guilds.findByMember(actorId, session);
        if (Guild === undefined || Guild.guildId !== guildId) throw Refuse.notInGuild(actorId, guildId);
        if (!Can(MemberOf(Guild, actorId)?.rank ?? "member", "guild.delete")) throw Refuse.privileges();
        await repos.guilds.delete(Guild, session);
        return Guild.members.map((member) => member.accountId);
    });
}

/** XMPP: whether the account is a member of this guild (the Guild-<id> chat room). */
export async function IsGuildMember(guildId: string, accountId: string): Promise<boolean> {
    return (await GetRepositories().guilds.findByMember(accountId))?.guildId === guildId;
}
