/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-10-29] A game server's entitlement grants (serverEntitlementGrants.ts): only a reward row's entitlement with that row's duration,
// a permanent one once, a timed one by adding hours, and a quick repeat of the same timed grant adds nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { CollectRewardEntitlements, HuntPassRewardPathOf, HuntPassRewardRestore, JudgeServerEntitlementGrant, MissingHuntPassRewards,
    ServerEntitlementGrants } from "./serverEntitlementGrants";

const PATHS = [
    {
        progression_id: "season_a",
        premium_gating_entitlement: "season_a_premium",
        free_rewards: [{ entitlements: [] }, { entitlements: [{ duration: 0, entitlement: "ent_cosmetic_free_20" }] }],
        premium_rewards: [{ entitlements: [{ duration: 24, entitlement: "escalation_xp_boost_entitlement" }] },
            { entitlements: [{ duration: 2, entitlement: "escalation_xp_boost_entitlement" }, { duration: 0, entitlement: "bad name!" }] }]
    },
    { progression_id: "no_rewards" }
];

test("the rules are the reward rows' entitlements with their durations; gates and invalid names are not rewards", () => {
    const Rules = CollectRewardEntitlements(PATHS);
    assert.deepEqual([...Rules.keys()].sort(), ["ent_cosmetic_free_20", "escalation_xp_boost_entitlement"]);
    assert.deepEqual([...Rules.get("escalation_xp_boost_entitlement")!].sort((a, b) => a - b), [2, 24]);
});

test("a grant must name a reward entitlement with a duration a reward row gives it", () => {
    const Rules = CollectRewardEntitlements(PATHS);
    assert.deepEqual(JudgeServerEntitlementGrant({ entitlement: "ent_cosmetic_free_20", duration: 0 }, Rules),
        { ok: true, name: "ent_cosmetic_free_20", duration: 0 });
    assert.deepEqual(JudgeServerEntitlementGrant({ entitlement: "ent_cosmetic_free_20" }, Rules), { ok: true, name: "ent_cosmetic_free_20", duration: 0 });
    assert.deepEqual(JudgeServerEntitlementGrant({ entitlement: "escalation_xp_boost_entitlement", duration: 24 }, Rules),
        { ok: true, name: "escalation_xp_boost_entitlement", duration: 24 });
    for (const Sold of ["exchange_slot_2", "ent_boost_vip", "season_a_premium"]) {
        assert.deepEqual(JudgeServerEntitlementGrant({ entitlement: Sold, duration: 0 }, Rules), { ok: false, reason: "not_a_reward" }, Sold);
    }
    assert.deepEqual(JudgeServerEntitlementGrant({ entitlement: "escalation_xp_boost_entitlement", duration: 9999 }, Rules),
        { ok: false, reason: "duration_mismatch" });
    assert.deepEqual(JudgeServerEntitlementGrant({ entitlement: "escalation_xp_boost_entitlement", duration: 0 }, Rules),
        { ok: false, reason: "duration_mismatch" }, "a timed reward cannot be made permanent");
    for (const Body of [undefined, {}, { entitlement: "a b" }, { entitlement: "ent_cosmetic_free_20", duration: -1 }, { entitlement: "ent_cosmetic_free_20", duration: 1.5 }]) {
        assert.deepEqual(JudgeServerEntitlementGrant(Body, Rules), { ok: false, reason: "bad_body" }, JSON.stringify(Body));
    }
});

test("a permanent grant is written once; a timed grant adds its hours and a quick repeat adds nothing", async () => {
    const Calls: string[] = [];
    const Held = new Set<string>();
    const Grants = new ServerEntitlementGrants({
        grantIfMissing: async (userId, name) => {
            Calls.push(`once ${userId} ${name}`);
            const Key = `${userId}/${name}`;
            if (Held.has(Key)) return { granted: false };
            Held.add(Key);
            return { granted: true };
        },
        grantOrExtendTimed: async (userId, name, hours, nowMs) => {
            Calls.push(`timed ${userId} ${name} ${hours}`);
            const Key = `${userId}/${name}`;
            const Kind = Held.has(Key) ? "extend" : "start";
            Held.add(Key);
            return { kind: Kind, duration: hours, activatedDate: new Date(nowMs).toISOString() };
        }
    }, 1_000);
    assert.equal(await Grants.grant("p1", "ent_cosmetic_free_20", 0, 0), "granted");
    assert.equal(await Grants.grant("p1", "ent_cosmetic_free_20", 0, 10), "already_held");
    assert.equal(await Grants.grant("p1", "escalation_xp_boost_entitlement", 24, 100), "granted");
    assert.equal(await Grants.grant("p1", "escalation_xp_boost_entitlement", 24, 500), "repeat_ignored");
    assert.equal(await Grants.grant("p2", "escalation_xp_boost_entitlement", 24, 500), "granted", "another player is not a repeat");
    assert.equal(await Grants.grant("p1", "escalation_xp_boost_entitlement", 2, 600), "extended", "another duration is another reward");
    assert.equal(await Grants.grant("p1", "escalation_xp_boost_entitlement", 24, 1_100), "extended", "past the window it is a new reward");
    assert.deepEqual(Calls.filter((Call) => Call.startsWith("timed p1")), [
        "timed p1 escalation_xp_boost_entitlement 24", "timed p1 escalation_xp_boost_entitlement 2", "timed p1 escalation_xp_boost_entitlement 24"]);
});

const SEASON = {
    progression_id: "season_b",
    premium_gating_entitlement: "season_b_premium",
    free_rewards: [{ entitlements: [] }, { entitlements: [{ duration: 0, entitlement: "ent_free_1" }] }, { entitlements: [] },
        { entitlements: [{ duration: 0, entitlement: "ent_free_3" }] }],
    premium_rewards: [{ entitlements: [] }, { entitlements: [{ duration: 24, entitlement: "escalation_xp_boost_entitlement" }] },
        { entitlements: [{ duration: 0, entitlement: "ent_elite_2" }] }, { entitlements: [] }]
};

test("the restore path keeps a track's permanent reward entitlements by level; a track without any has none", () => {
    const Path = HuntPassRewardPathOf([SEASON, ...PATHS], "season_b")!;
    assert.equal(Path.premiumGate, "season_b_premium");
    assert.deepEqual(Path.free, [[], ["ent_free_1"], [], ["ent_free_3"]]);
    assert.deepEqual(Path.premium, [[], [], ["ent_elite_2"], []], "a timed boost is not restored");
    assert.equal(HuntPassRewardPathOf(PATHS, "no_rewards"), undefined);
    assert.equal(HuntPassRewardPathOf(PATHS, "absent"), undefined);
    assert.deepEqual(MissingHuntPassRewards(Path, { free: 2, premium: 2 }, new Set()), ["ent_free_1"]);
    assert.deepEqual(MissingHuntPassRewards(Path, { free: 3, premium: 3 }, new Set(["ent_free_1"])), ["ent_free_3"]);
    assert.deepEqual(MissingHuntPassRewards(Path, { free: 3, premium: 3 }, new Set(["season_b_premium"])).sort(), ["ent_elite_2", "ent_free_1", "ent_free_3"]);
    assert.deepEqual(MissingHuntPassRewards(Path, { free: 3, premium: 0 }, new Set(["season_b_premium"])).sort(), ["ent_free_1", "ent_free_3"],
        "premium rows follow the premium rank (2026-10-29): a pass bought but not yet claimed restores no Elite reward");
    assert.deepEqual(MissingHuntPassRewards(Path, { free: 0, premium: 2 }, new Set(["season_b_premium"])), ["ent_elite_2"]);
});

test("the restore grants what the confirmed rank earned and is missing, once per window per player", async () => {
    const Path = HuntPassRewardPathOf([SEASON], "season_b")!;
    const Held = new Map<string, Set<string>>([["p1", new Set(["ent_free_1"])], ["p2", new Set()]]);
    let Reads = 0;
    const Restore = new HuntPassRewardRestore({
        confirmedRanks: async (userId) => {
            Reads += 1;
            return userId === "p1" ? { free: 3, premium: 0 } : userId === "p2" ? { free: 0, premium: 0 } : undefined;
        },
        heldNames: async (userId) => new Set(Held.get(userId) ?? []),
        grantIfMissing: async (userId, name) => {
            const Names = Held.get(userId) ?? Held.set(userId, new Set()).get(userId)!;
            if (Names.has(name)) return { granted: false };
            Names.add(name);
            return { granted: true };
        }
    }, 1_000);
    assert.deepEqual(await Restore.restore("p1", Path, 0), ["ent_free_3"]);
    assert.deepEqual(await Restore.restore("p1", Path, 500), [], "inside the window nothing is read");
    assert.equal(Reads, 1);
    Held.get("p1")!.delete("ent_free_3");
    assert.deepEqual(await Restore.restore("p1", Path, 1_000), ["ent_free_3"], "after the window it is checked again");
    assert.deepEqual(await Restore.restore("p2", Path, 0), [], "rank 0 earns nothing");
    assert.deepEqual(await Restore.restore("p3", Path, 0), [], "no track record");
    assert.deepEqual(await Restore.restore("p1", undefined, 5_000), [], "no reward path");
});
