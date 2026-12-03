/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { loadGameData } from "../gameData/loader";
import { UsePersistenceForTest } from "../persistence";
import { OpenTestRealm, TestRealm } from "../persistence/sqlite/testSupport";
import { WaitForEconomyRollups } from "../diagnostics/economyLedgerMonitor";
import { GrantError, OperatorGrants } from "../services/operatorGrants";
import { ProductionGrantDeps, ProductionWeaponDeps } from "./adminGrants";
import { WeaponGrants } from "../services/weaponGrants";
import { TrackCapXp } from "./progression";

// [2026-10-18] Operator grants through the real inventory transaction and ledger (a temporary SQLite realm): the grant lands once
// with its note on the ledger row, a revert takes it back from the same rows, and the stop read inside the write aborts it.

const USER = "grant-user-1";
const CHARACTER = "grant-character-1";
const ACTOR = "manager:100000000000000001";
const PLATINUM_BUCKET = "CURRENCY_PLATINUM_CS";

/** A stackable, uncapped non-currency item from the storage policy (any one: the test does not depend on which). */
function StackableItem(): string {
    const Entries = loadGameData<{ entries: Record<string, { storage: string; maxQuantity: number }> }>("inventory_storage_policy.json").entries;
    const Found = Object.entries(Entries).find(([id, entry]) => entry.storage === "stacked" && entry.maxQuantity === 0 && !id.startsWith("CURRENCY_"));
    assert.ok(Found, "the storage policy has an uncapped stackable item");
    return Found[0];
}

let Realm: TestRealm;
let Stopped = false;

function Grants(): OperatorGrants {
    return new OperatorGrants(ProductionGrantDeps({
        findAccount: async () => ({ userId: USER, displayName: "Grant User", displayNameNormalized: "grant user", status: "active",
            approvalStatus: "approved", roles: ["player"], createdAt: "2026-10-01T00:00:00.000Z", usernameSet: true }),
        findCharacterId: async () => CHARACTER,
        isOnline: () => false,
        grantsStoppedIn: async () => Stopped,
    }));
}

beforeEach(async () => {
    Stopped = false;
    Realm = OpenTestRealm("operator-grants");
    UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
    await Realm.repos.inventories.create({ characterId: CHARACTER, userId: USER, instancedItems: "[]", stackedItems: "[]", revision: 0 });
});

afterEach(async () => {
    await WaitForEconomyRollups();
    UsePersistenceForTest(undefined);
    await Realm.cleanup();
});

test("a grant credits Platinum and an item once, notes itself on the ledger, and its revert takes exactly that back", async () => {
    const Item = StackableItem();
    const Core = Grants();
    const Preview = await Core.preview({ userId: USER, items: [{ catalogId: PLATINUM_BUCKET, amount: 500 }, { catalogId: Item, amount: 7 }],
        reason: "test grant", actor: ACTOR });
    assert.deepEqual(Preview.lines.map((line) => [line.before, line.after]), [[0, 500], [0, 7]]);
    const Result = await Core.apply({ previewId: Preview.previewId, actor: ACTOR });
    assert.deepEqual(Result.lines.map((line) => line.after), [500, 7]);
    assert.deepEqual(Result.warnings, []);
    assert.equal((await Realm.repos.wallets.findByUserId(USER))?.balances[PLATINUM_BUCKET], 500);

    const Row = await Realm.repos.inventoryTransactions.findRecord(USER, CHARACTER, Result.grantId);
    assert.equal(Row?.status, "completed");
    assert.equal((Row?.operatorGrant as any)?.actor, ACTOR);
    assert.deepEqual((Row?.operatorGrant as any)?.lines.map((line: any) => [line.catalogId, line.amount]), [[PLATINUM_BUCKET, 500], [Item, 7]]);

    const Again = await Core.apply({ previewId: Preview.previewId, actor: ACTOR });
    assert.deepEqual(Again, Result);
    assert.equal((await Realm.repos.wallets.findByUserId(USER))?.balances[PLATINUM_BUCKET], 500, "not credited twice");

    const Reverted = await Core.revert({ userId: USER, grantId: Result.grantId, actor: ACTOR, reason: "undo the test" });
    assert.deepEqual(Reverted.lines.map((line) => [line.before, line.after]), [[500, 0], [7, 0]]);
    await assert.rejects(Core.revert({ userId: USER, grantId: Result.grantId, actor: ACTOR, reason: "undo the test" }),
        (error: unknown) => error instanceof GrantError && error.code === "GRANT_ALREADY_REVERTED");
});

test("[2026-10-24] chrono-stones (Paradox Breaks' Paradoxicon) are granted to the wallet, up to the game's 30000", async () => {
    // The 8 Oct policy had no entry for CURRENCY_SEASON_13_CHRONOSTONE, so the grant answered 404 ITEM_UNKNOWN and a tester's
    // 5000 stones were written to the wallet by hand. This test also keeps the id in src, so a regenerated policy keeps it.
    const Core = Grants();
    const Stones = "CURRENCY_SEASON_13_CHRONOSTONE";
    const Preview = await Core.preview({ userId: USER, items: [{ catalogId: Stones, amount: 5000 }], reason: "test grant", actor: ACTOR });
    assert.deepEqual(Preview.lines.map((line) => [line.before, line.after, line.ceiling]), [[0, 5000, 30000]]);
    await Core.apply({ previewId: Preview.previewId, actor: ACTOR });
    assert.equal((await Realm.repos.wallets.findByUserId(USER))?.balances[Stones], 5000);
    await assert.rejects(Core.preview({ userId: USER, items: [{ catalogId: Stones, amount: 25001 }], reason: "too many", actor: ACTOR }),
        (error: unknown) => error instanceof GrantError && error.code === "OVER_GAME_CEILING");
});

test("[2026-10-21] on the real ledger: remove and set take Platinum from the total and items from the stack; a revert gives them back", async () => {
    const Item = StackableItem();
    const Core = Grants();
    await Core.apply({ previewId: (await Core.preview({ userId: USER, items: [{ catalogId: PLATINUM_BUCKET, amount: 500 }, { catalogId: Item, amount: 7 }],
        reason: "seed", actor: ACTOR })).previewId, actor: ACTOR });
    const Preview = await Core.preview({ userId: USER, items: [{ catalogId: PLATINUM_BUCKET, amount: 200, mode: "remove" }, { catalogId: Item, amount: 2, mode: "set" }],
        reason: "take some back", actor: ACTOR });
    assert.deepEqual(Preview.lines.map((line) => [line.before, line.change, line.after]), [[500, -200, 300], [7, -5, 2]]);
    const Result = await Core.apply({ previewId: Preview.previewId, actor: ACTOR });
    assert.deepEqual(Result.lines.map((line) => line.after), [300, 2]);
    assert.deepEqual(Result.warnings, [], "the read-back matches the preview");
    const Stacked = JSON.parse((await Realm.repos.inventories.findByCharacterId(CHARACTER))!.stackedItems);
    assert.deepEqual(Stacked, [{ catalogId: Item, quantity: 2 }]);
    const Reverted = await Core.revert({ userId: USER, grantId: Result.grantId, actor: ACTOR, reason: "undo the removal" });
    assert.deepEqual(Reverted.lines.map((line) => [line.before, line.after]), [[300, 500], [2, 7]], "given back");
});

test("a revert of what the player no longer holds is refused and changes nothing", async () => {
    const Item = StackableItem();
    const Core = Grants();
    const Result = await Core.apply({ previewId: (await Core.preview({ userId: USER, items: [{ catalogId: Item, amount: 3 }], reason: "test grant", actor: ACTOR })).previewId, actor: ACTOR });
    const Inventory = await Realm.repos.inventories.findByCharacterId(CHARACTER);
    await Realm.repos.inventories.updateBothIfRevisionMatches(CHARACTER, Inventory!.instancedItems,
        JSON.stringify([{ catalogId: Item, quantity: 1 }]), Inventory!.revision ?? 0);
    await assert.rejects(Core.revert({ userId: USER, grantId: Result.grantId, actor: ACTOR, reason: "undo the test" }),
        (error: unknown) => error instanceof GrantError && error.code === "GRANT_NOT_HELD");
    const After = JSON.parse((await Realm.repos.inventories.findByCharacterId(CHARACTER))!.stackedItems);
    assert.deepEqual(After, [{ catalogId: Item, quantity: 1 }]);
});

test("the stop read inside the write aborts the grant: nothing is credited and no ledger row stays", async () => {
    const Core = new OperatorGrants(ProductionGrantDeps({
        findAccount: async () => ({ userId: USER, displayName: "Grant User", displayNameNormalized: "grant user", status: "active",
            approvalStatus: "approved", roles: ["player"], createdAt: "2026-10-01T00:00:00.000Z", usernameSet: true }),
        findCharacterId: async () => CHARACTER,
        isOnline: () => false,
        // Not stopped for the checks before the write, stopped inside it (the switch was turned on in between).
        grantsStopped: async () => false,
        grantsStoppedIn: async (session) => session !== undefined,
    }));
    const Preview = await Core.preview({ userId: USER, items: [{ catalogId: PLATINUM_BUCKET, amount: 50 }], reason: "test grant", actor: ACTOR });
    await assert.rejects(Core.apply({ previewId: Preview.previewId, actor: ACTOR }),
        (error: unknown) => error instanceof GrantError && error.code === "GRANTS_STOPPED");
    assert.equal((await Realm.repos.wallets.findByUserId(USER))?.balances?.[PLATINUM_BUCKET] ?? 0, 0);
});

test("a weapon max writes the track's XP on its ledger up to the top regular rank and confirms that rank; a repeat writes nothing", async () => {
    const Track = "ExperienceTrack_Weapon_Axe";
    const Cap = TrackCapXp(Track);
    assert.ok(Cap !== undefined && Cap > 0, "the weapon track has a curve");
    const Weapons = new WeaponGrants(ProductionWeaponDeps({
        findAccount: async () => ({ userId: USER, displayName: "Grant User", displayNameNormalized: "grant user", status: "active",
            approvalStatus: "approved", roles: ["player"], createdAt: "2026-10-01T00:00:00.000Z", usernameSet: true }),
        findCharacterId: async () => CHARACTER,
        isOnline: () => false,
        grantsStopped: async () => false,
    }));
    const Preview = await Weapons.preview({ userId: USER, progressionId: Track, mode: "max", reason: "test weapon max", actor: ACTOR });
    assert.equal(Preview.before.xp, 0, "a new weapon starts at no XP (its first level needs none)");
    assert.equal(Preview.after.xp, Cap);
    const Result = await Weapons.apply({ previewId: Preview.previewId, actor: ACTOR });
    assert.equal(Result.after.xp, Cap);
    assert.equal(Result.after.level, Preview.after.level);
    const Record = await Realm.repos.progressionTracks.get(USER, Track);
    assert.equal(Record?.progress, Cap);
    assert.equal(Record?.confirmedFremiumRank, Preview.after.level);
    await Weapons.apply({ previewId: Preview.previewId, actor: ACTOR });
    assert.equal((await Realm.repos.progressionTracks.get(USER, Track))?.progress, Cap, "not written twice");
    await assert.rejects(Weapons.preview({ userId: USER, progressionId: Track, mode: "max", reason: "max again", actor: ACTOR }),
        (error: unknown) => error instanceof GrantError && error.code === "ALREADY_AT_LEVEL");

    // [2026-10-20] Lowered back to level 3 (a tester raised to the top earned no weapon XP for Slayer's Path), then raised again.
    const Lower = await Weapons.preview({ userId: USER, progressionId: Track, mode: "level", level: 3, reason: "back to level 3", actor: ACTOR });
    assert.equal(Lower.lowers, true);
    assert.deepEqual(Lower.warnings, ["lowers"]);
    assert.equal(Lower.before.level, Preview.after.level);
    assert.equal(Lower.after.level, 3);
    const Lowered = await Weapons.apply({ previewId: Lower.previewId, actor: ACTOR });
    assert.equal(Lowered.after.level, 3);
    assert.match(Lowered.grantId, /^wl-[0-9a-f]{40}$/);
    const Down = await Realm.repos.progressionTracks.get(USER, Track);
    assert.equal(Down?.progress, Lower.after.xp, "progress is the start of level 3");
    assert.equal(Down?.confirmedFremiumRank, 3);
    assert.equal(Down?.confirmedPremiumRank, 0);
    const Again = await Weapons.preview({ userId: USER, progressionId: Track, mode: "level", level: 5, reason: "level it again", actor: ACTOR });
    assert.equal(Again.lowers, undefined);
    await Weapons.apply({ previewId: Again.previewId, actor: ACTOR });
    const Up = await Realm.repos.progressionTracks.get(USER, Track);
    assert.equal(Up?.confirmedFremiumRank, 5, "levelling up again confirms the ranks again");
    assert.equal(Up?.progress, Again.after.xp);
});

test("[2026-10-20] on the real curves, a weapon raise adds its XP to the player level unconfirmed, and player XP is added directly", async () => {
    const Weapons = new WeaponGrants(ProductionWeaponDeps({
        findAccount: async () => ({ userId: USER, displayName: "Grant User", displayNameNormalized: "grant user", status: "active",
            approvalStatus: "approved", roles: ["player"], createdAt: "2026-10-01T00:00:00.000Z", usernameSet: true }),
        findCharacterId: async () => CHARACTER,
        isOnline: () => false,
        grantsStopped: async () => false,
    }));
    const Raise = await Weapons.preview({ userId: USER, progressionId: "ExperienceTrack_Weapon_Sword", mode: "level", level: 5, reason: "sword 5", actor: ACTOR });
    assert.ok(Raise.playerXp !== undefined && Raise.playerXp.amount === Raise.after.xp, "the player level gets the weapon's added XP");
    await Weapons.apply({ previewId: Raise.previewId, actor: ACTOR });
    const Player = await Realm.repos.progressionTracks.get(USER, "ExperienceTrack_PlayerLevel");
    assert.equal(Player?.progress, Raise.after.xp);
    assert.equal(Player?.confirmedFremiumRank ?? 0, 0, "the game confirms the player level itself");

    const Direct = await Weapons.preview({ userId: USER, progressionId: "", kind: "player", mode: "xp", amount: 25000, reason: "slayers path xp", actor: ACTOR });
    assert.equal(Direct.after.xp, Raise.after.xp + 25000);
    assert.ok(Direct.after.level > Direct.before.level, "25,000 XP crosses player levels");
    const Done = await Weapons.apply({ previewId: Direct.previewId, actor: ACTOR });
    assert.equal(Done.after.xp, Raise.after.xp + 25000);
    assert.equal((await Realm.repos.progressionTracks.get(USER, "ExperienceTrack_PlayerLevel"))?.progress, Raise.after.xp + 25000);
});

test("[2026-10-20] lowerTrack writes only the row as read, and never during an open reforge", async () => {
    const Track = "ExperienceTrack_Weapon_Axe";
    const Tracks = Realm.repos.progressionTracks;
    await Tracks.increment(USER, Track, 1000);
    const Row = (await Tracks.get(USER, Track))!;
    const Set = { progress: 10, confirmedFremiumRank: 1, confirmedPremiumRank: 0, updatedAt: "2026-10-20T00:00:00.000Z" };
    assert.equal(await Tracks.lowerTrack(USER, Track, Row.progress + 1, Row.updateVersion, Set), undefined, "other progress");
    assert.equal(await Tracks.lowerTrack(USER, Track, Row.progress, Row.updateVersion + 1, Set), undefined, "other version");
    const Opened = await Tracks.beginReforge(USER, Track, Row.progress, Row.updateVersion, { reforgeId: "reforge-1", status: "open",
        priorProgress: Row.progress, cap: Row.progress, banked: 0, bankedRestored: 0, prestigeGranted: false, openedAt: "2026-10-20T00:00:00.000Z" });
    assert.ok(Opened);
    assert.equal(await Tracks.lowerTrack(USER, Track, Opened.progress, Opened.updateVersion, Set), undefined, "an open reforge");
    const Fresh = "ExperienceTrack_Weapon_Sword";
    await Tracks.increment(USER, Fresh, 1000);
    const Before = (await Tracks.get(USER, Fresh))!;
    const After = await Tracks.lowerTrack(USER, Fresh, Before.progress, Before.updateVersion, Set);
    assert.equal(After?.progress, 10);
    assert.equal(After?.updateVersion, Before.updateVersion + 1);
});

test("a reforge level raises the weapon's reforge count, confirms its prestige rank and pays one Aetherheart per added reforge", async () => {
    const Track = "PrestigeTrack_Weapon_Hammer";
    const Hearts = async () => (await Realm.repos.wallets.findByUserId(USER))?.balances?.CURRENCY_PJM_PRESTIGE_FILLED ?? 0;
    const Weapons = new WeaponGrants(ProductionWeaponDeps({
        findAccount: async () => ({ userId: USER, displayName: "Grant User", displayNameNormalized: "grant user", status: "active",
            approvalStatus: "approved", roles: ["player"], createdAt: "2026-10-01T00:00:00.000Z", usernameSet: true }),
        findCharacterId: async () => CHARACTER,
        isOnline: () => false,
        grantsStopped: async () => false,
    }, { grantsStoppedIn: async () => Stopped }));
    const First = await Weapons.preview({ userId: USER, progressionId: Track, kind: "reforge", mode: "level", level: 3, reason: "test reforge", actor: ACTOR });
    assert.deepEqual([First.kind, First.before.level, First.after.level, First.aetherhearts], ["reforge", 0, 3, true]);
    const Result = await Weapons.apply({ previewId: First.previewId, actor: ACTOR });
    assert.deepEqual([Result.kind, Result.after.level, Result.aetherhearts], ["reforge", 3, 3]);
    let Record = await Realm.repos.progressionTracks.get(USER, Track);
    assert.equal(Record?.progress, 3);
    assert.equal(Record?.confirmedFremiumRank, 3);
    assert.equal(Record?.prestigeClaimed, 3, "the added reforges are paid, so they cannot fund Hearts again");
    assert.equal(await Hearts(), 3);
    await Weapons.apply({ previewId: First.previewId, actor: ACTOR });
    assert.equal(await Hearts(), 3, "a repeat pays nothing more");

    // Without Hearts: the levels are still marked paid.
    const Second = await Weapons.preview({ userId: USER, progressionId: Track, kind: "reforge", mode: "level", level: 5, aetherhearts: false, reason: "no hearts", actor: ACTOR });
    assert.equal((await Weapons.apply({ previewId: Second.previewId, actor: ACTOR })).aetherhearts, 0);
    Record = await Realm.repos.progressionTracks.get(USER, Track);
    assert.deepEqual([Record?.progress, Record?.prestigeClaimed, await Hearts()], [5, 5, 3]);

    for (const [input, code] of [
        [{ level: 4 }, "ALREADY_AT_LEVEL"], [{ level: 0 }, "LEVEL_OUT_OF_RANGE"], [{ level: 101 }, "LEVEL_OUT_OF_RANGE"],
        [{ level: 6, mode: "max" }, "GRANT_BAD_REQUEST"], [{ level: 6, progressionId: "ExperienceTrack_Weapon_Hammer" }, "WEAPON_UNKNOWN"],
    ] as const) {
        await assert.rejects(Weapons.preview({ userId: USER, progressionId: Track, kind: "reforge", mode: "level", reason: "bad", actor: ACTOR, ...input }),
            (error: unknown) => error instanceof GrantError && error.code === code, code);
    }
    const Weapon = await Realm.repos.progressionTracks.get(USER, "ExperienceTrack_Weapon_Hammer");
    assert.equal(Weapon?.progress ?? 0, 0, "the weapon's own level is not touched");
});
