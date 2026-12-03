/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import crypto from "node:crypto";

// The UDP encryption keys handed out by /key/generate and fetched back by the game server on /key/consume
// (routes/matchmaking.ts). The game server never names a candidate on consume - it sends { token, gameId } - so
// each key is also kept under the token it was issued with: the caller's own bearer token, unique per player.
// Looking a consume up by that token is what keeps two players who generate keys moments apart from receiving
// each other's key (10 Oct 19:41: the party leader got the member's key and failed with SessionIdMismatch).

export interface IssuedEncryptionKey {
    key: string;
    nonce: string;
    token: string;
    at: number;
    /** [2026-10-11] The account /key/generate was called by (AuthData.userId), when known. */
    accountId?: string;
    /** [2026-10-28] When a game server first collected this key (/key/consume): the player's game reached that server. */
    consumedAt?: number;
    /** [2026-10-29] The candidate the key was issued for (set by issue()). */
    candidateId?: string;
    /** [2026-10-29] When the candidate's key was first issued, while no server has collected it (a re-issue keeps it). */
    firstIssuedAt?: number;
}

/** [2026-10-28] When a candidate's key was issued to the player's game and, if it was, collected by a game server. */
export interface CandidateKeyUse {
    issuedAt: number;
    consumedAt?: number;
}

/** [2026-10-29] A game's arrival on a server: the server collected the key of this candidate (/key/consume). */
export interface KeyArrival {
    candidateId: string;
    at: number;
}

/**
 * [2026-10-29] How long arrivals are remembered: longer than the keys (30 min), as a hub entry can stay kept while its player spends
 * an hour in another hub, and the question "did the game leave this entry for another server" outlives the key.
 */
export const kKeyArrivalMemoryMs = 24 * 60 * 60 * 1000;

export type EncryptionKeyMatch = "candidateId" | "token" | "most-recent";

export interface EncryptionKeyLookup {
    issued: IssuedEncryptionKey | null;
    matchedBy: EncryptionKeyMatch | "none";
    // A token was supplied but no key was issued under it (the most-recent fallback may be another player's).
    unknownToken: boolean;
    // [2026-10-11] A key matched by candidate or token belongs to an account outside the caller's roster.
    rosterRejected?: boolean;
}

export interface EncryptionKeyLookupOptions {
    /**
     * [2026-10-11 P2P, plan 39_ §13.1 B5] Set for a player-host runtime: only keys issued to these accounts may be
     * served, and never through the most-recent fallback. That fallback hands out the last key issued anywhere on the
     * server - on a player's PC it could be another player's key, from any party.
     */
    rosterAccountIds?: ReadonlySet<string>;
}

export const kEncryptionKeyTtlMs = 30 * 60 * 1000;

// The same token may arrive with or without its "BEARER " prefix and with stray whitespace.
export function NormalizeEncryptionKeyToken(Raw: unknown): string {
    return String(Raw ?? "").trim().replace(/^bearer\s+/i, "").trim();
}

// Identifies a token in the log without printing it.
export function EncryptionKeyTokenFingerprint(Raw: unknown): string {
    const Normalized = NormalizeEncryptionKeyToken(Raw);
    return Normalized.length > 0 ? crypto.createHash("sha256").update(Normalized).digest("hex").slice(0, 12) : "none";
}

export class EncryptionKeyStore {
    private readonly byCandidate = new Map<string, IssuedEncryptionKey>();
    private readonly byToken = new Map<string, IssuedEncryptionKey>();
    private mostRecent: IssuedEncryptionKey | null = null;
    /** [2026-10-29] Candidate -> the last arrival through it, and account -> its newest arrival (insertion order = age). */
    private readonly arrivalByCandidate = new Map<string, KeyArrival & { accountId: string }>();
    private readonly arrivalByAccount = new Map<string, KeyArrival>();

    constructor(private readonly ttlMs: number = kEncryptionKeyTtlMs, private readonly arrivalMemoryMs: number = kKeyArrivalMemoryMs) {}

    issue(CandidateId: string, Issued: IssuedEncryptionKey): void {
        if (CandidateId.length > 0) {
            // [2026-10-29] A re-issue for the same candidate (the game asked again) keeps when it was first handed out unused.
            const Previous = this.byCandidate.get(CandidateId);
            if (Previous != undefined && Previous.consumedAt === undefined && Issued.at - Previous.at <= this.ttlMs) {
                Issued.firstIssuedAt = Previous.firstIssuedAt ?? Previous.at;
            }
            Issued.candidateId = CandidateId;
            this.byCandidate.set(CandidateId, Issued);
        }
        const TokenKey = NormalizeEncryptionKeyToken(Issued.token);
        if (TokenKey.length > 0) this.byToken.set(TokenKey, Issued);
        this.mostRecent = Issued;
    }

    lookup(CandidateId: string, Token: unknown, Now: number, Options: EncryptionKeyLookupOptions = {}): EncryptionKeyLookup {
        for (const Pending of [this.byCandidate, this.byToken]) {
            for (const [Id, Issued] of Pending) {
                if (Now - Issued.at > this.ttlMs) Pending.delete(Id);
            }
        }
        const TokenKey = NormalizeEncryptionKeyToken(Token);
        const Roster = Options.rosterAccountIds;
        if (Roster != undefined) {
            let RosterRejected = false;
            for (const [Match, Issued] of [
                ["candidateId", CandidateId.length > 0 ? this.byCandidate.get(CandidateId) : undefined],
                ["token", TokenKey.length > 0 ? this.byToken.get(TokenKey) : undefined]
            ] as const) {
                if (Issued == undefined) continue;
                if (Issued.accountId != undefined && Roster.has(Issued.accountId)) {
                    return { issued: Issued, matchedBy: Match, unknownToken: false };
                }
                RosterRejected = true;
            }
            return { issued: null, matchedBy: "none", unknownToken: TokenKey.length > 0 && !this.byToken.has(TokenKey), rosterRejected: RosterRejected };
        }
        if (CandidateId.length > 0 && this.byCandidate.has(CandidateId)) {
            return { issued: this.byCandidate.get(CandidateId)!, matchedBy: "candidateId", unknownToken: false };
        }
        if (TokenKey.length > 0 && this.byToken.has(TokenKey)) {
            return { issued: this.byToken.get(TokenKey)!, matchedBy: "token", unknownToken: false };
        }
        // Kept for request shapes that name neither a candidate nor a known token.
        if (this.mostRecent && Now - this.mostRecent.at <= this.ttlMs) {
            return { issued: this.mostRecent, matchedBy: "most-recent", unknownToken: TokenKey.length > 0 };
        }
        return { issued: null, matchedBy: "none", unknownToken: TokenKey.length > 0 };
    }

    /**
     * A consume handed this key to a game server (the first time is kept). [2026-10-29] Every consume is also the player's game arriving
     * on that server through the key's candidate: it is remembered for the candidate and as the account's newest arrival.
     */
    markConsumed(Issued: IssuedEncryptionKey, Now: number): void {
        if (Issued.consumedAt === undefined) Issued.consumedAt = Now;
        if (Issued.candidateId == undefined || Issued.accountId == undefined) return;
        this.pruneArrivals(Now);
        this.arrivalByCandidate.delete(Issued.candidateId);
        this.arrivalByCandidate.set(Issued.candidateId, { candidateId: Issued.candidateId, at: Now, accountId: Issued.accountId });
        this.arrivalByAccount.delete(Issued.accountId);
        this.arrivalByAccount.set(Issued.accountId, { candidateId: Issued.candidateId, at: Now });
    }

    /**
     * The newest key issued for a candidate, while it is kept; undefined when the game never asked for one. `issuedAt` is when it was
     * first handed out unused (a re-issue keeps it); `consumedAt` is set once any server collected a key of this candidate.
     */
    candidateUse(CandidateId: string, Now: number): CandidateKeyUse | undefined {
        const Issued = CandidateId.length > 0 ? this.byCandidate.get(CandidateId) : undefined;
        if (Issued == undefined || Now - Issued.at > this.ttlMs) return undefined;
        const IssuedAt = Issued.firstIssuedAt ?? Issued.at;
        const ConsumedAt = Issued.consumedAt ?? this.arrivalByCandidate.get(CandidateId)?.at;
        return ConsumedAt === undefined ? { issuedAt: IssuedAt } : { issuedAt: IssuedAt, consumedAt: ConsumedAt };
    }

    /**
     * [2026-10-29] When the account's game arrived through this candidate and has since arrived on another server through another one:
     * that later arrival (the game left the candidate's server). Undefined when it never arrived through it, or this is its newest.
     */
    arrivedElsewhereSince(CandidateId: string, AccountId: string, Now: number): KeyArrival | undefined {
        this.pruneArrivals(Now);
        const Here = this.arrivalByCandidate.get(CandidateId);
        const Newest = this.arrivalByAccount.get(AccountId);
        if (Here == undefined || Here.accountId !== AccountId || Newest == undefined) return undefined;
        return Newest.candidateId !== CandidateId && Newest.at >= Here.at ? Newest : undefined;
    }

    private pruneArrivals(Now: number): void {
        for (const Arrivals of [this.arrivalByCandidate, this.arrivalByAccount] as Array<Map<string, KeyArrival>>) {
            for (const [Id, Arrival] of Arrivals) {
                if (Now - Arrival.at <= this.arrivalMemoryMs) break;
                Arrivals.delete(Id);
            }
        }
    }
}

/**
 * [2026-10-28] The process's one store: /key/generate and /key/consume use it (routes/matchmaking.ts), and the realm routing reads
 * whether a hub entry's key was ever collected, and [2026-10-29] whether its game has since arrived elsewhere
 * (p2p/controllers/p2pRealmRouting.ts).
 */
export const EncryptionKeys = new EncryptionKeyStore();
