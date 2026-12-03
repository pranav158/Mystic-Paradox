/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { IsPlatinumMovement, ReadEconomyMonitorSettings, SEASONAL_COIN_CURRENCY } from "../diagnostics/economyLedgerMonitor";
import { VersionAtLeast } from "../security/launcherVersion";

// [2026-10-14] Activity monitor rules (pure: no database, no clock except the arguments). The stateful part is activityMonitor.ts.
//
// Daily row fields (one row per account and UTC day, counters only):
//   playtimeMinutes, sessions, hostingMinutes, huntsHosted
//   huntsStarted.<kind>, huntsCompleted.<kind>, huntsAbandoned.<kind>      kind: dedicated | realm | playerHosted
//   kills.<BEHEMOTH_TOKEN_SUFFIX>                                          from TOKEN_KILL_COUNT_<NAME> grants
//   xp.<progression track>                                                 from GrantProgressionXp (applied grants only)
//   itemsGained.<economy source>                                           non-currency items, kill counters excluded
//   staffGranted.items / .xp / .currency.<catalog id>                      [2026-10-26] operator and staff grants: kept apart, never in a flag
//   currency.<catalog id>.credited / .debited                              wallet adds and removes
//   platinumSpendsByItem.<catalog id or store SKU>                         a transaction's Platinum spend, per item it granted
//   challengesClaimed, slayersPathUnlocks, reforges

/** Retention of every activity record (the Privacy Policy's statistics line; the Mongo TTL and the SQLite purge read ttlAt). */
export const ACTIVITY_RETENTION_DAYS = 400;
/** A gap of more than this between two presence touches ends the playtime session (the next touch starts a new one). */
export const ACTIVITY_SESSION_GAP_MS = 3 * 60 * 1000;
/** A kill grant is accepted for a dedicated hunt that ended up to this long before the grant (the hunt's last grants). */
export const ACTIVITY_HUNT_GRACE_MS = 10 * 60 * 1000;
/** A dedicated hunt is never longer than this; an older open record is not a hunt the account could be in. */
export const ACTIVITY_HUNT_MAX_MS = 6 * 60 * 60 * 1000;
/** Rate flags (kills, rewards, XP per minute) are judged only on at least this much playtime in the day. */
export const ACTIVITY_MIN_RATE_MINUTES = 15;
/** The most catalog ids of one transaction that get a platinumSpendsByItem entry (as the economy ledger's `for=` list does). */
export const ACTIVITY_MAX_ITEMS_PER_TRANSACTION = 8;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The source of a test grant (a future "max tester account" tool). The monitor and the flags ignore it entirely. */
export const ACTIVITY_IGNORED_SOURCE = "OPERATOR_TEST";

export interface ActivitySettings {
    enabled: boolean;
    killsPerHourFlag: number;
    rewardsPerHourFlag: number;
    /** Existing economy thresholds (MYSTICPARADOX_PLAT_DAILY_FLAG, _SPEND_FLAG, MYSTICPARADOX_SEASONAL_COIN_DAILY_FLAG, _XP_PER_MINUTE_FLAG). */
    platinumDailyCreditFlag: number;
    platinumDailySpendFlag: number;
    seasonalCoinDailyFlag: number;
    xpPerMinuteFlag: number;
}

function ReadNonNegative(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
    const Raw = env[name]?.trim();
    if (Raw === undefined || Raw === "") return fallback;
    const Value = Number(Raw);
    return Number.isFinite(Value) && Value >= 0 ? Value : fallback;
}

/** The monitor's settings from the environment (pure: tests pass their own map). MYSTICPARADOX_ACTIVITY_MONITOR is on unless off. */
export function ReadActivitySettings(env: NodeJS.ProcessEnv = process.env): ActivitySettings {
    const Economy = ReadEconomyMonitorSettings(env);
    return {
        enabled: !/^(0|false|off|no)$/i.test(env.MYSTICPARADOX_ACTIVITY_MONITOR?.trim() ?? ""),
        killsPerHourFlag: ReadNonNegative(env, "MYSTICPARADOX_KILLS_PER_HOUR_FLAG", 90),
        rewardsPerHourFlag: ReadNonNegative(env, "MYSTICPARADOX_REWARDS_PER_HOUR_FLAG", 600),
        platinumDailyCreditFlag: Economy.platinumDailyCreditFlag,
        platinumDailySpendFlag: Economy.platinumDailySpendFlag,
        seasonalCoinDailyFlag: Economy.seasonalCoinDailyFlag,
        xpPerMinuteFlag: Economy.xpPerMinuteFlag
    };
}

let SettingsCache: ActivitySettings | undefined;

/** The settings the process started with (read once). */
export function CurrentActivitySettings(): ActivitySettings {
    SettingsCache ??= ReadActivitySettings();
    return SettingsCache;
}

/** Tests: replace the settings (undefined reads the environment again). */
export function UseActivitySettingsForTest(settings: ActivitySettings | undefined): void {
    SettingsCache = settings;
}

// ---- days and times ----

/** The UTC day of an instant, YYYY-MM-DD. */
export function DayOf(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
}

/** The first millisecond of a UTC day (YYYY-MM-DD). */
export function DayStartMs(day: string): number {
    return Date.parse(`${day}T00:00:00.000Z`);
}

/** The storage-only ttlAt of a day's record: 400 days after the day starts. */
export function ActivityTtlAt(day: string): Date {
    return new Date(DayStartMs(day) + ACTIVITY_RETENTION_DAYS * DAY_MS);
}

/** Whole minutes between two ISO instants (0 when either is missing or the end is not after the start). */
export function MinutesBetween(startIso: string | undefined, endIso: string | undefined): number {
    if (startIso === undefined || endIso === undefined) return 0;
    const Span = Date.parse(endIso) - Date.parse(startIso);
    return Number.isFinite(Span) && Span > 0 ? Span / 60000 : 0;
}

/** One connection of a player to a hunt server: when it was admitted, and when it closed (absent: still open at the hunt's end). */
export interface HuntConnection {
    admittedAt: string;
    disconnectedAt?: string;
}

/** The longest presence one player can earn in one hunt (a hunt runs at most about 12 h). */
export const HUNT_PRESENCE_MAX_MINUTES = 12 * 60;

/**
 * [2026-10-30] A player's minutes in one hunt (pure): the union of
 * their connections to its server, clipped to the hunt's running window [startIso, endIso] and to `leftAtIso` (when they asked to go
 * back to town). Overlapping connections (a reconnect) count once. Undefined when no connection is known, so the caller can fall back
 * to the hunt's own length.
 */
export function HuntPresenceMinutes(connections: readonly HuntConnection[], startIso: string, endIso: string, leftAtIso?: string): number | undefined {
    const Start = Date.parse(startIso);
    let End = Date.parse(endIso);
    if (!Number.isFinite(Start) || !Number.isFinite(End)) return undefined;
    const Left = leftAtIso === undefined ? Number.NaN : Date.parse(leftAtIso);
    if (Number.isFinite(Left)) End = Math.min(End, Left);
    const Spans = connections.map((Connection) => {
        const From = Math.max(Start, Date.parse(Connection.admittedAt));
        const To = Math.min(End, Connection.disconnectedAt === undefined ? End : Date.parse(Connection.disconnectedAt));
        return [From, To] as const;
    }).filter(([From, To]) => Number.isFinite(From) && Number.isFinite(To)).sort((a, b) => a[0] - b[0]);
    if (connections.length === 0) return undefined;
    let Total = 0;
    let CoveredTo = -Infinity;
    for (const [From, To] of Spans) {
        const Begin = Math.max(From, CoveredTo);
        if (To > Begin) Total += To - Begin;
        CoveredTo = Math.max(CoveredTo, To);
    }
    return Math.min(HUNT_PRESENCE_MAX_MINUTES, Math.max(0, Total) / 60000);
}

/** A participant row's minutes in its hunt: the measured presence, else (rows before 30 Oct 2026) the hunt's own length (pure). */
export function HuntRowMinutes(row: { role?: string; startedAt?: string; endedAt?: string; presenceMinutes?: number }): number {
    if (row.role === "host") return 0;
    if (typeof row.presenceMinutes === "number" && Number.isFinite(row.presenceMinutes)) return Math.max(0, row.presenceMinutes);
    return Math.min(HUNT_PRESENCE_MAX_MINUTES, MinutesBetween(row.startedAt, row.endedAt));
}

/** [2026-10-30] Playtime from an account's hunt rows (pure): minutes in hunts in all, today (UTC), and the last 7, 30 and 180 days
 * (today included), by the day each hunt ended. Host rows count nothing (hosting is its own figure). */
export interface HuntPlaytime {
    totalMinutes: number;
    todayMinutes: number;
    /** [2026-11-01] The last 24 hours (by each hunt's end time, not the UTC day). */
    last24hMinutes: number;
    days7Minutes: number;
    days30Minutes: number;
    days180Minutes: number;
    hunts: number;
    /**
     * [2026-11-01] With a beta end: the minutes and hunts of hunts that ended before it, kept apart (every other figure then counts only the
     * hunts after it). 0 without one.
     */
    betaMinutes: number;
    betaHunts: number;
    firstDay?: string;
    lastHuntAt?: string;
}

export function SummarizeHuntPlaytime(rows: ReadonlyArray<{ role?: string; startedAt?: string; endedAt?: string; presenceMinutes?: number }>,
    nowMs: number, betaEndMs?: number): HuntPlaytime {
    const Today = DayOf(nowMs);
    const Since = (days: number) => DayOf(nowMs - (days - 1) * 86_400_000);
    const [Since7, Since30, Since180] = [Since(7), Since(30), Since(180)];
    const Since24h = nowMs - 86_400_000;
    const BetaEnd = betaEndMs !== undefined && Number.isFinite(betaEndMs) ? betaEndMs : undefined;
    const Out: HuntPlaytime = { totalMinutes: 0, todayMinutes: 0, last24hMinutes: 0, days7Minutes: 0, days30Minutes: 0, days180Minutes: 0, hunts: 0,
        betaMinutes: 0, betaHunts: 0 };
    for (const Row of rows) {
        if (Row.role === "host") continue;
        const At = Row.endedAt ?? Row.startedAt;
        const Ms = At === undefined ? Number.NaN : Date.parse(At);
        if (!Number.isFinite(Ms)) continue;
        const Day = DayOf(Ms);
        const Minutes = HuntRowMinutes(Row);
        if (Out.firstDay === undefined || Day < Out.firstDay) Out.firstDay = Day;
        if (Out.lastHuntAt === undefined || At! > Out.lastHuntAt) Out.lastHuntAt = At;
        // [2026-11-01] A hunt that ended before the beta's end is beta play only.
        if (BetaEnd !== undefined && Ms < BetaEnd) {
            Out.betaMinutes += Minutes;
            Out.betaHunts += 1;
            continue;
        }
        Out.hunts += 1;
        Out.totalMinutes += Minutes;
        if (Day === Today) Out.todayMinutes += Minutes;
        if (Ms >= Since24h) Out.last24hMinutes += Minutes;
        if (Day >= Since7) Out.days7Minutes += Minutes;
        if (Day >= Since30) Out.days30Minutes += Minutes;
        if (Day >= Since180) Out.days180Minutes += Minutes;
    }
    for (const Key of ["totalMinutes", "todayMinutes", "last24hMinutes", "days7Minutes", "days30Minutes", "days180Minutes", "betaMinutes"] as const) {
        Out[Key] = Math.round(Out[Key]);
    }
    return Out;
}

// ---- keys ----

/** A catalog id, track id or source as a stored field name: Mongo field names may not contain '.' or start with '$'. */
/**
 * [2026-10-27] What a host-written transaction's own label (the game's
 * source: "quickslot", "cellrecipe", "Core Opener", "Progression Track season43 Claim Rewards", ...; spaces may come as '_') says it
 * is. Items made or opened from what the player already had, refills, exchanges and progression claims are not loot: they stay in
 * itemsGained (the Activity page) and are also counted under itemsConverted.<kind>, which the reward-rate checks subtract (3,082
 * "items" in an hour were crafting and potion refills). Undefined: loot, or a label not known here.
 */
export type ConvertedItemKind = "crafting" | "refill" | "opening" | "exchange" | "claim";
export function ConvertedItemKindOf(gameSource: string | undefined): ConvertedItemKind | undefined {
    if (typeof gameSource !== "string") return undefined;
    const source = gameSource.replace(/_/g, " ").trim().toLowerCase();
    if (source === "quickslot") return "refill";
    if (source.endsWith("recipe")) return "crafting";
    if (source === "core opener") return "opening";
    if (source === "exchangevendor") return "exchange";
    if (/^progression track .+ claim rewards$/.test(source)) return "claim";
    return undefined;
}

export function SafeKey(text: string): string {
    return /^[A-Za-z0-9_]{1,80}$/.test(text) ? text : "OTHER";
}

/** The Behemoth part of a kill-count token: TOKEN_KILL_COUNT_LERAWR_BETA -> "LERAWR_BETA". Undefined for any other id. */
export function KillTokenName(catalogId: string): string | undefined {
    const Match = /^TOKEN_KILL_COUNT_(.+)$/.exec(catalogId);
    return Match === null ? undefined : SafeKey(Match[1]);
}

export function IsIgnoredActivitySource(source: string | undefined): boolean {
    return source === ACTIVITY_IGNORED_SOURCE;
}

/**
 * [2026-10-26] An operator's or staff member's grant (economy source
 * OPERATOR or OPERATOR_TEST): counted under staffGranted only, so it never raises a currency, rewards or XP flag on the player.
 */
export function IsStaffGrantSource(source: string | undefined): boolean {
    return source === "OPERATOR" || source === "OPERATOR_TEST";
}

// ---- playtime ----

export interface PlaytimeStep {
    /** A new session starts at this touch (the first touch, or the first after a gap longer than the session gap). */
    sessionStarted: boolean;
    /** Minutes to add to each UTC day the interval since the last touch crosses. */
    segments: Array<{ day: string; minutes: number }>;
}

/**
 * The gap rule (pure). `lastMs` is the previous touch of this account, or undefined for the first. An interval of up to `gapMs` is
 * playtime (split at UTC midnight); a longer one ends the session, and only the touch that follows it counts as a new session.
 */
export function AdvancePlaytime(lastMs: number | undefined, nowMs: number, gapMs: number = ACTIVITY_SESSION_GAP_MS): PlaytimeStep {
    if (lastMs === undefined) return { sessionStarted: true, segments: [] };
    const Gap = nowMs - lastMs;
    if (Gap > gapMs) return { sessionStarted: true, segments: [] };
    if (Gap <= 0) return { sessionStarted: false, segments: [] };
    const Segments: Array<{ day: string; minutes: number }> = [];
    let Cursor = lastMs;
    while (Cursor < nowMs) {
        const Day = DayOf(Cursor);
        const End = Math.min(DayStartMs(Day) + DAY_MS, nowMs);
        Segments.push({ day: Day, minutes: (End - Cursor) / 60000 });
        Cursor = End;
    }
    return { sessionStarted: false, segments: Segments };
}

// ---- inventory grants ----

export interface InventoryActivityInput {
    source: string;
    /** [2026-10-27] The game's own label of a host-written transaction (ConvertedItemKindOf); absent elsewhere. */
    gameSource?: string;
    /** A store purchase's SKU: the Platinum spend is attributed to it, not to the items granted. */
    storeSkuId?: string;
    /** The non-currency adds of the transaction (kill-count tokens included). */
    granted: ReadonlyArray<{ catalogId: string; quantity: number }>;
    currencyCredits: ReadonlyArray<{ catalogId: string; amount: number }>;
    currencyDebits: ReadonlyArray<{ catalogId: string; amount: number }>;
}

export interface InventoryActivityTotals {
    increments: Record<string, number>;
    /** Kill-count grants in this transaction. */
    kills: number;
    /** Non-kill items granted (quantity sum). */
    rewards: number;
}

function Add(into: Record<string, number>, path: string, amount: number): void {
    if (amount === 0) return;
    into[path] = (into[path] ?? 0) + amount;
}

/**
 * The daily increments of one inventory transaction (pure). A Platinum spend is attributed to each granted item it bought, the
 * way the economy ledger counts `byItem`: a transaction that grants three items shows its whole spend against each of them.
 */
export function InventoryIncrements(input: InventoryActivityInput): InventoryActivityTotals {
    const Increments: Record<string, number> = {};
    // [2026-10-26] A staff or operator grant: its items and currencies under staffGranted, nothing a flag reads.
    if (IsStaffGrantSource(input.source)) {
        for (const Item of input.granted) {
            const Quantity = Number(Item.quantity);
            if (Quantity > 0 && typeof Item.catalogId === "string") Add(Increments, "staffGranted.items", Quantity);
        }
        for (const Credit of input.currencyCredits) {
            if (Number(Credit.amount) > 0) Add(Increments, `staffGranted.currency.${SafeKey(Credit.catalogId)}`, Number(Credit.amount));
        }
        return { increments: Increments, kills: 0, rewards: 0 };
    }
    let Kills = 0;
    let Rewards = 0;
    const Bought: string[] = [];

    for (const Item of input.granted) {
        const Quantity = Number(Item.quantity);
        if (!(Quantity > 0) || typeof Item.catalogId !== "string") continue;
        const Kill = KillTokenName(Item.catalogId);
        if (Kill !== undefined) {
            Add(Increments, `kills.${Kill}`, Quantity);
            Kills += Quantity;
            continue;
        }
        Add(Increments, `itemsGained.${SafeKey(input.source)}`, Quantity);
        const Converted = ConvertedItemKindOf(input.gameSource);
        if (Converted !== undefined) Add(Increments, `itemsConverted.${Converted}`, Quantity);
        else Rewards += Quantity;
        if (Bought.length < ACTIVITY_MAX_ITEMS_PER_TRANSACTION && !Bought.includes(Item.catalogId)) Bought.push(Item.catalogId);
    }

    for (const Credit of input.currencyCredits) {
        if (!(Number(Credit.amount) > 0)) continue;
        Add(Increments, `currency.${SafeKey(Credit.catalogId)}.credited`, Number(Credit.amount));
    }

    let PlatinumSpent = 0;
    for (const Debit of input.currencyDebits) {
        if (!(Number(Debit.amount) > 0)) continue;
        Add(Increments, `currency.${SafeKey(Debit.catalogId)}.debited`, Number(Debit.amount));
        if (IsPlatinumMovement(Debit.catalogId)) PlatinumSpent += Number(Debit.amount);
    }
    if (PlatinumSpent > 0) {
        const Items = input.storeSkuId !== undefined ? [input.storeSkuId] : Bought;
        for (const Item of new Set(Items.map(SafeKey))) Add(Increments, `platinumSpendsByItem.${Item}`, PlatinumSpent);
    }

    return { increments: Increments, kills: Kills, rewards: Rewards };
}

// ---- daily flags ----

export interface DailyFlagCandidate {
    kind: string;
    severity: "review" | "high";
    detail: string;
}

function SumValues(record: unknown): number {
    if (typeof record !== "object" || record === null) return 0;
    let Total = 0;
    for (const Value of Object.values(record as Record<string, unknown>)) Total += Number(Value) || 0;
    return Total;
}

/**
 * The flags a day's row (after a write) meets (pure). Every flag is "review": a reviewer decides; nothing is refused. The rate flags
 * (XP, kills and rewards per minute or hour) are judged only on at least ACTIVITY_MIN_RATE_MINUTES of playtime, because playtime is
 * counted from presence touches and a short day can understate it.
 */
export function DailyFlagCandidates(row: Record<string, any>, settings: ActivitySettings): DailyFlagCandidate[] {
    const Flags: DailyFlagCandidate[] = [];
    const Playtime = Number(row.playtimeMinutes) || 0;
    const Currency: Record<string, any> = typeof row.currency === "object" && row.currency !== null ? row.currency : {};

    let PlatinumCredited = 0;
    let PlatinumDebited = 0;
    for (const [Id, Totals] of Object.entries(Currency)) {
        if (!IsPlatinumMovement(Id)) continue;
        PlatinumCredited += Number(Totals?.credited) || 0;
        PlatinumDebited += Number(Totals?.debited) || 0;
    }
    if (PlatinumCredited > settings.platinumDailyCreditFlag) {
        Flags.push({ kind: "PLATINUM_CREDIT_DAY", severity: "review", detail: `credited=${PlatinumCredited} threshold=${settings.platinumDailyCreditFlag}` });
    }
    if (PlatinumDebited > settings.platinumDailySpendFlag) {
        Flags.push({ kind: "PLATINUM_SPEND_DAY", severity: "review", detail: `debited=${PlatinumDebited} threshold=${settings.platinumDailySpendFlag}` });
    }
    const SeasonalCoins = Number(Currency[SEASONAL_COIN_CURRENCY]?.credited) || 0;
    if (SeasonalCoins > settings.seasonalCoinDailyFlag) {
        Flags.push({ kind: "SEASONAL_COIN_DAY", severity: "review", detail: `credited=${SeasonalCoins} threshold=${settings.seasonalCoinDailyFlag}` });
    }

    if (Playtime >= ACTIVITY_MIN_RATE_MINUTES) {
        const Hours = Playtime / 60;
        const Xp = SumValues(row.xp);
        const XpPerMinute = Xp / Playtime;
        if (XpPerMinute > settings.xpPerMinuteFlag) {
            Flags.push({ kind: "XP_PER_MINUTE", severity: "review", detail: `xp=${Xp} playtimeMinutes=${Playtime} perMinute=${XpPerMinute.toFixed(1)} threshold=${settings.xpPerMinuteFlag}` });
        }
        const Kills = SumValues(row.kills);
        if (Kills / Hours > settings.killsPerHourFlag) {
            Flags.push({ kind: "KILLS_PER_HOUR", severity: "review", detail: `kills=${Kills} playtimeMinutes=${Playtime} threshold=${settings.killsPerHourFlag}` });
        }
        const Rewards = SumValues(row.itemsGained) - SumValues(row.itemsConverted);   // [2026-10-27] loot only
        if (Rewards / Hours > settings.rewardsPerHourFlag) {
            Flags.push({ kind: "REWARDS_PER_HOUR", severity: "review", detail: `items=${Rewards} playtimeMinutes=${Playtime} threshold=${settings.rewardsPerHourFlag}` });
        }
    }
    return Flags;
}

// ---- launcher builds (UNOFFICIAL_LAUNCHER) ----

/** [2026-10-15] What the launcher says about itself at Play: its version and the SHA-256 of its own launcher.exe. */
export interface LauncherBuildReport {
    version: string;
    sha256: string;
}

/**
 * - official: the hash Guard's manifest pins for the LAUNCHER role;
 * - outdated: another hash on an older version than the served one (an earlier official build, until it updates itself);
 * - unofficial: another hash on the served version or newer (self-built or repackaged), the flag;
 * - unknown: no report, or no pinned launcher (a server without a Guard manifest).
 */
export type LauncherBuildVerdict = "official" | "outdated" | "unofficial" | "unknown";

/** The report from a request body, or undefined when absent or malformed (never refuses the request). */
export function ParseLauncherBuildReport(value: unknown): LauncherBuildReport | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const Input = value as Record<string, unknown>;
    if (typeof Input.version !== "string" || !/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z.-]{1,32})?$/.test(Input.version)) return undefined;
    if (typeof Input.sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(Input.sha256)) return undefined;
    return { version: Input.version, sha256: Input.sha256.toLowerCase() };
}

/** The verdict for a report against the pinned launcher hash and the served launcher version (see LauncherBuildVerdict). */
export function ClassifyLauncherBuild(report: LauncherBuildReport | undefined, pinnedSha256: string | undefined,
    servedVersion: string | undefined): LauncherBuildVerdict {
    if (report === undefined || pinnedSha256 === undefined) return "unknown";
    if (report.sha256 === pinnedSha256.toLowerCase()) return "official";
    if (servedVersion !== undefined && !VersionAtLeast(report.version, servedVersion)) return "outdated";
    return "unofficial";
}

/** The window in which a kill grant at `atMs` may belong to a dedicated hunt: started within the hunt maximum, ended within the grace. */
export function HuntLootWindow(atMs: number): { atIso: string; notBeforeIso: string; graceFloorIso: string } {
    return {
        atIso: new Date(atMs).toISOString(),
        notBeforeIso: new Date(atMs - ACTIVITY_HUNT_MAX_MS).toISOString(),
        graceFloorIso: new Date(atMs - ACTIVITY_HUNT_GRACE_MS).toISOString()
    };
}
