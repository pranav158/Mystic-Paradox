/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import {
    CreatorClaimKind,
    CreatorClaimRecord,
    CreatorClaimStatus,
    CreatorCodeRecord,
    CreatorProgramSettingsRecord,
    CreatorRecord,
    CreatorRewardKitRecord,
    CreatorSupportRecord,
    CreatorSupporterRecord
} from "../mapping/domainTypes";

export interface CreatorClaimFilter {
    creatorId?: string;
    status?: CreatorClaimStatus;
    kind?: CreatorClaimKind;
    /** Claims this account receives or caused. */
    userId?: string;
    /** Claims created before this time (paging, newest first). */
    before?: string;
    limit: number;
}

// [2026-10-24] Support a Creator (services/creatorProgram.ts). Seven small collections: the settings singleton, reward kits,
// creators, codes, whom each player supports now, every (creator, player) pair ever (the milestone count), and the reward claims.
// Edits of kits, creators and codes are versioned: a save names the version it read and is refused when another save came first.
export interface CreatorProgramRepository {
    getSettings(): Promise<CreatorProgramSettingsRecord | undefined>;
    /** False when the stored version is not `expectedVersion` (0 = no settings yet). */
    saveSettings(record: CreatorProgramSettingsRecord, expectedVersion: number): Promise<boolean>;

    listKits(): Promise<CreatorRewardKitRecord[]>;
    findKit(kitId: string): Promise<CreatorRewardKitRecord | undefined>;
    /** False when the id is taken. */
    insertKit(record: CreatorRewardKitRecord): Promise<boolean>;
    /** False when the stored version is not `expectedVersion`. */
    replaceKit(record: CreatorRewardKitRecord, expectedVersion: number): Promise<boolean>;

    listCreators(): Promise<CreatorRecord[]>;
    findCreator(creatorId: string): Promise<CreatorRecord | undefined>;
    insertCreator(record: CreatorRecord): Promise<boolean>;
    replaceCreator(record: CreatorRecord, expectedVersion: number): Promise<boolean>;
    /** [2026-11-07] False when the stored version is not `expectedVersion` (or the creator is gone). */
    deleteCreator(creatorId: string, expectedVersion: number): Promise<boolean>;

    listCodes(): Promise<CreatorCodeRecord[]>;
    /** By the code in any case. */
    findCode(code: string): Promise<CreatorCodeRecord | undefined>;
    /** False when the code (in any case) is taken. */
    insertCode(record: CreatorCodeRecord): Promise<boolean>;
    replaceCode(record: CreatorCodeRecord, expectedVersion: number): Promise<boolean>;
    /** [2026-11-07] False when the stored version is not `expectedVersion` (or the code is gone). */
    deleteCode(code: string, expectedVersion: number): Promise<boolean>;
    /** [2026-11-07] How many supporter rows (ever) and current supports name this code (as stored). */
    countCodeUses(code: string): Promise<number>;

    findSupport(userId: string): Promise<CreatorSupportRecord | undefined>;
    saveSupport(record: CreatorSupportRecord): Promise<void>;
    /** How many players support each creator now, by creator id. */
    countCurrentSupporters(): Promise<Record<string, number>>;

    /** True when this is the account's first support of the creator. */
    addSupporter(record: CreatorSupporterRecord): Promise<boolean>;
    countSupporters(creatorId: string): Promise<number>;
    /** Every creator's distinct supporters, by creator id. */
    countAllSupporters(): Promise<Record<string, number>>;
    /** A creator's supporters, newest first. */
    listSupporters(creatorId: string, limit: number): Promise<CreatorSupporterRecord[]>;

    /** False when the claim id exists (the reward was claimed already). */
    insertClaim(record: CreatorClaimRecord): Promise<boolean>;
    findClaim(claimId: string): Promise<CreatorClaimRecord | undefined>;
    /** Writes the claim's new state; false when it was not in `fromStatus`. */
    updateClaim(claimId: string, fromStatus: CreatorClaimStatus,
        set: Pick<CreatorClaimRecord, "status" | "attempts" | "updatedAt"> & Partial<Pick<CreatorClaimRecord, "reason" | "grantedAt">>): Promise<boolean>;
    listClaims(filter: CreatorClaimFilter): Promise<CreatorClaimRecord[]>;
    /** Claim counts per creator and status. */
    countClaims(): Promise<Array<{ creatorId: string; status: CreatorClaimStatus; count: number }>>;
}
