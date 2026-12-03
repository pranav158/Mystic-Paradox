/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { TrackedObjectivesRepository } from "../../contracts/TrackedObjectivesRepository";
import { TrackedObjectivesRecord } from "../../mapping/domainTypes";
import { MapTrackedObjectivesDocument } from "../../mongo/repositories/MongoTrackedObjectivesRepository";
import { SqliteDatabase } from "../database";
import { Tables } from "../tables";

// _id = userId; replaced whole on every save, as in MongoDB.
export class SqliteTrackedObjectivesRepository implements TrackedObjectivesRepository {
    constructor(private readonly db: SqliteDatabase) {}

    async get(userId: string): Promise<TrackedObjectivesRecord | undefined> {
        return this.db.read(undefined, (c) => {
            const Doc = Tables.trackedObjectives.get(c, userId);
            return Doc === undefined ? undefined : MapTrackedObjectivesDocument(Doc);
        });
    }

    async save(record: TrackedObjectivesRecord): Promise<void> {
        await this.db.write(undefined, (c) => {
            const Row = Tables.trackedObjectives.row(c, record.userId);
            if (Row === undefined) Tables.trackedObjectives.insert(c, record.userId, { ...record });
            else Tables.trackedObjectives.replaceFrom(c, Row, { ...record });
        });
    }
}
