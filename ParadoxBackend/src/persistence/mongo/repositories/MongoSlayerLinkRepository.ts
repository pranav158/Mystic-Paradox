/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { SlayerLinkRecord, SlayerLinkRepository } from "../../contracts/SlayerLinkRepository";
import { GetMongoDb } from "../client";
import { Collections } from "../collections";

export function MapSlayerLinkDocument(Doc: any): SlayerLinkRecord {
    return {
        userId: String(Doc.userId),
        slots: Array.isArray(Doc.slots) ? Doc.slots : [],
        invites: Array.isArray(Doc.invites) ? Doc.invites : [],
        updatedAt: typeof Doc.updatedAt === "string" ? Doc.updatedAt : "",
    };
}

// One document per account, _id = userId; replaced whole on every save.
export class MongoSlayerLinkRepository implements SlayerLinkRepository {
    async get(userId: string): Promise<SlayerLinkRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.SlayerLinks).findOne({ _id: { $eq: userId as any } });
        return Doc == undefined ? undefined : MapSlayerLinkDocument(Doc);
    }

    async save(record: SlayerLinkRecord): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.SlayerLinks).replaceOne({ _id: { $eq: record.userId as any } }, { ...record }, { upsert: true });
    }
}
