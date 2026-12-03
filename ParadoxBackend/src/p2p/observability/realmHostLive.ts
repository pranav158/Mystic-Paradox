/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-10-18] Who is on each realm host right now (GET /admin/v1/realm-hosts/live): every hub and hunt a host runs, with the
// players connected or on their way in. A hub's members are its live presence rows (its roster stays empty); a hunt's are its
// roster, less the members who went back to a hub. Read only; nothing here is a decision.

import { GetMongoDb } from "../../persistence/mongo/client";
import { GetRepositories } from "../../persistence";
import { P2PCollections } from "../persistence/mongo/collections";
import type { P2PHuntState } from "../persistence/contracts/P2PHuntRepository";
import type { RealmHubPresenceState } from "../persistence/contracts/RealmHubRepository";
import { PRESENCE_LIVE_STATES } from "../realm/realmHubRules";

/** A hosted server is up (or coming up) in these states; terminal and pre-host states are left out. */
export const LIVE_SESSION_STATES: readonly P2PHuntState[] = ["HOST_OFFERED", "STARTING", "HOST_READY", "ADMITTING", "RUNNING",
    "DRAINING", "SUSPECT", "FENCED", "ABORTING", "RECOVERING"];
const SESSION_LIMIT = 200;

export interface LiveSessionRow {
    sessionId: string;
    generation: number;
    state: P2PHuntState;
    hostAccountId: string;
    realmId?: string;
    sessionKind?: "REALM_HUB";
    hubKind?: "RAMSGATE" | "TRAINING";
    mapPath?: string;
    createdAt?: string;
    roster: Array<{ accountId: string; admissionState: string; returnedToHubAt?: string; disconnectedAt?: string }>;
}

export interface LivePresenceRow {
    sessionId: string;
    generation: number;
    accountId: string;
    state: RealmHubPresenceState;
    admittedAt?: string;
    requestedAt: string;
    /** PENDING and TICKETED rows stop counting at this time (an entry that never arrived). */
    expiresAt?: string;
}

export interface RealmHostLiveSource {
    liveSessions(limit: number): Promise<LiveSessionRow[]>;
    hubPresence(sessions: Array<{ sessionId: string; generation: number }>): Promise<LivePresenceRow[]>;
    displayNames(accountIds: string[]): Promise<Map<string, string>>;
}

export interface LivePlayer {
    accountId: string;
    displayName: string | null;
    /** ADMITTED = in the server; anything else is on the way in (hub PENDING/TICKETED, hunt PENDING/ISSUED) or LOST. */
    state: string;
    connected: boolean;
    isHost: boolean;
    since: string | null;
}

export interface LiveSession {
    sessionId: string;
    generation: number;
    kind: "RAMSGATE" | "TRAINING" | "HUNT";
    realmId: string | null;
    state: P2PHuntState;
    mapPath: string | null;
    createdAt: string | null;
    players: LivePlayer[];
    connected: number;
}

export interface LiveHost {
    hostAccountId: string;
    hostName: string | null;
    sessions: LiveSession[];
    /** Distinct accounts connected to any of this host's servers, the host included. */
    connected: number;
}

export interface RealmHostLiveView {
    observedAt: string;
    hosts: LiveHost[];
    /** The session list hit its limit; some hosts may be missing. */
    truncated: boolean;
}

/** Pure: the live view from the rows. Hosts with the most connected players first, then by id. */
export function BuildRealmHostLive(input: {
    observedAt: string;
    sessions: LiveSessionRow[];
    presence: LivePresenceRow[];
    names: Map<string, string>;
    truncated: boolean;
}): RealmHostLiveView {
    const presenceBySession = new Map<string, LivePresenceRow[]>();
    for (const row of input.presence) {
        if (row.state !== "ADMITTED" && row.expiresAt !== undefined && row.expiresAt < input.observedAt) continue;
        const key = `${row.sessionId}:${row.generation}`;
        presenceBySession.set(key, [...(presenceBySession.get(key) ?? []), row]);
    }
    const name = (id: string) => input.names.get(id) ?? null;
    const hosts = new Map<string, LiveHost>();
    const connectedByHost = new Map<string, Set<string>>();
    for (const session of input.sessions) {
        const isHub = session.sessionKind === "REALM_HUB";
        const players: LivePlayer[] = isHub
            ? (presenceBySession.get(`${session.sessionId}:${session.generation}`) ?? []).map((row) => ({
                accountId: row.accountId, displayName: name(row.accountId), state: row.state, connected: row.state === "ADMITTED",
                isHost: row.accountId === session.hostAccountId, since: row.admittedAt ?? row.requestedAt
            }))
            : session.roster.filter((entry) => entry.returnedToHubAt === undefined).map((entry) => ({
                accountId: entry.accountId, displayName: name(entry.accountId), state: entry.admissionState,
                connected: entry.admissionState === "ADMITTED", isHost: entry.accountId === session.hostAccountId,
                since: entry.disconnectedAt ?? null
            }));
        players.sort((a, b) => Number(b.isHost) - Number(a.isHost) || Number(b.connected) - Number(a.connected)
            || (a.displayName ?? a.accountId).localeCompare(b.displayName ?? b.accountId, undefined, { sensitivity: "base" }));
        const host = hosts.get(session.hostAccountId)
            ?? { hostAccountId: session.hostAccountId, hostName: name(session.hostAccountId), sessions: [], connected: 0 };
        host.sessions.push({
            sessionId: session.sessionId, generation: session.generation,
            kind: isHub ? (session.hubKind ?? "RAMSGATE") : "HUNT",
            realmId: session.realmId ?? null, state: session.state, mapPath: session.mapPath ?? null,
            createdAt: session.createdAt ?? null, players, connected: players.filter((player) => player.connected).length
        });
        hosts.set(session.hostAccountId, host);
        const connected = connectedByHost.get(session.hostAccountId) ?? new Set<string>();
        for (const player of players) if (player.connected) connected.add(player.accountId);
        connectedByHost.set(session.hostAccountId, connected);
    }
    const list = [...hosts.values()].map((host) => ({ ...host, connected: connectedByHost.get(host.hostAccountId)?.size ?? 0 }));
    list.sort((a, b) => b.connected - a.connected || a.hostAccountId.localeCompare(b.hostAccountId));
    return { observedAt: input.observedAt, hosts: list, truncated: input.truncated };
}

export async function LoadRealmHostLive(source: RealmHostLiveSource, now: Date = new Date()): Promise<RealmHostLiveView> {
    const sessions = await source.liveSessions(SESSION_LIMIT);
    const hubs = sessions.filter((session) => session.sessionKind === "REALM_HUB")
        .map((session) => ({ sessionId: session.sessionId, generation: session.generation }));
    const presence = hubs.length === 0 ? [] : await source.hubPresence(hubs);
    const ids = new Set<string>();
    for (const session of sessions) {
        ids.add(session.hostAccountId);
        for (const entry of session.roster) ids.add(entry.accountId);
    }
    for (const row of presence) ids.add(row.accountId);
    const names = await source.displayNames([...ids]);
    return BuildRealmHostLive({ observedAt: now.toISOString(), sessions, presence, names, truncated: sessions.length >= SESSION_LIMIT });
}

/** The production source: the module's session and hub presence collections, names from the launcher accounts. */
export const MongoRealmHostLiveSource: RealmHostLiveSource = {
    async liveSessions(limit) {
        const Db = await GetMongoDb();
        return (await Db.collection(P2PCollections.P2PHuntSessions).find({ state: { $in: [...LIVE_SESSION_STATES] } })
            .project({ _id: 1, generation: 1, state: 1, hostAccountId: 1, realmId: 1, sessionKind: 1, hubKind: 1, mapPath: 1,
                createdAt: 1, roster: 1 })
            .sort({ createdAt: -1 }).limit(limit).toArray())
            .map((doc: any) => ({
                sessionId: String(doc._id), generation: doc.generation, state: doc.state, hostAccountId: String(doc.hostAccountId ?? ""),
                realmId: doc.realmId, sessionKind: doc.sessionKind, hubKind: doc.hubKind, mapPath: doc.mapPath, createdAt: doc.createdAt,
                roster: Array.isArray(doc.roster) ? doc.roster.filter((entry: any) => typeof entry?.accountId === "string").map((entry: any) => ({
                    accountId: entry.accountId, admissionState: String(entry.admissionState ?? "PENDING"),
                    returnedToHubAt: entry.returnedToHubAt, disconnectedAt: entry.disconnectedAt
                })) : []
            }));
    },
    async hubPresence(sessions) {
        const Db = await GetMongoDb();
        return (await Db.collection(P2PCollections.RealmHubPresence).find({
            $or: sessions.map((pair) => ({ sessionId: pair.sessionId, generation: pair.generation })),
            state: { $in: [...PRESENCE_LIVE_STATES] }
        }).project({ _id: 0, sessionId: 1, generation: 1, accountId: 1, state: 1, admittedAt: 1, requestedAt: 1, expiresAt: 1 }).toArray()) as any[];
    },
    async displayNames(accountIds) {
        const accounts = GetRepositories().launcherAccounts;
        const found = await Promise.all(accountIds.map((id) => accounts.findByUserId(id)));
        const names = new Map<string, string>();
        for (const account of found) if (account) names.set(account.userId, account.displayName);
        return names;
    }
};
