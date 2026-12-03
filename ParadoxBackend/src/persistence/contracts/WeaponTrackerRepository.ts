/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { WeaponTrackersRecord } from "../mapping/domainTypes";

// [2026-11-07] One document per account and weapon (_id = userId:weaponId): the weapon's trackers and their counts.
export interface WeaponTrackerRepository {
    get(userId: string, weaponId: string): Promise<WeaponTrackersRecord | undefined>;
    save(record: WeaponTrackersRecord): Promise<void>;
}
