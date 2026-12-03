/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-11-04] Slayer Link (services/slayerLink.ts): one document per account (_id = userId) with its three link slots and its link
// requests, both directions. A link or a request between two accounts is written to both documents.

/** One prize of a link's pool, in the game's shape. `received_for_level` is -1 until a level draws it (1..4). */
export interface SlayerLinkPrize {
    catalog_id: string;
    quantity: number;
    received_for_level: number;
}

export interface SlayerLinkSlotRecord {
    /** 1..3 */
    slot: number;
    linkId: string;
    partnerId: string;
    /** The partner's own slot for this link. */
    partnerSlot: number;
    startedAt: string;
    endsAt: string;
    /** Link XP: Hunt Pass XP earned while partied with the partner, at most the last level's 1,600. */
    xp: number;
    prizePool: SlayerLinkPrize[];
    /** Set once the drawn prizes were granted (the link's end). */
    grantedAt?: string;
}

export interface SlayerLinkInviteRecord {
    linkId: string;
    otherId: string;
    direction: "sent" | "received";
    /** The inviter's slot. */
    slot: number;
    expires: string;
    status: "pending" | "cancelled" | "rejected" | "expired";
    /** When the status last changed (a closed request is shown for a while, then dropped). */
    changedAt: string;
}

export interface SlayerLinkRecord {
    userId: string;
    slots: SlayerLinkSlotRecord[];
    invites: SlayerLinkInviteRecord[];
    updatedAt: string;
}

export interface SlayerLinkRepository {
    get(userId: string): Promise<SlayerLinkRecord | undefined>;
    save(record: SlayerLinkRecord): Promise<void>;
}
