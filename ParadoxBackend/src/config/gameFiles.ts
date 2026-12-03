/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import { tryLoadGameData } from "../gameData/loader";

// [2026-10-20] The game-files check. The launcher compares the
// player's game folder with a signed list of a clean install before Play and before a realm starts, moves extra files (other
// projects' DLLs, loaders, mods) aside and removes config lines pointing the game at other servers. The list is game data
// (game-data/game-files-<platform>.json, never public); this module serves it and says how strict the check is.

export type GameFilesMode = "block" | "warn" | "off";

/**
 * MYSTICPARADOX_GAME_FILES: block (default: Play and Start realm wait until the folder is clean), warn (the launcher only says what it
 * found) or off (no check). The launcher's policy carries it, so the check can be relaxed without a new launcher.
 */
export function GameFilesMode(environment: NodeJS.ProcessEnv = process.env): GameFilesMode {
    const Value = (environment.MYSTICPARADOX_GAME_FILES ?? "").trim().toLowerCase();
    return Value === "warn" || Value === "off" ? Value : "block";
}

const ENVELOPES = new Map<string, Record<string, unknown> | null>();

/** The signed list for a platform as stored (the launcher verifies the signature), or undefined. Read once per process. */
export function GameFilesEnvelope(platform: string): Record<string, unknown> | undefined {
    if (platform !== "windows-x86_64") return undefined;
    if (!ENVELOPES.has(platform)) {
        let Envelope: Record<string, unknown> | null = null;
        try {
            const Loaded = tryLoadGameData<Record<string, unknown>>(`game-files-${platform}.json`);
            if (Loaded && Loaded.schema === 1 && typeof Loaded.keyId === "string" && typeof Loaded.payloadBase64 === "string"
                && typeof Loaded.signature === "string") Envelope = Loaded;
        } catch {
            Envelope = null;
        }
        ENVELOPES.set(platform, Envelope);
    }
    return ENVELOPES.get(platform) ?? undefined;
}
