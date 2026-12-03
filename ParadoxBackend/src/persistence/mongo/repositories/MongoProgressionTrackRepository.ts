/*
 * Original work Copyright (C) 2026 gwog :3 (SyST3MDeV/Undaunted)
 * Modified work Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 *
 * Licensed under the GNU Affero General Public License v3.0.
 * You may obtain a copy of the License at the root of this repository.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { ClientSession } from "mongodb";
import { GetMongoDb } from "../client";
import { Collections } from "../collections";
import { ProgressionTrackRepository } from "../../contracts/ProgressionTrackRepository";
import { ProgressionTrackRecord, ProgressionObjectiveEventRecord, ProgressionObjectiveRecord, WeaponReforgeState } from "../../mapping/domainTypes";

// WP-1 (Plans/PROGRESSION_XP_COMBAT_DATA_IMPLEMENTATION_PLAN.md section 5.1/16). _id is the
// composite "userId::progressionId" string — Mongo has no native composite-key _id without a
// nested-document key, and a flat string _id is simplest to reason about for a unique
// {userId, progressionId} pair while still supporting the plan's required unique index shape
// (a secondary compound index is ALSO created in indexes.ts so lookups by userId alone stay
// fast without depending on _id's internal format).
//
// increment() uses $inc, which MongoDB documents as atomic on a single document (plan section
// 11.3: "For Mongo use atomic $inc" for concurrent-grant safety) — this is deliberately NOT a
// read-modify-write like the wallet/inventory JSON-blob repositories, because two legitimate
// simultaneous kills granting the identical amount must both land (plan section 7.2: never
// dedupe by amount+short-time-window).

/**
 * [2026-10-26] The update of a mastery card XP-bar row (mergeObjectives `xpBar`): one atomic pipeline update that takes the
 * row's (completedCount, value) when it is later than the stored pair - a higher level, or the same level with a higher value -
 * and keeps the stored pair otherwise. A missing document reads as level -1, so an upsert always takes the row.
 */
export function XpBarMergePipeline(userId: string, row: { objectiveId: string; value: number; completedCount: number }, now: string): object[] {
    const StoredCount = { $ifNull: ["$completedCount", -1] };
    const IsLater = {
        $or: [
            { $gt: [row.completedCount, StoredCount] },
            { $and: [{ $eq: [row.completedCount, StoredCount] }, { $gt: [row.value, { $ifNull: ["$value", -1] }] }] }
        ]
    };
    return [{
        $set: {
            value: { $cond: [IsLater, row.value, "$value"] },
            completedCount: { $cond: [IsLater, row.completedCount, "$completedCount"] },
            userId: { $literal: userId },
            objectiveId: { $literal: row.objectiveId },
            updatedAt: { $literal: now }
        }
    }];
}

export class MongoProgressionTrackRepository implements ProgressionTrackRepository {
    private TrackId(userId: string, progressionId: string): string {
        return `${userId}::${progressionId}`;
    }

    async getAllForUser(userId: string): Promise<ProgressionTrackRecord[]> {
        const Db = await GetMongoDb();
        const Docs = await Db.collection(Collections.ProgressionTracks).find({ userId }).toArray();

        return Docs.map((Doc) => ({
            userId: Doc.userId,
            progressionId: Doc.progressionId,
            progress: Doc.progress,
            confirmedFremiumRank: Doc.confirmedFremiumRank,
            confirmedPremiumRank: Doc.confirmedPremiumRank,
            updateVersion: Doc.updateVersion,
            createdAt: Doc.createdAt,
            updatedAt: Doc.updatedAt,
            reforge: Doc.reforge ?? undefined,
            prestigeClaimed: Doc.prestigeClaimed ?? undefined,
            prestigePremiumClaimed: Doc.prestigePremiumClaimed ?? undefined
        }));
    }

    async get(userId: string, progressionId: string, session?: ClientSession): Promise<ProgressionTrackRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.ProgressionTracks).findOne({ _id: this.TrackId(userId, progressionId) as any }, { session });

        if (Doc == undefined) {
            return undefined;
        }

        return {
            userId: Doc.userId,
            progressionId: Doc.progressionId,
            progress: Doc.progress,
            confirmedFremiumRank: Doc.confirmedFremiumRank,
            confirmedPremiumRank: Doc.confirmedPremiumRank,
            updateVersion: Doc.updateVersion,
            createdAt: Doc.createdAt,
            updatedAt: Doc.updatedAt,
            reforge: Doc.reforge ?? undefined,
            prestigeClaimed: Doc.prestigeClaimed ?? undefined,
            prestigePremiumClaimed: Doc.prestigePremiumClaimed ?? undefined
        };
    }

    async increment(userId: string, progressionId: string, amount: number, session?: ClientSession): Promise<ProgressionTrackRecord> {
        const Db = await GetMongoDb();
        const Now = new Date().toISOString();
        const Id = this.TrackId(userId, progressionId);

        // findOneAndUpdate with upsert:true + $inc is atomic even on first-creation: if two
        // concurrent requests race to create the same track, MongoDB guarantees only one insert
        // succeeds and the other's $inc applies to the just-created document (no lost update).
        const Result = await Db.collection(Collections.ProgressionTracks).findOneAndUpdate(
            { _id: Id as any },
            {
                $inc: { progress: amount, updateVersion: 1 },
                $set: { userId, progressionId, updatedAt: Now },
                $setOnInsert: {
                    confirmedFremiumRank: 0,
                    confirmedPremiumRank: 0,
                    createdAt: Now
                }
            },
            { upsert: true, returnDocument: "after", session }
        );

        const Doc = Result as any;

        if (Doc == undefined) {
            // Should be unreachable with upsert:true, but keeps the return type honest rather
            // than asserting past a theoretical null from the driver.
            throw new Error(`ProgressionTrack upsert for ${Id} unexpectedly returned no document.`);
        }

        return {
            userId: Doc.userId,
            progressionId: Doc.progressionId,
            progress: Doc.progress,
            confirmedFremiumRank: Doc.confirmedFremiumRank,
            confirmedPremiumRank: Doc.confirmedPremiumRank,
            updateVersion: Doc.updateVersion,
            createdAt: Doc.createdAt,
            updatedAt: Doc.updatedAt,
            reforge: Doc.reforge ?? undefined,
            prestigeClaimed: Doc.prestigeClaimed ?? undefined,
            prestigePremiumClaimed: Doc.prestigePremiumClaimed ?? undefined
        };
    }

    async setProgressIfGreater(userId: string, progressionId: string, value: number): Promise<ProgressionTrackRecord> {
        const Db = await GetMongoDb();
        const Now = new Date().toISOString();
        const Id = this.TrackId(userId, progressionId);

        // $max is Mongo's native atomic "set field to the greater of its current value and the
        // given value" operator — exactly the monotonic max-guard rule proven from real traffic
        // (see ProgressionObjectiveRecord's doc comment), with no read-then-compare race window.
        const Result = await Db.collection(Collections.ProgressionTracks).findOneAndUpdate(
            { _id: Id as any },
            {
                $max: { progress: value },
                $set: { userId, progressionId, updatedAt: Now },
                $inc: { updateVersion: 1 },
                $setOnInsert: {
                    confirmedFremiumRank: 0,
                    confirmedPremiumRank: 0,
                    createdAt: Now
                }
            },
            { upsert: true, returnDocument: "after" }
        );

        const Doc = Result as any;
        if (Doc == undefined) {
            throw new Error(`ProgressionTrack setProgressIfGreater upsert for ${Id} unexpectedly returned no document.`);
        }

        return {
            userId: Doc.userId,
            progressionId: Doc.progressionId,
            progress: Doc.progress,
            confirmedFremiumRank: Doc.confirmedFremiumRank,
            confirmedPremiumRank: Doc.confirmedPremiumRank,
            updateVersion: Doc.updateVersion,
            createdAt: Doc.createdAt,
            updatedAt: Doc.updatedAt,
            reforge: Doc.reforge ?? undefined,
            prestigeClaimed: Doc.prestigeClaimed ?? undefined,
            prestigePremiumClaimed: Doc.prestigePremiumClaimed ?? undefined
        };
    }

    async setConfirmedFremiumRank(userId: string, progressionId: string, rank: number): Promise<ProgressionTrackRecord> {
        const Db = await GetMongoDb();
        const Now = new Date().toISOString();
        const Id = this.TrackId(userId, progressionId);

        // [stage 4 fix] $max instead of $set — a stale/replayed confirm (e.g. out-of-order
        // network retry) can never LOWER an already-higher confirmed rank. The controller
        // (ConfirmPublicProgressionRank) has already validated `rank` is in-range and the
        // account's persisted XP qualifies for it before this is called; $max is the second
        // layer, guarding against replay/reordering, not against a malicious rank value.
        const Result = await Db.collection(Collections.ProgressionTracks).findOneAndUpdate(
            { _id: Id as any },
            {
                $max: { confirmedFremiumRank: rank },
                $set: { userId, progressionId, updatedAt: Now },
                $inc: { updateVersion: 1 },
                $setOnInsert: {
                    progress: 0,
                    confirmedPremiumRank: 0,
                    createdAt: Now
                }
            },
            { upsert: true, returnDocument: "after" }
        );

        const Doc = Result as any;
        if (Doc == undefined) {
            throw new Error(`ProgressionTrack setConfirmedFremiumRank upsert for ${Id} unexpectedly returned no document.`);
        }

        return {
            userId: Doc.userId,
            progressionId: Doc.progressionId,
            progress: Doc.progress,
            confirmedFremiumRank: Doc.confirmedFremiumRank,
            confirmedPremiumRank: Doc.confirmedPremiumRank,
            updateVersion: Doc.updateVersion,
            createdAt: Doc.createdAt,
            updatedAt: Doc.updatedAt,
            reforge: Doc.reforge ?? undefined,
            prestigeClaimed: Doc.prestigeClaimed ?? undefined,
            prestigePremiumClaimed: Doc.prestigePremiumClaimed ?? undefined
        };
    }

    // [2026-10-29] The premium side of the same confirm, with the same $max guard (ConfirmPremiumProgressionRank validates first).
    async setConfirmedPremiumRank(userId: string, progressionId: string, rank: number): Promise<ProgressionTrackRecord> {
        const Db = await GetMongoDb();
        const Now = new Date().toISOString();
        const Id = this.TrackId(userId, progressionId);

        const Result = await Db.collection(Collections.ProgressionTracks).findOneAndUpdate(
            { _id: Id as any },
            {
                $max: { confirmedPremiumRank: rank },
                $set: { userId, progressionId, updatedAt: Now },
                $inc: { updateVersion: 1 },
                $setOnInsert: {
                    progress: 0,
                    confirmedFremiumRank: 0,
                    createdAt: Now
                }
            },
            { upsert: true, returnDocument: "after" }
        );

        const Doc = Result as any;
        if (Doc == undefined) {
            throw new Error(`ProgressionTrack setConfirmedPremiumRank upsert for ${Id} unexpectedly returned no document.`);
        }

        return {
            userId: Doc.userId,
            progressionId: Doc.progressionId,
            progress: Doc.progress,
            confirmedFremiumRank: Doc.confirmedFremiumRank,
            confirmedPremiumRank: Doc.confirmedPremiumRank,
            updateVersion: Doc.updateVersion,
            createdAt: Doc.createdAt,
            updatedAt: Doc.updatedAt,
            reforge: Doc.reforge ?? undefined,
            prestigeClaimed: Doc.prestigeClaimed ?? undefined,
            prestigePremiumClaimed: Doc.prestigePremiumClaimed ?? undefined
        };
    }

    async spend(userId: string, progressionId: string, amount: number, session?: ClientSession): Promise<ProgressionTrackRecord | undefined> {
        const Db = await GetMongoDb();
        const Now = new Date().toISOString();
        const Id = this.TrackId(userId, progressionId);

        // Same overspend-guard shape as WalletRepository.incrementBalance: the filter only matches
        // (and therefore only applies the $inc) when progress is already >= amount, so this can
        // never drive progress negative and never needs a separate read-then-write race window.
        const Result = await Db.collection(Collections.ProgressionTracks).findOneAndUpdate(
            { _id: Id as any, progress: { $gte: amount } },
            {
                $inc: { progress: -amount, updateVersion: 1 },
                $set: { userId, progressionId, updatedAt: Now }
            },
            { session, returnDocument: "after" }
        );

        const Doc = Result as any;
        if (Doc == undefined) {
            return undefined;
        }

        return {
            userId: Doc.userId,
            progressionId: Doc.progressionId,
            progress: Doc.progress,
            confirmedFremiumRank: Doc.confirmedFremiumRank,
            confirmedPremiumRank: Doc.confirmedPremiumRank,
            updateVersion: Doc.updateVersion,
            createdAt: Doc.createdAt,
            updatedAt: Doc.updatedAt,
            reforge: Doc.reforge ?? undefined,
            prestigeClaimed: Doc.prestigeClaimed ?? undefined,
            prestigePremiumClaimed: Doc.prestigePremiumClaimed ?? undefined
        };
    }

    async appendObjectiveEvent(event: ProgressionObjectiveEventRecord): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.ProgressionObjectiveEvents).insertOne({
            userId: event.userId,
            rawBody: event.rawBody,
            receivedAt: event.receivedAt
        });
    }

    async getAllObjectivesForUser(userId: string): Promise<ProgressionObjectiveRecord[]> {
        const Db = await GetMongoDb();
        const Docs = await Db.collection(Collections.ProgressionObjectives).find({ userId }).toArray();

        return Docs.map((Doc) => ({
            userId: Doc.userId,
            objectiveId: Doc.objectiveId,
            value: Doc.value,
            completedCount: Doc.completedCount,
            updatedAt: Doc.updatedAt
        }));
    }

    async beginReforge(userId: string, progressionId: string, expectedProgress: number, expectedVersion: number,
        reforge: WeaponReforgeState): Promise<ProgressionTrackRecord | undefined> {
        const Db = await GetMongoDb();
        const Result = await Db.collection(Collections.ProgressionTracks).findOneAndUpdate(
            {
                _id: this.TrackId(userId, progressionId) as any,
                progress: { $eq: expectedProgress },
                updateVersion: { $eq: expectedVersion },
                "reforge.status": { $ne: "open" }
            },
            {
                $set: { progress: 0, confirmedFremiumRank: 0, confirmedPremiumRank: 0, reforge, updatedAt: reforge.openedAt },
                $inc: { updateVersion: 1 }
            },
            { returnDocument: "after" }
        );
        return Result == undefined ? undefined : (await this.get(userId, progressionId));
    }

    async lowerTrack(userId: string, progressionId: string, expectedProgress: number, expectedVersion: number,
        set: { progress: number; confirmedFremiumRank: number; confirmedPremiumRank: number; updatedAt: string }): Promise<ProgressionTrackRecord | undefined> {
        const Db = await GetMongoDb();
        const Result = await Db.collection(Collections.ProgressionTracks).findOneAndUpdate(
            {
                _id: this.TrackId(userId, progressionId) as any,
                progress: { $eq: expectedProgress },
                updateVersion: { $eq: expectedVersion },
                "reforge.status": { $ne: "open" }
            },
            { $set: { ...set }, $inc: { updateVersion: 1 } },
            { returnDocument: "after" }
        );
        return Result == undefined ? undefined : (await this.get(userId, progressionId));
    }

    async updateReforge(userId: string, progressionId: string, reforgeId: string, expected: Partial<WeaponReforgeState>,
        set: Partial<WeaponReforgeState>, session?: ClientSession): Promise<boolean> {
        const Db = await GetMongoDb();
        const Filter: Record<string, unknown> = { _id: this.TrackId(userId, progressionId), "reforge.reforgeId": { $eq: reforgeId } };
        for (const [Key, Value] of Object.entries(expected)) Filter[`reforge.${Key}`] = { $eq: Value };
        const Set: Record<string, unknown> = {};
        for (const [Key, Value] of Object.entries(set)) Set[`reforge.${Key}`] = Value;
        const Result = await Db.collection(Collections.ProgressionTracks).updateOne(Filter as any, { $set: Set }, { session });
        return Result.modifiedCount === 1;
    }

    async claimPrestigeLevels(userId: string, progressionId: string, claimedBefore: number, levels: number, minProgress: number,
        session?: ClientSession): Promise<boolean> {
        const Db = await GetMongoDb();
        const ClaimedFilter = claimedBefore === 0
            ? { $or: [{ prestigeClaimed: { $exists: false } }, { prestigeClaimed: { $eq: 0 } }] }
            : { prestigeClaimed: { $eq: claimedBefore } };
        const Result = await Db.collection(Collections.ProgressionTracks).updateOne(
            { _id: this.TrackId(userId, progressionId) as any, progress: { $gte: minProgress }, ...ClaimedFilter },
            { $inc: { prestigeClaimed: levels }, $set: { updatedAt: new Date().toISOString() } },
            { session }
        );
        return Result.modifiedCount === 1;
    }

    async claimPrestigeShares(userId: string, progressionId: string, before: { free: number; premium: number | undefined }, premiumBase: number,
        add: { free: number; premium: number }, minProgress: number, session?: ClientSession): Promise<boolean> {
        const Db = await GetMongoDb();
        const FreeFilter = before.free === 0
            ? { $or: [{ prestigeClaimed: { $exists: false } }, { prestigeClaimed: { $eq: 0 } }] }
            : { prestigeClaimed: { $eq: before.free } };
        const PremiumFilter = before.premium === undefined
            ? { prestigePremiumClaimed: { $exists: false } }
            : { prestigePremiumClaimed: { $eq: before.premium } };
        const Result = await Db.collection(Collections.ProgressionTracks).updateOne(
            { _id: this.TrackId(userId, progressionId) as any, progress: { $gte: minProgress }, $and: [FreeFilter, PremiumFilter] },
            { $set: { prestigeClaimed: before.free + add.free, prestigePremiumClaimed: (before.premium ?? premiumBase) + add.premium,
                updatedAt: new Date().toISOString() } },
            { session }
        );
        return Result.modifiedCount === 1;
    }

    async getObjectives(userId: string, objectiveIds: string[], session?: ClientSession): Promise<ProgressionObjectiveRecord[]> {
        if (objectiveIds.length === 0) return [];
        const Db = await GetMongoDb();
        const Ids = objectiveIds.map((ObjectiveId) => `${userId}::${ObjectiveId}`);
        const Docs = await Db.collection(Collections.ProgressionObjectives)
            .find({ _id: { $in: Ids as any[] }, userId: { $eq: userId } }, { session })
            .toArray();
        return Docs.map((Doc) => ({
            userId: Doc.userId,
            objectiveId: Doc.objectiveId,
            value: Doc.value,
            completedCount: Doc.completedCount,
            updatedAt: Doc.updatedAt
        }));
    }

    async mergeObjectives(userId: string, rows: { objectiveId: string; value: number; completedCount: number; xpBar?: boolean }[], session?: ClientSession): Promise<void> {
        if (rows.length === 0) return;
        const Db = await GetMongoDb();
        const Now = new Date().toISOString();
        await Db.collection(Collections.ProgressionObjectives).bulkWrite(rows.map((Row) => ({
            updateOne: {
                filter: { _id: `${userId}::${Row.objectiveId}` as any },
                update: Row.xpBar === true ? XpBarMergePipeline(userId, Row, Now) : {
                    $max: { value: Row.value, completedCount: Row.completedCount },
                    $set: { userId, objectiveId: Row.objectiveId, updatedAt: Now }
                },
                upsert: true
            }
        })), { session, ordered: false });
    }

    async setObjectiveIfGreater(userId: string, objectiveId: string, value: number, completedCount: number): Promise<ProgressionObjectiveRecord> {
        const Db = await GetMongoDb();
        const Now = new Date().toISOString();
        const Id = `${userId}::${objectiveId}`;

        const Result = await Db.collection(Collections.ProgressionObjectives).findOneAndUpdate(
            { _id: Id as any },
            {
                $max: { value, completedCount },
                $set: { userId, objectiveId, updatedAt: Now }
            },
            { upsert: true, returnDocument: "after" }
        );

        const Doc = Result as any;
        if (Doc == undefined) {
            throw new Error(`ProgressionObjective setObjectiveIfGreater upsert for ${Id} unexpectedly returned no document.`);
        }

        return {
            userId: Doc.userId,
            objectiveId: Doc.objectiveId,
            value: Doc.value,
            completedCount: Doc.completedCount,
            updatedAt: Doc.updatedAt
        };
    }
}
