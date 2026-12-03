/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-11-02] An account's loadout slots: the default one, the Slayer's Path unlocks (LoadoutSlot_01..05) and the slots bought in
// the store (mp_loadout_slot_NN entitlements, loadoutSlots.ts). The loadout routes grow a character's slots to this total and report
// the bought ones as account slots; the store grants a bought slot in the purchase's own transaction.
import { ClientSession } from "mongodb";
import { GetRepositories, RepositoryProvider } from "./persistence";
import { GetPlayerJourney } from "./controllers/progression";
import {
    CountPurchasedLoadoutSlots,
    MAX_TOTAL_LOADOUT_SLOTS,
    NextPurchasedLoadoutSlotEntitlements,
    ResolvePlayerJourneyTotalLoadoutSlots
} from "./loadoutSlots";
import { logger } from "./logger";

export async function PurchasedLoadoutSlots(userId: string, session?: ClientSession, repos: RepositoryProvider = GetRepositories()): Promise<number> {
    const Record = await repos.entitlements.findByUserId(userId, session);
    return CountPurchasedLoadoutSlots((Record?.entitlements ?? []).map((Entitlement) => Entitlement.name));
}

export interface EntitledLoadoutSlots {
    /** The default slot plus the Slayer's Path unlocks. */
    path: number;
    purchased: number;
    total: number;
}

export async function ResolveEntitledLoadoutSlots(userId: string): Promise<EntitledLoadoutSlots> {
    const Path = ResolvePlayerJourneyTotalLoadoutSlots((await GetPlayerJourney(userId))?.nodes);
    const Purchased = await PurchasedLoadoutSlots(userId);
    return { path: Path, purchased: Purchased, total: Math.min(MAX_TOTAL_LOADOUT_SLOTS, Path + Purchased) };
}

/** A store purchase of `count` slots, inside its transaction: the next free mp_loadout_slot_NN names. Past the limit it throws
 *  LoadoutSlotLimitError, which aborts the transaction, so no Platinum is taken. */
export async function GrantLoadoutSlotsInTransaction(repos: RepositoryProvider, userId: string, count: number, sourceSkuId: string,
    session: ClientSession): Promise<string[]> {
    const Record = await repos.entitlements.findByUserId(userId, session);
    const Names = NextPurchasedLoadoutSlotEntitlements((Record?.entitlements ?? []).map((Entitlement) => Entitlement.name), count);
    for (const Name of Names) {
        await repos.entitlements.grantIfMissing(userId, Name, 0, null, sourceSkuId, session);
    }
    logger.info(`[LoadoutSlots] ${userId} bought ${Names.length} slot(s): ${Names.join(", ")} (sku=${sourceSkuId})`);
    return Names;
}
