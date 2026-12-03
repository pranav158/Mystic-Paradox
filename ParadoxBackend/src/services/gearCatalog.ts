/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { tryLoadGameData } from "../gameData/loader";

// [2026-10-27] The
// crafted gear the operator may give (weapons, armour, lanterns), grouped by Behemoth set: game-data/gear_catalog_1_14_7.json, built from
// the game's catalog by a build tool. A gear line is given as a new instance with no item data, as the starter gear
// is (the game fills a freshly crafted item's defaults). Without the file (a build without the private game data) there is no gear.

export interface GearItem {
    catalogId: string;
    name: string;
    kind: "weapon" | "armour" | "lantern";
    set: string;
    type?: string;
    slot?: string;
}

export interface GearSet {
    key: string;
    name: string;
    items: GearItem[];
}

interface GearCatalogDocument {
    sets: Array<{ key: string; name: string }>;
    items: GearItem[];
}

const GEAR_FILE = "gear_catalog_1_14_7.json";
let Cache: { byId: Map<string, GearItem>; sets: GearSet[] } | undefined;

function Catalog(): { byId: Map<string, GearItem>; sets: GearSet[] } {
    if (Cache !== undefined) return Cache;
    const Document = tryLoadGameData<GearCatalogDocument>(GEAR_FILE);
    const Items = Array.isArray(Document?.items) ? Document!.items.filter((item) => typeof item?.catalogId === "string" && typeof item?.set === "string") : [];
    const ById = new Map(Items.map((item) => [item.catalogId, item]));
    const Sets = (Array.isArray(Document?.sets) ? Document!.sets : []).map((set) => ({ key: set.key, name: set.name, items: Items.filter((item) => item.set === set.key) }))
        .filter((set) => set.items.length > 0);
    Cache = { byId: ById, sets: Sets };
    return Cache;
}

/** The gear item with that id, or undefined (not gear, or no gear catalog). */
export function GearItemOf(catalogId: string): GearItem | undefined {
    return Catalog().byId.get(catalogId);
}

function Key(text: string): string {
    return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * The sets a search names: by the set's name or code, or by any of its items' names or ids (a match on an item shows its whole set, the
 * matched items first). Every set when the search is empty. At most `limit` sets.
 */
export function SearchGearSets(query: string, limit = 12): GearSet[] {
    const Wanted = Key(query);
    const { sets } = Catalog();
    if (Wanted === "") return sets.slice(0, limit);
    const Scored: Array<{ set: GearSet; score: number }> = [];
    for (const set of sets) {
        const SetHit = Key(set.name).includes(Wanted) || Key(set.key).includes(Wanted);
        const ItemHits = set.items.filter((item) => Key(item.name).includes(Wanted) || Key(item.catalogId).includes(Wanted));
        if (!SetHit && ItemHits.length === 0) continue;
        Scored.push({ set, score: SetHit ? (Key(set.name) === Wanted ? 3 : 2) : 1 });
    }
    return Scored.sort((a, b) => b.score - a.score || a.set.name.localeCompare(b.set.name)).slice(0, limit).map((entry) => entry.set);
}

/** Tests: forget the loaded catalog. */
export function ResetGearCatalogForTest(): void {
    Cache = undefined;
}
