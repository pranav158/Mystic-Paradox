/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { TestChannelGrantRecord } from "../mapping/domainTypes";

// [2026-10-21] The accounts put on the test (dev) channel from the dashboard, besides MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS
// (security/runtimeAuthorization.ts). One document per account, _id = userId. Not an account role: the Discord role sync rewrites the
// tester and staff roles and would drop it.
export interface TestChannelRepository {
    list(): Promise<TestChannelGrantRecord[]>;
    /** Adds or refreshes the grant. */
    save(record: TestChannelGrantRecord): Promise<void>;
    /** False when the account had no grant. */
    remove(userId: string): Promise<boolean>;
}
