/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ESCALATION_XP_BOOST_ENTITLEMENT, SLAYERS_CLUB_ENTITLEMENT, WithSlayersClubEscalationBoost } from "./entitlements";

// [2026-10-30] The Slayers Club's Escalation perk: the game's Escalation boost reads escalation_xp_boost_entitlement only, so a member is
// served it for the membership's own time.

test("a Slayers Club member is also served the Escalation boost, for the membership's time", () => {
    const Served = WithSlayersClubEscalationBoost([
        { activatedDate: null, duration: 0, name: "ent_cosmetic_free_20" },
        { activatedDate: "2026-10-26T05:36:00.000Z", duration: 216, name: SLAYERS_CLUB_ENTITLEMENT },
    ]);
    assert.deepEqual(Served.map((Entitlement) => Entitlement.name), ["ent_boost_vip", "ent_cosmetic_free_20", "escalation_xp_boost_entitlement"],
        "sorted by name like the rest of the list");
    assert.deepEqual(Served.find((Entitlement) => Entitlement.name === ESCALATION_XP_BOOST_ENTITLEMENT),
        { activatedDate: "2026-10-26T05:36:00.000Z", duration: 216, name: ESCALATION_XP_BOOST_ENTITLEMENT });
});

test("no membership, no boost; a boost of the player's own is served as it is", () => {
    assert.deepEqual(WithSlayersClubEscalationBoost([{ activatedDate: null, duration: 0, name: "ent_cosmetic_free_20" }]).length, 1);
    const Own = { activatedDate: "2026-10-30T10:00:00.000Z", duration: 2, name: ESCALATION_XP_BOOST_ENTITLEMENT };
    const Served = WithSlayersClubEscalationBoost([{ activatedDate: "2026-10-30T09:00:00.000Z", duration: 24, name: SLAYERS_CLUB_ENTITLEMENT }, Own]);
    assert.equal(Served.filter((Entitlement) => Entitlement.name === ESCALATION_XP_BOOST_ENTITLEMENT).length, 1);
    assert.deepEqual(Served.find((Entitlement) => Entitlement.name === ESCALATION_XP_BOOST_ENTITLEMENT), Own);
});
