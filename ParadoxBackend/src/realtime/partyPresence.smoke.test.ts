/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-10-31] Smoke test, end to end on loopback sockets: the real chat gateway and the party routes over HTTP, a SQLite test
// database, and game-like chat clients that sign in as the 1.14.7 client does (open, SASL PLAIN with the game token, reopen, bind,
// session, presence). Two players who are not friends form a party: the accept gives each the other's presence, the inviter has it
// before the join is stored (the game leaves a party whose other members it reads as offline when they are in different places),
// the party outbox repeats it, and a third player hears nothing of either.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import test, { after, before } from "node:test";
import express from "express";
import WebSocket from "ws";

import type { LauncherAccountRecord } from "../persistence/contracts/LauncherAccountRepository";

const ENV_KEYS = ["AUTH_SIGNING_PRIVKEY_B64", "AUTH_SIGNING_PUBKEY_B64", "MYSTICPARADOX_P2P_MODULE"] as const;
const SAVED_ENV = new Map<string, string | undefined>();
const WS_PATH = "/__ws/xmpp";
const OPEN = `<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" to="prod.ol.epicgames.com" version="1.0"/>`;
const CITY = JSON.stringify({ Status: "In the city", bIsPlaying: true });
const INVITER = "smoke-inviter";
const INVITEE = "smoke-invitee";
const BYSTANDER = "smoke-bystander";

type Modules = {
    auth: typeof import("../controllers/auth");
    party: typeof import("../routes/party");
    gateway: typeof import("./RealtimeGateway");
    types: typeof import("./types");
    outbox: typeof import("./PartyOutboxDispatcher");
    persistence: typeof import("../persistence");
    support: typeof import("../persistence/sqlite/testSupport");
};

let M: Modules;
let Realm: import("../persistence/sqlite/testSupport").TestRealm;
let Server: http.Server;
let Gateway: import("./RealtimeGateway").RealtimeGateway;
let Port = 0;
const Clients: ChatClient[] = [];

function Account(userId: string): LauncherAccountRecord {
    return {
        userId, email: `${userId}@example.test`, displayNameNormalized: userId, displayName: userId, passwordHash: "x",
        status: "active", approvalStatus: "approved", roles: ["player"], createdAt: "2026-07-01T00:00:00.000Z", usernameSet: true,
        emailVerifiedAt: "2026-07-01T00:00:00.000Z"
    } as LauncherAccountRecord;
}

/** A chat client that signs in the way the game does and keeps every frame it receives, with its arrival time. */
class ChatClient {
    readonly frames: Array<{ at: number; text: string }> = [];

    private constructor(private readonly socket: WebSocket) {
        socket.on("message", (data) => this.frames.push({ at: performance.now(), text: data.toString() }));
    }

    static async signIn(userId: string, token: string, resource: string): Promise<ChatClient> {
        const Socket = new WebSocket(`ws://127.0.0.1:${Port}${WS_PATH}`, "xmpp");
        await new Promise<void>((resolve, reject) => { Socket.once("open", () => resolve()); Socket.once("error", reject); });
        const Client = new ChatClient(Socket);
        Clients.push(Client);
        Client.send(OPEN);
        await Client.waitFor((text) => text.includes("<mechanism>PLAIN</mechanism>"));
        Client.send(`<auth xmlns="urn:ietf:params:xml:ns:xmpp-sasl" mechanism="PLAIN">${Buffer.from(`\0${userId}\0${token}`).toString("base64")}</auth>`);
        await Client.waitFor((text) => text.startsWith("<success"));
        Client.send(OPEN);
        await Client.waitFor((text) => text.includes("xmpp-bind"));
        Client.send(`<iq type="set" id="bind_1"><bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"><resource>${resource}</resource></bind></iq>`);
        await Client.waitFor((text) => text.includes(`id="bind_1"`));
        Client.send(`<iq type="set" id="session_1"><session xmlns="urn:ietf:params:xml:ns:xmpp-session"/></iq>`);
        await Client.waitFor((text) => text.includes(`id="session_1"`));
        Client.send(`<presence><status>${CITY}</status></presence>`);
        return Client;
    }

    send(frame: string): void {
        this.socket.send(frame);
    }

    async waitFor(match: (text: string) => boolean, timeoutMs = 3_000): Promise<void> {
        const Until = performance.now() + timeoutMs;
        while (!this.frames.some((frame) => match(frame.text))) {
            if (performance.now() > Until) throw new Error(`no matching frame in ${timeoutMs} ms; got: ${this.frames.map((f) => f.text.slice(0, 80)).join(" | ")}`);
            await delay(10);
        }
    }

    /** The available presences received from `userId`. */
    presenceFrom(userId: string): Array<{ at: number; text: string }> {
        return this.frames.filter((frame) => frame.text.startsWith("<presence") && frame.text.includes(`from="${userId}@`)
            && !frame.text.includes(`type="unavailable"`));
    }

    close(): void {
        this.socket.close();
    }
}

async function Http(method: string, path: string, userId: string, body?: unknown): Promise<{ status: number; body: any; at: number }> {
    const Response = await fetch(`http://127.0.0.1:${Port}${path}`, {
        method,
        headers: { authorization: `Bearer ${M.auth.SignMetagameJWTForUid(userId)}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const Text = await Response.text();
    return { status: Response.status, body: Text.length > 0 ? JSON.parse(Text) : undefined, at: performance.now() };
}

before(async () => {
    for (const key of ENV_KEYS) SAVED_ENV.set(key, process.env[key]);
    const Keys = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
    });
    process.env.AUTH_SIGNING_PRIVKEY_B64 = Buffer.from(Keys.privateKey).toString("base64");
    process.env.AUTH_SIGNING_PUBKEY_B64 = Buffer.from(Keys.publicKey).toString("base64");
    // The party read asks the P2P module for a player-hosted hunt, which keeps its own MongoDB store; presence does not depend on it.
    process.env.MYSTICPARADOX_P2P_MODULE = "0";
    // The auth module reads the keys when it loads: everything that reaches it is loaded after they are set.
    M = {
        auth: await import("../controllers/auth"),
        party: await import("../routes/party"),
        gateway: await import("./RealtimeGateway"),
        types: await import("./types"),
        outbox: await import("./PartyOutboxDispatcher"),
        persistence: await import("../persistence"),
        support: await import("../persistence/sqlite/testSupport"),
    };
    Realm = M.support.OpenTestRealm("party-presence-smoke");
    M.persistence.UsePersistenceForTest({ repos: Realm.repos, uow: Realm.uow });
    for (const userId of [INVITER, INVITEE, BYSTANDER]) await Realm.repos.launcherAccounts.create(Account(userId));

    const App = express();
    App.use(express.json());
    App.use("/", M.party.partyRouter);
    Server = http.createServer(App);
    Gateway = new M.gateway.RealtimeGateway({
        enabled: true, wsPaths: M.types.REALTIME_WS_PATHS, allowedHosts: [], captureEnabled: false, limits: M.types.DEFAULT_LIMITS
    });
    Gateway.attach(Server);
    await new Promise<void>((resolve) => Server.listen(0, "127.0.0.1", () => resolve()));
    Port = (Server.address() as AddressInfo).port;
});

after(async () => {
    for (const client of Clients) client.close();
    await Gateway?.shutdown();
    await new Promise<void>((resolve) => Server?.close(() => resolve()) ?? resolve());
    M?.persistence.UsePersistenceForTest(undefined);
    await Realm?.cleanup();
    for (const [key, value] of SAVED_ENV) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

test("two players who are not friends form a party: each gets the other's presence, the inviter before the join shows", async () => {
    const Inviter = await ChatClient.signIn(INVITER, M.auth.SignMetagameJWTForUid(INVITER), "V2:Smoke:WIN::A");
    const Invitee = await ChatClient.signIn(INVITEE, M.auth.SignMetagameJWTForUid(INVITEE), "V2:Smoke:WIN::B");
    const Bystander = await ChatClient.signIn(BYSTANDER, M.auth.SignMetagameJWTForUid(BYSTANDER), "V2:Smoke:WIN::C");
    await delay(150);   // each sign-in's presence is handled after its last frame
    assert.equal(Inviter.presenceFrom(INVITEE).length, 0, "not friends, no party: nothing yet");
    assert.equal(Invitee.presenceFrom(INVITER).length, 0);

    assert.equal((await Http("POST", "/party", INVITER, { buildId: "smoke" })).status, 200);
    assert.equal((await Http("PUT", "/party/invite", INVITER, { recipientPlayerId: INVITEE, buildId: "smoke" })).status, 200);
    await delay(50);
    assert.equal(Inviter.presenceFrom(INVITEE).length, 0, "an invite alone shares nothing");
    assert.equal(Invitee.presenceFrom(INVITER).length, 0);

    const Accept = await Http("PUT", `/party/invite/accept/${INVITER}`, INVITEE, { buildId: "smoke" });
    assert.equal(Accept.status, 200);
    await Inviter.waitFor((text) => text.startsWith("<presence") && text.includes(`from="${INVITEE}@`));
    await Invitee.waitFor((text) => text.startsWith("<presence") && text.includes(`from="${INVITER}@`));
    const ToInviter = Inviter.presenceFrom(INVITEE)[0];
    assert.ok(ToInviter.at <= Accept.at, "the inviter had the new member's presence before the accept was answered (stored after)");
    assert.match(ToInviter.text, /In the city/, "the member's own status");
    assert.match(Invitee.presenceFrom(INVITER)[0].text, /In the city/);

    // The inviter's party read now shows the member, whose presence it already has.
    const View = await Http("POST", "/party", INVITER, { buildId: "smoke" });
    assert.deepEqual(View.body.playerStates.map((state: { playerId: string }) => state.playerId).sort(), [INVITEE, INVITER].sort());

    // The party outbox repeats the exchange for the JOIN (for a member who was reconnecting during the accept).
    const Before = Inviter.presenceFrom(INVITEE).length;
    await new M.outbox.PartyOutboxDispatcher().drain();
    await Inviter.waitFor(() => Inviter.presenceFrom(INVITEE).length > Before);
    assert.ok(Inviter.frames.some((frame) => frame.text.includes("party.membership_changed")), "the party event itself still arrives");

    assert.equal(Bystander.presenceFrom(INVITER).length + Bystander.presenceFrom(INVITEE).length, 0, "a third player hears nothing");
});
