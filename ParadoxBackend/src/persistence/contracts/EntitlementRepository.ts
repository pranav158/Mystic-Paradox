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
import { EntitlementRecord } from "../mapping/domainTypes";

// Entitlement names are stored as ARRAY ELEMENT VALUES, never as field names - deliberately unlike
// the wallet's `balances.<catalogId>` subdocument. The real names captured from the live service
// include hyphens (`gauntlet-season01_top_100`), so a field-name representation would need a laxer
// charset than IsValidBalanceCatalogId allows at exactly the point where field-path injection
// matters. An array of `{name, ...}` records sidesteps that entirely: the name is only ever a value
// in a filter/`$push`, so no name can introduce a dotted path or a `$`-prefixed operator key.
//
// The bound and charset below are therefore about data hygiene, not injection defence.
const SAFE_ENTITLEMENT_NAME = /^[A-Za-z0-9_.-]+$/;
export function IsValidEntitlementName(name: unknown): name is string {
    return typeof name === "string" && name.length > 0 && name.length <= 128 && SAFE_ENTITLEMENT_NAME.test(name);
}

// [2026-10-25] A timed entitlement (`duration > 0`) lasts `duration` HOURS from `activatedDate`. The 1.14.7 client turns the pair
// into an end time, activatedDate + duration x 1 hour (FUN_141d02140: 36,000,000,000 ticks per unit), and counts the Slayers Club
// down to it (USeasonalStoreScreen::UpdateVIPTimeRemaining). It grants the club's bonuses only because the name is present
// (FUN_141ce9730), never by checking the end time, so an ended entitlement must not be served at all. A timed entry without a
// readable activatedDate has no end time and counts as ended (fail closed).
export const ENTITLEMENT_DURATION_UNIT_MS = 60 * 60 * 1000;

type EntitlementTiming = { duration?: number | null; activatedDate?: string | null };

/** End time of a timed entitlement in ms; undefined for a permanent one (duration 0), NaN when it has no usable start. */
export function EntitlementEndMs(entitlement: EntitlementTiming): number | undefined {
    const Duration = Number(entitlement.duration ?? 0) || 0;
    if (Duration <= 0) return undefined;
    const Start = typeof entitlement.activatedDate === "string" ? Date.parse(entitlement.activatedDate) : NaN;
    return Start + Duration * ENTITLEMENT_DURATION_UNIT_MS;
}

export function IsEntitlementActive(entitlement: EntitlementTiming, nowMs: number = Date.now()): boolean {
    const End = EntitlementEndMs(entitlement);
    return End === undefined || End > nowMs;
}

// What buying `hours` more of a timed entitlement does to the held entry: a running one is extended (its start is kept, so the
// client's countdown simply moves out), an ended one or none starts again now, and a permanent one is left as it is.
export type TimedEntitlementPlan =
    | { kind: "permanent" }
    | { kind: "start" | "restart" | "extend"; duration: number; activatedDate: string };

export function PlanTimedEntitlementGrant(existing: EntitlementTiming | undefined, hours: number, nowMs: number): TimedEntitlementPlan {
    if (!Number.isSafeInteger(hours) || hours <= 0) throw new Error(`timed entitlement grant needs a positive whole number of hours, got ${hours}`);
    const NowIso = new Date(nowMs).toISOString();
    if (existing === undefined) return { kind: "start", duration: hours, activatedDate: NowIso };
    if (EntitlementEndMs(existing) === undefined) return { kind: "permanent" };
    if (!IsEntitlementActive(existing, nowMs)) return { kind: "restart", duration: hours, activatedDate: NowIso };
    return { kind: "extend", duration: Math.trunc(Number(existing.duration)) + hours, activatedDate: existing.activatedDate as string };
}

// Repository contract for the `entitlements` collection. _id = userId.
//
// Shape follows the real captured response (DauntlessEndpointDocumentation/Auth/GetEntitlements.md):
// each entitlement is `{name, duration, activatedDate}`. `duration: 0` with `activatedDate: null` is
// the permanent case and covers every store SKU captured so far; the one timed entitlement observed
// anywhere (`exchange_slot_2`, `duration: 2400000`) carries a real `activatedDate`. Duration is
// persisted faithfully; expiry is evaluated by IsEntitlementActive above (duration in hours).
export interface EntitlementRepository {
    findByUserId(userId: string, session?: ClientSession): Promise<EntitlementRecord | undefined>;

    /**
     * Atomically creates the entitlement document only when missing, returning the existing one
     * unchanged otherwise. Same adopt-don't-reset contract as WalletRepository.createIfMissing.
     */
    createIfMissing(userId: string, session?: ClientSession): Promise<EntitlementRecord>;

    /**
     * Appends `name` only if the user does not already hold it, and reports which happened.
     *
     * Idempotent by construction: the update filters on `entitlements.name != name`, so a repeat
     * grant matches nothing and returns `granted: false` rather than duplicating the entry. This is
     * what makes a replayed store purchase safe even though the entitlement grant is not itself part
     * of the inventory idempotency ledger's stored result.
     */
    grantIfMissing(userId: string, name: string, duration: number, activatedDate: string | null, sourceSkuId: string | undefined, session?: ClientSession): Promise<{ granted: boolean }>;

    /**
     * Adds `hours` to a timed entitlement as PlanTimedEntitlementGrant decides (start, restart, extend; a permanent one is left
     * alone). Not idempotent on its own: every call adds time, so it is only for a purchase that runs once per transaction id
     * (a repeatable SKU), inside that purchase's session. The write is conditional on the entry it read, so a concurrent change
     * fails the call (and with it the purchase) instead of losing time.
     */
    grantOrExtendTimed(userId: string, name: string, hours: number, nowMs: number, sourceSkuId: string | undefined, session?: ClientSession): Promise<TimedEntitlementPlan>;
}
