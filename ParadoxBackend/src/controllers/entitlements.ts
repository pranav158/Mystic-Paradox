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
import { GetRepositories, RepositoryProvider } from "../persistence";
import { IsEntitlementActive, IsValidEntitlementName } from "../persistence/contracts/EntitlementRepository";
import { logger } from "../logger";

const NO_PLAYER_SENTINEL = "INVALID";

// [2026-07-30] Entitlements are the third grant kind a Dauntless store SKU can carry (alongside
// inventory items and progression), and until now the only one with no implementation at all -
// GET /entitlementsv2 was a stub returning an empty payload. They matter beyond cosmetics: an
// entitlement is also how Hunt Pass Premium ownership is expressed, which
// Progress/30_REWARD_CACHE_STORE.md identified as the blocker for honouring the season track's
// `premium_rewards` rate ("no such entitlement/purchase tracking exists anywhere in this codebase
// yet").
//
// Response shape is the real captured one (DauntlessEndpointDocumentation/Auth/GetEntitlements.md):
// `{"entitlements": [{activatedDate, duration, name}, ...]}`, sorted by name exactly as the capture
// presents it. Our audit fields (grantedAt/sourceSkuId) are deliberately NOT serialized.
export type EntitlementGrant = { name: string; duration?: number };

export type ServedEntitlement = { activatedDate: string | null; duration: number; name: string };

export const SLAYERS_CLUB_ENTITLEMENT = "ent_boost_vip";
export const ESCALATION_XP_BOOST_ENTITLEMENT = "escalation_xp_boost_entitlement";

/**
 * [2026-10-30] The Slayers Club's Escalation perk (+25 % Escalation experience). The game's Escalation component raises its experience
 * boost only for a player holding escalation_xp_boost_entitlement (a timed Hunt Pass reward); it never looks at the club's own
 * ent_boost_vip, which only the currency bonus reads. So a member is served the Escalation boost too, for the membership's own time,
 * unless the player already holds an active one of its own. Derived when served, never stored: an ended or extended membership needs
 * no second record kept in step.
 */
export function WithSlayersClubEscalationBoost(served: ServedEntitlement[]): ServedEntitlement[] {
    const Club = served.find((Entitlement) => Entitlement.name === SLAYERS_CLUB_ENTITLEMENT);
    if (Club === undefined || served.some((Entitlement) => Entitlement.name === ESCALATION_XP_BOOST_ENTITLEMENT)) return served;
    return [...served, { activatedDate: Club.activatedDate, duration: Club.duration, name: ESCALATION_XP_BOOST_ENTITLEMENT }]
        .sort((a, b) => a.name.localeCompare(b.name));
}

// [2026-10-25] An ended timed entitlement (a Slayers Club membership past its end) is left out: the client grants by name alone
// (see IsEntitlementActive). It stays stored, so a later purchase restarts it.
export async function GetEntitlementsForUser(userId: string, nowMs: number = Date.now()): Promise<ServedEntitlement[]> {
    if (!userId || userId === NO_PLAYER_SENTINEL) return [];

    const Record = await GetRepositories().entitlements.findByUserId(userId);
    if (Record == undefined) return [];

    return WithSlayersClubEscalationBoost(Record.entitlements
        .filter((Entitlement) => IsEntitlementActive(Entitlement, nowMs))
        .map((Entitlement) => ({
            activatedDate: Entitlement.activatedDate ?? null,
            duration: Entitlement.duration ?? 0,
            name: Entitlement.name,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)));
}

// [2026-10-30] The session, when the check is made inside a caller's transaction (a Hunt Pass claim's VIP and premium bonus, wallet.ts).
export async function DoesUserHoldEntitlement(userId: string, name: string, nowMs: number = Date.now(), session?: ClientSession): Promise<boolean> {
    if (!userId || userId === NO_PLAYER_SENTINEL) return false;

    const Record = await GetRepositories().entitlements.findByUserId(userId, session);
    return (Record?.entitlements ?? []).some((Entitlement) => Entitlement.name === name && IsEntitlementActive(Entitlement, nowMs));
}

/**
 * Grants entitlements inside an existing transaction (the store purchase path passes its session, so
 * the grant either commits with the currency debit or not at all).
 *
 * Each grant is individually idempotent at the repository level, so a replayed purchase cannot
 * duplicate an entry. Returns only the names this call actually added, for logging - an
 * already-held entitlement is a normal, non-error outcome.
 */
export async function GrantEntitlementsInTransaction(repos: RepositoryProvider, userId: string, grants: EntitlementGrant[], sourceSkuId: string | undefined, session: ClientSession): Promise<string[]> {
    if (!userId || userId === NO_PLAYER_SENTINEL || !Array.isArray(grants) || grants.length === 0) {
        return [];
    }

    const Added: string[] = [];
    for (const Grant of grants) {
        const Name = Grant?.name;
        if (!IsValidEntitlementName(Name)) {
            // Refuse rather than skip silently: an unparseable entitlement name in vendored SKU data
            // is a data defect, and aborting the transaction surfaces it instead of selling a
            // player something that grants nothing.
            throw new Error(`Refusing entitlement grant for ${userId}: unsafe or missing entitlement name ${JSON.stringify(Name)}`);
        }

        const Duration = Number(Grant.duration ?? 0) || 0;
        // [2026-10-25] A timed grant (duration in hours, the Slayers Club) adds its time: a running membership is extended, an
        // ended one starts again. Only repeatable SKUs carry one, and each of their purchases is its own transaction (a replay
        // never reaches onGrant), so adding time per call cannot double-count a purchase.
        if (Duration > 0) {
            const Plan = await repos.entitlements.grantOrExtendTimed(userId, Name, Math.trunc(Duration), Date.now(), sourceSkuId, session);
            if (Plan.kind !== "permanent") {
                Added.push(Name);
                logger.info(`[Entitlement] ${userId} ${Plan.kind} ${Name}: ${Plan.duration} h from ${Plan.activatedDate}${sourceSkuId ? ` (sku=${sourceSkuId})` : ""}`);
            }
            continue;
        }

        // Every other store entitlement captured so far is permanent (`duration: 0`, `activatedDate: null`).
        const Result = await repos.entitlements.grantIfMissing(userId, Name, Duration, null, sourceSkuId, session);
        if (Result.granted) {
            Added.push(Name);
        }
    }

    if (Added.length > 0) {
        logger.info(`[Entitlement] ${userId} granted ${Added.join(", ")}${sourceSkuId ? ` (sku=${sourceSkuId})` : ""}`);
    }

    return Added;
}
