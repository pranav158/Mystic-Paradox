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

import { GetPartyForPlayer } from "../controllers/party";
import { IsGuildMember } from "../controllers/guild";
import { logger } from "../logger";
import { RegisteredConnection } from "./SessionRegistry";
import { escapeXml, sanitizeName } from "./xml";

/**
 * WP8 (task #7) — secure Party MUC. Captured room JID (plan §27):
 *   Party-<partyId>@muc.prod.ol.epicgames.com/<nick>   (nick = displayName:userId:resource)
 * where <partyId> already carries the `_<base64(buildId)>` suffix from MakePartyId — so the room
 * localpart is exactly `Party-` + partyId (do NOT append another suffix).
 *
 * AUTHORIZATION IS BY THE AUTHENTICATED ACCOUNT, NEVER THE NICK: a client joins Party-<partyId>
 * only if the durable GetPartyForPlayer(accountId).partyId === partyId. The nick is presentation data echoed
 * back. City-<uuid> rooms are dev-gated + explicitly insecure (DEV_CITY_MUC) until an
 * accountId->instance mapping exists (task #8).
 *
 * MUC subset implemented (XEP-0045 over RFC 7395): join -> existing occupants' presence to joiner
 * + self-presence(110); notify existing occupants of the newcomer; groupchat message fanout;
 * leave/disconnect -> unavailable presence to remaining occupants; room removed when empty.
 */

const MUC_DOMAIN = "muc.prod.ol.epicgames.com";
const XMPP_DOMAIN = "prod.ol.epicgames.com";
const NS_MUC_USER = "http://jabber.org/protocol/muc#user";
const NS_STANZAS = "urn:ietf:params:xml:ns:xmpp-stanzas";
const MAX_GROUPCHAT_BYTES = 4 * 1024;
const MAX_ROOM_LOCAL_LENGTH = 256;
const MAX_NICK_LENGTH = 256;
const MAX_STANZA_ID_LENGTH = 128;

// DEV-ONLY, INSECURE: City (Ramsgate instance) rooms have no authoritative accountId->instance
// mapping yet (plan §27 / reviewer task #8), so we cannot verify a user really belongs to a given
// City-<uuid>. When enabled (default during this dev phase), ANY authenticated user may join ANY
// City-* room. Set REALTIME_XMPP_DEV_CITY_MUC=false to disable until the mapping exists.
const DEV_CITY_MUC = process.env.REALTIME_XMPP_DEV_CITY_MUC !== "false";

// DEV-ONLY, INSECURE: same story as City rooms above, but for Hunt (island) instances. Without this,
// authorizeJoin() falls through to "unknown room type" and the client is denied every Hunt-<uuid> MUC
// join, retrying forever - island chat is silently and permanently broken. Set
// REALTIME_XMPP_DEV_HUNT_MUC=false to disable until an accountId->instance mapping exists.
const DEV_HUNT_MUC = process.env.REALTIME_XMPP_DEV_HUNT_MUC !== "false";

interface Occupant {
    accountId: string;
    resource: string;
    nick: string;
    conn: RegisteredConnection;
}

/**
 * [2026-10-21] The server's own name in chat (server notices, broadcastSystemLine), in the game's nick form displayName:userId:resource.
 * No game may take it: a join whose nick shows this name, or names the server as its user, is refused (IsServerChatNick).
 */
export const SERVER_CHAT_NICK = "Mystic%20Paradox:server:system";

export function IsServerChatNick(nick: string): boolean {
    const [shown, userId] = nick.split(":");
    let name = shown ?? "";
    try {
        name = decodeURIComponent(name);
    } catch {
        // A malformed escape is not the server's name.
    }
    return name.trim().toLowerCase() === "mystic paradox" || (userId ?? "").trim().toLowerCase() === "server";
}

function occupantKey(accountId: string, resource: string): string {
    return `${accountId}\u0000${resource}`;
}

function fullJid(accountId: string, resource: string): string {
    return `${accountId}@${XMPP_DOMAIN}/${resource}`;
}

/** Parse "Party-<id>@muc.domain/<nick>" -> parts. Returns undefined if not a well-formed room JID. */
export function parseRoomJid(to: string, requireNick = false): { roomBare: string; roomLocal: string; nick: string } | undefined {
    const slash = to.indexOf("/");
    const roomBare = slash >= 0 ? to.slice(0, slash) : to;
    const nick = slash >= 0 ? to.slice(slash + 1) : "";
    const at = roomBare.indexOf("@");
    if (at <= 0 || roomBare.indexOf("@", at + 1) >= 0) return undefined;
    const roomLocal = roomBare.slice(0, at);
    const domain = roomBare.slice(at + 1).toLowerCase();
    if (
        domain !== MUC_DOMAIN ||
        roomLocal.length === 0 || roomLocal.length > MAX_ROOM_LOCAL_LENGTH ||
        (requireNick && nick.length === 0) || nick.length > MAX_NICK_LENGTH
    ) {
        return undefined;
    }
    // Emit the canonical owned domain even if the client used different casing.
    return { roomBare: `${roomLocal}@${MUC_DOMAIN}`, roomLocal, nick };
}

/**
 * [2026-10-14 realms S2, design section 7.5] What the chat asks the realms module about a City room. A City-<uuid> room whose uuid
 * is a realm's hub room id belongs to that realm: only its members who are not banned may join it. The default answers from the
 * realms module, and only when that module is on (with it off there are no realm rooms).
 */
export interface RealmHubRoomAuthority {
    /** The realm whose hub has this room id, or undefined for any other room. Throws when the lookup cannot be made. */
    realmOfHubRoom(hubRoomId: string): Promise<string | undefined>;
    isMember(realmId: string, accountId: string): Promise<boolean>;
    isBanned(realmId: string, accountId: string): Promise<boolean>;
    /** The room ids (lower-case UUIDs) of a realm's Ramsgate and Training hubs. */
    hubRoomIds(realmId: string): string[];
    /**
     * [2026-10-17] Whether the id is a live player-hosted hunt that the account is in (its host or a roster member). The game names
     * the city room it joins after its game session id, and for a hosted hunt that id is the hunt's session id, so a hunt's players
     * ask for City-<their hunt's session id>. Optional: without it such a room falls back to the dev City rule.
     */
    isHuntSessionMember?(sessionId: string, accountId: string): Promise<boolean>;
}

/** Hunt states whose server no longer serves its players (a City room named after such a hunt is refused). */
const ENDED_HUNT_STATES = new Set(["COMPLETED", "ABORTED", "FENCED"]);

// Loaded on first use: the chat must not pull in the realms module's database code while the module is off.
const DefaultRealmHubRoomAuthority: RealmHubRoomAuthority = {
    async realmOfHubRoom(hubRoomId) {
        const config = require("../realms/realmsConfig") as typeof import("../realms/realmsConfig");
        if (!config.IsRealmsModuleEnabled()) return undefined;
        const realms = require("../realms") as typeof import("../realms");
        return (await realms.GetRealmsService().findByHubRoomId(hubRoomId))?.realmId;
    },
    async isMember(realmId, accountId) {
        const realms = require("../realms") as typeof import("../realms");
        return realms.GetRealmsService().isMember(realmId, accountId);
    },
    async isBanned(realmId, accountId) {
        const realms = require("../realms") as typeof import("../realms");
        return realms.GetRealmsService().isBanned(realmId, accountId);
    },
    hubRoomIds(realmId) {
        const realms = require("../realms") as typeof import("../realms");
        return [realms.HubRoomId(realmId, "RAMSGATE"), realms.HubRoomId(realmId, "TRAINING")];
    },
    async isHuntSessionMember(sessionId, accountId) {
        const extension = require("../extensions/p2p") as typeof import("../extensions/p2p");
        if (!extension.GetP2PExtension().loaded) return false;
        const persistence = require("../p2p/persistence") as typeof import("../p2p/persistence");
        const hunt = await persistence.GetP2PRepositories().p2pHunts.findHunt(sessionId);
        if (hunt === undefined || hunt.sessionKind === "REALM_HUB" || ENDED_HUNT_STATES.has(hunt.state)) return false;
        return hunt.hostAccountId === accountId || hunt.roster.some((member) => member.accountId === accountId);
    }
};

export class RoomService {
    private readonly rooms = new Map<string, Map<string, Occupant>>();
    private cityWarned = false;
    private huntWarned = false;

    constructor(
        private readonly devCityMuc = DEV_CITY_MUC,
        private readonly devHuntMuc = DEV_HUNT_MUC,
        private readonly realmHubs: RealmHubRoomAuthority = DefaultRealmHubRoomAuthority,
    ) {}

    /**
     * Handle a MUC join (directed available presence). Sends occupant/self presence directly to the
     * relevant connections and returns any frames the JOINER's own connection should send.
     */
    async joinRoom(conn: RegisteredConnection, to: string): Promise<string[]> {
        const target = parseRoomJid(to, true);
        const accountId = conn.accountId;
        const resource = conn.resource;
        if (!target || !accountId || !resource) return [];

        // [2026-10-21] The server's chat name is never a player's (server notices come from it).
        const auth = IsServerChatNick(target.nick) ? { ok: false as const, reason: "server nick" } : await this.authorizeJoin(target.roomLocal, accountId);
        if (!auth.ok) {
            logger.warn(`[XMPP] MUC join denied (${auth.reason}) room=${sanitizeName(target.roomLocal)}`);
            return [
                `<presence type="error" from="${escapeXml(target.roomBare)}/${escapeXml(target.nick)}" to="${escapeXml(fullJid(accountId, resource))}">` +
                `<error type="auth"><not-allowed xmlns="${NS_STANZAS}"/></error></presence>`,
            ];
        }

        let room = this.rooms.get(target.roomLocal);
        if (!room) {
            room = new Map<string, Occupant>();
            this.rooms.set(target.roomLocal, room);
        }

        const joiner: Occupant = { accountId, resource, nick: target.nick, conn };
        const joinerFull = fullJid(accountId, resource);
        const frames: string[] = [];

        // 1) Existing occupants' presence -> the joiner.
        for (const occ of room.values()) {
            frames.push(this.occupantPresence(target.roomBare, occ.nick, fullJid(occ.accountId, occ.resource), joinerFull, false));
            // 2) Newcomer presence -> each existing occupant.
            occ.conn.send(this.occupantPresence(target.roomBare, target.nick, joinerFull, fullJid(occ.accountId, occ.resource), false));
        }

        // Register the occupant (replacing any prior same-resource entry).
        room.set(occupantKey(accountId, resource), joiner);

        // 3) Self-presence (status 110) -> the joiner, last.
        frames.push(this.occupantPresence(target.roomBare, target.nick, joinerFull, joinerFull, true));

        logger.info(`[XMPP] MUC join room=${sanitizeName(target.roomLocal)} occupants=${room.size}`);
        return frames;
    }

    /** Fan out a groupchat message to every occupant of the room. Sender must be an occupant. */
    groupMessage(conn: RegisteredConnection, to: string, stanzaId: string, body: string): void {
        const target = parseRoomJid(to);
        const accountId = conn.accountId;
        const resource = conn.resource;
        if (!target || !accountId || !resource) return;

        const room = this.rooms.get(target.roomLocal);
        if (!room) return;
        const sender = room.get(occupantKey(accountId, resource));
        if (!sender) {
            logger.warn(`[XMPP] groupchat denied (not an occupant of ${sanitizeName(target.roomLocal)})`);
            return;
        }
        if (body.trim().length === 0 || Buffer.byteLength(body, "utf8") > MAX_GROUPCHAT_BYTES) return;

        const idAttr = stanzaId.length > 0 && stanzaId.length <= MAX_STANZA_ID_LENGTH
            ? ` id="${escapeXml(stanzaId)}"`
            : "";
        let delivered = 0;
        for (const occ of room.values()) {
            const frame =
                `<message type="groupchat" from="${escapeXml(target.roomBare)}/${escapeXml(sender.nick)}" ` +
                `to="${escapeXml(fullJid(occ.accountId, occ.resource))}"${idAttr}><body>${escapeXml(body)}</body></message>`;
            occ.conn.send(frame);
            delivered += 1;
        }
        logger.info(`[XMPP] groupchat room=${sanitizeName(target.roomLocal)} delivered=${delivered} bytes=${Buffer.byteLength(body, "utf8")}`);
    }

    /**
     * [2026-10-21] A line from the server (a server notice) to every game in a chat room, once per game connection: a Ramsgate or hunt
     * room is used first, so a game that is also in its party room does not see the line twice. It comes from SERVER_CHAT_NICK, which no
     * game can join as. Answers the lines sent.
     */
    broadcastSystemLine(text: string): number {
        if (text.trim().length === 0 || Buffer.byteLength(text, "utf8") > MAX_GROUPCHAT_BYTES) return 0;
        const rank = (roomLocal: string) => (roomLocal.startsWith("City-") || roomLocal.startsWith("Hunt-") ? 0 : 1);
        const reached = new Set<RegisteredConnection>();
        for (const [roomLocal, room] of [...this.rooms.entries()].sort(([a], [b]) => rank(a) - rank(b))) {
            for (const occ of room.values()) {
                if (reached.has(occ.conn)) continue;
                reached.add(occ.conn);
                occ.conn.send(
                    `<message type="groupchat" from="${escapeXml(`${roomLocal}@${MUC_DOMAIN}`)}/${escapeXml(SERVER_CHAT_NICK)}" ` +
                    `to="${escapeXml(fullJid(occ.accountId, occ.resource))}"><body>${escapeXml(text)}</body></message>`);
            }
        }
        logger.info(`[XMPP] server line delivered=${reached.size} rooms=${this.rooms.size}`);
        return reached.size;
    }

    /**
     * [2026-10-26] A server line into the named rooms only (room locals such as City-<realm hub room id>, matched without case: the
     * game may send the uuid in either case), once per game connection. Answers the games reached.
     */
    /** [2026-10-26] The accounts in these chat rooms now (a realm's Ramsgate and Training rooms: its players in game). */
    occupantAccounts(roomLocals: string[]): string[] {
        const wanted = new Set(roomLocals.map((local) => local.toLowerCase()));
        const accounts = new Set<string>();
        for (const [roomLocal, room] of this.rooms.entries()) {
            if (!wanted.has(roomLocal.toLowerCase())) continue;
            for (const occ of room.values()) accounts.add(occ.accountId);
        }
        return [...accounts];
    }

    broadcastRoomsLine(roomLocals: string[], text: string): number {
        if (text.trim().length === 0 || Buffer.byteLength(text, "utf8") > MAX_GROUPCHAT_BYTES) return 0;
        const wanted = new Set(roomLocals.map((local) => local.toLowerCase()));
        const reached = new Set<RegisteredConnection>();
        for (const [roomLocal, room] of this.rooms.entries()) {
            if (!wanted.has(roomLocal.toLowerCase())) continue;
            for (const occ of room.values()) {
                if (reached.has(occ.conn)) continue;
                reached.add(occ.conn);
                occ.conn.send(
                    `<message type="groupchat" from="${escapeXml(`${roomLocal}@${MUC_DOMAIN}`)}/${escapeXml(SERVER_CHAT_NICK)}" ` +
                    `to="${escapeXml(fullJid(occ.accountId, occ.resource))}"><body>${escapeXml(text)}</body></message>`);
            }
        }
        logger.info(`[XMPP] server line to ${wanted.size} room(s) delivered=${reached.size}`);
        return reached.size;
    }

    /**
     * Explicit leave (unavailable presence to a room).
     * [2026-10-24] The leaver gets its own unavailable presence back (XEP-0045 7.14: status 110, its own JID in the item), also when
     * it was not an occupant. The game's MUC client keeps a room it left "exit pending" until that presence arrives, and refuses every
     * later join of the same room id ("Another operation already pending"): a realm's Ramsgate room has the same id on every visit,
     * so after the first hunt the game never joined it again and every Ramsgate message it sent was dropped ("unable to send").
     */
    leaveRoom(conn: RegisteredConnection, to: string): void {
        const target = parseRoomJid(to);
        if (!target || !conn.accountId || !conn.resource) return;
        const leaving = this.rooms.get(target.roomLocal)?.get(occupantKey(conn.accountId, conn.resource));
        this.removeOccupant(target.roomLocal, conn.accountId, conn.resource);
        const leaverFull = fullJid(conn.accountId, conn.resource);
        const nick = leaving?.nick ?? target.nick;
        conn.send(
            `<presence type="unavailable" from="${escapeXml(nick.length > 0 ? `${target.roomBare}/${nick}` : target.roomBare)}" ` +
            `to="${escapeXml(leaverFull)}"><x xmlns="${NS_MUC_USER}"><item affiliation="member" role="none" ` +
            `jid="${escapeXml(leaverFull)}"/><status code="110"/></x></presence>`,
        );
    }

    /**
     * Room-join authorization. Party-<partyId>: the authenticated account must be a member of that
     * Phoenix party (never the nick); Guild-<guildId> likewise for the guild. City-<uuid>: dev-gated + insecure (no instance mapping yet).
     */
    private async authorizeJoin(roomLocal: string, accountId: string): Promise<{ ok: boolean; reason: string }> {
        if (roomLocal.startsWith("Party-")) {
            const partyId = roomLocal.slice("Party-".length);
            const party = await GetPartyForPlayer(accountId);
            if (party && party.partyId === partyId) return { ok: true, reason: "" };
            return { ok: false, reason: "not a party member" };
        }
        // [2026-10-21] Guild-<guildId>: the authenticated account must be a member of that guild (never the nick).
        if (roomLocal.startsWith("Guild-")) {
            const guildId = roomLocal.slice("Guild-".length);
            try {
                if (guildId.length > 0 && await IsGuildMember(guildId, accountId)) return { ok: true, reason: "" };
            } catch (error) {
                logger.warn(`[XMPP] guild lookup for a Guild room failed; refusing the join: ${error}`);
                return { ok: false, reason: "guild lookup failed" };
            }
            return { ok: false, reason: "not a guild member" };
        }
        if (roomLocal.startsWith("City-")) {
            // A realm's hub room: its members only, and not the banned (the realm's own rules; the dev rule does not apply).
            let realmId: string | undefined;
            try {
                realmId = await this.realmHubs.realmOfHubRoom(roomLocal.slice("City-".length));
            } catch (error) {
                logger.warn(`[XMPP] realm lookup for a City room failed; refusing the join: ${error}`);
                return { ok: false, reason: "realm lookup failed" };
            }
            if (realmId !== undefined) {
                if (await this.realmHubs.isBanned(realmId, accountId)) return { ok: false, reason: "realm banned" };
                if (!(await this.realmHubs.isMember(realmId, accountId))) return { ok: false, reason: "not a realm member" };
                return { ok: true, reason: "" };
            }
            // [2026-10-17] A player-hosted hunt's own city room (City-<the hunt's session id>): its players only.
            if (this.realmHubs.isHuntSessionMember !== undefined) {
                try {
                    if (await this.realmHubs.isHuntSessionMember(roomLocal.slice("City-".length), accountId)) return { ok: true, reason: "" };
                } catch (error) {
                    logger.warn(`[XMPP] hunt lookup for a City room failed: ${error}`);
                }
            }
            if (!this.devCityMuc) return { ok: false, reason: "city muc disabled" };
            if (!this.cityWarned) {
                this.cityWarned = true;
                logger.warn(
                    "[XMPP][INSECURE] dev City MUC enabled: any authenticated user may join any City-* room " +
                    "(no accountId->instance authorization yet — task #8). Set REALTIME_XMPP_DEV_CITY_MUC=false to disable.",
                );
            }
            return { ok: true, reason: "" };
        }
        if (roomLocal.startsWith("Hunt-")) {
            if (!this.devHuntMuc) return { ok: false, reason: "hunt muc disabled" };
            if (!this.huntWarned) {
                this.huntWarned = true;
                logger.warn(
                    "[XMPP][INSECURE] dev Hunt MUC enabled: any authenticated user may join any Hunt-* room " +
                    "(no accountId->instance authorization yet — task #8). Set REALTIME_XMPP_DEV_HUNT_MUC=false to disable.",
                );
            }
            return { ok: true, reason: "" };
        }
        return { ok: false, reason: "unknown room type" };
    }

    /**
     * Remove a closed connection from every room it occupied (called on teardown).
     * [2026-11-04] Only the entries this connection holds: a newer connection of the same game (same resource) that already joined
     * keeps its place when the old one is closed later (an idle timeout comes minutes after the game reconnected).
     */
    onConnectionClosed(conn: RegisteredConnection): void {
        if (!conn.accountId || !conn.resource) return;
        for (const roomLocal of [...this.rooms.keys()]) {
            this.removeOccupant(roomLocal, conn.accountId, conn.resource, { onlyConn: conn });
        }
    }

    /**
     * Evict every live resource for an account after a committed durable membership removal.
     * [2026-11-04] Every eviction also tells the evicted game it is out (its own unavailable presence, as for a leave): the game's MUC
     * client otherwise keeps the room as joined and never sends a join for it again. A player who left a party and was invited back
     * into the same party could then neither send to nor read its party chat ("groupchat denied (not an occupant)").
     */
    evictPartyMember(partyId: string, accountId: string): void {
        const roomLocal = `Party-${partyId}`;
        const room = this.rooms.get(roomLocal);
        if (room == undefined) return;
        for (const occupant of [...room.values()]) {
            if (occupant.accountId === accountId) this.removeOccupant(roomLocal, accountId, occupant.resource, { tellLeaver: true });
        }
    }

    /** [2026-10-21] An account left or was removed from a guild: every resource of it leaves the Guild-<guildId> room. */
    evictGuildMember(guildId: string, accountId: string): void {
        const roomLocal = `Guild-${guildId}`;
        const room = this.rooms.get(roomLocal);
        if (room == undefined) return;
        for (const occupant of [...room.values()]) {
            if (occupant.accountId === accountId) this.removeOccupant(roomLocal, accountId, occupant.resource, { tellLeaver: true });
        }
    }

    /** [2026-10-21] A guild was disbanded: everyone leaves its room. */
    evictGuildRoom(guildId: string): void {
        const roomLocal = `Guild-${guildId}`;
        const room = this.rooms.get(roomLocal);
        if (room == undefined) return;
        for (const occupant of [...room.values()]) this.removeOccupant(roomLocal, occupant.accountId, occupant.resource, { tellLeaver: true });
    }

    /**
     * [2026-10-14 realms S2] A member was kicked, banned or left the realm: every resource of the account leaves the realm's hub
     * rooms (the Ramsgate and the Training room), with the usual unavailable presence to the others.
     */
    evictRealmMember(realmId: string, accountId: string): void {
        for (const hubRoomId of this.realmHubs.hubRoomIds(realmId)) {
            const roomLocal = `City-${hubRoomId}`;
            const room = this.rooms.get(roomLocal);
            if (room == undefined) continue;
            for (const occupant of [...room.values()]) {
                if (occupant.accountId === accountId) this.removeOccupant(roomLocal, accountId, occupant.resource, { tellLeaver: true });
            }
        }
    }

    /** `onlyConn`: remove the entry only if that connection holds it. `tellLeaver`: send the leaver its own unavailable presence. */
    private removeOccupant(roomLocal: string, accountId: string, resource: string,
        options: { onlyConn?: RegisteredConnection; tellLeaver?: boolean } = {}): void {
        const room = this.rooms.get(roomLocal);
        if (!room) return;
        const key = occupantKey(accountId, resource);
        const leaving = room.get(key);
        if (!leaving) return;
        if (options.onlyConn !== undefined && leaving.conn !== options.onlyConn) return;
        room.delete(key);

        const roomBare = `${roomLocal}@${MUC_DOMAIN}`;
        const leavingFull = fullJid(leaving.accountId, leaving.resource);
        for (const occ of room.values()) {
            occ.conn.send(
                `<presence type="unavailable" from="${escapeXml(roomBare)}/${escapeXml(leaving.nick)}" ` +
                `to="${escapeXml(fullJid(occ.accountId, occ.resource))}"><x xmlns="${NS_MUC_USER}">` +
                `<item affiliation="member" role="participant" jid="${escapeXml(leavingFull)}"/></x></presence>`,
            );
        }
        if (options.tellLeaver) {
            // The same self-presence a leave gets (leaveRoom): status 110, role none.
            leaving.conn.send(
                `<presence type="unavailable" from="${escapeXml(roomBare)}/${escapeXml(leaving.nick)}" ` +
                `to="${escapeXml(leavingFull)}"><x xmlns="${NS_MUC_USER}"><item affiliation="member" role="none" ` +
                `jid="${escapeXml(leavingFull)}"/><status code="110"/></x></presence>`,
            );
        }
        if (room.size === 0) this.rooms.delete(roomLocal);
    }

    /** occupantFull is the JID of the occupant this presence describes; toFull is the recipient. */
    private occupantPresence(roomBare: string, nick: string, occupantFull: string, toFull: string, isSelf: boolean): string {
        const selfStatus = isSelf ? `<status code="110"/>` : "";
        return (
            `<presence from="${escapeXml(roomBare)}/${escapeXml(nick)}" to="${escapeXml(toFull)}">` +
            `<x xmlns="${NS_MUC_USER}"><item affiliation="member" role="participant" jid="${escapeXml(occupantFull)}"/>${selfStatus}</x></presence>`
        );
    }
}

export const roomService = new RoomService();
