/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { GetInventoryStoragePolicy } from "../inventoryStoragePolicy";
import { TRIALS_TITLE_NAMES, TRIALS_TITLE_TOP100, TRIALS_TITLE_TOP5, TRIALS_WEAPON_TITLES } from "./trialsTitleAwards";

// [2026-10-30] The Trials titles the weekly awards give are in the item storage policy (one each, a title), so a delivery can write them.

test("every title the awards give is a known item and named", () => {
    for (const Title of [TRIALS_TITLE_TOP5, TRIALS_TITLE_TOP100, ...Object.values(TRIALS_WEAPON_TITLES)]) {
        const Policy = GetInventoryStoragePolicy(Title);
        assert.equal(Policy?.storage, "stacked", Title);
        assert.equal(Policy?.maxQuantity, 1, Title);
        assert.ok(TRIALS_TITLE_NAMES[Title], Title);
    }
});
