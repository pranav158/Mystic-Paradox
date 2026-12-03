/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-11-04] The Slayer Link routes (routes/friends.ts) with the service faked: what each request passes on, the envelope, the
// sign-in rule and the error codes. The rules themselves are tested in services/slayerLink.test.ts.

import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { after, before, test } from "node:test";
import express from "express";

const Quiet = () => undefined;
function Fake(modulePath: string, exports: Record<string, unknown>): void {
    const Resolved = require.resolve(modulePath);
    require.cache[Resolved] = { id: Resolved, filename: Resolved, loaded: true, exports, children: [], paths: [] } as unknown as NodeJS.Module;
}
Fake("../logger", { logger: { level: "silent", trace: Quiet, debug: Quiet, info: Quiet, warn: Quiet, error: Quiet, fatal: Quiet, child: () => ({}) }, ApplyDiagnosticsLogProfile: Quiet });
Fake("../middleware/HasParadoxBackendAuth", {
    HasParadoxBackendAuth: (req: any, res: any, next: () => void) => {
        if (req.headers["x-test-role"] === undefined) { res.status(401).send(); return; }
        req.AuthData = { userId: "player-1" };
        next();
    },
});

class SlayerLinkError extends Error {
    constructor(readonly code: string, message: string, readonly status = 409) { super(message); }
}
const Calls: unknown[][] = [];
const Status = { config: { invite_expiry_hours: 48, link_duration_hours: 168 }, invites: [], links: [] };
Fake("../services/slayerLink", {
    SlayerLinkError,
    GetSlayerLinkStatus: async (caller: string) => { Calls.push(["status", caller]); return Status; },
    SlayerLinkAvailability: async (caller: string, ids: string[]) => { Calls.push(["availability", caller, ids]); return ids.map((id) => ({ account_id: id, available: true })); },
    SendSlayerLinkInvite: async (caller: string, to: string, slot: number) => {
        Calls.push(["invite", caller, to, slot]);
        if (to === "stranger") throw new SlayerLinkError("SLAYER_LINK_NOT_FRIENDS", "A Slayer link can be forged with a friend only.");
        return "link-1";
    },
    AnswerSlayerLinkInvite: async (...args: unknown[]) => { Calls.push(["answer", ...args]); },
    DeleteSlayerLinkInvites: async (...args: unknown[]) => { Calls.push(["deleteInvites", ...args]); return 1; },
    DeleteSlayerLinks: async (...args: unknown[]) => { Calls.push(["deleteLinks", ...args]); return 1; },
    ClaimSlayerLinkRewards: async (...args: unknown[]) => {
        Calls.push(["claim", ...args]);
        return { is_service_granting: true, rewards: [{ catalog_id: "CURRENCY_NOTES", quantity: 2000, received_for_level: 1 }] };
    },
});

let Listening: Server;
let Port = 0;
let Friends: typeof import("./friends");

before(async () => {
    Friends = require("./friends");
    const App = express();
    App.use(express.json());
    App.use(Friends.friendsRouter);
    Listening = App.listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => { Listening.once("listening", () => resolve()); Listening.once("error", reject); });
    Port = (Listening.address() as AddressInfo).port;
});

after(async () => {
    await new Promise<void>((resolve) => Listening.close(() => resolve()));
});

function Send(method: string, path: string, role: string | undefined, body?: unknown): Promise<{ status: number; json: any }> {
    return new Promise((resolve, reject) => {
        const Headers: Record<string, string> = {};
        if (role !== undefined) Headers["x-test-role"] = role;
        const Payload = body === undefined ? undefined : JSON.stringify(body);
        if (Payload !== undefined) {
            Headers["content-type"] = "application/json";
            // A DELETE with a chunked body is refused by the server; the game sends a length.
            Headers["content-length"] = String(Buffer.byteLength(Payload));
        }
        const Req = http.request({ hostname: "127.0.0.1", port: Port, path, method, headers: Headers }, (res) => {
            let Text = "";
            res.setEncoding("utf8");
            res.on("data", (Chunk) => { Text += Chunk; });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, json: Text.length > 0 ? JSON.parse(Text) : undefined }));
        });
        Req.on("error", reject);
        if (Payload !== undefined) Req.write(Payload);
        Req.end();
    });
}

test("an availability request passes on its well-formed account ids only, at most 256", () => {
    assert.deepEqual(Friends.SlayerLinkRequestedIds({ account_ids: ["XQBF5VHGFJHR5AUILEPYI55MUQ", "", 7, "PLNTNCL7PNFUHBRPEBVSTAZ47A"] }),
        ["XQBF5VHGFJHR5AUILEPYI55MUQ", "PLNTNCL7PNFUHBRPEBVSTAZ47A"]);
    assert.deepEqual(Friends.SlayerLinkRequestedIds({ account_ids: "not a list" }), []);
    assert.deepEqual(Friends.SlayerLinkRequestedIds(undefined), []);
    assert.deepEqual(Friends.SlayerLinkRequestedIds({ account_ids: ["x".repeat(129)] }), [], "an id over 128 characters is dropped");
    const Many = Array.from({ length: Friends.SLAYER_LINK_MAX_ACCOUNTS + 40 }, (_, Index) => `ACCOUNT${Index}`);
    assert.equal(Friends.SlayerLinkRequestedIds({ account_ids: Many }).length, Friends.SLAYER_LINK_MAX_ACCOUNTS);
});

test("a link delete reads its entries from a list, a wrapped list or a single entry", () => {
    assert.deepEqual(Friends.SlayerLinkDeleteEntries([{ account_id: "a", slot: 2, delete_pair: true }]), [{ accountId: "a", slot: 2, deletePair: true }]);
    assert.deepEqual(Friends.SlayerLinkDeleteEntries({ links: [{ account_id: "b", slot: 1 }] }), [{ accountId: "b", slot: 1, deletePair: false }]);
    assert.deepEqual(Friends.SlayerLinkDeleteEntries({ account_id: "c", slot: 3, delete_pair: true }), [{ accountId: "c", slot: 3, deletePair: true }]);
    assert.deepEqual(Friends.SlayerLinkDeleteEntries({ nothing: true }), []);
    assert.deepEqual(Friends.SlayerLinkDeleteEntries("x"), []);
});

test("status, invites and links answer the same status payload in the usual envelope; no caller is 401", async () => {
    for (const Path of ["/slayerlink/status_good", "/slayerlink/invites", "/slayerlink/links"]) {
        const Answer = await Send("GET", Path, "player");
        assert.equal(Answer.status, 200, Path);
        assert.deepEqual(Answer.json, { code: null, message: "OK", payload: Status });
    }
    assert.equal((await Send("GET", "/slayerlink/status_good", undefined)).status, 401);
    assert.equal((await Send("POST", "/slayerlink/availability", undefined, { account_ids: [] })).status, 401);
});

test("the request, the answers, the deletes and the reward claim reach the service with the caller and the game's fields", async () => {
    Calls.length = 0;
    assert.deepEqual((await Send("POST", "/slayerlink/availability", "player", { account_ids: ["friend-1"] })).json.payload,
        { availability: [{ account_id: "friend-1", available: true }] });
    assert.deepEqual((await Send("PUT", "/slayerlink/invite", "player", { account_id: "friend-1", slot: 2, action_source: "social_panel" })).json,
        { code: null, message: "OK", payload: { link_id: "link-1" } });
    assert.equal((await Send("POST", "/slayerlink/invite", "player", { account_id: "friend-1", action: "accept", slot: 3, action_source: "dedicated_screen" })).status, 200);
    assert.equal((await Send("DELETE", "/slayerlink/invites/friend-1", "player")).status, 200);
    assert.equal((await Send("DELETE", "/slayerlink/links", "player", [{ account_id: "friend-1", slot: 2, delete_pair: true }])).status, 200);
    assert.equal((await Send("PUT", "/slayerlink/links/rewards", "player", { links: [] })).status, 200, "the game server's pool is logged only");
    const Claim = await Send("GET", "/slayerlink/links/rewards/friend-1/2", "player");
    assert.deepEqual(Claim.json.payload, { is_service_granting: true, rewards: [{ catalog_id: "CURRENCY_NOTES", quantity: 2000, received_for_level: 1 }] });
    assert.deepEqual(Calls, [
        ["availability", "player-1", ["friend-1"]],
        ["invite", "player-1", "friend-1", 2],
        ["answer", "player-1", "friend-1", "accept", 3],
        ["deleteInvites", "player-1", "friend-1"],
        ["deleteLinks", "player-1", [{ accountId: "friend-1", slot: 2, deletePair: true }]],
        ["claim", "player-1", "friend-1", 2],
    ]);
});

test("a refusal is its own status and code; a request without the Slayer is 400", async () => {
    const Refused = await Send("PUT", "/slayerlink/invite", "player", { account_id: "stranger", slot: 1 });
    assert.equal(Refused.status, 409);
    assert.deepEqual(Refused.json, { code: "SLAYER_LINK_NOT_FRIENDS", message: "A Slayer link can be forged with a friend only.", payload: null });
    assert.equal((await Send("PUT", "/slayerlink/invite", "player", { slot: 1 })).status, 400);
    assert.equal((await Send("POST", "/slayerlink/invite", "player", { action: "accept" })).status, 400);
});
