/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { IsQuietWhenOk } from "./requestLogNoise";

test("[2026-11-02] the polling routes are logged only when refused; everything else is logged as before", () => {
    for (const [method, url] of [
        ["POST", "/mystic/v1/hunts/abc/lease"],
        ["POST", "/mystic/v1/hunts/abc/event-batches"],
        ["GET", "/launcher/v1/p2p/control?afterSequence=605&waitMs=5000"],
        ["POST", "/launcher/v1/p2p/hunts/abc/peers"],
        ["POST", "/launcher/v1/p2p/hunts/abc/observation"],
        ["POST", "/launcher/v1/p2p/host-presence"],
        ["POST", "/launcher/v1/guard/heartbeat"],
        ["GET", "/launcher/v1/status"],
        ["GET", "/mystic/v1/server-notice?account=x&waitMs=15000"],
        ["POST", "/__origin/tracking-prod.steelyard.ca/heartbeat"],
        ["GET", "/health/ready"],
        // [2026-11-03] the next tier of polling
        ["GET", "/launcher/v1/policy"],
        ["GET", "/launcher/v1/me"],
        ["GET", "/launcher/v1/realms/mine"],
        ["GET", "/launcher/v1/realms/player-invites"],
        ["GET", "/launcher/v1/realms/by-name/ember-hold"],
        ["POST", "/launcher/v1/realms/mine/heartbeat"],
        ["POST", "/launcher/v1/realms/presence/heartbeat"],
        ["GET", "/mystic/v1/pets?account=x"],
        ["POST", "/__origin/mm2-prod.steelyard.ca/party"],
        ["GET", "/__origin/mm2-prod.steelyard.ca/party/invites"],
        ["GET", "/__origin/mm2-prod.steelyard.ca/candidate/status"],
        ["GET", "/__origin/social-prod.steelyard.ca/slayerlink/status_good"],
        ["POST", "/__origin/social-prod.steelyard.ca/slayerlink/availability"],
        ["POST", "/__origin/telemetry-ingest-prod.steelyard.ca/event"],
        ["GET", "/__origin/account-public-service-prod03.ol.epicgames.com/account/api/oauth/verify"],
        ["GET", "/QoS"],
    ] as const) {
        assert.equal(IsQuietWhenOk(method, url), true, `${method} ${url}`);
    }
    for (const [method, url] of [
        ["POST", "/__origin/dauntless-prod.steelyard.ca/inventory"],
        ["POST", "/launcher/v1/p2p/hunts/abc/host-bootstrap"],
        ["POST", "/launcher/v1/realm-hosting/hubs/start"],
        ["POST", "/launcher/v1/game-sessions"],
        ["GET", "/health/release-gates"],
        ["GET", "/launcher/v1/p2p/control/extra"],
        ["PUT", "/launcher/v1/status"],
        ["POST", "/mystic/v1/hunts/abc/complete"],
        ["POST", "/launcher/v1/realms/mine"],
        ["DELETE", "/__origin/mm2-prod.steelyard.ca/party"],
        ["GET", "/launcher/v1/realms/by-name/ember-hold/extra"],
        ["POST", "/__origin/account-public-service-prod03.ol.epicgames.com/account/api/oauth/token"],
    ] as const) {
        assert.equal(IsQuietWhenOk(method, url), false, `${method} ${url}`);
    }
});
