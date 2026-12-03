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
import {
    FormatGauntletTrace, GauntletTraceCaller, GauntletTraceEnabled, GauntletTraceMiddleware, GauntletTraceQuery, IsGauntletOriginHost
} from "./gauntletTrace";

test("[2026-10-19] the trace names the caller: a hosting runtime with its session, a gameserver, a player, or nobody", () => {
    assert.equal(GauntletTraceCaller({ IsPlayerHostRuntime: true, p2pSessionId: "S1", p2pGeneration: 2, userId: "h" }), "host session=S1 gen=2 as=h");
    assert.equal(GauntletTraceCaller({ IsGameserver: true }), "gameserver");
    assert.equal(GauntletTraceCaller({ userId: "p1" }), "player=p1");
    assert.equal(GauntletTraceCaller(undefined), "anonymous");
});

test("[2026-10-19] the trace shows query keys with their counts, a write's body, and a shortened answer", () => {
    assert.equal(GauntletTraceQuery({ account_id: ["a", "b"] }), "account_idx2");
    assert.equal(GauntletTraceQuery({}), "-");
    const Read = FormatGauntletTrace({ method: "GET", path: "/config", query: {}, authData: { userId: "p" }, body: {}, status: 200, ms: 3,
        answer: { payload: { gauntlet_id: "g" } } });
    assert.equal(Read, `[GauntletTrace] GET /config q=- by=player=p -> 200 (3ms) answer={"payload":{"gauntlet_id":"g"}}`);
    const Write = FormatGauntletTrace({ method: "PUT", path: "/process_run", query: {}, authData: { IsGameserver: true },
        body: { players: ["a"] }, status: 403, ms: 1, answer: "x".repeat(400) });
    assert.match(Write, / body=\{"players":\["a"\]\} -> 403 \(1ms\) answer=x{300}\.\.\.\(400\)$/);
    assert.equal(IsGauntletOriginHost("gauntlet-prod.steelyard.ca"), true);
    assert.equal(IsGauntletOriginHost("progression-prod.steelyard.ca"), false);
    assert.equal(GauntletTraceEnabled({ GAUNTLET_TRACE: " OFF " }), false);
    assert.equal(GauntletTraceEnabled({}), true);
});

test("[2026-10-19] the middleware logs one line per Gauntlet request after the answer, and nothing for other hosts", async () => {
    const Lines: string[] = [];
    const Original = logger.info.bind(logger);
    (logger as any).info = (message: unknown) => { if (typeof message === "string" && message.startsWith("[GauntletTrace]")) Lines.push(message); };
    const App = express();
    App.use(express.json());
    App.use((req, _res, next) => { (req as any).originHost = req.headers["x-origin"]; (req as any).AuthData = { userId: "p9" }; next(); });
    App.use(GauntletTraceMiddleware);
    App.get("/config", (_req, res) => { res.status(200).json({ code: null, message: "OK", payload: { gauntlet_id: "g" } }); });
    const Server = App.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => Server.once("listening", () => resolve()));
    const Port = (Server.address() as AddressInfo).port;
    const Get = (origin: string) => new Promise<number>((resolve, reject) => {
        http.get({ hostname: "127.0.0.1", port: Port, path: "/config", headers: { "x-origin": origin } }, (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
        }).on("error", reject);
    });
    try {
        assert.equal(await Get("gauntlet-prod.steelyard.ca"), 200);
        assert.equal(await Get("store-prod.steelyard.ca"), 200);
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(Lines.length, 1);
        assert.match(Lines[0]!, /^\[GauntletTrace\] GET \/config q=- by=player=p9 -> 200 \(\d+ms\) answer=\{"code":null,"message":"OK","payload":\{"gauntlet_id":"g"\}\}$/);
    } finally {
        (logger as any).info = Original;
        await new Promise<void>((resolve) => Server.close(() => resolve()));
    }
});
