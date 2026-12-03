/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 *
 * Licensed under the GNU Affero General Public License v3.0.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { TestChannelAccounts } from "./security/runtimeAuthorization";
import { IsTestServer } from "./config/serverInstance";

// [2026-10-14] Gauntlet is not enabled or tested yet (owner decision). A request for a Gauntlet hunt is cancelled with
// GAUNTLET_DISABLED before any route sees it: a realm's hunt, a player-hosted hunt or a dedicated server. MYSTICPARADOX_GAUNTLET=on
// lifts the refusal; the switch is read on every request. Gauntlet leaderboard and information GET routes are not refused.
// Core code: it must not import the P2P module (the public build has none), so the shared matchmaker and the P2P routes both use it.
// [2026-10-18] Per account: MYSTICPARADOX_GAUNTLET=testers enables it only for the test channel accounts
// (MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS), so Gauntlet can be tried on the live server first. A party plays only if every member may.
// [2026-10-21] On by default, like the other game modes: unset or on = everyone. off and testers stay as deliberate limits.

export const GAUNTLET_DISABLED_REASON = "GAUNTLET_DISABLED";

export type GauntletMode = "off" | "testers" | "on";

const GAUNTLET_OFF_VALUES: ReadonlySet<string> = new Set(["off", "false", "0", "no"]);

/**
 * [2026-10-21] on by default (unset, empty or on), like the other game modes; off (or false, 0, no) turns Gauntlet off for everyone and
 * testers limits it to the test channel accounts. Case and spaces aside; any other value counts as on.
 */
export function GauntletModeOf(environment: NodeJS.ProcessEnv = process.env): GauntletMode {
    const value = (environment.MYSTICPARADOX_GAUNTLET ?? "").trim().toLowerCase();
    if (value === "testers") return "testers";
    return GAUNTLET_OFF_VALUES.has(value) ? "off" : "on";
}

/** Gauntlet for everyone: MYSTICPARADOX_GAUNTLET unset or on ([2026-10-21] the default). */
export function GauntletMatchmakingEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
    return GauntletModeOf(environment) === "on";
}

/** Whether this account may play Gauntlet: on for everyone, or testers and the account is a test channel account. */
export function GauntletEnabledFor(userId: string | undefined, environment: NodeJS.ProcessEnv = process.env): boolean {
    const mode = GauntletModeOf(environment);
    if (mode === "on") return true;
    // [2026-10-22] On the test server every account plays the test
    // channel (RuntimeChannelForAccount), so "testers" there means everyone; the test server's own list named none of the testers.
    if (mode === "testers" && IsTestServer(environment)) return true;
    return mode === "testers" && typeof userId === "string" && TestChannelAccounts(environment).has(userId);
}

/**
 * A Gauntlet hunt. Every Gauntlet hunt id in the 1.14.7 hunt tables (ParadoxDirector/game-data: CR19_PlayerHunt_Gauntlet and
 * CR19_MatchmakerHunt_Gauntlet) contains "Gauntlet", and no other hunt id does.
 */
export function IsGauntletHuntId(huntId: string | undefined): boolean {
    return typeof huntId === "string" && /gauntlet/i.test(huntId);
}

/**
 * True when a request for this hunt is cancelled with GAUNTLET_DISABLED: a Gauntlet hunt and some account may not play it. Without
 * `accountIds` only the global switch counts (on).
 */
export function RefusesGauntletRequest(huntId: string | undefined, environment: NodeJS.ProcessEnv = process.env,
    accountIds?: readonly string[]): boolean {
    if (!IsGauntletHuntId(huntId)) return false;
    if (accountIds === undefined || accountIds.length === 0) return !GauntletMatchmakingEnabled(environment);
    return !accountIds.every((accountId) => GauntletEnabledFor(accountId, environment));
}
