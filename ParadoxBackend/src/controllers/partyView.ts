/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-10-23] [PartyView]: what each member's game reads from POST /party (it polls about once a second), logged when it
// changes. A party member still on a hunt's results screen leaves the party on its own seconds after the leader returns to a
// hub (seen live: ten DELETE /party/member while still connected to the hunt, with no travel sent
// to it), and nothing recorded what that game saw. Diagnostic only; the answer is unchanged.

export interface PartyView {
    partyId: string;
    leaderPlayerId: string;
    members: number;
    candidateId: string | null;
    candidateState: string;
    playerHuntId: string | null;
    inHunt: boolean;
}

const MAX_TRACKED = 5000;

/** The log line when `userId`'s view differs from the last one recorded in `last` (which it then replaces), else undefined. */
export function NotePartyViewChange(last: Map<string, string>, userId: string, view: PartyView): string | undefined {
    const Text = `party=${view.partyId.slice(0, 12)} leader=${view.leaderPlayerId === userId ? "self" : view.leaderPlayerId}`
        + ` members=${view.members} state=${view.candidateState} candidate=${view.candidateId ?? "-"} hunt=${view.playerHuntId ?? "-"}`
        + ` inPartyHunt=${view.inHunt ? 1 : 0}`;
    const Before = last.get(userId);
    if (Before === Text) return undefined;
    if (Before === undefined && last.size >= MAX_TRACKED) {
        const Oldest = last.keys().next();
        if (!Oldest.done) last.delete(Oldest.value);
    }
    last.delete(userId);   // re-insert: the map's order is the eviction order
    last.set(userId, Text);
    return `[PartyView] user=${userId} ${Text}${Before === undefined ? "" : ` (was ${Before})`}`;
}
