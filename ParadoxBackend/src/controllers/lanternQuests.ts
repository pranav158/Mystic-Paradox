/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-11-08] Behemoth lanterns and their legacy quest requirement.
//
// In 1.14.7 a behemoth lantern (Pangar's Shine and the others below) is crafted at the Aethersmith once two things hold: its
// Slayer's Path node is unlocked (crafting_unlock_criteria, e.g. MCROLLIN_LANTERN_UNLOCKED -> node Lantern.Pangar) AND an older
// story side quest is Redeemed (the catalog row's RequireQuestStatuses, e.g. CR19_S3_Q1E_Pangar_Lantern "Cold Light"). That
// story chain does not start under the newer progression the game runs, so the quest can never be done. A character whose
// save holds no entry for the quest can still craft the lantern; a character whose save holds the quest as not Redeemed
// (an entry with Status 0 left in the series) sees "Requires completing 'Cold Light' quest" and cannot craft or equip it,
// although the node is unlocked.
//
// So when the node is Unlocked (status 2) and the save holds the quest's entry with any other status, the answer to the
// game shows that quest as Redeemed. Only that entry changes; a save without the entry is left as it is, and nothing is
// written back here (the game saves the character itself).

/** EQuestStatus::Redeemed in 1.14.7 (Unavailable 0, Accepted 1, Redeemable 2, Redeemed 3, Available 4, Invalid 5). */
export const QUEST_STATUS_REDEEMED = 3;
/** EPlayerJourneyNodeStatus::Unlocked (Locked 0, LockedButClaimable 1, Unlocked 2). */
export const JOURNEY_NODE_UNLOCKED = 2;

export interface LanternQuestRule {
    /** The Slayer's Path node that unlocks crafting the lantern. */
    node: string;
    /** The lantern's catalog id (for logs). */
    lantern: string;
    /** The quest the lantern's catalog row requires as Redeemed. */
    questId: string;
    /** The character data key of the quest's series: SERIE_ + the series id in lower case. */
    seriesKey: string;
    /** The quest's key inside the series: its TrackingID without dashes. */
    questKey: string;
}

// From the 1.14.7 lantern_gameplay_catalog (RequireQuestStatuses, CraftingUnlockCriteria), activity_unlock_criteria and the
// quest series assets (TrackingID). Shrike's lantern (LT_MOONFACE) needs only its node.
export const LANTERN_QUEST_RULES: readonly LanternQuestRule[] = [
    { node: "Lantern.Skarn", lantern: "LT_ROCK", questId: "CR19_S1_Q3_GatheringSupplies",
        seriesKey: "SERIE_cr19_series_1_ftue", questKey: "4E2ADFDB4918C5470EDAEC8A56671A96" },
    { node: "Lantern.Embermane", lantern: "LT_LERAWR", questId: "CR19_S2_Q1D_EmbermaneLantern",
        seriesKey: "SERIE_cr19_series_2_post_ftue", questKey: "E0F7912048C418897CBFCCB677FEE1A1" },
    { node: "Lantern.Pangar", lantern: "LT_MCROLLIN", questId: "CR19_S3_Q1E_Pangar_Lantern",
        seriesKey: "SERIE_cr19_series_3_mid_progression", questKey: "52F3190F44CA5FD57AA0CA878BDD511D" },
    { node: "Lantern.Drask", lantern: "LT_FULGAR", questId: "CR19_S3_Q1E2_Drask_Lantern",
        seriesKey: "SERIE_cr19_series_3_mid_progression", questKey: "98390D2B43139A2ADFE01E968D6E4CB6" },
    { node: "Lantern.Koshai", lantern: "LT_PAPER", questId: "CR19_S5_Q1B_Koshai_Lantern",
        seriesKey: "SERIE_cr19_series_4_hard_progression", questKey: "B35D2C794D7E35D5FCEF57AA9096260D" },
];

function NodeStatus(nodes: unknown, nodeId: string): number | undefined {
    if (nodes === null || typeof nodes !== "object" || Array.isArray(nodes)) return undefined;
    const Direct = (nodes as Record<string, any>)[nodeId];
    if (Direct && typeof Direct === "object") return Direct.node_status;
    // Some saves key the map differently; node_id is authoritative.
    const Found = Object.values(nodes as Record<string, any>).find((node: any) => node?.node_id === nodeId);
    return Found?.node_status;
}

/**
 * The character data with each lantern quest shown Redeemed where the lantern's node is Unlocked and the save holds the
 * quest with another status. Answers the data unchanged (same string) when nothing applies or the data cannot be read.
 */
export function RedeemLanternQuests(characterData: string, journeyNodes: unknown,
    rules: readonly LanternQuestRule[] = LANTERN_QUEST_RULES): { data: string; redeemed: string[] } {
    let Data: Record<string, any>;
    try {
        Data = JSON.parse(characterData || "{}");
    } catch {
        return { data: characterData, redeemed: [] };
    }
    if (Data === null || typeof Data !== "object" || Array.isArray(Data)) return { data: characterData, redeemed: [] };

    const Redeemed: string[] = [];
    const Series = new Map<string, Record<string, any>>();
    for (const Rule of rules) {
        if (NodeStatus(journeyNodes, Rule.node) !== JOURNEY_NODE_UNLOCKED) continue;
        const Raw = Data[Rule.seriesKey];
        if (typeof Raw !== "string") continue;
        let Serie = Series.get(Rule.seriesKey);
        if (Serie === undefined) {
            try {
                Serie = JSON.parse(Raw);
            } catch {
                continue;
            }
            if (Serie === null || typeof Serie !== "object" || Array.isArray(Serie)) continue;
            Series.set(Rule.seriesKey, Serie);
        }
        const Entry = (Serie as Record<string, any>)[Rule.questKey];
        if (Entry === null || typeof Entry !== "object" || Array.isArray(Entry)) continue;
        if (Entry.Status === QUEST_STATUS_REDEEMED) continue;
        (Serie as Record<string, any>)[Rule.questKey] = { ...Entry, Status: QUEST_STATUS_REDEEMED };
        Redeemed.push(Rule.questId);
    }
    if (Redeemed.length === 0) return { data: characterData, redeemed: [] };
    for (const [Key, Serie] of Series) Data[Key] = JSON.stringify(Serie);
    return { data: JSON.stringify(Data), redeemed: Redeemed };
}
