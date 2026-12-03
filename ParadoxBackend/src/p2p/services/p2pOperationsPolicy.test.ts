import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_P2P_OPERATIONS_POLICY, NormalizeP2POperationsPolicyRecord, P2PPolicyFieldsValid,
    RewardRolloutWeakeningCodes } from "./p2pOperationsPolicy";

test("missing operations policy defaults to no emergency stop and Tier 1 grants off", () => {
    assert.equal(DEFAULT_P2P_OPERATIONS_POLICY.p2pEmergencyStop, false);
    assert.deepEqual(DEFAULT_P2P_OPERATIONS_POLICY.rewardRollout,
        { version: 0, tier0ShadowEnabled: true, tier1GrantsEnabled: false });
});

test("central reward rollout normalizes legacy rows and rejects malformed rollout state", () => {
    const legacy = NormalizeP2POperationsPolicyRecord({
        guardEnforcement: "ENFORCE", diagnosticsProfile: "PRODUCTION", version: 1
    });
    assert.deepEqual(legacy.policy.rewardRollout,
        { version: 0, tier0ShadowEnabled: true, tier1GrantsEnabled: false });

    const malformed = NormalizeP2POperationsPolicyRecord({
        guardEnforcement: "ENFORCE", diagnosticsProfile: "PRODUCTION", version: 1,
        rewardRollout: { version: -1, tier0ShadowEnabled: true, tier1GrantsEnabled: "yes" }
    });
    assert.equal(malformed.malformed, true);
    assert.deepEqual(malformed.policy.rewardRollout,
        { version: 0, tier0ShadowEnabled: true, tier1GrantsEnabled: false });
});

test("a malformed module field fails the shared Guard and diagnostics fields closed", () => {
    const record = {
        guardEnforcement: "OBSERVE", diagnosticsProfile: "PRODUCTION", version: 1,
        rewardRollout: { version: 1, tier0ShadowEnabled: true, tier1GrantsEnabled: "yes" }
    };
    assert.equal(P2PPolicyFieldsValid(record), false);
    assert.equal(NormalizeP2POperationsPolicyRecord(record).policy.guardEnforcement, "ENFORCE");
});

test("legacy operations rows default the P2P emergency stop to disabled", () => {
    const legacy = NormalizeP2POperationsPolicyRecord({
        guardEnforcement: "ENFORCE", diagnosticsProfile: "PRODUCTION", version: 1
    });
    assert.equal(legacy.malformed, false);
    assert.equal(legacy.policy.p2pEmergencyStop, false);
});

test("P2P emergency stop normalizes booleans and fails closed on malformed values", () => {
    const stopped = NormalizeP2POperationsPolicyRecord({
        guardEnforcement: "ENFORCE", diagnosticsProfile: "PRODUCTION", version: 1,
        p2pEmergencyStop: true
    });
    assert.equal(stopped.malformed, false);
    assert.equal(stopped.policy.p2pEmergencyStop, true);

    const malformed = NormalizeP2POperationsPolicyRecord({
        guardEnforcement: "ENFORCE", diagnosticsProfile: "PRODUCTION", version: 1,
        p2pEmergencyStop: "false"
    });
    assert.equal(malformed.malformed, true);
    assert.equal(malformed.policy.p2pEmergencyStop, true);
});

test("co-op transport: ICE by default and for malformed rows, the experimental Steam transport only when set", () => {
    assert.equal(DEFAULT_P2P_OPERATIONS_POLICY.coopTransport, "ICE");
    const base = { guardEnforcement: "ENFORCE", diagnosticsProfile: "PRODUCTION", version: 1 };
    assert.equal(NormalizeP2POperationsPolicyRecord(base).policy.coopTransport, "ICE");
    const steam = NormalizeP2POperationsPolicyRecord({ ...base, coopTransport: "STEAM_EXPERIMENTAL" });
    assert.equal(steam.malformed, false);
    assert.equal(steam.policy.coopTransport, "STEAM_EXPERIMENTAL");
    assert.equal(P2PPolicyFieldsValid({ ...base, coopTransport: "steam" }), false);
    const malformed = NormalizeP2POperationsPolicyRecord({ ...base, coopTransport: "steam" });
    assert.equal(malformed.malformed, true);
    assert.equal(malformed.policy.coopTransport, "ICE");
});

test("enabling central Tier 1 grants is a break-glass weakening", () => {
    const before = { ...DEFAULT_P2P_OPERATIONS_POLICY, version: 4 };
    assert.deepEqual(RewardRolloutWeakeningCodes(before,
        { version: 1, tier0ShadowEnabled: true, tier1GrantsEnabled: true }), ["TIER1_REWARD_GRANTS_ENABLE"]);
    assert.deepEqual(RewardRolloutWeakeningCodes(before,
        { version: 1, tier0ShadowEnabled: false, tier1GrantsEnabled: false }), []);
});

test("module fallbacks are staff warnings: the emergency stop, the rollout and the transport", () => {
    const base = { guardEnforcement: "OBSERVE", diagnosticsProfile: "PRODUCTION", version: 1 };
    const warnings: Array<{ field: string; problem: string; usingInstead: string }> = [];
    const normalized = NormalizeP2POperationsPolicyRecord({
        ...base, p2pEmergencyStop: "false", rewardRollout: { version: 1, tier0ShadowEnabled: true, tier1GrantsEnabled: "yes" },
        coopTransport: "steam"
    }, Date.now(), warnings);
    assert.equal(normalized.policy.p2pEmergencyStop, true, "a damaged stop fails closed");
    // A malformed module field also fails the shared Guard and diagnostics fields closed (listed first), said only where that changes the
    // stored value: OBSERVE becomes ENFORCE; the stored PRODUCTION diagnostics stay as they are, so no diagnostics warning.
    assert.deepEqual(warnings.slice(0, 1).map((warning) => warning.field), ["guardEnforcement"]);
    assert.equal(warnings.some((warning) => warning.field === "diagnosticsProfile"), false);
    const moduleOnly = warnings.slice(1);
    assert.deepEqual(moduleOnly.map((warning) => warning.field), ["p2pEmergencyStop", "rewardRollout", "coopTransport"]);
    assert.equal(moduleOnly[0]!.usingInstead, "on (player-hosted hunts stopped)");
    assert.equal(moduleOnly[2]!.problem, 'unknown value "steam"');
    assert.equal(moduleOnly[2]!.usingInstead, "ICE");

    const clean: Array<{ field: string; problem: string; usingInstead: string }> = [];
    NormalizeP2POperationsPolicyRecord(base, Date.now(), clean);
    assert.deepEqual(clean, [], "absent module fields are not warnings");
});
