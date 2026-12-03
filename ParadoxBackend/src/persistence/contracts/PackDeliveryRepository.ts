/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-10-27] Item
// packs queued for an account (services/grantPacks.ts): the starter pack of an account's first character, a fresh start's compensation,
// or a staff member's grant for someone without a character yet. One document per delivery, _id = deliveryId; a delivery is written to
// the player once at most (its transaction id is the ledger's), and waits as "pending" until the account has a character.

export type PackDeliveryStatus = "pending" | "granted" | "failed" | "cancelled";
/** [2026-11-01] "kit": a one-time kit every account gets once while it is on (services/grantPacks.ts PackKit). */
export type PackDeliverySource = "starter" | "compensation" | "staff" | "kit";

export interface PackDeliveryLine {
    catalogId: string;
    amount: number;
    /** The item's name when queued (display only). */
    name?: string;
}

export interface PackDeliveryRecord {
    deliveryId: string;
    userId: string;
    source: PackDeliverySource;
    /** The pack it was queued from (absent for a staff member's own lines). */
    packId?: string;
    /** The pack's name when queued, or the staff member's words. */
    packName: string;
    /** The lines when queued (a later pack edit does not change a queued delivery). */
    lines: PackDeliveryLine[];
    reason: string;
    queuedAt: string;
    queuedBy: string;
    status: PackDeliveryStatus;
    attempts: number;
    updatedAt: string;
    grantedAt?: string;
    /** Why it waits or failed, or what was trimmed to the game's ceiling. */
    note?: string;
    /** The fresh start run that queued it. */
    runId?: string;
    /**
     * [2026-10-30] Set when the delivery wrote something to the player:
     * the player's game still owes them the line saying so (services/packNotices.ts). Removed when it is sent, or by a fresh start.
     */
    noticeOwed?: boolean;
    /** When that line went to the player's game. */
    noticeShownAt?: string;
}

export interface PackDeliveryFilter {
    userId?: string;
    status?: PackDeliveryStatus;
    source?: PackDeliverySource;
    runId?: string;
    /** Only those queued before this time (paging, newest first). */
    before?: string;
    limit: number;
}

export interface PackDeliveryRepository {
    /** False when a delivery with that id exists already (a starter pack is queued once per account). */
    insertIfAbsent(record: PackDeliveryRecord): Promise<boolean>;
    find(deliveryId: string): Promise<PackDeliveryRecord | undefined>;
    /** Newest first. */
    list(filter: PackDeliveryFilter): Promise<PackDeliveryRecord[]>;
    /** Changes a delivery that is still in `fromStatus`; false when it moved. */
    update(deliveryId: string, fromStatus: PackDeliveryStatus,
        set: Pick<PackDeliveryRecord, "status" | "attempts" | "updatedAt"> & Partial<Pick<PackDeliveryRecord, "note" | "grantedAt" | "noticeOwed">>): Promise<boolean>;
    counts(): Promise<Record<PackDeliveryStatus, number>>;
    /** [2026-10-30] Granted deliveries whose line is still owed (of one account, or of every account), oldest grant first. */
    listNoticeOwed(filter: { userId?: string; limit: number }): Promise<PackDeliveryRecord[]>;
    /** Marks the line sent; false when it was not owed any more (another read sent it). */
    markNoticeShown(deliveryId: string, at: string): Promise<boolean>;
    /** Drops every owed line of an account without sending it (its items were wiped); answers how many. */
    clearNoticeOwed(userId: string): Promise<number>;
}
