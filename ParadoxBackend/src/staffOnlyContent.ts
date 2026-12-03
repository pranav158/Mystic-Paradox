/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { IsTestServer } from "./config/serverInstance";

// Content that ships in the game files but is for staff only on the main server: new hunts on the listed hunt ids are refused unless
// every player of the party has the staff or admin role, and listed items reaching another account are logged. On the test server
// nothing is locked unless a list is set there (its own access mode decides who plays there).
// MYSTICPARADOX_STAFF_ONLY_HUNTS: unset = the defaults below (none); "none" (or "off") = nothing is locked; otherwise a comma list of hunt ids.

/** Hunts locked to staff by default: none. */
export const DEFAULT_STAFF_ONLY_HUNTS: readonly string[] = [];

/** Items for staff only: one reaching an account without the staff role is logged ([StaffOnlyItem]), never refused. None now. */
export const STAFF_ONLY_ITEMS: ReadonlySet<string> = new Set<string>();

export const STAFF_ONLY_HUNT_REASON = "HUNT_STAFF_ONLY";

/** The roles that open staff-only content. */
export function HasStaffAccess(roles: readonly string[] | undefined): boolean {
    return (roles ?? []).some((role) => role === "staff" || role === "admin");
}

/** The staff-only hunt ids the env key gives (the defaults when unset, none on the test server then). */
function EnvStaffOnlyHunts(environment: NodeJS.ProcessEnv): Set<string> {
    const Raw = environment.MYSTICPARADOX_STAFF_ONLY_HUNTS;
    if (Raw === undefined || Raw.trim() === "") {
        return IsTestServer(environment) ? new Set() : new Set(DEFAULT_STAFF_ONLY_HUNTS.map((id) => id.toLowerCase()));
    }
    const Value = Raw.trim().toLowerCase();
    if (Value === "none" || Value === "off") return new Set();
    return new Set(Value.split(",").map((id) => id.trim()).filter((id) => id.length > 0));
}

/** The staff-only hunt ids in effect; an explicit MYSTICPARADOX_STAFF_ONLY_HUNTS list applies on the test server too. */
export function StaffOnlyHunts(environment: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
    return EnvStaffOnlyHunts(environment);
}

export function IsStaffOnlyHunt(huntId: string | undefined, environment: NodeJS.ProcessEnv = process.env): boolean {
    return typeof huntId === "string" && StaffOnlyHunts(environment).has(huntId.toLowerCase());
}

/** True when every account of the party holds the staff or admin role (`rolesOf` reads an account's roles). */
export async function EveryoneHasStaffAccess(accountIds: readonly string[],
    rolesOf: (accountId: string) => Promise<readonly string[] | undefined>): Promise<boolean> {
    if (accountIds.length === 0) return false;
    const Roles = await Promise.all(accountIds.map((accountId) => rolesOf(accountId)));
    return Roles.every((roles) => HasStaffAccess(roles));
}

/** The staff-only items among a transaction's stacked adds (catalog ids). */
export function StaffOnlyItemsIn(adds: ReadonlyArray<{ catalogId?: unknown }> | undefined): string[] {
    return [...new Set((adds ?? []).map((add) => add?.catalogId).filter((id): id is string => typeof id === "string" && STAFF_ONLY_ITEMS.has(id)))];
}
