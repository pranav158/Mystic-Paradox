/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-10-17] The launcher's channel switch. An account listed in MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS may choose between stable and
// the test channel (POST /launcher/v1/account/runtime-channel); every other account plays stable and is refused. The choice is stored
// on the account and kept in security/runtimeAuthorization.ts, where every channel reader looks. It takes effect at the account's next
// policy read: the launcher installs that channel's runtime and reads its Guard manifest at the next Play.

import { GetRepositories } from "../persistence";
import { LauncherApiError } from "../security/launcherErrors";
import {
    RememberRuntimeChannelChoice,
    RuntimeChannelForAccount,
    RuntimeChannelSwitchable,
    TestChannelAccounts,
    TestRuntimeChannel,
} from "../security/runtimeAuthorization";

/** At start: the stored choices of the listed accounts (at most 20 reads). */
export async function LoadRuntimeChannelChoices(environment: NodeJS.ProcessEnv = process.env): Promise<number> {
    let Loaded = 0;
    for (const UserId of TestChannelAccounts(environment)) {
        const Account = await GetRepositories().launcherAccounts.findByUserId(UserId);
        RememberRuntimeChannelChoice(UserId, Account?.runtimeChannelChoice);
        if (Account?.runtimeChannelChoice !== undefined) Loaded++;
    }
    return Loaded;
}

/** What the launcher's policy says about the switch: the channels to offer and the one in use, or undefined (no switch). */
export function RuntimeChannelSwitchView(userId: string, environment: NodeJS.ProcessEnv = process.env):
    { channels: string[]; current: string } | undefined {
    if (!RuntimeChannelSwitchable(userId, environment)) return undefined;
    return { channels: ["stable", TestRuntimeChannel(environment)], current: RuntimeChannelForAccount(userId, environment) };
}

/** POST /launcher/v1/account/runtime-channel: body { channel }, the stable channel or the test channel's name. */
export async function ChooseRuntimeChannel(userId: string, body: unknown, environment: NodeJS.ProcessEnv = process.env):
    Promise<{ channel: string }> {
    if (!RuntimeChannelSwitchable(userId, environment)) {
        throw new LauncherApiError("CHANNEL_SWITCH_UNAVAILABLE", "This account plays the stable channel only.");
    }
    const Requested = typeof (body as any)?.channel === "string" ? String((body as any).channel) : "";
    const Test = TestRuntimeChannel(environment);
    if (Requested !== "stable" && Requested !== Test) {
        throw new LauncherApiError("AUTH_VALIDATION_FAILED", `Choose the stable or the ${Test} channel.`);
    }
    const Choice = Requested === "stable" ? "stable" : "test";
    await GetRepositories().launcherAccounts.setRuntimeChannelChoice(userId, Choice);
    RememberRuntimeChannelChoice(userId, Choice);
    return { channel: RuntimeChannelForAccount(userId, environment) };
}
