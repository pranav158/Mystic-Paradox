/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import crypto from "node:crypto";
import { Request, Response } from "express";
import { MongoClient } from "mongodb";
import { logger } from "../logger";
import { GetRepositories, LauncherAccountRecord } from "../persistence";
import { GetMongoDb } from "../persistence/mongo/client";
import { IsTestServer } from "../config/serverInstance";
import { ImportAccountsFromMain, ImportDb, ImportedAccount, ParseImportUserIds } from "./importFromMain";

// [2026-10-19] The test server's admin routes (config/serverInstance.ts), reached from the manager's test-server proxy:
//   GET  /admin/v1/test-server          { instance, mainConfigured }
//   POST /admin/v1/test-server/import   { userIds: [...], reason? } -> each account copied from the main server's database
// The main server answers 404 TEST_SERVER_ONLY. The main database is read with MYSTICPARADOX_MAIN_MONGODB_URI (a read-only user) and
// MYSTICPARADOX_MAIN_MONGODB_DB (default mystpax); the copy refuses when that is the test server's own database.

export const MAIN_MONGODB_URI_ENV = "MYSTICPARADOX_MAIN_MONGODB_URI";
export const MAIN_MONGODB_DB_ENV = "MYSTICPARADOX_MAIN_MONGODB_DB";

function Fail(res: Response, status: number, code: string, message: string): void {
    res.status(status).json({ error: { code, message } });
}

export async function GetTestServerStatus(_req: Request, res: Response): Promise<void> {
    if (!IsTestServer()) return Fail(res, 404, "TEST_SERVER_ONLY", "This is the main server.");
    res.json({ instance: "test", mainConfigured: (process.env[MAIN_MONGODB_URI_ENV] ?? "").trim() !== "" });
}

export async function ImportToTestServer(req: Request, res: Response): Promise<void> {
    if (!IsTestServer()) return Fail(res, 404, "TEST_SERVER_ONLY", "This is the main server.");
    const Uri = (process.env[MAIN_MONGODB_URI_ENV] ?? "").trim();
    if (Uri === "") return Fail(res, 503, "MAIN_DATABASE_NOT_CONFIGURED", `${MAIN_MONGODB_URI_ENV} is not set on the test server.`);
    let UserIds: string[];
    try {
        UserIds = ParseImportUserIds(req.body?.userIds);
    } catch (error) {
        return Fail(res, 400, "TEST_IMPORT_BAD_REQUEST", (error as Error).message);
    }
    const Actor = (req as any).AdminAuth.account as LauncherAccountRecord;
    try {
        // The reader is configured (checked above), so this is never null here.
        const Results = (await ImportFromMainDatabase(UserIds)) ?? [];
        const RequestId = crypto.randomUUID();
        await GetRepositories().admin.appendAudit({
            id: crypto.randomUUID(), actorUserId: Actor.userId, action: "test_server.import",
            newState: { copied: Results.filter((r) => r.outcome === "copied").map((r) => r.userId), notFound: Results.filter((r) => r.outcome === "not_found").map((r) => r.userId) },
            reason: typeof req.body?.reason === "string" ? req.body.reason.slice(0, 300) : "copy from the main server",
            ip: req.ip ?? "unknown", requestId: RequestId, createdAt: new Date().toISOString(),
        });
        logger.info(`[TestServer] imported ${Results.filter((r) => r.outcome === "copied").length}/${Results.length} account(s) from the main server`);
        res.json({ results: Results, requestId: RequestId });
    } catch (error) {
        logger.error(`[TestServer] import failed: ${error instanceof Error ? error.message : String(error)}`);
        Fail(res, 500, "TEST_IMPORT_FAILED", error instanceof Error && /must not be the main/.test(error.message)
            ? error.message : "The copy from the main server failed; see the test server's log.");
    }
}

/**
 * [2026-10-21] Copies the accounts from the main database (MYSTICPARADOX_MAIN_MONGODB_URI, read-only) into the test database. Null when
 * the test server has no main database reader. Shared by the admin copy above and the sign-in from the main server (mainHandoff.ts).
 */
export async function ImportFromMainDatabase(userIds: readonly string[]): Promise<ImportedAccount[] | null> {
    const Uri = (process.env[MAIN_MONGODB_URI_ENV] ?? "").trim();
    if (Uri === "") return null;
    const Client = new MongoClient(Uri, { serverSelectionTimeoutMS: 10_000, appName: "paradox-test-import" });
    try {
        await Client.connect();
        const Main = Client.db((process.env[MAIN_MONGODB_DB_ENV] ?? "").trim() || "mystpax");
        const Test = await GetMongoDb();
        return await ImportAccountsFromMain(Main as unknown as ImportDb, Test as unknown as ImportDb, userIds, new Date().toISOString());
    } finally {
        await Client.close().catch(() => undefined);
    }
}
