/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { logger } from "../logger";
import { GetRepositories } from "../persistence";
import { IsTestServer } from "../config/serverInstance";
import { IsRateLimited } from "../security/rateLimit";
import { LauncherApiError } from "../security/launcherErrors";
import { AssertAccountAdmitted } from "../security/accountEligibility";
import { AssertAccountNotBlocked, CreateSessionForUser, LauncherSessionResult, ToAccountView } from "../controllers/launcherAuth";

// [2026-10-21] The launcher's switch to the test server signs in with the main server's sign-in instead of a second password form:
//   POST /launcher/v1/auth/main-handoff { mainAccessToken, deviceId?, deviceName? }   (test server only; 404 on the main server)
// The test server asks the MAIN server who the token belongs to (GET /launcher/v1/me) and whether the main server offers that account the
// test server (GET /launcher/v1/policy -> testServer.offered: staff, admins and test-channel accounts, read per request, so a role or
// dev-channel change on the main server acts at once, without a restart). An account the test database does not have yet is copied from
// the main database first (importFromMain.ts). Then the test server's own checks run (blocked, admitted) and it issues
// its own session, exactly as a password sign-in. The main token is only forwarded to the main server, never stored or logged.

export const MAIN_API_BASE_URL_ENV = "MYSTICPARADOX_MAIN_API_BASE_URL";
const DEFAULT_MAIN_API_BASE_URL = "https://paradox.example.com";
const MAIN_TIMEOUT_MS = 8_000;
const MAX_TOKEN_LENGTH = 4_096;

export interface MainAnswer {
    status: number;
    json: any;
}

export interface MainHandoffDeps {
    /** GET `path` on the main server with the bearer token. */
    fetchMain(path: string, token: string): Promise<MainAnswer>;
    /** Copies the account from the main database ("not_configured" when the test server has no main database reader). */
    importAccount(userId: string): Promise<"copied" | "not_found" | "not_configured">;
}

/** The main server's address: `MYSTICPARADOX_MAIN_API_BASE_URL` (https only), else the public main server. */
export function MainApiBaseUrl(environment: NodeJS.ProcessEnv = process.env): string {
    const Value = (environment[MAIN_API_BASE_URL_ENV] ?? "").trim().replace(/\/+$/, "");
    if (Value === "") return DEFAULT_MAIN_API_BASE_URL;
    if (!/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(Value)) {
        throw new LauncherApiError("INTERNAL", `${MAIN_API_BASE_URL_ENV} must be https://host[:port].`);
    }
    return Value;
}

export function FetchMainWith(baseUrl: string): MainHandoffDeps["fetchMain"] {
    return async (path, token) => {
        const Answer = await fetch(`${baseUrl}${path}`, {
            headers: { authorization: `Bearer ${token}`, accept: "application/json" },
            redirect: "error",
            signal: AbortSignal.timeout(MAIN_TIMEOUT_MS),
        });
        const Text = await Answer.text();
        let Json: any = null;
        try { Json = Text === "" ? null : JSON.parse(Text); } catch { Json = null; }
        return { status: Answer.status, json: Json };
    };
}

/** Signs the main server's account in on the test server (see the file comment). */
export async function SignInFromMain(mainAccessToken: unknown, deviceId: string, deviceName: string, ip: string, deps: MainHandoffDeps):
    Promise<LauncherSessionResult> {
    if (!IsTestServer()) throw new LauncherApiError("NOT_FOUND", "This is the main server.");
    if (IsRateLimited(`main-handoff:${ip}`, 20, 5 * 60 * 1000)) {
        throw new LauncherApiError("AUTH_RATE_LIMITED", "Too many sign-ins. Try again in a few minutes.");
    }
    if (typeof mainAccessToken !== "string" || mainAccessToken.length < 16 || mainAccessToken.length > MAX_TOKEN_LENGTH) {
        throw new LauncherApiError("AUTH_VALIDATION_FAILED", "Send the main server's access token.");
    }

    let Me: MainAnswer;
    let Policy: MainAnswer;
    try {
        Me = await deps.fetchMain("/launcher/v1/me", mainAccessToken);
        Policy = Me.status === 200 ? await deps.fetchMain("/launcher/v1/policy", mainAccessToken) : Me;
    } catch (error) {
        logger.warn(`[TestServer] main handoff: the main server did not answer (${error instanceof Error ? error.name : "error"})`);
        throw new LauncherApiError("TEST_SERVER_HANDOFF_FAILED", "The main server did not answer. Sign in with your password instead.");
    }
    if (Me.status === 401 || Me.status === 403) {
        throw new LauncherApiError("AUTH_UNAUTHORIZED", "Your main server sign-in has expired. Sign in again.");
    }
    const UserId = typeof Me.json?.userId === "string" ? Me.json.userId : "";
    if (Me.status !== 200 || !/^[A-Za-z0-9_-]{1,64}$/.test(UserId)) {
        throw new LauncherApiError("TEST_SERVER_HANDOFF_FAILED", "The main server did not confirm the account. Sign in with your password instead.");
    }
    if (Policy.status !== 200 || Policy.json?.testServer?.offered !== true) {
        logger.info(`[TestServer] main handoff refused account=${UserId}: not offered the test server (main policy ${Policy.status})`);
        throw new LauncherApiError("AUTH_TESTER_REQUIRED", "The test server is for staff and test accounts.");
    }

    const Repos = GetRepositories();
    let Found = await Repos.launcherAccounts.findByUserId(UserId);
    let Copied = false;
    if (Found === undefined) {
        const Outcome = await deps.importAccount(UserId);
        if (Outcome === "not_configured") {
            throw new LauncherApiError("TEST_SERVER_HANDOFF_FAILED", "This account is not on the test server yet. Ask staff to copy it.");
        }
        Found = Outcome === "copied" ? await Repos.launcherAccounts.findByUserId(UserId) : undefined;
        if (Found === undefined) throw new LauncherApiError("NOT_FOUND", "This account could not be copied to the test server.");
        Copied = true;
    }

    AssertAccountNotBlocked(Found);
    AssertAccountAdmitted(Found);

    const Now = new Date().toISOString();
    await Repos.launcherAccounts.updateLastLogin(UserId, Now);
    const Session = await CreateSessionForUser(UserId, deviceId, deviceName);
    logger.info(`[TestServer] main handoff signed in account=${UserId}${Copied ? " (copied from the main server first)" : ""}`);
    return { ...Session, account: await ToAccountView({ ...Found, lastLoginAt: Now }) };
}
