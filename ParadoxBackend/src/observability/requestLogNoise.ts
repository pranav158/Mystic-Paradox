/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-11-02] The routes a launcher, a player host or the game calls every
// few seconds while it runs. The request log (app.ts) writes their [REQ]/[RES] pair only when the answer is not OK (4xx/5xx), as it has
// for the host lease and Guard evidence since 16 Oct: with ~20 players they were most of the ~420,000 lines an hour, and the journal kept
// about 4.5 hours. The request metrics still count every one of them.
const QUIET_WHEN_OK: ReadonlyArray<{ method: string; path: RegExp }> = [
    { method: "POST", path: /^\/mystic\/v1\/hunts\/[^/]+\/(lease|event-batches)$/ },
    { method: "GET", path: /^\/launcher\/v1\/p2p\/control$/ },
    { method: "POST", path: /^\/launcher\/v1\/p2p\/hunts\/[^/]+\/(peers|observation)$/ },
    { method: "POST", path: /^\/launcher\/v1\/p2p\/host-presence$/ },
    { method: "POST", path: /^\/launcher\/v1\/guard\/heartbeat$/ },
    { method: "GET", path: /^\/launcher\/v1\/status$/ },
    { method: "GET", path: /^\/mystic\/v1\/server-notice$/ },
    { method: "POST", path: /^\/__origin\/tracking-prod\.steelyard\.ca\/heartbeat$/ },
    { method: "GET", path: /^\/health\/(ready|live)$/ },
    // [2026-11-03] The next tier of polling: the launcher's policy, account, own realm, realm heartbeats, realm lookups by name and
    // invites; the game's pets, party and party invites, Slayer link status, telemetry, token checks, matchmaking candidate status and
    // QoS pings.
    { method: "GET", path: /^\/launcher\/v1\/(policy|me)$/ },
    { method: "GET", path: /^\/launcher\/v1\/realms\/(mine|player-invites)$/ },
    { method: "GET", path: /^\/launcher\/v1\/realms\/by-name\/[^/]+$/ },
    { method: "POST", path: /^\/launcher\/v1\/realms\/(mine|presence)\/heartbeat$/ },
    { method: "GET", path: /^\/mystic\/v1\/pets$/ },
    { method: "POST", path: /^\/__origin\/mm2-prod\.steelyard\.ca\/party$/ },
    { method: "GET", path: /^\/__origin\/mm2-prod\.steelyard\.ca\/(party\/invites|candidate\/status)$/ },
    { method: "GET", path: /^\/__origin\/social-prod\.steelyard\.ca\/slayerlink\/status_good$/ },
    { method: "POST", path: /^\/__origin\/social-prod\.steelyard\.ca\/slayerlink\/availability$/ },
    { method: "POST", path: /^\/__origin\/telemetry-ingest-prod\.steelyard\.ca\/event$/ },
    { method: "GET", path: /^\/__origin\/account-public-service-prod03\.ol\.epicgames\.com\/account\/api\/oauth\/verify$/ },
    { method: "GET", path: /^\/QoS$/ },
];

/** Whether a request's [REQ]/[RES] lines are written only when it is answered 4xx/5xx. `url` is the original URL (query ignored). */
export function IsQuietWhenOk(method: string, url: string): boolean {
    const path = url.split("?")[0] ?? "";
    return QUIET_WHEN_OK.some((route) => route.method === method && route.path.test(path));
}
