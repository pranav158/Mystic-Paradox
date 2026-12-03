/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { GetRepositories } from "../persistence";
import { TrackedObjectivesRecord } from "../persistence/mapping/domainTypes";

// [2026-10-20] Tracked quests and craftables (GET/POST /progression/tracked_objectives/:phxAccountId). Until now GET always answered an
// empty set and POST discarded the update, so a tracked craftable ("parts collected x of y") or quest was lost whenever the game read
// the set again (after a travel or a relog): tracking looked broken (a report). The game's own lists are kept as it
// sends them, within the bounds below; the shape of a craftable entry has never been captured, so it is kept as sent.

export const DEFAULT_TRACKED_SET = "quest_slayer_links";
const MAX_ENTRIES = 100;
const MAX_ID_LENGTH = 128;
const MAX_CRAFTABLE_JSON = 2048;

function StringList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value
        .filter((entry): entry is string => typeof entry === "string" && entry.length > 0 && entry.length <= MAX_ID_LENGTH)
        .slice(0, MAX_ENTRIES);
}

function CraftableList(value: unknown): unknown[] {
    if (!Array.isArray(value)) return [];
    const Kept: unknown[] = [];
    for (const Entry of value) {
        if (Kept.length >= MAX_ENTRIES) break;
        if (typeof Entry === "string") {
            if (Entry.length > 0 && Entry.length <= MAX_ID_LENGTH) Kept.push(Entry);
        } else if (Entry !== null && typeof Entry === "object") {
            const Json = JSON.stringify(Entry);
            if (Json.length <= MAX_CRAFTABLE_JSON) Kept.push(JSON.parse(Json));
        } else if (typeof Entry === "number" && Number.isFinite(Entry)) {
            Kept.push(Entry);
        }
    }
    return Kept;
}

/** Pure: the record to store from the game's POST body. Unknown fields are dropped; nothing in the body names another account. */
export function ParseTrackedObjectives(userId: string, body: unknown, nowIso: string): TrackedObjectivesRecord {
    const Body = body !== null && typeof body === "object" ? body as Record<string, unknown> : {};
    const CurrentSet = typeof Body.current_set === "string" && Body.current_set.length > 0 && Body.current_set.length <= MAX_ID_LENGTH
        ? Body.current_set : DEFAULT_TRACKED_SET;
    return {
        userId,
        currentSet: CurrentSet,
        omittedQuests: StringList(Body.omitted_quests),
        trackedQuests: StringList(Body.tracked_quests),
        trackedCraftables: CraftableList(Body.tracked_craftables),
        updatedAt: nowIso,
    };
}

/** Pure: the GET payload for a stored record, or the empty default set. */
export function TrackedObjectivesPayload(userId: string, record: TrackedObjectivesRecord | undefined) {
    return {
        current_set: record?.currentSet || DEFAULT_TRACKED_SET,
        omitted_quests: record?.omittedQuests ?? [],
        phx_account_id: userId,
        tracked_craftables: record?.trackedCraftables ?? [],
        tracked_quests: record?.trackedQuests ?? [],
    };
}

/** The shape of the craftable entries, for the log (types and keys only, never values), until a real one is captured. */
export function DescribeCraftables(entries: unknown[]): string {
    const First = entries[0];
    if (First === undefined) return "none";
    if (typeof First === "object" && First !== null) return `object keys=[${Object.keys(First).slice(0, 12).join(",")}]`;
    return typeof First;
}

export async function GetTrackedObjectives(userId: string): Promise<TrackedObjectivesRecord | undefined> {
    return GetRepositories().trackedObjectives.get(userId);
}

export async function SaveTrackedObjectives(record: TrackedObjectivesRecord): Promise<void> {
    await GetRepositories().trackedObjectives.save(record);
}
