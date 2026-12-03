/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ResolveProgressionTrackId, SELECTED_HUNTPASS_TRACK_ALIAS, StoredTrackIdForRead } from "./progression";

// [2026-11-05] A Hunt Pass rank skip is written to the pass ResolveProgressionTrackId names; the game then reads it back as
// `selected_huntpass`. The read must answer from that same track, or the Hunt Pass screen stays on the old rank.

test("a single-track read of selected_huntpass answers from the track the rank skip wrote to", () => {
    assert.equal(StoredTrackIdForRead(SELECTED_HUNTPASS_TRACK_ALIAS), ResolveProgressionTrackId(SELECTED_HUNTPASS_TRACK_ALIAS));
});

test("every other track id is read as it is", () => {
    assert.equal(StoredTrackIdForRead("ExperienceTrack_Weapon_Axe"), "ExperienceTrack_Weapon_Axe");
    assert.equal(StoredTrackIdForRead("Linked_Slayer_Slot_1"), "Linked_Slayer_Slot_1");
});
