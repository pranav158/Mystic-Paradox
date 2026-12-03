/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import type { LocalRealmHost } from "../servers/realmStatus";

// [2026-10-16] This PC's own realm host, from the optional hosting module (src/p2p/realmHostLocal.ts), found the way
// optionalPanels.ts finds its panels. A build without that folder has none: Home then reads the player's own realm from
// the realm directory like any other realm. Public code never imports the module itself.
const LOCAL_MODULE = Object.values(
  import.meta.glob<{ localRealmHost: () => Promise<LocalRealmHost>; startLocalRealm?: () => Promise<string | null>; stopLocalRealm?: () => Promise<string | null> }>(
    "../p2p/realmHostLocal.ts",
    { eager: true },
  ),
)[0];

export const LOCAL_REALM_HOST: (() => Promise<LocalRealmHost>) | null = LOCAL_MODULE?.localRealmHost ?? null;

/**
 * [2026-10-26] Starts this PC's own realm with its saved limits (Home's "Start your realm and play"); answers why it did not, or null
 * once the start was accepted. Null in a build without the hosting module.
 */
export const LOCAL_REALM_START: (() => Promise<string | null>) | null = LOCAL_MODULE?.startLocalRealm ?? null;

/**
 * [2026-10-28] Stops this PC's realm (Home's "Restart realm": a runtime update waits while the realm's servers use the runtime);
 * answers why it did not, or null once it stopped. Null in a build without the hosting module.
 */
export const LOCAL_REALM_STOP: (() => Promise<string | null>) | null = LOCAL_MODULE?.stopLocalRealm ?? null;
