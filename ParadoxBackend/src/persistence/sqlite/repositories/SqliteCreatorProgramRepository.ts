/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { SQLInputValue } from "node:sqlite";
import { CreatorClaimFilter, CreatorProgramRepository } from "../../contracts/CreatorProgramRepository";
import {
    CreatorClaimRecord,
    CreatorClaimStatus,
    CreatorCodeRecord,
    CreatorProgramSettingsRecord,
    CreatorRecord,
    CreatorRewardKitRecord,
    CreatorSupportRecord,
    CreatorSupporterRecord
} from "../../mapping/domainTypes";
import {
    CreatorCodeKey,
    CreatorSupporterKey,
    MapCreator,
    MapCreatorClaim,
    MapCreatorCode,
    MapCreatorKit,
    MapCreatorSettings,
    MapCreatorSupport,
    MapCreatorSupporter
} from "../../mongo/repositories/MongoCreatorProgramRepository";
import { SqliteDatabase } from "../database";
import { Doc, DocTable, SqlInteger } from "../docTable";
import { Tables } from "../tables";

// [2026-10-24] Support a Creator, the same documents and ids as MongoDB (mongo/repositories/MongoCreatorProgramRepository.ts).
export class SqliteCreatorProgramRepository implements CreatorProgramRepository {
    constructor(private readonly db: SqliteDatabase) {}

    private insert(table: DocTable, id: string, record: Doc): Promise<boolean> {
        return this.db.write(undefined, (c) => table.insertIfAbsent(c, id, record));
    }

    private replace(table: DocTable, id: string, record: Doc, expectedVersion: number): Promise<boolean> {
        return this.db.write(undefined, (c) => {
            const Row = table.row(c, id);
            if (Row === undefined || Row.doc.version !== expectedVersion) return false;
            return table.replaceFrom(c, Row, record);
        });
    }

    private remove(table: DocTable, id: string, expectedVersion: number): Promise<boolean> {
        return this.db.write(undefined, (c) => {
            const Row = table.row(c, id);
            if (Row === undefined || Row.doc.version !== expectedVersion) return false;
            return table.deleteById(c, id) === 1;
        });
    }

    private counts(table: DocTable): Promise<Record<string, number>> {
        return this.db.read(undefined, (c) => {
            const Rows = c.all(`SELECT creatorId AS creatorId, COUNT(*) AS n FROM ${table.quoted} GROUP BY creatorId`);
            return Object.fromEntries(Rows.map((row) => [String(row.creatorId ?? ""), Number(row.n ?? 0)]));
        });
    }

    async getSettings(): Promise<CreatorProgramSettingsRecord | undefined> {
        const Found = await this.db.read(undefined, (c) => Tables.creatorProgram.get(c, "settings"));
        return Found === undefined ? undefined : MapCreatorSettings(Found);
    }

    saveSettings(record: CreatorProgramSettingsRecord, expectedVersion: number): Promise<boolean> {
        if (expectedVersion === 0) return this.insert(Tables.creatorProgram, "settings", { ...record });
        return this.replace(Tables.creatorProgram, "settings", { ...record }, expectedVersion);
    }

    async listKits(): Promise<CreatorRewardKitRecord[]> {
        return this.db.read(undefined, (c) => Tables.creatorKits.find(c, "", [], { limit: 500 }).map(MapCreatorKit));
    }

    async findKit(kitId: string): Promise<CreatorRewardKitRecord | undefined> {
        const Found = await this.db.read(undefined, (c) => Tables.creatorKits.get(c, kitId));
        return Found === undefined ? undefined : MapCreatorKit(Found);
    }

    insertKit(record: CreatorRewardKitRecord): Promise<boolean> {
        return this.insert(Tables.creatorKits, record.kitId, { ...record });
    }

    replaceKit(record: CreatorRewardKitRecord, expectedVersion: number): Promise<boolean> {
        return this.replace(Tables.creatorKits, record.kitId, { ...record }, expectedVersion);
    }

    async listCreators(): Promise<CreatorRecord[]> {
        return this.db.read(undefined, (c) => Tables.creators.find(c, "", [], { limit: 1000 }).map(MapCreator));
    }

    async findCreator(creatorId: string): Promise<CreatorRecord | undefined> {
        const Found = await this.db.read(undefined, (c) => Tables.creators.get(c, creatorId));
        return Found === undefined ? undefined : MapCreator(Found);
    }

    insertCreator(record: CreatorRecord): Promise<boolean> {
        return this.insert(Tables.creators, record.creatorId, { ...record });
    }

    replaceCreator(record: CreatorRecord, expectedVersion: number): Promise<boolean> {
        return this.replace(Tables.creators, record.creatorId, { ...record }, expectedVersion);
    }

    deleteCreator(creatorId: string, expectedVersion: number): Promise<boolean> {
        return this.remove(Tables.creators, creatorId, expectedVersion);
    }

    async listCodes(): Promise<CreatorCodeRecord[]> {
        return this.db.read(undefined, (c) => Tables.creatorCodes.find(c, "", [], { limit: 2000 }).map(MapCreatorCode));
    }

    async findCode(code: string): Promise<CreatorCodeRecord | undefined> {
        const Found = await this.db.read(undefined, (c) => Tables.creatorCodes.get(c, CreatorCodeKey(code)));
        return Found === undefined ? undefined : MapCreatorCode(Found);
    }

    insertCode(record: CreatorCodeRecord): Promise<boolean> {
        return this.insert(Tables.creatorCodes, CreatorCodeKey(record.code), { ...record });
    }

    replaceCode(record: CreatorCodeRecord, expectedVersion: number): Promise<boolean> {
        return this.replace(Tables.creatorCodes, CreatorCodeKey(record.code), { ...record }, expectedVersion);
    }

    deleteCode(code: string, expectedVersion: number): Promise<boolean> {
        return this.remove(Tables.creatorCodes, CreatorCodeKey(code), expectedVersion);
    }

    countCodeUses(code: string): Promise<number> {
        return this.db.read(undefined, (c) =>
            Tables.creatorSupporters.count(c, "json_extract(doc, '$.code') = ?", [code])
            + Tables.creatorSupports.count(c, "json_extract(doc, '$.code') = ?", [code]));
    }

    async findSupport(userId: string): Promise<CreatorSupportRecord | undefined> {
        const Found = await this.db.read(undefined, (c) => Tables.creatorSupports.get(c, userId));
        return Found === undefined ? undefined : MapCreatorSupport(Found);
    }

    async saveSupport(record: CreatorSupportRecord): Promise<void> {
        await this.db.write(undefined, (c) => {
            const Row = Tables.creatorSupports.row(c, record.userId);
            if (Row === undefined) Tables.creatorSupports.insert(c, record.userId, { ...record } as Doc);
            else Tables.creatorSupports.replaceFrom(c, Row, { ...record } as Doc);
        });
    }

    countCurrentSupporters(): Promise<Record<string, number>> {
        return this.counts(Tables.creatorSupports);
    }

    addSupporter(record: CreatorSupporterRecord): Promise<boolean> {
        return this.insert(Tables.creatorSupporters, CreatorSupporterKey(record.creatorId, record.userId), { ...record });
    }

    countSupporters(creatorId: string): Promise<number> {
        return this.db.read(undefined, (c) => Tables.creatorSupporters.count(c, "creatorId = ?", [creatorId]));
    }

    countAllSupporters(): Promise<Record<string, number>> {
        return this.counts(Tables.creatorSupporters);
    }

    async listSupporters(creatorId: string, limit: number): Promise<CreatorSupporterRecord[]> {
        return this.db.read(undefined, (c) => Tables.creatorSupporters.find(c, "creatorId = ?", [creatorId],
            { orderBy: "firstAt DESC", limit: SqlInteger(limit, "limit") }).map(MapCreatorSupporter));
    }

    insertClaim(record: CreatorClaimRecord): Promise<boolean> {
        return this.insert(Tables.creatorClaims, record.claimId, { ...record });
    }

    async findClaim(claimId: string): Promise<CreatorClaimRecord | undefined> {
        const Found = await this.db.read(undefined, (c) => Tables.creatorClaims.get(c, claimId));
        return Found === undefined ? undefined : MapCreatorClaim(Found);
    }

    updateClaim(claimId: string, fromStatus: CreatorClaimStatus,
        set: Pick<CreatorClaimRecord, "status" | "attempts" | "updatedAt"> & Partial<Pick<CreatorClaimRecord, "reason" | "grantedAt">>): Promise<boolean> {
        return this.db.write(undefined, (c) => {
            const Row = Tables.creatorClaims.row(c, claimId);
            if (Row === undefined || Row.doc.status !== fromStatus) return false;
            const Set: Doc = { status: set.status, attempts: set.attempts, updatedAt: set.updatedAt };
            if (set.reason !== undefined) Set.reason = set.reason;
            if (set.grantedAt !== undefined) Set.grantedAt = set.grantedAt;
            Tables.creatorClaims.patch(c, Row, Set, set.reason === undefined ? ["reason"] : []);
            return true;
        });
    }

    async listClaims(filter: CreatorClaimFilter): Promise<CreatorClaimRecord[]> {
        const Where: string[] = [];
        const Params: SQLInputValue[] = [];
        if (filter.creatorId !== undefined) { Where.push("creatorId = ?"); Params.push(filter.creatorId); }
        if (filter.status !== undefined) { Where.push("status = ?"); Params.push(filter.status); }
        if (filter.kind !== undefined) { Where.push("kind = ?"); Params.push(filter.kind); }
        if (filter.userId !== undefined) { Where.push("(recipientUserId = ? OR supporterUserId = ?)"); Params.push(filter.userId, filter.userId); }
        if (filter.before !== undefined) { Where.push("createdAt < ?"); Params.push(filter.before); }
        return this.db.read(undefined, (c) => Tables.creatorClaims.find(c, Where.join(" AND "), Params,
            { orderBy: "createdAt DESC", limit: SqlInteger(filter.limit, "limit") }).map(MapCreatorClaim));
    }

    countClaims(): Promise<Array<{ creatorId: string; status: CreatorClaimStatus; count: number }>> {
        return this.db.read(undefined, (c) => c.all(`SELECT creatorId AS creatorId, status AS status, COUNT(*) AS n FROM ${Tables.creatorClaims.quoted} GROUP BY creatorId, status`)
            .map((row) => ({ creatorId: String(row.creatorId ?? ""), status: MapCreatorClaim({ status: row.status }).status, count: Number(row.n ?? 0) })));
    }
}
