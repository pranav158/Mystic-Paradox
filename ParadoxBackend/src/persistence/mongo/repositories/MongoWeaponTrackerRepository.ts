/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { WeaponTrackerRepository } from "../../contracts/WeaponTrackerRepository";
import { WeaponTrackerEntry, WeaponTrackersRecord } from "../../mapping/domainTypes";
import { GetMongoDb } from "../client";
import { Collections } from "../collections";

/** The document id: the account and the weapon's instance id. */
export function WeaponTrackerKey(userId: string, weaponId: string): string {
    return `${userId}:${weaponId}`;
}

export function MapWeaponTrackersDocument(Doc: any): WeaponTrackersRecord {
    const Entries: WeaponTrackerEntry[] = (Array.isArray(Doc?.trackers) ? Doc.trackers : [])
        .filter((entry: any) => Number.isSafeInteger(entry?.slot) && Number.isSafeInteger(entry?.progress) && typeof entry?.trackerId === "string")
        .map((entry: any) => ({ slot: entry.slot, progress: entry.progress, trackerId: entry.trackerId }));
    return {
        userId: String(Doc?.userId ?? ""),
        weaponId: String(Doc?.weaponId ?? ""),
        trackers: Entries,
        updatedAt: typeof Doc?.updatedAt === "string" ? Doc.updatedAt : "",
    };
}

// [2026-11-07] One document per account and weapon, replaced whole on every save.
export class MongoWeaponTrackerRepository implements WeaponTrackerRepository {
    async get(userId: string, weaponId: string): Promise<WeaponTrackersRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.WeaponTrackers).findOne({ _id: { $eq: WeaponTrackerKey(userId, weaponId) as any } });
        return Doc == undefined ? undefined : MapWeaponTrackersDocument(Doc);
    }

    async save(record: WeaponTrackersRecord): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.WeaponTrackers).replaceOne(
            { _id: { $eq: WeaponTrackerKey(record.userId, record.weaponId) as any } },
            { ...record },
            { upsert: true }
        );
    }
}
