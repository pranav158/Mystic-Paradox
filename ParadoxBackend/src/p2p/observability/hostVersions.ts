/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { GetP2PRepositories } from "../persistence";

// [2026-10-27] Each host's launcher and runtime version, from
// its latest host presence (launcherVersion, and the runtime DLL's SHA-256 named by the feed's version folders), next to the versions
// this server serves now, so the dashboard can mark a host that is behind. Read only.

export interface HostVersion {
    launcher: string | null;
    runtime: string | null;
    /** The feed channel whose folder holds that runtime (stable or dev); null when the hash is in none. */
    runtimeChannel: string | null;
    seenAt: string;
}

export interface CurrentVersions {
    launcher: string | null;
    runtime: Record<string, string | null>;
}

// Loaded on first use: the feed layout belongs to the launcher update routes.
const UpdateFeed = () => require("../../routes/launcherUpdates") as typeof import("../../routes/launcherUpdates");

let RuntimeIndex: { atMs: number; bySha: Map<string, { version: string; channel: string }> } | undefined;

/** The runtime version (and channel) of a DLL hash, from the feed's version folders (read again after a minute). */
export function RuntimeVersionOfSha256(sha256: string | undefined, nowMs = Date.now()): { version: string; channel: string } | undefined {
    if (typeof sha256 !== "string" || sha256.length === 0) return undefined;
    if (RuntimeIndex === undefined || nowMs - RuntimeIndex.atMs > 60_000) {
        const bySha = new Map<string, { version: string; channel: string }>();
        // Stable first: a DLL served on both channels is named by stable.
        const all = UpdateFeed().ListPublishedRuntimeVersions().sort((a, b) => (a.channel === "stable" ? 0 : 1) - (b.channel === "stable" ? 0 : 1));
        for (const entry of all) if (!bySha.has(entry.sha256)) bySha.set(entry.sha256, { version: entry.version, channel: entry.channel });
        RuntimeIndex = { atMs: nowMs, bySha };
    }
    return RuntimeIndex.bySha.get(sha256.toLowerCase());
}

/** The versions this server serves now: the launcher offer and each channel's runtime. */
export function CurrentVersions(): CurrentVersions {
    const feed = UpdateFeed();
    const runtimeOf = (channel: string) => {
        const version = feed.ReadPublishedRuntimeManifest("client", channel)?.version;
        return typeof version === "string" ? version : null;
    };
    return { launcher: feed.ReadServedLauncherVersion() ?? null, runtime: { stable: runtimeOf("stable"), dev: runtimeOf("dev") } };
}

/** Each listed host's versions, from its live host presence (hosts without one are left out). */
export async function LoadHostVersions(accountIds: ReadonlyArray<string>): Promise<Map<string, HostVersion>> {
    const ids = [...new Set(accountIds.filter((id) => typeof id === "string" && id.length > 0))];
    const out = new Map<string, HostVersion>();
    if (ids.length === 0) return out;
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const presences = await GetP2PRepositories().p2pHunts.listHostPresences(ids, since);
    for (const presence of presences) {
        const runtime = RuntimeVersionOfSha256(presence.artifacts?.internalServer);
        out.set(presence.accountId, { launcher: presence.launcherVersion || null, runtime: runtime?.version ?? null,
            runtimeChannel: runtime?.channel ?? null, seenAt: presence.observedAt });
    }
    return out;
}

/** Never throws: an empty map when the presences cannot be read. */
export async function HostVersionsQuietly(accountIds: ReadonlyArray<string>): Promise<Map<string, HostVersion>> {
    try {
        return await LoadHostVersions(accountIds);
    } catch {
        return new Map();
    }
}

export function CurrentVersionsQuietly(): CurrentVersions | null {
    try {
        return CurrentVersions();
    } catch {
        return null;
    }
}
