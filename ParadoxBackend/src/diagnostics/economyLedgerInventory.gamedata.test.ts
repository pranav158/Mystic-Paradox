import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { GameDailyWindowKey } from "../bountyState";
import { RunInventoryTransaction } from "../controllers/inventory";
import { AllocatePrestigeShares, InsufficientBalanceError, InsufficientPrestigeProgressError, IsHuntPassClaimSource, PrestigeLevelAllowance, VIP_BOOST_ENTITLEMENT } from "../controllers/wallet";
import { logger } from "../logger";
import { UsePersistenceForTest } from "../persistence";
import { OpenTestRealm, TestRealm } from "../persistence/sqlite/testSupport";
import { Tables } from "../persistence/sqlite/tables";
import { EconomyScope, WaitForEconomyRollups } from "./economyLedgerMonitor";

// The economy ledger inside the real inventory transaction, against a temporary SQLite realm (the same repositories and unit of
// work the SQLite provider uses). Only core code is involved; the P2P authorization of a host's transaction is tested in p2p/.

const USER = "ledger-user-1";
const CHARACTER = "ledger-character-1";
const TODAY = new Date().toISOString().slice(0, 10);
const ROLLUP_ID = `${USER}:${TODAY}:CURRENCY_PLATINUM`;

let Realm: TestRealm;

beforeEach(async () => {
    Realm = OpenTestRealm("ledger-inventory");
    UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
    await Realm.repos.inventories.create({ characterId: CHARACTER, userId: USER, instancedItems: "[]", stackedItems: "[]", revision: 0 });
});

afterEach(async () => {
    await WaitForEconomyRollups();
    UsePersistenceForTest(undefined);
    await Realm.cleanup();
});

async function Transact(transactionId: string, adds: any[], removes: any[], economy?: EconomyScope) {
    return RunInventoryTransaction(USER, CHARACTER, transactionId, [], adds, [], removes, [],
        { ownershipAlreadyValidated: true, economy });
}

/** Captures the monitor's info and warn lines while `body` runs. */
async function CaptureLogs(body: () => Promise<void>): Promise<{ info: string[]; warn: string[] }> {
    const Captured = { info: [] as string[], warn: [] as string[] };
    const Originals = { info: (logger as any).info, warn: (logger as any).warn };
    (logger as any).info = (...args: unknown[]) => { Captured.info.push(String(args[0])); };
    (logger as any).warn = (...args: unknown[]) => { Captured.warn.push(String(args[0])); };
    try {
        await body();
        await WaitForEconomyRollups();
    } finally {
        (logger as any).info = Originals.info;
        (logger as any).warn = Originals.warn;
    }
    return Captured;
}

async function RollupDocument(id: string): Promise<any> {
    return Realm.db.read(undefined, (c) => Tables.economyDaily.get(c, id));
}

test("a Platinum credit is logged once with its balance and source, and a Platinum spend names what it bought", async () => {
    const Logs = await CaptureLogs(async () => {
        await Transact("credit-1", [{ catalogId: "CURRENCY_PLATINUM_EPIC", quantity: 1000 }], [], { source: "INVENTORY_GAMESERVER" });
        await Transact("spend-1", [], [{ catalogId: "CURRENCY_PLATINUM", quantity: 300 }], { source: "STORE", storeSkuId: "SKU_TEST_1" });
    });
    assert.deepEqual(Logs.info.filter((Line) => Line.startsWith("[PlatMon]")), [
        `[PlatMon] credit user=${USER} amount=1000 balanceAfter=1000 source=INVENTORY_GAMESERVER ref=credit-1`,
        `[PlatMon] spend user=${USER} amount=300 balanceAfter=700 source=STORE for=SKU_TEST_1 session=- host=- ref=spend-1`,
    ]);
});

test("a replayed transaction logs and rolls up nothing again", async () => {
    const First = await CaptureLogs(async () => {
        await Transact("credit-replay", [{ catalogId: "CURRENCY_PLATINUM_EPIC", quantity: 50 }], [], { source: "INVENTORY_GAMESERVER" });
    });
    assert.equal(First.info.filter((Line) => Line.startsWith("[PlatMon] credit")).length, 1);
    const Before = await RollupDocument(ROLLUP_ID);
    const Logs = await CaptureLogs(async () => {
        const Replayed = await Transact("credit-replay", [{ catalogId: "CURRENCY_PLATINUM_EPIC", quantity: 50 }], [],
            { source: "INVENTORY_GAMESERVER" });
        assert.ok(Replayed, "the stored result is returned");
    });
    assert.deepEqual(Logs.info.filter((Line) => Line.startsWith("[PlatMon]")), []);
    assert.deepEqual(await RollupDocument(ROLLUP_ID), Before);
});

test("the daily rollup holds the account's credits and spends, by source and by the item bought", async () => {
    await CaptureLogs(async () => {
        await Transact("roll-credit", [{ catalogId: "CURRENCY_PLATINUM_EPIC", quantity: 800 }], [], { source: "INVENTORY_GAMESERVER" });
        await Transact("roll-spend", [], [{ catalogId: "CURRENCY_PLATINUM", quantity: 250 }], { source: "STORE", storeSkuId: "SKU_ROLL" });
    });
    const Doc = await RollupDocument(ROLLUP_ID);
    assert.equal(Doc._id, ROLLUP_ID);
    assert.equal(Doc.userId, USER);
    assert.equal(Doc.day, TODAY);
    assert.equal(Doc.currency, "CURRENCY_PLATINUM");
    assert.equal(Doc.credited, 800);
    assert.equal(Doc.debited, 250);
    assert.equal(Doc.count, 2);
    assert.equal(Doc.bySource.INVENTORY_GAMESERVER.credited, 800);
    assert.equal(Doc.bySource.STORE.debited, 250);
    assert.equal(Doc.byItem.SKU_ROLL.debited, 250);
    assert.ok(typeof Doc.ttlAt === "string" && Date.parse(Doc.ttlAt) > Date.now() + 399 * 24 * 60 * 60 * 1000, "kept about 400 days");
});

test("an overspend is refused with the wallet's error, nothing is logged or rolled up, and the balance is unchanged", async () => {
    await CaptureLogs(async () => {
        await Transact("fund", [{ catalogId: "CURRENCY_PLATINUM_EPIC", quantity: 1000 }], [], { source: "INVENTORY_GAMESERVER" });
    });
    const Before = await RollupDocument(ROLLUP_ID);
    const Logs = await CaptureLogs(async () => {
        await assert.rejects(
            () => Transact("overspend", [], [{ catalogId: "CURRENCY_PLATINUM", quantity: 5000 }], { source: "INVENTORY_HOST", p2pSessionId: "hunt-x", hostAccountId: "host-x" }),
            InsufficientBalanceError
        );
    });
    assert.deepEqual(Logs.info.filter((Line) => Line.startsWith("[PlatMon]")), []);
    assert.deepEqual(await RollupDocument(ROLLUP_ID), Before);
    const Balance = await Realm.repos.wallets.findByUserId(USER);
    assert.equal(Balance?.balances.CURRENCY_PLATINUM_EPIC, 1000, "the spend did not reach the wallet");
});

test("a host's Platinum spend names its session and host, and what the transaction granted", async () => {
    await CaptureLogs(async () => {
        await Transact("host-fund", [{ catalogId: "CURRENCY_PLATINUM_EPIC", quantity: 600 }], [], { source: "INVENTORY_GAMESERVER" });
    });
    const Logs = await CaptureLogs(async () => {
        await Transact("host-spend", [{ catalogId: "BREAK_LERAWR_HIDE", quantity: 2 }],
            [{ catalogId: "CURRENCY_PLATINUM", quantity: 100 }],
            { source: "INVENTORY_HOST", p2pSessionId: "hunt-5", hostAccountId: "host-5" });
    });
    assert.deepEqual(Logs.info.filter((Line) => Line.startsWith("[PlatMon]")), [
        `[PlatMon] spend user=${USER} amount=100 balanceAfter=500 source=INVENTORY_HOST for=BREAK_LERAWR_HIDE:2 session=hunt-5 host=host-5 ref=host-spend`,
    ]);
});

test("a Hunt Pass reward that is not Platinum is logged as a Hunt Pass reward with its transaction", async () => {
    const Logs = await CaptureLogs(async () => {
        await Transact("token-1", [{ catalogId: "TOKEN_HUNTPASS_PRESTIGE_S08A", quantity: 1 }], [], { source: "INVENTORY_GAMESERVER" });
    });
    assert.deepEqual(Logs.info.filter((Line) => Line.startsWith("[HuntPassMon]")), [
        `[HuntPassMon] reward user=${USER} item=TOKEN_HUNTPASS_PRESTIGE_S08A amount=1 source=HUNT_PASS ref=token-1`,
    ]);
});

test("season challenge coins funded by their claim are logged as a QUEST reward", async () => {
    const Now = new Date().toISOString();
    await Realm.repos.bountyStates.saveIfVersion({
        userId: USER,
        bounties: [{ group: "weekly", bounty: { bounty_id: "Challenge_Season43_Week1_Slot1", claimed: true }, claimedAt: Now }],
        draftData: {}, updateVersion: 0, createdAt: Now, updatedAt: Now,
    } as any, undefined);
    const Logs = await CaptureLogs(async () => {
        await RunInventoryTransaction(USER, CHARACTER, "challenge-coins-1", [], [{ catalogId: "CURRENCY_SEASONAL_COIN", quantity: 400 }], [], [], [],
            { ownershipAlreadyValidated: true, allowChallengeRewardFunding: true, economy: { source: "INVENTORY_GAMESERVER" } });
    });
    assert.deepEqual(Logs.info.filter((Line) => Line.startsWith("[HuntPassMon]")), [
        `[HuntPassMon] reward user=${USER} item=CURRENCY_SEASONAL_COIN amount=400 source=QUEST ref=challenge-coins-1`,
    ]);
    const Record = await Realm.repos.bountyStates.get(USER);
    assert.equal(Record?.bounties[0].rewardCredit?.amount, 400, "the claim is credited once");
});

// [2026-10-17] Once per game day (from 17:00 UTC, bountyState.ts GameDailyWindowKey); a second daily's coins the same game day are
// skipped and the transaction kept (it was refused whole, and the game sent it again to be refused again).
test("a claimed daily challenge pays its Cache Coins once per game day; a second daily's coins the same day are skipped, not refused", async () => {
    const DAILY_USER = "economy-daily-user";
    const Now = new Date().toISOString();
    await Realm.repos.bountyStates.saveIfVersion({
        userId: DAILY_USER,
        bounties: [
            { group: "daily", bounty: { bounty_id: "Challenge_Daily_Bronze_KillBlazeFrost", claimed: true }, claimedAt: Now },
            { group: "daily", bounty: { bounty_id: "Challenge_Daily_Bronze_KillBlazeWeapon", claimed: true }, claimedAt: Now },
        ],
        draftData: {}, updateVersion: 0, createdAt: Now, updatedAt: Now,
    } as any, undefined);
    await RunInventoryTransaction(DAILY_USER, CHARACTER, "daily-coins-1", [], [{ catalogId: "CURRENCY_SEASONAL_COIN", quantity: 100 }], [], [], [],
        { ownershipAlreadyValidated: true, allowChallengeRewardFunding: true, economy: { source: "INVENTORY_GAMESERVER" } });
    const Paid = await Realm.repos.bountyStates.get(DAILY_USER);
    assert.equal(Paid?.dailyRewardCreditedOn, GameDailyWindowKey(Date.parse(Now)), "the account records the game day a daily paid");
    assert.equal(Paid?.bounties.filter((Entry) => Entry.rewardCredit).length, 1, "exactly one daily is credited");
    const NotesBefore = (await Realm.repos.wallets.findByUserId(DAILY_USER))?.balances.CURRENCY_NOTES ?? 0;
    await RunInventoryTransaction(DAILY_USER, CHARACTER, "daily-coins-2", [],
        [{ catalogId: "CURRENCY_SEASONAL_COIN", quantity: 100 }, { catalogId: "CURRENCY_NOTES", quantity: 50 }], [], [], [],
        { ownershipAlreadyValidated: true, allowChallengeRewardFunding: true, economy: { source: "INVENTORY_GAMESERVER" } });
    const Wallet = await Realm.repos.wallets.findByUserId(DAILY_USER);
    assert.equal(Wallet?.balances.CURRENCY_SEASONAL_COIN, 100, "the second daily's coins were skipped");
    assert.equal(Wallet?.balances.CURRENCY_NOTES, NotesBefore + 50, "and the rest of its transaction applied");
    assert.equal((await Realm.repos.bountyStates.get(DAILY_USER))?.bounties.filter((Entry) => Entry.rewardCredit).length, 1,
        "still exactly one daily credited");
});

// [2026-10-30] Hunt Pass claims pay their Reward Cache coin (CURRENCY_SEASONAL_COIN) from banked season levels (wallet.ts). The season43
// track's top regular rank is 10,000 XP and each prestige level is 100 XP beyond it, so `Levels` banked levels are 10,000 + 100 x Levels XP.
// A level pays 5 coins (free), 20 more to the premium pass's holder, and the VIP membership doubles the coins of a level.
const SEASON = "season43";
const COIN = "CURRENCY_SEASONAL_COIN";
const WEAPON_TRACK = "PrestigeTrack_Weapon_Sword";
const AETHER_HEART = "CURRENCY_PJM_PRESTIGE_FILLED";
const PREMIUM_PASS = "season43_premium";

async function BankLevels(userId: string, levels: number): Promise<void> {
    await Realm.repos.progressionTracks.increment(userId, SEASON, 10_000 + 100 * levels);
}

/** A running VIP membership: 24 hours from now. */
async function GrantVip(userId: string): Promise<void> {
    await Realm.repos.entitlements.grantOrExtendTimed(userId, VIP_BOOST_ENTITLEMENT, 24, Date.now(), undefined);
}

/** A VIP membership that ended two hours ago (its one hour ran out). */
async function GrantEndedVip(userId: string): Promise<void> {
    await Realm.repos.entitlements.grantOrExtendTimed(userId, VIP_BOOST_ENTITLEMENT, 1, Date.now() - 3 * 60 * 60 * 1000, undefined);
}

async function GrantPremiumPass(userId: string): Promise<void> {
    await Realm.repos.entitlements.grantIfMissing(userId, PREMIUM_PASS, 0, null, undefined);
}

/** One weekly season challenge, claimed and not yet credited: a fundable credit for a season challenge's own coins. */
async function SeedFundableChallenge(userId: string): Promise<void> {
    const Now = new Date().toISOString();
    await Realm.repos.bountyStates.saveIfVersion({
        userId,
        bounties: [{ group: "weekly", bounty: { bounty_id: "Challenge_Season43_Week1_Slot1", claimed: true }, claimedAt: Now }],
        draftData: {}, updateVersion: 0, createdAt: Now, updatedAt: Now,
    } as any, undefined);
}

/** A Hunt Pass claim as the route sends it: a game server's transaction, challenge funding allowed, the claim's source flag set. */
function HuntPassClaim(userId: string, transactionId: string, adds: Array<{ catalogId: string; quantity: number }>) {
    return RunInventoryTransaction(userId, CHARACTER, transactionId, [], adds, [], [], [], {
        ownershipAlreadyValidated: true, allowChallengeRewardFunding: true, huntPassClaimFunding: true,
        economy: { source: "INVENTORY_GAMESERVER" },
    });
}

async function CoinBalance(userId: string): Promise<number> {
    return (await Realm.repos.wallets.findByUserId(userId))?.balances[COIN] ?? 0;
}

async function Claimed(userId: string, progressionId = SEASON): Promise<number> {
    return (await Realm.repos.progressionTracks.get(userId, progressionId))?.prestigeClaimed ?? 0;
}

test("[2026-10-30] a Hunt Pass claim with a fundable season challenge credit is paid from banked prestige, and the credit is left alone", async () => {
    const User = "hunt-pass-credit-user";
    await SeedFundableChallenge(User);
    await BankLevels(User, 1);
    const Logs = await CaptureLogs(async () => {
        await HuntPassClaim(User, "hunt-pass-bank-1", [{ catalogId: COIN, quantity: 5 }]);
    });
    assert.equal(await CoinBalance(User), 5);
    assert.equal(await Claimed(User), 1, "the banked level is claimed");
    assert.equal((await Realm.repos.bountyStates.get(User))?.bounties[0].rewardCredit, undefined, "the challenge credit is not spent");
    assert.deepEqual(Logs.info.filter((Line) => Line.startsWith("[HuntPassMon]")), [
        `[HuntPassMon] reward user=${User} item=${COIN} amount=5 source=HUNT_PASS ref=hunt-pass-bank-1`,
    ]);
});

test("[2026-10-30] a season challenge's own coins still take its credit, and banked prestige is left alone", async () => {
    const User = "challenge-coins-user";
    await SeedFundableChallenge(User);
    await BankLevels(User, 1);
    await RunInventoryTransaction(User, CHARACTER, "challenge-own-coins-1", [], [{ catalogId: COIN, quantity: 400 }], [], [], [],
        { ownershipAlreadyValidated: true, allowChallengeRewardFunding: true, economy: { source: "INVENTORY_GAMESERVER" } });
    assert.equal(await CoinBalance(User), 400);
    assert.equal(await Claimed(User), 0, "no prestige level is used");
    assert.equal((await Realm.repos.bountyStates.get(User))?.bounties[0].rewardCredit?.amount, 400, "the challenge is credited");
});

test("[2026-10-30] the VIP membership doubles a level's coins: one banked level pays 10 and refuses 20", async () => {
    const User = "hunt-pass-vip-user";
    await GrantVip(User);
    await BankLevels(User, 1);
    await assert.rejects(() => HuntPassClaim(User, "vip-refused-1", [{ catalogId: COIN, quantity: 20 }]), InsufficientPrestigeProgressError);
    assert.equal(await CoinBalance(User), 0, "the refused claim paid nothing");
    assert.equal(await Claimed(User), 0);
    await HuntPassClaim(User, "vip-paid-1", [{ catalogId: COIN, quantity: 10 }]);
    assert.equal(await CoinBalance(User), 10);
    assert.equal(await Claimed(User), 1);
});

test("[2026-10-30] the VIP and premium rates count for a Hunt Pass claim only: another grant drawing on the bank is paid 5 a level", async () => {
    const User = "bank-other-grant-user";
    await GrantVip(User);
    await GrantPremiumPass(User);
    await BankLevels(User, 1);
    await assert.rejects(() => RunInventoryTransaction(User, CHARACTER, "other-grant-refused-1", [], [{ catalogId: COIN, quantity: 10 }], [], [], [],
        { ownershipAlreadyValidated: true, allowChallengeRewardFunding: true, economy: { source: "INVENTORY_GAMESERVER" } }),
        InsufficientPrestigeProgressError);
    assert.equal(await Claimed(User), 0);
    await RunInventoryTransaction(User, CHARACTER, "other-grant-paid-1", [], [{ catalogId: COIN, quantity: 5 }], [], [], [],
        { ownershipAlreadyValidated: true, allowChallengeRewardFunding: true, economy: { source: "INVENTORY_GAMESERVER" } });
    assert.equal(await CoinBalance(User), 5);
    assert.equal(await Claimed(User), 1);
});

test("[2026-10-30] without the VIP membership a level pays 5 coins: 10 for one level is refused", async () => {
    const User = "hunt-pass-base-user";
    await BankLevels(User, 1);
    await assert.rejects(() => HuntPassClaim(User, "base-refused-1", [{ catalogId: COIN, quantity: 10 }]), InsufficientPrestigeProgressError);
    await HuntPassClaim(User, "base-paid-1", [{ catalogId: COIN, quantity: 5 }]);
    assert.equal(await CoinBalance(User), 5);
    assert.equal(await Claimed(User), 1);
});

test("[2026-10-30] the premium pass adds the track's premium coins to each level: one level pays 25, and 30 is refused", async () => {
    const User = "hunt-pass-premium-user";
    await GrantPremiumPass(User);
    await BankLevels(User, 1);
    await assert.rejects(() => HuntPassClaim(User, "premium-refused-1", [{ catalogId: COIN, quantity: 30 }]), InsufficientPrestigeProgressError);
    await HuntPassClaim(User, "premium-paid-1", [{ catalogId: COIN, quantity: 25 }]);
    assert.equal(await CoinBalance(User), 25);
    assert.equal(await Claimed(User), 1);
});

test("[2026-10-30] a premium holder's free and premium coins of one level may arrive as two adds: they are paid as one claim of one level", async () => {
    const User = "hunt-pass-split-user";
    await GrantPremiumPass(User);
    await BankLevels(User, 1);
    await HuntPassClaim(User, "premium-split-1", [{ catalogId: COIN, quantity: 5 }, { catalogId: COIN, quantity: 20 }]);
    assert.equal(await CoinBalance(User), 25);
    assert.equal(await Claimed(User), 1, "one level, claimed once");
});

test("[2026-10-30] the VIP membership with the premium pass pays 50 a level: 60 is refused for one level", async () => {
    const User = "hunt-pass-vip-premium-user";
    await GrantVip(User);
    await GrantPremiumPass(User);
    await BankLevels(User, 1);
    await assert.rejects(() => HuntPassClaim(User, "vip-premium-refused-1", [{ catalogId: COIN, quantity: 60 }]), InsufficientPrestigeProgressError);
    await HuntPassClaim(User, "vip-premium-paid-1", [{ catalogId: COIN, quantity: 50 }]);
    assert.equal(await CoinBalance(User), 50);
    assert.equal(await Claimed(User), 1);
});

test("[2026-10-30] a claim takes whole levels: 25 coins at 10 a level claim three levels, and 30 over two banked levels is refused", async () => {
    const User = "hunt-pass-levels-user";
    await GrantVip(User);
    await BankLevels(User, 3);
    await HuntPassClaim(User, "levels-paid-1", [{ catalogId: COIN, quantity: 25 }]);
    assert.equal(await CoinBalance(User), 25);
    assert.equal(await Claimed(User), 3, "ceil(25 / 10) levels");

    const Other = "hunt-pass-levels-user-2";
    await GrantVip(Other);
    await BankLevels(Other, 2);
    await assert.rejects(() => HuntPassClaim(Other, "levels-refused-1", [{ catalogId: COIN, quantity: 30 }]), InsufficientPrestigeProgressError);
    assert.equal(await Claimed(Other), 0, "more than the banked levels pay is refused, and claims no level");
});

test("[2026-10-30] an ended VIP membership pays no bonus: one level pays 5, and 10 is refused", async () => {
    const User = "hunt-pass-ended-vip-user";
    await GrantEndedVip(User);
    await BankLevels(User, 1);
    await assert.rejects(() => HuntPassClaim(User, "ended-vip-refused-1", [{ catalogId: COIN, quantity: 10 }]), InsufficientPrestigeProgressError);
    await HuntPassClaim(User, "ended-vip-paid-1", [{ catalogId: COIN, quantity: 5 }]);
    assert.equal(await CoinBalance(User), 5);
});

test("[2026-10-30] Aether Hearts are paid one per banked level, with no VIP or premium bonus", async () => {
    const User = "aether-heart-user";
    await GrantVip(User);
    await GrantPremiumPass(User);
    await Realm.repos.progressionTracks.increment(User, WEAPON_TRACK, 1);
    await assert.rejects(() => RunInventoryTransaction(User, CHARACTER, "heart-refused-1", [], [{ catalogId: AETHER_HEART, quantity: 2 }], [], [], [],
        { ownershipAlreadyValidated: true }), InsufficientPrestigeProgressError);
    await RunInventoryTransaction(User, CHARACTER, "heart-paid-1", [], [{ catalogId: AETHER_HEART, quantity: 1 }], [], [], [],
        { ownershipAlreadyValidated: true });
    assert.equal((await Realm.repos.wallets.findByUserId(User))?.balances[AETHER_HEART], 1);
    assert.equal(await Claimed(User, WEAPON_TRACK), 1);
});

test("[2026-10-30] the Hunt Pass claim label and the per-level allowance", () => {
    assert.equal(IsHuntPassClaimSource("Progression Track season43 Claim Rewards"), true);
    assert.equal(IsHuntPassClaimSource("Progression_Track_season43_Claim_Rewards"), true, "the spaces may come as '_'");
    assert.equal(IsHuntPassClaimSource("Progression Track PrestigeTrack_Weapon_Sword Claim Rewards"), true);
    assert.equal(IsHuntPassClaimSource("UBountyComponent::OnClaimBountyComplete"), false);
    assert.equal(IsHuntPassClaimSource("Progression Track season43 Claim"), false);
    assert.equal(IsHuntPassClaimSource("convert_aethersparks_to_aetherhearts"), false);
    assert.equal(IsHuntPassClaimSource(undefined), false);
    assert.equal(IsHuntPassClaimSource(5), false);

    const Coin = { rewardQuantityPerLevel: 5, premiumRewardQuantityPerLevel: 20 };
    assert.equal(PrestigeLevelAllowance(Coin, false, 0), 5);
    assert.equal(PrestigeLevelAllowance(Coin, true, 0), 25);
    assert.equal(PrestigeLevelAllowance(Coin, false, 100), 10);
    assert.equal(PrestigeLevelAllowance(Coin, true, 100), 50);
    assert.equal(PrestigeLevelAllowance({ rewardQuantityPerLevel: 1, premiumRewardQuantityPerLevel: 0 }, false, 0), 1, "Aether Hearts pay one a level");
});

async function PremiumClaimed(userId: string): Promise<number | undefined> {
    return (await Realm.repos.progressionTracks.get(userId, SEASON))?.prestigePremiumClaimed;
}

test("[2026-11-06] a level claimed free before the pass was bought still pays its premium share, once", async () => {
    const User = "hunt-pass-bought-later-user";
    await BankLevels(User, 3);
    await HuntPassClaim(User, "free-before-pass-1", [{ catalogId: COIN, quantity: 10 }]);
    assert.equal(await Claimed(User), 2, "two free shares");
    assert.equal(await PremiumClaimed(User), 0, "no premium share paid, and the count is written");

    await GrantPremiumPass(User);
    // The game claims the premium share of every level reached once the pass is bought: 3 levels x 20, and level 3 free share apart.
    await HuntPassClaim(User, "elite-after-pass-1", [{ catalogId: COIN, quantity: 60 }]);
    assert.equal(await CoinBalance(User), 70);
    assert.equal(await PremiumClaimed(User), 3);
    await HuntPassClaim(User, "elite-after-pass-2", [{ catalogId: COIN, quantity: 5 }]);
    assert.equal(await CoinBalance(User), 75);
    assert.equal(await Claimed(User), 3);
    await assert.rejects(() => HuntPassClaim(User, "elite-after-pass-3", [{ catalogId: COIN, quantity: 5 }]), InsufficientPrestigeProgressError,
        "nothing is paid twice");
});

test("[2026-11-06] Zingor: 10 levels claimed free, the pass bought at 14: its 280 are the 14 premium shares, and the 4 free shares stay", async () => {
    const User = "hunt-pass-zingor-shape-user";
    await BankLevels(User, 14);
    await HuntPassClaim(User, "zingor-free-1", [{ catalogId: COIN, quantity: 50 }]);
    assert.equal(await Claimed(User), 10);
    await GrantPremiumPass(User);
    await HuntPassClaim(User, "zingor-elite-1", [{ catalogId: COIN, quantity: 280 }]);
    assert.equal(await CoinBalance(User), 330);
    assert.equal(await PremiumClaimed(User), 14, "the premium share of every level");
    assert.equal(await Claimed(User), 10, "the 4 new levels free shares are left for their own claim");
    await HuntPassClaim(User, "zingor-elite-2", [{ catalogId: COIN, quantity: 20 }]);
    assert.equal(await Claimed(User), 14);
    await assert.rejects(() => HuntPassClaim(User, "zingor-elite-3", [{ catalogId: COIN, quantity: 5 }]), InsufficientPrestigeProgressError);
});

test("[2026-11-06] an older row of a pass holder counts no premium share as paid: the premium shares of its claimed levels are paid once", async () => {
    const User = "hunt-pass-legacy-holder-user";
    await BankLevels(User, 2);
    assert.equal(await Realm.repos.progressionTracks.claimPrestigeLevels(User, SEASON, 0, 2, 10_200), true, "an older claim: no premium count");
    await GrantPremiumPass(User);
    await HuntPassClaim(User, "legacy-holder-1", [{ catalogId: COIN, quantity: 40 }]);
    assert.equal(await CoinBalance(User), 40);
    assert.equal(await PremiumClaimed(User), 2);
    await assert.rejects(() => HuntPassClaim(User, "legacy-holder-2", [{ catalogId: COIN, quantity: 20 }]), InsufficientPrestigeProgressError,
        "and only once");
});

test("[2026-11-06] Peachy: a holder's free share claimed alone consumed the whole level before; its premium share (VIP: 40) is paid", async () => {
    const User = "hunt-pass-peachy-shape-user";
    await GrantVip(User);
    await GrantPremiumPass(User);
    await BankLevels(User, 1);
    assert.equal(await Realm.repos.progressionTracks.claimPrestigeLevels(User, SEASON, 0, 1, 10_100), true, "the old claim of the free share alone");
    await HuntPassClaim(User, "peachy-premium-1", [{ catalogId: COIN, quantity: 40 }]);
    assert.equal(await CoinBalance(User), 40);
    assert.equal(await PremiumClaimed(User), 1);
});

test("[2026-11-06] an older row without the pass counts its claimed levels as free-only: a later free claim keeps their premium shares", async () => {
    const User = "hunt-pass-legacy-free-user";
    await BankLevels(User, 3);
    assert.equal(await Realm.repos.progressionTracks.claimPrestigeLevels(User, SEASON, 0, 2, 10_200), true);
    await HuntPassClaim(User, "legacy-free-1", [{ catalogId: COIN, quantity: 5 }]);
    assert.equal(await Claimed(User), 3);
    assert.equal(await PremiumClaimed(User), 0);
    await GrantPremiumPass(User);
    await HuntPassClaim(User, "legacy-free-elite-1", [{ catalogId: COIN, quantity: 60 }]);
    assert.equal(await CoinBalance(User), 65);
});

test("[2026-11-06] a pass holder claim of new levels takes whole levels, as before", async () => {
    const User = "hunt-pass-holder-new-levels-user";
    await GrantPremiumPass(User);
    await BankLevels(User, 2);
    await HuntPassClaim(User, "holder-new-1", [{ catalogId: COIN, quantity: 50 }]);
    assert.equal(await Claimed(User), 2);
    assert.equal(await PremiumClaimed(User), 2);
});

test("[2026-11-06] the share allocation", () => {
    assert.deepEqual(AllocatePrestigeShares(280, 4, 5, 14, 20), { free: 0, premium: 14 }, "premium shares only");
    assert.deepEqual(AllocatePrestigeShares(100, 4, 5, 4, 20), { free: 4, premium: 4 }, "4 new levels: whole levels");
    assert.deepEqual(AllocatePrestigeShares(25, 1, 5, 1, 20), { free: 1, premium: 1 }, "one whole level");
    assert.deepEqual(AllocatePrestigeShares(25, 3, 10, 0, 0), { free: 3, premium: 0 }, "ceil(25 / 10) free shares");
    assert.deepEqual(AllocatePrestigeShares(5, 0, 5, 1, 20), { free: 0, premium: 1 }, "no free share left: a premium share covers it");
    assert.deepEqual(AllocatePrestigeShares(7, 2, 5, 2, 20), { free: 2, premium: 0 }, "the cheaper share covers a remainder");
    assert.deepEqual(AllocatePrestigeShares(40, 0, 5, 2, 20), { free: 0, premium: 2 });
    assert.deepEqual(AllocatePrestigeShares(100, 2, 10, 2, 40), { free: 2, premium: 2 }, "VIP: 50 a level");
});
