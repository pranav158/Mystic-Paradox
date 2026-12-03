/*
 * Original work Copyright (C) 2026 gwog :3 (SyST3MDeV/Undaunted)
 * Modified work Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 *
 * Licensed under the GNU Affero General Public License v3.0.
 * You may obtain a copy of the License at the root of this repository.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { ClientSession } from "mongodb";
import { GetRepositories } from "../persistence";
import { IsValidBalanceCatalogId } from "../persistence/contracts/WalletRepository";
import { logger } from "../logger";
import { loadGameData } from "../gameData/loader";
import { PLATINUM_AGGREGATE_ID, ProjectBalances, ResolvePlatinumSpend, SumPlatinum } from "../platinumWallet";
import { MonitorPrestigeFunding, PrestigeSourceState } from "../diagnostics/economyMonitor";
import { EconomyLedger, IsPlatinumMovement } from "../diagnostics/economyLedgerMonitor";
import { FundChallengeReward, IsDailyChallengeRewardLimited } from "./challengeRewards";
import { DoesUserHoldEntitlement } from "./entitlements";

const NO_PLAYER_SENTINEL = "INVALID";

// Starter grant seeded once, when a wallet is first created (first login / first balance query).
// Currency catalog IDs verified from the runtime catalog export (Items_Analysis/catalog_1_12.jsonl):
//   CURRENCY_NOTES      = "Rams" (main soft currency)
//   CURRENCY_PJM_WEAPON = Combat Merit (Slayer's Path weapon branch)  [icon ui_icon_merit_combat]
//   CURRENCY_PJM_*      = the other Slayer's Path merit branches
export const STARTER_WALLET: Record<string, number> = {
    CURRENCY_NOTES: 5000,
    CURRENCY_PJM_WEAPON: 50,
    CURRENCY_PJM_ARMOR: 50,
    CURRENCY_PJM_ALCHEMY: 50,
    CURRENCY_PJM_AIRSHIP: 50,
    CURRENCY_PJM_FISHING: 50,
};

// Returns the full balance map for a user, auto-creating the wallet with the starter grant on first access.
// Accepts an optional Mongo session so it can participate in a caller's transaction (see
// controllers/inventory.ts RunInventoryTransaction) instead of always writing outside one.
export async function GetWallet(userId: string, session?: ClientSession): Promise<Record<string, number>> {
    if (!userId || userId === NO_PLAYER_SENTINEL) return {};

    // A balance request may race character creation (or another first balance request). Use one
    // $setOnInsert upsert instead of find-then-insert so the starter wallet is created exactly
    // once and a pre-existing balance row is always adopted unchanged.
    const Wallet = await GetRepositories().wallets.createIfMissing(
        { userId, balances: { ...STARTER_WALLET } },
        session
    );
    return Wallet.balances;
}

export async function GetBalance(userId: string, catalogId: string, session?: ClientSession): Promise<number> {
    const Wallet = await GetWallet(userId, session);
    return Wallet[catalogId] ?? 0;
}

// [hardening] Thrown when a debit would drive a balance negative — the caller (controller/route)
// is expected to catch this and reject the request with an error response, never silently clamp.
export class InsufficientBalanceError extends Error {
    constructor(userId: string, catalogId: string, delta: number, currentBalance: number) {
        super(`Insufficient balance: user ${userId} has ${currentBalance} of ${catalogId}, cannot apply delta ${delta}`);
        this.name = "InsufficientBalanceError";
    }
}

// Applies a signed delta to one currency atomically ($inc, never read-modify-write) and persists.
// Debits that would drive the balance negative are REJECTED (throws InsufficientBalanceError),
// never clamped to zero. Returns the new balance. Accepts an optional session for transactional
// callers (same reasoning as GetWallet above).
export async function AddCurrency(userId: string, catalogId: string, delta: number, session?: ClientSession): Promise<number> {
    if (!userId || userId === NO_PLAYER_SENTINEL || !catalogId || !Number.isFinite(delta) || delta === 0) {
        return await GetBalance(userId, catalogId, session);
    }

    // Field-path safety: catalogId becomes a `balances.<catalogId>` Mongo field path in the repo.
    // Reject anything that isn't a strict identifier here too, so an unsafe id is caught before
    // any wallet auto-create/read happens (the repo enforces the same rule authoritatively).
    if (!IsValidBalanceCatalogId(catalogId)) {
        throw new Error(`Refusing currency change: unsafe balance catalogId ${JSON.stringify(catalogId)}`);
    }

    const Wallets = GetRepositories().wallets;

    // Fast path for the overwhelmingly common case: the wallet already exists. The old path always
    // performed createIfMissing/findOneAndUpdate before the guarded $inc, adding one full Mongo
    // round trip to every successful store purchase. `$inc` creates a missing balance field on an
    // existing wallet, so try the authoritative mutation first and only recover a truly absent
    // wallet on the slow path below.
    let Updated = await Wallets.incrementBalance(userId, catalogId, delta, session);
    if (Updated == undefined) {
        let Existing = await Wallets.findByUserId(userId, session);
        if (Existing == undefined) {
            await Wallets.createIfMissing({ userId, balances: { ...STARTER_WALLET } }, session);
            Updated = await Wallets.incrementBalance(userId, catalogId, delta, session);
            if (Updated != undefined) {
                const Next = Updated.balances[catalogId] ?? 0;
                logger.info(`[Wallet] ${userId} ${catalogId} ${delta >= 0 ? "+" : ""}${delta} -> ${Next}`);
                return Next;
            }
            Existing = await Wallets.findByUserId(userId, session);
        }

        // For a negative delta the guarded update normally reaches here because the current balance
        // is insufficient. Read only on this error path; successful existing-wallet mutations stay
        // at one database operation.
        const CurrentBalance = Existing?.balances[catalogId] ?? 0;
        throw new InsufficientBalanceError(userId, catalogId, delta, CurrentBalance);
    }

    const Next = Updated.balances[catalogId] ?? 0;
    logger.info(`[Wallet] ${userId} ${catalogId} ${delta >= 0 ? "+" : ""}${delta} -> ${Next}`);
    return Next;
}

// [hardening 2026-07-26] Some reward currencies are not ordinary earned-per-hunt grants — the
// vendored 1.12 `progression_config.json` (the same file GET /progression/config serves, already
// used for rank curves in controllers/progression.ts) models CURRENCY_PJM_PRESTIGE_FILLED
// ("Aether Hearts") explicitly as a PER-LEVEL claim reward on the PrestigeTrack_Weapon_* tracks:
// each track carries `prestige.xp_per_level` and `prestige.free_rewards.stacked_items`, i.e.
// "every N progress on this track banks one reforge level, each level pays out this reward."
// (CURRENCY_PJM_PRESTIGE_EMPTY / "Aether Shards" has no such entry anywhere in this file — it is
// an ordinary earned currency, confirmed granted alongside Rams/Merit in real hunt-completion
// [INV-CAP] captures with no cost attached, and is deliberately left ungated here.)
//
// Investigation (2026-07-26, reforge/cell-fuse duplication report): no reforge transaction has
// ever been implemented server-side (see Progress/20_REFORGE.md — "no complete reforge
// transaction exists", "Not implemented: Atomic cost + reset + prestige increment transaction").
// Every real [INV-CAP] capture of a CURRENCY_PJM_PRESTIGE_FILLED grant carries `removeStacked=[]`
// - there has never been a cost tied to it. Whatever client action requests this reward therefore
// succeeded unconditionally and unlimited times (10 activations -> 10x the grant, confirmed by
// the user). This closes that at the one choke point every such grant must pass through
// regardless of which upstream action/endpoint asks for it: crediting a gated reward currency now
// requires atomically consuming real banked progress on the track(s) configured to pay it out, in
// the SAME transaction as the credit. Once consumed, progress is gone — repeating the same action
// with no further hunts played correctly fails with InsufficientPrestigeProgressError.
//
// The request has no way to say which specific weapon was reforged (no reforge endpoint/contract
// has ever been captured from real traffic), so this cannot attribute consumption to one exact
// weapon. It instead enforces the account-wide invariant that actually matters for closing the
// dupe: you cannot receive more of a gated reward than you have collectively banked, draining
// whichever eligible tracks have progress, in a fixed order, until the requested amount is
// covered or rejected.
// capXp: the cumulative XP of the path's top regular rank. Prestige levels only exist past it (the game's rank maths,
// FUN_140E53760: rank = maxRank + (progress - capXp) / xp_per_level) - 10,000 for season43's 100 ranks, 0 for a
// PrestigeTrack_Weapon_* (one 0-XP requirement), whose prestige level is therefore its progress, the reforge count.
// [2026-10-30] What one banked level of a track pays, per currency: its free reward (every account) and its premium reward (an account
// holding the track's premium pass, premium_gating_entitlement). Every season track pays both in one currency today; a premium-only
// currency would have a free quantity of 0. premiumGatingEntitlement is "" when the track has no premium pass.
type PrestigeRewardSource = {
    progressionId: string;
    xpPerLevel: number;
    rewardQuantityPerLevel: number;
    premiumRewardQuantityPerLevel: number;
    premiumGatingEntitlement: string;
    capXp: number;
};

function BuildPrestigeRewardSources(): Map<string, PrestigeRewardSource[]> {
    const ByRewardCatalogId = new Map<string, PrestigeRewardSource[]>();
    const Paths: any[] = loadGameData<any>("progression_config.json")?.payload?.paths ?? [];

    for (const Path of Paths) {
        const ProgressionId = Path?.progression_id;
        const XpPerLevel = Number(Path?.prestige?.xp_per_level);
        if (typeof ProgressionId !== "string" || !Number.isFinite(XpPerLevel) || XpPerLevel <= 0) continue;
        const CapXp = (Array.isArray(Path?.requirements) ? Path.requirements : [])
            .reduce((Sum: number, Requirement: any) => Sum + (Number(Requirement?.xp_required) || 0), 0);
        const PremiumGatingEntitlement = typeof Path?.premium_gating_entitlement === "string" ? Path.premium_gating_entitlement : "";

        // The free and premium units of one level, per currency (a currency named twice in one list is summed).
        const PerLevel = new Map<string, { free: number; premium: number }>();
        const AddUnits = (Items: any[], Field: "free" | "premium"): void => {
            for (const Reward of Items) {
                const RewardCatalogId = Reward?.catalog_id;
                const RewardQuantityPerLevel = Number(Reward?.quantity);
                if (typeof RewardCatalogId !== "string" || !Number.isFinite(RewardQuantityPerLevel) || RewardQuantityPerLevel <= 0) continue;
                const Units = PerLevel.get(RewardCatalogId) ?? { free: 0, premium: 0 };
                Units[Field] += RewardQuantityPerLevel;
                PerLevel.set(RewardCatalogId, Units);
            }
        };
        AddUnits(Path?.prestige?.free_rewards?.stacked_items ?? [], "free");
        AddUnits(Path?.prestige?.premium_rewards?.stacked_items ?? [], "premium");

        for (const [RewardCatalogId, Units] of PerLevel) {
            const List = ByRewardCatalogId.get(RewardCatalogId) ?? [];
            List.push({ progressionId: ProgressionId, xpPerLevel: XpPerLevel, rewardQuantityPerLevel: Units.free,
                premiumRewardQuantityPerLevel: Units.premium, premiumGatingEntitlement: PremiumGatingEntitlement, capXp: CapXp });
            ByRewardCatalogId.set(RewardCatalogId, List);
        }
    }

    return ByRewardCatalogId;
}

// Built on first use, so importing the wallet does not need game data.
let PrestigeSourcesCache: Map<string, PrestigeRewardSource[]> | undefined;
function PrestigeSourcesByRewardCatalogId(): Map<string, PrestigeRewardSource[]> {
    return PrestigeSourcesCache ??= BuildPrestigeRewardSources();
}

// [diagnostics 2026-10-10] For diagnostics/economyMonitor.ts: which catalog ids are gated rewards, and which
// progression tracks fund them. Never throw (a missing game-data file means "nothing is gated").
export function IsPrestigeGatedReward(catalogId: string): boolean {
    try { return (PrestigeSourcesByRewardCatalogId().get(catalogId)?.length ?? 0) > 0; } catch { return false; }
}

let PrestigeSourceTrackIdsCache: Set<string> | undefined;
export function IsPrestigeSourceTrack(progressionId: string): boolean {
    try {
        PrestigeSourceTrackIdsCache ??= new Set([...PrestigeSourcesByRewardCatalogId().values()].flat().map((Source) => Source.progressionId));
        return PrestigeSourceTrackIdsCache.has(progressionId);
    } catch {
        return false;
    }
}

export class InsufficientPrestigeProgressError extends Error {
    constructor(userId: string, catalogId: string, requestedQuantity: number, availableQuantity: number) {
        super(`Insufficient banked prestige: user ${userId} requested ${requestedQuantity} of ${catalogId} but only ${availableQuantity} banked across eligible tracks`);
        this.name = "InsufficientPrestigeProgressError";
    }
}

// [2026-10-30] The VIP membership (entitlement ent_boost_vip, timed) pays more of the seasonal coin: the game multiplies such a currency's
// reward by (1 + percent / 100) for a member, in a Hunt Pass claim as in the challenges. This table lists the currencies that bonus applies
// to, with its percent, and mirrors the game's own currency table: a currency not listed here is paid without the bonus.
export const VIP_BOOST_ENTITLEMENT = "ent_boost_vip";
export const VIP_CURRENCY_BONUS_PERCENT: Readonly<Record<string, number>> = {
    CURRENCY_SEASONAL_COIN: 100,
};

function VipBonusPercentOf(catalogId: string): number {
    return Object.prototype.hasOwnProperty.call(VIP_CURRENCY_BONUS_PERCENT, catalogId) ? VIP_CURRENCY_BONUS_PERCENT[catalogId] : 0;
}

/**
 * [2026-10-30] Units of a currency that one banked level of a track pays an account: the free reward, plus the premium reward when the
 * account holds the track's premium pass, times (1 + percent / 100) for the VIP membership. `vipPercentHeld` is 0 when the membership is
 * not held or the currency has no bonus. Whole units, rounded down, so a claim is always a whole number of units per level.
 */
export function PrestigeLevelAllowance(source: { rewardQuantityPerLevel: number; premiumRewardQuantityPerLevel: number },
    premiumHeld: boolean, vipPercentHeld: number): number {
    const Base = source.rewardQuantityPerLevel + (premiumHeld ? source.premiumRewardQuantityPerLevel : 0);
    return Math.floor(Base * (100 + vipPercentHeld) / 100);
}

/** [2026-11-06] Units one share of a banked level pays: its free reward, or its premium reward, times (1 + percent / 100) for the VIP
 *  membership, rounded down. A level held with the premium pass pays both shares. */
export function PrestigeShareAllowance(units: number, vipPercentHeld: number): number {
    return Math.floor(units * (100 + vipPercentHeld) / 100);
}

/**
 * [2026-11-06] Which banked shares pay `units`: `freeShares` free shares of `freeUnit` each and `premiumShares` premium shares of
 * `premiumUnit` each are unpaid (a premium share only while the pass is held). Premium shares first, as many as fit, then free shares;
 * a remainder smaller than a share takes the smallest share that covers it. A claim of new levels gets as many of each (its levels
 * are the only unpaid premium shares), and the game's claim made once the pass is bought (the premium share of every level reached,
 * without the free shares) gets premium shares only, so the free shares stay for the free claim that follows. The premium unit is a
 * multiple of the free one (5 and 20, or 10 and 40 with the VIP bonus), so this pays exactly whenever exact is possible. `units` must
 * not exceed what the shares pay. The counts are levels in order, so a share count is all that is stored (prestigeClaimed for the free
 * share, prestigePremiumClaimed for the premium share).
 */
export function AllocatePrestigeShares(units: number, freeShares: number, freeUnit: number, premiumShares: number, premiumUnit: number):
    { free: number; premium: number } {
    let Left = units;
    let Free = 0;
    let Premium = 0;
    if (premiumUnit > 0 && Left > 0) {
        const Take = Math.min(premiumShares - Premium, Math.floor(Left / premiumUnit));
        Premium += Take;
        Left -= Take * premiumUnit;
    }
    if (freeUnit > 0 && Left > 0) {
        const Take = Math.min(freeShares - Free, Math.floor(Left / freeUnit));
        Free += Take;
        Left -= Take * freeUnit;
    }
    if (Left > 0) {
        // Every pool with a share left is now worth more than the remainder: one share of the cheapest covers it.
        const FreeLeft = freeUnit > 0 && Free < freeShares;
        const PremiumLeft = premiumUnit > 0 && Premium < premiumShares;
        if (FreeLeft && (!PremiumLeft || freeUnit <= premiumUnit)) Free += 1;
        else if (PremiumLeft) Premium += 1;
    }
    return { free: Free, premium: Premium };
}

// [2026-10-30] A Hunt Pass track claim's inventory transaction source: "Progression Track <progressionId> Claim Rewards", the game's label
// (its spaces may come as '_', read as activityRules.ts ConvertedItemKindOf reads them). Its coins are paid from banked prestige only: a
// season challenge's credit never funds them (ApplyCurrencyDeltas, huntPassClaimFunding).
export function IsHuntPassClaimSource(source: unknown): boolean {
    return typeof source === "string" && /^progression track .+ claim rewards$/.test(source.replace(/_/g, " ").trim().toLowerCase());
}

// Claims unpaid prestige levels (past the top rank) to fund a grant of `catalogId`. A no-op
// for any catalogId that isn't a configured prestige-claim reward (i.e. every other currency,
// including Aether Shards, is unaffected). Throws InsufficientPrestigeProgressError — aborting
// the caller's whole transaction, same as InsufficientBalanceError does for an ordinary overspend
// - if the account has not banked enough progress to justify the requested quantity.
// [2026-10-30] Each banked level pays its allowance (PrestigeLevelAllowance): the free units, the premium units when the track's premium pass
// is held, and the VIP bonus on a VIP currency. A claim is covered by whole shares (AllocatePrestigeShares), never more than are banked, and
// a claim above what the banked shares pay is refused. The premium units and the VIP bonus count for a Hunt Pass track claim only
// (`huntPassClaim`, the game's own claim of its levels); any other grant drawing on the bank is paid the free units.
// [2026-11-06] A track with a premium pass counts the free and the premium share of its levels apart (prestigeClaimed,
// prestigePremiumClaimed), so the premium share of a level claimed before the pass was bought is still paid once.
async function SpendBankedPrestigeForReward(userId: string, catalogId: string, quantity: number, session?: ClientSession,
    huntPassClaim = false): Promise<void> {
    const Sources = PrestigeSourcesByRewardCatalogId().get(catalogId);
    if (Sources == undefined || Sources.length === 0 || !Number.isFinite(quantity) || quantity <= 0) return;

    // Entitlements are read at the grant, once per name for this claim, inside the caller's transaction.
    const NowMs = Date.now();
    const Held = new Map<string, boolean>();
    const Holds = async (Name: string): Promise<boolean> => {
        if (!Held.has(Name)) Held.set(Name, await DoesUserHoldEntitlement(userId, Name, NowMs, session));
        return Held.get(Name) === true;
    };
    const VipPercent = VipBonusPercentOf(catalogId);
    const VipPercentHeld = (huntPassClaim && VipPercent > 0 && await Holds(VIP_BOOST_ENTITLEMENT)) ? VipPercent : 0;

    let Remaining = quantity;
    const Claims: { progressionId: string; freeBefore: number; premiumStored: number | undefined; premiumBefore: number;
        free: number; premium: number; minProgress: number; split: boolean }[] = [];
    let TotalAvailable = 0;
    const Observed: PrestigeSourceState[] = [];
    const Allowances: string[] = [];

    for (const Source of Sources) {
        const Track = await GetRepositories().progressionTracks.get(userId, Source.progressionId, session);
        // [1.14.7 2026-10-11] Paying a prestige reward never spends progress any more: progress is what the game reads
        // back as the track's rank (a weapon's reforge count, the Hunt Pass bar), and spending it lowered both. Paid
        // levels are counted instead (prestigeClaimed), each level paying once, and only levels past the top regular
        // rank count (capXp) - the old rule counted season43 coins from XP 0, 5 coins per 100 XP, and then took the XP.
        const FreeBefore = Track?.prestigeClaimed ?? 0;
        const PrestigeLevels = Math.floor(Math.max(0, (Track?.progress ?? 0) - Source.capXp) / Source.xpPerLevel);
        // [2026-11-06, Zingor's "server error" on an Elite claim] A track with a premium pass counts its two shares apart: a level claimed
        // free before the pass was bought still owes its premium share, which the game claims for every level once the pass is bought.
        // One count for both refused that whole claim (Elite rewards included), the premium share of every free-claimed level counting as
        // paid. A row without a premium count yet counts no premium share as paid: the old single count could not tell (a level claimed
        // before the pass was bought, or a holder's free share claimed alone, consumed the whole level: 59 accounts bought the pass after
        // the 1 Nov reset, several after claiming levels). The game claims a premium share only once (it keeps its own record of what it
        // claimed), so a premium share is paid once; from the first claim on, the count is stored.
        const Split = Source.premiumRewardQuantityPerLevel > 0 && Source.premiumGatingEntitlement !== "";
        const PremiumHeld = huntPassClaim && Split && await Holds(Source.premiumGatingEntitlement);
        const PremiumStored = Split ? Track?.prestigePremiumClaimed : undefined;
        const PremiumBefore = PremiumStored ?? 0;
        const FreeShares = Math.max(0, PrestigeLevels - FreeBefore);
        const PremiumShares = PremiumHeld ? Math.max(0, PrestigeLevels - PremiumBefore) : 0;
        const FreeUnit = PrestigeShareAllowance(Source.rewardQuantityPerLevel, VipPercentHeld);
        const PremiumUnit = PremiumHeld ? PrestigeShareAllowance(Source.premiumRewardQuantityPerLevel, VipPercentHeld) : 0;
        const AvailableFromSource = FreeShares * FreeUnit + PremiumShares * PremiumUnit;
        TotalAvailable += AvailableFromSource;
        Observed.push({
            progressionId: Source.progressionId,
            progress: Track?.progress ?? 0,
            xpPerLevel: Source.xpPerLevel,
            rewardQuantityPerLevel: Source.rewardQuantityPerLevel,
            confirmedFremiumRank: Track?.confirmedFremiumRank,
            confirmedPremiumRank: Track?.confirmedPremiumRank,
        });
        Allowances.push(`${Source.progressionId}=${FreeUnit + PremiumUnit}${PremiumHeld ? "+premium" : ""}${VipPercentHeld > 0 ? "+vip" : ""}`
            + (Split ? `(free ${FreeShares}x${FreeUnit}${PremiumHeld ? ` premium ${PremiumShares}x${PremiumUnit}` : ""})` : ""));

        if (Remaining <= 0 || AvailableFromSource <= 0) continue;

        // [2026-10-30] The units taken from this track are capped at its banked total, so the shares claimed never exceed the banked ones,
        // and they pay at least the units taken.
        const UnitsToTake = Math.min(Remaining, AvailableFromSource);
        const Shares = AllocatePrestigeShares(UnitsToTake, FreeShares, FreeUnit, PremiumShares, PremiumUnit);

        Claims.push({
            progressionId: Source.progressionId,
            freeBefore: FreeBefore,
            premiumStored: PremiumStored,
            premiumBefore: PremiumBefore,
            free: Shares.free,
            premium: Shares.premium,
            minProgress: Source.capXp + Math.max(FreeBefore + Shares.free, PremiumBefore + Shares.premium) * Source.xpPerLevel,
            split: Split,
        });
        Remaining -= UnitsToTake;
    }

    // [2026-10-30] A quantity that is not a whole number is refused too: the levels claimed could not pay it exactly.
    if (Remaining > 0 || !Number.isSafeInteger(quantity)) {
        logger.warn(`[Prestige] ${userId} rejected: requested ${quantity} of ${catalogId}, only ${TotalAvailable} banked across [${Sources.map((s) => s.progressionId).join(", ")}]`);
        MonitorPrestigeFunding(userId, catalogId, quantity, Observed, `rejected (banked ${TotalAvailable}, allowance [${Allowances.join(" ")}])`);
        throw new InsufficientPrestigeProgressError(userId, catalogId, quantity, TotalAvailable);
    }
    MonitorPrestigeFunding(userId, catalogId, quantity, Observed,
        `funded from [${Claims.map((Claim) => `${Claim.progressionId} claim free ${Claim.free} (${Claim.freeBefore}->${Claim.freeBefore + Claim.free})`
            + (Claim.split ? ` premium ${Claim.premium} (${Claim.premiumBefore}->${Claim.premiumBefore + Claim.premium})` : "")).join(", ")}]`);

    for (const Claim of Claims) {
        // Compare-and-set on the paid counts inside the caller's transaction: a concurrent claim of the same level makes this miss, and the
        // reward is refused rather than paid twice.
        const Repo = GetRepositories().progressionTracks;
        const Claimed = Claim.split
            ? await Repo.claimPrestigeShares(userId, Claim.progressionId, { free: Claim.freeBefore, premium: Claim.premiumStored },
                Claim.premiumBefore, { free: Claim.free, premium: Claim.premium }, Claim.minProgress, session)
            : await Repo.claimPrestigeLevels(userId, Claim.progressionId, Claim.freeBefore, Claim.free, Claim.minProgress, session);
        const What = Claim.split ? `${Claim.free} free and ${Claim.premium} premium share(s)` : `${Claim.free} prestige level(s)`;
        if (!Claimed) {
            logger.error(`[Prestige] ${userId} claim of ${What} on ${Claim.progressionId} lost a race - rejecting rather than paying twice`);
            throw new InsufficientPrestigeProgressError(userId, catalogId, quantity, TotalAvailable);
        }
        logger.info(`[Prestige] ${userId} claimed ${What} on ${Claim.progressionId} to fund ${catalogId} reward (progress kept)`);
    }
}

// [2026-10-17] The Sparkforge's "forge Aetherhearts" (USparkforgeViewModel::ForgeAetherhearts 0x14214A030, the inventory's
// convert_aethersparks_to_aetherhearts) turns Aethersparks into Aether Hearts at the Heart's catalog price: its view model asks
// AArchonInventory::GetCurrencyExchangeRate (0x141B57EB0), which reads CURRENCY_PJM_PRESTIGE_FILLED's virtualCurrencyPrices -
// 200 of currency 2 (EPlayFabCatalogCurrency::CURRENCY_PJM_PRESTIGE_EMPTY) in the 1.14.7 catalog.
// The conversion arrives as ONE transaction that removes the Sparks and adds the Hearts. The prestige gate (above) took every
// Heart for a reforge reward: without unclaimed reforge levels the conversion was refused (on every server,
// not only realms), and with them it claimed those levels, so the player's later reforge Hearts were refused.
// A weapon reforge pays its Spark cost and its Heart in two separate transactions (controllers/reforge.ts: ServerConsumeItem
// first, the Heart last), so Sparks removed in the same transaction as Hearts are a conversion: they fund floor(Sparks / 200) of
// those Hearts; the rest still needs banked prestige. The Sparks are taken in the same transaction (an overspend aborts it).
export const AETHERHEART_CATALOG_ID = "CURRENCY_PJM_PRESTIGE_FILLED";
export const AETHERSPARK_CATALOG_ID = "CURRENCY_PJM_PRESTIGE_EMPTY";
export const AETHERSPARKS_PER_AETHERHEART = 200;

/** Pure: how many Aether Hearts the Aethersparks this transaction removes pay for (whole Hearts at the catalog price). */
export function SparkforgeFundedHearts(removes: any[] | undefined): number {
    let Sparks = 0;
    for (const Item of (removes ?? [])) {
        const Quantity = Number(Item?.quantity ?? 0);
        if (Item?.catalogId === AETHERSPARK_CATALOG_ID && Number.isSafeInteger(Quantity) && Quantity > 0) Sparks += Quantity;
    }
    return Math.floor(Sparks / AETHERSPARKS_PER_AETHERHEART);
}

// [2026-10-17] A bounty claim's Vault Coins. Our bounty tuning (routes/tuning.ts BountyGrantWindows) gives every bounty claim
// TOKEN_BOUNTY_DRAFT_PREMIUM x1 and CURRENCY_PRESTIGE x5 ("Vault Coins", "accepted only at the Vault"), and the game's bounty component
// adds them in ONE transaction (source UBountyComponent::OnClaimBountyComplete). The old Hunt Pass seasons season09a-season12b paid
// Vault Coins as a prestige reward, so the prestige gate asked for banked prestige nobody has and refused the whole claim, the token
// too (every attempt was refused). The claim pays them, at most the tuning's amount once per transaction. No
// store on this server sells for Vault Coins.
export const BOUNTY_CLAIM_SOURCE = "UBountyComponent::OnClaimBountyComplete";
export const VAULT_COINS_CATALOG_ID = "CURRENCY_PRESTIGE";
export const BOUNTY_CLAIM_VAULT_COINS = 5;

// Applies CURRENCY_* stacked-item deltas from an inventory transaction to the wallet.
// Non-currency stacked items (TOKEN_*, cosmetics, etc.) are left to the inventory layer.
// Accepts an optional session so the currency mutation is part of the caller's transaction.
// Returns the post-transaction balance of every CURRENCY_* catalogId this call touched (added or
// removed), so the caller can report it back to the client immediately instead of the client only
// finding out on its next unrelated GET /inventory or GET /store/balance - the same "tell the
// client what actually happened, right now" fix already applied to non-currency stacked items in
// RunInventoryTransaction (see inventory.ts's BUG D fix comment).
export async function ApplyCurrencyDeltas(userId: string, adds: any[], removes: any[], session?: ClientSession, transactionId?: string, allowChallengeRewardFunding = false,
    ledger?: EconomyLedger, operatorTestFunding = false, bountyClaimFunding = false, huntPassClaimFunding = false): Promise<Record<string, number>> {
    const TouchedBalances: Record<string, number> = {};
    if (!userId || userId === NO_PLAYER_SENTINEL) return TouchedBalances;
    // [2026-10-17] Hearts this transaction's own Aethersparks pay for (the Sparkforge conversion, SparkforgeFundedHearts).
    let SparkforgeHearts = SparkforgeFundedHearts(removes);
    // [2026-10-17] A bounty claim pays its own Vault Coins once (BOUNTY_CLAIM_VAULT_COINS).
    let BountyClaimVaultCoins = bountyClaimFunding ? BOUNTY_CLAIM_VAULT_COINS : 0;
    // [2026-10-30] A Hunt Pass track claim's coins come from banked prestige only: no season challenge's credit funds them.
    const ChallengeFunding = allowChallengeRewardFunding && !huntPassClaimFunding;
    // [2026-10-30] The units of each prestige-gated currency this transaction pays from banked prestige, summed over its adds. Each currency is
    // claimed once, below, for its whole: the game may split one reward into several adds of one currency (a track's free and premium coins),
    // and the levels claimed must cover their total, not each part on its own.
    const BankedPrestigeUnits = new Map<string, number>();
    const AddBankedUnits = (catalogId: string, units: number): void => {
        if (Number.isFinite(units) && units > 0) BankedPrestigeUnits.set(catalogId, (BankedPrestigeUnits.get(catalogId) ?? 0) + units);
    };
    // [2026-10-30] The credits to apply, decided above; they are applied only after every banked-prestige claim has passed.
    const Credits: { catalogId: string; quantity: number; funded: boolean }[] = [];

    for (const Item of (adds ?? [])) {
        if (typeof Item?.catalogId === "string" && Item.catalogId.startsWith("CURRENCY_")) {
            const Quantity = Number(Item.quantity ?? 0);
            // [2026-10-10] A season challenge's coin reward is funded by that challenge's claim (once per claim, recorded
            // on the claim in this same transaction - controllers/challengeRewards.ts); anything else that is gated
            // still needs banked prestige progress.
            const Funded = ChallengeFunding
                ? await FundChallengeReward(userId, Item.catalogId, Quantity, transactionId, session)
                : undefined;
            if (Funded) {
                MonitorPrestigeFunding(userId, Item.catalogId, Quantity, [],
                    `funded by season challenge ${Funded.bountyId} (claimedAt ${Funded.claimedAt ?? "before 10 Oct 14:00"})`);
            } else if (ChallengeFunding && await IsDailyChallengeRewardLimited(userId, Item.catalogId, Quantity, session)) {
                // [2026-10-17] Today's daily challenge reward was already paid (one per game day, from 17:00 UTC): the coins are skipped
                // and the rest of the transaction kept. The prestige gate below refused the whole transaction for them, which paid
                // nothing either and made the game send it again.
                MonitorPrestigeFunding(userId, Item.catalogId, Quantity, [],
                    "skipped: this game day's daily challenge reward was already paid (the rest of the transaction is kept)");
                continue;
            } else if (operatorTestFunding) {
                // [2026-10-16] The admin tester tool's grant (InventoryTransactionOptions.operatorTestFunding): no prestige is spent.
                if (IsPrestigeGatedReward(Item.catalogId)) {
                    MonitorPrestigeFunding(userId, Item.catalogId, Quantity, [], "funded by the operator tester tool (OPERATOR_TEST)");
                }
            } else if (Item.catalogId === VAULT_COINS_CATALOG_ID && Number.isSafeInteger(Quantity) && Quantity > 0
                && Quantity <= BountyClaimVaultCoins) {
                BountyClaimVaultCoins = 0;
                MonitorPrestigeFunding(userId, Item.catalogId, Quantity, [], `funded by the bounty claim (${BOUNTY_CLAIM_SOURCE})`);
            } else if (Item.catalogId === AETHERHEART_CATALOG_ID && SparkforgeHearts > 0 && Number.isSafeInteger(Quantity) && Quantity > 0) {
                // [2026-10-17] Paid by the Sparks removed in this transaction first; any Hearts beyond them need banked prestige.
                const Converted = Math.min(Quantity, SparkforgeHearts);
                SparkforgeHearts -= Converted;
                MonitorPrestigeFunding(userId, Item.catalogId, Converted, [],
                    `funded by the Sparkforge (${Converted * AETHERSPARKS_PER_AETHERHEART} ${AETHERSPARK_CATALOG_ID} in this transaction)`);
                AddBankedUnits(Item.catalogId, Quantity - Converted);
            } else {
                AddBankedUnits(Item.catalogId, Quantity);
            }
            Credits.push({ catalogId: Item.catalogId, quantity: Quantity, funded: Funded !== undefined });
        }
    }
    // [2026-10-30] Each currency's banked-prestige claim, once, for the transaction's units of it, before any credit is applied: a refusal
    // throws with the balances unchanged (also when the caller gives no session to roll back with), and the transaction aborts whole.
    for (const [CatalogId, Units] of BankedPrestigeUnits) {
        await SpendBankedPrestigeForReward(userId, CatalogId, Units, session, huntPassClaimFunding);
    }
    for (const Credit of Credits) {
        TouchedBalances[Credit.catalogId] = await AddCurrency(userId, Credit.catalogId, Credit.quantity, session);
        // [diagnostics 2026-10-14] The economy ledger (diagnostics/economyLedgerMonitor.ts) sees the credit only after the
        // whole transaction commits; the balance it logs is the account's Platinum across all buckets.
        if (ledger != undefined) {
            if (IsPlatinumMovement(Credit.catalogId)) {
                ledger.recordPlatinumCredit(Credit.catalogId, Credit.quantity, SumPlatinum(await GetWallet(userId, session)), Credit.funded);
            } else {
                ledger.recordReward(Credit.catalogId, Credit.quantity, Credit.funded);
            }
        }
    }
    for (const Item of (removes ?? [])) {
        if (typeof Item?.catalogId === "string" && Item.catalogId.startsWith("CURRENCY_")) {
            // A platinum debit names the AGGREGATE (`id_currency_platinum` -> CURRENCY_PLATINUM is
            // what a store SKU's price resolves to), but the balance lives spread across the
            // per-storefront buckets - see platinumWallet.ts. Resolve the debit into real per-bucket
            // deltas here rather than $inc'ing an aggregate field that no grant path ever fills.
            // Every other currency keeps the plain one-field path unchanged.
            if (Item.catalogId === PLATINUM_AGGREGATE_ID) {
                Object.assign(TouchedBalances, await SpendPlatinum(userId, Number(Item.quantity ?? 0), session));
                // [diagnostics 2026-10-14] A spend that got here committed with the transaction (an overspend threw above).
                ledger?.recordPlatinumSpend(Math.trunc(Number(Item.quantity ?? 0)) || 0, TouchedBalances[PLATINUM_AGGREGATE_ID] ?? 0);
                continue;
            }
            TouchedBalances[Item.catalogId] = await AddCurrency(userId, Item.catalogId, -Number(Item.quantity ?? 0), session);
            if (ledger != undefined && IsPlatinumMovement(Item.catalogId)) {
                ledger.recordPlatinumSpend(Math.trunc(Number(Item.quantity ?? 0)) || 0, SumPlatinum(await GetWallet(userId, session)));
            }
        }
    }
    return TouchedBalances;
}

// Debits `amount` of platinum across the buckets that actually hold it, then reports the new
// aggregate (plus each touched bucket) so the client's next read and this response agree. Throws the
// same InsufficientBalanceError every other overspend raises - the store controller already maps it
// to a 402, so no caller needs a platinum-specific branch.
async function SpendPlatinum(userId: string, amount: number, session?: ClientSession): Promise<Record<string, number>> {
    const Touched: Record<string, number> = {};
    const Requested = Math.trunc(Number(amount) || 0);
    if (Requested <= 0) return Touched;

    const Wallet = await GetWallet(userId, session);
    const Plan = ResolvePlatinumSpend(Wallet, Requested);
    if (!Plan.ok) {
        logger.warn(`[Wallet] ${userId} platinum debit rejected: requested ${Plan.requested}, holds ${Plan.available} across all buckets`);
        throw new InsufficientBalanceError(userId, PLATINUM_AGGREGATE_ID, -Requested, Plan.available);
    }

    for (const Delta of Plan.deltas) {
        Touched[Delta.catalogId] = await AddCurrency(userId, Delta.catalogId, Delta.delta, session);
    }

    const Remaining = SumPlatinum({ ...Wallet, ...Touched });
    Touched[PLATINUM_AGGREGATE_ID] = Remaining;
    logger.info(`[Wallet] ${userId} platinum -${Requested} -> ${Remaining} (buckets: ${Plan.deltas.map((d) => `${d.catalogId}${d.delta}`).join(" ")})`);
    return Touched;
}

// Projects the wallet's CURRENCY_* balances into an inventory stackedItems array. The 1.12 client reads
// Slayer's Path merits (and other currencies) via AArchonInventory::GetInventoryCurrencyAmount — i.e. the
// INVENTORY representation, not /store/balance. Replaces the quantity of any existing CURRENCY_* entry with
// the same catalogId; appends the rest. The wallet stays the single persistent authority — this is a
// projected response only (we never write these back into the wallet from here).
// [2026-11-07] A balance of 0 is left out (and any row of that currency removed). When the game loads its inventory it
// creates each listed item and gives an item whose quantity is 0 a quantity of 1 (1.14.7 0x141b49fc0, the add during
// OnQueryForCharacterInventoryComplete), so a spent-out currency came back as 1 on every hub load: after the last
// Aetherheart was spent the surge screen showed 1/1 and offered a surge whose charge the backend then refused.
export async function MergeWalletIntoStacked(userId: string, stackedItems: any[]): Promise<any[]> {
    const Wallet = await GetWallet(userId);
    const Out: any[] = Array.isArray(stackedItems) ? stackedItems.slice() : [];
    for (const [Cid, Amt] of Object.entries(Wallet)) {
        const Idx = Out.findIndex((it) => it && it.catalogId === Cid);
        if (!(Number(Amt) > 0)) {
            if (Idx >= 0) Out.splice(Idx, 1);
            continue;
        }
        if (Idx >= 0) Out[Idx] = { ...Out[Idx], catalogId: Cid, quantity: Amt };
        else Out.push({ catalogId: Cid, quantity: Amt });
    }
    return Out;
}

// Shared /store/balance-style currency dict builder from the wallet (both CURRENCY_X and id_currency_x forms).
// Used by both /store/balance and /store/reconcile so every path reports the same balances.
export async function BuildBalanceDict(userId: string, base: Record<string, number> = {}): Promise<Record<string, number>> {
    const Wallet = await GetWallet(userId);
    return ProjectBalances(Wallet, base);
}
