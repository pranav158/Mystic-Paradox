/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { TrialsRunRecord } from "../mapping/domainTypes";

// [2026-10-23] The won trials, one record per player and run (controllers/trials.ts).
export interface TrialsRunRepository {
    /** Stores the record unless this run already has this player; true when it was stored. */
    insertIfAbsent(record: TrialsRunRecord): Promise<boolean>;

    /** One weekly row's records, fastest first (completionMs asc, then at asc), at most `limit`. */
    listTrial(trialRow: string, limit: number): Promise<TrialsRunRecord[]>;
}
