/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { WeaponTrackerRepository } from "../../contracts/WeaponTrackerRepository";
import { WeaponTrackersRecord } from "../../mapping/domainTypes";
import { MapWeaponTrackersDocument, WeaponTrackerKey } from "../../mongo/repositories/MongoWeaponTrackerRepository";
import { SqliteDatabase } from "../database";
import { Doc } from "../docTable";
import { Tables } from "../tables";

// [2026-11-07] The same documents and ids as MongoDB (mongo/repositories/MongoWeaponTrackerRepository.ts).
export class SqliteWeaponTrackerRepository implements WeaponTrackerRepository {
    constructor(private readonly db: SqliteDatabase) {}

    async get(userId: string, weaponId: string): Promise<WeaponTrackersRecord | undefined> {
        return this.db.read(undefined, (c) => {
            const Found = Tables.weaponTrackers.get(c, WeaponTrackerKey(userId, weaponId));
            return Found === undefined ? undefined : MapWeaponTrackersDocument(Found);
        });
    }

    async save(record: WeaponTrackersRecord): Promise<void> {
        await this.db.write(undefined, (c) => {
            const Key = WeaponTrackerKey(record.userId, record.weaponId);
            const Row = Tables.weaponTrackers.row(c, Key);
            if (Row === undefined) Tables.weaponTrackers.insert(c, Key, { ...record } as Doc);
            else Tables.weaponTrackers.replaceFrom(c, Row, { ...record } as Doc);
        });
    }
}
