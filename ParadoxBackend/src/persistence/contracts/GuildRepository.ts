/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { ClientSession } from "mongodb";

// [2026-10-21] Guilds (routes/guild.ts, controllers/guild.ts). A guild document carries its member list (at most 100, the
// shape GET /guild returns); a separate one-row-per-account membership record (_id = account id) makes "one guild per
// account" hold under concurrent writes, as party memberships do. Invites are their own records, one per guild and account.
// Writes run inside the controller's unit of work; a guild write is fenced on the revision it was read at.

export type GuildRank = "member" | "officer" | "leader";

export interface GuildMemberRecord {
    accountId: string;
    rank: GuildRank;
    joinedAt: string;
    updatedAt: string;
}

export interface GuildRecord {
    guildId: string;
    name: string;
    /** Lower case: names are unique in any letter case. */
    nameNormalized: string;
    nameplate: string;
    nameplateNormalized: string;
    leaderAccountId: string;
    maximumMembers: number;
    members: GuildMemberRecord[];
    revision: number;
    createdAt: string;
    updatedAt: string;
}

export interface GuildInviteRecord {
    inviteId: string;
    guildId: string;
    /** The invited account. */
    accountId: string;
    inviterAccountId: string;
    createdAt: string;
}

export type GuildConflictReason =
    | "NAME_TAKEN"
    | "NAMEPLATE_TAKEN"
    | "ALREADY_IN_GUILD"
    | "ALREADY_INVITED"
    | "REVISION_CONFLICT";

/** A write refused by a uniqueness rule or a concurrent change; nothing of that write is stored. */
export class GuildConflictError extends Error {
    constructor(readonly reason: GuildConflictReason) {
        super(`GUILD_CONFLICT: ${reason}`);
        this.name = "GuildConflictError";
    }
}

export interface GuildRepository {
    findById(guildId: string, session?: ClientSession): Promise<GuildRecord | undefined>;
    findByMember(accountId: string, session?: ClientSession): Promise<GuildRecord | undefined>;
    /** The guild using this lower-case name or nameplate, if any. */
    findByNameNormalized(nameNormalized: string, session?: ClientSession): Promise<GuildRecord | undefined>;
    findByNameplateNormalized(nameplateNormalized: string, session?: ClientSession): Promise<GuildRecord | undefined>;
    /** Stores a new guild and a membership for each of its members (NAME_TAKEN, NAMEPLATE_TAKEN, ALREADY_IN_GUILD). */
    create(guild: GuildRecord, session: ClientSession): Promise<void>;
    /**
     * Replaces a guild read at `previous.revision` (REVISION_CONFLICT otherwise) with `next`, whose revision is one higher.
     * Memberships follow the member list: added members get one (ALREADY_IN_GUILD when they hold another), removed ones lose theirs.
     */
    replace(previous: GuildRecord, next: GuildRecord, session: ClientSession): Promise<void>;
    /** Removes the guild, its memberships and its invites. */
    delete(guild: GuildRecord, session: ClientSession): Promise<void>;
    /** Stores an invite (ALREADY_INVITED when this guild already invited the account). */
    createInvite(invite: GuildInviteRecord, session: ClientSession): Promise<void>;
    findInvite(inviteId: string, session?: ClientSession): Promise<GuildInviteRecord | undefined>;
    listInvitesForAccount(accountId: string, session?: ClientSession): Promise<GuildInviteRecord[]>;
    listInvitesForGuild(guildId: string, session?: ClientSession): Promise<GuildInviteRecord[]>;
    /** Returns whether the invite existed. */
    deleteInvite(inviteId: string, session: ClientSession): Promise<boolean>;
}
