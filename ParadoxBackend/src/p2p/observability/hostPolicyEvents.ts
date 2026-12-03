/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-10-17] The host policy is monitor only (security/hostPolicyMode.ts): every rule a host write broke and went through is
// logged as [HostPolicyObserve] would refuse <what> <detail>. This keeps the same events in a collection for 90 days, so they
// can be counted by host and session. Parsed from the log detail's own tags; never blocks:
// a failed write is dropped (the log line stays the record).

import { logger } from "../../logger";
import { GetMongoDb } from "../../persistence/mongo/client";
import { P2PCollections } from "../persistence/mongo/collections";

export interface HostPolicyEventRow {
    at: string;
    /** The rule: grant, draft premium, write kind=..., xp. */
    what: string;
    /** The log line's detail (tags only; no secrets reach it). */
    detail: string;
    sessionId?: string;
    /** The account the write was for. */
    targetUserId?: string;
    /** Grant classes, when the rule named them (classes=HUNT_PASS,COSMETIC). */
    classes?: string[];
    /** The refusal reason, when the rule named one (reason=track_full). */
    reason?: string;
    /** [2026-10-27] The transaction's own label (source=Progression_Track_season43_Claim_Rewards), when the event named one. */
    source?: string;
}

export const HOST_POLICY_EVENT_RETENTION_DAYS = 90;

function Tag(detail: string, name: string): string | undefined {
    const match = new RegExp(`(?:^|\\s)${name}=([^\\s]+)`).exec(detail);
    return match?.[1];
}

/** Pure: the row for one [HostPolicyObserve] event. */
export function BuildHostPolicyEventRow(what: string, detail: string, at = new Date().toISOString()): HostPolicyEventRow {
    const classes = Tag(detail, "classes");
    const row: HostPolicyEventRow = { at, what: what.slice(0, 64), detail: detail.slice(0, 512) };
    const sessionId = Tag(detail, "session");
    const target = Tag(detail, "target") ?? Tag(detail, "account") ?? Tag(detail, "user");
    const reason = Tag(detail, "reason");
    if (sessionId !== undefined && sessionId !== "-") row.sessionId = sessionId.slice(0, 64);
    if (target !== undefined) row.targetUserId = target.slice(0, 64);
    if (classes !== undefined) row.classes = classes.split(",").filter(Boolean).slice(0, 8);
    if (reason !== undefined) row.reason = reason.slice(0, 64);
    const source = Tag(detail, "source");
    if (source !== undefined) row.source = source.slice(0, 80);
    return row;
}

type HostPolicyEventSink = (row: HostPolicyEventRow) => Promise<void>;

async function MongoSink(row: HostPolicyEventRow): Promise<void> {
    const Db = await GetMongoDb();
    await Db.collection(P2PCollections.P2PHostPolicyEvents).insertOne({
        ...row, ttlAt: new Date(Date.parse(row.at) + HOST_POLICY_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000)
    } as any);
}

let Sink: HostPolicyEventSink | undefined;

/** The module's startup turns the store on (p2p/index.ts); tests pass their own sink, or undefined for none. */
export function UseHostPolicyEventSink(sink: HostPolicyEventSink | "mongo" | undefined): void {
    Sink = sink === "mongo" ? MongoSink : sink;
}

/** Stores one event. Never throws, never waits for the caller. */
export function RecordHostPolicyEvent(what: string, detail: string): void {
    const Current = Sink;
    if (Current === undefined) return;
    let Row: HostPolicyEventRow;
    try {
        Row = BuildHostPolicyEventRow(what, detail);
    } catch {
        return;
    }
    Current(Row).catch((error) => logger.warn(`[HostPolicyObserve] event not stored: ${error instanceof Error ? error.message : String(error)}`));
}
