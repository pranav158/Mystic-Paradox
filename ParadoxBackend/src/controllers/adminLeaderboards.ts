/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { Request, Response } from "express";
import { GetCurrentTrialsWeek, ParseTrialsRotationMinutes } from "../../../shared/hunt-manifest";
import { logger } from "../logger";
import { GetRepositories } from "../persistence";
import { ACTIVITY_RETENTION_DAYS, DayOf, HuntRowMinutes } from "../activity/activityRules";
import { BetaEndedAtMsNow, GetOperationsPolicy } from "../services/operationsPolicy";
import type { GauntletProgressRecord, TrialsRunRecord } from "../persistence/mapping/domainTypes";
import type { ActivityHuntRecord } from "../persistence/contracts/ActivityRepository";
import { GauntletSeasonNow } from "./gauntlet";
import { TRIALS_BOARD_SCAN } from "./trials";
import { GroupBoard, SoloBoard, WEAPON_CATEGORIES } from "../trials/trialsBoards";

// [2026-10-26] Read-only views of the boards the game reads (the same ranking: trials/trialsBoards.ts, the Gauntlet store's
// order), with account ids and names for the dashboard.

const TOP = 50;
const KINDS = ["Easy", "Hard", "Elite"] as const;
type TrialsKind = typeof KINDS[number];

export interface TrialsSoloView { rank: number; userId: string; name: string; timeMs: number; objectives: number; weapon: number; at: string }
export interface TrialsGroupView { rank: number; runKey: string; timeMs: number; objectives: number; at: string; members: Array<{ userId: string; name: string; weapon: number }> }

type NameOf = (userId: string) => string;

/** Pure: the boards of one weekly row, top `TOP` each: solo per weapon tab ("all" first) and group. */
export function TrialsBoardsView(rows: readonly TrialsRunRecord[], nameOf: NameOf):
    { solo: Record<string, TrialsSoloView[]>; group: TrialsGroupView[] } {
    const Solo: Record<string, TrialsSoloView[]> = {};
    for (const Category of WEAPON_CATEGORIES) {
        Solo[Category.key] = SoloBoard(rows, Category.weapon).slice(0, TOP).map((row, index) => ({ rank: index + 1, userId: row.userId,
            name: nameOf(row.userId), timeMs: row.completionMs, objectives: row.objectivesCompleted, weapon: row.weapon, at: row.at }));
    }
    const Group = GroupBoard(rows).slice(0, TOP).map((run, index) => ({ rank: index + 1, runKey: run.runKey, timeMs: run.members[0]!.completionMs,
        objectives: run.members[0]!.objectivesCompleted, at: run.members[0]!.at,
        members: run.members.map((member) => ({ userId: member.userId, name: nameOf(member.userId), weapon: member.weapon })) }));
    return { solo: Solo, group: Group };
}

function TrialsRowOf(kind: TrialsKind, weeksAgo: number, nowMs: number): string {
    const Rotation = ParseTrialsRotationMinutes(process.env.TRIALS_ROTATION_MINUTES, logger);
    return `Arena_MatchmakerHunt_${kind}_${GetCurrentTrialsWeek(nowMs - weeksAgo * Rotation * 60_000, Rotation)}`;
}

/** Pure: the Gauntlet season board, ranked as stored (highest level, most time left, earliest). */
export function GauntletBoardView(records: readonly GauntletProgressRecord[], nameOf: NameOf) {
    return records.filter((record) => record.highestLevel > 0).slice(0, 100).map((record, index) => ({ rank: index + 1, userId: record.userId,
        name: nameOf(record.userId), level: record.highestLevel, remainingSec: record.bestRemainingSec, at: record.bestAt,
        levelsCompleted: record.levelsCompleted.length }));
}

async function Names(userIds: Iterable<string>): Promise<NameOf> {
    const Found = new Map<string, string>();
    await Promise.all([...new Set(userIds)].map(async (userId) => {
        const Name = (await GetRepositories().accounts.findByUserId(userId))?.name;
        if (typeof Name === "string" && Name !== "") Found.set(userId, Name);
    }));
    return (userId) => Found.get(userId) ?? userId;
}

/** GET /admin/v1/leaderboards/trials?kind=Easy|Hard|Elite&weeksAgo=0..12 : one week's Trials boards. */
export async function GetTrialsLeaderboards(req: Request, res: Response): Promise<void> {
    // [2026-10-27] The game's Normal (Hard) by default: Easy is a leftover tier.
    const Kind = (KINDS as readonly string[]).includes(String(req.query.kind)) ? String(req.query.kind) as TrialsKind : "Hard";
    const WeeksAgo = Math.min(12, Math.max(0, Number.parseInt(String(req.query.weeksAgo ?? "0"), 10) || 0));
    try {
        const Row = TrialsRowOf(Kind, WeeksAgo, Date.now());
        const Rows = await GetRepositories().trialsRuns.listTrial(Row, TRIALS_BOARD_SCAN);
        const NameOf = await Names(Rows.map((row) => row.userId));
        res.json({ kind: Kind, weeksAgo: WeeksAgo, row: Row, runs: Rows.length, players: new Set(Rows.map((row) => row.userId)).size,
            weapons: WEAPON_CATEGORIES.map((category) => category.key), ...TrialsBoardsView(Rows, NameOf) });
    } catch (error) {
        logger.error(`[Leaderboards] Trials read failed: ${error instanceof Error ? error.message : String(error)}`);
        res.status(500).json({ error: { code: "LEADERBOARD_READ_FAILED", message: "The Trials boards could not be read." } });
    }
}

// ---- [2026-10-27] ----

// [2026-10-30] Two more boards: playtime (each player's own minutes in hunts,
// never town, menus or hosting) and realm hosts (what a player's PC served others: hunts and Ramsgate/Training hubs). The period is today
// (UTC), 7 or 30 days, or all kept days.

// [2026-11-01] "beta": the hunts that ended before the beta's end; every other period
// of the playtime board counts only the hunts since it (BetaEndedAtMs).
export type BoardPeriod = "today" | "7" | "30" | "all" | "beta";
const BOARD_PERIODS: readonly BoardPeriod[] = ["today", "7", "30", "all", "beta"];
const BOARD_SIZE = 200;
const PLAYTIME_ROW_LIMIT = 50_000;
const HOST_DAY_LIMIT = 100_000;

export function BoardPeriodOf(value: unknown): BoardPeriod {
    return (BOARD_PERIODS as readonly string[]).includes(String(value)) ? String(value) as BoardPeriod : "7";
}

/** [2026-11-01] The realm host board has no beta board (hosting is not split): "beta" is an unknown period there, as any other ("7"). */
export function HostBoardPeriodOf(value: unknown): Exclude<BoardPeriod, "beta"> {
    const Period = BoardPeriodOf(value);
    return Period === "beta" ? "7" : Period;
}

/** The first UTC day a period covers. */
export function BoardFromDay(period: BoardPeriod, nowMs: number): string {
    const Days = period === "today" ? 1 : period === "all" || period === "beta" ? ACTIVITY_RETENTION_DAYS : Number(period);
    return DayOf(nowMs - (Days - 1) * 86_400_000);
}

export interface PlaytimeBoardRow {
    userId: string;
    name: string;
    minutes: number;
    hunts: number;
    completed: number;
    kills: number;
    lastAt: string;
}

/**
 * The playtime board (pure): each player's minutes in hunts that ended in the period, most first. Host rows count nothing. [2026-11-01]
 * `beta`: with `before`, only the hunts that ended before it (the beta's board); with `notBefore`, only those that ended at or after it.
 */
export function PlaytimeBoardView(rows: ReadonlyArray<ActivityHuntRecord>, fromDay: string, nameOf: NameOf,
    beta: { before?: number; notBefore?: number } = {}): PlaytimeBoardRow[] {
    const ByUser = new Map<string, PlaytimeBoardRow>();
    for (const Row of rows) {
        if (Row.role === "host") continue;
        const At = Row.endedAt ?? Row.startedAt;
        if (typeof At !== "string" || DayOf(Date.parse(At)) < fromDay) continue;
        const Ms = Date.parse(At);
        if (beta.before !== undefined && !(Ms < beta.before)) continue;
        if (beta.notBefore !== undefined && Ms < beta.notBefore) continue;
        const Entry = ByUser.get(Row.userId) ?? { userId: Row.userId, name: "", minutes: 0, hunts: 0, completed: 0, kills: 0, lastAt: At };
        Entry.minutes += HuntRowMinutes(Row);
        Entry.hunts += 1;
        if (Row.result === "completed") Entry.completed += 1;
        Entry.kills += Number(Row.kills) || 0;
        if (At > Entry.lastAt) Entry.lastAt = At;
        ByUser.set(Row.userId, Entry);
    }
    return [...ByUser.values()].map((Entry) => ({ ...Entry, name: nameOf(Entry.userId), minutes: Math.round(Entry.minutes) }))
        .filter((Entry) => Entry.minutes > 0)
        .sort((a, b) => b.minutes - a.minutes || b.hunts - a.hunts || a.name.localeCompare(b.name)).slice(0, BOARD_SIZE);
}

export interface HostBoardRow {
    userId: string;
    name: string;
    /** Hunts plus hubs hosted. */
    minutes: number;
    huntMinutes: number;
    hubMinutes: number;
    huntsHosted: number;
    hubsHosted: number;
    hubPlayersServed: number;
    lastDay: string;
}

/** The realm host board (pure): from the daily rows' hosting counters, most hosted minutes first. */
export function HostBoardView(days: ReadonlyArray<Record<string, any>>, nameOf: NameOf): HostBoardRow[] {
    const ByUser = new Map<string, HostBoardRow>();
    for (const Day of days) {
        const Hunt = Number(Day.hostingMinutes) || 0;
        const Hub = Number(Day.hubHostingMinutes) || 0;
        const HuntsHosted = Number(Day.huntsHosted) || 0;
        const HubsHosted = Number(Day.hubsHosted) || 0;
        if (Hunt + Hub <= 0 && HuntsHosted + HubsHosted <= 0) continue;
        const UserId = String(Day.userId);
        const Entry = ByUser.get(UserId) ?? { userId: UserId, name: "", minutes: 0, huntMinutes: 0, hubMinutes: 0, huntsHosted: 0, hubsHosted: 0,
            hubPlayersServed: 0, lastDay: String(Day.day) };
        Entry.huntMinutes += Hunt;
        Entry.hubMinutes += Hub;
        Entry.huntsHosted += HuntsHosted;
        Entry.hubsHosted += HubsHosted;
        Entry.hubPlayersServed += Number(Day.hubPlayersServed) || 0;
        if (String(Day.day) > Entry.lastDay) Entry.lastDay = String(Day.day);
        ByUser.set(UserId, Entry);
    }
    return [...ByUser.values()].map((Entry) => ({ ...Entry, name: nameOf(Entry.userId), huntMinutes: Math.round(Entry.huntMinutes),
        hubMinutes: Math.round(Entry.hubMinutes), minutes: Math.round(Entry.huntMinutes + Entry.hubMinutes) }))
        .sort((a, b) => b.minutes - a.minutes || b.huntsHosted - a.huntsHosted || a.name.localeCompare(b.name)).slice(0, BOARD_SIZE);
}

/** GET /admin/v1/leaderboards/playtime?period=today|7|30|all|beta */
export async function GetPlaytimeLeaderboard(req: Request, res: Response): Promise<void> {
    const Period = BoardPeriodOf(req.query.period);
    const NowMs = Date.now();
    try {
        const BetaEnd = await BetaEndedAtMsNow();
        // A server without a fresh start has no beta: its beta board is empty and every other period counts every hunt.
        const FromDay = BoardFromDay(Period, NowMs);
        const Split = Period === "beta" ? { before: BetaEnd ?? Number.NEGATIVE_INFINITY } : BetaEnd !== undefined ? { notBefore: BetaEnd } : {};
        // A hunt that ended in the period started at most about 12 hours before it.
        const FromMs = Math.max(Date.parse(`${FromDay}T00:00:00.000Z`), Period !== "beta" && BetaEnd !== undefined ? BetaEnd : Number.NEGATIVE_INFINITY);
        const ToMs = Period === "beta" ? Math.min(NowMs, BetaEnd ?? Number.NEGATIVE_INFINITY) : NowMs;
        const Rows = ToMs < FromMs ? [] : await GetRepositories().activity.findHuntsInRange({ fromIso: new Date(FromMs - 13 * 3_600_000).toISOString(),
            toIso: new Date(ToMs + 60_000).toISOString() }, PLAYTIME_ROW_LIMIT);
        const NameOf = await Names(Rows.filter((row) => row.role !== "host").map((row) => row.userId));
        res.json({ period: Period, fromDay: FromDay, truncated: Rows.length >= PLAYTIME_ROW_LIMIT,
            ...(BetaEnd !== undefined ? { betaEndedAt: new Date(BetaEnd).toISOString() } : {}),
            players: PlaytimeBoardView(Rows, FromDay, NameOf, Split) });
    } catch (error) {
        logger.error(`[Leaderboards] playtime read failed: ${error instanceof Error ? error.message : String(error)}`);
        res.status(500).json({ error: { code: "LEADERBOARD_READ_FAILED", message: "The playtime board could not be read." } });
    }
}

/** GET /admin/v1/leaderboards/hosts?period=today|7|30|all */
export async function GetHostLeaderboard(req: Request, res: Response): Promise<void> {
    const Period = HostBoardPeriodOf(req.query.period);
    const NowMs = Date.now();
    try {
        const FromDay = BoardFromDay(Period, NowMs);
        const Days = await GetRepositories().activity.findDailyRowsInRange(FromDay, DayOf(NowMs), HOST_DAY_LIMIT);
        const Hosting = Days.filter((day) => (Number(day.hostingMinutes) || 0) + (Number(day.hubHostingMinutes) || 0) > 0
            || (Number(day.huntsHosted) || 0) + (Number(day.hubsHosted) || 0) > 0);
        const NameOf = await Names(Hosting.map((day) => String(day.userId)));
        res.json({ period: Period, fromDay: FromDay, truncated: Days.length >= HOST_DAY_LIMIT, hosts: HostBoardView(Hosting, NameOf) });
    } catch (error) {
        logger.error(`[Leaderboards] host read failed: ${error instanceof Error ? error.message : String(error)}`);
        res.status(500).json({ error: { code: "LEADERBOARD_READ_FAILED", message: "The realm host board could not be read." } });
    }
}

/** GET /admin/v1/leaderboards/gauntlet : the running Gauntlet season's board. */
export async function GetGauntletLeaderboard(_req: Request, res: Response): Promise<void> {
    try {
        const Season = GauntletSeasonNow();
        if (Season === undefined) {
            res.json({ season: null, entries: [] });
            return;
        }
        const Records = await GetRepositories().gauntletProgress.listSeason(Season.gauntletId, 1000);
        const NameOf = await Names(Records.slice(0, 100).map((record) => record.userId));
        res.json({ season: { id: Season.gauntletId, index: Season.index, finalLevel: Season.finalLevel, startsAt: new Date(Season.startMs).toISOString(),
            endsAt: new Date(Season.endMs).toISOString() }, entries: GauntletBoardView(Records, NameOf) });
    } catch (error) {
        logger.error(`[Leaderboards] Gauntlet read failed: ${error instanceof Error ? error.message : String(error)}`);
        res.status(500).json({ error: { code: "LEADERBOARD_READ_FAILED", message: "The Gauntlet board could not be read." } });
    }
}
