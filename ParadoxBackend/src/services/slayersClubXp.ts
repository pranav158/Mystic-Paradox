/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-11-02] The Slayers Club membership's weapon perk: +20 % weapon experience. The game reads it from a character attribute
// (BehemothXPMultiplier) that nothing sets on a realm server, so members earned plain weapon XP. The backend raises a member's weapon XP
// grant itself, after the hunt's and the town's own factors. The game's XP popup still shows the amount it asked for; the stored amount is
// the raised one. The other two perks need no help here: the currency bonus is the game's own and the Escalation boost is served as an
// entitlement (controllers/entitlements.ts).

/** The membership's weapon XP factor. */
export const SLAYERS_CLUB_WEAPON_XP_FACTOR = 1.2;

/** The highest amount one grant may store (the progression route's grant limit). */
const CLUB_XP_AMOUNT_MAX = 100000;

/** Whether a track takes the membership's factor: weapon XP only (never mastery, prestige, Slayer or Hunt Pass XP). */
export function SlayersClubXpTrack(track: string): boolean {
    return track.startsWith("ExperienceTrack_Weapon_");
}

/** A member's weapon XP grant: rounded to the nearest point, never below the game's amount, at most the grant limit. */
export function SlayersClubScaledXpAmount(amount: number): number {
    return Math.min(CLUB_XP_AMOUNT_MAX, Math.max(amount, Math.round(amount * SLAYERS_CLUB_WEAPON_XP_FACTOR)));
}
