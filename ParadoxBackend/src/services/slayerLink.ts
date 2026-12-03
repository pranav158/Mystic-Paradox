/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import crypto from "crypto";
import { logger } from "../logger";
import { tryLoadGameData } from "../gameData/loader";
import { GetRepositories, SlayerLinkInviteRecord, SlayerLinkPrize, SlayerLinkRecord, SlayerLinkSlotRecord } from "../persistence";

// [2026-11-04] Slayer Link, the game's "link with a friend for seven days" (the game's own rules throughout). The game's texts:
// one friend per link, three slots, requests expire after 48 hours, "Charge up your Slayer link level by earning Hunt Pass XP while
// partied together with your linked Slayer", one prize per level from the link's pool, granted when the seven days are up.
// The rules and request shapes below were read from the 1.14.7 client and its tables.
// - The pool is drawn here, by the game's rule (its tables in game-data/slayer_link_rewards.json), not taken from a game server:
//   a player-hosted server could send any pool. The game server's own pool (PUT /slayerlink/links/rewards) is logged only.
// - Link XP is kept on the link and served as the Linked_Slayer_Slot_N track the game reads (it never grants that track itself).
// - The rewards are granted here when the game asks for them after the link's end (GET /slayerlink/links/rewards/...), answered with
//   is_service_granting true: the game then only shows them and deletes the link.

export const SLAYER_LINK_SLOTS = 3;
export const INVITE_EXPIRY_HOURS = 48;
export const LINK_DURATION_HOURS = 168;
/** The Linked_Slayer_Slot_N ranks 1..4 (progression_config.json): link levels. */
export const LINK_LEVEL_XP = [5, 400, 800, 1600] as const;
export const LINK_MAX_XP = LINK_LEVEL_XP[LINK_LEVEL_XP.length - 1];
export const SLAYER_LINK_TRACK = /^Linked_Slayer_Slot_([1-3])$/;
const HOUR_MS = 60 * 60 * 1000;
/** A closed request (cancelled, rejected, expired) is still listed this long, so the other side's game can tell its player. */
const CLOSED_INVITE_SHOWN_MS = 24 * HOUR_MS;

// ---- The reward table and the pool ----

export interface SlayerLinkRewardRow { id: string; catalogId: string; quantity: number; weight: number; class: number }
export interface SlayerLinkRewardTable { classesToDraw: number[]; maxRewards: number; rewards: SlayerLinkRewardRow[] }

let CachedTable: SlayerLinkRewardTable | null | undefined;

/** The game's tables, or undefined without the file (then no link can be made). */
export function SlayerLinkRewardTableData(): SlayerLinkRewardTable | undefined {
    if (CachedTable === undefined) {
        const Raw = tryLoadGameData<SlayerLinkRewardTable>("slayer_link_rewards.json");
        const Valid = Raw !== undefined && Array.isArray(Raw.classesToDraw) && Array.isArray(Raw.rewards) && Number.isInteger(Raw.maxRewards);
        CachedTable = Valid ? Raw : null;
        if (!Valid) logger.warn("[SlayerLink] game-data/slayer_link_rewards.json missing or malformed: no link can be made");
    }
    return CachedTable ?? undefined;
}

/**
 * The game's draw (ULinkedSlayerComponent::GeneratePrizePoolInternal): classesToDraw[i] prizes from the rows of class i, by weight,
 * without repeats; an item the player already holds and can hold only once (an accessory) is left out; then the pool is shuffled.
 */
export function DrawPrizePool(table: SlayerLinkRewardTable, random: () => number, alreadyHeld: (catalogId: string) => boolean): SlayerLinkPrize[] {
    const Pool: SlayerLinkPrize[] = [];
    table.classesToDraw.forEach((Count, ClassIndex) => {
        const Candidates = table.rewards.filter((Row) => Row.class === ClassIndex && Row.weight > 0 && !alreadyHeld(Row.catalogId));
        for (let Pick = 0; Pick < Count && Candidates.length > 0; Pick++) {
            const Total = Candidates.reduce((Sum, Row) => Sum + Row.weight, 0);
            let Roll = random() * Total;
            let Index = Candidates.findIndex((Row) => (Roll -= Row.weight) < 0);
            if (Index < 0) Index = Candidates.length - 1;
            const [Row] = Candidates.splice(Index, 1);
            Pool.push({ catalog_id: Row.catalogId, quantity: Row.quantity, received_for_level: -1 });
        }
    });
    for (let Index = Pool.length - 1; Index > 0; Index--) {
        const Other = Math.floor(random() * (Index + 1));
        [Pool[Index], Pool[Other]] = [Pool[Other], Pool[Index]];
    }
    return Pool;
}

/** The link's level for its XP: 0..4. */
export function LinkLevel(xp: number): number {
    return LINK_LEVEL_XP.filter((Required) => xp >= Required).length;
}

/** Adds link XP (at most up to the last level); each level reached draws the next undrawn prize of the pool. Returns the new levels. */
export function ApplyLinkXp(slot: SlayerLinkSlotRecord, amount: number, maxRewards: number): number[] {
    const Before = LinkLevel(slot.xp);
    slot.xp = Math.min(LINK_MAX_XP, slot.xp + Math.max(0, Math.floor(amount)));
    const Reached: number[] = [];
    for (let Level = Before + 1; Level <= Math.min(LinkLevel(slot.xp), maxRewards); Level++) {
        const Prize = slot.prizePool.find((Entry) => Entry.received_for_level === -1);
        if (Prize !== undefined) Prize.received_for_level = Level;
        Reached.push(Level);
    }
    return Reached;
}

// ---- Records ----

export function EmptySlayerLinkRecord(userId: string, nowIso: string): SlayerLinkRecord {
    return { userId, slots: [], invites: [], updatedAt: nowIso };
}

function LinkEnded(slot: SlayerLinkSlotRecord, now: number): boolean {
    return Date.parse(slot.endsAt) <= now;
}

/** Marks pending requests past their expiry as expired and drops closed ones shown long enough. True when something changed. */
export function TidySlayerLinkRecord(record: SlayerLinkRecord, now: number): boolean {
    let Changed = false;
    const NowIso = new Date(now).toISOString();
    for (const Invite of record.invites) {
        if (Invite.status === "pending" && Date.parse(Invite.expires) <= now) {
            Invite.status = "expired";
            Invite.changedAt = NowIso;
            Changed = true;
        }
    }
    const Kept = record.invites.filter((Invite) => Invite.status === "pending" || now - Date.parse(Invite.changedAt) < CLOSED_INVITE_SHOWN_MS);
    if (Kept.length !== record.invites.length) {
        record.invites = Kept;
        Changed = true;
    }
    return Changed;
}

/** Slots 1..3 neither linked nor held by a pending request this account sent. */
export function FreeSlots(record: SlayerLinkRecord | undefined): number[] {
    const Used = new Set<number>([
        ...(record?.slots ?? []).map((Slot) => Slot.slot),
        ...(record?.invites ?? []).filter((Invite) => Invite.direction === "sent" && Invite.status === "pending").map((Invite) => Invite.slot),
    ]);
    return [1, 2, 3].filter((Slot) => !Used.has(Slot));
}

function LinkedOrAsked(record: SlayerLinkRecord | undefined, otherId: string): boolean {
    return (record?.slots ?? []).some((Slot) => Slot.partnerId === otherId)
        || (record?.invites ?? []).some((Invite) => Invite.otherId === otherId && Invite.status === "pending");
}

/** GET /slayerlink/status_good (also /invites and /links): the game's shapes. */
export function SlayerLinkStatusPayload(record: SlayerLinkRecord | undefined) {
    return {
        config: { invite_expiry_hours: INVITE_EXPIRY_HOURS, link_duration_hours: LINK_DURATION_HOURS },
        invites: (record?.invites ?? []).map((Invite) => ({
            account_id: Invite.otherId, direction: Invite.direction, expires: Invite.expires, link_id: Invite.linkId,
            slot: Invite.slot, status: Invite.status,
        })),
        links: (record?.slots ?? []).map((Slot) => ({
            account_id: Slot.partnerId, linked_account_id: Slot.partnerId, link_id: Slot.linkId, ends: Slot.endsAt, slot: Slot.slot,
            prize_pool: Slot.prizePool,
        })),
    };
}

// ---- Operations ----

export interface SlayerLinkDeps {
    now(): number;
    random(): number;
    areFriends(a: string, b: string): Promise<boolean>;
    partyMembers(userId: string): Promise<string[]>;
    /** The accessories the player holds (an accessory prize is left out of the pool when held). */
    heldAccessories(userId: string): Promise<Set<string>>;
    /** Grants the drawn prizes once (idempotent per link); true when they are in the inventory. */
    grant(userId: string, linkId: string, prizes: SlayerLinkPrize[]): Promise<boolean>;
}

const DefaultDeps: SlayerLinkDeps = {
    now: () => Date.now(),
    random: () => crypto.randomInt(0, 0x7fffffff) / 0x7fffffff,
    areFriends: async (a, b) => (await GetRepositories().friendships.find(a, b))?.status === "ACCEPTED",
    partyMembers: async (userId) => (await (await import("../controllers/party")).GetPartyForPlayer(userId))?.members ?? [],
    heldAccessories: async (userId) => new Set((await InstancedCatalogIds(userId)).filter((Id) => Id.startsWith("AC_"))),
    grant: GrantPrizes,
};

let Deps: SlayerLinkDeps = DefaultDeps;

/** Tests: replace some dependencies; undefined restores the defaults. */
export function UseSlayerLinkDepsForTest(partial: Partial<SlayerLinkDeps> | undefined): void {
    Deps = partial === undefined ? DefaultDeps : { ...DefaultDeps, ...partial };
}

// Every change runs one at a time: a link or a request is written to two documents.
let Queue: Promise<unknown> = Promise.resolve();
function Serialized<T>(work: () => Promise<T>): Promise<T> {
    const Next = Queue.then(work, work);
    Queue = Next.catch(() => undefined);
    return Next;
}

async function Load(userId: string): Promise<SlayerLinkRecord> {
    const Record = (await GetRepositories().slayerLinks.get(userId)) ?? EmptySlayerLinkRecord(userId, new Date(Deps.now()).toISOString());
    TidySlayerLinkRecord(Record, Deps.now());
    return Record;
}

async function Save(...records: SlayerLinkRecord[]): Promise<void> {
    const NowIso = new Date(Deps.now()).toISOString();
    for (const Record of records) {
        Record.updatedAt = NowIso;
        await GetRepositories().slayerLinks.save(Record);
    }
}

export class SlayerLinkError extends Error {
    constructor(readonly code: string, message: string, readonly status = 409) { super(message); }
}

export async function GetSlayerLinkStatus(userId: string) {
    return SlayerLinkStatusPayload(await Load(userId));
}

/** POST /slayerlink/availability: a friend is available when they have a free slot and no link or request with the caller. */
export async function SlayerLinkAvailability(userId: string, accountIds: string[]): Promise<{ account_id: string; available: boolean }[]> {
    const Mine = await Load(userId);
    const Answers: { account_id: string; available: boolean }[] = [];
    for (const OtherId of accountIds) {
        let Available = false;
        if (OtherId !== userId && !LinkedOrAsked(Mine, OtherId) && await Deps.areFriends(userId, OtherId)) {
            Available = FreeSlots(await Load(OtherId)).length > 0;
        }
        Answers.push({ account_id: OtherId, available: Available });
    }
    return Answers;
}

/** PUT /slayerlink/invite: a link request from `fromId`'s slot to a friend. Returns the link id. */
export function SendSlayerLinkInvite(fromId: string, toId: string, slot: number): Promise<string> {
    return Serialized(async () => {
        if (toId === fromId) throw new SlayerLinkError("SLAYER_LINK_SELF", "You cannot forge a link with yourself.");
        if (!Number.isInteger(slot) || slot < 1 || slot > SLAYER_LINK_SLOTS) throw new SlayerLinkError("SLAYER_LINK_BAD_SLOT", "Choose a link slot from 1 to 3.", 400);
        if (SlayerLinkRewardTableData() === undefined) throw new SlayerLinkError("SLAYER_LINK_OFF", "Slayer Link is not available on this server.", 503);
        if (!await Deps.areFriends(fromId, toId)) throw new SlayerLinkError("SLAYER_LINK_NOT_FRIENDS", "A Slayer link can be forged with a friend only.");
        const [From, To] = [await Load(fromId), await Load(toId)];
        if (!FreeSlots(From).includes(slot)) throw new SlayerLinkError("SLAYER_LINK_SLOT_TAKEN", "That link slot is in use.");
        if (LinkedOrAsked(From, toId) || LinkedOrAsked(To, fromId)) throw new SlayerLinkError("SLAYER_LINK_EXISTS", "You already have a link or a request with this Slayer.");
        if (FreeSlots(To).length === 0) throw new SlayerLinkError("SLAYER_LINK_FULL", "This Slayer has no free link slot.");
        const Now = Deps.now();
        const Base = { linkId: crypto.randomUUID(), slot, expires: new Date(Now + INVITE_EXPIRY_HOURS * HOUR_MS).toISOString(), status: "pending" as const, changedAt: new Date(Now).toISOString() };
        From.invites.push({ ...Base, otherId: toId, direction: "sent" });
        To.invites.push({ ...Base, otherId: fromId, direction: "received" });
        await Save(From, To);
        logger.info(`[SlayerLink] invite ${fromId} slot ${slot} -> ${toId} link=${Base.linkId}`);
        return Base.linkId;
    });
}

/** POST /slayerlink/invite: "accept" (into the caller's `slot`), "reject" or "cancel" the request between the caller and `otherId`. */
export function AnswerSlayerLinkInvite(userId: string, otherId: string, action: string, slot: number): Promise<void> {
    return Serialized(async () => {
        const [Mine, Theirs] = [await Load(userId), await Load(otherId)];
        const MyInvite = Mine.invites.find((Invite) => Invite.otherId === otherId && Invite.status === "pending");
        const TheirInvite = Theirs.invites.find((Invite) => Invite.otherId === userId && Invite.linkId === MyInvite?.linkId);
        if (MyInvite === undefined) throw new SlayerLinkError("SLAYER_LINK_NO_REQUEST", "There is no open Slayer link request with this Slayer.", 404);
        const Close = (Invite: SlayerLinkInviteRecord | undefined, status: SlayerLinkInviteRecord["status"]) => {
            if (Invite === undefined) return;
            Invite.status = status;
            Invite.changedAt = new Date(Deps.now()).toISOString();
        };
        const Drop = (Record: SlayerLinkRecord, linkId: string) => { Record.invites = Record.invites.filter((Invite) => Invite.linkId !== linkId); };

        if (action === "accept" && MyInvite.direction === "received") {
            const Table = SlayerLinkRewardTableData();
            if (Table === undefined) throw new SlayerLinkError("SLAYER_LINK_OFF", "Slayer Link is not available on this server.", 503);
            const MySlot = FreeSlots(Mine).includes(slot) ? slot : FreeSlots(Mine)[0];
            if (MySlot === undefined) throw new SlayerLinkError("SLAYER_LINK_FULL", "Your Slayer Link slots are full!");
            if (Theirs.slots.some((Slot) => Slot.slot === MyInvite.slot)) throw new SlayerLinkError("SLAYER_LINK_SLOT_TAKEN", "Their link slot is in use.");
            const Now = Deps.now();
            const Common = { linkId: MyInvite.linkId, startedAt: new Date(Now).toISOString(), endsAt: new Date(Now + LINK_DURATION_HOURS * HOUR_MS).toISOString(), xp: 0 };
            const MineHeld = await Deps.heldAccessories(userId);
            const TheirsHeld = await Deps.heldAccessories(otherId);
            Mine.slots.push({ ...Common, slot: MySlot, partnerId: otherId, partnerSlot: MyInvite.slot,
                prizePool: DrawPrizePool(Table, Deps.random, (Id) => MineHeld.has(Id)) });
            Theirs.slots.push({ ...Common, slot: MyInvite.slot, partnerId: userId, partnerSlot: MySlot,
                prizePool: DrawPrizePool(Table, Deps.random, (Id) => TheirsHeld.has(Id)) });
            Drop(Mine, MyInvite.linkId);
            Drop(Theirs, MyInvite.linkId);
            logger.info(`[SlayerLink] linked ${otherId} slot ${MyInvite.slot} + ${userId} slot ${MySlot} link=${MyInvite.linkId} ends=${Common.endsAt}`);
        }
        else if (MyInvite.direction === "sent") {
            // The sender withdraws: gone on its side, "cancelled" on the other's.
            Drop(Mine, MyInvite.linkId);
            Close(TheirInvite, "cancelled");
            logger.info(`[SlayerLink] request cancelled by ${userId} (to ${otherId}) link=${MyInvite.linkId}`);
        }
        else {
            // The receiver turns it down ("reject", or "cancel" from its side).
            Drop(Mine, MyInvite.linkId);
            Close(TheirInvite, "rejected");
            logger.info(`[SlayerLink] request ${action === "reject" ? "rejected" : action} by ${userId} (from ${otherId}) link=${MyInvite.linkId}`);
        }
        await Save(Mine, Theirs);
    });
}

/** DELETE /slayerlink/invites/{account_id}: every request between the caller and that account, both sides. */
export function DeleteSlayerLinkInvites(userId: string, otherId: string): Promise<number> {
    return Serialized(async () => {
        const [Mine, Theirs] = [await Load(userId), await Load(otherId)];
        const Before = Mine.invites.length;
        Mine.invites = Mine.invites.filter((Invite) => Invite.otherId !== otherId);
        Theirs.invites = Theirs.invites.filter((Invite) => Invite.otherId !== userId);
        await Save(Mine, Theirs);
        return Before - Mine.invites.length;
    });
}

/**
 * DELETE /slayerlink/links: entries {account_id, slot, delete_pair}. A link that ended and whose prizes were not granted yet is granted
 * first (also the partner's side under delete_pair), so no player loses prizes they earned. An unfinished link ends with nothing.
 */
export function DeleteSlayerLinks(userId: string, entries: { accountId?: string; slot?: number; deletePair?: boolean }[]): Promise<number> {
    return Serialized(async () => {
        const Mine = await Load(userId);
        const Touched = new Map<string, SlayerLinkRecord>([[userId, Mine]]);
        let Removed = 0;
        for (const Entry of entries) {
            const Slot = Mine.slots.find((Candidate) => (Entry.slot !== undefined && Candidate.slot === Entry.slot)
                || (Entry.accountId !== undefined && Candidate.partnerId === Entry.accountId));
            if (Slot === undefined) continue;
            await GrantIfEnded(Mine, Slot);
            Mine.slots = Mine.slots.filter((Candidate) => Candidate !== Slot);
            Removed++;
            logger.info(`[SlayerLink] link deleted by ${userId} slot ${Slot.slot} partner=${Slot.partnerId} link=${Slot.linkId} pair=${Entry.deletePair === true}`);
            if (Entry.deletePair === true) {
                const Theirs = Touched.get(Slot.partnerId) ?? await Load(Slot.partnerId);
                Touched.set(Slot.partnerId, Theirs);
                const TheirSlot = Theirs.slots.find((Candidate) => Candidate.linkId === Slot.linkId);
                if (TheirSlot !== undefined) {
                    await GrantIfEnded(Theirs, TheirSlot);
                    Theirs.slots = Theirs.slots.filter((Candidate) => Candidate !== TheirSlot);
                }
            }
        }
        await Save(...Touched.values());
        return Removed;
    });
}

async function GrantIfEnded(record: SlayerLinkRecord, slot: SlayerLinkSlotRecord): Promise<void> {
    if (slot.grantedAt !== undefined || !LinkEnded(slot, Deps.now())) return;
    const Won = slot.prizePool.filter((Prize) => Prize.received_for_level > 0);
    if (Won.length === 0 || await Deps.grant(record.userId, slot.linkId, Won)) slot.grantedAt = new Date(Deps.now()).toISOString();
}

/**
 * GET /slayerlink/links/rewards/{account_id}/{slot}: after the link's end, grants the prizes its levels drew (once) and returns them.
 * The owner is the caller, or the account named when the caller is its partner's server. Before the end: refused (the game deletes
 * the link after a successful answer).
 */
export function ClaimSlayerLinkRewards(callerId: string, accountId: string, slot: number): Promise<{ is_service_granting: true; rewards: SlayerLinkPrize[] }> {
    return Serialized(async () => {
        let Owner = await Load(callerId);
        let Slot = Owner.slots.find((Candidate) => Candidate.slot === slot);
        if (Slot === undefined && accountId !== callerId) {
            Owner = await Load(accountId);
            Slot = Owner.slots.find((Candidate) => Candidate.slot === slot);
        }
        if (Slot === undefined) throw new SlayerLinkError("SLAYER_LINK_NO_LINK", "No Slayer link in that slot.", 404);
        if (!LinkEnded(Slot, Deps.now())) throw new SlayerLinkError("SLAYER_LINK_NOT_ENDED", "This Slayer link has not ended yet.");
        await GrantIfEnded(Owner, Slot);
        if (Slot.grantedAt === undefined) throw new SlayerLinkError("SLAYER_LINK_GRANT_FAILED", "The rewards could not be granted; try again.", 503);
        await Save(Owner);
        const Won = Slot.prizePool.filter((Prize) => Prize.received_for_level > 0);
        logger.info(`[SlayerLink] rewards ${Owner.userId} slot ${Slot.slot} link=${Slot.linkId} level=${LinkLevel(Slot.xp)} granted=[${Won.map((Prize) => `${Prize.catalog_id} x${Prize.quantity}`).join(", ")}]`);
        return { is_service_granting: true, rewards: Won };
    });
}

/** Hunt Pass XP stored for `userId` charges every running link whose partner is in the player's party now. */
export function SlayerLinkHuntPassXp(userId: string, amount: number): Promise<void> {
    if (!(amount > 0)) return Promise.resolve();
    return Serialized(async () => {
        const Record = await GetRepositories().slayerLinks.get(userId);
        if (Record === undefined || Record.slots.length === 0) return;
        const Table = SlayerLinkRewardTableData();
        const Now = Deps.now();
        const Running = Record.slots.filter((Slot) => !LinkEnded(Slot, Now) && Slot.xp < LINK_MAX_XP);
        if (Running.length === 0) return;
        const Party = new Set(await Deps.partyMembers(userId));
        let Changed = false;
        for (const Slot of Running) {
            if (!Party.has(Slot.partnerId)) continue;
            const Before = Slot.xp;
            const Levels = ApplyLinkXp(Slot, amount, Table?.maxRewards ?? LINK_LEVEL_XP.length);
            Changed = true;
            logger.info(`[SlayerLink] xp ${userId} slot ${Slot.slot} partner=${Slot.partnerId} ${Before} -> ${Slot.xp}${Levels.length > 0 ? ` level ${Levels.join(",")}` : ""}`);
        }
        if (Changed) await Save(Record);
    });
}

/** The Linked_Slayer_Slot_N progress the game reads: the link's own XP (0 for an empty slot). */
export async function SlayerLinkTrackProgress(userId: string, progressionId: string): Promise<number | undefined> {
    const Match = SLAYER_LINK_TRACK.exec(progressionId);
    if (Match === null) return undefined;
    const Record = await GetRepositories().slayerLinks.get(userId);
    return Record?.slots.find((Slot) => Slot.slot === Number(Match[1]))?.xp ?? 0;
}

// ---- The grant ----

async function FirstCharacterId(userId: string): Promise<string | undefined> {
    const { GetCharactersForUid } = await import("../controllers/character");
    const Characters: any = await GetCharactersForUid(userId);
    const Character = Array.isArray(Characters) ? Characters[0] : undefined;
    return Character?.id ?? Character?.characterId;
}

async function InstancedCatalogIds(userId: string): Promise<string[]> {
    const CharacterId = await FirstCharacterId(userId);
    if (CharacterId === undefined) return [];
    const { GetInventoryForUserIdAndCharacterId } = await import("../controllers/inventory");
    const Inventory: any = await GetInventoryForUserIdAndCharacterId(userId, CharacterId);
    let Items: any[] = [];
    try {
        const Raw = Inventory?.instancedItems;
        Items = typeof Raw === "string" ? JSON.parse(Raw) : Array.isArray(Raw) ? Raw : [];
    } catch { Items = []; }
    return Items.map((Item) => Item?.catalogId).filter((Id): Id is string => typeof Id === "string");
}

function StableHex(text: string, length: number): string {
    return crypto.createHash("sha256").update(text).digest("hex").slice(0, length).toUpperCase();
}

/** One inventory transaction per link (its id from the link), so a retry never grants twice. Accessories are instanced items. */
async function GrantPrizes(userId: string, linkId: string, prizes: SlayerLinkPrize[]): Promise<boolean> {
    const CharacterId = await FirstCharacterId(userId);
    if (CharacterId === undefined) {
        logger.warn(`[SlayerLink] cannot grant ${userId}'s link ${linkId}: no character`);
        return false;
    }
    const Held = new Set(await InstancedCatalogIds(userId));
    const Instanced = prizes.filter((Prize) => Prize.catalog_id.startsWith("AC_") && !Held.has(Prize.catalog_id)).map((Prize) => ({
        catalogId: Prize.catalog_id, instanceId: StableHex(`slayer-link-instance:${userId}:${linkId}:${Prize.catalog_id}`, 26), itemData: null, updateVersion: 0,
    }));
    const Stacked = prizes.filter((Prize) => !Prize.catalog_id.startsWith("AC_")).map((Prize) => ({ catalogId: Prize.catalog_id, quantity: Prize.quantity }));
    const { RunInventoryTransaction } = await import("../controllers/inventory");
    const Applied = await RunInventoryTransaction(userId, CharacterId, StableHex(`slayer-link-grant:${userId}:${linkId}`, 32),
        Instanced, Stacked, [], [], [], { diagnosticLabel: "SlayerLink" });
    if (!Applied) logger.warn(`[SlayerLink] grant of ${userId}'s link ${linkId} did not apply; the next claim retries`);
    return Boolean(Applied);
}
