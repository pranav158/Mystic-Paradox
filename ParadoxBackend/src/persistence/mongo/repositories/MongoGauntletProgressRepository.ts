/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { MongoServerError } from "mongodb";
import { GauntletProgressRepository } from "../../contracts/GauntletProgressRepository";
import { GauntletProgressRecord } from "../../mapping/domainTypes";
import { GauntletProgressDocument, MapGauntletProgressDocument } from "../../mapping/gauntletProgressDocument";
import { GetMongoDb } from "../client";
import { Collections } from "../collections";

export class MongoGauntletProgressRepository implements GauntletProgressRepository {
    private RecordId(userId: string, seasonId: string): string {
        return `${userId}::${seasonId}`;
    }

    async get(userId: string, seasonId: string): Promise<GauntletProgressRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.GauntletProgress).findOne({ _id: this.RecordId(userId, seasonId) as any });
        return Doc == undefined ? undefined : MapGauntletProgressDocument(Doc);
    }

    async saveIfVersion(record: GauntletProgressRecord, expectedVersion: number | undefined): Promise<GauntletProgressRecord | undefined> {
        const Db = await GetMongoDb();
        const Id = this.RecordId(record.userId, record.seasonId);
        const Document = { _id: Id as any, ...GauntletProgressDocument(record) };
        if (expectedVersion === undefined) {
            try {
                await Db.collection(Collections.GauntletProgress).insertOne(Document);
                return record;
            } catch (Error) {
                if (Error instanceof MongoServerError && Error.code === 11000) return undefined;
                throw Error;
            }
        }
        const Result = await Db.collection(Collections.GauntletProgress).findOneAndReplace(
            { _id: Id as any, updateVersion: expectedVersion }, Document, { returnDocument: "after" });
        return Result == undefined ? undefined : MapGauntletProgressDocument(Result);
    }

    async listSeason(seasonId: string, limit: number): Promise<GauntletProgressRecord[]> {
        const Db = await GetMongoDb();
        const Docs = await Db.collection(Collections.GauntletProgress)
            .find({ seasonId, highestLevel: { $gt: 0 } })
            .sort({ highestLevel: -1, bestRemainingSec: -1, bestAt: 1 })
            .limit(Math.max(0, Math.floor(limit)))
            .toArray();
        return Docs.map(MapGauntletProgressDocument);
    }
}
