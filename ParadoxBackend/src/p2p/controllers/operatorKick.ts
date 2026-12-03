/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { logger } from "../../logger";
import { roomService } from "../../realtime/RoomService";
import { GetP2PRepositories, P2PHuntSessionRecord, WithP2PTransaction } from "../persistence";
import { HUB_LIVE_STATES, IsRealmHub } from "../realm/realmHubRules";
import { EndRealmHub, RemoveRealmMemberFromHubs } from "./realmHubLifecycle";

/**
 * [2026-10-25] An operator takes a player out of the game now (a kick, or the kick a ban or a disable makes). Hubs and hunts
 * run on the players' PCs, so nothing on the server alone does it: the player leaves every realm hub it is in and that realm's live
 * hunts the way a realm host's kick does (RemoveRealmMemberFromHubs: its launcher stops its join, its tickets die, the host drops its
 * link, and the player is told why), and every hub it hosts ends (EndRealmHub, which ends that host's realm hunts with it). The
 * account and its realm memberships are not touched: after a kick the player may come back at once.
 */

const OPERATOR_KICK_REASON = "OPERATOR_KICK";
const MAX_REALMS = 8;
const NOTICE_LIFETIME_MS = 10 * 60_000;

export interface OperatorKickInput {
    accountId: string;
    /** The sentence the player is shown (launcher, and the game from its runtime). */
    message: string;
    /** The operator's reason as given, kept with the notice; may be empty. */
    reasonText?: string;
}

export interface OperatorKickResult {
    /** Realms the player was taken out of as a member. */
    realms: string[];
    /** Hubs the player hosted that ended (with their realm hunts). */
    hostedEnded: number;
    /** True when the player was in nothing live (it was still told, in case its game is between servers). */
    nothingLive: boolean;
}

export interface OperatorKickDeps {
    /** The account's newest live presence row (PENDING, TICKETED, ADMITTED), any hub. */
    findLivePresence(accountId: string): Promise<{ sessionId: string } | undefined>;
    findSession(sessionId: string): Promise<P2PHuntSessionRecord | undefined>;
    findActiveHunt(accountId: string): Promise<P2PHuntSessionRecord | undefined>;
    /** Live realm hubs (HUB_LIVE_STATES); the kick keeps those the account hosts. */
    listLiveHubs(): Promise<P2PHuntSessionRecord[]>;
    removeFromRealm(realmId: string, accountId: string, notice: { reasonText?: string; message: string }): Promise<number>;
    endHub(hub: P2PHuntSessionRecord): Promise<boolean>;
    /** One notice to the player when no member removal sent one. */
    notify(accountId: string, message: string, reasonText?: string): Promise<void>;
    evictChat(realmId: string, accountId: string): void;
}

export async function KickAccount(input: OperatorKickInput, deps: OperatorKickDeps = DefaultDeps()): Promise<OperatorKickResult> {
    const { accountId, message } = input;
    const notice = { reasonText: input.reasonText, message };

    // The hubs it hosts end first: their presence rows (its own as the host included) stop being live, so the member pass below only
    // finds realms where it is a guest.
    let hostedEnded = 0;
    for (const hub of await deps.listLiveHubs()) {
        if (!IsRealmHub(hub) || hub.hostAccountId !== accountId) continue;
        if (await deps.endHub(hub)) hostedEnded += 1;
        if (hub.realmId) deps.evictChat(hub.realmId, accountId);
    }

    const realms: string[] = [];
    for (let pass = 0; pass < MAX_REALMS; pass++) {
        const presence = await deps.findLivePresence(accountId);
        if (presence === undefined) break;
        const hub = await deps.findSession(presence.sessionId);
        const realmId = hub?.realmId;
        if (realmId === undefined || realms.includes(realmId)) break;
        await deps.removeFromRealm(realmId, accountId, notice);
        deps.evictChat(realmId, accountId);
        realms.push(realmId);
    }

    // A realm hunt it plays in after leaving the hub (its presence row is LEFT, not live): the same removal drops it from that hunt.
    const hunt = await deps.findActiveHunt(accountId);
    if (hunt?.realmId !== undefined && hunt.hostAccountId !== accountId && !realms.includes(hunt.realmId)) {
        await deps.removeFromRealm(hunt.realmId, accountId, notice);
        realms.push(hunt.realmId);
    }

    // A member removal already told the player; a host whose hubs ended, or a player in nothing live, gets the notice here.
    if (realms.length === 0) await deps.notify(accountId, message, input.reasonText);
    const result = { realms, hostedEnded, nothingLive: realms.length === 0 && hostedEnded === 0 };
    logger.warn(`[OperatorKick] account=${accountId} realms=${realms.length} hostedEnded=${hostedEnded}${result.nothingLive ? " (nothing live)" : ""}`);
    return result;
}

function DefaultDeps(): OperatorKickDeps {
    const repos = () => GetP2PRepositories();
    return {
        findLivePresence: (accountId) => repos().realmHub.findForAccount(accountId),
        findSession: (sessionId) => repos().p2pHunts.findHunt(sessionId),
        findActiveHunt: (accountId) => repos().p2pHunts.findActiveHuntForAccount(accountId),
        listLiveHubs: async () => (await repos().p2pHunts.listLifecycleHunts([...HUB_LIVE_STATES], 1000)).filter((hunt) => IsRealmHub(hunt)),
        removeFromRealm: (realmId, accountId, notice) => RemoveRealmMemberFromHubs(realmId, accountId, "KICK", notice),
        endHub: async (hub) => (await EndRealmHub(hub.sessionId, hub.generation, OPERATOR_KICK_REASON, "ABORTED", { actorType: "ADMIN" })) !== undefined,
        notify: async (accountId, message, reasonText) => {
            const now = Date.now();
            await WithP2PTransaction(async (p2pRepos, session) => {
                await p2pRepos.p2pHunts.enqueueControlMessage({
                    accountId, messageType: "REALM_REMOVAL_NOTICE",
                    payload: { realmId: null, reason: "KICKED", realmName: null, reasonText: reasonText ?? null, message },
                    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + NOTICE_LIFETIME_MS).toISOString()
                }, session);
            });
        },
        evictChat: (realmId, accountId) => roomService.evictRealmMember(realmId, accountId),
    };
}
