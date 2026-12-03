/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { TestChannelRepository } from "../../contracts/TestChannelRepository";
import { TestChannelGrantRecord } from "../../mapping/domainTypes";
import { GetMongoDb } from "../client";
import { Collections } from "../collections";

export function MapTestChannelDocument(Doc: any): TestChannelGrantRecord {
    return {
        userId: String(Doc.userId ?? Doc._id ?? ""),
        grantedAt: typeof Doc.grantedAt === "string" ? Doc.grantedAt : "",
        grantedBy: typeof Doc.grantedBy === "string" ? Doc.grantedBy : "",
        ...(typeof Doc.reason === "string" && Doc.reason !== "" ? { reason: Doc.reason } : {}),
    };
}

// One document per account, _id = userId.
export class MongoTestChannelRepository implements TestChannelRepository {
    async list(): Promise<TestChannelGrantRecord[]> {
        const Db = await GetMongoDb();
        return (await Db.collection(Collections.TestChannelAccounts).find({}).limit(1000).toArray()).map(MapTestChannelDocument);
    }

    async save(record: TestChannelGrantRecord): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.TestChannelAccounts).replaceOne({ _id: { $eq: record.userId as any } }, { ...record }, { upsert: true });
    }

    async remove(userId: string): Promise<boolean> {
        const Db = await GetMongoDb();
        return (await Db.collection(Collections.TestChannelAccounts).deleteOne({ _id: { $eq: userId as any } })).deletedCount === 1;
    }
}
