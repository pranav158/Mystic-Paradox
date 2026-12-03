/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { Document } from "mongodb";
import { Collections } from "../persistence/mongo/collections";
import { RealmsCollections } from "../realms/persistence/mongo/collections";
import { AccountDeletionContext, AccountDeletionDeleteStep, CoreAccountDeletionSteps } from "../persistence/mongo/accountDeletionPlan";

// [2026-10-19] The test server's copy of chosen accounts (config/serverInstance.ts): the account record and its game data, read from
// the main server's database and written over the account's earlier copy in the test database. Which rows belong to an account comes
// from the account deletion plan (persistence/mongo/accountDeletionPlan.ts), the one place that lists them all; only the game-data
// collections below are copied. Sign-in sessions, codes, live realm presence, parties and the monitors' rows are not: a tester signs
// in once on the test server, and the monitors start empty there. Nothing is ever written to the main database.

/** The collections copied, by their deletion-plan step ("delete" steps; the account record is copied separately). */
export const COPIED_COLLECTIONS: readonly string[] = [
    Collections.AuthIdentities,
    Collections.Characters,
    Collections.Inventories,
    Collections.InventoryTransactions,
    Collections.Loadouts,
    Collections.Wallets,
    Collections.PlayerJourney,
    Collections.Breadcrumbs,
    Collections.EncounteredContent,
    Collections.ProgressionTracks,
    Collections.ProgressionObjectives,
    Collections.ProgressionObjectiveEvents,
    Collections.ProgressionTransactions,
    Collections.EscalationProgress,
    Collections.GauntletProgress,
    Collections.BountyStates,
    Collections.CooldownStates,
    Collections.TrackedObjectives,
    Collections.Entitlements,
    RealmsCollections.Realms,
];

export const MAX_IMPORT_ACCOUNTS = 50;
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The smallest Mongo surface the copy needs, so tests can run it on an in-memory store. */
export interface ImportCollection {
    find(filter: Document): { toArray(): Promise<Document[]> };
    findOne(filter: Document): Promise<Document | null>;
    deleteMany(filter: Document): Promise<{ deletedCount: number }>;
    bulkWrite(operations: Document[], options: { ordered: boolean }): Promise<unknown>;
}

export interface ImportDb {
    databaseName: string;
    collection(name: string): ImportCollection;
}

export interface ImportedAccount {
    userId: string;
    displayName?: string;
    outcome: "copied" | "not_found";
    /** Rows copied per collection (the account record under "accounts"). */
    rows: Record<string, number>;
}

/** The deletion-plan steps that select the copied rows (one per collection). */
export function CopySteps(): AccountDeletionDeleteStep[] {
    const Steps = new Map<string, AccountDeletionDeleteStep>();
    for (const Step of CoreAccountDeletionSteps()) {
        if (Step.kind !== "delete" || !COPIED_COLLECTIONS.includes(Step.collection) || Steps.has(Step.collection)) continue;
        Steps.set(Step.collection, Step);
    }
    return [...Steps.values()];
}

async function ContextFor(db: ImportDb, userId: string, now: string): Promise<AccountDeletionContext> {
    const Characters = await db.collection(Collections.Characters).find({ userId }).toArray();
    const Realms = await db.collection(RealmsCollections.Realms).find({ hostAccountId: userId }).toArray();
    return {
        userId,
        characterIds: Characters.map((character) => String(character.characterId ?? character._id)),
        ownedRealmIds: Realms.map((realm) => String(realm._id)),
        pseudonymousId: "test-server-import",
        now,
    };
}

function ReplaceAll(docs: Document[]): Document[] {
    return docs.map((doc) => ({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } }));
}

/** Validates the account ids an operator sent: 1 to 50 well-formed ids, duplicates dropped. */
export function ParseImportUserIds(value: unknown): string[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_IMPORT_ACCOUNTS
        || !value.every((id) => typeof id === "string" && USER_ID.test(id))) {
        throw new Error(`send userIds: 1 to ${MAX_IMPORT_ACCOUNTS} account ids`);
    }
    return [...new Set(value as string[])];
}

/**
 * Copies each account from `main` into `test`, replacing its earlier copy there. Refuses when both are the same database (the copy
 * deletes the account's rows in `test` first, and must never touch the main database).
 */
export async function ImportAccountsFromMain(main: ImportDb, test: ImportDb, userIds: readonly string[], now: string):
    Promise<ImportedAccount[]> {
    if (main.databaseName === test.databaseName) {
        throw new Error(`the test server's database (${test.databaseName}) must not be the main server's`);
    }
    const Steps = CopySteps();
    const Results: ImportedAccount[] = [];
    for (const UserId of userIds) {
        const Account = await main.collection(Collections.Accounts).findOne({ _id: UserId });
        if (Account === null) {
            Results.push({ userId: UserId, outcome: "not_found", rows: {} });
            continue;
        }
        // The earlier copy first (its own characters and realms, which may differ from main's now).
        const Old = await ContextFor(test, UserId, now);
        for (const Step of Steps) await test.collection(Step.collection).deleteMany(Step.match(Old));
        const Source = await ContextFor(main, UserId, now);
        const Rows: Record<string, number> = {};
        for (const Step of Steps) {
            const Docs = await main.collection(Step.collection).find(Step.match(Source)).toArray();
            if (Docs.length > 0) await test.collection(Step.collection).bulkWrite(ReplaceAll(Docs), { ordered: false });
            Rows[Step.collection] = Docs.length;
        }
        await test.collection(Collections.Accounts).bulkWrite(ReplaceAll([Account]), { ordered: false });
        Rows[Collections.Accounts] = 1;
        Results.push({ userId: UserId, displayName: typeof Account.displayName === "string" ? Account.displayName : undefined, outcome: "copied", rows: Rows });
    }
    return Results;
}
