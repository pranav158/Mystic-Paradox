/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */
import type { LocalRealmHost } from "../servers/realmStatus";
import { realmHostStart, realmHostStatus, realmHostStop } from "./realmHostApi";
import { draftFromCapacity, validateLimits } from "./realmHostModel";

// [2026-10-16] This PC's realm host in the shape Home reads (src/lib/optionalRealmHost.ts finds this file; Home never
// imports it): the realm it hosts and whether it is stopped, starting, online, restarting or stopping.
export async function localRealmHost(): Promise<LocalRealmHost> {
  const status = await realmHostStatus();
  return { realmName: status.realm?.name ?? null, state: status.state, players: status.players.length };
}

/**
 * [2026-10-28] Stops this PC's realm (Ramsgate, Training and every hunt it hosts), for Home's "Restart realm": the runtime update
 * waits while those servers use the runtime. Answers why it did not stop, or null once it stopped.
 */
export async function stopLocalRealm(): Promise<string | null> {
  const after = await realmHostStop();
  if (after.noticeKind === "error") return after.notice ?? "Your realm did not stop. Open the Host realm page to stop it.";
  return after.state === "stopped" || after.state === "stopping" ? null : "Your realm did not stop. Open the Host realm page to stop it.";
}

/**
 * [2026-10-26] Starts this PC's realm with the limits the Host realm page saved
 * (the same start, with all its checks). Answers why it did not start, or null once it is starting or already running.
 */
export async function startLocalRealm(): Promise<string | null> {
  const status = await realmHostStatus();
  if (status.noRealm) return "You don't have a realm yet. Create it on the Host realm page.";
  if (status.state !== "stopped") return null;
  const { limits } = validateLimits(draftFromCapacity(status.capacity));
  if (!limits) return "Check your realm's limits on the Host realm page, then press Play again.";
  const after = await realmHostStart(limits);
  return after.noticeKind === "error" ? after.notice ?? "Your realm did not start. Open the Host realm page to see why." : null;
}
