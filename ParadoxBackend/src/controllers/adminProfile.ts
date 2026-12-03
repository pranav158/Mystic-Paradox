/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { Request, Response } from "express";
import { ACTIVITY_RETENTION_DAYS, ACTIVITY_SESSION_GAP_MS, DayOf, HuntRowMinutes, SummarizeHuntPlaytime } from "../activity/activityRules";
import { BetaEndedAtMsNow } from "../services/operationsPolicy";
import { logger } from "../logger";
import { GetRepositories } from "../persistence";
import type { ActivityHuntRecord, ActivitySessionRecord } from "../persistence/contracts/ActivityRepository";

// [2026-10-30] One account's
// profile for the manager: playtime (its own minutes in hunts: all, today, 7 and 30 days), what it hosted (hunts and hubs, apart), its
// game sessions, its recent hunts and the players it hunted with. Read only.

const DAY_MS = 86_400_000;
const SESSION_LIMIT = 20;
const HUNT_LIMIT = 15;
/** The account's hunts looked at for "played with". */
const PLAYED_WITH_HUNTS = 100;
/** Hunt rows read for the playtime (far more than a year of hunts). */
const PLAYTIME_HUNTS = 5000;
const PLAYED_WITH_ROWS = 1000;
const PLAYED_WITH_LIMIT = 20;

/**
 * [2026-10-30] What the account's PC hosted for others, from its daily rows (pure):
 * hunts (their running minutes) and realm hubs (Ramsgate, Training; recorded from 30 Oct 2026), in all and over the last 30 days. Never
 * part of playtime.
 */
export interface HostingSummary {
    totalMinutes: number;
    days30Minutes: number;
    huntMinutes: number;
    hubMinutes: number;
    huntsHosted: number;
    hubsHosted: number;
    hubPlayersServed: number;
}

export function SummarizeHosting(rows: ReadonlyArray<Record<string, any>>, nowMs: number): HostingSummary {
    const Since30 = DayOf(nowMs - 29 * DAY_MS);
    const Out: HostingSummary = { totalMinutes: 0, days30Minutes: 0, huntMinutes: 0, hubMinutes: 0, huntsHosted: 0, hubsHosted: 0, hubPlayersServed: 0 };
    for (const Row of rows) {
        const Hunt = Number(Row.hostingMinutes) || 0;
        const Hub = Number(Row.hubHostingMinutes) || 0;
        Out.huntMinutes += Hunt;
        Out.hubMinutes += Hub;
        if (String(Row.day ?? "") >= Since30) Out.days30Minutes += Hunt + Hub;
        Out.huntsHosted += Number(Row.huntsHosted) || 0;
        Out.hubsHosted += Number(Row.hubsHosted) || 0;
        Out.hubPlayersServed += Number(Row.hubPlayersServed) || 0;
    }
    Out.totalMinutes = Out.huntMinutes + Out.hubMinutes;
    for (const Key of ["totalMinutes", "days30Minutes", "huntMinutes", "hubMinutes"] as const) Out[Key] = Math.round(Out[Key]);
    return Out;
}

/** When the account's game last touched the backend (its daily rows), for "last seen". */
export function LastSeenAt(rows: ReadonlyArray<Record<string, any>>): string | undefined {
    let Last: string | undefined;
    for (const Row of rows) if (typeof Row.lastPlayedAt === "string" && (Last === undefined || Row.lastPlayedAt > Last)) Last = Row.lastPlayedAt;
    return Last;
}

export interface ProfileSession {
    startedAt: string;
    lastSeenAt: string;
    minutes: number;
    /** Still running (touched within the session gap). */
    live: boolean;
}

export function SessionOf(record: ActivitySessionRecord, nowMs: number): ProfileSession {
    return { startedAt: record.startedAt, lastSeenAt: record.lastSeenAt, minutes: Math.round(Number(record.minutes) || 0),
        live: nowMs - Date.parse(record.lastSeenAt) <= ACTIVITY_SESSION_GAP_MS };
}

export interface PlayedWithEntry {
    userId: string;
    name?: string;
    hunts: number;
    lastAt: string;
    /** How many of those hunts this account hosted, and how many the other one hosted. */
    hostedByMe: number;
    hostedByThem: number;
}

/**
 * The players who were in the account's hunts (pure): `mine` are the account's own hunt rows, `rows` every row of those hunts. Each hunt
 * counts once per other player; most hunts together first, then the latest.
 */
export function PlayedWith(userId: string, mine: readonly ActivityHuntRecord[], rows: readonly ActivityHuntRecord[]): PlayedWithEntry[] {
    const MyRefs = new Map<string, { hosted: boolean }>();
    for (const Row of mine) {
        const Entry = MyRefs.get(Row.huntRef) ?? { hosted: false };
        if (Row.role === "host") Entry.hosted = true;
        MyRefs.set(Row.huntRef, Entry);
    }
    const Others = new Map<string, { refs: Map<string, { at: string; host: boolean }> }>();
    for (const Row of rows) {
        if (Row.userId === userId || !MyRefs.has(Row.huntRef)) continue;
        const Other = Others.get(Row.userId) ?? Others.set(Row.userId, { refs: new Map() }).get(Row.userId)!;
        const Seen = Other.refs.get(Row.huntRef) ?? { at: Row.startedAt, host: false };
        if (Row.role === "host") Seen.host = true;
        if (Row.startedAt > Seen.at) Seen.at = Row.startedAt;
        Other.refs.set(Row.huntRef, Seen);
    }
    return [...Others].map(([OtherId, Other]) => {
        const Refs = [...Other.refs];
        return {
            userId: OtherId,
            hunts: Refs.length,
            lastAt: Refs.reduce((Latest, [, Seen]) => (Seen.at > Latest ? Seen.at : Latest), ""),
            hostedByMe: Refs.filter(([Ref]) => MyRefs.get(Ref)?.hosted === true).length,
            hostedByThem: Refs.filter(([, Seen]) => Seen.host).length
        };
    }).sort((a, b) => b.hunts - a.hunts || b.lastAt.localeCompare(a.lastAt) || a.userId.localeCompare(b.userId));
}

function HuntOf(row: ActivityHuntRecord): Record<string, unknown> {
    return {
        ...(row.role !== "host" ? { minutes: Math.round(HuntRowMinutes(row)) } : {}),
        huntId: row.huntId, kind: row.kind, role: row.role, startedAt: row.startedAt, ...(row.endedAt !== undefined ? { endedAt: row.endedAt } : {}),
        ...(row.result !== undefined ? { result: row.result } : {}), kills: row.kills ?? 0,
        ...(row.partySize !== undefined ? { partySize: row.partySize } : {})
    };
}

/** GET /admin/v1/players/:userId/profile */
export async function GetPlayerProfile(req: Request, res: Response): Promise<void> {
    const UserId = String(req.params.userId ?? "").trim();
    if (UserId === "" || UserId.length > 200) {
        res.status(400).json({ error: { code: "PROFILE_USER_INVALID", message: "The account id is missing or too long." } });
        return;
    }
    const NowMs = Date.now();
    try {
        const Repos = GetRepositories();
        const BetaEnd = await BetaEndedAtMsNow();
        const Account = await Repos.launcherAccounts.findByUserId(UserId);
        if (Account === undefined) {
            res.status(404).json({ error: { code: "TARGET_NOT_FOUND", message: "No such account." } });
            return;
        }
        const [Days, Sessions, Hunts] = await Promise.all([
            Repos.activity.findDailyRows(UserId, DayOf(NowMs - ACTIVITY_RETENTION_DAYS * DAY_MS), DayOf(NowMs), ACTIVITY_RETENTION_DAYS + 5),
            Repos.activity.findSessionsForAccount(UserId, SESSION_LIMIT),
            Repos.activity.findHuntsForAccount(UserId, PLAYTIME_HUNTS)
        ]);
        const Recent = Hunts.slice(0, PLAYED_WITH_HUNTS);
        const Rows = await Repos.activity.findHuntsByRefs([...new Set(Recent.map((hunt) => hunt.huntRef))], PLAYED_WITH_ROWS);
        const Together = PlayedWith(UserId, Recent, Rows).slice(0, PLAYED_WITH_LIMIT);
        await Promise.all(Together.map(async (entry) => {
            const Other = await Repos.launcherAccounts.findByUserId(entry.userId);
            if (Other?.displayName) entry.name = Other.displayName;
        }));
        res.json({
            userId: UserId,
            at: new Date(NowMs).toISOString(),
            // [2026-11-01] Beta play apart (betaMinutes, betaHunts, betaEndedAt); the other figures count only the play since.
            playtime: { ...SummarizeHuntPlaytime(Hunts, NowMs, BetaEnd), ...(BetaEnd !== undefined ? { betaEndedAt: new Date(BetaEnd).toISOString() } : {}),
                ...(LastSeenAt(Days) !== undefined ? { lastSeenAt: LastSeenAt(Days) } : {}) },
            hosting: SummarizeHosting(Days, NowMs),
            sessions: Sessions.map((session) => SessionOf(session, NowMs)),
            hunts: Hunts.slice(0, HUNT_LIMIT).map(HuntOf),
            playedWith: Together
        });
    } catch (error) {
        logger.error(`[Profile] read failed for ${UserId}: ${error instanceof Error ? error.message : String(error)}`);
        res.status(500).json({ error: { code: "PROFILE_READ_FAILED", message: "The profile could not be read." } });
    }
}
