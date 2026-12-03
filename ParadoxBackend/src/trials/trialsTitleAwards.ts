/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { GetCurrentTrialsWeek } from "../../../shared/hunt-manifest";
import { logger } from "../logger";
import type { PackDeliveryLine, PackDeliveryRecord } from "../persistence/contracts/PackDeliveryRepository";
import type { TrialsRunRecord } from "../persistence/mapping/domainTypes";
import { SoloBoard, WEAPON_CATEGORIES } from "./trialsBoards";

// [2026-10-30] The game's Trials titles were handed out by the live service when a week
// ended; nothing here did, so a week's winners got nothing. When a Trials week has ended, each counted difficulty's solo board of that week
// pays: the top 5 overall "The Dauntless", the top 100 overall "Trials Champion", the top 100 of each weapon's tab that weapon's champion
// title. One pack delivery per player and week (id trials:<week>:<account>), so a repeated pass or a restart never pays twice; a player
// out of the game is paid at once, one in the game at the next Play. A title already held is not given again (the pack rules).

export const TRIALS_TITLE_TOP5 = "TITLE_TRIALS_01";
export const TRIALS_TITLE_TOP100 = "TITLE_TRIALS_00";
export const TRIALS_TOP5 = 5;
export const TRIALS_TOP100 = 100;

/** The weapon champion titles by the game's EWeaponType (WEAPON_CATEGORIES' numbers). */
export const TRIALS_WEAPON_TITLES: Readonly<Record<number, string>> = {
    1: "TITLE_TRIALS_IHAMMER_01",
    2: "TITLE_TRIALS_GAXE_01",
    3: "TITLE_TRIALS_EBLADE_01",
    4: "TITLE_TRIALS_CBLADES_01",
    5: "TITLE_TRIALS_MSPEAR_01",
    6: "TITLE_TRIALS_DP_01",
    7: "TITLE_TRIALS_AC_01"
};

/** The titles' names as the game shows them (the delivery lines' labels). */
export const TRIALS_TITLE_NAMES: Readonly<Record<string, string>> = {
    TITLE_TRIALS_01: "The Dauntless",
    TITLE_TRIALS_00: "Trials Champion",
    TITLE_TRIALS_IHAMMER_01: "Hammer Champion",
    TITLE_TRIALS_GAXE_01: "Axe Champion",
    TITLE_TRIALS_EBLADE_01: "Sword Champion",
    TITLE_TRIALS_CBLADES_01: "Chain Blades Champion",
    TITLE_TRIALS_MSPEAR_01: "War Pike Champion",
    TITLE_TRIALS_DP_01: "Repeaters Champion",
    TITLE_TRIALS_AC_01: "Strikers Champion"
};

/** The difficulties whose boards pay titles unless TRIALS_TITLE_DIFFICULTIES says otherwise (Easy would make the titles cheap). */
export const DEFAULT_TRIALS_TITLE_DIFFICULTIES: readonly string[] = ["Hard", "Elite"];
const DIFFICULTIES = new Set(["Easy", "Hard", "Elite"]);

/** TRIALS_TITLE_DIFFICULTIES (comma list of Easy, Hard, Elite; "off" = none); an invalid value warns and keeps the default. */
export function ParseTrialsTitleDifficulties(value: string | undefined): string[] {
    if (value === undefined || value.trim() === "") return [...DEFAULT_TRIALS_TITLE_DIFFICULTIES];
    if (value.trim().toLowerCase() === "off") return [];
    const Parts = value.split(",").map((part) => part.trim()).filter((part) => part !== "");
    const Named = Parts.map((part) => [...DIFFICULTIES].find((name) => name.toLowerCase() === part.toLowerCase()));
    if (Parts.length === 0 || Named.some((name) => name === undefined)) {
        logger.warn(`[TrialsTitles] invalid TRIALS_TITLE_DIFFICULTIES='${value}'; using ${DEFAULT_TRIALS_TITLE_DIFFICULTIES.join(",")}`);
        return [...DEFAULT_TRIALS_TITLE_DIFFICULTIES];
    }
    return [...new Set(Named as string[])];
}

/** A run reported this long after its week ended still counts (a hunt started before the end; runs last at most 2 h). */
export const TRIALS_AWARD_GRACE_MS = 2 * 60 * 60 * 1000;
/** How many ended weeks each pass looks at (the newest first): a pass missed while the server was down is made up. */
export const TRIALS_AWARD_WEEKS_BACK = 2;

export interface TrialsWeek {
    /** The rotation bucket (weeks since the epoch with the default rotation). */
    bucket: number;
    startMs: number;
    endMs: number;
    /** The weekly row number of that bucket ("001".."181"). */
    row: string;
}

export function TrialsWeekOf(bucket: number, rotationMinutes: number): TrialsWeek {
    const Length = rotationMinutes * 60_000;
    const StartMs = bucket * Length;
    return { bucket, startMs: StartMs, endMs: StartMs + Length, row: GetCurrentTrialsWeek(StartMs, rotationMinutes) };
}

/** The ended weeks whose runs are all in (past the grace), newest first, at most `count`. */
export function EndedTrialsWeeks(nowMs: number, rotationMinutes: number, count = TRIALS_AWARD_WEEKS_BACK): TrialsWeek[] {
    const Length = rotationMinutes * 60_000;
    const Out: TrialsWeek[] = [];
    for (let Bucket = Math.floor(nowMs / Length) - 1; Out.length < count && Bucket >= 0; Bucket -= 1) {
        const Week = TrialsWeekOf(Bucket, rotationMinutes);
        if (nowMs >= Week.endMs + TRIALS_AWARD_GRACE_MS) Out.push(Week);
    }
    return Out;
}

export interface TrialsTitleAward {
    userId: string;
    /** Title ids, each once. */
    titles: string[];
    /** Why, for the delivery's reason ("Hard: 1st overall, 1st Repeaters"). */
    places: string[];
}

function Ordinal(rank: number): string {
    const Tens = rank % 100;
    const Suffix = Tens >= 11 && Tens <= 13 ? "th" : ["th", "st", "nd", "rd"][rank % 10] ?? "th";
    return `${rank}${Suffix}`;
}

/**
 * The titles a week's runs earn (pure). `runsByDifficulty` holds each counted difficulty's records of that week's row; only runs reported
 * inside the week (plus the grace) count, so a row reused 181 weeks later does not pay the old runs again.
 */
export function TrialsWeekAwards(runsByDifficulty: ReadonlyMap<string, readonly TrialsRunRecord[]>, week: TrialsWeek): TrialsTitleAward[] {
    const Awards = new Map<string, { titles: Set<string>; places: string[] }>();
    const Give = (userId: string, title: string, place: string) => {
        const Entry = Awards.get(userId) ?? Awards.set(userId, { titles: new Set(), places: [] }).get(userId)!;
        Entry.titles.add(title);
        Entry.places.push(place);
    };
    for (const [Difficulty, Runs] of runsByDifficulty) {
        const InWeek = Runs.filter((run) => {
            const At = Date.parse(run.at);
            return Number.isFinite(At) && At >= week.startMs && At < week.endMs + TRIALS_AWARD_GRACE_MS;
        });
        SoloBoard(InWeek).slice(0, TRIALS_TOP100).forEach((run, index) => {
            const Rank = index + 1;
            Give(run.userId, Rank <= TRIALS_TOP5 ? TRIALS_TITLE_TOP5 : TRIALS_TITLE_TOP100, `${Difficulty}: ${Ordinal(Rank)} overall`);
            if (Rank <= TRIALS_TOP5) Awards.get(run.userId)!.titles.add(TRIALS_TITLE_TOP100);
        });
        for (const Category of WEAPON_CATEGORIES) {
            if (Category.weapon === undefined) continue;
            const Title = TRIALS_WEAPON_TITLES[Category.weapon];
            if (Title === undefined) continue;
            SoloBoard(InWeek, Category.weapon).slice(0, TRIALS_TOP100).forEach((run, index) => {
                Give(run.userId, Title, `${Difficulty}: ${Ordinal(index + 1)} ${TRIALS_TITLE_NAMES[Title]!.replace(/ Champion$/, "")}`);
            });
        }
    }
    return [...Awards].map(([userId, entry]) => ({ userId, titles: [...entry.titles].sort(), places: entry.places }))
        .sort((a, b) => a.userId.localeCompare(b.userId));
}

export interface TrialsTitleAwardDeps {
    now(): number;
    rotationMinutes(): number;
    difficulties(): string[];
    listTrial(trialRow: string, limit: number): Promise<TrialsRunRecord[]>;
    /** Queues the delivery once per id (pack deliveries); `queued` false when it existed. */
    queue(input: { userId: string; deliveryId: string; runId: string; name: string; lines: PackDeliveryLine[]; reason: string }):
        Promise<{ delivery: PackDeliveryRecord; queued: boolean }>;
    /** Pays the account's pending deliveries now (only called for a player out of the game). */
    deliverNow(userId: string): Promise<void>;
    isOnline(userId: string): boolean;
}

/** Records read per row: every run of a week (the boards read the same number). */
export const TRIALS_AWARD_SCAN = 5000;

export interface TrialsAwardPassResult {
    weeks: number;
    players: number;
    queued: number;
    alreadyQueued: number;
}

export class TrialsTitleAwards {
    /** Weeks this process has paid (a restart looks again; the delivery ids keep it from paying twice). */
    private readonly done = new Set<number>();
    private running = false;

    constructor(private readonly deps: TrialsTitleAwardDeps) {}

    /** Pays every ended week not paid yet by this process. Never throws. */
    async pass(): Promise<TrialsAwardPassResult> {
        const Result: TrialsAwardPassResult = { weeks: 0, players: 0, queued: 0, alreadyQueued: 0 };
        if (this.running) return Result;
        this.running = true;
        try {
            const Difficulties = this.deps.difficulties();
            if (Difficulties.length === 0) return Result;
            for (const Week of EndedTrialsWeeks(this.deps.now(), this.deps.rotationMinutes())) {
                if (this.done.has(Week.bucket)) continue;
                const Outcome = await this.payWeek(Week, Difficulties);
                this.done.add(Week.bucket);
                Result.weeks += 1;
                Result.players += Outcome.players;
                Result.queued += Outcome.queued;
                Result.alreadyQueued += Outcome.alreadyQueued;
            }
        } catch (error) {
            logger.error(`[TrialsTitles] pass failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            this.running = false;
        }
        return Result;
    }

    private async payWeek(week: TrialsWeek, difficulties: string[]): Promise<{ players: number; queued: number; alreadyQueued: number }> {
        const Runs = new Map<string, TrialsRunRecord[]>();
        for (const Difficulty of difficulties) {
            Runs.set(Difficulty, await this.deps.listTrial(`Arena_MatchmakerHunt_${Difficulty}_${week.row}`, TRIALS_AWARD_SCAN));
        }
        const Awards = TrialsWeekAwards(Runs, week);
        const WeekStart = new Date(week.startMs).toISOString().slice(0, 10);
        let Queued = 0;
        let Already = 0;
        for (const Award of Awards) {
            try {
                const { delivery, queued } = await this.deps.queue({
                    userId: Award.userId,
                    deliveryId: `trials:${week.bucket}:${Award.userId}`,
                    runId: `trials:${week.bucket}`,
                    // The player's line names it: "Trials title reward, week of 2026-10-29 has been added to your account." (40 characters max)
                    name: `Trials title reward, week of ${WeekStart}`,
                    lines: Award.titles.map((title) => ({ catalogId: title, amount: 1, name: TRIALS_TITLE_NAMES[title] ?? title })),
                    reason: `Trials week of ${WeekStart} (row ${week.row}): ${Award.places.join(", ")}`.slice(0, 500)
                });
                if (queued) Queued += 1;
                else Already += 1;
                if (delivery.status === "pending" && !this.deps.isOnline(Award.userId)) await this.deps.deliverNow(Award.userId);
                if (queued) {
                    logger.info(`[TrialsTitles] week=${WeekStart} row=${week.row} user=${Award.userId} titles=${Award.titles.join(",")}`
                        + ` places=[${Award.places.join("; ")}]`);
                }
            } catch (error) {
                logger.error(`[TrialsTitles] week=${WeekStart} user=${Award.userId} not queued: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        logger.info(`[TrialsTitles] week of ${WeekStart} (row ${week.row}, ${difficulties.join("+")}): ${Awards.length} player(s), ${Queued} queued,`
            + ` ${Already} already queued`);
        return { players: Awards.length, queued: Queued, alreadyQueued: Already };
    }
}

/** The first pass this long after start, then one every interval. */
export const TRIALS_AWARD_FIRST_MS = 90_000;
export const TRIALS_AWARD_INTERVAL_MS = 30 * 60_000;

/** Starts the passes; returns the stop function. */
export function StartTrialsTitleAwards(awards: TrialsTitleAwards, firstMs = TRIALS_AWARD_FIRST_MS, intervalMs = TRIALS_AWARD_INTERVAL_MS): () => void {
    let Interval: NodeJS.Timeout | undefined;
    const First = setTimeout(() => {
        void awards.pass();
        Interval = setInterval(() => void awards.pass(), intervalMs);
        Interval.unref?.();
    }, firstMs);
    First.unref?.();
    return () => {
        clearTimeout(First);
        if (Interval !== undefined) clearInterval(Interval);
    };
}
