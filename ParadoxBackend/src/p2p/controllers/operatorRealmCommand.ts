/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { logger } from "../../logger";
import { GetP2PRepositories, WithP2PTransaction } from "../persistence";
import { HUB_LIVE_STATES, IsRealmHub } from "../realm/realmHubRules";

/**
 * [2026-10-26] An operator stops or restarts a realm host's realm: one REALM_HOST_COMMAND on the host's control channel. The host's
 * launcher (0.1.93+) does what its own Stop realm / Restart realm buttons do, for the realm servers it started and nothing else, and
 * tells the host why. Older launchers ignore the message. A stopped realm sends its players back to the menu; a restart brings it up
 * again with the same limits.
 */

export const REALM_HOST_ACTIONS = ["stop", "restart"] as const;
export type RealmHostAction = (typeof REALM_HOST_ACTIONS)[number];
export const REALM_HOST_MESSAGE_MAX = 200;
const COMMAND_LIFETIME_MS = 5 * 60_000;

export function IsRealmHostAction(value: unknown): value is RealmHostAction {
    return typeof value === "string" && (REALM_HOST_ACTIONS as readonly string[]).includes(value);
}

export interface RealmHostCommandDeps {
    /** The accounts that host a live realm hub now. */
    liveHosts(): Promise<string[]>;
    send(accountId: string, action: RealmHostAction, message: string, nowMs: number): Promise<void>;
    now(): number;
}

/** Sends the command to each host (one message each, duplicates dropped); answers who was sent it. */
export async function SendRealmHostCommand(hostAccountIds: string[], action: RealmHostAction, message: string,
    deps: RealmHostCommandDeps = DefaultDeps()): Promise<string[]> {
    const text = message.replace(/[\r\n\t]/g, " ").trim().slice(0, REALM_HOST_MESSAGE_MAX);
    const hosts = [...new Set(hostAccountIds.filter((id) => id.length > 0))];
    const nowMs = deps.now();
    for (const host of hosts) await deps.send(host, action, text, nowMs);
    logger.warn(`[RealmHostCommand] ${action} sent to ${hosts.length} host(s)`);
    return hosts;
}

/** The accounts hosting a live realm hub now (the ones a "stop every realm" reaches). */
export function LiveRealmHosts(deps: RealmHostCommandDeps = DefaultDeps()): Promise<string[]> {
    return deps.liveHosts();
}

function DefaultDeps(): RealmHostCommandDeps {
    return {
        liveHosts: async () => {
            const hubs = await GetP2PRepositories().p2pHunts.listLifecycleHunts([...HUB_LIVE_STATES], 1000);
            return [...new Set(hubs.filter((hub) => IsRealmHub(hub)).map((hub) => hub.hostAccountId).filter((id): id is string => typeof id === "string"))];
        },
        send: async (accountId, action, message, nowMs) => {
            await WithP2PTransaction(async (repos, session) => {
                await repos.p2pHunts.enqueueControlMessage({
                    accountId, messageType: "REALM_HOST_COMMAND", payload: { action, message },
                    createdAt: new Date(nowMs).toISOString(), expiresAt: new Date(nowMs + COMMAND_LIFETIME_MS).toISOString()
                }, session);
            });
        },
        now: () => Date.now(),
    };
}
