/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { TestChannelRepository } from "../../contracts/TestChannelRepository";
import { TestChannelGrantRecord } from "../../mapping/domainTypes";
import { MapTestChannelDocument } from "../../mongo/repositories/MongoTestChannelRepository";
import { SqliteDatabase } from "../database";
import { Doc } from "../docTable";
import { Tables } from "../tables";

// _id = userId, as in MongoDB; replaced whole on every save.
export class SqliteTestChannelRepository implements TestChannelRepository {
    constructor(private readonly db: SqliteDatabase) {}

    async list(): Promise<TestChannelGrantRecord[]> {
        return this.db.read(undefined, (c) => Tables.testChannelAccounts.find(c, "1 = 1").map(MapTestChannelDocument));
    }

    async save(record: TestChannelGrantRecord): Promise<void> {
        await this.db.write(undefined, (c) => {
            const Row = Tables.testChannelAccounts.row(c, record.userId);
            if (Row === undefined) Tables.testChannelAccounts.insert(c, record.userId, { ...record } as Doc);
            else Tables.testChannelAccounts.replaceFrom(c, Row, { ...record } as Doc);
        });
    }

    async remove(userId: string): Promise<boolean> {
        return this.db.write(undefined, (c) => Tables.testChannelAccounts.deleteById(c, userId) > 0);
    }
}
