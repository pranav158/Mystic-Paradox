/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { TrialsRunRecord } from "./domainTypes";

// [2026-10-23] The stored form of a Trials run record, shared by the Mongo and SQLite repositories. _id = runKey::userId.

export function TrialsRunRecordId(runKey: string, userId: string): string {
    return `${runKey}::${userId}`;
}

export function MapTrialsRunDocument(Doc: any): TrialsRunRecord {
    return {
        runKey: String(Doc.runKey ?? ""),
        userId: String(Doc.userId ?? ""),
        trialRow: String(Doc.trialRow ?? ""),
        reportedTrialId: String(Doc.reportedTrialId ?? ""),
        difficulty: Number(Doc.difficulty ?? 0),
        completionMs: Number(Doc.completionMs ?? 0),
        objectivesCompleted: Number(Doc.objectivesCompleted ?? 0),
        weapon: Number(Doc.weapon ?? 0),
        playerRoleId: String(Doc.playerRoleId ?? ""),
        partySize: Number(Doc.partySize ?? 1),
        sessionId: String(Doc.sessionId ?? ""),
        ...(typeof Doc.hostAccountId === "string" ? { hostAccountId: Doc.hostAccountId } : {}),
        at: String(Doc.at ?? "")
    };
}

/** The stored document of a record (no _id). */
export function TrialsRunDocument(record: TrialsRunRecord): Record<string, unknown> {
    return {
        runKey: record.runKey,
        userId: record.userId,
        trialRow: record.trialRow,
        reportedTrialId: record.reportedTrialId,
        difficulty: record.difficulty,
        completionMs: record.completionMs,
        objectivesCompleted: record.objectivesCompleted,
        weapon: record.weapon,
        playerRoleId: record.playerRoleId,
        partySize: record.partySize,
        sessionId: record.sessionId,
        ...(record.hostAccountId !== undefined ? { hostAccountId: record.hostAccountId } : {}),
        at: record.at
    };
}
