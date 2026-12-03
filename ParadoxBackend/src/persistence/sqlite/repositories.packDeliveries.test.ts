/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import type { PackDeliveryRecord } from "../contracts/PackDeliveryRepository";
import { OpenTestRealm } from "./testSupport";

// [2026-10-27] The SQLite provider's pack deliveries on a real (temporary) database: the same contract the MongoDB repository keeps.

const Cleanups: Array<() => Promise<void>> = [];
after(async () => { for (const Cleanup of Cleanups) await Cleanup(); });

function Delivery(id: string, userId: string, queuedAt: string, extra: Partial<PackDeliveryRecord> = {}): PackDeliveryRecord {
    return { deliveryId: id, userId, source: "staff", packName: "Pack", lines: [{ catalogId: "CURRENCY_NOTES", amount: 5 }], reason: "r", queuedAt,
        queuedBy: "op", status: "pending", attempts: 0, updatedAt: queuedAt, ...extra };
}

test("insert once, list newest first by account / status / run, update from a status, count", async () => {
    const Realm = OpenTestRealm("pack-deliveries");
    Cleanups.push(Realm.cleanup);
    const Repo = Realm.repos.packDeliveries;
    assert.equal(await Repo.insertIfAbsent(Delivery("starter:u1", "u1", "2026-10-27T10:00:00.000Z", { source: "starter", packId: "pack-starter" })), true);
    assert.equal(await Repo.insertIfAbsent(Delivery("starter:u1", "u1", "2026-10-27T10:05:00.000Z")), false);
    await Repo.insertIfAbsent(Delivery("comp:fs-1:u1", "u1", "2026-10-27T11:00:00.000Z", { source: "compensation", runId: "fs-1" }));
    await Repo.insertIfAbsent(Delivery("d-u2", "u2", "2026-10-27T12:00:00.000Z"));
    assert.deepEqual((await Repo.list({ userId: "u1", limit: 10 })).map((row) => row.deliveryId), ["comp:fs-1:u1", "starter:u1"]);
    assert.deepEqual((await Repo.list({ runId: "fs-1", limit: 10 })).map((row) => row.deliveryId), ["comp:fs-1:u1"]);
    assert.equal((await Repo.find("starter:u1"))?.packId, "pack-starter");
    assert.equal(await Repo.update("starter:u1", "failed", { status: "granted", attempts: 1, updatedAt: "x" }), false, "not in that status");
    assert.equal(await Repo.update("starter:u1", "pending", { status: "pending", attempts: 0, updatedAt: "y", note: "No character yet" }), true);
    assert.equal((await Repo.find("starter:u1"))?.note, "No character yet");
    assert.equal(await Repo.update("starter:u1", "pending", { status: "granted", attempts: 1, updatedAt: "z", grantedAt: "z" }), true);
    const Granted = await Repo.find("starter:u1");
    assert.equal(Granted?.status, "granted");
    assert.equal(Granted?.note, undefined, "the note is cleared when an update carries none");
    assert.deepEqual((await Repo.list({ status: "pending", limit: 10 })).map((row) => row.deliveryId), ["d-u2", "comp:fs-1:u1"]);
    assert.deepEqual(await Repo.counts(), { pending: 2, granted: 1, failed: 0, cancelled: 0 });
});

test("[2026-10-30] owed pack lines: set with the grant, listed oldest grant first, marked sent once, dropped by a wipe", async () => {
    const Realm = OpenTestRealm("pack-delivery-notices");
    Cleanups.push(Realm.cleanup);
    const Repo = Realm.repos.packDeliveries;
    for (const [id, userId, at] of [["a", "u1", "2026-10-30T10:00:00.000Z"], ["b", "u1", "2026-10-30T09:00:00.000Z"], ["c", "u2", "2026-10-30T11:00:00.000Z"],
        ["d", "u1", "2026-10-30T08:00:00.000Z"]] as const) {
        await Repo.insertIfAbsent(Delivery(id, userId, at));
    }
    await Repo.update("a", "pending", { status: "granted", attempts: 1, updatedAt: "t", grantedAt: "2026-10-30T10:00:05.000Z", noticeOwed: true });
    await Repo.update("b", "pending", { status: "granted", attempts: 1, updatedAt: "t", grantedAt: "2026-10-30T09:00:05.000Z", noticeOwed: true });
    await Repo.update("c", "pending", { status: "granted", attempts: 1, updatedAt: "t", grantedAt: "2026-10-30T11:00:05.000Z", noticeOwed: true });
    await Repo.update("d", "pending", { status: "granted", attempts: 1, updatedAt: "t", grantedAt: "2026-10-30T08:00:05.000Z" });
    assert.deepEqual((await Repo.listNoticeOwed({ userId: "u1", limit: 10 })).map((row) => row.deliveryId), ["b", "a"]);
    assert.deepEqual((await Repo.listNoticeOwed({ limit: 10 })).map((row) => row.deliveryId), ["b", "a", "c"]);
    assert.equal(await Repo.markNoticeShown("b", "2026-10-30T12:00:00.000Z"), true);
    assert.equal(await Repo.markNoticeShown("b", "2026-10-30T12:00:01.000Z"), false, "sent once");
    assert.equal(await Repo.markNoticeShown("d", "2026-10-30T12:00:01.000Z"), false, "never owed");
    const Sent = await Repo.find("b");
    assert.equal(Sent?.noticeOwed, undefined);
    assert.equal(Sent?.noticeShownAt, "2026-10-30T12:00:00.000Z");
    assert.equal(await Repo.clearNoticeOwed("u1"), 1);
    assert.deepEqual((await Repo.listNoticeOwed({ limit: 10 })).map((row) => row.deliveryId), ["c"]);
});
