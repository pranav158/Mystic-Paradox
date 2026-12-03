import assert from "node:assert/strict";
import test from "node:test";
import { DecideLifetimeRenewal, HUNT_RENEW_STEP_MS, HuntMaxLifetimeMs, LifetimeRenewalInput, RENEW_WHEN_LEFT_MS } from "./sessionLifetime";

// [2026-10-17] A realm server's lifetime follows its lease: a hunt renews 2 hours at a time up to its cap (12 hours by default), a
// hub's capability by the hub capability lifetime, and nothing is written while more than 30 minutes are left.

const HOUR = 60 * 60 * 1000;
const START = Date.parse("2026-10-17T06:00:00.000Z");
const at = (offsetMs: number) => new Date(START + offsetMs).toISOString();

function Hunt(nowOffset: number, sessionEnd: number, capabilityEnd = sessionEnd): LifetimeRenewalInput {
    return { isHub: false, createdAt: at(0), sessionExpiresAt: at(sessionEnd), capabilityExpiresAt: at(capabilityEnd),
        nowMs: START + nowOffset, hubCapabilityTtlMs: 24 * HOUR, huntMaxLifetimeMs: 12 * HOUR };
}

test("a hunt with more than 30 minutes left is not touched", () => {
    assert.equal(DecideLifetimeRenewal(Hunt(0, 2 * HOUR)), undefined);
    assert.equal(DecideLifetimeRenewal(Hunt(2 * HOUR - RENEW_WHEN_LEFT_MS - 1, 2 * HOUR)), undefined);
});

test("a hunt near its end renews the record and the capability by 2 hours from now", () => {
    const now = 2 * HOUR - 10 * 60 * 1000;
    assert.deepEqual(DecideLifetimeRenewal(Hunt(now, 2 * HOUR)),
        { sessionExpiresAt: at(now + HUNT_RENEW_STEP_MS), capabilityExpiresAt: at(now + HUNT_RENEW_STEP_MS) });
    // The capability started shorter than the record: both move to the same end.
    assert.deepEqual(DecideLifetimeRenewal(Hunt(now, 3 * HOUR, 2 * HOUR)),
        { sessionExpiresAt: at(now + HUNT_RENEW_STEP_MS), capabilityExpiresAt: at(now + HUNT_RENEW_STEP_MS) });
});

test("a hunt stops renewing at its cap from the start", () => {
    const now = 11 * HOUR + 40 * 60 * 1000;
    assert.deepEqual(DecideLifetimeRenewal(Hunt(now, 11 * HOUR + 50 * 60 * 1000)),
        { sessionExpiresAt: at(12 * HOUR), capabilityExpiresAt: at(12 * HOUR) }, "the last renewal ends at the cap");
    assert.equal(DecideLifetimeRenewal(Hunt(now, 12 * HOUR)), undefined, "at the cap nothing moves");
});

test("a hub renews its capability by the hub lifetime, never past its record", () => {
    const hub = (now: number, capabilityEnd: number, recordEnd = 7 * 24 * HOUR): LifetimeRenewalInput =>
        ({ ...Hunt(now, recordEnd, capabilityEnd), isHub: true });
    assert.equal(DecideLifetimeRenewal(hub(0, 24 * HOUR)), undefined);
    const now = 24 * HOUR - 5 * 60 * 1000;
    assert.deepEqual(DecideLifetimeRenewal(hub(now, 24 * HOUR)), { capabilityExpiresAt: at(now + 24 * HOUR) });
    assert.deepEqual(DecideLifetimeRenewal(hub(now, 24 * HOUR, 30 * HOUR)), { capabilityExpiresAt: at(30 * HOUR) }, "bounded by the record");
    assert.equal(DecideLifetimeRenewal(hub(now, 24 * HOUR, 24 * HOUR)), undefined, "the record itself has ended");
});

test("unreadable times move nothing", () => {
    assert.equal(DecideLifetimeRenewal({ ...Hunt(0, HOUR), capabilityExpiresAt: "not a date" }), undefined);
    assert.equal(DecideLifetimeRenewal({ ...Hunt(0, HOUR), createdAt: "" }), undefined);
});

test("the hunt cap: 12 hours by default, P2P_HUNT_MAX_LIFETIME_HOURS between 2 and 24", () => {
    assert.equal(HuntMaxLifetimeMs({}), 12 * HOUR);
    assert.equal(HuntMaxLifetimeMs({ P2P_HUNT_MAX_LIFETIME_HOURS: "6" }), 6 * HOUR);
    assert.equal(HuntMaxLifetimeMs({ P2P_HUNT_MAX_LIFETIME_HOURS: "1" }), 12 * HOUR, "below the bounds: the default");
    assert.equal(HuntMaxLifetimeMs({ P2P_HUNT_MAX_LIFETIME_HOURS: "48" }), 12 * HOUR, "above the bounds: the default");
    assert.equal(HuntMaxLifetimeMs({ P2P_HUNT_MAX_LIFETIME_HOURS: "x" }), 12 * HOUR);
});
