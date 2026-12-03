/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import { GetRepositories } from "../persistence";
import type { WeaponTrackerEntry, WeaponTrackersRecord } from "../persistence/mapping/domainTypes";

// [2026-11-07] Weapon trackers: the Weapon Part: Tracker items (Dodges and
// the like) that count something while a weapon is used. The game's UWeaponTrackerComponent, on the hunt and hub servers, makes three
// calls (contract read from the 1.14.7 executable):
//   POST /weapon_tracker/{account_id}/{weapon_id}/{slot_id}   {"tracker_id": "<id>"}        a tracker put in a slot (AddWeaponTrackerToBackend)
//   PUT  /weapon_tracker/{account_id}/{weapon_id}             {"weapon_trackers": [{"slot", "progress", "tracker_id"}]}   the counts
//   GET  /weapon_tracker/{account_id}/{weapon_id}             {"weapon_trackers": [...]} read at the root (ReadWeaponTrackersFromBackend)
// Before this, only GET existed (an empty stub under another key) and POST answered 404, which the game takes as a failed add: the
// tracker left the weapon again. Counts are absolute; a count never goes down for the same tracker in the same slot (a late or repeated
// save from another server cannot undo progress). Writes come from servers only (routes/progression.ts).

// [2026-11-09] A weapon is named by its
// instance id (26 letters and digits) or, for a weapon owned by its catalogue id, by that id (WP_GA_GLITTER): underscores are allowed.
// Without them every tracker add on such a weapon answered 400 and the game took the tracker off again.
export const WEAPON_ID_PATTERN = /^[A-Za-z0-9_]{1,64}$/;
export const TRACKER_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
export const WEAPON_TRACKER_SLOT_MAX = 16;
export const WEAPON_TRACKERS_MAX = 8;
export const WEAPON_TRACKER_PROGRESS_MAX = 1_000_000_000;

export class WeaponTrackerRequestError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "WeaponTrackerRequestError";
    }
}

/** What the game reads: the list at the root (the reader looks only there), and the same under payload like the rest of this host. */
export function WeaponTrackersAnswer(record: WeaponTrackersRecord | undefined): Record<string, unknown> {
    const List = (record?.trackers ?? []).map((entry) => ({ slot: entry.slot, progress: entry.progress, tracker_id: entry.trackerId }));
    return { code: null, message: "OK", payload: { weapon_trackers: List }, weapon_trackers: List };
}

function Slot(value: unknown): number {
    const Number_ = typeof value === "string" && /^\d{1,3}$/.test(value) ? Number(value) : value;
    if (!Number.isSafeInteger(Number_) || (Number_ as number) < 0 || (Number_ as number) > WEAPON_TRACKER_SLOT_MAX) {
        throw new WeaponTrackerRequestError(`slot must be a whole number from 0 to ${WEAPON_TRACKER_SLOT_MAX}`);
    }
    return Number_ as number;
}

function TrackerId(value: unknown): string {
    if (typeof value !== "string" || !TRACKER_ID_PATTERN.test(value)) throw new WeaponTrackerRequestError("tracker_id is not a tracker id");
    return value;
}

function Progress(value: unknown): number {
    if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > WEAPON_TRACKER_PROGRESS_MAX) {
        throw new WeaponTrackerRequestError(`progress must be a whole number from 0 to ${WEAPON_TRACKER_PROGRESS_MAX}`);
    }
    return value as number;
}

/** POST: the tracker now in `slot`. The same tracker keeps its count; another one starts at 0. */
export function ApplyTrackerAdd(before: WeaponTrackerEntry[], slotValue: unknown, body: unknown): WeaponTrackerEntry[] {
    const SlotNumber = Slot(slotValue);
    const Id = TrackerId((body as any)?.tracker_id);
    const Kept = before.find((entry) => entry.slot === SlotNumber && entry.trackerId === Id);
    const Others = before.filter((entry) => entry.slot !== SlotNumber);
    if (Others.length >= WEAPON_TRACKERS_MAX) throw new WeaponTrackerRequestError(`a weapon holds at most ${WEAPON_TRACKERS_MAX} trackers`);
    return [...Others, { slot: SlotNumber, progress: Kept?.progress ?? 0, trackerId: Id }].sort((a, b) => a.slot - b.slot);
}

/** PUT: the weapon's trackers as the server holds them; a count never goes below the stored one for the same tracker and slot. */
export function ApplyTrackerSave(before: WeaponTrackerEntry[], body: unknown): WeaponTrackerEntry[] {
    const List = (body as any)?.weapon_trackers;
    if (!Array.isArray(List)) throw new WeaponTrackerRequestError("weapon_trackers must be a list");
    if (List.length > WEAPON_TRACKERS_MAX) throw new WeaponTrackerRequestError(`a weapon holds at most ${WEAPON_TRACKERS_MAX} trackers`);
    const BySlot = new Map<number, WeaponTrackerEntry>();
    for (const Raw of List) {
        const Entry = { slot: Slot(Raw?.slot), progress: Progress(Raw?.progress), trackerId: TrackerId(Raw?.tracker_id) };
        const Stored = before.find((entry) => entry.slot === Entry.slot && entry.trackerId === Entry.trackerId);
        if (Stored !== undefined && Stored.progress > Entry.progress) Entry.progress = Stored.progress;
        BySlot.set(Entry.slot, Entry);
    }
    return [...BySlot.values()].sort((a, b) => a.slot - b.slot);
}

export function ValidWeaponId(value: unknown): value is string {
    return typeof value === "string" && WEAPON_ID_PATTERN.test(value);
}

export async function ReadWeaponTrackers(userId: string, weaponId: string): Promise<WeaponTrackersRecord | undefined> {
    return GetRepositories().weaponTrackers.get(userId, weaponId);
}

/** Applies one change to the stored trackers and saves them; answers the saved record. */
export async function ChangeWeaponTrackers(userId: string, weaponId: string,
    change: (before: WeaponTrackerEntry[]) => WeaponTrackerEntry[], nowIso: string = new Date().toISOString()): Promise<WeaponTrackersRecord> {
    const Repo = GetRepositories().weaponTrackers;
    const Before = await Repo.get(userId, weaponId);
    const Record: WeaponTrackersRecord = { userId, weaponId, trackers: change(Before?.trackers ?? []), updatedAt: nowIso };
    await Repo.save(Record);
    return Record;
}

export function DescribeTrackers(record: WeaponTrackersRecord): string {
    return record.trackers.map((entry) => `${entry.slot}:${entry.trackerId}=${entry.progress}`).join(",") || "none";
}
