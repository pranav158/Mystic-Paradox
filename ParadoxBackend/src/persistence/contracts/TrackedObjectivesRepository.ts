/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { TrackedObjectivesRecord } from "../mapping/domainTypes";

// [2026-10-20] One document per account (_id = userId): the tracked quests and craftables. The game sends its whole state on every
// change, so the last write wins.
export interface TrackedObjectivesRepository {
    get(userId: string): Promise<TrackedObjectivesRecord | undefined>;
    save(record: TrackedObjectivesRecord): Promise<void>;
}
