/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { TrialsRunRepository } from "../../contracts/TrialsRunRepository";
import { TrialsRunRecord } from "../../mapping/domainTypes";
import { MapTrialsRunDocument, TrialsRunDocument, TrialsRunRecordId } from "../../mapping/trialsRunDocument";
import { SqliteDatabase } from "../database";
import { Tables } from "../tables";

// [2026-10-23] _id = runKey::userId (the Mongo repository's form); the trialRow/completionMs key columns serve the board.
export class SqliteTrialsRunRepository implements TrialsRunRepository {
    constructor(private readonly db: SqliteDatabase) {}

    async insertIfAbsent(record: TrialsRunRecord): Promise<boolean> {
        return this.db.write(undefined, (c) =>
            Tables.trialsRuns.insertIfAbsent(c, TrialsRunRecordId(record.runKey, record.userId), TrialsRunDocument(record)));
    }

    async listTrial(trialRow: string, limit: number): Promise<TrialsRunRecord[]> {
        return this.db.read(undefined, (c) => Tables.trialsRuns
            .find(c, "trialRow = ?", [trialRow], { orderBy: "completionMs ASC, at ASC", limit: Math.max(0, Math.floor(limit)) })
            .map(MapTrialsRunDocument));
    }
}
