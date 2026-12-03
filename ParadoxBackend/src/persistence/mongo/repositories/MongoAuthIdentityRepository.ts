/*
 * Original work Copyright (C) 2026 gwog :3 (SyST3MDeV/Undaunted)
 * Modified work Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 *
 * Licensed under the GNU Affero General Public License v3.0.
 * You may obtain a copy of the License at the root of this repository.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { ClientSession } from "mongodb";
import { GetMongoDb } from "../client";
import { Collections } from "../collections";
import { AuthIdentityRepository, AuthIdentityRecord } from "../../contracts/AuthIdentityRepository";

function ToRecord(Doc: any): AuthIdentityRecord {
    return {
        provider: Doc.provider,
        providerSubject: Doc.providerSubject,
        userId: Doc.userId,
        providerUsername: Doc.providerUsername,
        providerAvatarUrl: Doc.providerAvatarUrl ?? undefined,
        linkedAt: Doc.linkedAt
    };
}

export class MongoAuthIdentityRepository implements AuthIdentityRepository {
    async findByProviderSubject(provider: "discord", providerSubject: string, session?: ClientSession): Promise<AuthIdentityRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.AuthIdentities).findOne({ provider, providerSubject }, { session });

        return Doc == undefined ? undefined : ToRecord(Doc);
    }

    async findByUserId(provider: "discord", userId: string, session?: ClientSession): Promise<AuthIdentityRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.AuthIdentities).findOne({ provider, userId }, { session });

        return Doc == undefined ? undefined : ToRecord(Doc);
    }

    async create(identity: AuthIdentityRecord, session?: ClientSession): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.AuthIdentities).insertOne({ ...identity }, { session });
    }

    // [2026-10-15] The unlink (DELETE /launcher/v1/account/discord).
    async deleteForUser(provider: "discord", userId: string): Promise<number> {
        const Db = await GetMongoDb();
        const Result = await Db.collection(Collections.AuthIdentities).deleteMany({ provider, userId });
        return Result.deletedCount;
    }

    async findByUserIds(provider: "discord", userIds: string[]): Promise<AuthIdentityRecord[]> {
        const Unique = [...new Set(userIds)];
        if (Unique.length === 0) return [];
        const Db = await GetMongoDb();
        const Docs = await Db.collection(Collections.AuthIdentities).find({ provider, userId: { $in: Unique } }).toArray();
        return Docs.map(ToRecord);
    }

    async searchByDiscord(text: string, limit: number): Promise<AuthIdentityRecord[]> {
        const Text = text.trim();
        if (Text === "" || limit <= 0) return [];
        const Pattern = new RegExp(Text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        const Db = await GetMongoDb();
        const Docs = await Db.collection(Collections.AuthIdentities)
            .find({ provider: "discord", $or: [{ providerSubject: Text }, { providerUsername: Pattern }] }).limit(limit).toArray();
        return Docs.map(ToRecord);
    }

    async updateProfile(provider: "discord", providerSubject: string, providerUsername: string, providerAvatarUrl: string | undefined): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.AuthIdentities).updateOne(
            { provider, providerSubject },
            providerAvatarUrl === undefined
                ? { $set: { providerUsername }, $unset: { providerAvatarUrl: "" } }
                : { $set: { providerUsername, providerAvatarUrl } }
        );
    }
}
