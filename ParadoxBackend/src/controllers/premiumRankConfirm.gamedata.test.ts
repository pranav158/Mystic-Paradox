/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

/*
 * [2026-10-29] The premium rank confirm (ConfirmPremiumProgressionRank, controllers/progression.ts): the "premium" kind of the game's
 * .../{rank}/confirm/{kind}, sent after a Hunt Pass claim pays premium ranks. The curves and the pass come from
 * game-data/progression_config.json (a .gamedata test); the track and entitlement repositories are in memory.
 */

const Quiet = () => undefined;
const LoggerStub = { level: "silent", trace: Quiet, debug: Quiet, info: Quiet, warn: Quiet, error: Quiet, fatal: Quiet, child: () => ({}) };
require.cache[require.resolve("../logger")] = {
    id: require.resolve("../logger"), filename: require.resolve("../logger"), loaded: true,
    exports: { logger: LoggerStub, ApplyDiagnosticsLogProfile: Quiet }, children: [], paths: [],
} as unknown as NodeJS.Module;

type Row = { userId: string; progressionId: string; progress: number; confirmedFremiumRank: number; confirmedPremiumRank: number };
const Tracks = new Map<string, Row>();
const Held = new Map<string, string[]>();
const Key = (userId: string, progressionId: string) => `${userId}|${progressionId}`;
function Row(userId: string, progressionId: string): Row {
    const Existing = Tracks.get(Key(userId, progressionId));
    if (Existing !== undefined) return Existing;
    const Created: Row = { userId, progressionId, progress: 0, confirmedFremiumRank: 0, confirmedPremiumRank: 0 };
    Tracks.set(Key(userId, progressionId), Created);
    return Created;
}

const Repos = {
    progressionTracks: {
        get: async (userId: string, progressionId: string) => Tracks.get(Key(userId, progressionId)),
        setConfirmedFremiumRank: async (userId: string, progressionId: string, rank: number) => {
            const Current = Row(userId, progressionId);
            Current.confirmedFremiumRank = Math.max(Current.confirmedFremiumRank, rank);
            return Current;
        },
        setConfirmedPremiumRank: async (userId: string, progressionId: string, rank: number) => {
            const Current = Row(userId, progressionId);
            Current.confirmedPremiumRank = Math.max(Current.confirmedPremiumRank, rank);
            return Current;
        },
    },
    entitlements: {
        findByUserId: async (userId: string) => {
            const Names = Held.get(userId);
            return Names === undefined ? undefined : { userId, entitlements: Names.map((name) => ({ name, duration: 0, activatedDate: null })) };
        },
    },
};

let Progression: typeof import("./progression");
let Persistence: typeof import("../persistence");

before(() => {
    Progression = require("./progression");
    Persistence = require("../persistence");
    Persistence.UsePersistenceForTest({ repos: Repos as unknown as import("../persistence").RepositoryProvider, uow: {} as never });
});

after(() => {
    Persistence.UsePersistenceForTest(undefined);
});

const USER = "account-premium-1";
const PASS_TRACK = "season43";
const PASS = "season43_premium";

function Seed(progressionId: string, progress: number, confirmed = 0): void {
    Tracks.set(Key(USER, progressionId), { userId: USER, progressionId, progress, confirmedFremiumRank: confirmed, confirmedPremiumRank: 0 });
}

function Reset(): void {
    Tracks.clear();
    Held.clear();
}

test("season43 is the pass track: its premium ranks are gated by season43_premium", () => {
    assert.equal(Progression.GetTrackCurve(PASS_TRACK)?.premiumGate, PASS);
    assert.equal(Progression.GetTrackCurve("ExperienceTrack_Weapon_Sword")?.premiumGate, undefined);
});

test("with the pass, a premium confirm raises confirmedPremiumRank only", async () => {
    Reset();
    Seed(PASS_TRACK, 2100, 6);
    Held.set(USER, [PASS]);
    const Result = await Progression.ConfirmPremiumProgressionRank(USER, PASS_TRACK, 21);
    assert.equal(Result.ok, true);
    assert.equal(Tracks.get(Key(USER, PASS_TRACK))?.confirmedPremiumRank, 21);
    assert.equal(Tracks.get(Key(USER, PASS_TRACK))?.confirmedFremiumRank, 6, "the public rank is left as it was");
    assert.equal(Tracks.get(Key(USER, PASS_TRACK))?.progress, 2100);
});

test("without the pass the premium confirm is refused and changes nothing", async () => {
    Reset();
    Seed(PASS_TRACK, 2100, 6);
    Held.set(USER, ["ent_boost_vip"]);
    assert.deepEqual(await Progression.ConfirmPremiumProgressionRank(USER, PASS_TRACK, 21), { ok: false, reason: "no_premium_pass" });
    assert.equal(Tracks.get(Key(USER, PASS_TRACK))?.confirmedPremiumRank, 0);
});

test("a track without premium ranks is refused (no_premium_track)", async () => {
    Reset();
    Seed("ExperienceTrack_Weapon_Sword", 5000);
    Held.set(USER, [PASS]);
    assert.deepEqual(await Progression.ConfirmPremiumProgressionRank(USER, "ExperienceTrack_Weapon_Sword", 2), { ok: false, reason: "no_premium_track" });
});

test("the shared checks still hold: unknown track, rank out of range, XP short", async () => {
    Reset();
    Seed(PASS_TRACK, 2100, 6);
    Held.set(USER, [PASS]);
    assert.deepEqual(await Progression.ConfirmPremiumProgressionRank(USER, "no_such_track", 1), { ok: false, reason: "unknown_track" });
    assert.deepEqual(await Progression.ConfirmPremiumProgressionRank(USER, PASS_TRACK, 100_000_000), { ok: false, reason: "rank_out_of_range" });
    assert.deepEqual(await Progression.ConfirmPremiumProgressionRank(USER, PASS_TRACK, 22), { ok: false, reason: "insufficient_xp" });
    assert.equal(Tracks.get(Key(USER, PASS_TRACK))?.confirmedPremiumRank, 0);
});

test("a stale premium confirm never lowers the stored rank", async () => {
    Reset();
    Seed(PASS_TRACK, 2100, 6);
    Held.set(USER, [PASS]);
    await Progression.ConfirmPremiumProgressionRank(USER, PASS_TRACK, 21);
    const Stale = await Progression.ConfirmPremiumProgressionRank(USER, PASS_TRACK, 10);
    assert.equal(Stale.ok, true);
    assert.equal(Tracks.get(Key(USER, PASS_TRACK))?.confirmedPremiumRank, 21);
});

test("the public confirm is unchanged and never touches the premium rank", async () => {
    Reset();
    Seed(PASS_TRACK, 2100, 6);
    const Result = await Progression.ConfirmPublicProgressionRank(USER, PASS_TRACK, 21);
    assert.equal(Result.ok, true);
    assert.equal(Tracks.get(Key(USER, PASS_TRACK))?.confirmedFremiumRank, 21);
    assert.equal(Tracks.get(Key(USER, PASS_TRACK))?.confirmedPremiumRank, 0);
});
