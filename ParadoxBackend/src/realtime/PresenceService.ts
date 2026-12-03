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

import { GetRepositories, GetUnitOfWork } from "../persistence";
import { logger } from "../logger";
import { sessionRegistry } from "./SessionRegistry";
import type { RegisteredConnection } from "./SessionRegistry";
import { escapeXml } from "./xml";

/**
 * WP5 — accepted-friend presence (plan §11). When a resource becomes available, we push the
 * account's presence to each ACCEPTED friend's live resources, and push those online friends'
 * presence back to the newly-online account. When the account's LAST resource goes away we
 * broadcast unavailable after a short reconnect grace (cancelled if it reconnects), so travel /
 * brief drops don't produce a false offline (plan §11.3, §20.4).
 *
 * [2026-10-21] Rich presence: the game's own presence (its <status> JSON, whose "Status" the social panel shows as the friend's
 * line, and <show>) is kept per account and passed on, where it was dropped before (friends saw no activity). Friends get it on the
 * account's online transition and whenever it changes.
 * A newly bound resource learns every online friend, those inside their reconnect grace included: leaving them out showed them
 * offline there until their next real sign-in, since their reconnect is not announced again.
 *
 * [2026-10-31] Party members too. The game counts another party member online only from that member's chat presence (or while
 * they share its game session): UArchonPartyPrimary::UpdateParty leaves the party when every other member reads offline
 * ("Leaving party due to all members being offline") and the leader's game kicks a member that does. Two players who were not
 * friends had no presence of each other, so a party they formed while in different places (one on a hunt, the other in Ramsgate)
 * broke within a second of the accept. Party members who are not friends now get each other's presence: on every connect (a
 * resume within grace too, as one may have joined while the other was reconnecting), on a change and on going offline; and
 * before an invite's acceptance is stored (sharePresenceBeforePartyJoin), so the inviter's game already has the new member's
 * presence when its party poll first shows them. Friends keep the rules above (no repeated "came online").
 *
 * Authority: MongoDB friendship edges decide who is a friend (only status === "ACCEPTED") and the party
 * repository who shares the account's party; the live session registry decides who is online. Anyone else receives nothing.
 */

const XMPP_DOMAIN = "prod.ol.epicgames.com"; // captured logical domain (plan §27)

// Hunt/city travel tears down and re-establishes the client's XMPP socket, and the round trip
// (HUNT_GO_NOW_MIN/MAX_DELAY_MS synchronized release window in matchmaking.ts, 10-20s, plus actual
// level load/streaming time) routinely exceeds a few seconds. A grace window shorter than that turns
// every hunt join/leave into a spurious "friend went offline" / "friend came online" toast pair for
// everyone on the account's friends list. 45s comfortably covers travel while still reading a real
// quit as offline in a reasonable time. Override with REALTIME_XMPP_RECONNECT_GRACE_MS if needed.
function ReadGraceMs(): number {
    const Value = Number(process.env.REALTIME_XMPP_RECONNECT_GRACE_MS);
    return Number.isFinite(Value) && Value > 0 ? Math.floor(Value) : 45_000;
}
const RECONNECT_GRACE_MS = ReadGraceMs();

function bareJid(accountId: string): string {
    return `${escapeXml(accountId)}@${XMPP_DOMAIN}`;
}

/** [2026-10-21] An available presence; `status` (the game's rich presence JSON) and `show` are added when known. */
export function availableFrame(fromAccountId: string, fromResource: string, toAccountId: string, status?: string, show?: string): string {
    const head = `<presence from="${bareJid(fromAccountId)}/${escapeXml(fromResource)}" to="${bareJid(toAccountId)}"`;
    const body = (show !== undefined ? `<show>${escapeXml(show)}</show>` : "") + (status !== undefined ? `<status>${escapeXml(status)}</status>` : "");
    return body.length === 0 ? `${head}/>` : `${head}>${body}</presence>`;
}

export function unavailableFrame(fromAccountId: string, toAccountId: string): string {
    return `<presence type="unavailable" from="${bareJid(fromAccountId)}" to="${bareJid(toAccountId)}"/>`;
}

/** [2026-10-21] What an account's game last said about itself: <status> (its rich presence JSON) and <show>. */
export interface SelfPresence {
    status?: string;
    show?: string;
}

/** [2026-10-21] Rewrites a friend's status for one viewer (the realm note); answers the status unchanged when there is nothing to add. */
export type PresenceStatusDescriber = (subjectId: string, viewerId: string, status: string) => Promise<string>;

interface KnownPresence extends SelfPresence {
    /** The resource that sent it (the "from" of the frames friends get). */
    resource: string;
}

function SamePresence(a: SelfPresence | undefined, b: SelfPresence): boolean {
    return a !== undefined && a.status === b.status && a.show === b.show;
}

async function acceptedFriendIds(accountId: string): Promise<string[]> {
    try {
        const edges = await GetRepositories().friendships.listForOwner(accountId);
        return edges.filter((e) => e.status === "ACCEPTED").map((e) => e.otherId);
    } catch (e) {
        logger.error(`[XMPP] presence: friend lookup failed for account: ${e}`);
        return [];
    }
}

/** [2026-10-31] The other members of the account's party; none when it has no party or the lookup fails. */
async function otherPartyMemberIds(accountId: string): Promise<string[]> {
    try {
        const party = await GetRepositories().parties.findByMember(accountId);
        return party === undefined ? [] : party.members.filter((member) => member !== accountId);
    } catch (e) {
        logger.error(`[XMPP] presence: party lookup failed for account: ${e}`);
        return [];
    }
}

async function recordPartyPresence(accountId: string, state: "ONLINE" | "OFFLINE"): Promise<void> {
    try {
        const party = await GetRepositories().parties.findByMember(accountId);
        if (party == undefined) return;
        const now = new Date().toISOString();
        await GetRepositories().parties.appendEvent({
            partyId: party.partyId,
            partyRevision: party.revision,
            eventType: "PARTY_PRESENCE_CHANGED",
            recipientAccountIds: party.members,
            payload: { accountId, state, observedAt: now },
            now
        });
        // The presence service reaches OFFLINE only after the reconnect grace expires. At that
        // point remove the stale member through the durable party transaction. PartyRepository
        // deterministically promotes the first remaining member when the old leader left.
        if (state === "OFFLINE") {
            await GetUnitOfWork().withTransaction((repos, session) =>
                repos.parties.leave(accountId, now, session)
            );
        }
    } catch (error) {
        logger.error(`[XMPP] party presence outbox failed: ${error}`);
    }
}

interface PresenceRegistry {
    isOnline(accountId: string): boolean;
    connectionsFor(accountId: string): RegisteredConnection[];
    connectionFor(accountId: string, resource: string): RegisteredConnection | undefined;
}

/**
 * Account presence is a logical state above individual XMPP resources. Keeping this state in a
 * small injectable service makes reconnect behavior deterministic and directly testable.
 */
export class PresenceService {
    private readonly pendingOffline = new Map<string, NodeJS.Timeout>();
    // Remains set throughout reconnect grace. Replacing or adding a resource is not a new online
    // transition and must not be rebroadcast to friends.
    private readonly announcedOnline = new Set<string>();
    // [2026-10-21] The last self-presence of each logically online account (kept through the reconnect grace).
    private readonly lastPresence = new Map<string, KnownPresence>();

    constructor(
        private readonly registry: PresenceRegistry,
        private readonly lookupFriendIds: (accountId: string) => Promise<string[]>,
        private readonly reconnectGraceMs: number,
        private readonly recordPresence: (accountId: string, state: "ONLINE" | "OFFLINE") => Promise<void> = async () => {},
        private readonly describe: PresenceStatusDescriber = async (_subjectId, _viewerId, status) => status,
        // [2026-10-31] The other members of the account's party (those who are not friends get its presence too).
        private readonly lookupPartyMemberIds: (accountId: string) => Promise<string[]> = async () => [],
    ) {}

    /** [2026-10-31] Who hears about the account: its accepted friends, and the other members of its party who are not friends. */
    private async audienceOf(accountId: string): Promise<{ friends: string[]; partyOnly: string[] }> {
        const [friends, members] = await Promise.all([this.lookupFriendIds(accountId), this.lookupPartyMemberIds(accountId)]);
        const friendSet = new Set(friends);
        const partyOnly = [...new Set(members)].filter((id) => id !== accountId && !friendSet.has(id));
        return { friends, partyOnly };
    }

    /** A resource became available: sync presence both directions with online accepted friends (and party members, above). */
    async onResourceAvailable(accountId: string, resource: string, self: SelfPresence = {}): Promise<void> {
        const isFreshOnlineTransition = !this.announcedOnline.has(accountId);
        this.announcedOnline.add(accountId);

        const pending = this.pendingOffline.get(accountId);
        if (pending) {
            clearTimeout(pending);
            this.pendingOffline.delete(accountId);
        }

        const current: KnownPresence = { resource, status: self.status, show: self.show };
        // Friends hear about the account on its actual offline -> online transition, and again when a reconnect brings a
        // different presence (travel usually does); a reconnect within grace with the same presence sends them nothing.
        const changed = isFreshOnlineTransition || !SamePresence(this.lastPresence.get(accountId), current);
        this.lastPresence.set(accountId, current);

        const { friends, partyOnly } = await this.audienceOf(accountId);
        // Only the newly-available resource needs the current friend snapshot. Sending it to every
        // resource on the account replays "friend came online" on already-running clients.
        const currentConn = this.registry.connectionFor(accountId, resource);
        let transitionNotified = 0;
        let partyNotified = 0;
        let snapshotSent = 0;

        const friendSet = new Set(friends);
        for (const otherId of [...friends, ...partyOnly]) {
            const isFriend = friendSet.has(otherId);
            // [2026-10-31] A party member who is not a friend gets it on every connect (see the class comment).
            if ((changed || !isFriend) && await this.sendPresence(accountId, current, otherId) > 0) {
                if (isFriend) transitionNotified += 1;
                else partyNotified += 1;
            }

            // Tell only this new resource which accepted friends (and party members) are online: with the presence they sent
            // (inside their reconnect grace included), else each live resource that has not sent one yet.
            if (!currentConn) continue;
            const known = this.announcedOnline.has(otherId) ? this.lastPresence.get(otherId) : undefined;
            if (known !== undefined) {
                currentConn.send(availableFrame(otherId, known.resource, accountId, await this.statusFor(otherId, accountId, known.status), known.show));
                snapshotSent += 1;
                continue;
            }
            for (const fc of this.registry.connectionsFor(otherId)) {
                currentConn.send(availableFrame(otherId, fc.resource ?? "", accountId));
                snapshotSent += 1;
            }
        }
        logger.info(
            `[XMPP] presence available resource="${resource}" transition=${isFreshOnlineTransition ? "online" : "resume"} ` +
            `onlineFriendsNotified=${transitionNotified} friendSnapshotFrames=${snapshotSent} partyMembersNotified=${partyNotified}`,
        );
        if (isFreshOnlineTransition) await this.recordPresence(accountId, "ONLINE");
    }

    /**
     * [2026-10-21] A later self-presence of a resource that is available already (the game's activity changed): online friends get
     * it when it differs from what they have; the same presence again sends nothing.
     */
    async onPresenceUpdate(accountId: string, resource: string, self: SelfPresence = {}): Promise<void> {
        if (!this.announcedOnline.has(accountId)) {
            await this.onResourceAvailable(accountId, resource, self);
            return;
        }
        const current: KnownPresence = { resource, status: self.status, show: self.show };
        if (SamePresence(this.lastPresence.get(accountId), current)) return;
        this.lastPresence.set(accountId, current);
        const { friends, partyOnly } = await this.audienceOf(accountId);
        let notified = 0;
        let partyNotified = 0;
        for (const friendId of friends) {
            if (await this.sendPresence(accountId, current, friendId) > 0) notified += 1;
        }
        for (const memberId of partyOnly) {
            if (await this.sendPresence(accountId, current, memberId) > 0) partyNotified += 1;
        }
        logger.info(`[XMPP] presence update resource="${resource}" onlineFriendsNotified=${notified} partyMembersNotified=${partyNotified}`);
    }

    /**
     * [2026-10-31] An account joins a party (or is about to): it and each other member who is not its friend learn each other's
     * presence at once, each way the last full presence when known (with the viewer's realm note), else a bare frame per live
     * resource (what sign-in sends). Friends already have it. Answers the frames sent; an offline side gets and gives nothing.
     */
    async onPartyJoin(joinerId: string, memberIds: readonly string[]): Promise<number> {
        const friends = new Set(await this.lookupFriendIds(joinerId));
        let sent = 0;
        for (const memberId of new Set(memberIds)) {
            if (memberId === joinerId || friends.has(memberId)) continue;
            sent += await this.announce(joinerId, memberId);
            sent += await this.announce(memberId, joinerId);
        }
        return sent;
    }

    /** [2026-10-31] One account's presence to every live resource of another (onPartyJoin); answers the frames sent. */
    private async announce(fromId: string, toId: string): Promise<number> {
        const toConns = this.registry.connectionsFor(toId);
        if (toConns.length === 0) return 0;
        const known = this.announcedOnline.has(fromId) ? this.lastPresence.get(fromId) : undefined;
        const frames = known !== undefined
            ? [availableFrame(fromId, known.resource, toId, await this.statusFor(fromId, toId, known.status), known.show)]
            : this.registry.connectionsFor(fromId).map((fc) => availableFrame(fromId, fc.resource ?? "", toId));
        for (const tc of toConns) for (const frame of frames) tc.send(frame);
        return frames.length * toConns.length;
    }

    /**
     * [2026-10-21] The account's last presence as a frame to one viewer (with the viewer's realm note), or undefined when the
     * account is not online. For a friendship that starts while both play, so the new friend sees the activity.
     */
    async presenceFrameFor(accountId: string, viewerId: string): Promise<string | undefined> {
        const presence = this.announcedOnline.has(accountId) ? this.lastPresence.get(accountId) : undefined;
        if (presence === undefined) return undefined;
        return availableFrame(accountId, presence.resource, viewerId, await this.statusFor(accountId, viewerId, presence.status), presence.show);
    }

    /** A resource went away: if it was the last one, broadcast unavailable after grace. */
    async onResourceUnavailable(accountId: string): Promise<void> {
        if (this.registry.isOnline(accountId)) return; // other resources remain — no offline
        if (!this.announcedOnline.has(accountId)) return; // resource never announced available
        if (this.pendingOffline.has(accountId)) return; // already scheduled

        const timer = setTimeout(() => {
            this.pendingOffline.delete(accountId);
            if (this.registry.isOnline(accountId)) return; // reconnected during grace
            void this.broadcastUnavailable(accountId);
        }, this.reconnectGraceMs);
        timer.unref();
        this.pendingOffline.set(accountId, timer);
    }

    /** Clear pending timers during an orderly service shutdown (also keeps unit tests isolated). */
    close(): void {
        for (const timer of this.pendingOffline.values()) clearTimeout(timer);
        this.pendingOffline.clear();
        this.announcedOnline.clear();
        this.lastPresence.clear();
    }

    /** The account's presence to each live resource of one friend, with that friend's note; answers the frames sent. */
    private async sendPresence(accountId: string, presence: KnownPresence, friendId: string): Promise<number> {
        const friendConns = this.registry.connectionsFor(friendId);
        if (friendConns.length === 0) return 0; // friend offline — nothing to send
        const frame = availableFrame(accountId, presence.resource, friendId, await this.statusFor(accountId, friendId, presence.status), presence.show);
        for (const fc of friendConns) fc.send(frame);
        return friendConns.length;
    }

    private async statusFor(subjectId: string, viewerId: string, status: string | undefined): Promise<string | undefined> {
        if (status === undefined) return undefined;
        try {
            return await this.describe(subjectId, viewerId, status);
        } catch {
            return status;
        }
    }

    private async broadcastUnavailable(accountId: string): Promise<void> {
        const { friends, partyOnly } = await this.audienceOf(accountId);
        // The repository lookups above are asynchronous; a resource may have reconnected while they ran.
        if (this.registry.isOnline(accountId)) return;
        if (!this.announcedOnline.delete(accountId)) return;
        this.lastPresence.delete(accountId);

        let notified = 0;
        let partyNotified = 0;
        for (const otherId of [...friends, ...partyOnly]) {
            for (const fc of this.registry.connectionsFor(otherId)) {
                fc.send(unavailableFrame(accountId, otherId));
                if (partyOnly.includes(otherId)) partyNotified += 1;
                else notified += 1;
            }
        }
        logger.info(`[XMPP] presence unavailable friendsNotified=${notified} partyMembersNotified=${partyNotified}`);
        await this.recordPresence(accountId, "OFFLINE");
    }
}

const presenceService = new PresenceService(sessionRegistry, acceptedFriendIds, RECONNECT_GRACE_MS, recordPartyPresence, undefined,
    otherPartyMemberIds);

export async function onResourceAvailable(accountId: string, resource: string, self?: SelfPresence): Promise<void> {
    await presenceService.onResourceAvailable(accountId, resource, self);
}

/** [2026-10-21] A later presence stanza of an available resource (see PresenceService.onPresenceUpdate). */
export async function onPresenceUpdate(accountId: string, resource: string, self?: SelfPresence): Promise<void> {
    await presenceService.onPresenceUpdate(accountId, resource, self);
}

export async function onResourceUnavailable(accountId: string): Promise<void> {
    await presenceService.onResourceUnavailable(accountId);
}

/** [2026-10-21] The account's last full presence readdressed to the viewer, or undefined when it is not online (presenceFrameFor). */
export async function lastPresenceFrame(fromAccountId: string, toAccountId: string): Promise<string | undefined> {
    return presenceService.presenceFrameFor(fromAccountId, toAccountId);
}

/**
 * [2026-10-31] Before an invite's acceptance is stored (routes/party.ts): the accepting account and the members of the inviting party
 * learn each other's presence, so neither game reads the other as offline when the join first shows in its party poll (the class
 * comment). Only for a pending invite of the inviter's current party; it never throws, and the accept goes on either way.
 */
export async function sharePresenceBeforePartyJoin(recipientId: string, inviterId: string): Promise<void> {
    try {
        // Not only while its chat is connected: inside its reconnect grace (a travel) its last presence still goes to the party.
        const repos = GetRepositories();
        const invite = (await repos.parties.listPendingInvites(recipientId, new Date().toISOString()))
            .find((candidate) => candidate.sendingPlayerId === inviterId);
        if (invite === undefined) return;
        const party = await repos.parties.findByMember(inviterId);
        if (party === undefined || party.partyId !== invite.partyId) return;   // the accept would be refused
        const frames = await presenceService.onPartyJoin(recipientId, party.members);
        logger.info(`[XMPP] party presence shared before a join members=${party.members.length} frames=${frames}`);
    } catch (error) {
        logger.warn(`[XMPP] party presence before a join not shared: ${error}`);
    }
}

/** [2026-10-31] After a join is stored (the party outbox's JOIN event, PartyOutboxDispatcher): the same exchange again, for any path. */
export async function sharePresenceAfterPartyJoin(joinerId: string, memberIds: readonly string[]): Promise<void> {
    try {
        const frames = await presenceService.onPartyJoin(joinerId, memberIds);
        if (frames > 0) logger.info(`[XMPP] party presence shared after a join members=${memberIds.length} frames=${frames}`);
    } catch (error) {
        logger.warn(`[XMPP] party presence after a join not shared: ${error}`);
    }
}
