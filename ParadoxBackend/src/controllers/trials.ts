/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { ParseTrialsRotationMinutes } from "../../../shared/hunt-manifest";
import { logger } from "../logger";
import { GetRepositories } from "../persistence";
import type { TrialsRunRecord } from "../persistence/mapping/domainTypes";
import type { ExtensionHttpResponse, HostSessionFacts } from "../extensions/p2p";
import {
    GroupBoard, GroupEntry, IsTrialsRow, PageOf, ReadPageRequest, ReadTrialsRunBody, ResolveTrialRow, SoloBoard, SoloEntry,
    TrialsFamilyOf, TrialsGroupRun, TrialsNameOf, WEAPON_CATEGORIES
} from "../trials/trialsBoards";

// [2026-10-23] The Trials leaderboards: the hunt server's won-trial report (POST /trials/leaderboards) stored per player and run, and
// the boards the client reads (/all, /solo, /group, /solo/individual, /group/individual). Everything a route needs goes through TrialsDeps
// so the rules are tested without a database.

/** Records read for one week's board (fastest first): far more than a week of play. */
export const TRIALS_BOARD_SCAN = 5000;

export interface TrialsDeps {
    now(): number;
    rotationMinutes(): number;
    insertRun(record: TrialsRunRecord): Promise<boolean>;
    listTrial(trialRow: string, limit: number): Promise<TrialsRunRecord[]>;
    displayName(userId: string): Promise<string | undefined>;
    /** The members of the account's guild (undefined: no guild). */
    guildMembers(userId: string): Promise<string[] | undefined>;
}

const DefaultDeps: TrialsDeps = {
    now: () => Date.now(),
    rotationMinutes: () => ParseTrialsRotationMinutes(process.env.TRIALS_ROTATION_MINUTES, logger),
    insertRun: (record) => GetRepositories().trialsRuns.insertIfAbsent(record),
    listTrial: (trialRow, limit) => GetRepositories().trialsRuns.listTrial(trialRow, limit),
    displayName: async (userId) => (await GetRepositories().accounts.findByUserId(userId))?.name,
    guildMembers: async (userId) => (await GetRepositories().guilds.findByMember(userId))?.members.map((member) => member.accountId)
};

let Deps: TrialsDeps = DefaultDeps;

/** Tests: replace some dependencies; undefined restores the defaults. */
export function UseTrialsDepsForTest(partial: Partial<TrialsDeps> | undefined): void {
    Deps = partial === undefined ? DefaultDeps : { ...DefaultDeps, ...partial };
}

/** What POST /trials/leaderboards needs from its request (routes/system.ts), so the rules run without Express or a database. */
export interface TrialsRunRequest {
    isHost: boolean;
    isGameserver: boolean;
    /** The hosting runtime's session (P2P module), for a host. */
    session(): Promise<HostSessionFacts | undefined>;
    /** The TRIALS host write check for one player (undefined = allowed). */
    authorize(player: string): Promise<ExtensionHttpResponse | undefined>;
    tag(player: string, summary: Record<string, unknown>): Promise<void>;
}

export interface TrialsHttpAnswer {
    status: number;
    body: unknown;
}

const Ok = (payload: unknown): TrialsHttpAnswer => ({ status: 200, body: { code: null, message: "OK", payload } });

function Refusal(status: number, code: string, message: string): TrialsHttpAnswer {
    logger.warn(`[Trials] run refused ${code}: ${message}`);
    return { status, body: { code, message, payload: null } };
}

/** Slack on the run length against the hunt's age (clock steps, the time between the session record and the server's start). */
const RUN_LENGTH_SLACK_MS = 2 * 60 * 1000;

/**
 * POST /trials/leaderboards, the hunt server's won-trial report. A realm host may report only its own Trials hunt (a weekly arena row),
 * for a trial of that row's kind (Easy, Hard, Elite), only for players of that hunt, each a TRIALS host write (tagged), and no longer
 * than the hunt has existed; a gameserver key is trusted like a dedicated server. Each session counts once per player.
 */
export async function ProcessTrialsRunReport(body: unknown, request: TrialsRunRequest): Promise<TrialsHttpAnswer> {
    const Report = ReadTrialsRunBody(body);
    if (Report === undefined) {
        return Refusal(400, "TRIALS_RUN_INVALID", "The report has no difficulty, time, trial or party, or a value is out of range.");
    }
    let RunKey: string;
    let TrialRow: string;
    let HostAccountId: string | undefined;
    if (request.isHost) {
        const Facts = await request.session();
        if (Facts === undefined || Facts.isHub || !IsTrialsRow(Facts.matchmakerHuntId)) {
            return Refusal(403, "TRIALS_RUN_NOT_A_TRIALS_HUNT", "Only a Trials hunt's server reports a trial.");
        }
        // An arena id of another kind (Elite reported by a Hard hunt) is refused; an id in a form not seen yet is kept under the hunt's
        // own row and logged, so the first real reports are not lost while the game's form is confirmed.
        const ReportedFamily = TrialsFamilyOf(Report.trialId)?.replace(/New_$/, "");
        if (ReportedFamily !== undefined && ReportedFamily !== TrialsFamilyOf(Facts.matchmakerHuntId)) {
            return Refusal(403, "TRIALS_RUN_TRIAL_MISMATCH", `The hunt runs ${Facts.matchmakerHuntId}, the report says ${Report.trialId}.`);
        }
        if (ReportedFamily === undefined) {
            logger.info(`[Trials] trial id '${Report.trialId}' is not an arena id; stored under the hunt's row ${Facts.matchmakerHuntId}`);
        }
        if (!Report.members.every((member) => Facts.rosterAccountIds.includes(member.accountId))) {
            return Refusal(403, "TRIALS_RUN_NOT_A_MEMBER", "A reported player is not in this hunt.");
        }
        const AgeMs = Deps.now() - Date.parse(Facts.createdAt);
        if (Number.isFinite(AgeMs) && Report.completionMs > AgeMs + RUN_LENGTH_SLACK_MS) {
            return Refusal(403, "TRIALS_RUN_TOO_LONG", `A ${Report.completionMs} ms run in a hunt ${AgeMs} ms old.`);
        }
        for (const Member of Report.members) {
            const Denial = await request.authorize(Member.accountId);
            if (Denial !== undefined) return { status: Denial.status, body: Denial.body };
        }
        RunKey = `${Facts.sessionId}:${Facts.generation}`;
        TrialRow = Facts.matchmakerHuntId;
        HostAccountId = Facts.hostAccountId;
    } else if (request.isGameserver) {
        const Row = ResolveTrialRow(Report.trialId, Deps.now(), Deps.rotationMinutes());
        if (Row === undefined) return Refusal(400, "TRIALS_RUN_INVALID", `${Report.trialId} is not a trial.`);
        RunKey = `gameserver:${Report.sessionId || `${Report.trialId}:${Report.completionMs}`}`;
        TrialRow = Row;
    } else {
        return Refusal(403, "TRIALS_RUN_FORBIDDEN", "Only a hunt server reports a trial.");
    }
    const At = new Date(Deps.now()).toISOString();
    for (const Member of Report.members) {
        const Stored = await Deps.insertRun({
            runKey: RunKey, userId: Member.accountId, trialRow: TrialRow, reportedTrialId: Report.trialId, difficulty: Report.difficulty,
            completionMs: Report.completionMs, objectivesCompleted: Report.objectivesCompleted, weapon: Member.weapon,
            playerRoleId: Member.playerRoleId, partySize: Report.members.length, sessionId: Report.sessionId,
            ...(HostAccountId !== undefined ? { hostAccountId: HostAccountId } : {}), at: At
        });
        logger.info(`[Trials] run user=${Member.accountId} row=${TrialRow} trial=${Report.trialId} difficulty=${Report.difficulty}`
            + ` time=${Report.completionMs}ms objectives=${Report.objectivesCompleted} party=${Report.members.length}`
            + ` weapon=${Member.weapon} stored=${Stored}`);
        if (request.isHost) {
            await request.tag(Member.accountId, { trialRow: TrialRow, trialId: Report.trialId, difficulty: Report.difficulty,
                completionMs: Report.completionMs, objectivesCompleted: Report.objectivesCompleted, partySize: Report.members.length,
                stored: Stored });
        }
    }
    return Ok({});
}

/** The client's board request: which week, which difficulty, which page. */
interface BoardQuery {
    trialId: string;
    difficulty: number;
    trialRow: string | undefined;
    page: ReturnType<typeof ReadPageRequest>;
}

function ReadBoardQuery(body: unknown): BoardQuery {
    const Body = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const TrialId = typeof Body.trial_id === "string" ? Body.trial_id.slice(0, 128) : "";
    const Difficulty = Number.isSafeInteger(Number(Body.difficulty)) ? Number(Body.difficulty) : 1;
    return { trialId: TrialId, difficulty: Difficulty, trialRow: ResolveTrialRow(TrialId, Deps.now(), Deps.rotationMinutes()),
        page: ReadPageRequest(body) };
}

async function RowsOf(query: BoardQuery): Promise<TrialsRunRecord[]> {
    return query.trialRow === undefined ? [] : Deps.listTrial(query.trialRow, TRIALS_BOARD_SCAN);
}

/** Names of every account the given records mention (one lookup each). */
async function NamesOf(records: readonly TrialsRunRecord[]): Promise<TrialsNameOf> {
    const Names = new Map<string, string | undefined>();
    await Promise.all([...new Set(records.map((record) => record.userId))].map(async (userId) => {
        Names.set(userId, await Deps.displayName(userId));
    }));
    return (userId) => Names.get(userId);
}

function SoloTabs(rows: readonly TrialsRunRecord[], query: BoardQuery, nameOf: TrialsNameOf): Record<string, unknown> {
    const Tabs: Record<string, unknown> = {};
    for (const Category of WEAPON_CATEGORIES) {
        Tabs[Category.key] = { difficulty: query.difficulty,
            entries: PageOf(SoloBoard(rows, Category.weapon), query.page, (row, rank) => SoloEntry(row, rank, nameOf)) };
    }
    return Tabs;
}

function GroupPage(runs: readonly TrialsGroupRun[], query: BoardQuery, nameOf: TrialsNameOf): Record<string, unknown> {
    return { difficulty: query.difficulty, entries: PageOf(runs, query.page, (run, rank) => GroupEntry(run, rank, nameOf)) };
}

/** POST /trials/leaderboards/all: the world boards, and the asker's guild's boards ({} without a guild). */
export async function TrialsAllAnswer(body: unknown, askerId: string | undefined): Promise<TrialsHttpAnswer> {
    const Query = ReadBoardQuery(body);
    const Rows = await RowsOf(Query);
    const NameOf = await NamesOf(Rows);
    const Members = askerId === undefined ? undefined : await Deps.guildMembers(askerId);
    let Guild: Record<string, unknown> = {};
    if (Members !== undefined) {
        const InGuild = new Set(Members);
        const GuildRows = Rows.filter((row) => InGuild.has(row.userId));
        // A group run shows in the guild board when any guild member played it, with all its players.
        const GuildRuns = GroupBoard(Rows).filter((run) => run.members.some((member) => InGuild.has(member.userId)));
        Guild = { group: GroupPage(GuildRuns, Query, NameOf), solo: SoloTabs(GuildRows, Query, NameOf) };
    }
    logger.info(`[Trials] board all trial=${Query.trialId} row=${Query.trialRow ?? "-"} difficulty=${Query.difficulty} runs=${Rows.length}`
        + ` guild=${Members === undefined ? "none" : Members.length}`);
    return Ok({
        difficulty: Query.difficulty,
        guild: Guild,
        page: Query.page.page,
        page_size: Query.page.pageSize,
        trial_id: Query.trialId,
        world: { group: GroupPage(GroupBoard(Rows), Query, NameOf), solo: SoloTabs(Rows, Query, NameOf) }
    });
}

/** POST /trials/leaderboards/solo: one page of the solo board (all weapons). */
export async function TrialsSoloBoardAnswer(body: unknown): Promise<TrialsHttpAnswer> {
    const Query = ReadBoardQuery(body);
    const Rows = await RowsOf(Query);
    const NameOf = await NamesOf(Rows);
    return Ok({ difficulty: Query.difficulty, entries: PageOf(SoloBoard(Rows), Query.page, (row, rank) => SoloEntry(row, rank, NameOf)),
        page: Query.page.page, page_size: Query.page.pageSize, trial_id: Query.trialId });
}

/** POST /trials/leaderboards/group: one page of the group board. */
export async function TrialsGroupBoardAnswer(body: unknown): Promise<TrialsHttpAnswer> {
    const Query = ReadBoardQuery(body);
    const Rows = await RowsOf(Query);
    const NameOf = await NamesOf(Rows);
    return Ok({ difficulty: Query.difficulty, entries: PageOf(GroupBoard(Rows), Query.page, (run, rank) => GroupEntry(run, rank, NameOf)),
        page: Query.page.page, page_size: Query.page.pageSize, trial_id: Query.trialId });
}

/** The account a player-entry request is about: the body's phx_account_id, else the asker. */
function EntryAccount(body: unknown, askerId: string | undefined): string | undefined {
    const Named = (body as Record<string, unknown> | undefined)?.phx_account_id;
    return typeof Named === "string" && Named.length > 0 && Named.length <= 64 ? Named : askerId;
}

/** POST /trials/leaderboards/solo/individual: the player's best solo run of this week's trial with its rank, or {} without one. */
export async function TrialsSoloEntryAnswer(body: unknown, askerId: string | undefined): Promise<TrialsHttpAnswer> {
    const Query = ReadBoardQuery(body);
    const Account = EntryAccount(body, askerId);
    const Board = SoloBoard(await RowsOf(Query));
    const Index = Account === undefined ? -1 : Board.findIndex((row) => row.userId === Account);
    if (Index < 0) return Ok({});
    const NameOf = await NamesOf([Board[Index]!]);
    return Ok(SoloEntry(Board[Index]!, Index + 1, NameOf));
}

/** POST /trials/leaderboards/group/individual: the best group run the player was in, with its rank, or {} without one. */
export async function TrialsGroupEntryAnswer(body: unknown, askerId: string | undefined): Promise<TrialsHttpAnswer> {
    const Query = ReadBoardQuery(body);
    const Account = EntryAccount(body, askerId);
    const Board = GroupBoard(await RowsOf(Query));
    const Index = Account === undefined ? -1 : Board.findIndex((run) => run.members.some((member) => member.userId === Account));
    if (Index < 0) return Ok({});
    const NameOf = await NamesOf(Board[Index]!.members);
    return Ok({ ...GroupEntry(Board[Index]!, Index + 1, NameOf), difficulty: Query.difficulty, trial_id: Query.trialId });
}
