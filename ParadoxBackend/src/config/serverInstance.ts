/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { logger } from "../logger";

// [2026-10-19] A second backend for testing, so new backend code can be tried and restarted while players stay on the main
// server. The same code runs as either instance:
//   MYSTICPARADOX_SERVER_INSTANCE=main (default)  the server everyone plays on. With MYSTICPARADOX_TEST_SERVER=on its launcher policy
//                                                 offers staff, admins and the test-channel accounts the launcher's "Test server"
//                                                 switch (the launcher holds the test server's address itself).
//   MYSTICPARADOX_SERVER_INSTANCE=test            the test server: its own database (a copy of chosen accounts, refreshed with the
//                                                 import route), every account on the test runtime channel, no new accounts, and
//                                                 the copy-from-main admin route (testServer/importFromMain.ts).
// Progress on the test server is throwaway.

export type ServerInstance = "main" | "test";
export const SERVER_INSTANCE_ENV = "MYSTICPARADOX_SERVER_INSTANCE";
export const TEST_SERVER_OFFER_ENV = "MYSTICPARADOX_TEST_SERVER";

export function ReadServerInstance(environment: NodeJS.ProcessEnv = process.env): ServerInstance {
    return (environment[SERVER_INSTANCE_ENV] ?? "").trim().toLowerCase() === "test" ? "test" : "main";
}

export function IsTestServer(environment: NodeJS.ProcessEnv = process.env): boolean {
    return ReadServerInstance(environment) === "test";
}

/** On the main server: whether the launcher's "Test server" switch is offered at all (the test server answers it never). */
export function TestServerOffered(environment: NodeJS.ProcessEnv = process.env): boolean {
    if (IsTestServer(environment)) return false;
    return /^(on|true|1|yes)$/i.test((environment[TEST_SERVER_OFFER_ENV] ?? "").trim());
}

/** One startup line, so a log says which instance it is. */
export function LogServerInstance(environment: NodeJS.ProcessEnv = process.env): void {
    if (IsTestServer(environment)) {
        logger.info("[Startup] TEST SERVER instance: test runtime channel for every account, no new accounts, copy-from-main route on");
    } else {
        logger.info(`[Startup] main server instance; launcher test-server switch ${TestServerOffered(environment) ? "offered" : "off"}`);
    }
}
