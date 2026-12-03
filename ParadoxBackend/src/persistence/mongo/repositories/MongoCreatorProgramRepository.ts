/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { Document } from "mongodb";
import { CreatorClaimFilter, CreatorProgramRepository } from "../../contracts/CreatorProgramRepository";
import {
    CreatorClaimRecord,
    CreatorClaimStatus,
    CreatorCodeRecord,
    CreatorKitLine,
    CreatorMilestone,
    CreatorProgramSettingsRecord,
    CreatorRecord,
    CreatorRewardKitRecord,
    CreatorSupportRecord,
    CreatorSupporterRecord
} from "../../mapping/domainTypes";
import { GetMongoDb } from "../client";
import { Collections } from "../collections";

// [2026-10-24] Support a Creator. The mappers are shared with the SQLite provider (sqlite/repositories/SqliteCreatorProgramRepository.ts).

const Text = (value: unknown): string => (typeof value === "string" ? value : "");
const OptionalText = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const Count = (value: unknown): number => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0);

function MapKitLines(value: unknown): CreatorKitLine[] {
    return (Array.isArray(value) ? value : []).map((line: any) => ({
        catalogId: Text(line?.catalogId),
        amount: Count(line?.amount),
        ...(OptionalText(line?.label) !== undefined ? { label: line.label } : {}),
    }));
}

function MapMilestones(value: unknown): CreatorMilestone[] {
    return (Array.isArray(value) ? value : []).map((entry: any) => ({ supporters: Count(entry?.supporters), kitId: Text(entry?.kitId) }));
}

export function MapCreatorSettings(Doc: any): CreatorProgramSettingsRecord {
    return {
        enabled: Doc?.enabled !== false,
        supporterRewardScope: Doc?.supporterRewardScope === "creator" ? "creator" : "account",
        version: Count(Doc?.version),
        ...(OptionalText(Doc?.updatedAt) !== undefined ? { updatedAt: Doc.updatedAt } : {}),
        ...(OptionalText(Doc?.updatedBy) !== undefined ? { updatedBy: Doc.updatedBy } : {}),
    };
}

export function MapCreatorKit(Doc: any): CreatorRewardKitRecord {
    return {
        kitId: Text(Doc?.kitId ?? Doc?._id),
        name: Text(Doc?.name),
        ...(OptionalText(Doc?.description) !== undefined ? { description: Doc.description } : {}),
        items: MapKitLines(Doc?.items),
        archived: Doc?.archived === true,
        createdAt: Text(Doc?.createdAt),
        createdBy: Text(Doc?.createdBy),
        updatedAt: Text(Doc?.updatedAt),
        updatedBy: Text(Doc?.updatedBy),
        version: Count(Doc?.version),
    };
}

export function MapCreator(Doc: any): CreatorRecord {
    return {
        creatorId: Text(Doc?.creatorId ?? Doc?._id),
        name: Text(Doc?.name),
        ...(OptionalText(Doc?.userId) !== undefined ? { userId: Doc.userId } : {}),
        active: Doc?.active !== false,
        ...(OptionalText(Doc?.note) !== undefined ? { note: Doc.note } : {}),
        ...(OptionalText(Doc?.supporterKitId) !== undefined ? { supporterKitId: Doc.supporterKitId } : {}),
        ...(OptionalText(Doc?.perSupporterKitId) !== undefined ? { perSupporterKitId: Doc.perSupporterKitId } : {}),
        milestones: MapMilestones(Doc?.milestones),
        createdAt: Text(Doc?.createdAt),
        createdBy: Text(Doc?.createdBy),
        updatedAt: Text(Doc?.updatedAt),
        updatedBy: Text(Doc?.updatedBy),
        version: Count(Doc?.version),
    };
}

export function MapCreatorCode(Doc: any): CreatorCodeRecord {
    return {
        code: Text(Doc?.code ?? Doc?._id),
        creatorId: Text(Doc?.creatorId),
        active: Doc?.active !== false,
        ...(OptionalText(Doc?.supporterKitId) !== undefined ? { supporterKitId: Doc.supporterKitId } : {}),
        createdAt: Text(Doc?.createdAt),
        createdBy: Text(Doc?.createdBy),
        updatedAt: Text(Doc?.updatedAt),
        updatedBy: Text(Doc?.updatedBy),
        version: Count(Doc?.version),
    };
}

export function MapCreatorSupport(Doc: any): CreatorSupportRecord {
    return {
        userId: Text(Doc?.userId ?? Doc?._id),
        creatorId: Text(Doc?.creatorId),
        code: Text(Doc?.code),
        since: Text(Doc?.since),
        firstSetAt: Text(Doc?.firstSetAt),
        changes: Count(Doc?.changes),
    };
}

export function MapCreatorSupporter(Doc: any): CreatorSupporterRecord {
    return { creatorId: Text(Doc?.creatorId), userId: Text(Doc?.userId), code: Text(Doc?.code), firstAt: Text(Doc?.firstAt) };
}

export function MapCreatorClaim(Doc: any): CreatorClaimRecord {
    const Status: CreatorClaimStatus = Doc?.status === "granted" || Doc?.status === "failed" ? Doc.status : "pending";
    return {
        claimId: Text(Doc?.claimId ?? Doc?._id),
        kind: Doc?.kind === "per_supporter" || Doc?.kind === "milestone" ? Doc.kind : "supporter",
        recipientUserId: Text(Doc?.recipientUserId),
        supporterUserId: Text(Doc?.supporterUserId),
        creatorId: Text(Doc?.creatorId),
        code: Text(Doc?.code),
        kitId: Text(Doc?.kitId),
        ...(Count(Doc?.milestone) > 0 ? { milestone: Doc.milestone } : {}),
        items: MapKitLines(Doc?.items),
        status: Status,
        ...(OptionalText(Doc?.reason) !== undefined ? { reason: Doc.reason } : {}),
        attempts: Count(Doc?.attempts),
        createdAt: Text(Doc?.createdAt),
        updatedAt: Text(Doc?.updatedAt),
        ...(OptionalText(Doc?.grantedAt) !== undefined ? { grantedAt: Doc.grantedAt } : {}),
    };
}

/** The lower-case code is the document id, so a code exists once in any spelling. */
export function CreatorCodeKey(code: string): string {
    return code.trim().toLowerCase();
}

export function CreatorSupporterKey(creatorId: string, userId: string): string {
    return `${creatorId}:${userId}`;
}

function IsDuplicateKey(error: unknown): boolean {
    return typeof error === "object" && error !== null && (error as { code?: unknown }).code === 11000;
}

export class MongoCreatorProgramRepository implements CreatorProgramRepository {
    private async insert(collection: string, id: string, record: Document): Promise<boolean> {
        const Db = await GetMongoDb();
        try {
            await Db.collection(collection).insertOne({ _id: id as any, ...record });
            return true;
        } catch (error) {
            if (IsDuplicateKey(error)) return false;
            throw error;
        }
    }

    private async remove(collection: string, id: string, expectedVersion: number): Promise<boolean> {
        const Db = await GetMongoDb();
        const Result = await Db.collection(collection).deleteOne({ _id: { $eq: id as any }, version: { $eq: expectedVersion } });
        return Result.deletedCount === 1;
    }

    private async replace(collection: string, id: string, record: Document, expectedVersion: number): Promise<boolean> {
        const Db = await GetMongoDb();
        const Result = await Db.collection(collection).replaceOne({ _id: { $eq: id as any }, version: { $eq: expectedVersion } }, { ...record });
        return Result.modifiedCount === 1;
    }

    async getSettings(): Promise<CreatorProgramSettingsRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.CreatorProgram).findOne({ _id: { $eq: "settings" as any } });
        return Doc === null ? undefined : MapCreatorSettings(Doc);
    }

    async saveSettings(record: CreatorProgramSettingsRecord, expectedVersion: number): Promise<boolean> {
        if (expectedVersion === 0) return this.insert(Collections.CreatorProgram, "settings", { ...record });
        return this.replace(Collections.CreatorProgram, "settings", { ...record }, expectedVersion);
    }

    async listKits(): Promise<CreatorRewardKitRecord[]> {
        const Db = await GetMongoDb();
        return (await Db.collection(Collections.CreatorKits).find({}).sort({ createdAt: 1 }).limit(500).toArray()).map(MapCreatorKit);
    }

    async findKit(kitId: string): Promise<CreatorRewardKitRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.CreatorKits).findOne({ _id: { $eq: kitId as any } });
        return Doc === null ? undefined : MapCreatorKit(Doc);
    }

    insertKit(record: CreatorRewardKitRecord): Promise<boolean> {
        return this.insert(Collections.CreatorKits, record.kitId, { ...record });
    }

    replaceKit(record: CreatorRewardKitRecord, expectedVersion: number): Promise<boolean> {
        return this.replace(Collections.CreatorKits, record.kitId, { ...record }, expectedVersion);
    }

    async listCreators(): Promise<CreatorRecord[]> {
        const Db = await GetMongoDb();
        return (await Db.collection(Collections.Creators).find({}).sort({ createdAt: 1 }).limit(1000).toArray()).map(MapCreator);
    }

    async findCreator(creatorId: string): Promise<CreatorRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.Creators).findOne({ _id: { $eq: creatorId as any } });
        return Doc === null ? undefined : MapCreator(Doc);
    }

    insertCreator(record: CreatorRecord): Promise<boolean> {
        return this.insert(Collections.Creators, record.creatorId, { ...record });
    }

    replaceCreator(record: CreatorRecord, expectedVersion: number): Promise<boolean> {
        return this.replace(Collections.Creators, record.creatorId, { ...record }, expectedVersion);
    }

    deleteCreator(creatorId: string, expectedVersion: number): Promise<boolean> {
        return this.remove(Collections.Creators, creatorId, expectedVersion);
    }

    async listCodes(): Promise<CreatorCodeRecord[]> {
        const Db = await GetMongoDb();
        return (await Db.collection(Collections.CreatorCodes).find({}).sort({ createdAt: 1 }).limit(2000).toArray()).map(MapCreatorCode);
    }

    async findCode(code: string): Promise<CreatorCodeRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.CreatorCodes).findOne({ _id: { $eq: CreatorCodeKey(code) as any } });
        return Doc === null ? undefined : MapCreatorCode(Doc);
    }

    insertCode(record: CreatorCodeRecord): Promise<boolean> {
        return this.insert(Collections.CreatorCodes, CreatorCodeKey(record.code), { ...record });
    }

    replaceCode(record: CreatorCodeRecord, expectedVersion: number): Promise<boolean> {
        return this.replace(Collections.CreatorCodes, CreatorCodeKey(record.code), { ...record }, expectedVersion);
    }

    deleteCode(code: string, expectedVersion: number): Promise<boolean> {
        return this.remove(Collections.CreatorCodes, CreatorCodeKey(code), expectedVersion);
    }

    async countCodeUses(code: string): Promise<number> {
        const Db = await GetMongoDb();
        const [Ever, Now] = await Promise.all([
            Db.collection(Collections.CreatorSupporters).countDocuments({ code: { $eq: code } }),
            Db.collection(Collections.CreatorSupports).countDocuments({ code: { $eq: code } }),
        ]);
        return Ever + Now;
    }

    async findSupport(userId: string): Promise<CreatorSupportRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.CreatorSupports).findOne({ _id: { $eq: userId as any } });
        return Doc === null ? undefined : MapCreatorSupport(Doc);
    }

    async saveSupport(record: CreatorSupportRecord): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.CreatorSupports).replaceOne({ _id: { $eq: record.userId as any } }, { ...record }, { upsert: true });
    }

    async countCurrentSupporters(): Promise<Record<string, number>> {
        const Db = await GetMongoDb();
        const Rows = await Db.collection(Collections.CreatorSupports).aggregate([{ $group: { _id: "$creatorId", count: { $sum: 1 } } }]).toArray();
        return Object.fromEntries(Rows.map((row) => [String(row._id), Count(row.count)]));
    }

    async addSupporter(record: CreatorSupporterRecord): Promise<boolean> {
        return this.insert(Collections.CreatorSupporters, CreatorSupporterKey(record.creatorId, record.userId), { ...record });
    }

    async countSupporters(creatorId: string): Promise<number> {
        const Db = await GetMongoDb();
        return Db.collection(Collections.CreatorSupporters).countDocuments({ creatorId: { $eq: creatorId } });
    }

    async countAllSupporters(): Promise<Record<string, number>> {
        const Db = await GetMongoDb();
        const Rows = await Db.collection(Collections.CreatorSupporters).aggregate([{ $group: { _id: "$creatorId", count: { $sum: 1 } } }]).toArray();
        return Object.fromEntries(Rows.map((row) => [String(row._id), Count(row.count)]));
    }

    async listSupporters(creatorId: string, limit: number): Promise<CreatorSupporterRecord[]> {
        const Db = await GetMongoDb();
        return (await Db.collection(Collections.CreatorSupporters).find({ creatorId: { $eq: creatorId } }).sort({ firstAt: -1 }).limit(limit).toArray())
            .map(MapCreatorSupporter);
    }

    insertClaim(record: CreatorClaimRecord): Promise<boolean> {
        return this.insert(Collections.CreatorClaims, record.claimId, { ...record });
    }

    async findClaim(claimId: string): Promise<CreatorClaimRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.CreatorClaims).findOne({ _id: { $eq: claimId as any } });
        return Doc === null ? undefined : MapCreatorClaim(Doc);
    }

    async updateClaim(claimId: string, fromStatus: CreatorClaimStatus,
        set: Pick<CreatorClaimRecord, "status" | "attempts" | "updatedAt"> & Partial<Pick<CreatorClaimRecord, "reason" | "grantedAt">>): Promise<boolean> {
        const Db = await GetMongoDb();
        const Set: Document = { status: set.status, attempts: set.attempts, updatedAt: set.updatedAt };
        if (set.reason !== undefined) Set.reason = set.reason;
        if (set.grantedAt !== undefined) Set.grantedAt = set.grantedAt;
        const Result = await Db.collection(Collections.CreatorClaims).updateOne(
            { _id: { $eq: claimId as any }, status: { $eq: fromStatus } },
            { $set: Set, ...(set.reason === undefined ? { $unset: { reason: "" } } : {}) },
        );
        return Result.matchedCount === 1;
    }

    async listClaims(filter: CreatorClaimFilter): Promise<CreatorClaimRecord[]> {
        const Db = await GetMongoDb();
        const Query: Document = {};
        if (filter.creatorId !== undefined) Query.creatorId = { $eq: filter.creatorId };
        if (filter.status !== undefined) Query.status = { $eq: filter.status };
        if (filter.kind !== undefined) Query.kind = { $eq: filter.kind };
        if (filter.userId !== undefined) Query.$or = [{ recipientUserId: { $eq: filter.userId } }, { supporterUserId: { $eq: filter.userId } }];
        if (filter.before !== undefined) Query.createdAt = { $lt: filter.before };
        return (await Db.collection(Collections.CreatorClaims).find(Query).sort({ createdAt: -1 }).limit(filter.limit).toArray()).map(MapCreatorClaim);
    }

    async countClaims(): Promise<Array<{ creatorId: string; status: CreatorClaimStatus; count: number }>> {
        const Db = await GetMongoDb();
        const Rows = await Db.collection(Collections.CreatorClaims)
            .aggregate([{ $group: { _id: { creatorId: "$creatorId", status: "$status" }, count: { $sum: 1 } } }]).toArray();
        return Rows.map((row) => ({ creatorId: String(row._id?.creatorId ?? ""), status: MapCreatorClaim({ status: row._id?.status }).status, count: Count(row.count) }));
    }
}
