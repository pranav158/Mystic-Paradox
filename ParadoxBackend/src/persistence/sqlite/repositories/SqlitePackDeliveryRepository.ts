/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { SQLInputValue } from "node:sqlite";
import { PackDeliveryFilter, PackDeliveryRecord, PackDeliveryRepository, PackDeliveryStatus } from "../../contracts/PackDeliveryRepository";
import { MapPackDelivery } from "../../mongo/repositories/MongoPackDeliveryRepository";
import { SqliteDatabase } from "../database";
import { Doc, SqlInteger } from "../docTable";
import { Tables } from "../tables";

// _id = deliveryId, as in MongoDB.
export class SqlitePackDeliveryRepository implements PackDeliveryRepository {
    constructor(private readonly db: SqliteDatabase) {}

    insertIfAbsent(record: PackDeliveryRecord): Promise<boolean> {
        return this.db.write(undefined, (c) => Tables.packDeliveries.insertIfAbsent(c, record.deliveryId, { ...record } as Doc));
    }

    async find(deliveryId: string): Promise<PackDeliveryRecord | undefined> {
        const Found = await this.db.read(undefined, (c) => Tables.packDeliveries.get(c, deliveryId));
        return Found === undefined ? undefined : MapPackDelivery(Found);
    }

    async list(filter: PackDeliveryFilter): Promise<PackDeliveryRecord[]> {
        const Where: string[] = [];
        const Params: SQLInputValue[] = [];
        if (filter.userId !== undefined) { Where.push("userId = ?"); Params.push(filter.userId); }
        if (filter.status !== undefined) { Where.push("status = ?"); Params.push(filter.status); }
        if (filter.source !== undefined) { Where.push("source = ?"); Params.push(filter.source); }
        if (filter.runId !== undefined) { Where.push("runId = ?"); Params.push(filter.runId); }
        if (filter.before !== undefined) { Where.push("queuedAt < ?"); Params.push(filter.before); }
        return this.db.read(undefined, (c) => Tables.packDeliveries.find(c, Where.length > 0 ? Where.join(" AND ") : "1 = 1", Params,
            { orderBy: "queuedAt DESC", limit: SqlInteger(filter.limit, "limit") }).map(MapPackDelivery));
    }

    update(deliveryId: string, fromStatus: PackDeliveryStatus,
        set: Pick<PackDeliveryRecord, "status" | "attempts" | "updatedAt"> & Partial<Pick<PackDeliveryRecord, "note" | "grantedAt" | "noticeOwed">>): Promise<boolean> {
        return this.db.write(undefined, (c) => {
            const Row = Tables.packDeliveries.row(c, deliveryId);
            if (Row === undefined || Row.doc.status !== fromStatus) return false;
            const Set: Doc = { status: set.status, attempts: set.attempts, updatedAt: set.updatedAt };
            if (set.note !== undefined) Set.note = set.note;
            if (set.grantedAt !== undefined) Set.grantedAt = set.grantedAt;
            if (set.noticeOwed === true) Set.noticeOwed = true;
            Tables.packDeliveries.patch(c, Row, Set, set.note === undefined ? ["note"] : []);
            return true;
        });
    }

    counts(): Promise<Record<PackDeliveryStatus, number>> {
        return this.db.read(undefined, (c) => {
            const Out: Record<PackDeliveryStatus, number> = { pending: 0, granted: 0, failed: 0, cancelled: 0 };
            for (const Row of c.all(`SELECT status AS status, COUNT(*) AS n FROM ${Tables.packDeliveries.quoted} GROUP BY status`)) {
                const Status = MapPackDelivery({ status: Row.status }).status;
                if (Row.status === Status) Out[Status] = Number(Row.n ?? 0);
            }
            return Out;
        });
    }

    // noticeOwed is not a column: the account's (or every) granted delivery is read and the owed ones kept. A local realm has few.
    async listNoticeOwed(filter: { userId?: string; limit: number }): Promise<PackDeliveryRecord[]> {
        const Where = filter.userId !== undefined ? "status = ? AND userId = ?" : "status = ?";
        const Params: SQLInputValue[] = filter.userId !== undefined ? ["granted", filter.userId] : ["granted"];
        const Rows = await this.db.read(undefined, (c) => Tables.packDeliveries.find(c, Where, Params));
        return Rows.filter((doc) => doc.noticeOwed === true).map(MapPackDelivery)
            .sort((a, b) => (a.grantedAt ?? "").localeCompare(b.grantedAt ?? "")).slice(0, SqlInteger(filter.limit, "limit"));
    }

    markNoticeShown(deliveryId: string, at: string): Promise<boolean> {
        return this.db.write(undefined, (c) => {
            const Row = Tables.packDeliveries.row(c, deliveryId);
            if (Row === undefined || Row.doc.noticeOwed !== true) return false;
            Tables.packDeliveries.patch(c, Row, { noticeShownAt: at }, ["noticeOwed"]);
            return true;
        });
    }

    clearNoticeOwed(userId: string): Promise<number> {
        return this.db.write(undefined, (c) => {
            let Cleared = 0;
            for (const Row of Tables.packDeliveries.rows(c, "userId = ?", [userId])) {
                if (Row.doc.noticeOwed !== true) continue;
                Tables.packDeliveries.patch(c, Row, {}, ["noticeOwed"]);
                Cleared += 1;
            }
            return Cleared;
        });
    }
}
