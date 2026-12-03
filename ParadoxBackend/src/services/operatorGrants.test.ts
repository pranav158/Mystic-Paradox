/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { LauncherAccountRecord } from "../persistence/contracts/LauncherAccountRepository";
import { GrantError, GrantIdOf, GRANT_BALANCE_CEILING, GRANT_PREVIEW_TTL_MS, OperatorGrantDeps, OperatorGrants } from "./operatorGrants";
import { NormalizeOperationsPolicyRecord } from "./operationsPolicy";

// [2026-10-18] Operator grants against fake reads and writes: every refusal, the idempotent apply, the stale preview, the emergency
// stop (also between preview and apply), and the revert. The real inventory transaction is covered in adminGrants.gamedata.test.ts.

const USER = "user-1";
const ACTOR = "manager:100000000000000001";
const COIN = "CURRENCY_TEST_COIN";
const TOKEN = "TOKEN_TEST";
const PLAT = "CURRENCY_PLATINUM_CS";

function Account(extra: Partial<LauncherAccountRecord> = {}): LauncherAccountRecord {
    return { userId: USER, displayName: "Tester One", displayNameNormalized: "tester one", status: "active", approvalStatus: "approved",
        roles: ["player", "tester"], createdAt: "2026-10-01T00:00:00.000Z", usernameSet: true, ...extra };
}

interface World {
    deps: OperatorGrantDeps;
    stopped: boolean;
    stopInsideWrite: boolean;
    online: boolean;
    account: LauncherAccountRecord | undefined;
    balances: Map<string, number>;
    ledger: Map<string, Record<string, any>>;
    writes: number;
    nowMs: number;
}

function World_(): World {
    const world: World = {
        stopped: false, stopInsideWrite: false, online: false, account: Account(),
        balances: new Map([[COIN, 100], [TOKEN, 2], [PLAT, 500]]), ledger: new Map(), writes: 0, nowMs: Date.parse("2026-10-18T06:00:00Z"),
        deps: undefined as unknown as OperatorGrantDeps,
    };
    world.deps = {
        nowMs: () => world.nowMs,
        grantsStopped: async () => world.stopped,
        findAccount: async () => world.account,
        findCharacterId: async () => "char-1",
        isOnline: () => world.online,
        storagePolicy: (id) => id === COIN || id === PLAT ? { storage: "stacked", maxQuantity: 0, tags: [] }
            : id === TOKEN ? { storage: "stacked", maxQuantity: 5, tags: [] }
                : id === "WEAPON_TEST" ? { storage: "instanced", maxQuantity: 1, tags: [] }
                    : id === "CURRENCY_PLATINUM" ? { storage: "stacked", maxQuantity: 0, tags: [] } : undefined,
        readBalances: async (_user, _char, ids) => new Map(ids.map((id) => [id, world.balances.get(id) ?? 0])),
        transact: async ({ transactionId, adds, removes, note }) => {
            if (world.stopInsideWrite) throw new GrantError(423, "GRANTS_STOPPED", "stopped");
            for (const remove of removes) {
                const id = remove.catalogId === "CURRENCY_PLATINUM" ? PLAT : remove.catalogId;
                if ((world.balances.get(id) ?? 0) < remove.quantity) throw new GrantError(409, "GRANT_NOT_HELD", "not held");
            }
            if (world.ledger.has(transactionId)) return;
            world.writes += 1;
            for (const add of adds) world.balances.set(add.catalogId, (world.balances.get(add.catalogId) ?? 0) + add.quantity);
            for (const remove of removes) {
                const id = remove.catalogId === "CURRENCY_PLATINUM" ? PLAT : remove.catalogId;
                world.balances.set(id, (world.balances.get(id) ?? 0) - remove.quantity);
            }
            world.ledger.set(transactionId, { status: "completed", removes, ...note });
        },
        findLedgerRow: async (_user, _char, id) => world.ledger.get(id),
    };
    return world;
}

async function Refused(promise: Promise<unknown>, code: string, status?: number): Promise<GrantError> {
    try {
        await promise;
    } catch (error) {
        assert.ok(error instanceof GrantError, String(error));
        assert.equal(error.code, code);
        if (status !== undefined) assert.equal(error.status, status);
        return error;
    }
    assert.fail(`expected ${code}`);
}

const Request = (items: unknown, extra: Record<string, unknown> = {}) => ({ userId: USER, items, reason: "test grant", actor: ACTOR, ...extra });

test("a preview checks everything and writes nothing; apply writes once and a repeat answers the first result", async () => {
    const world = World_();
    const grants = new OperatorGrants(world.deps);
    const preview = await grants.preview(Request([{ catalogId: COIN, amount: 50 }, { catalogId: TOKEN, amount: 3 }]));
    assert.deepEqual(preview.lines.map((line) => [line.catalogId, line.before, line.after, line.ceiling]),
        [[COIN, 100, 150, GRANT_BALANCE_CEILING], [TOKEN, 2, 5, 5]]);
    assert.equal(preview.displayName, "Tester One");
    assert.equal(world.writes, 0, "a preview writes nothing");

    const first = await grants.apply({ previewId: preview.previewId, actor: ACTOR });
    assert.equal(first.grantId, GrantIdOf(preview.previewId, USER));
    assert.deepEqual(first.lines.map((line) => [line.catalogId, line.before, line.after]), [[COIN, 100, 150], [TOKEN, 2, 5]]);
    assert.deepEqual(first.warnings, []);
    const again = await grants.apply({ previewId: preview.previewId, actor: ACTOR });
    assert.deepEqual(again, first, "the same answer");
    assert.equal(world.writes, 1, "written once");
    const note = world.ledger.get(first.grantId)?.operatorGrant;
    assert.equal(note.actor, ACTOR);
    assert.equal(note.reason, "test grant");
    assert.deepEqual(note.lines, [{ catalogId: COIN, amount: 50, before: 100 }, { catalogId: TOKEN, amount: 3, before: 2 }]);
});

test("two applies at the same time write once and get the same answer", async () => {
    const world = World_();
    const grants = new OperatorGrants(world.deps);
    const preview = await grants.preview(Request([{ catalogId: COIN, amount: 1 }]));
    const [a, b] = await Promise.all([grants.apply({ previewId: preview.previewId, actor: ACTOR }), grants.apply({ previewId: preview.previewId, actor: ACTOR })]);
    assert.deepEqual(a, b);
    assert.equal(world.writes, 1);
});

test("the account must exist, may play, is not leaving and has a character (a linked Discord is not needed)", async () => {
    const world = World_();
    const grants = new OperatorGrants(world.deps);
    const items = [{ catalogId: COIN, amount: 1 }];
    world.account = undefined;
    await Refused(grants.preview(Request(items)), "TARGET_NOT_FOUND", 404);
    world.account = Account({ status: "banned" });
    await Refused(grants.preview(Request(items)), "TARGET_NOT_ELIGIBLE", 409);
    world.account = Account({ approvalStatus: "pending" });
    await Refused(grants.preview(Request(items)), "TARGET_NOT_ELIGIBLE");
    world.account = Account({ approvalStatus: "rejected" });
    await Refused(grants.preview(Request(items)), "TARGET_NOT_ELIGIBLE");
    world.account = Account({ deletion: { requestedAt: "2026-10-17T00:00:00Z", scheduledFor: "2026-11-16T00:00:00Z" } } as any);
    await Refused(grants.preview(Request(items)), "TARGET_NOT_ELIGIBLE");
    world.account = Account();
    // [2026-10-19] No linked Discord is needed for an operator grant.
    assert.equal((await grants.preview(Request(items))).lines.length, 1);
    world.deps.findCharacterId = async () => undefined;
    await Refused(grants.preview(Request(items)), "TARGET_NO_CHARACTER", 409);
});

test("items: known, stackable, not the Platinum total, one Platinum line, within the game's ceiling; amounts and reason checked", async () => {
    const world = World_();
    const grants = new OperatorGrants(world.deps);
    await Refused(grants.preview(Request([{ catalogId: "NOT_A_THING", amount: 1 }])), "ITEM_UNKNOWN", 404);
    await Refused(grants.preview(Request([{ catalogId: "WEAPON_TEST", amount: 1 }])), "ITEM_NOT_ALLOWED", 403);
    await Refused(grants.preview(Request([{ catalogId: "CURRENCY_PLATINUM", amount: 1 }])), "ITEM_NOT_ALLOWED");
    await Refused(grants.preview(Request([{ catalogId: PLAT, amount: 1 }, { catalogId: "CURRENCY_PLATINUM_EPIC", amount: 1 }])), "ITEM_NOT_ALLOWED");
    const over = await Refused(grants.preview(Request([{ catalogId: TOKEN, amount: 4 }])), "OVER_GAME_CEILING", 409);
    assert.deepEqual(over.extra, { maxNow: 3, ceiling: 5, catalogId: TOKEN }, "[2026-10-21] the refused line is named");
    world.balances.set(COIN, GRANT_BALANCE_CEILING - 10);
    assert.equal((await Refused(grants.preview(Request([{ catalogId: COIN, amount: 11 }])), "OVER_GAME_CEILING")).extra.maxNow, 10);
    for (const bad of [[], [{ catalogId: COIN, amount: 0 }], [{ catalogId: COIN, amount: 1.5 }], [{ catalogId: COIN, amount: "5" }],
        [{ catalogId: COIN, amount: 1 }, { catalogId: COIN, amount: 2 }], Array.from({ length: 51 }, (_, n) => ({ catalogId: `C_${n}`, amount: 1 })),
        [{ catalogId: COIN, amount: 1, mode: "take" }], [{ catalogId: COIN, amount: -1, mode: "set" }], [{ catalogId: COIN, amount: 0, mode: "remove" }]]) {
        await Refused(grants.preview(Request(bad)), "GRANT_BAD_REQUEST", 400);
    }
    await Refused(grants.preview(Request([{ catalogId: "bad id!", amount: 1 }])), "ITEM_UNKNOWN");
    await Refused(grants.preview(Request([{ catalogId: COIN, amount: 1 }], { reason: "x" })), "GRANT_BAD_REQUEST");
    assert.equal(world.writes, 0);
});

test("the emergency stop refuses preview, apply and revert, and a stop between preview and apply writes nothing", async () => {
    const world = World_();
    const grants = new OperatorGrants(world.deps);
    const preview = await grants.preview(Request([{ catalogId: COIN, amount: 5 }]));
    world.stopped = true;
    await Refused(grants.preview(Request([{ catalogId: COIN, amount: 5 }])), "GRANTS_STOPPED", 423);
    await Refused(grants.apply({ previewId: preview.previewId, actor: ACTOR }), "GRANTS_STOPPED", 423);
    world.stopped = false;
    // The stop seen inside the write (it was turned on after the checks) aborts it too.
    world.stopInsideWrite = true;
    await Refused(grants.apply({ previewId: preview.previewId, actor: ACTOR }), "GRANTS_STOPPED");
    assert.equal(world.writes, 0);
    world.stopInsideWrite = false;
    const result = await grants.apply({ previewId: preview.previewId, actor: ACTOR });
    assert.equal(result.lines[0].after, 105, "after the stop is lifted the same preview goes through while it lasts");
    world.stopped = true;
    await Refused(grants.revert({ userId: USER, grantId: result.grantId, actor: ACTOR, reason: "undo it" }), "GRANTS_STOPPED");
});

test("apply refuses a moved balance, an expired or unknown preview, another actor, and an online player unless allowed", async () => {
    const world = World_();
    const grants = new OperatorGrants(world.deps);
    const stale = await grants.preview(Request([{ catalogId: COIN, amount: 5 }]));
    world.balances.set(COIN, 101);
    await Refused(grants.apply({ previewId: stale.previewId, actor: ACTOR }), "GRANT_PREVIEW_STALE", 409);

    const other = await grants.preview(Request([{ catalogId: COIN, amount: 5 }]));
    await Refused(grants.apply({ previewId: other.previewId, actor: "manager:999" }), "PREVIEW_EXPIRED", 410);
    await Refused(grants.apply({ previewId: "gp-00000000000000000000000000000000", actor: ACTOR }), "PREVIEW_EXPIRED");
    world.nowMs += GRANT_PREVIEW_TTL_MS + 1;
    await Refused(grants.apply({ previewId: other.previewId, actor: ACTOR }), "PREVIEW_EXPIRED");

    world.online = true;
    const online = await grants.preview(Request([{ catalogId: COIN, amount: 5 }]));
    assert.deepEqual(online.warnings, ["online"]);
    await Refused(grants.apply({ previewId: online.previewId, actor: ACTOR }), "PLAYER_ONLINE", 409);
    const allowed = await grants.preview(Request([{ catalogId: COIN, amount: 5 }], { allowOnline: true }));
    assert.equal((await grants.apply({ previewId: allowed.previewId, actor: ACTOR })).lines[0].after, 106);
    assert.equal(world.writes, 1);
});

test("a revert takes back exactly what the grant added, once, and only while the player holds it; Platinum from the total", async () => {
    const world = World_();
    const grants = new OperatorGrants(world.deps);
    const granted = await grants.apply({ previewId: (await grants.preview(Request([{ catalogId: PLAT, amount: 200 }, { catalogId: TOKEN, amount: 1 }]))).previewId, actor: ACTOR });
    assert.deepEqual(world.balances.get(PLAT), 700);
    await Refused(grants.revert({ userId: USER, grantId: "og-" + "0".repeat(40), actor: ACTOR, reason: "undo it" }), "GRANT_NOT_FOUND", 404);
    await Refused(grants.revert({ userId: USER, grantId: "not-a-grant", actor: ACTOR, reason: "undo it" }), "GRANT_NOT_FOUND");
    world.balances.set(TOKEN, 0);
    await Refused(grants.revert({ userId: USER, grantId: granted.grantId, actor: ACTOR, reason: "undo it" }), "GRANT_NOT_HELD", 409);
    world.balances.set(TOKEN, 3);
    const reverted = await grants.revert({ userId: USER, grantId: granted.grantId, actor: ACTOR, reason: "undo it" });
    assert.deepEqual(reverted.lines.map((line) => [line.catalogId, line.before, line.after]), [[PLAT, 700, 500], [TOKEN, 3, 2]]);
    const revertRow = [...world.ledger.values()].find((row) => row.operatorGrantRevert !== undefined);
    assert.deepEqual(revertRow?.removes, [{ catalogId: "CURRENCY_PLATINUM", quantity: 200 }, { catalogId: TOKEN, quantity: 1 }]);
    assert.equal(revertRow?.operatorGrantRevert.grantId, granted.grantId);
    await Refused(grants.revert({ userId: USER, grantId: granted.grantId, actor: ACTOR, reason: "undo it" }), "GRANT_ALREADY_REVERTED", 409);
});

test("[2026-10-21] remove and set: at most what the player holds, set writes the difference, a revert gives back what was removed", async () => {
    const world = World_();
    const grants = new OperatorGrants(world.deps);
    // COIN 100, TOKEN 2 (ceiling 5), Platinum 500.
    const preview = await grants.preview(Request([
        { catalogId: COIN, amount: 30, mode: "remove" }, { catalogId: TOKEN, amount: 5, mode: "set" }, { catalogId: PLAT, amount: 120, mode: "set" },
    ]));
    assert.deepEqual(preview.lines.map((line) => [line.catalogId, line.mode, line.change, line.before, line.after]),
        [[COIN, "remove", -30, 100, 70], [TOKEN, "set", 3, 2, 5], [PLAT, "set", -380, 500, 120]]);
    const applied = await grants.apply({ previewId: preview.previewId, actor: ACTOR });
    assert.deepEqual(applied.lines.map((line) => [line.catalogId, line.amount, line.after]), [[COIN, -30, 70], [TOKEN, 3, 5], [PLAT, -380, 120]]);
    const row = world.ledger.get(applied.grantId)!;
    assert.deepEqual(row.removes, [{ catalogId: COIN, quantity: 30 }, { catalogId: "CURRENCY_PLATINUM", quantity: 380 }], "Platinum is taken from the total");
    assert.deepEqual(row.operatorGrant.lines, [{ catalogId: COIN, amount: -30, before: 100 }, { catalogId: TOKEN, amount: 3, before: 2 }, { catalogId: PLAT, amount: -380, before: 500 }]);

    const reverted = await grants.revert({ userId: USER, grantId: applied.grantId, actor: ACTOR, reason: "undo it" });
    assert.deepEqual(reverted.lines.map((line) => [line.catalogId, line.after]), [[COIN, 100], [TOKEN, 2], [PLAT, 500]], "every balance back");

    // A set to the current amount changes nothing; a line that changes nothing is skipped, a grant of only those is refused.
    const mixed = await grants.preview(Request([{ catalogId: COIN, amount: 100, mode: "set" }, { catalogId: TOKEN, amount: 1 }]));
    const mixedApplied = await grants.apply({ previewId: mixed.previewId, actor: ACTOR });
    assert.deepEqual(world.ledger.get(mixedApplied.grantId)!.operatorGrant.lines, [{ catalogId: TOKEN, amount: 1, before: 2 }]);
    await Refused(grants.preview(Request([{ catalogId: COIN, amount: 100, mode: "set" }])), "NOTHING_TO_CHANGE", 409);
    const short = await Refused(grants.preview(Request([{ catalogId: COIN, amount: 101, mode: "remove" }])), "NOT_ENOUGH_TO_REMOVE", 409);
    assert.equal(short.extra.maxNow, 100);
    await Refused(grants.preview(Request([{ catalogId: TOKEN, amount: 6, mode: "set" }])), "OVER_GAME_CEILING");
    // Removing everything: set to 0.
    const zero = await grants.apply({ previewId: (await grants.preview(Request([{ catalogId: COIN, amount: 0, mode: "set" }]))).previewId, actor: ACTOR });
    assert.equal(zero.lines[0].after, 0);
});

test("the stored grant-stop flag fails closed when it is not a boolean", () => {
    const base = { guardEnforcement: "OBSERVE", diagnosticsProfile: "PRODUCTION", version: 3 };
    assert.equal(NormalizeOperationsPolicyRecord(base).policy.grantsStopped, false);
    assert.equal(NormalizeOperationsPolicyRecord({ ...base, grantsStopped: true, grantsStoppedBy: "manager:1" }).policy.grantsStopped, true);
    assert.equal(NormalizeOperationsPolicyRecord({ ...base, grantsStopped: "no" }).policy.grantsStopped, true);
    assert.equal(NormalizeOperationsPolicyRecord({ ...base, grantsStopped: false }).policy.grantsStopped, false);
});
