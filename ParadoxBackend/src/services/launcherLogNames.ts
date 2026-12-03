/*
 * Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
 * Licensed under the GNU Affero General Public License v3.0.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.
 */

// [2026-10-15] The names a launcher log upload may use. One definition for the upload route (routes/launcherLogs.ts), the admin reads and
// deletes of uploaded sessions (services/playerLogs.ts) and the retention pass (services/launcherLogRetention.ts), so the admin can read
// exactly the files a tester could upload, and nothing else.

/** A launcher session id: hex and dashes, 8 to 64 characters. */
export const LAUNCHER_LOG_SESSION_ID_PATTERN = /^[a-f0-9-]{8,64}$/i;

// Exactly the files the launcher's log upload sends - see ParadoxLauncher/src-tauri/src/launch/log_upload.rs.
// Anything else is rejected before it reaches disk (upload) and is never listed or read (admin).
// [2026-10-17] The wider upload adds the realm host log, the launcher's exit log, the game's settings files, the connection
// logs (`p2p-<name>.log`) and the upload's manifest.
const ALLOWED_EXACT_FILENAMES = new Set([
    "metadata.json",
    "launcher.log",
    "realm-host.log",
    "launcher-exit.log",
    "config-Game.ini",
    "config-Engine.ini",
    "config-GameUserSettings.ini",
    "upload-manifest.json",
    // [2026-10-22] Settings' connection check (launch/connection_check.rs): clock, relay, firewall, Defender, game files.
    "connection-check.log",
    // [2026-11-01] The launcher's runtime and pak downloads: each attempt, where it resumed, why it stopped (launcher 0.1.100+,
    // install/download.rs).
    "runtime-update.log",
]);
const ALLOWED_FILENAME_PATTERNS = [/^runtime-mysticparadox_dll_port\d+\.log$/i, /^p2p-[A-Za-z0-9._-]{1,120}\.log$/,
    // [2026-11-01] The game's own log, its previous run's, and the newest
    // crash report's error, diagnostics and log copy (launcher 0.1.100+, launch/log_upload.rs GAME_LOG_NAME / CRASH_FILES).
    /^game-Archon(-backup)?\.log$/, /^crash-(CrashContext\.runtime-xml|Diagnostics\.txt|Archon\.log)$/];

/** True for the exact names the launcher uploads (the upload marker `.uploaded-at.json` is not one of them). */
export function isAllowedLauncherLogFileName(name: string): boolean {
    if (name.includes("..")) return false;
    return ALLOWED_EXACT_FILENAMES.has(name) || ALLOWED_FILENAME_PATTERNS.some((pattern) => pattern.test(name));
}

/** A single path segment that cannot leave its folder: letters, digits, '.', '_' and '-', and neither '.' nor '..'. */
export function isSafeSegment(value: string): boolean {
    return /^[A-Za-z0-9._-]+$/.test(value) && value !== "." && value !== "..";
}
