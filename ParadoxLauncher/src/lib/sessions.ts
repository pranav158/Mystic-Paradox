/** Pure helpers for the session history and status labels. No React, no native calls. */

export interface SessionSummary {
  id: string;
  startedAt: string;
  exitedAt?: string | null;
  exitCode?: number | null;
  channel: string;
  /** [2026-11-08] What the session played on and with (sessions from launcher 0.1.105 on). */
  serverName?: string | null;
  realmName?: string | null;
  launcherVersion?: string | null;
  runtimeVersion?: string | null;
  /** The short code of this session's upload (`XXXX-XXXX`), the same every time it is sent. */
  reference?: string;
  /** Whether its logs may be sent (the official network's sessions only). */
  uploadable?: boolean;
  /** When its logs were last sent from this PC, how often, and how many files did not arrive that time. */
  logsSentAt?: string | null;
  logsSendCount?: number;
  logsFailed?: number;
}

export type SessionTone = "good" | "bad" | "warn" | "neutral" | "live";

export interface SessionOutcome {
  label: string;
  tone: SessionTone;
}

function hex(code: number): string {
  return "0x" + (code >>> 0).toString(16).toUpperCase();
}

/** Exit codes the launcher itself assigns, plus the common Windows crash codes. */
export function describeExit(code: number | null | undefined, exitedAt: string | null | undefined, running: boolean): SessionOutcome {
  if (exitedAt == null || code == null) {
    return running ? { label: "Playing now", tone: "live" } : { label: "No exit recorded", tone: "neutral" };
  }
  switch (code >>> 0) {
    case 0:
      return { label: "Closed normally", tone: "good" };
    case 0xe301:
      return { label: "Stopped by Launcher Guard", tone: "warn" };
    case 0xe302:
      return { label: "Stopped when the launcher closed", tone: "neutral" };
    case 0xe304:
      return { label: "Stopped at sign-out", tone: "neutral" };
    default:
      if (code >>> 0 >= 0xc0000000) return { label: `Crashed (${hex(code)})`, tone: "bad" };
      return { label: code >>> 0 > 0xffff ? `Exited (${hex(code)})` : `Exited (code ${code})`, tone: "neutral" };
  }
}

export function formatDuration(startedAt: string, endedAt?: string | null, now = Date.now()): string | null {
  const start = Date.parse(startedAt);
  const end = endedAt ? Date.parse(endedAt) : now;
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
  const minutes = Math.round((end - start) / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

export function formatWhen(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Unknown time";
  const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(date);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = 86_400_000;
  if (date.getTime() >= startOfToday) return `Today, ${time}`;
  if (date.getTime() >= startOfToday - day) return `Yesterday, ${time}`;
  const sameYear = date.getFullYear() === now.getFullYear();
  const dayLabel = new Intl.DateTimeFormat(undefined, sameYear ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" }).format(date);
  return `${dayLabel}, ${time}`;
}

/** [2026-11-08] "Sent today, 16:40", "Sent twice, last Yesterday, 09:12". */
export function describeSent(session: Pick<SessionSummary, "logsSentAt" | "logsSendCount">, now = new Date()): string | null {
  if (!session.logsSentAt) return null;
  const when = formatWhen(session.logsSentAt, now).replace(/^(Today|Yesterday)/, (word) => word.toLowerCase());
  const count = session.logsSendCount ?? 1;
  if (count <= 1) return `Sent ${when}`;
  return `Sent ${count === 2 ? "twice" : `${count} times`}, last ${when}`;
}

/** [2026-11-08] "15:16" (the time only, for a row under its day's heading). */
export function formatTimeOfDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Unknown time";
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(date);
}

export interface SessionGroup<T> {
  key: "today" | "yesterday" | "week" | "older";
  label: string;
  sessions: T[];
}

const GROUP_LABELS: Record<SessionGroup<unknown>["key"], string> = {
  today: "Today",
  yesterday: "Yesterday",
  week: "Earlier this week",
  older: "Older",
};

/** Whole local days between a time and today (0 = today, 1 = yesterday); NaN for a time that cannot be read. */
function daysAgo(iso: string, now: Date): number {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return NaN;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.round((today.getTime() - day.getTime()) / 86_400_000);
}

/**
 * [2026-11-08] Sessions (newest first) under Today / Yesterday / Earlier this week (the last 7 days) / Older, in that order, each keeping
 * the order it was given; empty groups are left out. A time that cannot be read goes under Older.
 */
export function groupSessionsByPeriod<T extends { startedAt: string }>(sessions: readonly T[], now = new Date()): SessionGroup<T>[] {
  const groups = (Object.keys(GROUP_LABELS) as SessionGroup<T>["key"][]).map((key) => ({ key, label: GROUP_LABELS[key], sessions: [] as T[] }));
  for (const session of sessions) {
    const days = daysAgo(session.startedAt, now);
    const index = days === 0 ? 0 : days === 1 ? 1 : days >= 2 && days < 7 ? 2 : 3;
    groups[index].sessions.push(session);
  }
  return groups.filter((group) => group.sessions.length > 0);
}

/** [2026-11-08] "Today · 14:22", "Yesterday · 21:10", "Fri 6 Nov · 18:30" (with the year when it is not this year's). */
export function formatSessionDay(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Unknown time";
  const days = daysAgo(iso, now);
  const time = formatTimeOfDay(iso);
  if (days === 0) return `Today · ${time}`;
  if (days === 1) return `Yesterday · ${time}`;
  const day = new Intl.DateTimeFormat(undefined, date.getFullYear() === now.getFullYear()
    ? { weekday: "short", day: "numeric", month: "short" }
    : { weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(date);
  return `${day} · ${time}`;
}

/** Whether an exit code is a Windows crash code (0xC0000000 and above). */
export function isCrashCode(code: number | null | undefined): boolean {
  return code != null && code >>> 0 >= 0xc0000000;
}

/** [2026-11-08] One plain sentence on what a crash code means, for the Sessions page; null for anything that is not a crash. */
export function crashExplanation(code: number | null | undefined): string | null {
  if (!isCrashCode(code)) return null;
  const value = (code as number) >>> 0;
  const hex = "0x" + value.toString(16).toUpperCase();
  const what = value === 0xc0000005
    ? "The game stopped with an access violation: it read or wrote memory it should not have."
    : value === 0xc0000374
      ? "The game stopped because its memory was damaged (heap corruption). Screen overlays and capture tools often cause this."
      : value === 0xc00000fd
        ? "The game stopped with a stack overflow."
        : `The game stopped with error ${hex}.`;
  return `${what} That is a crash inside the game, not something you did. Sending this session's logs lets the team see where it happened.`;
}

export function formatClock(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(timestamp);
}

/** Changelists this launcher knows by name; anything else is shown as a bare changelist. */
const KNOWN_BUILDS: Record<number, string> = { 647472: "1.14.7" };

export function buildName(changelist: number | null | undefined): string | null {
  if (!changelist) return null;
  return KNOWN_BUILDS[changelist] ?? null;
}

export function shortHash(hash: string | null | undefined, size = 8): string | null {
  if (!hash) return null;
  return `${hash.slice(0, size)}…${hash.slice(-size)}`;
}
