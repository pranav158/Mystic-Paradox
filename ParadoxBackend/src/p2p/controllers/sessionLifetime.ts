/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-10-17] A realm server's lifetime follows its lease, as a dedicated server's did. Until now a hunt's record and its server's
// capability lasted 2 hours from the start and a hub's capability 24 hours: a longer hunt could no longer save, and the launcher
// restarted its hub before the 24 hours ran out (which dropped everyone in it). Now every lease renewal that finds less than
// RENEW_WHEN_LEFT_MS left extends them: a hunt by HUNT_RENEW_STEP_MS, up to its hard cap from the start (12 hours,
// P2P_HUNT_MAX_LIFETIME_HOURS), a hub's capability by the hub capability lifetime (its record lives a week). A session that stops
// renewing its lease ends as before (SUSPECT, then fenced), so a dead server keeps nothing alive. Pure except for the environment read.

export const RENEW_WHEN_LEFT_MS = 30 * 60 * 1000;
export const HUNT_RENEW_STEP_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_HUNT_MAX_LIFETIME_HOURS = 12;

/** The hard cap of a hunt's lifetime from its start (P2P_HUNT_MAX_LIFETIME_HOURS, a whole number 2-24, default 12). */
export function HuntMaxLifetimeMs(environment: NodeJS.ProcessEnv = process.env): number {
    const Raw = environment.P2P_HUNT_MAX_LIFETIME_HOURS?.trim();
    const Parsed = Raw !== undefined && /^\d{1,2}$/.test(Raw) ? Number(Raw) : NaN;
    const Hours = Parsed >= 2 && Parsed <= 24 ? Parsed : DEFAULT_HUNT_MAX_LIFETIME_HOURS;
    return Hours * 60 * 60 * 1000;
}

export interface LifetimeRenewalInput {
    /** A realm hub (true) or a hunt. */
    isHub: boolean;
    /** The session record's start and end (ISO-8601). */
    createdAt: string;
    sessionExpiresAt: string;
    /** The server capability's end (ISO-8601). */
    capabilityExpiresAt: string;
    nowMs: number;
    /** A hub capability's lifetime (realmHubPolicy capabilityTtlMs). */
    hubCapabilityTtlMs: number;
    huntMaxLifetimeMs: number;
}

export interface LifetimeRenewal {
    /** The session record's new end, when it moves. */
    sessionExpiresAt?: string;
    /** The capability's new end, when it moves. */
    capabilityExpiresAt?: string;
}

/** The new ends for this lease renewal, or undefined when nothing needs to move yet (or the hunt reached its cap). */
export function DecideLifetimeRenewal(input: LifetimeRenewalInput): LifetimeRenewal | undefined {
    const capabilityEnd = Date.parse(input.capabilityExpiresAt);
    const sessionEnd = Date.parse(input.sessionExpiresAt);
    if (!Number.isFinite(capabilityEnd) || !Number.isFinite(sessionEnd)) return undefined;
    const due = (end: number) => end - input.nowMs < RENEW_WHEN_LEFT_MS;

    if (input.isHub) {
        // The hub's record lives a week; its capability renews by its own lifetime, never past the record.
        if (!due(capabilityEnd)) return undefined;
        const next = Math.min(input.nowMs + input.hubCapabilityTtlMs, sessionEnd);
        return next > capabilityEnd ? { capabilityExpiresAt: new Date(next).toISOString() } : undefined;
    }

    const started = Date.parse(input.createdAt);
    if (!Number.isFinite(started)) return undefined;
    if (!due(Math.min(capabilityEnd, sessionEnd))) return undefined;
    const cap = started + input.huntMaxLifetimeMs;
    const next = Math.min(input.nowMs + HUNT_RENEW_STEP_MS, cap);
    const renewal: LifetimeRenewal = {};
    if (next > sessionEnd) renewal.sessionExpiresAt = new Date(next).toISOString();
    if (next > capabilityEnd) renewal.capabilityExpiresAt = new Date(next).toISOString();
    return renewal.sessionExpiresAt !== undefined || renewal.capabilityExpiresAt !== undefined ? renewal : undefined;
}
