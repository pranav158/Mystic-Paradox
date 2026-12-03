/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

import crypto from "node:crypto";
import type { ClientSession } from "mongodb";
import type { P2PHuntSessionRecord, P2PRepositoryProvider } from "../persistence";

// [2026-11-09] Moved out of controllers/p2pMatchmaking.ts so a hunt's start and a late join (controllers/openHunts.ts) freeze a player the
// same way without an import cycle.

function StableJson(value: unknown): string {
    if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
    if (Array.isArray(value)) return `[${value.map(StableJson).join(",")}]`;
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => `${JSON.stringify(key)}:${StableJson(child)}`).join(",")}}`;
}

function CanonicalStoredJson(value: string): unknown {
    try {
        return JSON.parse(value);
    } catch {
        // Existing malformed rows should fail closed without taking matchmaking down. Bind their
        // exact bytes into the snapshot so they cannot collide with valid JSON.
        return { invalidStoredJsonSha256: crypto.createHash("sha256").update(value).digest("hex") };
    }
}

/**
 * One player's loadout and character as frozen into a hunt (the session's `frozenLoadouts`): digests only. A player who joins a running
 * hunt (controllers/openHunts.ts) is frozen the same way when it joins.
 */
export async function FrozenLoadoutOf(repos: Pick<P2PRepositoryProvider, "characters" | "loadouts">, accountId: string,
    mongoSession?: ClientSession): Promise<NonNullable<P2PHuntSessionRecord["frozenLoadouts"]>[number]> {
    const characters = await repos.characters.findManyByUserId(accountId, mongoSession);
    const character = characters.slice().sort((a, b) => a.characterId.localeCompare(b.characterId))[0];
    const loadout = character == undefined ? undefined : await repos.loadouts.findByCharacterIdAndUserId(character.characterId, accountId, mongoSession);
    const material = StableJson(loadout == undefined ? null : {
        characterId: loadout.characterId,
        userId: loadout.userId,
        revision: loadout.revision ?? 0,
        activeIndex: loadout.activeIndex ?? 0,
        loadouts: CanonicalStoredJson(loadout.loadouts),
        persistent: CanonicalStoredJson(loadout.persistent)
    });
    return { accountId, characterId: character?.characterId, loadoutRevision: loadout?.revision ?? 0,
        activeIndex: loadout?.activeIndex ?? 0,
        characterUpdateVersion: character?.updateVersion ?? 0,
        characterDataDigest: crypto.createHash("sha256").update(character?.data ?? "NONE").digest("hex"),
        digest: crypto.createHash("sha256").update(material).digest("hex") };
}
