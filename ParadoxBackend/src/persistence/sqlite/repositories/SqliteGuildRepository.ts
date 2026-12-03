/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { ClientSession } from "mongodb";
import {
    GuildConflictError,
    GuildInviteRecord,
    GuildRecord,
    GuildRepository
} from "../../contracts/GuildRepository";
import { GuildWithoutAccount } from "../../mapping/guildMembership";
import { GuildFromDocument, GuildInviteFromDocument } from "../../mongo/repositories/MongoGuildRepository";
import { Conn, SqliteDatabase } from "../database";
import { Doc } from "../docTable";
import { Tables } from "../tables";

// [2026-10-21] Guilds in SQLite, a port of MongoGuildRepository. Each method is one atomic write (a savepoint inside the
// controller's unit of work), so the uniqueness checks below and the writes that follow cannot be interleaved; the UNIQUE
// indexes (schema.ts) stand behind them.

function FindById(c: Conn, guildId: string): GuildRecord | undefined {
    return GuildFromDocument(Tables.guilds.get(c, guildId));
}

function InsertMembership(c: Conn, accountId: string, guildId: string, joinedAt: string): void {
    if (!Tables.guildMemberships.insertIfAbsent(c, accountId, { guildId, joinedAt })) throw new GuildConflictError("ALREADY_IN_GUILD");
}

function DeleteGuildRows(c: Conn, guildId: string): void {
    Tables.guilds.deleteById(c, guildId);
    Tables.guildMemberships.delete(c, "guildId = ?", [guildId]);
    Tables.guildInvites.delete(c, "guildId = ?", [guildId]);
}

/**
 * [2026-10-21] The account-deletion counterpart of MongoDB's guild steps (accountDeletionPlan.ts): the account leaves its guild
 * (a new leader when it led, the guild removed when it was alone) and its invites, sent or received, go. Returns the rows changed.
 */
export function RemoveAccountFromGuilds(c: Conn, accountId: string, now: string): number {
    let Changed = 0;
    const Membership = Tables.guildMemberships.get(c, accountId);
    const Guild = typeof Membership?.guildId === "string" ? FindById(c, Membership.guildId) : undefined;
    if (Guild !== undefined) {
        const Next = GuildWithoutAccount(Guild, accountId, now);
        if (Next === undefined) {
            DeleteGuildRows(c, Guild.guildId);
        } else {
            const Row = Tables.guilds.row(c, Guild.guildId);
            const { guildId: _guildId, ...Document } = Next;
            if (Row === undefined || !Tables.guilds.replaceFrom(c, Row, Document)) throw new GuildConflictError("REVISION_CONFLICT");
        }
        Changed += 1;
    }
    Changed += Tables.guildMemberships.deleteById(c, accountId);
    Changed += Tables.guildInvites.delete(c, "accountId = ? OR inviterAccountId = ?", [accountId, accountId]);
    return Changed;
}

export class SqliteGuildRepository implements GuildRepository {
    constructor(private readonly db: SqliteDatabase) {}

    async findById(guildId: string, session?: ClientSession): Promise<GuildRecord | undefined> {
        return this.db.read(session, (c) => FindById(c, guildId));
    }

    async findByMember(accountId: string, session?: ClientSession): Promise<GuildRecord | undefined> {
        return this.db.read(session, (c) => {
            const Membership = Tables.guildMemberships.get(c, accountId);
            return typeof Membership?.guildId === "string" ? FindById(c, Membership.guildId) : undefined;
        });
    }

    async findByNameNormalized(nameNormalized: string, session?: ClientSession): Promise<GuildRecord | undefined> {
        return this.db.read(session, (c) => GuildFromDocument(Tables.guilds.findOne(c, "nameNormalized = ?", [nameNormalized])));
    }

    async findByNameplateNormalized(nameplateNormalized: string, session?: ClientSession): Promise<GuildRecord | undefined> {
        return this.db.read(session, (c) => GuildFromDocument(Tables.guilds.findOne(c, "nameplateNormalized = ?", [nameplateNormalized])));
    }

    async create(guild: GuildRecord, session: ClientSession): Promise<void> {
        await this.db.write(session, (c) => {
            if (Tables.guilds.count(c, "nameNormalized = ?", [guild.nameNormalized]) > 0) throw new GuildConflictError("NAME_TAKEN");
            if (Tables.guilds.count(c, "nameplateNormalized = ?", [guild.nameplateNormalized]) > 0) throw new GuildConflictError("NAMEPLATE_TAKEN");
            const { guildId, ...Document } = guild;
            if (!Tables.guilds.insertIfAbsent(c, guildId, Document as Doc)) throw new GuildConflictError("REVISION_CONFLICT");
            for (const Member of guild.members) InsertMembership(c, Member.accountId, guildId, Member.joinedAt);
        });
    }

    async replace(previous: GuildRecord, next: GuildRecord, session: ClientSession): Promise<void> {
        await this.db.write(session, (c) => {
            const Row = Tables.guilds.row(c, previous.guildId);
            if (Row === undefined || Row.doc.revision !== previous.revision) throw new GuildConflictError("REVISION_CONFLICT");
            const { guildId, ...Document } = next;
            if (!Tables.guilds.replaceFrom(c, Row, Document as Doc)) throw new GuildConflictError("REVISION_CONFLICT");

            const Before = new Set(previous.members.map((member) => member.accountId));
            const After = new Set(next.members.map((member) => member.accountId));
            for (const Member of next.members) {
                if (!Before.has(Member.accountId)) InsertMembership(c, Member.accountId, guildId, Member.joinedAt);
            }
            for (const AccountId of Before) {
                if (!After.has(AccountId)) Tables.guildMemberships.delete(c, "_id = ? AND guildId = ?", [AccountId, guildId]);
            }
        });
    }

    async delete(guild: GuildRecord, session: ClientSession): Promise<void> {
        await this.db.write(session, (c) => {
            const Row = Tables.guilds.row(c, guild.guildId);
            if (Row === undefined || Row.doc.revision !== guild.revision) throw new GuildConflictError("REVISION_CONFLICT");
            DeleteGuildRows(c, guild.guildId);
        });
    }

    async createInvite(invite: GuildInviteRecord, session: ClientSession): Promise<void> {
        await this.db.write(session, (c) => {
            if (Tables.guildInvites.count(c, "guildId = ? AND accountId = ?", [invite.guildId, invite.accountId]) > 0) {
                throw new GuildConflictError("ALREADY_INVITED");
            }
            const { inviteId, ...Document } = invite;
            Tables.guildInvites.insert(c, inviteId, Document as Doc);
        });
    }

    async findInvite(inviteId: string, session?: ClientSession): Promise<GuildInviteRecord | undefined> {
        return this.db.read(session, (c) => {
            const Doc_ = Tables.guildInvites.get(c, inviteId);
            return Doc_ === undefined ? undefined : GuildInviteFromDocument(Doc_);
        });
    }

    async listInvitesForAccount(accountId: string, session?: ClientSession): Promise<GuildInviteRecord[]> {
        return this.db.read(session, (c) => Tables.guildInvites.find(c, "accountId = ?", [accountId], { orderBy: "createdAt, rowid" })
            .map(GuildInviteFromDocument));
    }

    async listInvitesForGuild(guildId: string, session?: ClientSession): Promise<GuildInviteRecord[]> {
        return this.db.read(session, (c) => Tables.guildInvites.find(c, "guildId = ?", [guildId], { orderBy: "createdAt, rowid" })
            .map(GuildInviteFromDocument));
    }

    async deleteInvite(inviteId: string, session: ClientSession): Promise<boolean> {
        return this.db.write(session, (c) => Tables.guildInvites.deleteById(c, inviteId) > 0);
    }
}
