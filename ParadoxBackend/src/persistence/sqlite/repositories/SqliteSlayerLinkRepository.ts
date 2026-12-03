/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { SlayerLinkRecord, SlayerLinkRepository } from "../../contracts/SlayerLinkRepository";
import { MapSlayerLinkDocument } from "../../mongo/repositories/MongoSlayerLinkRepository";
import { SqliteDatabase } from "../database";
import { Tables } from "../tables";

// _id = userId; replaced whole on every save, as in MongoDB.
export class SqliteSlayerLinkRepository implements SlayerLinkRepository {
    constructor(private readonly db: SqliteDatabase) {}

    async get(userId: string): Promise<SlayerLinkRecord | undefined> {
        return this.db.read(undefined, (c) => {
            const Doc = Tables.slayerLinks.get(c, userId);
            return Doc === undefined ? undefined : MapSlayerLinkDocument(Doc);
        });
    }

    async save(record: SlayerLinkRecord): Promise<void> {
        await this.db.write(undefined, (c) => {
            const Row = Tables.slayerLinks.row(c, record.userId);
            if (Row === undefined) Tables.slayerLinks.insert(c, record.userId, { ...record });
            else Tables.slayerLinks.replaceFrom(c, Row, { ...record });
        });
    }
}
