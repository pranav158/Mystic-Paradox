/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { CITY_RETURN_HUNT_ID, PartyCityReturnFor, PartyHuntFor } from "./party";

// [2026-10-21] POST /party: a party member left out of the party's player-hosted hunt is not sent after it.

const HUNT = { CandidateId: "candidate-of-the-leader", HuntId: "ShatteredIsles_IslandA", Ready: true };

test("a member on the hunt's roster gets the party's hunt", () => {
    assert.equal(PartyHuntFor("leader", HUNT, ["leader", "member"]), HUNT);
    assert.equal(PartyHuntFor("member", HUNT, ["leader", "member"]), HUNT);
});

test("a member left off the roster sees an idle party: no candidate, never the leader's", () => {
    assert.equal(PartyHuntFor("left-out", HUNT, ["leader"]), undefined);
});

test("no roster known (a dedicated hunt) or no hunt: unchanged", () => {
    assert.equal(PartyHuntFor("anyone", HUNT, undefined), HUNT);
    assert.equal(PartyHuntFor("anyone", undefined, ["leader"]), undefined);
});

// [2026-10-23] POST /party names the party's return to Ramsgate for a member after a results screen (PartyCityReturnFor).

const HUB_ENTRY = { Source: "REALM_HUB", HuntId: CITY_RETURN_HUNT_ID };

test("a member's Ramsgate entry while its party's hunt ended on a results screen (ISLAND) is named as the city return", () => {
    assert.equal(CITY_RETURN_HUNT_ID, "ShatteredIsles_ReturnToRamsgate");
    assert.equal(PartyCityReturnFor(HUB_ENTRY, { GameMode: "ISLAND" }), true);
});

test("a Hunting Ground (SHARED), no party hunt, or no game mode keep the hunt's own answer", () => {
    assert.equal(PartyCityReturnFor(HUB_ENTRY, { GameMode: "SHARED" }), false);
    assert.equal(PartyCityReturnFor(HUB_ENTRY, undefined), false);
    assert.equal(PartyCityReturnFor(HUB_ENTRY, {}), false);
});

test("only a realm hub's Ramsgate entry: a Training entry, a hunt candidate or none are not a city return", () => {
    assert.equal(PartyCityReturnFor({ Source: "REALM_HUB", HuntId: "ShatteredIsles_TrainingDojo" }, { GameMode: "ISLAND" }), false);
    assert.equal(PartyCityReturnFor({ HuntId: "ShatteredIsles_IslandA" }, { GameMode: "ISLAND" }), false);
    assert.equal(PartyCityReturnFor(undefined, { GameMode: "ISLAND" }), false);
});

// [2026-10-29] A party's Training trip reaches POST /party as a SHARED instance: the members placed with it
// get it (their games follow on their own Training candidates), anyone else reads idle, and it is never a return to Ramsgate.
test("a party's Training trip: given to the members on it, never read as a city return", () => {
    const trip = { HuntId: "ShatteredIsles_TrainingDojo", GameMode: "SHARED", Source: "REALM_HUB" };
    assert.equal(PartyHuntFor("member", trip, ["leader", "member"]), trip);
    assert.equal(PartyHuntFor("went-to-ramsgate", trip, ["leader", "member"]), undefined);
    assert.equal(PartyCityReturnFor({ Source: "REALM_HUB", HuntId: "ShatteredIsles_TrainingDojo" }, trip), false);
});
