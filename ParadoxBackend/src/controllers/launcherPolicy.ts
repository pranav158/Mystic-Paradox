/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { GetRepositories } from "../persistence";
import { LauncherApiError } from "../security/launcherErrors";
import { RememberRuntimeChannelChoice, RuntimeChannelForAccount, RuntimeChannelSwitchable } from "../security/runtimeAuthorization";
import { RuntimeChannelSwitchView } from "../services/runtimeChannelChoice";
import { GetOperationsPolicy } from "../services/operationsPolicy";
import { GetP2PExtension } from "../extensions/p2p";
import { IsTestServer, TestServerOffered } from "../config/serverInstance";
import { GameFilesMode } from "../config/gameFiles";
import { TestChannelAccounts } from "../security/runtimeAuthorization";
import { LOG_UPLOAD_PRIVACY_VERSION, LogUploadAccessFor, LogUploadModeOf } from "../services/logUploadAccess";

export interface LauncherPolicyView {
    // Changes whenever this account's roles change; the launcher can use it to skip a
    // redundant flag-reconcile pass if it already applied the same value.
    policyVersion: string;
    roles: string[];
    channel: "stable" | "beta" | "dev";
    managedFeatureIds: string[];
    logUpload: { auto: boolean };
    guardEnforcement: "OBSERVE" | "ENFORCE";
    diagnosticsProfile: "PRODUCTION" | "DEVELOPMENT";
    /** Fields of an optional module (src/extensions). */
    [field: string]: unknown;
}

export async function GetLauncherPolicy(userId: string): Promise<LauncherPolicyView> {
    const Account = await GetRepositories().launcherAccounts.findByUserId(userId);
    if (Account == undefined) {
        throw new LauncherApiError("NOT_FOUND", "Account not found.");
    }

    // [2026-10-16, owner] The tester role unlocks the log upload only (security/testerFeatures.ts): a tester gets the same stable
    // channel and production diagnostics as everyone. The development profile's verbose diagnostics are for admin accounts.
    const Operations = await GetOperationsPolicy();
    const DevelopmentDiagnostics = Operations.diagnosticsProfile === "DEVELOPMENT" && Account.roles.includes("admin");
    // [2026-10-17] The stored choice is the truth; the copy every channel reader uses follows it on each policy read.
    if (RuntimeChannelSwitchable(Account.userId)) RememberRuntimeChannelChoice(Account.userId, Account.runtimeChannelChoice);
    const Switch = RuntimeChannelSwitchView(Account.userId);

    return {
        policyVersion: `${Account.rolesUpdatedAt ?? Account.createdAt}:ops-${Operations.version}`,
        roles: Account.roles,
        // [2026-10-17] The operator's test accounts get the test channel (security/runtimeAuthorization.ts RuntimeChannelForAccount),
        // or stable if they chose it in the launcher's channel switch (only they get `channelSwitch`; services/runtimeChannelChoice.ts).
        channel: RuntimeChannelForAccount(Account.userId),
        ...(Switch !== undefined ? { channelSwitch: Switch } : {}),
        // [2026-10-19] The launcher's "Test server" switch (config/serverInstance.ts): offered on the main server to staff, admins and
        // the test-channel accounts; on the test server every account is told so (it can switch back).
        ...TestServerField(Account.userId, Account.roles),
        // Verbose diagnostics are centrally controlled, audited, and restricted to tester/admin
        // accounts. Production remains the default because one verbose hunt can generate tens of
        // megabytes and recreate the historical stdout-pipe stall class.
        managedFeatureIds: DevelopmentDiagnostics ? ["diagnostics.verbose"] : [],
        // [2026-11-01] Whether this account may send "Upload logs" now (testers, or everyone once the operator opens it), and whether it
        // must accept the Privacy Policy that says so first (services/logUploadAccess.ts). Launchers before 0.1.100 read only `auto`.
        logUpload: { auto: DevelopmentDiagnostics, ...LogUploadPolicyField(Account, Operations) },
        guardEnforcement: Operations.guardEnforcement,
        diagnosticsProfile: DevelopmentDiagnostics ? "DEVELOPMENT" : "PRODUCTION",
        // [2026-10-20] How strict the launcher's game-files check is (config/gameFiles.ts MYSTICPARADOX_GAME_FILES).
        gameFiles: GameFilesMode(),
        ...GetP2PExtension().launcher.policyFields(),
    };
}

/** [2026-11-01] The policy's `logUpload` additions: allowed now, the Privacy Policy still to accept, and its version. */
export function LogUploadPolicyField(account: { roles: readonly string[]; consent?: { privacyVersion?: string } | null },
    operations: { logUploads?: unknown }): { allowed: boolean; privacyNeeded: boolean; privacyVersion: string } {
    const Access = LogUploadAccessFor(account, LogUploadModeOf(operations));
    return { allowed: Access.allowed, privacyNeeded: Access.privacyNeeded, privacyVersion: LOG_UPLOAD_PRIVACY_VERSION };
}

/** [2026-10-19] Who may use the test server: staff, admins and the test-channel accounts. */
export function TestServerEligible(userId: string, roles: readonly string[], environment: NodeJS.ProcessEnv = process.env): boolean {
    return roles.includes("staff") || roles.includes("admin") || TestChannelAccounts(environment).has(userId);
}

/** The policy's `testServer` field: `{ offered, current }`, or nothing for an account that is not offered it. */
export function TestServerField(userId: string, roles: readonly string[], environment: NodeJS.ProcessEnv = process.env):
    { testServer?: { offered: boolean; current: boolean } } {
    if (IsTestServer(environment)) return { testServer: { offered: true, current: true } };
    if (!TestServerOffered(environment) || !TestServerEligible(userId, roles, environment)) return {};
    return { testServer: { offered: true, current: false } };
}
