/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { LauncherAccountRecord } from "../persistence/contracts/LauncherAccountRepository";
import { GrantError } from "./operatorGrants";
import { PlanWeaponXp, WeaponGrantDeps, WeaponGrants } from "./weaponGrants";

// [2026-10-18] Operator weapon levels against fakes: max and a level, never lower, never past the top regular rank, the stop (also
// between blocks), a repeat apply, a stale preview, and the account checks shared with item grants.

const USER = "user-1";
const ACTOR = "manager:100000000000000001";
const AXE = "ExperienceTrack_Weapon_Axe";
// A small curve: rank n needs n*100 XP, top regular rank 5.
const CUMULATIVE = new Map([[0, 0], [1, 100], [2, 200], [3, 300], [4, 400], [5, 500]]);

function World() {
    const world = {
        stopped: false, online: false, progress: new Map<string, number>([[AXE, 150]]), grants: [] as Array<{ amount: number; grantId: string }>,
        confirms: [] as number[], stopAfterGrants: -1,
        deps: undefined as unknown as WeaponGrantDeps,
    };
    world.deps = {
        nowMs: () => Date.parse("2026-10-18T06:00:00Z"),
        grantsStopped: async () => world.stopped || (world.stopAfterGrants >= 0 && world.grants.length >= world.stopAfterGrants),
        findAccount: async () => ({ userId: USER, displayName: "Tester One", displayNameNormalized: "tester one", status: "active", approvalStatus: "approved",
            roles: ["player"], createdAt: "x", usernameSet: true }) as LauncherAccountRecord,
        findCharacterId: async () => "char-1",
        isOnline: () => world.online,
        weaponCurve: (id) => id === AXE ? {
            maxRank: 5,
            xpForRank: (rank) => CUMULATIVE.get(rank),
            rankForXp: (xp) => Math.max(...[...CUMULATIVE].filter(([, need]) => need <= xp).map(([rank]) => rank)),
        } : undefined,
        readProgress: async (_user, id) => world.progress.get(id) ?? 0,
        grantXp: async (_user, id, amount, grantId) => {
            if (world.grants.some((grant) => grant.grantId === grantId)) return;
            world.grants.push({ amount, grantId });
            world.progress.set(id, (world.progress.get(id) ?? 0) + amount);
        },
        confirmRank: async (_user, _id, rank) => { world.confirms.push(rank); },
        maxXpGrant: 120,
    };
    return world;
}

async function Refused(promise: Promise<unknown>, code: string): Promise<GrantError> {
    try {
        await promise;
    } catch (error) {
        assert.ok(error instanceof GrantError, String(error));
        assert.equal(error.code, code);
        return error;
    }
    assert.fail(`expected ${code}`);
}

test("max takes a weapon to its top regular rank in fixed blocks, confirms the rank, and a repeat answers the first result", async () => {
    const world = World();
    const weapons = new WeaponGrants(world.deps);
    const preview = await weapons.preview({ userId: USER, progressionId: AXE, mode: "max", reason: "test max", actor: ACTOR });
    assert.deepEqual([preview.before, preview.after], [{ level: 1, xp: 150 }, { level: 5, xp: 500 }]);
    assert.equal(world.grants.length, 0, "a preview writes nothing");
    const result = await weapons.apply({ previewId: preview.previewId, actor: ACTOR });
    assert.deepEqual(result.after, { level: 5, xp: 500 });
    assert.deepEqual(world.grants.map((grant) => grant.amount), [90, 120, 120, 20], "blocks of 120 on fixed boundaries");
    assert.deepEqual(world.confirms, [5]);
    assert.deepEqual(await weapons.apply({ previewId: preview.previewId, actor: ACTOR }), result);
    assert.equal(world.grants.length, 4, "not written twice");
});

test("a level is 1 to the top rank, never the current one or lower, and only a known weapon track", async () => {
    const world = World();
    const weapons = new WeaponGrants(world.deps);
    const three = await weapons.preview({ userId: USER, progressionId: AXE, mode: "level", level: 3, reason: "set to 3", actor: ACTOR });
    assert.deepEqual(three.after, { level: 3, xp: 300 });
    assert.deepEqual((await Refused(weapons.preview({ userId: USER, progressionId: AXE, mode: "level", level: 6, reason: "too high", actor: ACTOR }), "LEVEL_OUT_OF_RANGE")).extra,
        { min: 1, max: 5 });
    await Refused(weapons.preview({ userId: USER, progressionId: AXE, mode: "level", level: 0, reason: "zero", actor: ACTOR }), "LEVEL_OUT_OF_RANGE");
    await Refused(weapons.preview({ userId: USER, progressionId: AXE, mode: "level", level: 1, reason: "lower", actor: ACTOR }), "ALREADY_AT_LEVEL");
    world.progress.set(AXE, 500);
    await Refused(weapons.preview({ userId: USER, progressionId: AXE, mode: "max", reason: "maxed", actor: ACTOR }), "ALREADY_AT_LEVEL");
    await Refused(weapons.preview({ userId: USER, progressionId: "ExperienceTrack_PlayerLevel", mode: "max", reason: "x yz", actor: ACTOR }), "WEAPON_UNKNOWN");
    await Refused(weapons.preview({ userId: USER, progressionId: "ExperienceTrack_Weapon_Nothing", mode: "max", reason: "x yz", actor: ACTOR }), "WEAPON_UNKNOWN");
    await Refused(weapons.preview({ userId: USER, progressionId: AXE, mode: "lots", reason: "x yz", actor: ACTOR }), "GRANT_BAD_REQUEST");
});

test("the stop refuses a preview and an apply, and a stop between blocks halts the rest", async () => {
    const world = World();
    const weapons = new WeaponGrants(world.deps);
    const preview = await weapons.preview({ userId: USER, progressionId: AXE, mode: "max", reason: "test max", actor: ACTOR });
    world.stopped = true;
    await Refused(weapons.preview({ userId: USER, progressionId: AXE, mode: "max", reason: "test max", actor: ACTOR }), "GRANTS_STOPPED");
    await Refused(weapons.apply({ previewId: preview.previewId, actor: ACTOR }), "GRANTS_STOPPED");
    world.stopped = false;
    world.stopAfterGrants = 2;
    await Refused(weapons.apply({ previewId: preview.previewId, actor: ACTOR }), "GRANTS_STOPPED");
    assert.equal(world.grants.length, 2, "two blocks written, then the stop");
    assert.deepEqual(world.confirms, [], "no rank confirm after a stop");
});

test("apply refuses moved XP, another actor, an online player unless allowed; the account checks match item grants", async () => {
    const world = World();
    const weapons = new WeaponGrants(world.deps);
    const stale = await weapons.preview({ userId: USER, progressionId: AXE, mode: "max", reason: "test max", actor: ACTOR });
    world.progress.set(AXE, 160);
    await Refused(weapons.apply({ previewId: stale.previewId, actor: ACTOR }), "GRANT_PREVIEW_STALE");
    const other = await weapons.preview({ userId: USER, progressionId: AXE, mode: "max", reason: "test max", actor: ACTOR });
    await Refused(weapons.apply({ previewId: other.previewId, actor: "manager:2" }), "PREVIEW_EXPIRED");
    world.online = true;
    const online = await weapons.preview({ userId: USER, progressionId: AXE, mode: "max", reason: "test max", actor: ACTOR });
    assert.deepEqual(online.warnings, ["online"]);
    await Refused(weapons.apply({ previewId: online.previewId, actor: ACTOR }), "PLAYER_ONLINE");
});

test("[2026-10-20] with lowerLevel, a lower level is a 'lowers' preview, applied only while the player is out of the game", async () => {
    const world = World();
    world.progress.set(AXE, 500);
    const lowered: Array<{ expectedXp: number; xp: number; rank: number }> = [];
    let lowerWrites = true;
    world.deps.lowerLevel = async (_user, id, expectedXp, xp, rank) => {
        if (!lowerWrites || world.progress.get(id) !== expectedXp) return false;
        lowered.push({ expectedXp, xp, rank });
        world.progress.set(id, xp);
        return true;
    };
    const weapons = new WeaponGrants(world.deps);
    await Refused(weapons.preview({ userId: USER, progressionId: AXE, mode: "level", level: 5, reason: "same level", actor: ACTOR }), "ALREADY_AT_LEVEL");
    await Refused(weapons.preview({ userId: USER, progressionId: AXE, mode: "max", reason: "max never lowers", actor: ACTOR }), "ALREADY_AT_LEVEL");
    const preview = await weapons.preview({ userId: USER, progressionId: AXE, mode: "level", level: 3, reason: "back to 3", actor: ACTOR, allowOnline: true });
    assert.equal(preview.lowers, true);
    assert.deepEqual([preview.before, preview.after, preview.warnings], [{ level: 5, xp: 500 }, { level: 3, xp: 300 }, ["lowers"]]);

    // In game: refused even though the preview allowed an online player (the game would write its track back).
    world.online = true;
    await Refused(weapons.apply({ previewId: preview.previewId, actor: ACTOR }), "PLAYER_ONLINE");
    world.online = false;
    // The track moved (or a reforge opened) between the preview and the apply: nothing is written.
    lowerWrites = false;
    await Refused(weapons.apply({ previewId: preview.previewId, actor: ACTOR }), "GRANT_PREVIEW_STALE");
    lowerWrites = true;
    const result = await weapons.apply({ previewId: preview.previewId, actor: ACTOR });
    assert.deepEqual([result.before, result.after], [{ level: 5, xp: 500 }, { level: 3, xp: 300 }]);
    assert.deepEqual(lowered, [{ expectedXp: 500, xp: 300, rank: 3 }]);
    assert.equal(world.grants.length, 0, "no XP grant is written to lower a level");
    assert.deepEqual(world.confirms, [], "no rank confirm either");
    assert.deepEqual(await weapons.apply({ previewId: preview.previewId, actor: ACTOR }), result, "a repeat answers the first result");
    assert.equal(lowered.length, 1);

    world.progress.set(AXE, 450);
    const moved = await weapons.preview({ userId: USER, progressionId: AXE, mode: "level", level: 2, reason: "to 2", actor: ACTOR });
    world.progress.set(AXE, 460);
    await Refused(weapons.apply({ previewId: moved.previewId, actor: ACTOR }), "GRANT_PREVIEW_STALE");
});

const PLAYER = "ExperienceTrack_PlayerLevel";
// The player level in the fakes: rank n needs n*1000 XP, top rank 3 (3000 XP).
const PLAYER_CUMULATIVE = new Map([[0, 0], [1, 1000], [2, 2000], [3, 3000]]);
function WithPlayerLevel(world: ReturnType<typeof World>, playerXp: number) {
    world.progress.set(PLAYER, playerXp);
    world.deps.playerLevel = {
        progressionId: PLAYER,
        curve: {
            maxRank: 3,
            xpForRank: (rank) => PLAYER_CUMULATIVE.get(rank),
            rankForXp: (xp) => Math.max(...[...PLAYER_CUMULATIVE].filter(([, need]) => need <= xp).map(([rank]) => rank)),
        },
    };
    return world;
}

test("[2026-10-20] a weapon raise adds the same XP to the player level, as a hunt does; never a rank confirm there", async () => {
    const world = WithPlayerLevel(World(), 1200);
    const weapons = new WeaponGrants(world.deps);
    const preview = await weapons.preview({ userId: USER, progressionId: AXE, mode: "level", level: 4, reason: "raise with player xp", actor: ACTOR });
    assert.deepEqual(preview.playerXp, { amount: 250, before: { level: 1, xp: 1200 }, after: { level: 1, xp: 1450 } }, "150 -> 400 weapon XP = +250");
    const result = await weapons.apply({ previewId: preview.previewId, actor: ACTOR });
    assert.deepEqual(result.playerXp, { amount: 250, after: { level: 1, xp: 1450 } });
    assert.equal(world.progress.get(PLAYER), 1450);
    assert.deepEqual(world.confirms, [4], "only the weapon's rank is confirmed");
    const playerGrants = world.grants.filter((grant) => grant.grantId.includes("-p"));
    assert.deepEqual(playerGrants.map((grant) => grant.amount), [120, 120, 10], "player XP in the same fixed blocks");
    await weapons.apply({ previewId: preview.previewId, actor: ACTOR });
    assert.equal(world.progress.get(PLAYER), 1450, "a repeat adds nothing");

    // Capped at the player level's top; playerXp: false adds none.
    const capped = WithPlayerLevel(World(), 2900);
    const cappedPreview = await new WeaponGrants(capped.deps).preview({ userId: USER, progressionId: AXE, mode: "max", reason: "max", actor: ACTOR });
    assert.equal(cappedPreview.playerXp?.amount, 100);
    const off = WithPlayerLevel(World(), 0);
    const offPreview = await new WeaponGrants(off.deps).preview({ userId: USER, progressionId: AXE, mode: "max", reason: "no player", actor: ACTOR, playerXp: false });
    assert.equal(offPreview.playerXp, undefined);
    const full = WithPlayerLevel(World(), 3000);
    assert.equal((await new WeaponGrants(full.deps).preview({ userId: USER, progressionId: AXE, mode: "max", reason: "full", actor: ACTOR })).playerXp, undefined);
});

test("[2026-10-20] lowering a weapon takes no player XP back", async () => {
    const world = WithPlayerLevel(World(), 1500);
    world.progress.set(AXE, 500);
    world.deps.lowerLevel = async (_user, id, _expected, xp) => { world.progress.set(id, xp); return true; };
    const weapons = new WeaponGrants(world.deps);
    const preview = await weapons.preview({ userId: USER, progressionId: AXE, mode: "level", level: 2, reason: "lower it", actor: ACTOR });
    assert.equal(preview.playerXp, undefined);
    await weapons.apply({ previewId: preview.previewId, actor: ACTOR });
    assert.equal(world.progress.get(PLAYER), 1500);
});

test("[2026-10-20] kind player adds player level XP by amount, up to a level or to the top; only rises", async () => {
    const world = WithPlayerLevel(World(), 1200);
    const weapons = new WeaponGrants(world.deps);
    const byAmount = await weapons.preview({ userId: USER, progressionId: "ignored", kind: "player", mode: "xp", amount: 500, reason: "slayers path xp", actor: ACTOR });
    assert.deepEqual([byAmount.kind, byAmount.progressionId, byAmount.before, byAmount.after], ["player", PLAYER, { level: 1, xp: 1200 }, { level: 1, xp: 1700 }]);
    const result = await weapons.apply({ previewId: byAmount.previewId, actor: ACTOR });
    assert.deepEqual([result.kind, result.after], ["player", { level: 1, xp: 1700 }]);
    assert.match(result.grantId, /^wx-[0-9a-f]{40}$/);
    assert.deepEqual(world.confirms, [], "the game confirms the player level itself");
    const toLevel = await weapons.preview({ userId: USER, progressionId: "", kind: "player", mode: "level", level: 3, reason: "to level 3", actor: ACTOR });
    assert.deepEqual(toLevel.after, { level: 3, xp: 3000 });
    world.progress.set(PLAYER, 1800);
    await Refused(weapons.apply({ previewId: toLevel.previewId, actor: ACTOR }), "GRANT_PREVIEW_STALE");
    const toTop = await weapons.preview({ userId: USER, progressionId: "", kind: "player", mode: "max", reason: "to the top", actor: ACTOR });
    await weapons.apply({ previewId: toTop.previewId, actor: ACTOR });
    assert.equal(world.progress.get(PLAYER), 3000);
    await Refused(weapons.preview({ userId: USER, progressionId: "", kind: "player", mode: "xp", amount: 5, reason: "full", actor: ACTOR }), "ALREADY_AT_LEVEL");
    await Refused(weapons.preview({ userId: USER, progressionId: "", kind: "player", mode: "level", level: 1, reason: "lower", actor: ACTOR }), "ALREADY_AT_LEVEL");
    await Refused(weapons.preview({ userId: USER, progressionId: "", kind: "player", mode: "xp", amount: 0, reason: "zero", actor: ACTOR }), "LEVEL_OUT_OF_RANGE");
    await Refused(weapons.preview({ userId: USER, progressionId: "", kind: "player", mode: "xp", amount: 3001, reason: "too much", actor: ACTOR }), "LEVEL_OUT_OF_RANGE");
    await Refused(weapons.preview({ userId: USER, progressionId: "", kind: "player", mode: "sideways", reason: "bad mode", actor: ACTOR }), "GRANT_BAD_REQUEST");
    const without = World();
    await Refused(new WeaponGrants(without.deps).preview({ userId: USER, progressionId: "", kind: "player", mode: "max", reason: "none", actor: ACTOR }), "WEAPON_UNKNOWN");
});

test("the XP plan uses fixed blocks so a repeat has the same ids and amounts", () => {
    assert.deepEqual(PlanWeaponXp(150, 500, 120), [{ index: 1, amount: 90 }, { index: 2, amount: 120 }, { index: 3, amount: 120 }, { index: 4, amount: 20 }]);
    assert.deepEqual(PlanWeaponXp(500, 500, 120), []);
});

test("a reforge level needs the reforge deps and a prestige track; the weapon's level kind stays the default", async () => {
    const world = World();
    const weapons = new WeaponGrants(world.deps);
    await Refused(weapons.preview({ userId: USER, progressionId: "PrestigeTrack_Weapon_Axe", kind: "reforge", mode: "level", level: 2, reason: "no deps", actor: ACTOR }),
        "WEAPON_UNKNOWN");
    await Refused(weapons.preview({ userId: USER, progressionId: AXE, kind: "other", mode: "max", reason: "bad kind", actor: ACTOR }), "GRANT_BAD_REQUEST");
    assert.equal((await weapons.preview({ userId: USER, progressionId: AXE, mode: "max", reason: "level", actor: ACTOR })).kind, "level");
});
