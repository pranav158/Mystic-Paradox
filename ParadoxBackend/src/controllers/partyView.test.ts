/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { NotePartyViewChange, PartyView } from "./partyView";

const View: PartyView = {
    partyId: "abcdef0123456789_xyz", leaderPlayerId: "leader", members: 2, candidateId: null,
    candidateState: "QUEUED_FOR_START", playerHuntId: null, inHunt: false,
};

test("a view is logged when it first appears and when it changes, not while it stays the same", () => {
    const Last = new Map<string, string>();
    const First = NotePartyViewChange(Last, "member", View);
    assert.match(First ?? "", /^\[PartyView\] user=member party=abcdef012345 leader=leader members=2 state=QUEUED_FOR_START candidate=- hunt=- inPartyHunt=0$/);
    assert.equal(NotePartyViewChange(Last, "member", View), undefined);
    const Changed = NotePartyViewChange(Last, "member", { ...View, candidateState: "IN_PROGRESS", candidateId: "c1", playerHuntId: "H", inHunt: true });
    assert.match(Changed ?? "", /state=IN_PROGRESS candidate=c1 hunt=H inPartyHunt=1 \(was party=/);
    assert.match(NotePartyViewChange(Last, "leader", View) ?? "", /leader=self/);
});

test("at most 5000 members are remembered, the least recently changed first out", () => {
    const Last = new Map<string, string>();
    for (let Index = 0; Index < 5001; Index++) NotePartyViewChange(Last, `u${Index}`, View);
    assert.equal(Last.size, 5000);
    assert.equal(Last.has("u0"), false);
    assert.equal(Last.has("u5000"), true);
});
