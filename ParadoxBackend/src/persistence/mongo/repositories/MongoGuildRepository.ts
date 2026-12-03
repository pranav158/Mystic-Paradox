/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { ClientSession, MongoServerError } from "mongodb";
import {
    GuildConflictError,
    GuildConflictReason,
    GuildInviteRecord,
    GuildRecord,
    GuildRepository
} from "../../contracts/GuildRepository";
import { Collections } from "../collections";
import { GetMongoDb } from "../client";

// [2026-10-21] Guilds in MongoDB (contracts/GuildRepository.ts). The unique indexes (indexes.ts) carry the rules: guild name and
// nameplate (lower case), one membership per account (_id), one invite per guild and account.

export function GuildFromDocument(doc: Record<string, any> | null | undefined): GuildRecord | undefined {
    if (doc == undefined) return undefined;
    const { _id, ...Rest } = doc;
    return { ...Rest, guildId: String(_id), members: Array.isArray(Rest.members) ? Rest.members : [] } as GuildRecord;
}

export function GuildInviteFromDocument(doc: Record<string, any>): GuildInviteRecord {
    const { _id, ...Rest } = doc;
    return { ...Rest, inviteId: String(_id) } as GuildInviteRecord;
}

/** The conflict a duplicate-key error stands for, from the index it hit. */
function DuplicateReason(error: unknown, fallback: GuildConflictReason): GuildConflictReason | undefined {
    if (!(error instanceof MongoServerError) || error.code !== 11000) return undefined;
    const Keys = Object.keys((error as { keyPattern?: Record<string, unknown> }).keyPattern ?? {});
    if (Keys.includes("nameNormalized")) return "NAME_TAKEN";
    if (Keys.includes("nameplateNormalized")) return "NAMEPLATE_TAKEN";
    return fallback;
}

export class MongoGuildRepository implements GuildRepository {
    async findById(guildId: string, session?: ClientSession): Promise<GuildRecord | undefined> {
        const Db = await GetMongoDb();
        return GuildFromDocument(await Db.collection(Collections.Guilds).findOne({ _id: { $eq: guildId as never } }, { session }));
    }

    async findByMember(accountId: string, session?: ClientSession): Promise<GuildRecord | undefined> {
        const Db = await GetMongoDb();
        const Membership = await Db.collection(Collections.GuildMemberships).findOne({ _id: { $eq: accountId as never } }, { session });
        if (Membership == undefined || typeof Membership.guildId !== "string") return undefined;
        return this.findById(Membership.guildId, session);
    }

    async findByNameNormalized(nameNormalized: string, session?: ClientSession): Promise<GuildRecord | undefined> {
        const Db = await GetMongoDb();
        return GuildFromDocument(await Db.collection(Collections.Guilds).findOne({ nameNormalized: { $eq: nameNormalized } }, { session }));
    }

    async findByNameplateNormalized(nameplateNormalized: string, session?: ClientSession): Promise<GuildRecord | undefined> {
        const Db = await GetMongoDb();
        return GuildFromDocument(await Db.collection(Collections.Guilds).findOne({ nameplateNormalized: { $eq: nameplateNormalized } }, { session }));
    }

    async create(guild: GuildRecord, session: ClientSession): Promise<void> {
        const Db = await GetMongoDb();
        const { guildId, ...Document } = guild;
        try {
            await Db.collection(Collections.Guilds).insertOne({ _id: guildId as never, ...Document }, { session });
        } catch (error) {
            const Reason = DuplicateReason(error, "NAME_TAKEN");
            if (Reason !== undefined) throw new GuildConflictError(Reason);
            throw error;
        }
        for (const Member of guild.members) {
            await this.insertMembership(Member.accountId, guildId, Member.joinedAt, session);
        }
    }

    async replace(previous: GuildRecord, next: GuildRecord, session: ClientSession): Promise<void> {
        const Db = await GetMongoDb();
        const { guildId, ...Document } = next;
        const Result = await Db.collection(Collections.Guilds).replaceOne(
            { _id: { $eq: previous.guildId as never }, revision: { $eq: previous.revision } },
            Document,
            { session }
        );
        if (Result.matchedCount !== 1) throw new GuildConflictError("REVISION_CONFLICT");

        const Before = new Set(previous.members.map((member) => member.accountId));
        const After = new Set(next.members.map((member) => member.accountId));
        for (const Member of next.members) {
            if (!Before.has(Member.accountId)) await this.insertMembership(Member.accountId, guildId, Member.joinedAt, session);
        }
        const Removed = [...Before].filter((accountId) => !After.has(accountId));
        if (Removed.length > 0) {
            await Db.collection(Collections.GuildMemberships).deleteMany({ _id: { $in: Removed as never[] }, guildId: { $eq: guildId } }, { session });
        }
    }

    async delete(guild: GuildRecord, session: ClientSession): Promise<void> {
        const Db = await GetMongoDb();
        const Result = await Db.collection(Collections.Guilds).deleteOne(
            { _id: { $eq: guild.guildId as never }, revision: { $eq: guild.revision } },
            { session }
        );
        if (Result.deletedCount !== 1) throw new GuildConflictError("REVISION_CONFLICT");
        await Db.collection(Collections.GuildMemberships).deleteMany({ guildId: { $eq: guild.guildId } }, { session });
        await Db.collection(Collections.GuildInvites).deleteMany({ guildId: { $eq: guild.guildId } }, { session });
    }

    async createInvite(invite: GuildInviteRecord, session: ClientSession): Promise<void> {
        const Db = await GetMongoDb();
        const { inviteId, ...Document } = invite;
        try {
            await Db.collection(Collections.GuildInvites).insertOne({ _id: inviteId as never, ...Document }, { session });
        } catch (error) {
            if (DuplicateReason(error, "ALREADY_INVITED") !== undefined) throw new GuildConflictError("ALREADY_INVITED");
            throw error;
        }
    }

    async findInvite(inviteId: string, session?: ClientSession): Promise<GuildInviteRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.GuildInvites).findOne({ _id: { $eq: inviteId as never } }, { session });
        return Doc == undefined ? undefined : GuildInviteFromDocument(Doc);
    }

    async listInvitesForAccount(accountId: string, session?: ClientSession): Promise<GuildInviteRecord[]> {
        const Db = await GetMongoDb();
        const Docs = await Db.collection(Collections.GuildInvites).find({ accountId: { $eq: accountId } }, { session }).sort({ createdAt: 1 }).toArray();
        return Docs.map(GuildInviteFromDocument);
    }

    async listInvitesForGuild(guildId: string, session?: ClientSession): Promise<GuildInviteRecord[]> {
        const Db = await GetMongoDb();
        const Docs = await Db.collection(Collections.GuildInvites).find({ guildId: { $eq: guildId } }, { session }).sort({ createdAt: 1 }).toArray();
        return Docs.map(GuildInviteFromDocument);
    }

    async deleteInvite(inviteId: string, session: ClientSession): Promise<boolean> {
        const Db = await GetMongoDb();
        const Result = await Db.collection(Collections.GuildInvites).deleteOne({ _id: { $eq: inviteId as never } }, { session });
        return Result.deletedCount === 1;
    }

    private async insertMembership(accountId: string, guildId: string, joinedAt: string, session: ClientSession): Promise<void> {
        const Db = await GetMongoDb();
        try {
            await Db.collection(Collections.GuildMemberships).insertOne({ _id: accountId as never, guildId, joinedAt }, { session });
        } catch (error) {
            if (DuplicateReason(error, "ALREADY_IN_GUILD") !== undefined) throw new GuildConflictError("ALREADY_IN_GUILD");
            throw error;
        }
    }
}
