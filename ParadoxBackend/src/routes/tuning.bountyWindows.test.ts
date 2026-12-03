/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { BountyGrantWindows } from "./tuning";

// [2026-10-30] A claimed bounty no longer gives a Bounty Token back, and the windows still give the bounty component its season dates.

test("no bounty draft token is granted on a claim; a window covering the present remains for the season dates", () => {
    const Windows = BountyGrantWindows();
    assert.equal(Windows.some((Window) => /^TOKEN_.*DRAFT/.test(Window.on_claim_grant_item_id)), false, "no draft token on a claim");
    const Now = Date.now();
    assert.ok(Windows.some((Window) => Date.parse(Window.on_claim_grant_item_start_date) <= Now && Now < Date.parse(Window.on_claim_grant_item_end_date)),
        "an empty or expired list fails the game's season dates and disconnects the player");
    assert.deepEqual(Windows.map((Window) => [Window.on_claim_grant_item_id, Window.on_claim_grant_item_amount]), [["CURRENCY_PRESTIGE", 5]]);
});
