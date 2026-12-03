/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { LANTERN_QUEST_RULES, QUEST_STATUS_REDEEMED, RedeemLanternQuests } from "./lanternQuests";

const Pangar = LANTERN_QUEST_RULES.find((rule) => rule.node === "Lantern.Pangar")!;
const Drask = LANTERN_QUEST_RULES.find((rule) => rule.node === "Lantern.Drask")!;

function CharacterWith(series: Record<string, unknown>): string {
    const Data: Record<string, string> = { PlayerAccountProgressStep: "Ramsgate" };
    for (const [Key, Value] of Object.entries(series)) Data[Key] = JSON.stringify(Value);
    return JSON.stringify(Data);
}

function QuestStatus(data: string, seriesKey: string, questKey: string): unknown {
    return JSON.parse(JSON.parse(data)[seriesKey])[questKey]?.Status;
}

test("an unlocked lantern node shows its quest Redeemed when the save holds it as Unavailable", () => {
    const Data = CharacterWith({
        [Pangar.seriesKey]: { ID: "CR19_SERIES_3_MID_PROGRESSION", [Pangar.questKey]: { Status: 0, Extra: 1 }, [Drask.questKey]: { Status: 0 } },
    });
    const Result = RedeemLanternQuests(Data, { "Lantern.Pangar": { node_status: 2 }, "Lantern.Drask": { node_status: 1 } });
    assert.deepEqual(Result.redeemed, ["CR19_S3_Q1E_Pangar_Lantern"]);
    assert.equal(QuestStatus(Result.data, Pangar.seriesKey, Pangar.questKey), QUEST_STATUS_REDEEMED);
    // Only the status changes; the rest of the entry and the series stay.
    assert.equal(JSON.parse(JSON.parse(Result.data)[Pangar.seriesKey])[Pangar.questKey].Extra, 1);
    assert.equal(JSON.parse(JSON.parse(Result.data)[Pangar.seriesKey]).ID, "CR19_SERIES_3_MID_PROGRESSION");
    // A node that is only claimable (status 1) does not count.
    assert.equal(QuestStatus(Result.data, Drask.seriesKey, Drask.questKey), 0);
    assert.equal(JSON.parse(Result.data).PlayerAccountProgressStep, "Ramsgate");
});

test("nothing changes without the node, without the series or quest entry, or when it is already Redeemed", () => {
    const Held = CharacterWith({ [Pangar.seriesKey]: { ID: "CR19_SERIES_3_MID_PROGRESSION", [Pangar.questKey]: { Status: 0 } } });
    assert.equal(RedeemLanternQuests(Held, { "Lantern.Pangar": { node_status: 0 } }).data, Held);
    assert.equal(RedeemLanternQuests(Held, {}).data, Held);

    const NoSeries = CharacterWith({});
    assert.equal(RedeemLanternQuests(NoSeries, { "Lantern.Pangar": { node_status: 2 } }).data, NoSeries);

    const NoEntry = CharacterWith({ [Pangar.seriesKey]: { ID: "CR19_SERIES_3_MID_PROGRESSION" } });
    assert.equal(RedeemLanternQuests(NoEntry, { "Lantern.Pangar": { node_status: 2 } }).data, NoEntry);

    const Done = CharacterWith({ [Pangar.seriesKey]: { ID: "CR19_SERIES_3_MID_PROGRESSION", [Pangar.questKey]: { Status: 3 } } });
    const Result = RedeemLanternQuests(Done, { "Lantern.Pangar": { node_status: 2 } });
    assert.equal(Result.data, Done);
    assert.deepEqual(Result.redeemed, []);
});

test("a map keyed by another name is matched by node_id, and broken data is returned unchanged", () => {
    const Data = CharacterWith({ [Pangar.seriesKey]: { ID: "CR19_SERIES_3_MID_PROGRESSION", [Pangar.questKey]: { Status: 4 } } });
    const Result = RedeemLanternQuests(Data, { other: { node_id: "Lantern.Pangar", node_status: 2 } });
    assert.deepEqual(Result.redeemed, ["CR19_S3_Q1E_Pangar_Lantern"]);

    assert.equal(RedeemLanternQuests("not json", { "Lantern.Pangar": { node_status: 2 } }).data, "not json");
    const BadSeries = JSON.stringify({ [Pangar.seriesKey]: "{broken" });
    assert.equal(RedeemLanternQuests(BadSeries, { "Lantern.Pangar": { node_status: 2 } }).data, BadSeries);
});

test("every rule names a distinct node and a 32-digit quest key in a CR19 series", () => {
    assert.equal(new Set(LANTERN_QUEST_RULES.map((rule) => rule.node)).size, LANTERN_QUEST_RULES.length);
    for (const Rule of LANTERN_QUEST_RULES) {
        assert.match(Rule.questKey, /^[0-9A-F]{32}$/);
        assert.match(Rule.seriesKey, /^SERIE_cr19_series_[1-5]_[a-z_]+$/);
    }
});
