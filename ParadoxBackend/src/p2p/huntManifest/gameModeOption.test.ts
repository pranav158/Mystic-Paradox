/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { CreateHuntResolver } from "../../../../shared/hunt-manifest";
import { GameModeOptionFor, ResolvePlayerHostedManifest } from "../../../../shared/hunt-manifest/p2p/completionMode";

// [2026-10-18] A hosted story mission ran its map's default game mode (the Terra Escalation island ran Escalation: no launch pad,
// no Behemoth). Story missions, events and the Gauntlet now carry their row's game mode on the map URL (`?game=`); every other
// hunt keeps the URL it had. Synthetic rows only, no game data.

const STORY = "/Game/Blueprints/GameMode/BPGM_ArchonStoryMissions.BPGM_ArchonStoryMissions_C";
const GAUNTLET = "/Game/Blueprints/GameMode/BPGM_ArchonGauntlet.BPGM_ArchonGauntlet_C";
const EXPLORATION = "/Game/Blueprints/GameMode/BPGM_ArchonExploration.BPGM_ArchonExploration_C";
const TRAINING = "/Game/Blueprints/GameMode/BPGM_ArchonTrainingGrounds.BPGM_ArchonTrainingGrounds_C";

function Row(map: string, gameMode: string, behemoth = "None") {
    return { MapList: [{ MapAssetName: `${map}.x` }], SpecificBehemoth: { BehemothAsset: { AssetPathName: behemoth } }, GameModeOverride: gameMode, HuntTags: [] };
}

const MatchmakerRows: Record<string, unknown> = {
    MM_Story: Row("/Game/Maps/islands/escalation/escalation_island_terra_00", STORY),
    MM_Gauntlet: Row("/Game/Maps/islands/adventure/Destroyed_Ramsgate/adventure_destroyed_ramsgate_00", GAUNTLET),
    MM_Exploration: Row("/Game/Maps/islands/adventure/Moss_Cave/adventure_moss_cave", EXPLORATION),
    MM_Hunt: Row("/Game/Maps/islands/1702/cora_poodle", "", "/Game/Monsters/x/x_bp.x_bp_C"),
    MM_TrainingDojo: Row("/Game/Maps/islands/dojo/training_dojo_persistent", TRAINING, "/Game/Monsters/dummy/d.d_C"),
    MM_Foreign: Row("/Game/Maps/islands/1702/cora_poodle", "/Script/Other/BPGM_ArchonStoryMissions.BPGM_ArchonStoryMissions_C"),
};
const PlayerRows = Object.fromEntries(Object.keys(MatchmakerRows).map((id) => [`P_${id.slice(3)}`, { MatchmakerHuntIDs: [{ RowName: id }] }]));
const Resolver = CreateHuntResolver({
    tables: { dataDir: "", playerRows: PlayerRows, matchmakerRows: MatchmakerRows, matchmakerSources: [{ name: "matchmaker_hunts_table", rows: MatchmakerRows }] },
    randomInt: () => 0,
} as any);

test("a story mission and the Gauntlet carry their game mode on the map URL", () => {
    assert.equal(ResolvePlayerHostedManifest(Resolver, "P_Story", ["a"]).mapPath, `/Game/Maps/islands/escalation/escalation_island_terra_00?game=${STORY}`);
    assert.equal(ResolvePlayerHostedManifest(Resolver, "P_Gauntlet", ["a"]).mapPath,
        `/Game/Maps/islands/adventure/Destroyed_Ramsgate/adventure_destroyed_ramsgate_00?game=${GAUNTLET}`);
    assert.equal(ResolvePlayerHostedManifest(Resolver, "P_Story", ["a"]).guardCompletionMode, "END_OF_HUNT");
});

test("Hunting Grounds, plain hunts and the Training dojo keep their URL", () => {
    assert.equal(ResolvePlayerHostedManifest(Resolver, "P_Exploration", ["a"]).mapPath, "/Game/Maps/islands/adventure/Moss_Cave/adventure_moss_cave");
    assert.equal(ResolvePlayerHostedManifest(Resolver, "P_Hunt", ["a"]).mapPath, "/Game/Maps/islands/1702/cora_poodle");
    const Dojo = ResolvePlayerHostedManifest(Resolver, "P_TrainingDojo", ["a"]);
    assert.equal(Dojo.mapPath, "/Game/Maps/islands/dojo/training_dojo_persistent");
    assert.equal(Dojo.behemothPath, "NO_BEHEMOTH");
});

test("only a /Game/ game mode of the listed kinds is passed on", () => {
    assert.equal(GameModeOptionFor(Resolver, "MM_Foreign"), "");
    assert.equal(GameModeOptionFor(Resolver, "MM_Missing"), "");
});
