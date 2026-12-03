/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

/**
 * [2026-11-02] A realm's last measured ping from this PC (ServerView.lastPing): the co-op connection's round-trip time to the
 * realm's host, through the relay, measured while the player was in that realm. Nothing is shown for a realm never played.
 */
export interface RealmPingValue {
  ms: number;
  at: string;
}

/** Under 80 ms plays smoothly, up to 150 ms is playable, more is felt in combat. */
export function pingTone(ms: number): "good" | "warn" | "bad" {
  if (ms < 80) return "good";
  if (ms < 150) return "warn";
  return "bad";
}

/** "just now", "12 min ago", "3 h ago", "2 days ago" from an ISO time; null when it cannot be read. */
export function pingAge(at: string, now: number = Date.now()): string | null {
  const when = Date.parse(at);
  if (Number.isNaN(when)) return null;
  const minutes = Math.max(0, Math.round((now - when) / 60_000));
  if (minutes < 2) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

export function RealmPing({ ping }: { ping?: RealmPingValue | null }) {
  if (!ping || !(ping.ms > 0)) return null;
  const age = pingAge(ping.at);
  return (
    <span
      className={`realm-ping tone-${pingTone(ping.ms)}`}
      title={`Your ping to this realm's host, measured while you played here${age ? ` (${age})` : ""}.`}
    >
      <span className="realm-ping-bars" aria-hidden="true"><i /><i /><i /></span>
      {ping.ms} ms
    </span>
  );
}
