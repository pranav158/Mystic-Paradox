use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

use sha2::{Digest, Sha256};

use super::log_upload;

/// %LOCALAPPDATA%\MysticParadox\Logs\Sessions — a fixed, memorable path independent of the
/// Tauri bundle identifier, so testers/support can find it without asking the launcher.
pub fn sessions_root(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .local_data_dir()
        .map_err(|e| format!("Couldn't locate the log directory: {e}"))?;
    Ok(base.join("MysticParadox").join("Logs").join("Sessions"))
}

pub fn session_dir(app: &AppHandle, launch_session_id: &str) -> Result<PathBuf, String> {
    let dir = sessions_root(app)?.join(launch_session_id);
    fs::create_dir_all(&dir).map_err(|e| format!("Couldn't create the session log folder: {e}"))?;
    Ok(dir)
}

/// Not cryptographically random and not RFC4122-strict — just a globally-unique,
/// filesystem-safe id to correlate one Play attempt's logs. Built from sha2, which is
/// already a dependency, instead of pulling in a `uuid`/`rand` crate for this alone.
pub fn generate_launch_session_id() -> String {
    static COUNTER: AtomicU32 = AtomicU32::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let count = COUNTER.fetch_add(1, Ordering::Relaxed);
    let seed = format!("{nanos}-{}-{count}", std::process::id());
    let digest = Sha256::digest(seed.as_bytes());
    let hex: String = digest.iter().take(16).map(|b| format!("{b:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// Howard Hinnant's days-from-civil algorithm (public domain), inverted: days since the Unix
/// epoch -> (year, month, day). Avoids pulling in a date/time crate for one ISO 8601 stamp.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d)
}

/// RFC 3339 UTC with milliseconds, e.g. `2026-10-09T12:00:00.000Z`.
pub fn format_epoch_rfc3339(seconds: i64, millis: u32) -> String {
    let days = seconds.div_euclid(86400);
    let time_of_day = seconds.rem_euclid(86400);
    let (h, m, s) = (
        time_of_day / 3600,
        (time_of_day % 3600) / 60,
        time_of_day % 60,
    );
    let (y, mo, d) = civil_from_days(days);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}.{millis:03}Z")
}

pub fn iso8601_now() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    format_epoch_rfc3339(now.as_secs() as i64, now.subsec_millis())
}

pub fn append_launcher_log(dir: &Path, line: &str) {
    let path = dir.join("launcher.log");
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "[{}] {line}", iso8601_now());
    }
}

/// Exit/shutdown tracing that needs neither an AppHandle nor a running Play attempt, so a
/// windowless launcher closed with no game running still leaves a record of how far its cleanup
/// got and which stage it stopped in. Sits next to the Sessions tree under the same Logs folder.
pub fn append_shutdown_log(line: &str) {
    let Some(dir) = logs_dir() else {
        return;
    };
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join("launcher-exit.log");
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "[{}] {line}", iso8601_now());
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMetadata {
    pub launch_session_id: String,
    pub started_at: String,
    pub account_id: String,
    pub display_name: String,
    pub game_exe_path: String,
    pub channel: String,
    /// [2026-10-13 realms S5] The auth scope the game was launched under (`AuthScope::key`): `official`, or a local
    /// server's id. Session history is per scope, and a local server's logs are never uploaded to our backend.
    pub auth_scope: String,
    pub exit_code: Option<u32>,
    pub exited_at: Option<String>,
    /// [2026-11-08] What the session played on and with, for the session list and the uploaded copy: the server's label in the
    /// launcher's list, the realm entered (realms only), this launcher's version and the runtime release the ticket named.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub realm_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub launcher_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_version: Option<String>,
}

pub fn write_metadata(dir: &Path, metadata: &SessionMetadata) {
    if let Ok(json) = serde_json::to_string_pretty(metadata) {
        let _ = fs::write(dir.join("metadata.json"), json);
    }
}

/// `%LOCALAPPDATA%\MysticParadox\Logs`: the session folders, `realm-host.log`, `launcher-exit.log` and the hosted
/// servers' log start records.
pub fn logs_dir() -> Option<PathBuf> {
    std::env::var("LOCALAPPDATA")
        .ok()
        .map(|local| PathBuf::from(local).join("MysticParadox").join("Logs"))
}

/// [2026-10-17] At Play, before the game starts: where the client's runtime log (`mysticparadox_dll_port0.log` beside
/// the game exe; the runtime appends every run to it and never rotates it) and the realm host log end now, so a log
/// upload sends this session's lines only (launch/log_upload.rs).
pub fn record_play_log_starts(game_dir: &Path, session_dir: &Path) {
    let realm_host = logs_dir().map(|dir| dir.join(log_upload::REALM_HOST_LOG));
    log_upload::record_session_starts(
        session_dir,
        &game_dir.join(log_upload::CLIENT_LOG_NAME),
        realm_host.as_deref(),
        &log_upload::hosted_server_logs(game_dir),
    );
}

/// [2026-10-17] Before a hosted server starts: where its runtime log (`mysticparadox_dll_port<port>.log`) ends now, and
/// the hosting account, so a log upload sends this run and never another account's.
#[cfg_attr(not(mystic_p2p), allow(dead_code))]
pub fn record_hosted_server_log_start(game_dir: &Path, port: u16, account_id: Option<&str>) {
    let Some(dir) = logs_dir() else {
        return;
    };
    log_upload::record_host_start(
        &dir,
        &game_dir.join(format!("mysticparadox_dll_port{port}.log")),
        account_id,
        log_upload::now_ms(),
    );
}

/// When the game exits: where its runtime log ends, and this session's part of it (at most the newest 8 MB) copied
/// into the session folder as `runtime-mysticparadox_dll_port0.log` for reading on this PC. The upload reads the log
/// itself; hosted servers keep running after the client and are never copied here.
pub fn finish_session_logs(session_dir: &Path) {
    log_upload::record_session_end(session_dir);
    let Some(client) = log_upload::read_session_offsets(session_dir).client_log else {
        return;
    };
    if let Ok(window) = log_upload::read_window(
        Path::new(&client.path),
        Some(client.start),
        client.end,
        log_upload::RUNTIME_LOG_MAX,
        true,
    ) {
        let _ = fs::write(
            session_dir.join(format!("runtime-{}", log_upload::CLIENT_LOG_NAME)),
            window.bytes,
        );
    }
}

/// [2026-10-29] Whether the runtime ran in a session's game, written when that game exited (launch/process.rs) and read by the
/// connection check's "Last game" row.
const RUNTIME_LOADED_FILE: &str = "runtime-loaded.txt";

pub fn record_runtime_loaded(session_dir: &Path, loaded: bool) {
    let _ = fs::write(
        session_dir.join(RUNTIME_LOADED_FILE),
        if loaded { "yes" } else { "no" },
    );
}

pub fn runtime_loaded(session_dir: &Path) -> Option<bool> {
    match fs::read_to_string(session_dir.join(RUNTIME_LOADED_FILE))
        .ok()?
        .trim()
    {
        "yes" => Some(true),
        "no" => Some(false),
        _ => None,
    }
}

/// Most recently modified session folder under Sessions/, if any — used by the Settings tab
/// to show/upload the last Play attempt without the frontend needing to remember the id
/// across launcher restarts.
pub fn latest_session_dir(app: &AppHandle) -> Result<Option<PathBuf>, String> {
    let root = sessions_root(app)?;
    let Ok(entries) = fs::read_dir(&root) else {
        return Ok(None);
    };
    let mut latest: Option<(PathBuf, SystemTime)> = None;
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if latest.as_ref().map(|(_, t)| modified > *t).unwrap_or(true) {
            latest = Some((entry.path(), modified));
        }
    }
    Ok(latest.map(|(path, _)| path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_unique_filesystem_safe_ids() {
        let a = generate_launch_session_id();
        let b = generate_launch_session_id();
        assert_ne!(a, b);
        assert_eq!(a.len(), 36);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit() || c == '-'));
    }

    #[test]
    fn formats_a_plausible_iso8601_timestamp() {
        let stamp = iso8601_now();
        // e.g. 2026-07-27T10:00:00.000Z
        assert_eq!(stamp.len(), 24);
        assert!(stamp.starts_with("20"));
        assert!(stamp.ends_with('Z'));
    }

    #[test]
    fn epoch_formatter_emits_rfc3339_utc() {
        assert_eq!(format_epoch_rfc3339(0, 0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            format_epoch_rfc3339(1_700_000_000, 123),
            "2023-11-14T22:13:20.123Z"
        );
    }
}
