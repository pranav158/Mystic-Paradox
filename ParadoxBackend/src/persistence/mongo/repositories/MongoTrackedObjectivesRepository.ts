/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { TrackedObjectivesRepository } from "../../contracts/TrackedObjectivesRepository";
import { TrackedObjectivesRecord } from "../../mapping/domainTypes";
import { GetMongoDb } from "../client";
import { Collections } from "../collections";

export function MapTrackedObjectivesDocument(Doc: any): TrackedObjectivesRecord {
    const Strings = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
    return {
        userId: String(Doc.userId),
        currentSet: typeof Doc.currentSet === "string" ? Doc.currentSet : "",
        omittedQuests: Strings(Doc.omittedQuests),
        trackedQuests: Strings(Doc.trackedQuests),
        trackedCraftables: Array.isArray(Doc.trackedCraftables) ? Doc.trackedCraftables : [],
        updatedAt: typeof Doc.updatedAt === "string" ? Doc.updatedAt : "",
    };
}

// One document per account, _id = userId; replaced whole on every save.
export class MongoTrackedObjectivesRepository implements TrackedObjectivesRepository {
    async get(userId: string): Promise<TrackedObjectivesRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.TrackedObjectives).findOne({ _id: { $eq: userId as any } });
        return Doc == undefined ? undefined : MapTrackedObjectivesDocument(Doc);
    }

    async save(record: TrackedObjectivesRecord): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.TrackedObjectives).replaceOne(
            { _id: { $eq: record.userId as any } },
            { ...record },
            { upsert: true }
        );
    }
}
