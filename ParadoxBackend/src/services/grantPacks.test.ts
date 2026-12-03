/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { PackDeliveryFilter, PackDeliveryRecord, PackDeliveryRepository, PackDeliveryStatus } from "../persistence/contracts/PackDeliveryRepository";
import {
    CheckCompensationTiers, CheckGrantPacks, CheckPackKits, CheckStarterPack, GrantPack, KitsStopped, PackDeliveries, PackDeliveryDeps, PackKit, PackTransactionId,
    StarterPackSetting, TierPackFor
} from "./grantPacks";

// [2026-10-27] Item packs: the list's rules, the starter pack, compensation tiers, and a delivery's life (queued, waiting for a character,
// given once, trimmed to the game's ceiling, held by the grant stop, cancelled, retried).

const POLICY: Record<string, { storage: string; maxQuantity: number }> = {
    CURRENCY_PLATINUM_CS: { storage: "stacked", maxQuantity: 0 },
    CURRENCY_NOTES: { storage: "stacked", maxQuantity: 0 },
    BREAK_GLITTER_HEAD: { storage: "stacked", maxQuantity: 999 },
    WP_GA_GLITTER: { storage: "instanced", maxQuantity: 1 },
};
const policyOf = (catalogId: string) => POLICY[catalogId] as any;

const STARTER: GrantPack = { id: "pack-starter", name: "Starter", lines: [{ catalogId: "CURRENCY_NOTES", amount: 5000 }] };
const COMP: GrantPack = { id: "pack-comp-1", name: "Compensation 1", lines: [{ catalogId: "CURRENCY_PLATINUM_CS", amount: 1000 }, { catalogId: "BREAK_GLITTER_HEAD", amount: 900 }] };

test("the pack list: ids, unique names, stackable known items within the ceiling, one Platinum line", () => {
    assert.deepEqual(CheckGrantPacks([STARTER, COMP], policyOf), { ok: true, value: [STARTER, COMP] });
    const Bad = (packs: unknown) => {
        const Checked = CheckGrantPacks(packs, policyOf);
        assert.equal(Checked.ok, false, JSON.stringify(packs));
        return (Checked as { error: string }).error;
    };
    assert.match(Bad([{ ...STARTER, id: "starter" }]), /pack id/);
    assert.match(Bad([STARTER, { ...COMP, name: "starter" }]), /named/);
    assert.match(Bad([{ ...STARTER, lines: [] }]), /1 to 50 lines/);
    assert.match(Bad([{ ...STARTER, lines: [{ catalogId: "WP_GA_GLITTER", amount: 1 }] }]), /not in the gear list/);
    // [2026-10-27] Gear from the gear list: one of each.
    const Gear = (catalogId: string) => (catalogId === "WP_GA_GLITTER" || catalogId === "AR_GLITTER_HELM" ? { catalogId } : undefined);
    assert.equal(CheckGrantPacks([{ ...STARTER, lines: [{ catalogId: "WP_GA_GLITTER", amount: 1 }, { catalogId: "AR_GLITTER_HELM", amount: 1 }] }], policyOf, Gear).ok, true);
    assert.equal(CheckGrantPacks([{ ...STARTER, lines: [{ catalogId: "WP_GA_GLITTER", amount: 2 }] }], policyOf, Gear).ok, false);
    assert.match(Bad([{ ...STARTER, lines: [{ catalogId: "NOT_AN_ITEM", amount: 1 }] }]), /not known/);
    assert.match(Bad([{ ...STARTER, lines: [{ catalogId: "BREAK_GLITTER_HEAD", amount: 1000 }] }]), /1 to 999/);
    assert.match(Bad([{ ...STARTER, lines: [{ catalogId: "CURRENCY_PLATINUM_CS", amount: 1 }, { catalogId: "CURRENCY_PLATINUM_PS", amount: 1 }] }]), /not known|Platinum/);
    // Read back from the policy: the shape alone (no storage policy).
    assert.equal(CheckGrantPacks([{ ...STARTER, lines: [{ catalogId: "SOMETHING_ELSE", amount: 3 }] }]).ok, true);
});

test("the starter pack needs a pack in the list when on; tiers are sorted and name packs in the list", () => {
    assert.deepEqual(CheckStarterPack({ enabled: true, packId: "pack-starter" }, [STARTER]), { ok: true, value: { enabled: true, packId: "pack-starter" } });
    assert.deepEqual(CheckStarterPack({ enabled: false }, [STARTER]), { ok: true, value: { enabled: false } });
    assert.equal(CheckStarterPack({ enabled: true }, [STARTER]).ok, false);
    assert.equal(CheckStarterPack({ enabled: true, packId: "pack-gone" }, [STARTER]).ok, false);
    const Tiers = CheckCompensationTiers([{ minHours: 10, packId: "pack-comp-1" }, { minHours: 0, packId: "pack-starter" }], [STARTER, COMP]);
    assert.deepEqual(Tiers, { ok: true, value: [{ minHours: 0, packId: "pack-starter" }, { minHours: 10, packId: "pack-comp-1" }] });
    assert.equal(CheckCompensationTiers([{ minHours: 1, packId: "pack-x" }], [STARTER]).ok, false);
    assert.equal(CheckCompensationTiers([{ minHours: 1, packId: "pack-starter" }, { minHours: 1, packId: "pack-starter" }], [STARTER]).ok, false);
    const Sorted = (Tiers as { value: any }).value;
    assert.equal(TierPackFor(0.5, Sorted), "pack-starter");
    assert.equal(TierPackFor(10, Sorted), "pack-comp-1");
    assert.equal(TierPackFor(3, [{ minHours: 5, packId: "pack-x" }]), undefined);
});

class MemoryDeliveries implements PackDeliveryRepository {
    readonly rows = new Map<string, PackDeliveryRecord>();
    async insertIfAbsent(record: PackDeliveryRecord) {
        if (this.rows.has(record.deliveryId)) return false;
        this.rows.set(record.deliveryId, { ...record });
        return true;
    }
    async find(id: string) { return this.rows.get(id); }
    async list(filter: PackDeliveryFilter) {
        return [...this.rows.values()].filter((row) => (filter.userId === undefined || row.userId === filter.userId) && (filter.status === undefined || row.status === filter.status)
            && (filter.runId === undefined || row.runId === filter.runId)).sort((a, b) => b.queuedAt.localeCompare(a.queuedAt)).slice(0, filter.limit);
    }
    async update(id: string, from: PackDeliveryStatus, set: any) {
        const Row = this.rows.get(id);
        if (Row === undefined || Row.status !== from) return false;
        const Next: any = { ...Row, ...set };
        if (set.note === undefined) delete Next.note;
        this.rows.set(id, Next);
        return true;
    }
    async counts() {
        const Out: Record<PackDeliveryStatus, number> = { pending: 0, granted: 0, failed: 0, cancelled: 0 };
        for (const row of this.rows.values()) Out[row.status] += 1;
        return Out;
    }
    async listNoticeOwed(filter: { userId?: string; limit: number }) {
        return [...this.rows.values()].filter((row) => row.noticeOwed === true && row.status === "granted" && (filter.userId === undefined || row.userId === filter.userId))
            .sort((a, b) => (a.grantedAt ?? "").localeCompare(b.grantedAt ?? "")).slice(0, filter.limit);
    }
    async markNoticeShown(id: string, at: string) {
        const Row = this.rows.get(id);
        if (Row?.noticeOwed !== true) return false;
        const Next: PackDeliveryRecord = { ...Row, noticeShownAt: at };
        delete Next.noticeOwed;
        this.rows.set(id, Next);
        return true;
    }
    async clearNoticeOwed(userId: string) {
        let Cleared = 0;
        for (const [id, row] of this.rows) {
            if (row.userId !== userId || row.noticeOwed !== true) continue;
            const Next = { ...row };
            delete Next.noticeOwed;
            this.rows.set(id, Next);
            Cleared += 1;
        }
        return Cleared;
    }
}

function World(options: { packs?: GrantPack[]; starter?: StarterPackSetting; testers?: string[]; freshStartRunId?: string; kits?: PackKit[] } = {}) {
    let Now = Date.parse("2026-10-27T10:00:00.000Z");
    const Repo = new MemoryDeliveries();
    const Characters = new Map<string, string>();
    const Balances = new Map<string, Map<string, number>>();
    const Ledger = new Map<string, Record<string, any>>();
    const Writes: Array<{ userId: string; transactionId: string; adds: Array<{ catalogId: string; quantity: number }>; note: any; instanced?: any[] }> = [];
    const Owned = new Map<string, Set<string>>();
    let Instances = 0;
    const State = { stopped: false };
    const Owed: string[] = [];
    const deps: PackDeliveryDeps = {
        repo: () => Repo,
        nowMs: () => (Now += 1000),
        packsInForce: async () => ({ packs: options.packs ?? [STARTER, COMP], ...(options.starter !== undefined ? { starter: options.starter } : {}),
            ...(options.freshStartRunId !== undefined ? { freshStartRunId: options.freshStartRunId } : {}),
            ...(options.kits !== undefined ? { kits: options.kits } : {}) }),
        grantsStopped: async () => State.stopped,
        findAccount: async (userId) => ({ userId, displayName: userId, roles: (options.testers ?? []).includes(userId) ? ["tester"] : [], status: "active",
            approvalStatus: "approved", usernameSet: true }) as any,
        findCharacterId: async (userId) => Characters.get(userId),
        storagePolicy: policyOf,
        gearItem: (catalogId) => (catalogId === "WP_GA_GLITTER" || catalogId === "AR_GLITTER_HELM" ? { catalogId } : undefined),
        ownedInstanced: async (userId) => new Set(Owned.get(userId) ?? []),
        newInstanceId: () => `INST${++Instances}`,
        readBalances: async (userId, _characterId, ids) => new Map(ids.map((id) => [id, Balances.get(userId)?.get(id) ?? 0])),
        transact: async ({ userId, characterId, transactionId, adds, note, instanced }) => {
            Writes.push({ userId, transactionId, adds, note, ...(instanced !== undefined ? { instanced } : {}) });
            for (const item of instanced ?? []) Owned.set(userId, new Set([...(Owned.get(userId) ?? []), item.catalogId]));
            const Mine = Balances.get(userId) ?? new Map<string, number>();
            for (const add of adds) Mine.set(add.catalogId, (Mine.get(add.catalogId) ?? 0) + add.quantity);
            Balances.set(userId, Mine);
            Ledger.set(`${userId}:${characterId}:${transactionId}`, { status: "completed" });
        },
        findLedgerRow: async (userId, characterId, transactionId) => Ledger.get(`${userId}:${characterId}:${transactionId}`),
        noticeOwed: (userId) => { Owed.push(userId); },
    };
    return { Packs: new PackDeliveries(deps), Repo, Characters, Balances, Writes, State, Owed };
}

test("a queued pack waits for a character, is given once with its own transaction id, and a second trigger gives nothing", async () => {
    const W = World();
    const { delivery, queued } = await W.Packs.queue({ userId: "u1", source: "compensation", pack: COMP, reason: "fresh start", actor: "owner", deliveryId: "comp:fs-1:u1", runId: "fs-1" });
    assert.equal(queued, true);
    assert.equal(delivery.status, "pending");
    assert.equal((await W.Packs.queue({ userId: "u1", source: "compensation", pack: COMP, reason: "again", actor: "owner", deliveryId: "comp:fs-1:u1" })).queued, false);
    const [Waiting] = await W.Packs.deliverPendingFor("u1");
    assert.equal(Waiting.status, "pending");
    assert.match(Waiting.note ?? "", /No character yet/);
    assert.equal(W.Writes.length, 0);
    W.Characters.set("u1", "c1");
    const [Given] = await W.Packs.deliverPendingFor("u1");
    assert.equal(Given.status, "granted");
    assert.equal(W.Writes.length, 1);
    assert.equal(W.Writes[0].transactionId, PackTransactionId("comp:fs-1:u1"));
    assert.equal(W.Writes[0].note.packDelivery.runId, "fs-1");
    assert.equal(W.Balances.get("u1")?.get("CURRENCY_PLATINUM_CS"), 1000);
    assert.deepEqual(await W.Packs.deliverPendingFor("u1"), [], "nothing pending any more");
    assert.equal(W.Writes.length, 1);
});

test("the starter pack is queued at the first character only when on, once per account, and pays the waiting packs too", async () => {
    const Off = World({ starter: { enabled: false, packId: "pack-starter" } });
    Off.Characters.set("u1", "c1");
    await Off.Packs.onCharacterCreated("u1");
    assert.equal(Off.Repo.rows.size, 0);

    const W = World({ starter: { enabled: true, packId: "pack-starter" } });
    await W.Packs.queue({ userId: "u2", source: "compensation", pack: COMP, reason: "fresh start", actor: "owner", deliveryId: "comp:fs-1:u2" });
    W.Characters.set("u2", "c2");
    await W.Packs.onCharacterCreated("u2");
    assert.equal(W.Repo.rows.get("starter:u2")?.status, "granted");
    assert.equal(W.Repo.rows.get("comp:fs-1:u2")?.status, "granted");
    assert.equal(W.Balances.get("u2")?.get("CURRENCY_NOTES"), 5000);
    await W.Packs.onCharacterCreated("u2");   // a second character (or a wipe and a new one): no second starter pack
    assert.equal(W.Balances.get("u2")?.get("CURRENCY_NOTES"), 5000);
    assert.equal(W.Writes.length, 2);
});

// [2026-10-30] Testers get the testers' starter pack when one is set; everyone else the starter pack.
test("a tester's first character gets the testers' starter pack, everyone else the starter pack", async () => {
    assert.deepEqual(CheckStarterPack({ enabled: true, packId: "pack-starter", testerPackId: "pack-comp-1" }, [STARTER, COMP]),
        { ok: true, value: { enabled: true, packId: "pack-starter", testerPackId: "pack-comp-1" } });
    assert.equal(CheckStarterPack({ enabled: true, packId: "pack-starter", testerPackId: "pack-gone" }, [STARTER, COMP]).ok, false);
    const W = World({ starter: { enabled: true, packId: "pack-starter", testerPackId: "pack-comp-1" }, testers: ["t1"] });
    W.Characters.set("t1", "c1");
    W.Characters.set("p1", "c2");
    await W.Packs.onCharacterCreated("t1");
    await W.Packs.onCharacterCreated("p1");
    assert.equal(W.Repo.rows.get("starter:t1")?.packId, "pack-comp-1");
    assert.equal(W.Repo.rows.get("starter:p1")?.packId, "pack-starter");
});

// [2026-10-31] After a fresh start the kit is once per account and run: a wiped account that had it before
// the wipe gets it again with its new character (its items went with the wipe), tagged with the run so a restore can cancel it.
test("after a fresh start a wiped account's new character gets the starter (or testers') kit again, once per run", async () => {
    const Before = World({ starter: { enabled: true, packId: "pack-starter", testerPackId: "pack-comp-1" }, testers: ["t1"] });
    Before.Characters.set("t1", "c1");
    await Before.Packs.onCharacterCreated("t1");
    assert.equal(Before.Repo.rows.get("starter:t1")?.status, "granted");

    const After = World({ starter: { enabled: true, packId: "pack-starter", testerPackId: "pack-comp-1" }, testers: ["t1"], freshStartRunId: "fs-20261101-abc123" });
    for (const [id, row] of Before.Repo.rows) After.Repo.rows.set(id, row);   // the delivery history survives the wipe
    After.Characters.set("t1", "c9");
    After.Characters.set("p1", "c8");
    await After.Packs.onCharacterCreated("t1");
    await After.Packs.onCharacterCreated("p1");
    const Again = After.Repo.rows.get("starter:fs-20261101-abc123:t1");
    assert.equal(Again?.status, "granted");
    assert.equal(Again?.packId, "pack-comp-1", "a tester gets the testers' kit");
    assert.equal(Again?.runId, "fs-20261101-abc123");
    assert.equal(After.Repo.rows.get("starter:fs-20261101-abc123:p1")?.packId, "pack-starter");
    await After.Packs.onCharacterCreated("t1");   // the same run: nothing twice
    assert.equal(After.Writes.length, 2);
});

test("a full stack is trimmed (and said), the grant stop holds a delivery, a cancelled one is never given, a failed one can be retried", async () => {
    const W = World();
    W.Characters.set("u1", "c1");
    W.Balances.set("u1", new Map([["BREAK_GLITTER_HEAD", 950]]));
    await W.Packs.queue({ userId: "u1", source: "staff", pack: COMP, reason: "request", actor: "staff1", deliveryId: "d1" });
    W.State.stopped = true;
    assert.equal((await W.Packs.deliverPendingFor("u1"))[0].status, "pending");
    assert.equal(W.Writes.length, 0);
    W.State.stopped = false;
    const [Given] = await W.Packs.deliverPendingFor("u1");
    assert.equal(Given.status, "granted");
    assert.match(Given.note ?? "", /BREAK_GLITTER_HEAD 49 of 900/);
    assert.equal(W.Balances.get("u1")?.get("BREAK_GLITTER_HEAD"), 999);

    await W.Packs.queue({ userId: "u1", source: "staff", lines: [{ catalogId: "CURRENCY_NOTES", amount: 10 }], name: "Lost rams", reason: "request", actor: "staff1", deliveryId: "d2" });
    const Cancelled = await W.Packs.cancel("d2", "staff1");
    assert.equal(Cancelled.status, "cancelled");
    assert.deepEqual(await W.Packs.deliverPendingFor("u1"), []);
    await assert.rejects(() => W.Packs.cancel("d1", "staff1"), /already given/);

    await W.Repo.insertIfAbsent({ ...(W.Repo.rows.get("d2") as PackDeliveryRecord), deliveryId: "d3", status: "failed", note: "x" });
    assert.equal((await W.Packs.retry("d3")).status, "granted");
    assert.equal(W.Balances.get("u1")?.get("CURRENCY_NOTES"), 10);
});

test("[2026-10-30] a delivery that gave something owes the player a line; one that gave nothing or waits does not; a wipe drops it", async () => {
    const W = World();
    await W.Packs.queue({ userId: "u1", source: "compensation", pack: COMP, reason: "fresh start", actor: "owner", deliveryId: "comp:fs-1:u1" });
    await W.Packs.deliverPendingFor("u1");
    assert.equal(W.Repo.rows.get("comp:fs-1:u1")?.noticeOwed, undefined, "waiting for a character: nothing given yet");
    W.Characters.set("u1", "c1");
    await W.Packs.deliverPendingFor("u1");
    assert.equal(W.Repo.rows.get("comp:fs-1:u1")?.noticeOwed, true);
    assert.deepEqual(W.Owed, ["u1"]);

    // A stack already at the game's ceiling: the delivery is granted with nothing added, and no line is owed.
    W.Characters.set("u2", "c2");
    W.Balances.set("u2", new Map([["BREAK_GLITTER_HEAD", 999]]));
    await W.Packs.queue({ userId: "u2", source: "staff", lines: [{ catalogId: "BREAK_GLITTER_HEAD", amount: 5 }], name: "Parts", reason: "r", actor: "staff1", deliveryId: "d-full" });
    assert.equal((await W.Packs.deliverPendingFor("u2"))[0].status, "granted");
    assert.equal(W.Repo.rows.get("d-full")?.noticeOwed, undefined);
    assert.deepEqual(W.Owed, ["u1"]);

    assert.equal(await W.Packs.clearNoticeOwed("u1"), 1);
    assert.equal(W.Repo.rows.get("comp:fs-1:u1")?.noticeOwed, undefined);
});

test("[2026-10-27] gear lines become new instances with no item data, and a piece the character holds is not given twice", async () => {
    const W = World();
    W.Characters.set("u1", "c1");
    const Chrono: GrantPack = { id: "pack-chrono", name: "Chronovore", lines: [{ catalogId: "WP_GA_GLITTER", amount: 1, name: "Existential Crisis" },
        { catalogId: "AR_GLITTER_HELM", amount: 1, name: "Chronohelm" }, { catalogId: "CURRENCY_NOTES", amount: 100 }] };
    await W.Packs.queue({ userId: "u1", source: "staff", pack: Chrono, reason: "request", actor: "staff1", deliveryId: "g1" });
    const [Given] = await W.Packs.deliverPendingFor("u1");
    assert.equal(Given.status, "granted");
    assert.deepEqual(W.Writes[0].instanced, [
        { catalogId: "WP_GA_GLITTER", instanceId: "INST1", itemData: null, updateVersion: 0 },
        { catalogId: "AR_GLITTER_HELM", instanceId: "INST2", itemData: null, updateVersion: 0 },
    ]);
    assert.deepEqual(W.Writes[0].adds, [{ catalogId: "CURRENCY_NOTES", quantity: 100 }]);
    await W.Packs.queue({ userId: "u1", source: "staff", pack: { ...Chrono, lines: Chrono.lines.slice(0, 2) }, reason: "again", actor: "staff1", deliveryId: "g2" });
    const [Again] = await W.Packs.deliverPendingFor("u1");
    assert.equal(Again.status, "granted");
    assert.match(Again.note ?? "", /Already held, not given again: Existential Crisis, Chronohelm/);
    assert.equal(W.Writes.length, 1, "nothing written the second time");
});

test("a pack given to many: paid now when out of the game with a character, waiting otherwise, and a repeated give queues nothing twice", async () => {
    const W = World();
    W.Characters.set("u1", "c1");
    W.Characters.set("u2", "c2");
    const InGame = new Set(["u2"]);
    const Give = () => W.Packs.giveToMany({ pack: COMP, userIds: ["u1", "u2", "u3"], giveId: "g-0001abcd", reason: "event gift", actor: "owner",
        payNow: (userId) => !InGame.has(userId) });
    const First = await Give();
    assert.deepEqual(First, { accounts: 3, queued: 3, alreadyQueued: 0, granted: 1, pending: 2, failed: 0, cancelled: 0, givingNow: 0 });
    assert.equal(W.Repo.rows.get("give:g-0001abcd:u1")?.status, "granted");
    assert.equal(W.Repo.rows.get("give:g-0001abcd:u2")?.status, "pending", "in game: given at the next Play");
    assert.match(W.Repo.rows.get("give:g-0001abcd:u3")?.note ?? "", /No character yet/);
    assert.equal(W.Repo.rows.get("give:g-0001abcd:u3")?.runId, "give:g-0001abcd");
    assert.equal(W.Writes.length, 1);

    InGame.clear();
    const Again = await Give();
    assert.deepEqual(Again, { accounts: 3, queued: 0, alreadyQueued: 3, granted: 2, pending: 1, failed: 0, cancelled: 0, givingNow: 0 });
    assert.equal(W.Writes.length, 2, "only u2's waiting delivery was paid, nothing twice");
});

// [2026-10-31] Past its time budget a give answers, and the accounts still out of
// the game are paid right after; one that started playing meanwhile waits for its next Play.
test("a give past its time budget pays the rest out of the game after the answer, never an account that started playing", async () => {
    const W = World();
    for (const id of ["u1", "u2", "u3", "u4"]) W.Characters.set(id, `c-${id}`);
    const InGame = new Set<string>();
    // A budget of 0: nothing is paid during the request (the test clock moves 1 s per read).
    const Summary = await W.Packs.giveToMany({ pack: COMP, userIds: ["u1", "u2", "u3", "u4"], giveId: "g-0002abcd", reason: "event gift", actor: "owner",
        payNow: (userId) => !InGame.has(userId), budgetMs: 0 });
    assert.deepEqual(Summary, { accounts: 4, queued: 4, alreadyQueued: 0, granted: 0, pending: 0, failed: 0, cancelled: 0, givingNow: 4 });
    InGame.add("u3");   // started playing before the background reached it
    await W.Packs.background;
    for (const id of ["u1", "u2", "u4"]) assert.equal(W.Repo.rows.get(`give:g-0002abcd:${id}`)?.status, "granted", id);
    assert.equal(W.Repo.rows.get("give:g-0002abcd:u3")?.status, "pending", "in game now: paid at the next Play");
    assert.equal(W.Writes.length, 3);
});

// [2026-11-01]
const KIT_A: PackKit = { id: "kit-launch", name: "Launch kit", packId: "pack-starter", enabled: true };
const KIT_B: PackKit = { id: "kit-halloween", name: "Halloween kit", packId: "pack-comp-1", enabled: true };

test("kits: unique ids and names, each naming a pack in the list; switched off or deleted is a stop", () => {
    assert.deepEqual(CheckPackKits([KIT_A, KIT_B], [STARTER, COMP]), { ok: true, value: [KIT_A, KIT_B] });
    assert.equal(CheckPackKits([{ ...KIT_A, packId: "pack-gone" }], [STARTER, COMP]).ok, false);
    assert.equal(CheckPackKits([KIT_A, { ...KIT_B, id: "kit-launch" }], [STARTER, COMP]).ok, false);
    assert.equal(CheckPackKits([KIT_A, { ...KIT_B, name: "LAUNCH KIT" }], [STARTER, COMP]).ok, false);
    assert.equal(CheckPackKits([{ ...KIT_A, id: "Kit A" }], [STARTER, COMP]).ok, false);
    assert.equal(CheckPackKits([{ ...KIT_A, name: " " }], [STARTER, COMP]).ok, false);
    assert.deepEqual(KitsStopped([KIT_A, KIT_B], [{ ...KIT_A, enabled: false }]), ["kit-launch", "kit-halloween"]);
    assert.deepEqual(KitsStopped([KIT_A, { ...KIT_B, enabled: false }], [KIT_A, KIT_B]), []);
});

test("every kit that is on is given once per account at Play (accounts made later too), several at once; an off kit gives nothing", async () => {
    const W = World({ kits: [KIT_A, KIT_B, { id: "kit-off", name: "Off kit", packId: "pack-starter", enabled: false }] });
    W.Characters.set("u1", "c1");
    await W.Packs.queueKitsFor("u1");
    await W.Packs.deliverPendingFor("u1");
    assert.equal(W.Repo.rows.get("kit:kit-launch:u1")?.status, "granted");
    assert.equal(W.Repo.rows.get("kit:kit-halloween:u1")?.status, "granted");
    assert.equal(W.Repo.rows.get("kit:kit-off:u1"), undefined);
    assert.equal(W.Repo.rows.get("kit:kit-launch:u1")?.source, "kit");
    await W.Packs.queueKitsFor("u1");
    await W.Packs.deliverPendingFor("u1");
    assert.equal(W.Writes.length, 2, "a second Play gives nothing again");
    // a new account: its first character gets the kits too
    W.Characters.set("u2", "c2");
    await W.Packs.onCharacterCreated("u2");
    assert.equal(W.Repo.rows.get("kit:kit-launch:u2")?.status, "granted");
    assert.equal(W.Balances.get("u2")?.get("CURRENCY_NOTES"), 5000);
});

test("a kit switched off cancels what still waits; what was given stays given", async () => {
    const W = World({ kits: [KIT_A] });
    W.Characters.set("u1", "c1");
    await W.Packs.queueKitsFor("u1");
    await W.Packs.deliverPendingFor("u1");
    await W.Packs.queueKitsFor("u2");   // no character yet: waits
    assert.equal(W.Repo.rows.get("kit:kit-launch:u2")?.status, "pending");
    assert.equal(await W.Packs.cancelKit("kit-launch", "owner"), 1);
    assert.equal(W.Repo.rows.get("kit:kit-launch:u2")?.status, "cancelled");
    assert.equal(W.Repo.rows.get("kit:kit-launch:u1")?.status, "granted");
});
