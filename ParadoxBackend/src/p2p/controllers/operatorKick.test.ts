/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { P2PHuntSessionRecord } from "../persistence";
import { KickAccount, OperatorKickDeps } from "./operatorKick";
import { SessionRegistry, RegisteredConnection } from "../../realtime/SessionRegistry";

// [2026-10-25] An operator takes a player out of the game now: out of the realms it is a guest in (and their hunts), its own hubs end,
// and it is told why once.

const PLAYER = "player-1";

function Hub(sessionId: string, realmId: string, hostAccountId: string): P2PHuntSessionRecord {
    return { sessionId, realmId, hostAccountId, sessionKind: "REALM_HUB", generation: 1, state: "RUNNING" } as unknown as P2PHuntSessionRecord;
}

function Rig(options: { presences?: Array<{ sessionId: string }>; hubs?: P2PHuntSessionRecord[]; activeHunt?: P2PHuntSessionRecord } = {}) {
    const presences = [...(options.presences ?? [])];
    const hubs = options.hubs ?? [];
    const removed: Array<{ realmId: string; message: string; reasonText?: string }> = [];
    const ended: string[] = [];
    const notices: string[] = [];
    const evicted: string[] = [];
    const deps: OperatorKickDeps = {
        // Each removal takes the realm's rows away: the next read returns the next realm's row.
        findLivePresence: async () => presences[0],
        findSession: async (sessionId) => hubs.find((hub) => hub.sessionId === sessionId),
        findActiveHunt: async () => options.activeHunt,
        listLiveHubs: async () => hubs,
        removeFromRealm: async (realmId, _accountId, notice) => {
            removed.push({ realmId, ...notice });
            const index = presences.findIndex((row) => hubs.find((hub) => hub.sessionId === row.sessionId)?.realmId === realmId);
            if (index >= 0) presences.splice(index, 1);
            return 1;
        },
        endHub: async (hub) => { ended.push(hub.sessionId); return true; },
        notify: async (_accountId, message) => { notices.push(message); },
        evictChat: (realmId) => { evicted.push(realmId); },
    };
    return { deps, removed, ended, notices, evicted };
}

test("a guest in two realms leaves both (with the server's sentence); nothing it does not host ends", async () => {
    const r = Rig({
        hubs: [Hub("hub-a", "realm-a", "host-a"), Hub("hub-b", "realm-b", "host-b")],
        presences: [{ sessionId: "hub-a" }, { sessionId: "hub-b" }],
    });
    const result = await KickAccount({ accountId: PLAYER, message: "You were removed from the game by the server: spam", reasonText: "spam" }, r.deps);
    assert.deepEqual(result, { realms: ["realm-a", "realm-b"], hostedEnded: 0, nothingLive: false });
    assert.deepEqual(r.removed.map((entry) => entry.realmId), ["realm-a", "realm-b"]);
    assert.ok(r.removed.every((entry) => entry.message === "You were removed from the game by the server: spam" && entry.reasonText === "spam"));
    assert.deepEqual(r.ended, []);
    assert.deepEqual(r.notices, [], "the removal itself told the player");
    assert.deepEqual(r.evicted, ["realm-a", "realm-b"]);
});

test("a host's own hubs end first, and it is told once", async () => {
    const r = Rig({ hubs: [Hub("own-ramsgate", "realm-own", PLAYER), Hub("own-training", "realm-own", PLAYER), Hub("other", "realm-x", "host-x")] });
    const result = await KickAccount({ accountId: PLAYER, message: "Removed." }, r.deps);
    assert.deepEqual(r.ended, ["own-ramsgate", "own-training"]);
    assert.deepEqual(result, { realms: [], hostedEnded: 2, nothingLive: false });
    assert.deepEqual(r.notices, ["Removed."]);
});

test("a player in a realm hunt (its hub row LEFT) is dropped from that hunt; its own hunt is not touched twice", async () => {
    const hunt = { sessionId: "hunt-1", realmId: "realm-h", hostAccountId: "host-h", generation: 1, state: "RUNNING" } as unknown as P2PHuntSessionRecord;
    const r = Rig({ activeHunt: hunt });
    const result = await KickAccount({ accountId: PLAYER, message: "Removed." }, r.deps);
    assert.deepEqual(result.realms, ["realm-h"]);
    assert.deepEqual(r.notices, []);

    const own = { ...hunt, hostAccountId: PLAYER } as P2PHuntSessionRecord;
    const r2 = Rig({ activeHunt: own });
    assert.deepEqual((await KickAccount({ accountId: PLAYER, message: "Removed." }, r2.deps)).realms, []);
    assert.deepEqual(r2.removed, [], "a hunt it hosts ends with its hub, not through a member removal");
});

test("in nothing live: still told (its game may be between servers), and the same row is never removed twice", async () => {
    const r = Rig();
    assert.deepEqual(await KickAccount({ accountId: PLAYER, message: "Removed." }, r.deps), { realms: [], hostedEnded: 0, nothingLive: true });
    assert.deepEqual(r.notices, ["Removed."]);

    // A row whose realm cannot be read stops the pass instead of looping.
    const stuck = Rig({ presences: [{ sessionId: "gone" }] });
    assert.deepEqual((await KickAccount({ accountId: PLAYER, message: "Removed." }, stuck.deps)).realms, []);
});

test("closeAccount closes every chat connection of the account and only those", () => {
    const registry = new SessionRegistry();
    const closed: string[] = [];
    const Conn = (connId: string): RegisteredConnection => ({ connId, send: () => undefined, close: (code, reason) => { closed.push(`${connId}:${code}:${reason}`); } });
    registry.bind(PLAYER, "game", Conn("c1"));
    registry.bind(PLAYER, "launcher", Conn("c2"));
    registry.bind("someone-else", "game", Conn("c3"));
    assert.equal(registry.closeAccount(PLAYER, 1008, "account access removed"), 2);
    assert.deepEqual(closed.sort(), ["c1:1008:account access removed", "c2:1008:account access removed"]);
    assert.equal(registry.closeAccount("nobody", 1008, "x"), 0);
});
