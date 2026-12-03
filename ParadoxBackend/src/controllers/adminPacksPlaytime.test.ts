/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { PlaytimeRangeOf } from "./adminPacks";

// [2026-10-30] A give by playtime: at least minHours, below maxHours when given.

test("a playtime range: at least minHours, an upper limit only above it; none named: undefined", () => {
    assert.deepEqual(PlaytimeRangeOf({ minHours: 5 }), { minHours: 5 });
    assert.deepEqual(PlaytimeRangeOf({ minHours: 1, maxHours: 5 }), { minHours: 1, maxHours: 5 });
    assert.deepEqual(PlaytimeRangeOf({ minHours: 0, maxHours: null }), { minHours: 0 });
    assert.equal(PlaytimeRangeOf(undefined), undefined);
    for (const bad of [{ minHours: -1 }, { minHours: 5, maxHours: 5 }, { minHours: 5, maxHours: 2 }, { minHours: "5" }, { minHours: 20_000 }, {}]) {
        assert.throws(() => PlaytimeRangeOf(bad), /Playtime/, JSON.stringify(bad));
    }
});
