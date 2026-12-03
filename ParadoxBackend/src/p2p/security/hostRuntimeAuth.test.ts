import assert from "node:assert/strict";
import crypto from "node:crypto";
import test, { after, before } from "node:test";
import { UsePersistenceForTest } from "../../persistence";
import { P2PHostCapabilityRecord, P2PHuntParticipantRecord, P2PHuntSessionRecord } from "../persistence";
import { CreateHubKit, FRIEND, HOST, InstallHubTestEnvironment, MEMBER, RunningHub, STRANGER, StartRunningHub } from "../realm/realmHubTestKit";
import { GenerateHostCapabilitySecret } from "./hostCapabilities";
import { DeriveIcePeerId } from "./transportPeerIds";

// [2026-10-17] A host runtime request that names no player (no bearer token, no account in its route or in the well-known body)
// resolves to the host's own account. Reads keep doing so, and so do the two matchmaking calls the game makes without a player;
// any other write is refused, so it can never land on the host's account by accident.
// hostRuntimeAuth.ts loads the Metagame signing keys when it is imported, so it is imported after the throwaway keys are set.

type HostRuntimeAuthModule = typeof import("./hostRuntimeAuth");
let Auth: HostRuntimeAuthModule;
let restoreEnvironment: () => void;
const SIGNING_KEYS = ["AUTH_SIGNING_PRIVKEY_B64", "AUTH_SIGNING_PUBKEY_B64"] as const;
const SavedKeys = new Map<string, string | undefined>();

before(async () => {
    for (const key of SIGNING_KEYS) SavedKeys.set(key, process.env[key]);
    const Keys = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" }
    });
    process.env.AUTH_SIGNING_PRIVKEY_B64 = Buffer.from(Keys.privateKey).toString("base64");
    process.env.AUTH_SIGNING_PUBKEY_B64 = Buffer.from(Keys.publicKey).toString("base64");
    restoreEnvironment = InstallHubTestEnvironment();
    // The launcher-account eligibility check reads the core repositories: no account row = not a launcher account = eligible.
    UsePersistenceForTest({ repos: { launcherAccounts: { findByUserId: async () => undefined } } as any, uow: undefined as any });
    Auth = await import("./hostRuntimeAuth");
});
after(() => {
    UsePersistenceForTest(undefined);
    restoreEnvironment();
    for (const [key, value] of SavedKeys) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

test("reads and the two no-player matchmaking calls may name no player; every other write must", () => {
    const call = (method: string, originalUrl: string) => Auth.IsReadOrNoPlayerMatchmakingCall({ method, originalUrl });
    assert.equal(call("GET", "/gauntlet/progression/ESC_SEASON_1"), true);
    assert.equal(call("HEAD", "/mailbox/eventstats"), true);
    assert.equal(call("POST", "/mm2/key/consume"), true);
    assert.equal(call("POST", "/mm2/candidate/player/alive?x=1"), true);
    assert.equal(call("POST", "/inventory"), false);
    assert.equal(call("PUT", "/cooldown/batch"), false);
    assert.equal(call("POST", "/character"), false);
    assert.equal(call("DELETE", "/mm2/key/consume"), false, "only the POST");
    assert.equal(call("POST", "/mm2/key/consume/other"), false);
    // [2026-10-18] The Gauntlet report names its players in the body; the route authorizes each.
    assert.equal(call("PUT", "/gauntlet/process_run"), true);
    assert.equal(call("POST", "/gauntlet/process_run"), false, "only the PUT");
    // [2026-10-23] The Trials report names its party in the body; the route authorizes each. The boards and the entries are not writes
    // of a player's state but stay player requests.
    assert.equal(call("POST", "/__origin/leaderboards-prod.steelyard.ca/trials/leaderboards"), true);
    assert.equal(call("POST", "/trials/leaderboards/solo/individual"), false);
    assert.equal(call("PUT", "/trials/leaderboards"), false, "only the POST");
});

interface FakeResponse { statusCode?: number; body?: any; sent: boolean; locals: Record<string, unknown> }

/** The middleware on a fake request from a hosting runtime (its capability), without a bearer token or any account in route or body. */
async function RunAuthWithSecret(capabilitySecret: string, method: string, path: string, body: unknown = {}):
    Promise<{ handled: boolean; next: boolean; res: FakeResponse; req: any }> {
    const res: FakeResponse = { sent: false, locals: {} };
    const response: any = {
        locals: res.locals,
        status(code: number) { res.statusCode = code; return response; },
        json(payload: unknown) { res.body = payload; res.sent = true; return response; },
        send() { res.sent = true; return response; }
    };
    const req: any = { method, path, originalUrl: path, headers: { "x-mystic-host-capability": capabilitySecret }, params: {}, body };
    let nextCalled = false;
    const handled = await Auth.AuthenticateHostRuntimeRequest(req, response, () => { nextCalled = true; });
    return { handled, next: nextCalled, res, req };
}

/** The middleware on a fake request from a hub's runtime. */
async function RunAuth(hub: RunningHub, method: string, path: string, body: unknown = {}):
    Promise<{ handled: boolean; next: boolean; res: FakeResponse; req: any }> {
    return RunAuthWithSecret(hub.capabilitySecret, method, path, body);
}

test("a hub runtime's write that names no player is refused with 403; its reads and matchmaking calls pass as the host", async () => {
    const kit = CreateHubKit();
    try {
        const hub = await StartRunningHub(kit, { hubKind: "RAMSGATE" });

        const write = await RunAuth(hub, "POST", "/inventory", { characterId: "character-x", transactionId: "t-1" });
        assert.equal(write.handled, true);
        assert.equal(write.next, false, "never reaches the route");
        assert.equal(write.res.statusCode, 403);
        assert.equal(write.res.body?.error?.code, "P2P_HOST_WRITE_NEEDS_PLAYER");

        const read = await RunAuth(hub, "GET", "/gauntlet/config");
        assert.equal(read.next, true);
        assert.equal(read.req.AuthData?.userId, HOST, "a read that names no player resolves to the host");

        const consume = await RunAuth(hub, "POST", "/mm2/key/consume");
        assert.equal(consume.next, true, "the matchmaking key consume names no player and passes");

        // A write that names its player in the body (the well-known inventory body) is not affected.
        const named = await RunAuth(hub, "POST", "/inventory", { accountId: HOST, characterId: "c", transactionId: "t-2" });
        assert.equal(named.next, true);
    } finally {
        kit.dispose();
    }
});

// [2026-10-30] A hunt's runtime gate serves a member whose link dropped for the minute from the drop, as a hub's departed member is. A member
// never admitted, and a member removed by a realm kick or ban, is refused with 403 and never reaches the route.
test("a hunt's runtime keeps acting for a member whose link dropped a minute ago; never admitted or removed members are refused (2026-10-30)", async () => {
    const REMOVED = "removed-account-0001";
    const kit = CreateHubKit();
    try {
        const { secret, digest } = GenerateHostCapabilitySecret();
        const now = Date.now();
        const ago = (ms: number) => new Date(now - ms).toISOString();
        const row = (accountId: string, admissionState: P2PHuntParticipantRecord["admissionState"], extra: Partial<P2PHuntParticipantRecord> = {}):
            P2PHuntParticipantRecord => ({ accountId, steamId: DeriveIcePeerId(accountId), candidateId: `candidate-${accountId}`,
                reconnectEpoch: 0, admissionState, ...extra });
        const capability: P2PHostCapabilityRecord = {
            capabilityId: "cap-hunt-gate-1", secretDigest: digest, sessionId: "hunt-gate-1", generation: 2, hostAccountId: HOST,
            hostSteamId: DeriveIcePeerId(HOST), bridgeInstanceId: "bridge-hunt-gate-1", scopes: ["GAME_SERVER_RUNTIME"],
            issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 3_600_000).toISOString(), lastSequence: 0
        };
        await kit.hunts.createHostCapability(capability);
        const hunt: P2PHuntSessionRecord = {
            sessionId: "hunt-gate-1", generation: 2, state: "RUNNING", stateVersion: 3, partyId: "party-hunt-gate", partyRevision: 1,
            huntDefinitionId: "IslandA", build: 1, bridgeProtocol: 1, virtualPort: 1, hostAccountId: HOST,
            hostSteamId: DeriveIcePeerId(HOST), bridgeInstanceId: "bridge-hunt-gate-1", createdAt: new Date(now).toISOString(),
            expiresAt: new Date(now + 3_600_000).toISOString(),
            roster: [
                row(HOST, "ADMITTED"),
                row(MEMBER, "LOST", { disconnectedAt: ago(30_000) }),
                row(FRIEND, "LOST", { disconnectedAt: ago(61_000) }),
                row(STRANGER, "ISSUED", { disconnectedAt: ago(30_000) }),
                row(REMOVED, "LOST", { disconnectedAt: ago(30_000), removedAt: ago(30_000) })
            ]
        };
        kit.hunts.hunts.set(hunt.sessionId, hunt);

        const dropped = await RunAuthWithSecret(secret, "POST", "/inventory",
            { accountId: MEMBER, characterId: "character-member", transactionId: "gate-dropped" });
        assert.equal(dropped.handled, true);
        assert.equal(dropped.next, true, "a member dropped 30 s ago passes the gate");
        assert.equal(dropped.req.AuthData?.userId, MEMBER, "its writes act for it");

        for (const account of [FRIEND, STRANGER, REMOVED]) {
            const refused = await RunAuthWithSecret(secret, "POST", "/inventory",
                { accountId: account, characterId: "character-x", transactionId: `gate-${account}` });
            assert.equal(refused.next, false, `${account} never reaches the route`);
            assert.equal(refused.res.statusCode, 403, account);
        }
    } finally {
        kit.dispose();
    }
});
