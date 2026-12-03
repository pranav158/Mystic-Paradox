/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { GuildRecord } from "../contracts/GuildRepository";

/**
 * [2026-10-21] Pure: a guild without one account, used when the account itself is deleted (a player leaving uses the routes'
 * rules instead, where a leader must hand over first). undefined when the account was the last member (the guild goes).
 * A leader is replaced by the earliest-joined officer, else the earliest-joined member (the member list is in join order);
 * MongoDB's account-deletion step (accountDeletionPlan.ts) applies the same rule as an update pipeline.
 */
export function GuildWithoutAccount(guild: GuildRecord, accountId: string, now: string): GuildRecord | undefined {
    const Remaining = guild.members.filter((member) => member.accountId !== accountId);
    if (Remaining.length === 0) return undefined;
    let LeaderId = guild.leaderAccountId;
    if (LeaderId === accountId) {
        LeaderId = (Remaining.find((member) => member.rank === "officer") ?? Remaining[0]).accountId;
    }
    return {
        ...guild,
        leaderAccountId: LeaderId,
        members: Remaining.map((member) => (member.accountId === LeaderId && member.rank !== "leader"
            ? { ...member, rank: "leader" as const, updatedAt: now }
            : member)),
        revision: guild.revision + 1,
        updatedAt: now
    };
}
