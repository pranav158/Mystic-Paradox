/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { logger } from "../logger";
import { GetRepositories } from "../persistence";
import { SetGrantedTestChannelAccounts } from "../security/runtimeAuthorization";

/*
 * [2026-10-21] "Option to give staff dev channel access": the owner puts an account on the test channel from the dashboard's
 * Players page, besides MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS. Such an account then plays exactly like a listed one
 * (security/runtimeAuthorization.ts): its launcher installs the test channel's runtime and Guard manifest, its game ticket requires
 * them, it is offered the channel switch back to stable, and its realm is checked against that channel. It takes effect at the
 * account's next Play (the launcher reads the policy then), never in a running game.
 *
 * The channel checks are synchronous, so the store is kept in memory: read at start, every minute, and at once after a change.
 */

const REFRESH_MS = 60_000;

/** Reads the store into the channel checks. A failed read keeps the last list. */
export async function LoadTestChannelGrants(): Promise<number> {
    try {
        const Records = await GetRepositories().testChannel.list();
        SetGrantedTestChannelAccounts(Records.map((record) => record.userId));
        return Records.length;
    } catch (error) {
        logger.warn(`[TestChannel] store read failed; keeping the last list: ${error}`);
        return -1;
    }
}

/** Reads now and every minute (another process may have changed it); returns the stop function. */
export function StartTestChannelGrants(): () => void {
    void LoadTestChannelGrants().then((count) => {
        if (count >= 0) logger.info(`[TestChannel] dashboard test channel accounts: ${count}`);
    });
    const Timer = setInterval(() => void LoadTestChannelGrants(), REFRESH_MS);
    Timer.unref?.();
    return () => clearInterval(Timer);
}

/** Puts the account on the test channel (or takes it off) and updates the channel checks at once. */
export async function SetTestChannelGrant(userId: string, on: boolean, actorUserId: string, reason: string, now: Date = new Date()): Promise<boolean> {
    const Repo = GetRepositories().testChannel;
    let Changed: boolean;
    if (on) {
        const Existing = (await Repo.list()).some((record) => record.userId === userId);
        await Repo.save({ userId, grantedAt: now.toISOString(), grantedBy: actorUserId, ...(reason !== "" ? { reason } : {}) });
        Changed = !Existing;
    } else {
        Changed = await Repo.remove(userId);
    }
    await LoadTestChannelGrants();
    return Changed;
}
