import assert from "node:assert/strict";
import test from "node:test";
import { P2PHuntParticipantRecord, P2PHuntSessionRecord } from "../persistence";
import { PlayerHostRuntimeAuthData } from "./hostCapabilities";
import { P2PInventoryTransactionDenialReason } from "./p2pInventoryTransactions";

const auth: PlayerHostRuntimeAuthData = {
    userId: "account-a", IsGameserver: false, IsPlayerHostRuntime: true,
    p2pSessionId: "session-a", p2pGeneration: 4, RuntimeRosterAccountIds: ["account-a"]
};
const hunt: P2PHuntSessionRecord = {
    sessionId: "session-a", generation: 4, state: "RUNNING", stateVersion: 9,
    partyId: "party-a", partyRevision: 1, huntDefinitionId: "IslandA", build: 1,
    bridgeProtocol: 1, virtualPort: 1234, hostAccountId: "account-a", hostSteamId: "steam-a",
    bridgeInstanceId: "bridge-a", createdAt: "2026-09-29T00:00:00.000Z", expiresAt: "2026-09-29T01:00:00.000Z", roster: [
        { accountId: "account-a", steamId: "steam-a", candidateId: "candidate-a", reconnectEpoch: 0, admissionState: "ADMITTED" }
    ],
    frozenLoadouts: [{ accountId: "account-a", characterId: "character-a", loadoutRevision: 1,
        activeIndex: 0, characterUpdateVersion: 1, characterDataDigest: "d", digest: "d" }]
};
const normalTransaction = {
    characterId: "character-a", transactionId: "native-loot-1",
    addInstancedItems: [{ catalogId: "PART_SAMPLE", instanceId: "part-instance" }],
    addStackedItems: [{ catalogId: "PART_STACK", quantity: 2 }],
    removeInstancedItems: [{ catalogId: "OLD_PART", instanceId: "old-instance" }],
    removeStackedItems: [{ catalogId: "OLD_STACK", quantity: 1 }],
    saveInstancedItems: [{ catalogId: "WEAPON", instanceId: "weapon-instance", itemData: "{}" }]
};

test("P2P native inventory requests bind runtime, running generation, admitted account, and frozen character", () => {
    assert.equal(P2PInventoryTransactionDenialReason({ ...auth, IsGameserver: true } as any, hunt, normalTransaction), "PLAYER_HOST_AUTH_REQUIRED");
    assert.equal(P2PInventoryTransactionDenialReason(auth, { ...hunt, generation: 3 }, normalTransaction), "HUNT_NOT_RUNNING");
    assert.equal(P2PInventoryTransactionDenialReason(auth, { ...hunt, state: "COMPLETED" }, normalTransaction), "HUNT_NOT_RUNNING");
    assert.equal(P2PInventoryTransactionDenialReason(auth, { ...hunt, roster: [{ ...hunt.roster[0], admissionState: "PENDING" }] }, normalTransaction), "PARTICIPANT_NOT_ADMITTED");
    assert.equal(P2PInventoryTransactionDenialReason(auth, hunt, { ...normalTransaction, characterId: "other-character" }), "CHARACTER_MISMATCH");
    assert.equal(P2PInventoryTransactionDenialReason(auth, hunt, { ...normalTransaction, accountId: "account-b" }), "ACCOUNT_MISMATCH");
    assert.equal(P2PInventoryTransactionDenialReason(auth, hunt, normalTransaction), undefined);
});

test("a drained hunt's native loot still saves for its admitted member; a fenced hunt's does not (2026-10-15)", () => {
    assert.equal(P2PInventoryTransactionDenialReason(auth, { ...hunt, state: "DRAINING" }, normalTransaction), undefined);
    assert.equal(P2PInventoryTransactionDenialReason(auth, { ...hunt, state: "FENCED" }, normalTransaction), "HUNT_NOT_RUNNING");
});

test("a hunt whose lease was missed after RUNNING still saves its member's loot; one that never ran does not (2026-10-17)", () => {
    assert.equal(P2PInventoryTransactionDenialReason(auth, { ...hunt, state: "SUSPECT", preSuspectState: "RUNNING" } as any, normalTransaction),
        undefined);
    assert.equal(P2PInventoryTransactionDenialReason(auth, { ...hunt, state: "SUSPECT", preSuspectState: "ADMITTING" } as any, normalTransaction),
        "HUNT_NOT_RUNNING");
    assert.equal(P2PInventoryTransactionDenialReason(auth, { ...hunt, state: "SUSPECT", preSuspectState: "RUNNING", generation: 3 } as any,
        normalTransaction), "HUNT_NOT_RUNNING", "a recovery's new generation fences the old server");
});

test("P2P native inventory requests preserve normal bundled transaction fields", () => {
    assert.equal(P2PInventoryTransactionDenialReason(auth, hunt, normalTransaction), undefined);
    assert.equal(P2PInventoryTransactionDenialReason(auth, hunt, { characterId: "character-a", transactionId: "save-only" }), undefined);
});

// [2026-10-14 realms S4] A realm hub (SteamDocs/PARADOX_REALMS_HUB_DESIGN_2026_10_13.md section 7.3): RUNNING, the account
// present in the hub (the host counts), and no frozen character. What a transaction may grant is hostGrantPolicy.ts's call.
const hub = (overrides: Partial<P2PHuntSessionRecord> = {}): P2PHuntSessionRecord => ({
    ...hunt, sessionKind: "REALM_HUB", hubKind: "RAMSGATE", realmId: "realm-a", roster: [], ...overrides
});
const member: PlayerHostRuntimeAuthData = { ...auth, userId: "account-b", RuntimeRosterAccountIds: ["account-a", "account-b"] };
const present = { presentAccountIds: ["account-b"] };
const hubLoot = { characterId: "character-not-frozen", transactionId: "hub-loot-1",
    addStackedItems: [{ catalogId: "BREAK_LERAWR_HIDE", quantity: 4 }] };

test("a realm hub transaction needs a running hub, an account present in it and no frozen character", () => {
    // The host is always in its own hub, and the character is not the frozen one: nothing is compared with a roster.
    assert.equal(P2PInventoryTransactionDenialReason(auth, hub(), hubLoot, { presentAccountIds: [] }), undefined);
    assert.equal(P2PInventoryTransactionDenialReason(member, hub(), hubLoot, present), undefined);
    assert.equal(P2PInventoryTransactionDenialReason(member, hub(), { ...hubLoot, accountId: "account-b" }, present), undefined);
    assert.equal(P2PInventoryTransactionDenialReason(member, hub(), { ...hubLoot, accountId: "account-c" }, present), "ACCOUNT_MISMATCH");
    assert.equal(P2PInventoryTransactionDenialReason(member, hub(), hubLoot, { presentAccountIds: [] }), "PARTICIPANT_NOT_ADMITTED");
    assert.equal(P2PInventoryTransactionDenialReason(member, hub(), hubLoot), "PARTICIPANT_NOT_ADMITTED", "no presence view: only the host");
    assert.equal(P2PInventoryTransactionDenialReason(member, hub({ state: "SUSPECT" }), hubLoot, present), "HUNT_NOT_RUNNING",
        "SUSPECT before the hub ran");
    // [2026-10-17] A missed lease after RUNNING keeps the saves going, as the other host writes already did.
    assert.equal(P2PInventoryTransactionDenialReason(member, hub({ state: "SUSPECT", preSuspectState: "RUNNING" } as any), hubLoot, present),
        undefined);
    assert.equal(P2PInventoryTransactionDenialReason(member, hub({ generation: 3 }), hubLoot, present), "HUNT_NOT_RUNNING");
    assert.equal(P2PInventoryTransactionDenialReason({ ...member, IsGameserver: true } as any, hub(), hubLoot, present), "PLAYER_HOST_AUTH_REQUIRED");
});

test("a Training hub's save passes this check; its grants and spends are refused by the grant rule (hostGrantPolicy), not here", () => {
    const training = hub({ hubKind: "TRAINING" });
    assert.equal(P2PInventoryTransactionDenialReason(member, training, { characterId: "character-b", transactionId: "save-only" }, present), undefined);
});

// [2026-10-30] A hunt member whose link dropped keeps its loot of the hunt's end for a minute from the drop, the same grace a hub's
// departed member has. A member never admitted, a member removed by a realm kick or ban, and one dropped over a minute ago are refused.
test("a hunt member whose link dropped keeps its loot for a minute from the drop; never admitted or removed is refused (2026-10-30)", () => {
    const now = Date.parse("2026-10-30T12:00:00.000Z");
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const member = (accountId: string, overrides: Partial<P2PHuntParticipantRecord>): P2PHuntParticipantRecord => ({
        accountId, steamId: `steam-${accountId}`, candidateId: `candidate-${accountId}`, reconnectEpoch: 0, admissionState: "LOST", ...overrides
    });
    const frozen = (accountId: string) => ({ accountId, characterId: `character-${accountId}`, loadoutRevision: 1, activeIndex: 0,
        characterUpdateVersion: 1, characterDataDigest: "d", digest: "d" });
    const withRoster: P2PHuntSessionRecord = {
        ...hunt,
        roster: [
            ...hunt.roster,
            member("dropped", { disconnectedAt: ago(30_000) }),
            member("dropped-late", { disconnectedAt: ago(61_000) }),
            member("never", { admissionState: "ISSUED", disconnectedAt: ago(30_000) }),
            member("removed", { disconnectedAt: ago(30_000), removedAt: ago(30_000) })
        ],
        frozenLoadouts: [...(hunt.frozenLoadouts ?? []), ...["dropped", "dropped-late", "never", "removed"].map(frozen)]
    };
    const loot = { characterId: "character-dropped", transactionId: "native-loot-dropped" };
    const as = (userId: string): PlayerHostRuntimeAuthData => ({ ...auth, userId, RuntimeRosterAccountIds: ["account-a", userId] });

    assert.equal(P2PInventoryTransactionDenialReason(as("dropped"), withRoster, loot, undefined, now), undefined, "dropped 30 s ago");
    assert.equal(P2PInventoryTransactionDenialReason(as("dropped"), withRoster, { ...loot, accountId: "dropped" }, undefined, now), undefined);
    assert.equal(P2PInventoryTransactionDenialReason(as("dropped-late"), withRoster,
        { ...loot, characterId: "character-dropped-late" }, undefined, now), "PARTICIPANT_NOT_ADMITTED", "dropped 61 s ago");
    assert.equal(P2PInventoryTransactionDenialReason(as("never"), withRoster,
        { ...loot, characterId: "character-never" }, undefined, now), "PARTICIPANT_NOT_ADMITTED", "never admitted");
    assert.equal(P2PInventoryTransactionDenialReason(as("removed"), withRoster,
        { ...loot, characterId: "character-removed" }, undefined, now), "PARTICIPANT_NOT_ADMITTED", "removed by a kick, within the grace");
    assert.equal(P2PInventoryTransactionDenialReason(as("account-a"), withRoster,
        { characterId: "character-a", transactionId: "host-loot" }, undefined, now), undefined, "the host's own loot is unchanged");
});
