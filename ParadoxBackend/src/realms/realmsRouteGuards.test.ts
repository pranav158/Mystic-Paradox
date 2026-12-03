/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { RequestHandler } from "express";
import { InMemoryRealmPresenceRepository, InMemoryRealmsRepository } from "./persistence/InMemoryRealmsRepository";
import { CreateRealmsService } from "./realmsService";
import { CreateRealmsRouter } from "./routes/realmsLauncher";

// [2026-10-23] Which guard each realm route has: creating a realm asks the access mode (`hosting`); keeping a running realm going and
// managing who joins it does not (`managing`), so maintenance's "stop new players entering" leaves running realms listed and running.

const pass = (): RequestHandler => (_req, _res, next) => next();

function RouteGuards(): Map<string, RequestHandler[]> {
    const service = CreateRealmsService({
        repository: new InMemoryRealmsRepository(),
        presence: new InMemoryRealmPresenceRepository(),
        displayNames: async () => new Map(),
        now: () => 0,
        isRateLimited: () => false,
        generateRealmId: () => "realm-1"
    });
    const guards = { hosting: pass(), active: pass(), managing: pass() };
    const router = CreateRealmsRouter({ service, auth: pass(), guards });
    const table = new Map<string, RequestHandler[]>();
    for (const layer of (router as any).stack) {
        if (!layer.route) continue;
        for (const method of Object.keys(layer.route.methods)) {
            table.set(`${method.toUpperCase()} ${layer.route.path}`, layer.route.stack.map((entry: any) => entry.handle));
        }
    }
    (table as any).guards = guards;
    return table;
}

test("only creating a realm asks the access mode; the heartbeat and the host's management of a running realm do not", () => {
    const table = RouteGuards();
    const { hosting, managing } = (table as any).guards as { hosting: RequestHandler; managing: RequestHandler };
    assert.ok(table.get("POST /launcher/v1/realms")?.includes(hosting), "create realm: access mode");
    for (const route of ["heartbeat", "release", "settings", "invites", "members/add", "player-invites"]) {
        const handlers = table.get(`POST /launcher/v1/realms/mine/${route}`);
        assert.ok(handlers, `${route} is routed`);
        assert.ok(handlers.includes(managing) && !handlers.includes(hosting), `${route}: no access-mode check`);
    }
    for (const route of ["members/:accountId/kick", "members/:accountId/ban", "requests/:accountId/approve"]) {
        const handlers = table.get(`POST /launcher/v1/realms/mine/${route}`);
        assert.ok(handlers?.includes(managing) && !handlers.includes(hosting), route);
    }
});
