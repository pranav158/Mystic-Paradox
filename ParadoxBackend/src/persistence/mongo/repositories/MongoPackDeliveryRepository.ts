/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { Document } from "mongodb";
import {
    PackDeliveryFilter, PackDeliveryLine, PackDeliveryRecord, PackDeliveryRepository, PackDeliverySource, PackDeliveryStatus
} from "../../contracts/PackDeliveryRepository";
import { GetMongoDb } from "../client";
import { Collections } from "../collections";

const STATUSES: readonly PackDeliveryStatus[] = ["pending", "granted", "failed", "cancelled"];
const SOURCES: readonly PackDeliverySource[] = ["starter", "compensation", "staff", "kit"];

function Text(value: unknown): string {
    return typeof value === "string" ? value : "";
}

export function MapPackDelivery(doc: any): PackDeliveryRecord {
    const Lines: PackDeliveryLine[] = Array.isArray(doc?.lines)
        ? doc.lines.filter((line: any) => typeof line?.catalogId === "string" && Number.isSafeInteger(line?.amount))
            .map((line: any) => ({ catalogId: line.catalogId, amount: line.amount, ...(typeof line.name === "string" ? { name: line.name } : {}) }))
        : [];
    return {
        deliveryId: String(doc?.deliveryId ?? doc?._id ?? ""),
        userId: Text(doc?.userId),
        source: SOURCES.includes(doc?.source) ? doc.source : "staff",
        ...(typeof doc?.packId === "string" ? { packId: doc.packId } : {}),
        packName: Text(doc?.packName),
        lines: Lines,
        reason: Text(doc?.reason),
        queuedAt: Text(doc?.queuedAt),
        queuedBy: Text(doc?.queuedBy),
        // An unknown status is treated as failed: never delivered by itself, shown to the operator.
        status: STATUSES.includes(doc?.status) ? doc.status : "failed",
        attempts: Number.isSafeInteger(doc?.attempts) ? doc.attempts : 0,
        updatedAt: Text(doc?.updatedAt),
        ...(typeof doc?.grantedAt === "string" ? { grantedAt: doc.grantedAt } : {}),
        ...(typeof doc?.note === "string" ? { note: doc.note } : {}),
        ...(typeof doc?.runId === "string" ? { runId: doc.runId } : {}),
        ...(doc?.noticeOwed === true ? { noticeOwed: true } : {}),
        ...(typeof doc?.noticeShownAt === "string" ? { noticeShownAt: doc.noticeShownAt } : {}),
    };
}

function IsDuplicateKey(error: unknown): boolean {
    return typeof error === "object" && error !== null && (error as { code?: unknown }).code === 11000;
}

export class MongoPackDeliveryRepository implements PackDeliveryRepository {
    async insertIfAbsent(record: PackDeliveryRecord): Promise<boolean> {
        const Db = await GetMongoDb();
        try {
            await Db.collection(Collections.PackDeliveries).insertOne({ _id: record.deliveryId as any, ...record });
            return true;
        } catch (error) {
            if (IsDuplicateKey(error)) return false;
            throw error;
        }
    }

    async find(deliveryId: string): Promise<PackDeliveryRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.PackDeliveries).findOne({ _id: { $eq: deliveryId as any } });
        return Doc === null ? undefined : MapPackDelivery(Doc);
    }

    async list(filter: PackDeliveryFilter): Promise<PackDeliveryRecord[]> {
        const Db = await GetMongoDb();
        const Query: Document = {};
        if (filter.userId !== undefined) Query.userId = { $eq: filter.userId };
        if (filter.status !== undefined) Query.status = { $eq: filter.status };
        if (filter.source !== undefined) Query.source = { $eq: filter.source };
        if (filter.runId !== undefined) Query.runId = { $eq: filter.runId };
        if (filter.before !== undefined) Query.queuedAt = { $lt: filter.before };
        return (await Db.collection(Collections.PackDeliveries).find(Query).sort({ queuedAt: -1 }).limit(filter.limit).toArray()).map(MapPackDelivery);
    }

    async update(deliveryId: string, fromStatus: PackDeliveryStatus,
        set: Pick<PackDeliveryRecord, "status" | "attempts" | "updatedAt"> & Partial<Pick<PackDeliveryRecord, "note" | "grantedAt" | "noticeOwed">>): Promise<boolean> {
        const Db = await GetMongoDb();
        const Set: Document = { status: set.status, attempts: set.attempts, updatedAt: set.updatedAt };
        if (set.note !== undefined) Set.note = set.note;
        if (set.grantedAt !== undefined) Set.grantedAt = set.grantedAt;
        if (set.noticeOwed === true) Set.noticeOwed = true;
        const Result = await Db.collection(Collections.PackDeliveries).updateOne(
            { _id: { $eq: deliveryId as any }, status: { $eq: fromStatus } },
            { $set: Set, ...(set.note === undefined ? { $unset: { note: "" } } : {}) },
        );
        return Result.matchedCount === 1;
    }

    async counts(): Promise<Record<PackDeliveryStatus, number>> {
        const Db = await GetMongoDb();
        const Out: Record<PackDeliveryStatus, number> = { pending: 0, granted: 0, failed: 0, cancelled: 0 };
        for (const Row of await Db.collection(Collections.PackDeliveries).aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]).toArray()) {
            if (STATUSES.includes(Row._id as PackDeliveryStatus)) Out[Row._id as PackDeliveryStatus] = Number(Row.n ?? 0);
        }
        return Out;
    }

    async listNoticeOwed(filter: { userId?: string; limit: number }): Promise<PackDeliveryRecord[]> {
        const Db = await GetMongoDb();
        const Query: Document = { noticeOwed: { $eq: true }, status: { $eq: "granted" } };
        if (filter.userId !== undefined) Query.userId = { $eq: filter.userId };
        return (await Db.collection(Collections.PackDeliveries).find(Query).sort({ grantedAt: 1 }).limit(filter.limit).toArray()).map(MapPackDelivery);
    }

    async markNoticeShown(deliveryId: string, at: string): Promise<boolean> {
        const Db = await GetMongoDb();
        const Result = await Db.collection(Collections.PackDeliveries).updateOne(
            { _id: { $eq: deliveryId as any }, noticeOwed: { $eq: true } },
            { $set: { noticeShownAt: at }, $unset: { noticeOwed: "" } },
        );
        return Result.modifiedCount === 1;
    }

    async clearNoticeOwed(userId: string): Promise<number> {
        const Db = await GetMongoDb();
        const Result = await Db.collection(Collections.PackDeliveries).updateMany(
            { userId: { $eq: userId }, noticeOwed: { $eq: true } }, { $unset: { noticeOwed: "" } });
        return Result.modifiedCount;
    }
}
