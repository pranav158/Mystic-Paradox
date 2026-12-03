/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { GetCurrentTrialsWeek } from "../../../shared/hunt-manifest";
import type { TrialsRunRecord } from "../persistence/mapping/domainTypes";

// [2026-10-23] The Trials leaderboards (pure rules). The hunt server reports a won trial with POST /trials/leaderboards (the game's
// UArenaGameModeComponent::SubmitLeaderboardsInfo): {difficulty, completion_time (elapsed ms, lower is better), objectives_completed,
// trial_id, session_id, party_members: [{phx_account_id, platform_name, weapon, player_role_id, platform}]}. The client reads the boards:
// /all ({world, guild} x {solo by weapon, group}), /solo, /group, and its own best run (/solo/individual, /group/individual).
//
// The board's key is the hunt's weekly matchmaker row (Arena_MatchmakerHunt_<Easy|Hard|Elite>_NNN). The game's own trial id is that row
// with its digits replaced by a four-digit week count (`%s%04d`, weeks since the schedule row started), and the runtime restarts the row
// when a server starts, so that number does not tell the weeks apart: a query in that form reads the row of the week running now.

/** Trials take at most four players (the arena matchmaker rows' MaxPlayers). */
export const TRIALS_MAX_PARTY = 4;
/** Longest run accepted, in ms (a trial's own timer is far shorter). */
export const TRIALS_MAX_COMPLETION_MS = 2 * 60 * 60 * 1000;
export const TRIALS_PAGE_SIZE_MAX = 100;

const ARENA_ROW = /^Arena_MatchmakerHunt_(?:Easy|Hard|Elite)_\d{3}$/;
const ARENA_FAMILY = /^(Arena_MatchmakerHunt_(?:Easy|Hard|Elite)_(?:New_)?)\d+$/;

/** The solo boards' weapon tabs, keyed as the game's /all answer is, by the game's EWeaponType. */
export const WEAPON_CATEGORIES: ReadonlyArray<{ key: string; weapon?: number }> = [
    { key: "all" },
    { key: "sword", weapon: 3 },        // WeaponType_EBLADE
    { key: "hammer", weapon: 1 },       // WeaponType_IHAMMER
    { key: "axe", weapon: 2 },          // WeaponType_GAXE
    { key: "chainblades", weapon: 4 },  // WeaponType_CBLADES
    { key: "pike", weapon: 5 },         // WeaponType_MSPEAR
    { key: "repeaters", weapon: 6 },    // WeaponType_DP
    { key: "strikers", weapon: 7 }      // WeaponType_AC
];

export interface TrialsRunMember {
    accountId: string;
    weapon: number;
    playerRoleId: string;
}

export interface TrialsRunReport {
    difficulty: number;
    completionMs: number;
    objectivesCompleted: number;
    trialId: string;
    sessionId: string;
    members: TrialsRunMember[];
}

function SmallInt(value: unknown, min: number, max: number): number | undefined {
    const Parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
    return Number.isSafeInteger(Parsed) && Parsed >= min && Parsed <= max ? Parsed : undefined;
}

function ShortText(value: unknown, max: number): string | undefined {
    return typeof value === "string" && value.length <= max ? value : undefined;
}

/** The hunt server's report, or undefined when a field is missing or out of range (a player at most once). */
export function ReadTrialsRunBody(body: unknown): TrialsRunReport | undefined {
    if (body == undefined || typeof body !== "object" || Array.isArray(body)) return undefined;
    const Body = body as Record<string, unknown>;
    const Difficulty = SmallInt(Body.difficulty, 0, 9);
    const CompletionMs = SmallInt(Body.completion_time, 1, TRIALS_MAX_COMPLETION_MS);
    const Objectives = SmallInt(Body.objectives_completed ?? 0, 0, 99);
    const TrialId = ShortText(Body.trial_id, 128);
    const SessionId = ShortText(Body.session_id ?? "", 256);
    if (Difficulty === undefined || CompletionMs === undefined || Objectives === undefined || !TrialId || SessionId === undefined) {
        return undefined;
    }
    if (!Array.isArray(Body.party_members) || Body.party_members.length < 1 || Body.party_members.length > TRIALS_MAX_PARTY) return undefined;
    const Members: TrialsRunMember[] = [];
    for (const Raw of Body.party_members) {
        if (Raw == undefined || typeof Raw !== "object") return undefined;
        const Member = Raw as Record<string, unknown>;
        const AccountId = ShortText(Member.phx_account_id, 64)?.trim();
        if (!AccountId || Members.some((existing) => existing.accountId === AccountId)) return undefined;
        Members.push({ accountId: AccountId, weapon: SmallInt(Member.weapon, 0, 99) ?? 0, playerRoleId: ShortText(Member.player_role_id, 64) ?? "" });
    }
    return { difficulty: Difficulty, completionMs: CompletionMs, objectivesCompleted: Objectives, trialId: TrialId, sessionId: SessionId,
        members: Members };
}

/** Whether a matchmaker row is a weekly Trials row. */
export function IsTrialsRow(matchmakerHuntId: unknown): matchmakerHuntId is string {
    return typeof matchmakerHuntId === "string" && ARENA_ROW.test(matchmakerHuntId);
}

/** An arena id without its trailing number ("Arena_MatchmakerHunt_Elite_"), or undefined for another id. */
export function TrialsFamilyOf(id: string): string | undefined {
    return ARENA_FAMILY.exec(id)?.[1];
}

/**
 * The weekly row a client's trial id names: a row id is itself; the game's form (any other number) is the row of the week running now
 * (GetCurrentTrialsWeek, the rotation the hunt manifest and the runtime use). Undefined for anything else.
 */
export function ResolveTrialRow(trialId: unknown, nowMs: number, rotationMinutes: number): string | undefined {
    if (typeof trialId !== "string") return undefined;
    if (ARENA_ROW.test(trialId)) return trialId;
    const Family = TrialsFamilyOf(trialId);
    if (Family === undefined) return undefined;
    return `${Family.replace(/New_$/, "")}${GetCurrentTrialsWeek(nowMs, rotationMinutes)}`;
}

/** The order of runs: fastest first, then more objectives, then the earlier run. */
function CompareRuns(a: TrialsRunRecord, b: TrialsRunRecord): number {
    return a.completionMs - b.completionMs || b.objectivesCompleted - a.objectivesCompleted || a.at.localeCompare(b.at);
}

/** The solo board: each player's best solo run, ranked (rank 1 = fastest). `weapon` keeps one weapon's tab. */
export function SoloBoard(rows: readonly TrialsRunRecord[], weapon?: number): TrialsRunRecord[] {
    const Best = new Map<string, TrialsRunRecord>();
    for (const Row of rows) {
        if (Row.partySize !== 1 || (weapon !== undefined && Row.weapon !== weapon)) continue;
        const Current = Best.get(Row.userId);
        if (Current === undefined || CompareRuns(Row, Current) < 0) Best.set(Row.userId, Row);
    }
    return [...Best.values()].sort(CompareRuns);
}

export interface TrialsGroupRun {
    runKey: string;
    /** The run's rows, one per player still on record. */
    members: TrialsRunRecord[];
}

/** The group board: runs of two or more players, each team (the same players) with its best run only, ranked. */
export function GroupBoard(rows: readonly TrialsRunRecord[]): TrialsGroupRun[] {
    const Runs = new Map<string, TrialsRunRecord[]>();
    for (const Row of rows) {
        if (Row.partySize < 2) continue;
        const Members = Runs.get(Row.runKey);
        if (Members === undefined) Runs.set(Row.runKey, [Row]);
        else Members.push(Row);
    }
    const BestOfTeam = new Map<string, TrialsGroupRun>();
    for (const [RunKey, Members] of Runs) {
        const Team = Members.map((member) => member.userId).sort().join("|");
        const Current = BestOfTeam.get(Team);
        if (Current === undefined || CompareRuns(Members[0]!, Current.members[0]!) < 0) BestOfTeam.set(Team, { runKey: RunKey, members: Members });
    }
    return [...BestOfTeam.values()].sort((a, b) => CompareRuns(a.members[0]!, b.members[0]!));
}

/** Display name of an account (undefined: no account any more). */
export type TrialsNameOf = (userId: string) => string | undefined;

function NameOrSlayer(nameOf: TrialsNameOf, userId: string): string {
    return nameOf(userId) ?? "Slayer";
}

/** One solo board entry (the shape of the captured /all world.solo entries and of /solo/individual). */
export function SoloEntry(row: TrialsRunRecord, rank: number, nameOf: TrialsNameOf): Record<string, unknown> {
    return {
        completion_time: row.completionMs,
        difficulty: row.difficulty,
        objectives_completed: row.objectivesCompleted,
        phx_account_id: row.userId,
        platform: "WIN",
        platform_name: NameOrSlayer(nameOf, row.userId),
        player_role_id: row.playerRoleId,
        rank,
        session_id: row.sessionId,
        trial_id: row.reportedTrialId,
        weapon: row.weapon
    };
}

/** One group board entry (the captured /all world.group entries). */
export function GroupEntry(run: TrialsGroupRun, rank: number, nameOf: TrialsNameOf): Record<string, unknown> {
    const First = run.members[0]!;
    return {
        completion_time: First.completionMs,
        entries: run.members.map((member) => ({
            phx_account_id: member.userId,
            platform: "WIN",
            platform_name: NameOrSlayer(nameOf, member.userId),
            player_role_id: member.playerRoleId,
            weapon: member.weapon
        })),
        objectives_completed: First.objectivesCompleted,
        rank,
        session_id: First.sessionId
    };
}

export interface TrialsPageRequest {
    page: number;
    pageSize: number;
}

/** The page the client asked for (page 0 first; at most TRIALS_PAGE_SIZE_MAX entries). */
export function ReadPageRequest(body: unknown): TrialsPageRequest {
    const Body = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    return {
        page: SmallInt(Body.page, 0, 100_000) ?? 0,
        pageSize: Math.max(1, SmallInt(Body.page_size, 1, TRIALS_PAGE_SIZE_MAX) ?? TRIALS_PAGE_SIZE_MAX)
    };
}

/** Ranked entries of one page: rank counts from the board's first entry. */
export function PageOf<T>(board: readonly T[], request: TrialsPageRequest, entry: (item: T, rank: number) => Record<string, unknown>):
    Record<string, unknown>[] {
    const Start = request.page * request.pageSize;
    return board.slice(Start, Start + request.pageSize).map((item, index) => entry(item, Start + index + 1));
}
