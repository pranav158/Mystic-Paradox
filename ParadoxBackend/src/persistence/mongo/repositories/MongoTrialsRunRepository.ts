/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { MongoServerError } from "mongodb";
import { TrialsRunRepository } from "../../contracts/TrialsRunRepository";
import { TrialsRunRecord } from "../../mapping/domainTypes";
import { MapTrialsRunDocument, TrialsRunDocument, TrialsRunRecordId } from "../../mapping/trialsRunDocument";
import { GetMongoDb } from "../client";
import { Collections } from "../collections";

export class MongoTrialsRunRepository implements TrialsRunRepository {
    async insertIfAbsent(record: TrialsRunRecord): Promise<boolean> {
        const Db = await GetMongoDb();
        try {
            await Db.collection(Collections.TrialsRuns).insertOne({ _id: TrialsRunRecordId(record.runKey, record.userId) as any,
                ...TrialsRunDocument(record) });
            return true;
        } catch (Error) {
            if (Error instanceof MongoServerError && Error.code === 11000) return false;
            throw Error;
        }
    }

    async listTrial(trialRow: string, limit: number): Promise<TrialsRunRecord[]> {
        const Db = await GetMongoDb();
        const Docs = await Db.collection(Collections.TrialsRuns)
            .find({ trialRow: { $eq: trialRow } })
            .sort({ completionMs: 1, at: 1 })
            .limit(Math.max(0, Math.floor(limit)))
            .toArray();
        return Docs.map(MapTrialsRunDocument);
    }
}
