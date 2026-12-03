/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { IsRealmHostAction, LiveRealmHosts, SendRealmHostCommand, type RealmHostCommandDeps } from "./operatorRealmCommand";

// [2026-10-26] The operator's stop or restart of a realm: one control message per host, with a one-line sentence.

function Fake(live: string[] = []) {
    const sent: Array<{ accountId: string; action: string; message: string }> = [];
    const deps: RealmHostCommandDeps = {
        liveHosts: async () => live,
        send: async (accountId, action, message) => { sent.push({ accountId, action, message }); },
        now: () => Date.parse("2026-10-26T12:00:00.000Z"),
    };
    return { deps, sent };
}

test("each host gets one command, the sentence on one line and at most 200 characters", async () => {
    const { deps, sent } = Fake();
    const hosts = await SendRealmHostCommand(["host-a", "host-b", "host-a", ""], "stop", " server\nupdate ", deps);
    assert.deepEqual(hosts, ["host-a", "host-b"]);
    assert.deepEqual(sent, [
        { accountId: "host-a", action: "stop", message: "server update" },
        { accountId: "host-b", action: "stop", message: "server update" },
    ]);
    await SendRealmHostCommand(["host-c"], "restart", "x".repeat(500), deps);
    assert.equal(sent[2].message.length, 200);
});

test("only stop and restart are actions, and every live host is reached by a stop-all", async () => {
    assert.equal(IsRealmHostAction("stop"), true);
    assert.equal(IsRealmHostAction("restart"), true);
    assert.equal(IsRealmHostAction("delete"), false);
    const { deps, sent } = Fake(["host-a", "host-b"]);
    await SendRealmHostCommand(await LiveRealmHosts(deps), "stop", "", deps);
    assert.deepEqual(sent.map((entry) => entry.accountId), ["host-a", "host-b"]);
});
