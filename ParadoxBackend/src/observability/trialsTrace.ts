/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import type { NextFunction, Request, Response } from "express";
import { logger } from "../logger";
import { GauntletTraceCaller, GauntletTraceQuery, Short } from "./gauntletTrace";

// [2026-10-23] One [TrialsTrace] line per request to the game's leaderboards host (the hunt server's result submit
// POST /trials/leaderboards, the boards /all, /solo, /group, the player's own entry /solo/individual and /group/individual, the display
// name refresh), written when the answer is sent: who asked, the body and our answer. As [GauntletTrace] does for Gauntlet, so the first
// Trials runs show the submit's real keys and ids without a repro. TRIALS_TRACE=off turns it off.

const BODY_CHARS = 700;
const ANSWER_CHARS = 300;

export function TrialsTraceEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
    return (environment.TRIALS_TRACE ?? "").trim().toLowerCase() !== "off";
}

export function IsLeaderboardsOriginHost(originHost: unknown): boolean {
    return typeof originHost === "string" && originHost.includes("leaderboards");
}

export interface TrialsTraceRecord {
    method: string;
    path: string;
    query: unknown;
    authData: unknown;
    body: unknown;
    status: number;
    ms: number;
    answer: unknown;
}

export function FormatTrialsTrace(record: TrialsTraceRecord): string {
    const IsWrite = record.method !== "GET" && record.method !== "HEAD";
    return `[TrialsTrace] ${record.method} ${record.path} q=${GauntletTraceQuery(record.query)} by=${GauntletTraceCaller(record.authData)}`
        + (IsWrite ? ` body=${Short(record.body, BODY_CHARS)}` : "")
        + ` -> ${record.status} (${record.ms}ms) answer=${Short(record.answer, ANSWER_CHARS)}`;
}

/** Express middleware: mount after the body parser and the /__origin rewrite. Never changes the answer. */
export function TrialsTraceMiddleware(req: Request, res: Response, next: NextFunction): void {
    if (!IsLeaderboardsOriginHost((req as any).originHost) || !TrialsTraceEnabled()) { next(); return; }
    const Started = Date.now();
    let Answer: unknown;
    const OriginalJson = res.json.bind(res);
    res.json = ((body: unknown) => { Answer = body; return OriginalJson(body); }) as Response["json"];
    res.on("finish", () => {
        try {
            logger.info(FormatTrialsTrace({ method: req.method, path: req.path, query: req.query, authData: (req as any).AuthData,
                body: req.body, status: res.statusCode, ms: Date.now() - Started, answer: Answer }));
        } catch {
            // A trace never breaks a request.
        }
    });
    next();
}
