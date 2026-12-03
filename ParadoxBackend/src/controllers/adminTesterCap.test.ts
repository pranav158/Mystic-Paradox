/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { Request, Response } from "express";
import { UsePersistenceForTest } from "../persistence";
import { DEFAULT_TESTER_MAX_COUNT, TesterMaxCount, UpdatePlayerRoles } from "./admin";
import { TesterMaxedState } from "./testerMax";
import type { TesterMaxKitChecks } from "./testerMaxCore";

// [2026-10-18] The tester cap (MYSTICPARADOX_TESTER_MAX_COUNT, default 100) and the "already maxed" state the bulk max skips on.

after(() => UsePersistenceForTest(undefined));

test("the tester cap reads its key and falls back to 100 on anything else", () => {
    assert.equal(DEFAULT_TESTER_MAX_COUNT, 100);
    assert.equal(TesterMaxCount({}), 100);
    assert.equal(TesterMaxCount({ MYSTICPARADOX_TESTER_MAX_COUNT: "25" }), 25);
    assert.equal(TesterMaxCount({ MYSTICPARADOX_TESTER_MAX_COUNT: "0" }), 0);
    for (const bad of ["", "abc", "-1", "1.5", "100000"]) assert.equal(TesterMaxCount({ MYSTICPARADOX_TESTER_MAX_COUNT: bad }), 100, bad);
});

async function PatchRoles(userId: string, roles: string[], testers: number, current: string[]) {
    const writes: string[][] = [];
    UsePersistenceForTest({
        repos: {
            launcherAccounts: {
                findByUserId: async (id: string) => ({ userId: id, displayName: "P", displayNameNormalized: "p", status: "active", roles: current, createdAt: "x" }),
                listForAdmin: async (filters: { role?: string }) => ({ accounts: [], total: filters.role === "tester" ? testers : 0 }),
                updateRoles: async (id: string, next: string[]) => { writes.push(next); return { userId: id, displayName: "P", roles: next }; },
            },
            gameExchangeCodes: { revokeUnusedForUser: async () => 0 },
            admin: { appendAudit: async () => undefined },
        } as any,
        uow: undefined as any,
    });
    const Captured = { status: 200, body: undefined as any };
    const Req = { AdminAuth: { account: { userId: "manager:1" } }, params: { userId }, body: { roles, reason: "test" }, ip: "127.0.0.1" } as unknown as Request;
    const Res = {
        status(code: number) { Captured.status = code; return this; },
        json(payload: unknown) { Captured.body = payload; return this; },
    } as unknown as Response;
    await UpdatePlayerRoles(Req, Res);
    return { ...Captured, writes };
}

test("a new tester above the cap is refused with nothing written; keeping or removing one never is", async () => {
    const full = await PatchRoles("u-1", ["tester"], 100, ["player"]);
    assert.equal(full.status, 409);
    assert.equal(full.body.error.code, "TESTER_CAP_REACHED");
    assert.equal(full.body.error.max, 100);
    assert.deepEqual(full.writes, []);

    const room = await PatchRoles("u-1", ["tester"], 99, ["player"]);
    assert.equal(room.status, 200);
    assert.deepEqual(room.writes, [["player", "tester"]]);

    const kept = await PatchRoles("u-2", ["tester"], 100, ["player", "tester"]);
    assert.equal(kept.status, 200, "an account that is already a tester keeps its role");
    const removed = await PatchRoles("u-3", [], 150, ["player", "tester"]);
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.writes, [["player"]]);
});

test("an account is maxed only when every track the kit names is at its target", async () => {
    const checks = { trackCapXp: (id: string) => (id === "track-a" ? 1000 : undefined) } as unknown as TesterMaxKitChecks;
    const kit = { progression: [{ progressionId: "track-a", targetProgress: "max" as const }, { progressionId: "track-b", targetProgress: 500 }] };
    const at = (values: Record<string, number>) => async (id: string) => values[id] ?? 0;
    assert.equal((await TesterMaxedState(kit, checks, at({ "track-a": 1000, "track-b": 500 }))).maxed, true);
    assert.equal((await TesterMaxedState(kit, checks, at({ "track-a": 1200, "track-b": 499 }))).maxed, false);
    const noCap = { progression: [{ progressionId: "track-c", targetProgress: "max" as const }] };
    assert.equal((await TesterMaxedState(noCap, checks, at({ "track-c": 10 ** 9 }))).maxed, false, "a track without a top rank never counts");
    assert.equal((await TesterMaxedState({}, checks, at({}))).maxed, false, "a kit without tracks never counts as maxed");
});
