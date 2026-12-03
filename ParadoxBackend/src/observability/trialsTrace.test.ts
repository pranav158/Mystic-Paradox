/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import type { AddressInfo } from "node:net";
import express from "express";
import { logger } from "../logger";
import { FormatTrialsTrace, IsLeaderboardsOriginHost, TrialsTraceEnabled, TrialsTraceMiddleware } from "./trialsTrace";

test("[2026-10-23] the Trials trace shows the caller, a write's body and the answer", () => {
    const Line = FormatTrialsTrace({ method: "POST", path: "/trials/leaderboards", query: {},
        authData: { IsPlayerHostRuntime: true, p2pSessionId: "S1", p2pGeneration: 1, userId: "h" },
        body: { trial_id: "Arena_MatchmakerHunt_Hard_0001", completion_time: 123456 }, status: 200, ms: 4, answer: { code: null } });
    assert.equal(Line, `[TrialsTrace] POST /trials/leaderboards q=- by=host session=S1 gen=1 as=h`
        + ` body={"trial_id":"Arena_MatchmakerHunt_Hard_0001","completion_time":123456} -> 200 (4ms) answer={"code":null}`);
    assert.equal(IsLeaderboardsOriginHost("leaderboards-prod.steelyard.ca"), true);
    assert.equal(IsLeaderboardsOriginHost("gauntlet-prod.steelyard.ca"), false);
    assert.equal(TrialsTraceEnabled({ TRIALS_TRACE: "off" }), false);
    assert.equal(TrialsTraceEnabled({}), true);
});

test("[2026-10-23] the middleware logs one line per leaderboards request, also for a route that does not exist", async () => {
    const Lines: string[] = [];
    const Original = logger.info.bind(logger);
    (logger as any).info = (message: unknown) => { if (typeof message === "string" && message.startsWith("[TrialsTrace]")) Lines.push(message); };
    const App = express();
    App.use(express.json());
    App.use((req, _res, next) => { (req as any).originHost = req.headers["x-origin"]; next(); });
    App.use(TrialsTraceMiddleware);
    App.use((_req, res) => { res.status(404).send(); });
    const Server = App.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => Server.once("listening", () => resolve()));
    const Port = (Server.address() as AddressInfo).port;
    const Post = (origin: string) => new Promise<number>((resolve, reject) => {
        const Request = http.request({ hostname: "127.0.0.1", port: Port, path: "/trials/leaderboards", method: "POST",
            headers: { "x-origin": origin, "content-type": "application/json" } }, (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
        });
        Request.on("error", reject);
        Request.end(JSON.stringify({ difficulty: 1 }));
    });
    try {
        assert.equal(await Post("leaderboards-prod.steelyard.ca"), 404);
        assert.equal(await Post("store-prod.steelyard.ca"), 404);
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(Lines.length, 1);
        assert.match(Lines[0]!, /^\[TrialsTrace\] POST \/trials\/leaderboards q=- by=anonymous body=\{"difficulty":1\} -> 404 \(\d+ms\) answer=-$/);
    } finally {
        (logger as any).info = Original;
        await new Promise<void>((resolve) => Server.close(() => resolve()));
    }
});
