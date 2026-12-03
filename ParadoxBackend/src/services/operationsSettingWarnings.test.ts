import assert from "node:assert/strict";
import test from "node:test";
import {
    MergeSettingWarnings,
    NoteSettingWarning,
    NormalizeOperationsPolicyRecord,
    ResetSettingWarningLogForTest,
    SettingWarning
} from "./operationsPolicy";

const BASE = { guardEnforcement: "OBSERVE", diagnosticsProfile: "PRODUCTION", version: 3 };

function WarningsOf(record: Record<string, unknown>): SettingWarning[] {
    const warnings: SettingWarning[] = [];
    NormalizeOperationsPolicyRecord({ ...BASE, ...record }, Date.now(), true, warnings);
    return warnings;
}

test("a malformed Guard or diagnostics field warns about the value the policy then reads", () => {
    const warnings = WarningsOf({ guardEnforcement: "MAYBE", diagnosticsProfile: undefined });
    assert.deepEqual(warnings, [
        { field: "guardEnforcement", problem: 'unknown value "MAYBE"', usingInstead: "ENFORCE" },
        { field: "diagnosticsProfile", problem: "missing", usingInstead: "PRODUCTION diagnostics" }
    ]);
});

test("each distinct field and problem is logged once per process", () => {
    ResetSettingWarningLogForTest();
    const lines: string[] = [];
    const sink = { warn: (message: string) => { lines.push(message); } };
    const warning = { field: "testOnlyField", problem: "not true or false", usingInstead: "off" };
    NoteSettingWarning(undefined, warning, sink);
    NoteSettingWarning(undefined, warning, sink);
    NoteSettingWarning(undefined, { ...warning, problem: "missing" }, sink);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], "[OperationsPolicy] stored setting testOnlyField: not true or false; using off until it is saved again");
});
