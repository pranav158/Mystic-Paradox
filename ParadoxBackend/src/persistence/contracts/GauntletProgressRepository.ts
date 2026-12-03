/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { GauntletProgressRecord } from "../mapping/domainTypes";

export interface GauntletProgressRepository {
    get(userId: string, seasonId: string): Promise<GauntletProgressRecord | undefined>;

    /** Same rule as the escalation progress: undefined = insert only; otherwise replace only at that updateVersion (undefined on a conflict). */
    saveIfVersion(record: GauntletProgressRecord, expectedVersion: number | undefined): Promise<GauntletProgressRecord | undefined>;

    /** The season's leaderboard: highestLevel desc, then bestRemainingSec desc, then bestAt asc; only players with a level completed. */
    listSeason(seasonId: string, limit: number): Promise<GauntletProgressRecord[]>;
}
