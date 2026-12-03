/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { tryLoadGameData } from "../gameData/loader";

// [2026-10-18] Gauntlet seasons. The settings come from game-data/gauntlet_season.json (not shipped: without it Gauntlet has no
// season and stays off). Seasons follow each other without a gap from `anchor`, `seasonWeeks` long each. Each season uses one of the
// client's own Gauntlet level tables (`tables`, in turn): the client reads the table number from the trailing digits of the season
// id, so the id is `gauntlet-<start date>-season<table>` - a new id (and so fresh progress) every season, always naming a table the
// client has. After a season, its unspent Crests become faded Crests for `lastChanceWeeks` (the store's Last Chance tab).

export interface GauntletTable {
    /** The client's season table number (its level and tuning tables). */
    tableNumber: number;
    /** The highest level the table tunes; level access never goes above finalLevel + 1. */
    finalLevel: number;
}

export interface GauntletSeasonSettings {
    anchor: string;
    seasonWeeks: number;
    lastChanceWeeks: number;
    tables: GauntletTable[];
    crest: { catalogId: string; fadedCatalogId: string; quantity: number; everyLevels: number };
}

export interface GauntletSeason {
    /** Season index from the anchor (0 = the first season). */
    index: number;
    gauntletId: string;
    tableNumber: number;
    finalLevel: number;
    startMs: number;
    endMs: number;
    /** End of this season's Last Chance window (faded Crests expire then). */
    lastChanceEndMs: number;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const SETTINGS_FILE = "gauntlet_season.json";

/** The checked settings, or undefined when the file is missing or invalid (Gauntlet then has no season). */
export function ParseGauntletSeasonSettings(raw: unknown): GauntletSeasonSettings | undefined {
    const value = raw as Partial<GauntletSeasonSettings> | undefined;
    if (value == undefined || typeof value !== "object") return undefined;
    const anchorMs = Date.parse(String(value.anchor ?? ""));
    const weeks = Number(value.seasonWeeks);
    const lastChance = Number(value.lastChanceWeeks);
    const tables = Array.isArray(value.tables) ? value.tables.filter((table) =>
        Number.isSafeInteger(table?.tableNumber) && table.tableNumber >= 1 && table.tableNumber <= 99
        && Number.isSafeInteger(table?.finalLevel) && table.finalLevel >= 1 && table.finalLevel < 10_000_000) : [];
    const crest = value.crest;
    if (!Number.isFinite(anchorMs) || !Number.isSafeInteger(weeks) || weeks < 1 || weeks > 52
        || !Number.isSafeInteger(lastChance) || lastChance < 0 || lastChance > weeks || tables.length === 0
        || crest == undefined || !/^CURRENCY_[A-Z0-9_]+$/.test(String(crest.catalogId)) || !/^CURRENCY_[A-Z0-9_]+$/.test(String(crest.fadedCatalogId))
        || !Number.isSafeInteger(crest.quantity) || crest.quantity < 1 || !Number.isSafeInteger(crest.everyLevels) || crest.everyLevels < 1) {
        return undefined;
    }
    return { anchor: new Date(anchorMs).toISOString(), seasonWeeks: weeks, lastChanceWeeks: lastChance, tables, crest: { ...crest } };
}

let Cached: { settings: GauntletSeasonSettings | undefined } | undefined;
let OverrideForTest: GauntletSeasonSettings | null | undefined;

export function GauntletSeasonSettingsNow(): GauntletSeasonSettings | undefined {
    if (OverrideForTest !== undefined) return OverrideForTest ?? undefined;
    if (Cached === undefined) {
        let raw: unknown;
        try { raw = tryLoadGameData(SETTINGS_FILE); } catch { raw = undefined; }
        Cached = { settings: ParseGauntletSeasonSettings(raw) };
    }
    return Cached.settings;
}

/** Tests: fixed settings (null = no season file). undefined restores the file. */
export function UseGauntletSeasonSettingsForTest(settings: GauntletSeasonSettings | null | undefined): void {
    OverrideForTest = settings;
}

function DateKey(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
}

/** The season with this index (index >= 0). */
export function GauntletSeasonAt(settings: GauntletSeasonSettings, index: number): GauntletSeason {
    const anchorMs = Date.parse(settings.anchor);
    const lengthMs = settings.seasonWeeks * WEEK_MS;
    const startMs = anchorMs + index * lengthMs;
    const table = settings.tables[((index % settings.tables.length) + settings.tables.length) % settings.tables.length]!;
    return {
        index,
        gauntletId: `gauntlet-${DateKey(startMs)}-season${table.tableNumber}`,
        tableNumber: table.tableNumber,
        finalLevel: table.finalLevel,
        startMs,
        endMs: startMs + lengthMs,
        lastChanceEndMs: startMs + lengthMs + settings.lastChanceWeeks * WEEK_MS
    };
}

/** The season running at `nowMs`, or undefined before the anchor or without settings. */
export function CurrentGauntletSeason(nowMs: number, settings: GauntletSeasonSettings | undefined = GauntletSeasonSettingsNow()): GauntletSeason | undefined {
    if (settings == undefined || !Number.isFinite(nowMs)) return undefined;
    const anchorMs = Date.parse(settings.anchor);
    if (nowMs < anchorMs) return undefined;
    return GauntletSeasonAt(settings, Math.floor((nowMs - anchorMs) / (settings.seasonWeeks * WEEK_MS)));
}

/** The season before `season`, or undefined for the first. */
export function PreviousGauntletSeason(season: GauntletSeason, settings: GauntletSeasonSettings): GauntletSeason | undefined {
    return season.index > 0 ? GauntletSeasonAt(settings, season.index - 1) : undefined;
}

/**
 * The client's level number: debug x 1,000,000,000 + season table x 10,000,000 + level (the game's
 * SeparateGauntletSeasonAndLevelNumber). A bare level below 10,000,000 has season 0.
 */
export function SplitGauntletLevel(value: number): { debug: boolean; tableNumber: number; level: number } | undefined {
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) return undefined;
    const rest = value % 1_000_000_000;
    return { debug: value >= 1_000_000_000, tableNumber: Math.floor(rest / 10_000_000), level: rest % 10_000_000 };
}

export function CombineGauntletLevel(tableNumber: number, level: number): number {
    return tableNumber * 10_000_000 + level;
}

/** Whether completing `level` pays a Crest: the first level and every `everyLevels`-th level (the milestone levels). */
export function IsCrestLevel(level: number, everyLevels: number): boolean {
    return level === 1 || (level > 0 && level % everyLevels === 0);
}
