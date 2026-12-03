/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import type { GauntletProgressRecord } from "../persistence/mapping/domainTypes";
import { IsCrestLevel } from "./gauntletSeason";

// [2026-10-18] The Gauntlet rules on one player's season record (pure): a level unlocks the next for that player, a party may start a
// level only when every member has it unlocked, and a Crest is paid the first time a player completes level 1 and each milestone level
// (every 5th) in a season.
// [2026-11-07] The original guild rules: playing needs no guild (solo and guildless parties play as before);
// the leaderboard lists guilds only (name, nameplate, the best level a member completed and the most time left on it); a level counts
// for the whole guild once GUILD_UNLOCK_MEMBERS members have completed it (the guild's level), and a member may start any level up to
// the one after the guild's level; each guild milestone (every 5th guild level) gives each member one Crest, claimed in the Research
// Lab ("Claim rewards").

/** Members who must have completed a level before it counts for the whole guild (the original rule: 3+ guildmates). */
export const GUILD_UNLOCK_MEMBERS = 3;

/** Run keys kept per record: enough to refuse a replayed report, small enough for one document. */
export const PROCESSED_RUNS_KEPT = 64;

/** Seconds a level report may carry at most (the game caps the time left it reports at 2,580 s). */
export const MAX_REMAINING_SEC = 2580;

export function NewGauntletProgress(userId: string, seasonId: string, nowIso: string): GauntletProgressRecord {
    return {
        userId, seasonId, highestLevel: 0, bestRemainingSec: 0, bestAt: nowIso, levelsCompleted: [], crestLevels: [],
        processedRuns: [], updateVersion: 0, createdAt: nowIso, updatedAt: nowIso
    };
}

/**
 * The highest level this player may start: the level after the highest completed by the player or by their guild (`guildLevel`), at
 * least 1, at most finalLevel + 1.
 */
export function LevelAccessOf(record: GauntletProgressRecord | undefined, finalLevel: number, guildLevel = 0): number {
    return Math.max(1, Math.min(Math.max(record?.highestLevel ?? 0, guildLevel) + 1, finalLevel + 1));
}

/** A party's access: its lowest member's (the game's rule: queue only with teammates who have the level unlocked). */
export function PartyLevelAccess(records: ReadonlyArray<GauntletProgressRecord | undefined>, finalLevel: number,
    guildLevels: readonly number[] = []): number {
    if (records.length === 0) return 0;
    return Math.min(...records.map((record, index) => LevelAccessOf(record, finalLevel, guildLevels[index] ?? 0)));
}

/** [2026-11-07] A guild's level: the highest level that at least GUILD_UNLOCK_MEMBERS of its members completed this season (0 if none). */
export function GuildLevelOf(memberRecords: ReadonlyArray<GauntletProgressRecord | undefined>, minMembers = GUILD_UNLOCK_MEMBERS): number {
    const Completions = new Map<number, number>();
    for (const record of memberRecords) {
        for (const level of new Set(record?.levelsCompleted ?? [])) Completions.set(level, (Completions.get(level) ?? 0) + 1);
    }
    let Level = 0;
    for (const [level, count] of Completions) if (count >= minMembers && level > Level) Level = level;
    return Level;
}

/** [2026-11-07] The guild milestone levels (every `everyLevels`th level up to the guild's level) whose Crest this player has not claimed. */
export function GuildCrestLevelsDue(guildLevel: number, record: GauntletProgressRecord | undefined, everyLevels: number): number[] {
    if (!Number.isSafeInteger(everyLevels) || everyLevels < 1) return [];
    const Claimed = new Set(record?.guildCrestLevels ?? []);
    const Due: number[] = [];
    for (let level = everyLevels; level <= guildLevel; level += everyLevels) if (!Claimed.has(level)) Due.push(level);
    return Due;
}

/** [2026-11-07] The record after the guild milestone `level`'s Crest was claimed. */
export function MarkGuildCrestClaimed(record: GauntletProgressRecord, level: number, nowIso: string): GauntletProgressRecord {
    const Claimed = record.guildCrestLevels ?? [];
    if (Claimed.includes(level)) return record;
    return { ...record, guildCrestLevels: [...Claimed, level].sort((a, b) => a - b), updatedAt: nowIso };
}

/** [2026-11-07] GET /rewards/guild/<season>/<account>: the guild reward level, the highest guild milestone this player claimed (0 = none). */
export function GuildRewardLevelOf(record: GauntletProgressRecord | undefined): number {
    return Math.max(0, ...(record?.guildCrestLevels ?? []));
}

export interface GauntletRun {
    level: number;
    remainingSec: number;
    /** Unique per hunt session: a report with a key already counted changes nothing. */
    runKey: string;
    nowIso: string;
}

export interface GauntletRunOutcome {
    next: GauntletProgressRecord;
    /** False for a replayed report (nothing changed). */
    counted: boolean;
    /** True when this level pays a Crest now (first completion of a milestone level). The caller pays it and then marks it. */
    crestDue: boolean;
}

/** Applies one completed level. The record's updateVersion is not touched (the store does that). */
export function ApplyGauntletRun(record: GauntletProgressRecord, run: GauntletRun, crestEveryLevels: number): GauntletRunOutcome {
    if (record.processedRuns.includes(run.runKey)) return { next: record, counted: false, crestDue: false };
    const remaining = Math.max(0, Math.min(MAX_REMAINING_SEC, Math.floor(run.remainingSec)));
    const next: GauntletProgressRecord = {
        ...record,
        levelsCompleted: record.levelsCompleted.includes(run.level)
            ? record.levelsCompleted : [...record.levelsCompleted, run.level].sort((a, b) => a - b),
        processedRuns: [...record.processedRuns, run.runKey].slice(-PROCESSED_RUNS_KEPT),
        updatedAt: run.nowIso
    };
    if (run.level > record.highestLevel) {
        next.highestLevel = run.level;
        next.bestRemainingSec = remaining;
        next.bestAt = run.nowIso;
    } else if (run.level === record.highestLevel && remaining > record.bestRemainingSec) {
        next.bestRemainingSec = remaining;
        next.bestAt = run.nowIso;
    }
    const crestDue = IsCrestLevel(run.level, crestEveryLevels) && !record.crestLevels.includes(run.level);
    return { next, counted: true, crestDue };
}

/** The record after a level's Crest was paid. */
export function MarkCrestPaid(record: GauntletProgressRecord, level: number, nowIso: string): GauntletProgressRecord {
    if (record.crestLevels.includes(level)) return record;
    return { ...record, crestLevels: [...record.crestLevels, level].sort((a, b) => a - b), updatedAt: nowIso };
}

/**
 * GET /progression/<season>/<account>: {personal_progression, guild_progression} = the player's highest level completed and their guild's
 * level ([2026-11-07]; 0 without a guild).
 */
export function GauntletProgressionAnswer(record: GauntletProgressRecord | undefined, guildLevel = 0): { personal_progression: number; guild_progression: number } {
    return { personal_progression: record?.highestLevel ?? 0, guild_progression: Math.max(0, guildLevel) };
}

export interface GauntletLeaderboardEntry {
    guild_name: string;
    guild_nameplate: string;
    level: number;
    remaining_sec: number;
}

export interface GauntletGuildOfPlayer {
    guildId: string;
    name: string;
    nameplate: string;
}

/**
 * [2026-11-07] The leaderboard answer, per guild (the original board): each guild once, with its best member record (records come ranked
 * from the store, so the first record of a guild is its best: level, then time left, then the earlier result). Players in no guild are
 * not listed. At most `size` guilds.
 */
export function GauntletGuildLeaderboardAnswer(records: readonly GauntletProgressRecord[],
    guildOf: (userId: string) => GauntletGuildOfPlayer | undefined, size: number): GauntletLeaderboardEntry[] {
    const Seen = new Set<string>();
    const Board: GauntletLeaderboardEntry[] = [];
    for (const record of records) {
        if (record.highestLevel <= 0 || Board.length >= size) continue;
        const Guild = guildOf(record.userId);
        if (Guild === undefined || Seen.has(Guild.guildId)) continue;
        Seen.add(Guild.guildId);
        Board.push({ guild_name: Guild.name.slice(0, 64), guild_nameplate: Guild.nameplate.slice(0, 16), level: record.highestLevel,
            remaining_sec: record.bestRemainingSec });
    }
    return Board;
}
