/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { GearItemOf, SearchGearSets } from "./gearCatalog";

// [2026-10-27] The gear the manager can give (game-data/gear_catalog_1_14_7.json): a set found by its Behemoth's name, by one of its
// items, or by its code; transmog cosmetics and placeholders are not gear.

test("the Chronovore set by name or by one of its pieces: four armour pieces and the seven weapons", () => {
    const [Chronovore] = SearchGearSets("chronovore");
    assert.equal(Chronovore.key, "GLITTER");
    assert.equal(Chronovore.name, "Chronovore");
    assert.deepEqual(Chronovore.items.filter((item) => item.kind === "armour").map((item) => item.slot).sort(), ["Arms", "Chest", "Helm", "Legs"]);
    assert.equal(Chronovore.items.filter((item) => item.kind === "weapon").length, 7);
    assert.equal(SearchGearSets("existential crisis")[0].key, "GLITTER");
    assert.equal(SearchGearSets("glitter")[0].key, "GLITTER");
    assert.equal(GearItemOf("WP_GA_GLITTER")?.name, "Existential Crisis");
});

test("not gear: currencies, materials, transmog cosmetics and placeholders", () => {
    for (const id of ["CURRENCY_NOTES", "BREAK_GLITTER_HEAD", "AR_GLITTER_HELM_00_ULTRA", "LT_GLITTER_00", "WP_AC_TRIALS_00"]) {
        assert.equal(GearItemOf(id), undefined, id);
    }
    assert.ok(SearchGearSets("").length >= 10, "an empty search lists sets");
    assert.ok(SearchGearSets("").every((set) => !["DEBUG", "NAKED", "UNEQUIPPED"].includes(set.key)));
});
