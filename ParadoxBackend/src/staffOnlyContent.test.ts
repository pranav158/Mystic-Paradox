/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { EveryoneHasStaffAccess, HasStaffAccess, IsStaffOnlyHunt, StaffOnlyItemsIn } from "./staffOnlyContent";

// Staff-only content (staffOnlyContent.ts): nothing is locked by default; MYSTICPARADOX_STAFF_ONLY_HUNTS lists the hunts to lock.

const MAIN: NodeJS.ProcessEnv = {};
const TEST_SERVER: NodeJS.ProcessEnv = { MYSTICPARADOX_SERVER_INSTANCE: "test" };

test("no hunt is staff-only by default; a list locks its hunts on the main server", () => {
    assert.equal(IsStaffOnlyHunt("ShatteredIsles_IslandR", MAIN), false);
    assert.equal(IsStaffOnlyHunt(undefined, MAIN), false);
    assert.equal(IsStaffOnlyHunt("ShatteredIsles_IslandR", { MYSTICPARADOX_STAFF_ONLY_HUNTS: "ShatteredIsles_IslandR, X" }), true);
    assert.equal(IsStaffOnlyHunt("shatteredisles_islandr", { MYSTICPARADOX_STAFF_ONLY_HUNTS: "ShatteredIsles_IslandR" }), true, "any letter case");
    assert.equal(IsStaffOnlyHunt("ShatteredIsles_IslandA", { MYSTICPARADOX_STAFF_ONLY_HUNTS: "ShatteredIsles_IslandR" }), false);
    assert.equal(IsStaffOnlyHunt("ShatteredIsles_IslandR", { MYSTICPARADOX_STAFF_ONLY_HUNTS: "none" }), false);
});

test("the test server locks nothing unless a list is set there", () => {
    assert.equal(IsStaffOnlyHunt("ShatteredIsles_IslandR", TEST_SERVER), false);
    assert.equal(IsStaffOnlyHunt("ShatteredIsles_IslandR", { ...TEST_SERVER, MYSTICPARADOX_STAFF_ONLY_HUNTS: "ShatteredIsles_IslandR" }), true,
        "an explicit list applies on the test server");
});

test("staff or admin opens it; the whole party must have it", async () => {
    assert.equal(HasStaffAccess(["staff"]), true);
    assert.equal(HasStaffAccess(["admin", "tester"]), true);
    assert.equal(HasStaffAccess(["tester"]), false);
    assert.equal(HasStaffAccess(undefined), false);
    const Roles: Record<string, string[]> = { a: ["staff"], b: ["admin"], c: ["tester"] };
    const RolesOf = async (id: string) => Roles[id];
    assert.equal(await EveryoneHasStaffAccess(["a", "b"], RolesOf), true);
    assert.equal(await EveryoneHasStaffAccess(["a", "c"], RolesOf), false);
    assert.equal(await EveryoneHasStaffAccess(["a", "unknown"], RolesOf), false);
    assert.equal(await EveryoneHasStaffAccess([], RolesOf), false);
});

// [2026-11-08] The Generosity cell is released to everyone: no item is staff-only, so its drops are not logged as staff-only.
test("no item is staff-only: the Generosity cells reach every account without a [StaffOnlyItem] line", () => {
    assert.deepEqual(StaffOnlyItemsIn([{ catalogId: "CELL_SHARE_HEAL_E" }, { catalogId: "CURRENCY_NOTES" }, { catalogId: "CELL_SHARE_HEAL_E" },
        { catalogId: "CELL_SHARE_HEAL_UC" }, { catalogId: "CELL_SHARE_HEAL_R" }]), []);
    assert.deepEqual(StaffOnlyItemsIn(undefined), []);
});
