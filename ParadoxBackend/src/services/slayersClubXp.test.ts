/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { SLAYERS_CLUB_WEAPON_XP_FACTOR, SlayersClubScaledXpAmount, SlayersClubXpTrack } from "./slayersClubXp";

test("the Slayers Club raises weapon XP tracks only", () => {
    assert.equal(SLAYERS_CLUB_WEAPON_XP_FACTOR, 1.2);
    for (const Track of ["ExperienceTrack_Weapon_Axe", "ExperienceTrack_Weapon_Repeaters", "ExperienceTrack_Weapon_Strikers"]) {
        assert.equal(SlayersClubXpTrack(Track), true, Track);
    }
    for (const Track of ["ExperienceTrack_PlayerLevel", "season43", "PrestigeTrack_Weapon_Axe", "MasteryTrack_Weapon_Axe", "eventpass_x"]) {
        assert.equal(SlayersClubXpTrack(Track), false, Track);
    }
});

test("a member's weapon XP grant is rounded to the nearest point, never lower, at most the grant limit", () => {
    assert.equal(SlayersClubScaledXpAmount(13), 16);
    assert.equal(SlayersClubScaledXpAmount(100), 120);
    assert.equal(SlayersClubScaledXpAmount(1), 1);
    assert.equal(SlayersClubScaledXpAmount(3), 4);
    assert.equal(SlayersClubScaledXpAmount(99_999), 100_000);
});
