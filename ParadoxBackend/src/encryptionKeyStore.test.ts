/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { EncryptionKeyStore, EncryptionKeyTokenFingerprint, NormalizeEncryptionKeyToken } from "./encryptionKeyStore";

const LeaderToken = "BEARER eyJleader.payload.sig";
const MemberToken = "BEARER eyJmember.payload.sig";

test("each joining player gets the key issued to their own token (two-player party, 10 Oct 19:41)", () => {
    const Store = new EncryptionKeyStore();
    // Leader and member generate keys 170 ms apart, each with their own candidate id.
    Store.issue("leader-candidate", { key: "leader-key", nonce: "n1", token: LeaderToken, at: 1000 });
    Store.issue("member-candidate", { key: "member-key", nonce: "n2", token: MemberToken, at: 1170 });

    // The game server consumes with { token, gameId } only - no candidate id.
    const Leader = Store.lookup("", LeaderToken, 9000);
    assert.equal(Leader.matchedBy, "token");
    assert.equal(Leader.issued?.key, "leader-key");
    const Member = Store.lookup("", MemberToken, 21000);
    assert.equal(Member.matchedBy, "token");
    assert.equal(Member.issued?.key, "member-key");
});

test("token matching ignores the BEARER prefix, its case and whitespace", () => {
    const Store = new EncryptionKeyStore();
    Store.issue("", { key: "k", nonce: "n", token: LeaderToken, at: 0 });
    assert.equal(Store.lookup("", "eyJleader.payload.sig", 1).issued?.key, "k");
    assert.equal(Store.lookup("", "  bearer eyJleader.payload.sig ", 1).issued?.key, "k");
    assert.equal(NormalizeEncryptionKeyToken("Bearer  abc "), "abc");
});

test("a candidate id still wins, and a re-issue for the same player replaces their key", () => {
    const Store = new EncryptionKeyStore();
    Store.issue("c1", { key: "first", nonce: "n", token: LeaderToken, at: 0 });
    Store.issue("c2", { key: "second", nonce: "n", token: LeaderToken, at: 10 });
    assert.equal(Store.lookup("c1", LeaderToken, 20).issued?.key, "first");
    assert.equal(Store.lookup("", LeaderToken, 20).issued?.key, "second");
});

test("an unknown token falls back to the most recent key and says so; expired keys are dropped", () => {
    const Store = new EncryptionKeyStore(1000);
    Store.issue("", { key: "recent", nonce: "n", token: MemberToken, at: 0 });
    const Unknown = Store.lookup("", "BEARER somebody-else", 500);
    assert.equal(Unknown.matchedBy, "most-recent");
    assert.equal(Unknown.unknownToken, true);
    assert.equal(Unknown.issued?.key, "recent");

    const Expired = Store.lookup("", MemberToken, 5000);
    assert.equal(Expired.issued, null);
    assert.equal(Expired.matchedBy, "none");
});

test("a candidate's key use: issued, then collected once by a game server; unknown or expired candidates have none (2026-10-28)", () => {
    const Store = new EncryptionKeyStore(1000);
    Store.issue("hub-entry", { key: "k", nonce: "n", token: MemberToken, at: 100 });
    assert.deepEqual(Store.candidateUse("hub-entry", 200), { issuedAt: 100 });
    // The hub's server consumes by token; the key is the same one the candidate holds.
    const Consumed = Store.lookup("", MemberToken, 300).issued!;
    Store.markConsumed(Consumed, 300);
    Store.markConsumed(Consumed, 900);
    assert.deepEqual(Store.candidateUse("hub-entry", 400), { issuedAt: 100, consumedAt: 300 });
    assert.equal(Store.candidateUse("other-entry", 400), undefined);
    assert.equal(Store.candidateUse("", 400), undefined);
    assert.equal(Store.candidateUse("hub-entry", 5000), undefined, "past the key's lifetime");
    // A new key for the same candidate (the game asked again) starts unused.
    Store.issue("hub-entry", { key: "k2", nonce: "n", token: MemberToken, at: 6000 });
    assert.deepEqual(Store.candidateUse("hub-entry", 6100), { issuedAt: 6000 });
});

test("a re-issue for a candidate still unused keeps when it was first handed out (2026-10-29)", () => {
    const Store = new EncryptionKeyStore(10_000);
    Store.issue("hub-entry", { key: "k1", nonce: "n", token: MemberToken, at: 100, accountId: "member" });
    Store.issue("hub-entry", { key: "k2", nonce: "n", token: MemberToken, at: 4_000, accountId: "member" });
    Store.issue("hub-entry", { key: "k3", nonce: "n", token: MemberToken, at: 8_000, accountId: "member" });
    assert.deepEqual(Store.candidateUse("hub-entry", 8_100), { issuedAt: 100 }, "rapid retries do not hide how long it went unused");
});

test("arrivals: the game left a candidate's server when it arrived through another one later; kept past the keys (2026-10-29)", () => {
    const Store = new EncryptionKeyStore(1_000, 10_000);
    const arrive = (candidateId: string, at: number, accountId = "member") => {
        Store.issue(candidateId, { key: `k-${candidateId}`, nonce: "n", token: `BEARER ${accountId}`, at: at - 50, accountId });
        Store.markConsumed(Store.lookup("", `BEARER ${accountId}`, at).issued!, at);
    };
    arrive("ramsgate-entry", 100);
    assert.equal(Store.arrivedElsewhereSince("ramsgate-entry", "member", 150), undefined, "still where it arrived");
    arrive("training-entry", 400);
    assert.deepEqual(Store.arrivedElsewhereSince("ramsgate-entry", "member", 450), { candidateId: "training-entry", at: 400 });
    assert.equal(Store.arrivedElsewhereSince("training-entry", "member", 450), undefined);
    assert.equal(Store.arrivedElsewhereSince("ramsgate-entry", "someone-else", 450), undefined, "another account's arrival");
    assert.equal(Store.arrivedElsewhereSince("never-used", "member", 450), undefined, "an entry the game never arrived through");
    arrive("friend-entry", 420, "friend");
    assert.deepEqual(Store.arrivedElsewhereSince("ramsgate-entry", "member", 450), { candidateId: "training-entry", at: 400 },
        "a friend's arrival does not move the member");

    // Back through the Ramsgate entry: now Training is the one left behind.
    arrive("ramsgate-entry", 500);
    assert.equal(Store.arrivedElsewhereSince("ramsgate-entry", "member", 550), undefined);
    assert.deepEqual(Store.arrivedElsewhereSince("training-entry", "member", 550), { candidateId: "ramsgate-entry", at: 500 });

    // A key re-issued for a candidate the game arrived through still counts as used.
    Store.issue("ramsgate-entry", { key: "k-again", nonce: "n", token: "BEARER member", at: 600, accountId: "member" });
    assert.deepEqual(Store.candidateUse("ramsgate-entry", 650), { issuedAt: 600, consumedAt: 500 });

    // Arrivals outlive the keys (1 s here) up to their own memory (10 s here).
    assert.equal(Store.candidateUse("training-entry", 5_000), undefined, "the key is gone");
    assert.deepEqual(Store.arrivedElsewhereSince("training-entry", "member", 5_000), { candidateId: "ramsgate-entry", at: 500 });
    assert.equal(Store.arrivedElsewhereSince("training-entry", "member", 20_000), undefined, "forgotten after the memory");
});

test("the log fingerprint never contains the token", () => {
    const Fp = EncryptionKeyTokenFingerprint(LeaderToken);
    assert.equal(Fp.length, 12);
    assert.ok(!LeaderToken.includes(Fp));
    assert.equal(EncryptionKeyTokenFingerprint(""), "none");
});

test("a player-host lookup serves only its roster's keys and never the most-recent fallback (B5, 2026-10-11)", () => {
    const Store = new EncryptionKeyStore();
    Store.issue("leader-candidate", { key: "leader-key", nonce: "n1", token: LeaderToken, at: 1000, accountId: "leader" });
    Store.issue("", { key: "stranger-key", nonce: "n2", token: "BEARER stranger", at: 1100, accountId: "stranger" });
    const Roster = new Set(["leader", "member"]);

    const Leader = Store.lookup("", LeaderToken, 2000, { rosterAccountIds: Roster });
    assert.equal(Leader.matchedBy, "token");
    assert.equal(Leader.issued?.key, "leader-key");
    assert.equal(Store.lookup("leader-candidate", "", 2000, { rosterAccountIds: Roster }).issued?.key, "leader-key");

    // Another party's player: matched by token but outside the roster.
    const Stranger = Store.lookup("", "BEARER stranger", 2000, { rosterAccountIds: Roster });
    assert.equal(Stranger.issued, null);
    assert.equal(Stranger.rosterRejected, true);

    // An unknown token or no token at all: the dedicated path would fall back to the most recent key.
    const Unknown = Store.lookup("", "BEARER nobody", 2000, { rosterAccountIds: Roster });
    assert.equal(Unknown.issued, null);
    assert.equal(Unknown.unknownToken, true);
    assert.equal(Store.lookup("", "", 2000, { rosterAccountIds: Roster }).issued, null);
    assert.equal(Store.lookup("", "", 2000).matchedBy, "most-recent");

    // A key issued without a known account is never served to a host.
    Store.issue("", { key: "anonymous-key", nonce: "n3", token: "BEARER anonymous", at: 1200 });
    assert.equal(Store.lookup("", "BEARER anonymous", 2000, { rosterAccountIds: Roster }).issued, null);
    // An empty roster (malformed auth data) gets nothing.
    assert.equal(Store.lookup("", LeaderToken, 2000, { rosterAccountIds: new Set() }).issued, null);
});
