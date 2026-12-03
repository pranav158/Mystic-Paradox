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
import {
    ADMIN_LIST_ROLES,
    AccessStateChanges,
    AccountApprovalSource,
    AccountApprovalStatus,
    AccountOperationalStatus,
    LauncherAccountRepository,
    LauncherAccountRecord,
    LauncherConsentRecord,
    LauncherDeletionRecord,
    RuntimeChannelChoice
} from "../../contracts/LauncherAccountRepository";

// Reads/writes the SAME `accounts` collection as MongoAccountRepository (see
// the contract file's header comment) — this class never imports or modifies
// MongoAccountRepository. create() additionally seeds `name`/`notes`, the two
// fields MongoAccountRepository's own findByUserId projects — see the contract
// file's header comment for why.
function ToRecord(Doc: any): LauncherAccountRecord {
    return {
        userId: Doc.userId,
        email: Doc.email ?? undefined,
        displayNameNormalized: Doc.displayNameNormalized,
        displayName: Doc.displayName,
        passwordHash: Doc.passwordHash ?? undefined,
        status: Doc.status,
        approvalStatus: Doc.approvalStatus ?? undefined,
        approvalUpdatedAt: Doc.approvalUpdatedAt ?? undefined,
        approvalUpdatedBy: Doc.approvalUpdatedBy ?? undefined,
        approvalReason: Doc.approvalReason ?? undefined,
        approvalSource: Doc.approvalSource === "operator" || Doc.approvalSource === "discord-role" ? Doc.approvalSource : undefined,
        roles: Doc.roles ?? ["player"],
        rolesUpdatedAt: Doc.rolesUpdatedAt ?? undefined,
        rolesUpdatedBy: Doc.rolesUpdatedBy ?? undefined,
        createdAt: Doc.createdAt,
        lastLoginAt: Doc.lastLoginAt ?? undefined,
        usernameSet: Doc.usernameSet ?? undefined,
        consent: Doc.consent ?? undefined,
        deletion: Doc.deletion ?? undefined,
        emailVerifiedAt: Doc.emailVerifiedAt ?? undefined,
        emailVerificationPendingSince: Doc.emailVerificationPendingSince ?? undefined,
        runtimeChannelChoice: Doc.runtimeChannelChoice === "stable" || Doc.runtimeChannelChoice === "test" ? Doc.runtimeChannelChoice : undefined,
        petChoice: typeof Doc.petChoice === "string" ? Doc.petChoice : undefined
    };
}

export class MongoLauncherAccountRepository implements LauncherAccountRepository {
    async findByUserId(userId: string, session?: ClientSession): Promise<LauncherAccountRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.Accounts).findOne(
            { _id: { $eq: userId as any }, displayNameNormalized: { $exists: true } },
            { session }
        );

        return Doc == undefined ? undefined : ToRecord(Doc);
    }

    async findByEmail(normalizedEmail: string): Promise<LauncherAccountRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.Accounts).findOne({ email: normalizedEmail });

        return Doc == undefined ? undefined : ToRecord(Doc);
    }

    async findByDisplayNameNormalized(normalizedDisplayName: string): Promise<LauncherAccountRecord | undefined> {
        const Db = await GetMongoDb();
        const Doc = await Db.collection(Collections.Accounts).findOne({ displayNameNormalized: normalizedDisplayName });

        return Doc == undefined ? undefined : ToRecord(Doc);
    }

    async create(account: LauncherAccountRecord, session?: ClientSession): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.Accounts).insertOne({
            _id: account.userId as any,
            userId: account.userId,
            email: account.email,
            displayNameNormalized: account.displayNameNormalized,
            displayName: account.displayName,
            passwordHash: account.passwordHash,
            status: account.status,
            approvalStatus: account.approvalStatus,
            approvalUpdatedAt: account.approvalUpdatedAt,
            approvalUpdatedBy: account.approvalUpdatedBy,
            approvalReason: account.approvalReason,
            roles: account.roles,
            rolesUpdatedAt: account.rolesUpdatedAt,
            rolesUpdatedBy: account.rolesUpdatedBy,
            createdAt: account.createdAt,
            lastLoginAt: account.lastLoginAt,
            usernameSet: account.usernameSet,
            consent: account.consent,
            deletion: account.deletion,
            // [2026-10-15] Written only when set: an absent field is what the "not verified" queries look for (null matches it too).
            ...(account.emailVerifiedAt === undefined ? {} : { emailVerifiedAt: account.emailVerifiedAt }),
            ...(account.emailVerificationPendingSince === undefined ? {} : { emailVerificationPendingSince: account.emailVerificationPendingSince }),
            // Game-owned fields (AccountRepository/AccountRecord) — see this file's
            // header comment for why a launcher-created account needs these too.
            name: account.displayName,
            notes: 0
        }, { session });
    }

    // [2026-10-15] Verified: the verification time is set and the pending mark goes.
    async setEmailVerified(userId: string, verifiedAt: string): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.Accounts).updateOne(
            { _id: userId as any, displayNameNormalized: { $exists: true } },
            { $set: { emailVerifiedAt: verifiedAt }, $unset: { emailVerificationPendingSince: "" } }
        );
    }

    // [2026-10-17] The launcher's channel switch (test-channel accounts only; services/runtimeChannelChoice.ts).
    async setRuntimeChannelChoice(userId: string, choice: RuntimeChannelChoice): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.Accounts).updateOne(
            { _id: userId as any, displayNameNormalized: { $exists: true } },
            { $set: { runtimeChannelChoice: choice } }
        );
    }

    // [2026-10-28] The pet picked with `!pet` (services/pets.ts).
    async setPetChoice(userId: string, choice: string): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.Accounts).updateOne(
            { _id: userId as any, displayNameNormalized: { $exists: true } },
            { $set: { petChoice: choice } }
        );
    }

    // [2026-10-15] A password reset by code replaces the hash.
    async setPasswordHash(userId: string, passwordHash: string): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.Accounts).updateOne(
            { _id: userId as any, displayNameNormalized: { $exists: true } },
            { $set: { passwordHash } }
        );
    }

    // [2026-10-15] Unverified registrations pending since before the cut-off (oldest first). emailVerifiedAt: null matches a missing field too.
    async listUnverifiedRegistrations(pendingBeforeIso: string, limit: number): Promise<LauncherAccountRecord[]> {
        const Db = await GetMongoDb();
        const Docs = await Db.collection(Collections.Accounts)
            .find({
                displayNameNormalized: { $exists: true },
                emailVerificationPendingSince: { $lt: pendingBeforeIso },
                emailVerifiedAt: null
            })
            .sort({ emailVerificationPendingSince: 1 })
            .limit(limit)
            .toArray();
        return Docs.map(ToRecord);
    }

    // [2026-10-15] Removes the account only while it is still an unverified registration pending since before the cut-off: an account
    // verified meanwhile, or any account that was never pending, stays.
    async deleteUnverifiedRegistration(userId: string, pendingBeforeIso: string): Promise<boolean> {
        const Db = await GetMongoDb();
        const Result = await Db.collection(Collections.Accounts).deleteOne({
            _id: userId as any,
            displayNameNormalized: { $exists: true },
            emailVerificationPendingSince: { $lt: pendingBeforeIso },
            emailVerifiedAt: null
        });
        return Result.deletedCount === 1;
    }

    async setConsent(userId: string, consent: LauncherConsentRecord): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.Accounts).updateOne(
            { _id: userId as any, displayNameNormalized: { $exists: true } },
            { $set: { consent } }
        );
    }

    async setDeletion(userId: string, deletion: LauncherDeletionRecord | undefined): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.Accounts).updateOne(
            { _id: userId as any, displayNameNormalized: { $exists: true } },
            deletion === undefined ? { $unset: { deletion: "" } } : { $set: { deletion } }
        );
    }

    async listDeletionsDue(nowIso: string, limit: number): Promise<LauncherAccountRecord[]> {
        const Db = await GetMongoDb();
        const Docs = await Db.collection(Collections.Accounts)
            .find({ displayNameNormalized: { $exists: true }, "deletion.scheduledFor": { $lte: nowIso } })
            .sort({ "deletion.scheduledFor": 1 })
            .limit(limit)
            .toArray();
        return Docs.map(ToRecord);
    }

    async updateLastLogin(userId: string, whenIso: string): Promise<void> {
        const Db = await GetMongoDb();
        await Db.collection(Collections.Accounts).updateOne({ _id: userId as any }, { $set: { lastLoginAt: whenIso } });
    }

    async setUsername(userId: string, displayName: string, displayNameNormalized: string): Promise<void> {
        const Db = await GetMongoDb();
        // Also updates `name` (the game-facing display name GetUsernameForUserId reads).
        await Db.collection(Collections.Accounts).updateOne(
            { _id: userId as any },
            { $set: { displayName, displayNameNormalized, name: displayName, usernameSet: true } }
        );
    }

    async listForAdmin(filters: {
        approvalStatus?: AccountApprovalStatus;
        status?: AccountOperationalStatus;
        /** Only accounts that hold this role (for example the dashboard's Testers filter). */
        role?: string;
        approvalSource?: AccountApprovalSource;
        search?: string;
        searchUserIds?: string[];
        skip: number;
        limit: number;
    }): Promise<{ accounts: LauncherAccountRecord[]; total: number }> {
        const Db = await GetMongoDb();
        const And: any[] = [{ displayNameNormalized: { $exists: true } }];
        if (filters.approvalSource != undefined) And.push({ approvalSource: filters.approvalSource });

        if (filters.approvalStatus === "approved") {
            And.push({ $or: [{ approvalStatus: "approved" }, { approvalStatus: { $exists: false } }] });
        } else if (filters.approvalStatus != undefined) {
            And.push({ approvalStatus: filters.approvalStatus });
        }
        if (filters.status != undefined) {
            And.push({ status: filters.status });
        }
        if (filters.role === "none") {
            And.push({ roles: { $nin: [...ADMIN_LIST_ROLES] } });
        } else if (filters.role != undefined) {
            And.push({ roles: filters.role });
        }
        if (filters.search) {
            const Escaped = filters.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const Pattern = new RegExp(Escaped, "i");
            And.push({ $or: [{ displayName: Pattern }, { email: Pattern }, { userId: Pattern },
                ...(filters.searchUserIds && filters.searchUserIds.length > 0 ? [{ userId: { $in: filters.searchUserIds } }] : [])] });
        }

        const Query = { $and: And };
        const Collection = Db.collection(Collections.Accounts);
        const [Docs, Total] = await Promise.all([
            Collection.find(Query).sort({ createdAt: -1 }).skip(filters.skip).limit(filters.limit).toArray(),
            Collection.countDocuments(Query)
        ]);

        return { accounts: Docs.map(ToRecord), total: Total };
    }

    async setAccessState(
        userId: string,
        changes: AccessStateChanges
    ): Promise<LauncherAccountRecord | undefined> {
        const Db = await GetMongoDb();
        const Set: Record<string, unknown> = {
            approvalUpdatedAt: changes.approvalUpdatedAt,
            approvalUpdatedBy: changes.approvalUpdatedBy,
            approvalReason: changes.approvalReason ?? ""
        };
        if (changes.approvalStatus != undefined) Set.approvalStatus = changes.approvalStatus;
        if (changes.status != undefined) Set.status = changes.status;
        if (changes.approvalSource != undefined) Set.approvalSource = changes.approvalSource;

        const Result = await Db.collection(Collections.Accounts).findOneAndUpdate(
            { _id: userId as any, displayNameNormalized: { $exists: true } },
            { $set: Set },
            { returnDocument: "after" }
        );
        return Result == null ? undefined : ToRecord(Result);
    }

    async updateRoles(
        userId: string,
        roles: string[],
        changes: { rolesUpdatedAt: string; rolesUpdatedBy: string },
        session?: ClientSession
    ): Promise<LauncherAccountRecord | undefined> {
        const Db = await GetMongoDb();
        const Result = await Db.collection(Collections.Accounts).findOneAndUpdate(
            { _id: userId as any, displayNameNormalized: { $exists: true } },
            { $set: { roles, rolesUpdatedAt: changes.rolesUpdatedAt, rolesUpdatedBy: changes.rolesUpdatedBy } },
            { returnDocument: "after", session }
        );
        return Result == null ? undefined : ToRecord(Result);
    }
}
