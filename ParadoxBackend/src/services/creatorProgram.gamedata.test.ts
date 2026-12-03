/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { UsePersistenceForTest } from "../persistence";
import { OpenTestRealm, TestRealm } from "../persistence/sqlite/testSupport";
import { WaitForEconomyRollups } from "../diagnostics/economyLedgerMonitor";
import { ProductionCreatorDeps } from "../controllers/adminCreators";
import { CREATOR_ATTEMPTS, CreatorProgram, CreatorProgramError } from "./creatorProgram";

// [2026-10-24] Support a Creator through the real inventory transaction and ledger (a temporary SQLite realm): kits are checked
// against the game's items, a code pays the player's kit once, the creator's account gets a kit per new supporter and at each
// milestone, and a reward the recipient cannot take yet waits and is paid later.

const OPERATOR = "manager:100000000000000001";
const PLATINUM = "CURRENCY_PLATINUM_CS";
const CREATOR_ACCOUNT = "creator-account-1";
const PLAYER_ONE = "creator-player-1";
const PLAYER_TWO = "creator-player-2";
const NEW_PLAYER = "creator-player-new";

let Realm: TestRealm;
let NowMs = Date.parse("2026-10-24T18:00:00.000Z");
let Stopped = false;
const Characters = new Map<string, string>();

function Account(userId: string) {
    return { userId, displayName: userId, displayNameNormalized: userId, status: "active" as const, approvalStatus: "approved" as const,
        roles: ["player"], createdAt: "2026-10-01T00:00:00.000Z", usernameSet: true };
}

function Program(): CreatorProgram {
    return new CreatorProgram(ProductionCreatorDeps({
        nowMs: () => NowMs,
        findAccount: async (userId) => (userId.startsWith("creator-") ? Account(userId) as any : undefined),
        findCharacterId: async (userId) => Characters.get(userId),
        grantsStopped: async () => Stopped,
    }, { grantsStoppedIn: async () => Stopped }));
}

async function AddCharacter(userId: string): Promise<void> {
    const CharacterId = `${userId}-character`;
    Characters.set(userId, CharacterId);
    await Realm.repos.inventories.create({ characterId: CharacterId, userId, instancedItems: "[]", stackedItems: "[]", revision: 0 });
}

async function Platinum(userId: string): Promise<number> {
    return (await Realm.repos.wallets.findByUserId(userId))?.balances[PLATINUM] ?? 0;
}

/** Two 1000-Platinum kits (test kits) and a creator with both, plus a 2-supporter milestone kit of 500. */
async function Setup(core: CreatorProgram, codeText = "MysticFox") {
    const SupporterKit = await core.createKit({ name: "Supporter test kit", items: [{ catalogId: PLATINUM, amount: 1000, label: "Platinum" }] }, OPERATOR);
    const CreatorKit = await core.createKit({ name: "Creator test kit", items: [{ catalogId: PLATINUM, amount: 1000 }] }, OPERATOR);
    const MilestoneKit = await core.createKit({ name: "Two supporters", items: [{ catalogId: PLATINUM, amount: 500 }] }, OPERATOR);
    const Creator = await core.createCreator({ name: "Mystic Fox", userId: CREATOR_ACCOUNT, supporterKitId: SupporterKit.kitId,
        perSupporterKitId: CreatorKit.kitId, milestones: [{ supporters: 2, kitId: MilestoneKit.kitId }] }, OPERATOR);
    const Code = await core.createCode({ code: codeText, creatorId: Creator.creatorId }, OPERATOR);
    return { SupporterKit, CreatorKit, MilestoneKit, Creator, Code };
}

beforeEach(async () => {
    Stopped = false;
    NowMs = Date.parse("2026-10-24T18:00:00.000Z");
    Characters.clear();
    Realm = OpenTestRealm("creator-program");
    UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
    for (const UserId of [CREATOR_ACCOUNT, PLAYER_ONE, PLAYER_TWO]) await AddCharacter(UserId);
});

afterEach(async () => {
    await WaitForEconomyRollups();
    UsePersistenceForTest(undefined);
    await Realm.cleanup();
});

test("a kit holds only currencies and stackable items the game knows, within its ceiling, Platinum in one line", async () => {
    const Core = Program();
    const Refused = async (items: unknown, code: string) =>
        assert.rejects(Core.createKit({ name: "kit", items }, OPERATOR), (error: unknown) => error instanceof CreatorProgramError && error.code === code);
    await Refused([{ catalogId: "NOT_A_REAL_ITEM_ID", amount: 1 }], "ITEM_UNKNOWN");
    await Refused([{ catalogId: "CURRENCY_PLATINUM", amount: 1 }], "ITEM_NOT_ALLOWED");
    await Refused([{ catalogId: PLATINUM, amount: 1 }, { catalogId: "CURRENCY_PLATINUM_UNIV", amount: 1 }], "ITEM_NOT_ALLOWED");
    await Refused([{ catalogId: "CURRENCY_SEASON_13_CHRONOSTONE", amount: 30001 }], "CREATOR_BAD_REQUEST");
    await Refused([], "CREATOR_BAD_REQUEST");
    const Kit = await Core.createKit({ name: " Stones ", items: [{ catalogId: "CURRENCY_SEASON_13_CHRONOSTONE", amount: 30000 }] }, OPERATOR);
    assert.equal(Kit.name, "Stones");
    assert.match(Kit.kitId, /^kit-[0-9a-f]{12}$/);
});

test("a code pays the player's kit, the creator's per-supporter kit and the milestone once, and the player shows as supporting", async () => {
    const Core = Program();
    const { Creator } = await Setup(Core);

    assert.deepEqual(await Core.setCreator(PLAYER_ONE, " mysticfox "), { success: true, code: "MysticFox", creatorId: Creator.creatorId, changed: true });
    assert.equal(await Platinum(PLAYER_ONE), 1000);
    assert.equal(await Platinum(CREATOR_ACCOUNT), 1000, "one per-supporter kit, the 2-supporter milestone not reached");
    assert.equal(await Core.currentCode(PLAYER_ONE), "MysticFox");

    // The same code again changes nothing and pays nothing.
    assert.equal((await Core.setCreator(PLAYER_ONE, "MYSTICFOX") as any).changed, false);
    assert.equal(await Platinum(PLAYER_ONE), 1000);
    assert.equal(await Platinum(CREATOR_ACCOUNT), 1000);

    // A second player: their kit, another per-supporter kit, and the milestone.
    await Core.setCreator(PLAYER_TWO, "MysticFox");
    assert.equal(await Platinum(PLAYER_TWO), 1000);
    assert.equal(await Platinum(CREATOR_ACCOUNT), 2500);

    const Claims = await Core.listClaims({ creatorId: Creator.creatorId });
    assert.equal(Claims.length, 5);
    assert.ok(Claims.every((claim) => claim.status === "granted"));
    const Milestone = Claims.find((claim) => claim.kind === "milestone");
    assert.equal(Milestone?.milestone, 2);
    assert.equal(Milestone?.recipientUserId, CREATOR_ACCOUNT);
    const Row = await Realm.repos.inventoryTransactions.findRecord(PLAYER_ONE, Characters.get(PLAYER_ONE)!, Claims.find((claim) => claim.kind === "supporter"
        && claim.supporterUserId === PLAYER_ONE)!.claimId);
    assert.equal(Row?.status, "completed");
    assert.equal((Row?.creatorReward as any)?.code, "MysticFox");

    const Overview = await Core.overview();
    assert.deepEqual(Overview.creators[0].stats, { supportersEver: 2, supportingNow: 2, claims: { pending: 0, granted: 5, failed: 0 } });
});

test("switching creators keeps one supporter kit per account (or one per creator), and the new creator gets its per-supporter kit", async () => {
    const Core = Program();
    const First = await Setup(Core);
    const Other = await Core.createCreator({ name: "Other", userId: PLAYER_TWO, supporterKitId: First.SupporterKit.kitId,
        perSupporterKitId: First.CreatorKit.kitId }, OPERATOR);
    await Core.createCode({ code: "OTHER", creatorId: Other.creatorId }, OPERATOR);

    await Core.setCreator(PLAYER_ONE, "MysticFox");
    await Core.setCreator(PLAYER_ONE, "other");
    assert.equal(await Core.currentCode(PLAYER_ONE), "OTHER");
    assert.equal(await Platinum(PLAYER_ONE), 1000, "the supporter kit is paid once per account");
    assert.equal(await Platinum(PLAYER_TWO), 1000, "the other creator's per-supporter kit");

    // Once per creator: a third creator's code pays the player's kit again.
    const Settings = await Core.saveSettings({ enabled: true, supporterRewardScope: "creator", expectedVersion: 0 }, OPERATOR);
    assert.equal(Settings.version, 1);
    const Third = await Core.createCreator({ name: "Third", supporterKitId: First.SupporterKit.kitId }, OPERATOR);
    await Core.createCode({ code: "third", creatorId: Third.creatorId }, OPERATOR);
    await Core.setCreator(PLAYER_ONE, "THIRD");
    assert.equal(await Platinum(PLAYER_ONE), 2000);
});

test("unknown, switched-off and own codes are refused, the program switch closes it, and attempts are limited", async () => {
    const Core = Program();
    const { Code, Creator } = await Setup(Core);
    assert.deepEqual(await Core.setCreator(PLAYER_ONE, "nobody"), { success: false, reason: "notfound" });
    assert.deepEqual(await Core.setCreator(PLAYER_ONE, "a b"), { success: false, reason: "notfound" });
    assert.deepEqual(await Core.setCreator(CREATOR_ACCOUNT, "MysticFox"), { success: false, reason: "self" });

    await Core.updateCode(Code.code, { active: false, expectedVersion: 1 }, OPERATOR);
    assert.deepEqual(await Core.setCreator(PLAYER_ONE, "MysticFox"), { success: false, reason: "notfound" });
    await assert.rejects(Core.updateCode(Code.code, { active: true, expectedVersion: 1 }, OPERATOR),
        (error: unknown) => error instanceof CreatorProgramError && error.code === "VERSION_CONFLICT");
    await Core.updateCode(Code.code, { active: true, expectedVersion: 2 }, OPERATOR);
    await Core.setCreator(PLAYER_ONE, "MysticFox");

    await Core.updateCreator(Creator.creatorId, { ...Creator, active: false, expectedVersion: 1 }, OPERATOR);
    assert.equal(await Core.currentCode(PLAYER_ONE), "", "a switched-off creator is not shown");

    await Core.saveSettings({ enabled: false, supporterRewardScope: "account", expectedVersion: 0 }, OPERATOR);
    assert.deepEqual(await Core.setCreator(PLAYER_TWO, "MysticFox"), { success: false, reason: "disabled" });

    // While the program is off nothing counts as an attempt; then ten tries in ten minutes, and the eleventh waits.
    const Limited = Program();
    for (let Index = 0; Index < CREATOR_ATTEMPTS; Index++) assert.equal((await Limited.setCreator("creator-spammer", "nobody") as any).reason, "disabled");
    await Core.saveSettings({ enabled: true, supporterRewardScope: "account", expectedVersion: 1 }, OPERATOR);
    await Core.updateCreator(Creator.creatorId, { ...Creator, active: true, expectedVersion: 2 }, OPERATOR);
    for (let Index = 0; Index < CREATOR_ATTEMPTS; Index++) assert.equal((await Limited.setCreator("creator-spammer", "nobody") as any).reason, "notfound");
    assert.deepEqual(await Limited.setCreator("creator-spammer", "MysticFox"), { success: false, reason: "ratelimited" });
    NowMs += 11 * 60_000;
    assert.equal((await Limited.setCreator("creator-spammer", "MysticFox")).success, true);
});

test("a reward the recipient cannot take yet waits as pending and is paid when they next open the game; the grant stop holds it too", async () => {
    const Core = Program();
    await Setup(Core);
    await Core.setCreator(NEW_PLAYER, "MysticFox");
    const [Waiting] = await Core.listClaims({ userId: NEW_PLAYER, kind: "supporter" });
    assert.equal(Waiting.status, "pending");
    assert.match(Waiting.reason ?? "", /No character yet/);
    assert.equal(await Platinum(CREATOR_ACCOUNT), 1000, "the creator's kit does not wait for the player");

    await AddCharacter(NEW_PLAYER);
    Stopped = true;
    await Core.deliverPendingFor(NEW_PLAYER);
    assert.match((await Core.listClaims({ userId: NEW_PLAYER, kind: "supporter" }))[0].reason ?? "", /emergency switch/);

    Stopped = false;
    await Core.deliverPendingFor(NEW_PLAYER);
    const [Paid] = await Core.listClaims({ userId: NEW_PLAYER, kind: "supporter" });
    assert.equal(Paid.status, "granted");
    assert.equal(Paid.reason, undefined);
    assert.equal(Paid.attempts, 3);
    assert.equal(await Platinum(NEW_PLAYER), 1000);
    await assert.rejects(Core.retryClaim(Paid.claimId), (error: unknown) => error instanceof CreatorProgramError && error.code === "CLAIM_NOT_RETRYABLE");
});

test("linking the creator's account later pays the milestones already reached; an archived kit cannot be newly linked", async () => {
    const Core = Program();
    const Kit = await Core.createKit({ name: "Milestone", items: [{ catalogId: PLATINUM, amount: 250 }] }, OPERATOR);
    const Creator = await Core.createCreator({ name: "Late link", milestones: [{ supporters: 1, kitId: Kit.kitId }] }, OPERATOR);
    await Core.createCode({ code: "late", creatorId: Creator.creatorId }, OPERATOR);
    await Core.setCreator(PLAYER_ONE, "late");
    assert.equal((await Core.listClaims({ creatorId: Creator.creatorId })).length, 0, "no account to pay yet");

    await Core.updateCreator(Creator.creatorId, { name: "Late link", userId: CREATOR_ACCOUNT, milestones: Creator.milestones, expectedVersion: 1 }, OPERATOR);
    assert.equal(await Platinum(CREATOR_ACCOUNT), 250);

    const Archived = await Core.updateKit(Kit.kitId, { name: "Milestone", items: Kit.items, archived: true, expectedVersion: 1 }, OPERATOR);
    assert.equal(Archived.archived, true);
    await assert.rejects(Core.createCreator({ name: "New", supporterKitId: Kit.kitId }, OPERATOR),
        (error: unknown) => error instanceof CreatorProgramError && error.code === "KIT_ARCHIVED");
    // The creator that already links it may keep it.
    await Core.updateCreator(Creator.creatorId, { name: "Late link", userId: CREATOR_ACCOUNT, milestones: Creator.milestones, expectedVersion: 2 }, OPERATOR);
    await assert.rejects(Core.createCode({ code: "LATE", creatorId: Creator.creatorId }, OPERATOR),
        (error: unknown) => error instanceof CreatorProgramError && error.code === "CODE_TAKEN");
});

test("[2026-11-07] an unused code and a creator without codes or history can be deleted; used ones are kept (switch them off)", async () => {
    const Core = Program();
    const Refused = (run: Promise<unknown>, code: string) =>
        assert.rejects(run, (error: unknown) => error instanceof CreatorProgramError && error.code === code);

    // Unused: the code goes first, then the creator; the code text is free again.
    const Spare = await Core.createCreator({ name: "Spare" }, OPERATOR);
    const SpareCode = await Core.createCode({ code: "Spare1", creatorId: Spare.creatorId }, OPERATOR);
    await Refused(Core.deleteCreator(Spare.creatorId, { expectedVersion: 1 }), "CREATOR_HAS_CODES");
    await Refused(Core.deleteCode("spare1", { expectedVersion: 2 }), "VERSION_CONFLICT");
    assert.equal((await Core.deleteCode("SPARE1", { expectedVersion: SpareCode.version })).deleted.code, "Spare1");
    await Refused(Core.deleteCode("Spare1", { expectedVersion: 1 }), "CODE_NOT_FOUND");
    await Refused(Core.deleteCreator(Spare.creatorId, { expectedVersion: 5 }), "VERSION_CONFLICT");
    await Core.deleteCreator(Spare.creatorId, { expectedVersion: 1 });
    await Refused(Core.deleteCreator(Spare.creatorId, { expectedVersion: 1 }), "CREATOR_NOT_FOUND");
    const Overview = await Core.overview();
    assert.equal(Overview.creators.some((creator) => creator.creatorId === Spare.creatorId), false);
    assert.equal(Overview.codes.some((code) => code.code === "Spare1"), false);
    const Again = await Core.createCreator({ name: "Spare again" }, OPERATOR);
    await Core.createCode({ code: "spare1", creatorId: Again.creatorId }, OPERATOR);

    // Used: the code a player entered and its creator stay.
    const { Creator, Code } = await Setup(Core);
    assert.equal((await Core.setCreator(PLAYER_ONE, "mysticfox")).success, true);
    await Refused(Core.deleteCode(Code.code, { expectedVersion: Code.version }), "CODE_IN_USE");
    // A second, unused code of the same creator can go; the creator still has supporters and claims.
    const Unused = await Core.createCode({ code: "NeverTyped", creatorId: Creator.creatorId }, OPERATOR);
    await Core.deleteCode(Unused.code, { expectedVersion: 1 });
    await Refused(Core.deleteCreator(Creator.creatorId, { expectedVersion: Creator.version }), "CREATOR_HAS_CODES");
});
