/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { GauntletProgressRecord } from "./domainTypes";

// [2026-10-18] The stored form of a Gauntlet progress record, shared by the Mongo and SQLite repositories.

export function MapGauntletProgressDocument(Doc: any): GauntletProgressRecord {
    return {
        userId: Doc.userId,
        seasonId: Doc.seasonId,
        highestLevel: Number(Doc.highestLevel ?? 0),
        bestRemainingSec: Number(Doc.bestRemainingSec ?? 0),
        bestAt: String(Doc.bestAt ?? Doc.createdAt ?? ""),
        levelsCompleted: Array.isArray(Doc.levelsCompleted) ? Doc.levelsCompleted : [],
        crestLevels: Array.isArray(Doc.crestLevels) ? Doc.crestLevels : [],
        ...(Array.isArray(Doc.guildCrestLevels) ? { guildCrestLevels: Doc.guildCrestLevels } : {}),
        processedRuns: Array.isArray(Doc.processedRuns) ? Doc.processedRuns : [],
        ...(typeof Doc.fadedAt === "string" ? { fadedAt: Doc.fadedAt } : {}),
        ...(typeof Doc.fadedAmount === "number" ? { fadedAmount: Doc.fadedAmount } : {}),
        ...(typeof Doc.fadeExpiredAt === "string" ? { fadeExpiredAt: Doc.fadeExpiredAt } : {}),
        updateVersion: Doc.updateVersion,
        createdAt: Doc.createdAt,
        updatedAt: Doc.updatedAt
    };
}

/** The stored document of a record (no _id). */
export function GauntletProgressDocument(record: GauntletProgressRecord): Record<string, unknown> {
    return {
        userId: record.userId,
        seasonId: record.seasonId,
        highestLevel: record.highestLevel,
        bestRemainingSec: record.bestRemainingSec,
        bestAt: record.bestAt,
        levelsCompleted: record.levelsCompleted,
        crestLevels: record.crestLevels,
        ...(record.guildCrestLevels !== undefined ? { guildCrestLevels: record.guildCrestLevels } : {}),
        processedRuns: record.processedRuns,
        ...(record.fadedAt !== undefined ? { fadedAt: record.fadedAt } : {}),
        ...(record.fadedAmount !== undefined ? { fadedAmount: record.fadedAmount } : {}),
        ...(record.fadeExpiredAt !== undefined ? { fadeExpiredAt: record.fadeExpiredAt } : {}),
        updateVersion: record.updateVersion,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt
    };
}
