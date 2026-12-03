/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test, { after, afterEach } from "node:test";
import { AcceptGuildInvite, CreateGuild, SendGuildInvite } from "../controllers/guild";
import {
    CheckGauntletJoin, ClaimGauntletGuildRewards, GauntletGuildRewardLevel, GauntletLeaderboard, GauntletLevelAccess, GauntletSeasonNow,
    GuildLevelNow, RecordGauntletRun, UseGauntletDepsForTest
} from "../controllers/gauntlet";
import { UsePersistenceForTest } from "../persistence";
import type { GauntletProgressRecord } from "../persistence/mapping/domainTypes";
import { OpenTestRealm } from "../persistence/sqlite/testSupport";
import { Tables } from "../persistence/sqlite/tables";
import { CombineGauntletLevel, GauntletSeasonSettings, UseGauntletSeasonSettingsForTest } from "./gauntletSeason";
import { GuildLevelOf, NewGauntletProgress } from "./gauntletProgress";

// [2026-11-07] The original Gauntlet guild rules, against the real guild store (a SQLite realm here):
// playing needs no guild; a level counts for the whole guild once 3 members completed it (the guild's level), and every member may
// start up to the level after it; the leaderboard lists guilds only; each guild milestone (every 5th guild level) gives each member one
// Crest, claimed once with "Claim rewards".

const SETTINGS: GauntletSeasonSettings = {
    anchor: "2026-10-15T17:00:00.000Z",
    seasonWeeks: 8,
    lastChanceWeeks: 2,
    tables: [{ tableNumber: 3, finalLevel: 100 }],
    crest: { catalogId: "CURRENCY_GAUNTLET_COIN", fadedCatalogId: "CURRENCY_GAUNTLET_COIN_FADED", quantity: 1, everyLevels: 5 }
};
const NOW = Date.parse(SETTINGS.anchor) + 7 * 24 * 60 * 60 * 1000;
const LEVEL = (level: number) => CombineGauntletLevel(3, level);
const SAVED_MODE = process.env.MYSTICPARADOX_GAUNTLET;

const Realm = OpenTestRealm("gauntlet-guild");
UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
after(async () => {
    UsePersistenceForTest(undefined);
    await Realm.cleanup();
});
afterEach(() => {
    UseGauntletDepsForTest(undefined);
    UseGauntletSeasonSettingsForTest(undefined);
    if (SAVED_MODE === undefined) delete process.env.MYSTICPARADOX_GAUNTLET;
    else process.env.MYSTICPARADOX_GAUNTLET = SAVED_MODE;
});

interface World { records: Map<string, GauntletProgressRecord>; moves: string[]; coins: Map<string, number> }

/** Progress and currency in memory; the guild question goes to the real guild store. */
function Install(): World {
    const World: World = { records: new Map(), moves: [], coins: new Map() };
    process.env.MYSTICPARADOX_GAUNTLET = "on";
    UseGauntletSeasonSettingsForTest(SETTINGS);
    UseGauntletDepsForTest({
        now: () => NOW,
        settings: () => SETTINGS,
        getRecord: async (userId, seasonId) => World.records.get(`${userId}::${seasonId}`),
        saveRecord: async (record) => {
            World.records.set(`${record.userId}::${record.seasonId}`, record);
            return record;
        },
        listSeason: async (seasonId) => [...World.records.values()].filter((record) => record.seasonId === seasonId && record.highestLevel > 0)
            .sort((a, b) => b.highestLevel - a.highestLevel || b.bestRemainingSec - a.bestRemainingSec || a.bestAt.localeCompare(b.bestAt)),
        hasGauntletUnlock: async () => true,
        displayName: async (userId) => userId,
        balance: async () => 0,
        moveCurrency: async (userId, transactionId, catalogId, delta) => {
            if (World.moves.includes(transactionId)) return true;
            World.moves.push(transactionId);
            World.coins.set(userId, (World.coins.get(userId) ?? 0) + delta);
            return true;
        }
    });
    return World;
}

async function Accounts(...ids: string[]): Promise<void> {
    await Realm.db.write(undefined, (c) => {
        for (const Id of ids) Tables.accounts.insertIfAbsent(c, Id, { userId: Id, name: Id });
    });
}

async function Guild(leader: string, name: string, nameplate: string, ...members: string[]): Promise<void> {
    await CreateGuild(leader, name, nameplate);
    for (const Member of members) await AcceptGuildInvite(Member, String((await SendGuildInvite(leader, Member)).id));
}

/** Completes levels 1..`upTo` for `players` (one run per level, all players together). */
async function Clear(players: string[], upTo: number, remainingSec = 60, key = "k"): Promise<void> {
    for (let level = 1; level <= upTo; level++) {
        await RecordGauntletRun({ players, level, remainingSec, runKey: `${key}-${players.join("+")}-${level}` });
    }
}

test("no guild is needed: a player in no guild and a mixed party may play", async () => {
    await Accounts("solo-1", "g1-lead");
    await Guild("g1-lead", "Wanderers", "WND");
    Install();
    const Season = GauntletSeasonNow()!;
    assert.equal((await CheckGauntletJoin(LEVEL(1), ["solo-1"])).ok, true);
    assert.equal((await CheckGauntletJoin(LEVEL(1), ["solo-1", "g1-lead"])).ok, true);
    assert.equal(await GauntletLevelAccess(Season.gauntletId, ["solo-1"]), 1);
    assert.deepEqual(await CheckGauntletJoin(LEVEL(2), ["solo-1"]), { ok: false, reason: "GAUNTLET_LEVEL_LOCKED" });
});

test("a level counts for the whole guild once 3 members completed it; every member may start up to the level after it", async () => {
    await Accounts("b-lead", "b-2", "b-3", "b-new", "b-solo");
    await Guild("b-lead", "Blazers", "BLZ", "b-2", "b-3", "b-new");
    Install();
    const Season = GauntletSeasonNow()!;
    await Clear(["b-lead", "b-2"], 4);
    assert.equal(await GuildLevelNow("b-new"), 0, "two members are not enough");
    assert.equal(await GauntletLevelAccess(Season.gauntletId, ["b-new"]), 1);
    await Clear(["b-3"], 3);
    assert.equal(await GuildLevelNow("b-new"), 3, "levels 1-3 have three members each; level 4 only two");
    assert.equal(await GauntletLevelAccess(Season.gauntletId, ["b-new"]), 4, "a member with no runs may start the guild's next level");
    assert.equal((await CheckGauntletJoin(LEVEL(4), ["b-new"])).ok, true);
    assert.deepEqual(await CheckGauntletJoin(LEVEL(4), ["b-new", "b-solo"]), { ok: false, reason: "GAUNTLET_LEVEL_LOCKED" },
        "a party's access is still its lowest member's");
    assert.equal(await GauntletLevelAccess(Season.gauntletId, ["b-lead"]), 5, "a member's own progress still counts");
});

test("the leaderboard lists guilds only, each with its best member's level and time", async () => {
    await Accounts("l-a1", "l-a2", "l-b1", "l-solo");
    await Guild("l-a1", "Alphas", "ALP", "l-a2");
    await Guild("l-b1", "Betas", "BET");
    Install();
    const Season = GauntletSeasonNow()!;
    await Clear(["l-solo"], 6, 500, "s");
    await Clear(["l-a1"], 3, 40, "a1");
    await Clear(["l-a2"], 3, 90, "a2");
    await Clear(["l-b1"], 2, 300, "b1");
    assert.deepEqual(await GauntletLeaderboard(Season.gauntletId), [
        { guild_name: "Alphas", guild_nameplate: "ALP", level: 3, remaining_sec: 90 },
        { guild_name: "Betas", guild_nameplate: "BET", level: 2, remaining_sec: 300 }
    ]);
});

test("each guild milestone gives each member one Crest, claimed once; a player in no guild has none to claim", async () => {
    await Accounts("c-lead", "c-2", "c-3", "c-solo");
    await Guild("c-lead", "Crestors", "CRS", "c-2", "c-3");
    const World = Install();
    const Season = GauntletSeasonNow()!;
    await Clear(["c-lead", "c-2", "c-3"], 11);
    await Clear(["c-solo"], 11, 60, "solo");
    assert.equal(await GuildLevelNow("c-2"), 11);
    const PersonalCrests = World.coins.get("c-2") ?? 0;
    assert.equal(PersonalCrests, 3, "personal Crests at levels 1, 5 and 10 as before");

    const Claim = await ClaimGauntletGuildRewards("c-2", Season.gauntletId);
    assert.deepEqual(Claim, [
        { catalog_id: "CURRENCY_GAUNTLET_COIN", quantity: 1, type: "stacked" },
        { catalog_id: "CURRENCY_GAUNTLET_COIN", quantity: 1, type: "stacked" }
    ], "guild milestones 5 and 10");
    assert.equal(World.coins.get("c-2"), PersonalCrests + 2);
    assert.equal(await GauntletGuildRewardLevel(Season.gauntletId, "c-2"), 10);
    assert.deepEqual(await ClaimGauntletGuildRewards("c-2", Season.gauntletId), [], "a milestone is claimed once");
    assert.deepEqual(await ClaimGauntletGuildRewards("c-solo", Season.gauntletId), [], "no guild, no guild Crests");
    assert.deepEqual(await ClaimGauntletGuildRewards("c-3", "gauntlet-another-season"), [], "another season's id pays nothing");
    assert.equal((await ClaimGauntletGuildRewards("c-3", Season.gauntletId)).length, 2, "each member claims for themself");
});

test("GuildLevelOf counts each member once per level and needs the minimum number of members", () => {
    const Done = (id: string, ...levels: number[]): GauntletProgressRecord => ({ ...NewGauntletProgress(id, "s", "t"), levelsCompleted: levels });
    assert.equal(GuildLevelOf([Done("a", 1, 2, 3), Done("b", 1, 2), Done("c", 1, 2, 2)]), 2);
    assert.equal(GuildLevelOf([Done("a", 1), Done("b", 1), undefined]), 0);
    assert.equal(GuildLevelOf([Done("a", 7), Done("b", 7)], 2), 7);
});
