/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import type { NextFunction, Request, Response } from "express";
import { logger } from "../logger";

// [2026-10-19] One [GauntletTrace] line per request to the game's Gauntlet host (config, progression, level access, rewards,
// leaderboard, the level-completed report, the claim), written when the answer is sent: who asked (player, hosting runtime with its
// session, or gameserver), what it sent (query keys, a short body for a write) and what it got (status, time, a short payload). The
// [REQ]/[RES] lines already give method, path and status; this adds the caller and both bodies, so a failed Gauntlet step can be read
// from the log instead of repeated. GAUNTLET_TRACE=off turns it off.

const BODY_CHARS = 400;
const ANSWER_CHARS = 300;

export function GauntletTraceEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
    return (environment.GAUNTLET_TRACE ?? "").trim().toLowerCase() !== "off";
}

export function IsGauntletOriginHost(originHost: unknown): boolean {
    return typeof originHost === "string" && originHost.includes("gauntlet");
}

/** Who sent the request, from the auth data the route's middleware set. */
export function GauntletTraceCaller(authData: any): string {
    if (authData == undefined) return "anonymous";
    if (authData.IsPlayerHostRuntime === true) {
        return `host session=${String(authData.p2pSessionId ?? "-")} gen=${String(authData.p2pGeneration ?? "-")}`
            + ` as=${String(authData.userId ?? "-")}`;
    }
    if (authData.IsGameserver === true) return "gameserver";
    return `player=${String(authData.userId ?? "-")}`;
}

/** A value as JSON, cut to `limit` characters with the full length noted (also used by trialsTrace.ts). */
export function Short(value: unknown, limit: number): string {
    if (value === undefined) return "-";
    let Text: string;
    try { Text = typeof value === "string" ? value : JSON.stringify(value); } catch { Text = "[unserializable]"; }
    return Text.length > limit ? `${Text.slice(0, limit)}...(${Text.length})` : Text;
}

/** The query as key names, with the number of values each carries (level access repeats account_id once per party member). */
export function GauntletTraceQuery(query: unknown): string {
    if (query == undefined || typeof query !== "object") return "-";
    const Parts = Object.entries(query as Record<string, unknown>).map(([key, value]) => `${key}x${Array.isArray(value) ? value.length : 1}`);
    return Parts.length > 0 ? Parts.join(",") : "-";
}

export interface GauntletTraceRecord {
    method: string;
    path: string;
    query: unknown;
    authData: unknown;
    body: unknown;
    status: number;
    ms: number;
    answer: unknown;
}

export function FormatGauntletTrace(record: GauntletTraceRecord): string {
    const IsWrite = record.method !== "GET" && record.method !== "HEAD";
    return `[GauntletTrace] ${record.method} ${record.path} q=${GauntletTraceQuery(record.query)} by=${GauntletTraceCaller(record.authData)}`
        + (IsWrite ? ` body=${Short(record.body, BODY_CHARS)}` : "")
        + ` -> ${record.status} (${record.ms}ms) answer=${Short(record.answer, ANSWER_CHARS)}`;
}

/** Express middleware: mount after the body parser and the /__origin rewrite. Never changes the answer. */
export function GauntletTraceMiddleware(req: Request, res: Response, next: NextFunction): void {
    if (!IsGauntletOriginHost((req as any).originHost) || !GauntletTraceEnabled()) { next(); return; }
    const Started = Date.now();
    let Answer: unknown;
    const OriginalJson = res.json.bind(res);
    res.json = ((body: unknown) => { Answer = body; return OriginalJson(body); }) as Response["json"];
    res.on("finish", () => {
        try {
            logger.info(FormatGauntletTrace({ method: req.method, path: req.path, query: req.query, authData: (req as any).AuthData,
                body: req.body, status: res.statusCode, ms: Date.now() - Started, answer: Answer }));
        } catch {
            // A trace never breaks a request.
        }
    });
    next();
}
