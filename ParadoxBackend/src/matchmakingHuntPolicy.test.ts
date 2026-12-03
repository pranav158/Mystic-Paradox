/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 *
 * Licensed under the GNU Affero General Public License v3.0.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import {
    GAUNTLET_DISABLED_REASON, GauntletEnabledFor, GauntletMatchmakingEnabled, GauntletModeOf, IsGauntletHuntId, RefusesGauntletRequest
} from "./matchmakingHuntPolicy";
import { UseGauntletDepsForTest } from "./controllers/gauntlet";
import { CombineGauntletLevel, UseGauntletSeasonSettingsForTest } from "./gauntlet/gauntletSeason";

// [2026-10-14] Gauntlet is refused on every route until MYSTICPARADOX_GAUNTLET=on (owner decision). The helper tests are pure; the
// dedicated-route tests run the shared matchmaker with the P2P module off (MYSTICPARADOX_P2P_MODULE=off: the public build's
// dedicated-only defaults), so no database is needed. The matchmaker reads MATCHMAKING_MODE when it loads, hence the dynamic import.

const MANAGED = ["MYSTICPARADOX_GAUNTLET", "MYSTICPARADOX_P2P_MODULE", "MATCHMAKING_MODE", "MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS"] as const;
const saved = new Map(MANAGED.map((name) => [name, process.env[name]]));

before(() => {
    process.env.MYSTICPARADOX_P2P_MODULE = "off";
    process.env.MATCHMAKING_MODE = "DEPLOYSERVER";
});

after(() => {
    UseGauntletDepsForTest(undefined);
    UseGauntletSeasonSettingsForTest(undefined);
    for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
});

test("[2026-10-21] Gauntlet is on by default: unset, empty or on enable it for everyone; off (false, 0, no) and testers do not", () => {
    for (const value of [undefined, "", "on", " ON ", "On", "true", "1", "yes"]) {
        assert.equal(GauntletMatchmakingEnabled({ MYSTICPARADOX_GAUNTLET: value }), true, `"${value}" enables it`);
    }
    for (const value of ["off", " OFF ", "false", "0", "no", "testers"]) {
        assert.equal(GauntletMatchmakingEnabled({ MYSTICPARADOX_GAUNTLET: value }), false, `"${value}" does not enable it for everyone`);
    }
});

test("[2026-10-18] the switch has three values; testers enables Gauntlet only for the test channel accounts", () => {
    assert.equal(GauntletModeOf({}), "on", "[2026-10-21] on by default");
    assert.equal(GauntletModeOf({ MYSTICPARADOX_GAUNTLET: "Off" }), "off");
    assert.equal(GauntletModeOf({ MYSTICPARADOX_GAUNTLET: " Testers " }), "testers");
    assert.equal(GauntletModeOf({ MYSTICPARADOX_GAUNTLET: "ON" }), "on");
    const Testers = { MYSTICPARADOX_GAUNTLET: "testers", MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS: "t1,t2" };
    assert.equal(GauntletEnabledFor("t1", Testers), true);
    assert.equal(GauntletEnabledFor("p9", Testers), false);
    assert.equal(GauntletEnabledFor("p9", { MYSTICPARADOX_GAUNTLET: "on" }), true);
    assert.equal(GauntletEnabledFor("t1", { MYSTICPARADOX_GAUNTLET: "off", MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS: "t1" }), false);
    assert.equal(GauntletMatchmakingEnabled(Testers), false, "testers is not on for everyone");
    assert.equal(RefusesGauntletRequest("CR19_PlayerHunt_Gauntlet", Testers, ["t1", "t2"]), false);
    assert.equal(RefusesGauntletRequest("CR19_PlayerHunt_Gauntlet", Testers, ["t1", "p9"]), true, "a party plays only if every member may");
    assert.equal(RefusesGauntletRequest("ShatteredIsles_IslandA", Testers, ["p9"]), false);
});

test("Gauntlet hunt ids are the ids that contain Gauntlet; no other hunt is a Gauntlet hunt", () => {
    for (const huntId of ["CR19_PlayerHunt_Gauntlet", "CR19_MatchmakerHunt_Gauntlet", "CR19_PlayerHunt_gauntlet_Extra"]) {
        assert.equal(IsGauntletHuntId(huntId), true, huntId);
    }
    for (const huntId of ["ShatteredIsles_IslandA", "CR19_PlayerHunt_Arena_Elite", "Trials_Island_01", "ShatteredIsles_ReturnToRamsgate", undefined]) {
        assert.equal(IsGauntletHuntId(huntId), false, String(huntId));
    }
});

test("RefusesGauntletRequest refuses a Gauntlet hunt while the switch is off and allows it with the switch on (the default)", () => {
    assert.equal(GAUNTLET_DISABLED_REASON, "GAUNTLET_DISABLED");
    assert.equal(RefusesGauntletRequest("CR19_PlayerHunt_Gauntlet", { MYSTICPARADOX_GAUNTLET: "off" }), true);
    assert.equal(RefusesGauntletRequest("CR19_PlayerHunt_Gauntlet", {}), false, "[2026-10-21] on by default");
    assert.equal(RefusesGauntletRequest("CR19_MatchmakerHunt_Gauntlet", { MYSTICPARADOX_GAUNTLET: "on" }), false);
    assert.equal(RefusesGauntletRequest("ShatteredIsles_IslandA", { MYSTICPARADOX_GAUNTLET: "off" }), false);
});

test("the dedicated route cancels a Gauntlet request with GAUNTLET_DISABLED for the requester and the whole party (switch off)", async () => {
    const { CheckAndUpdateQueueStatus, HandlePlayerMatchmaking } = await import("./controllers/matchmaking");
    process.env.MYSTICPARADOX_GAUNTLET = "off";

    assert.equal(await HandlePlayerMatchmaking("ISLAND", "", "CR19_PlayerHunt_Gauntlet", "core-solo-player"), true);
    const solo = await CheckAndUpdateQueueStatus("core-solo-player");
    assert.equal(solo?.Canceled, true);
    assert.equal(solo?.StatusReason, "GAUNTLET_DISABLED");
    assert.equal(solo?.Ready, false);
    assert.equal(solo?.HuntId, "CR19_PlayerHunt_Gauntlet");

    assert.equal(await HandlePlayerMatchmaking("ISLAND", "", "CR19_MatchmakerHunt_Gauntlet", "core-leader", "core-party",
        ["core-leader", "core-member"], 3), true);
    for (const playerId of ["core-leader", "core-member"]) {
        assert.equal((await CheckAndUpdateQueueStatus(playerId))?.StatusReason, "GAUNTLET_DISABLED", playerId);
    }
    delete process.env.MYSTICPARADOX_GAUNTLET;
});

// [2026-10-18] A Gauntlet join is checked for the whole party first (controllers/gauntlet.ts CheckGauntletJoin); the season and the
// players' records come from in-memory test dependencies here.
const TEST_SEASON = {
    anchor: "2026-10-15T17:00:00.000Z", seasonWeeks: 8, lastChanceWeeks: 2, tables: [{ tableNumber: 3, finalLevel: 100 }],
    crest: { catalogId: "CURRENCY_GAUNTLET_COIN", fadedCatalogId: "CURRENCY_GAUNTLET_COIN_FADED", quantity: 1, everyLevels: 5 }
};
function InstallGauntletWorld(): void {
    UseGauntletSeasonSettingsForTest(TEST_SEASON);
    UseGauntletDepsForTest({ now: () => Date.parse("2026-10-20T00:00:00Z"), settings: () => TEST_SEASON, getRecord: async () => undefined,
        hasGauntletUnlock: async (userId) => !userId.includes("locked"), guildOf: async () => undefined });
}

test("[2026-10-18] the dedicated route cancels a Gauntlet join whose level is missing, locked or another table's, or a member has no unlock", async () => {
    const { CheckAndUpdateQueueStatus, HandlePlayerMatchmaking } = await import("./controllers/matchmaking");
    InstallGauntletWorld();
    process.env.MYSTICPARADOX_GAUNTLET = "on";
    try {
        const Cases: Array<[string, unknown, string[], string]> = [
            ["gl-missing", undefined, ["gl-missing"], "GAUNTLET_LEVEL_INVALID"],
            ["gl-table", CombineGauntletLevel(2, 1), ["gl-table"], "GAUNTLET_LEVEL_INVALID"],
            ["gl-ahead", CombineGauntletLevel(3, 2), ["gl-ahead"], "GAUNTLET_LEVEL_LOCKED"],
            ["gl-leader", CombineGauntletLevel(3, 1), ["gl-leader", "gl-locked-member"], "GAUNTLET_LOCKED"]
        ];
        for (const [PlayerId, Level, Members, Reason] of Cases) {
            assert.equal(await HandlePlayerMatchmaking("ISLAND", "", "CR19_PlayerHunt_Gauntlet", PlayerId,
                Members.length > 1 ? "gl-party" : undefined, Members.length > 1 ? Members : undefined, 1, undefined, Level), true);
            for (const Member of Members) assert.equal((await CheckAndUpdateQueueStatus(Member))?.StatusReason, Reason, `${PlayerId}/${Member}`);
        }
        process.env.MYSTICPARADOX_GAUNTLET = "testers";
        process.env.MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS = "gl-tester";
        assert.equal(await HandlePlayerMatchmaking("ISLAND", "", "CR19_PlayerHunt_Gauntlet", "gl-player", undefined, undefined, 1, undefined,
            CombineGauntletLevel(3, 1)), true);
        assert.equal((await CheckAndUpdateQueueStatus("gl-player"))?.StatusReason, "GAUNTLET_DISABLED", "not a tester");
    } finally {
        delete process.env.MYSTICPARADOX_GAUNTLET;
        delete process.env.MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS;
        UseGauntletDepsForTest(undefined);
        UseGauntletSeasonSettingsForTest(undefined);
    }
});

test("the dedicated route queues a Gauntlet request with MYSTICPARADOX_GAUNTLET=on, and other hunts are not refused by name", async () => {
    const { CheckAndUpdateQueueStatus, HandlePlayerMatchmaking } = await import("./controllers/matchmaking");
    InstallGauntletWorld();
    process.env.MYSTICPARADOX_GAUNTLET = "on";
    try {
        assert.equal(await HandlePlayerMatchmaking("ISLAND", "", "CR19_PlayerHunt_Gauntlet", "core-gauntlet-on", undefined, undefined,
            undefined, undefined, CombineGauntletLevel(3, 1)), true);
        const queued = await CheckAndUpdateQueueStatus("core-gauntlet-on");
        assert.equal(queued?.Canceled, undefined);
        assert.equal(queued?.StatusReason, undefined);

        assert.equal(await HandlePlayerMatchmaking("ISLAND", "", "CR19_PlayerHunt_Arena_Elite", "core-arena"), true);
        assert.equal((await CheckAndUpdateQueueStatus("core-arena"))?.Canceled, undefined);
    } finally {
        delete process.env.MYSTICPARADOX_GAUNTLET;
        UseGauntletDepsForTest(undefined);
        UseGauntletSeasonSettingsForTest(undefined);
    }
});

// [2026-10-22] On the test server every account is on the test channel, so Gauntlet "testers" opens it to everyone there.
test("Gauntlet testers mode on the test server is everyone; on the main server only the listed accounts", () => {
    const test = { MYSTICPARADOX_GAUNTLET: "testers", MYSTICPARADOX_SERVER_INSTANCE: "test" };
    assert.equal(GauntletEnabledFor("anyone", test), true);
    assert.equal(GauntletEnabledFor("anyone", { MYSTICPARADOX_GAUNTLET: "testers" }), false);
    assert.equal(GauntletEnabledFor("listed", { MYSTICPARADOX_GAUNTLET: "testers", MYSTICPARADOX_TEST_CHANNEL_ACCOUNTS: "listed" }), true);
    assert.equal(GauntletEnabledFor("anyone", { MYSTICPARADOX_GAUNTLET: "off", MYSTICPARADOX_SERVER_INSTANCE: "test" }), false, "off stays off");
});
