use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;

use crate::auth::scope;
use crate::commands::auth::{
    api_base_url, api_error_message, current_account_id, error_code_of, send_authorized,
};
use crate::install::{paths, verify};
use crate::launch::log_upload::{
    self, ManifestFile, PlanInputs, PlaySession, SessionLogOffsets, SourceKind,
};
use crate::launch::{logs, process};
use crate::servers;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogPaths {
    pub sessions_root: String,
    pub latest_session_dir: Option<String>,
}

#[tauri::command]
pub fn native_get_log_paths(app: AppHandle) -> Result<LogPaths, String> {
    let root = logs::sessions_root(&app)?;
    // Best-effort so "open folder" has somewhere to open even before a first Play.
    let _ = fs::create_dir_all(&root);
    let latest = logs::latest_session_dir(&app)?;
    Ok(LogPaths {
        sessions_root: root.to_string_lossy().into_owned(),
        latest_session_dir: latest.map(|p| p.to_string_lossy().into_owned()),
    })
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub started_at: String,
    pub exited_at: Option<String>,
    pub exit_code: Option<u32>,
    pub channel: String,
    /// [2026-11-08] What the session played on and with (sessions from launcher 0.1.105 on; older ones have none).
    pub server_name: Option<String>,
    pub realm_name: Option<String>,
    pub launcher_version: Option<String>,
    pub runtime_version: Option<String>,
    /// The short code its upload has (the same every time it is sent), shown to the player and in the manager.
    pub reference: String,
    /// Whether its logs may be sent (the official network's sessions only).
    pub uploadable: bool,
    /// The last time its logs were sent from this PC, how often, and how many files did not arrive that time.
    pub logs_sent_at: Option<String>,
    pub logs_send_count: u32,
    pub logs_failed: u32,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSessionMetadata {
    launch_session_id: String,
    started_at: String,
    account_id: String,
    channel: String,
    /// Sessions written before the server list have none: they were the official scope's.
    #[serde(default = "official_scope_key")]
    auth_scope: String,
    exit_code: Option<u32>,
    exited_at: Option<String>,
    #[serde(default)]
    game_exe_path: Option<String>,
    #[serde(default)]
    server_name: Option<String>,
    #[serde(default)]
    realm_name: Option<String>,
    #[serde(default)]
    launcher_version: Option<String>,
    #[serde(default)]
    runtime_version: Option<String>,
}

fn official_scope_key() -> String {
    servers::OFFICIAL_ID.to_string()
}

/// The newest Play sessions of one account of the SELECTED server's scope on this PC, read from each session
/// folder's metadata.json (written once the game process starts). Attempts that failed before spawn have
/// no metadata and are not listed. Other accounts' sessions on a shared PC, and sessions of another server's
/// scope, are never returned.
#[tauri::command]
pub async fn native_recent_sessions(
    app: AppHandle,
    account_id: String,
    limit: Option<u32>,
) -> Result<Vec<SessionSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = logs::sessions_root(&app)?;
        let scope = scope::scope_for(&servers::store::load(&app), None)?;
        Ok(read_recent_sessions(
            &root,
            scope.key(),
            &account_id,
            limit.unwrap_or(5).clamp(1, MAX_LISTED_SESSIONS) as usize,
        ))
    })
    .await
    .map_err(|_| "The session history task stopped unexpectedly.".to_string())?
}

/// [2026-11-08] The most sessions one list returns (the Sessions page lists everything kept; it draws them a step at a time).
const MAX_LISTED_SESSIONS: u32 = 500;

/// Every session folder with readable metadata, as (folder, metadata).
fn stored_sessions(root: &Path) -> Vec<(PathBuf, StoredSessionMetadata)> {
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|entry| entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
        .filter_map(|entry| {
            let bytes = fs::read(entry.path().join("metadata.json")).ok()?;
            let metadata = serde_json::from_slice::<StoredSessionMetadata>(&bytes).ok()?;
            Some((entry.path(), metadata))
        })
        .collect()
}

fn read_recent_sessions(
    root: &Path,
    scope_key: &str,
    account_id: &str,
    limit: usize,
) -> Vec<SessionSummary> {
    let mut sessions: Vec<SessionSummary> = stored_sessions(root)
        .into_iter()
        .filter(|(_, metadata)| {
            metadata.account_id == account_id && metadata.auth_scope == scope_key
        })
        .map(|(dir, metadata)| {
            let sent = log_upload::read_sent_record(&dir);
            SessionSummary {
                reference: log_upload::upload_reference(&upload_id_of(&dir, &metadata)),
                uploadable: is_uploadable_scope(&metadata.auth_scope),
                logs_sent_at: sent.as_ref().map(|sent| sent.sent_at.clone()),
                logs_send_count: sent.as_ref().map_or(0, |sent| sent.send_count),
                logs_failed: sent.as_ref().map_or(0, |sent| sent.failed),
                id: metadata.launch_session_id,
                started_at: metadata.started_at,
                exited_at: metadata.exited_at,
                exit_code: metadata.exit_code,
                channel: metadata.channel,
                server_name: metadata.server_name,
                realm_name: metadata.realm_name,
                launcher_version: metadata.launcher_version,
                runtime_version: metadata.runtime_version,
            }
        })
        .collect();
    // RFC 3339 UTC timestamps from one writer sort correctly as strings.
    sessions.sort_by(|a, b| b.started_at.cmp(&a.started_at));
    sessions.truncate(limit);
    sessions
}

/// Only the official network's sessions go to the official backend. A local server's logs (its account, its game
/// folder) are the player's own and are never uploaded to us.
fn is_uploadable_scope(scope_key: &str) -> bool {
    scope_key == servers::OFFICIAL_ID
}

/// A session's upload id: its folder's name (the launch session id).
fn upload_id_of(dir: &Path, metadata: &StoredSessionMetadata) -> String {
    dir.file_name()
        .and_then(|name| name.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| metadata.launch_session_id.clone())
}

/// [2026-11-08] The session an upload sends, and where its window ends.
struct SelectedSession {
    dir: PathBuf,
    metadata: StoredSessionMetadata,
    /// `latest` (the account's newest uploadable session) or `older`.
    selection: &'static str,
    /// How many of the account's sessions began after it.
    newer_sessions: u32,
    /// When the next Play session on this PC (any account) began, and what it recorded then.
    until_ms: Option<u64>,
    next_offsets: Option<SessionLogOffsets>,
}

/// The account's session to upload: the one named (`session_id`: its id or folder name), else its newest. Only the official
/// network's sessions of this account; another account's sessions on a shared PC are never uploaded under this one. `Ok(None)`:
/// no session named and none at all (the upload then carries host logs only).
fn select_session(
    root: &Path,
    account_id: &str,
    session_id: Option<&str>,
) -> Result<Option<SelectedSession>, String> {
    let mut all = stored_sessions(root);
    all.sort_by(|a, b| a.1.started_at.cmp(&b.1.started_at));
    let mut own: Vec<usize> = (0..all.len())
        .filter(|index| {
            let metadata = &all[*index].1;
            metadata.account_id == account_id && is_uploadable_scope(&metadata.auth_scope)
        })
        .collect();
    own.reverse();
    let position = match session_id {
        Some(wanted) => own
            .iter()
            .position(|index| {
                let (dir, metadata) = &all[*index];
                metadata.launch_session_id == wanted || upload_id_of(dir, metadata) == wanted
            })
            .ok_or_else(|| {
                "That session is not on this PC any more, or it is not this account's.".to_string()
            })?,
        None if own.is_empty() => return Ok(None),
        None => 0,
    };
    let chosen = own[position];
    let started_at = all[chosen].1.started_at.clone();
    // Files written from the next session's start on are that session's, whoever played it.
    let next = all
        .iter()
        .find(|(_, other)| other.started_at > started_at)
        .map(|(dir, other)| {
            (
                log_upload::parse_utc_stamp_ms(&other.started_at),
                log_upload::read_session_offsets(dir),
            )
        });
    let (dir, metadata) = all.swap_remove(chosen);
    Ok(Some(SelectedSession {
        dir,
        metadata,
        selection: if position == 0 { "latest" } else { "older" },
        newer_sessions: position as u32,
        until_ms: next.as_ref().and_then(|(until, _)| *until),
        next_offsets: next.map(|(_, offsets)| offsets),
    }))
}

// ---- [2026-11-08] cleaning up old session folders ------------------------------------

/// What a clean-up removed (or, as a dry run, would remove).
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CleanupReport {
    pub sessions: u32,
    pub bytes: u64,
    /// Folders that could not be removed (a file still open, for example).
    pub failed: u32,
    pub dry_run: bool,
    pub older_than_days: u32,
}

/// The size of a folder's files, not following links.
fn folder_bytes(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .map(|entry| match entry.file_type() {
            Ok(kind) if kind.is_dir() => folder_bytes(&entry.path()),
            Ok(kind) if kind.is_file() => entry.metadata().map(|meta| meta.len()).unwrap_or(0),
            _ => 0,
        })
        .sum()
}

fn modified_ms_of(path: &Path) -> Option<u64> {
    let modified = fs::symlink_metadata(path).ok()?.modified().ok()?;
    modified
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|elapsed| elapsed.as_millis() as u64)
}

/// The session folders a clean-up removes: this account's sessions that started before `cutoff_ms`, and folders with no readable
/// metadata (a Play that stopped before the game started) last written before it. The account's newest session is always kept, and
/// so is anything that is not a plain folder directly under the root (a link is never followed).
fn cleanup_candidates(root: &Path, account_id: &str, cutoff_ms: u64) -> Vec<PathBuf> {
    let newest = stored_sessions(root)
        .into_iter()
        .filter(|(_, metadata)| metadata.account_id == account_id)
        .max_by(|a, b| a.1.started_at.cmp(&b.1.started_at))
        .map(|(dir, _)| dir);
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut candidates: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
        .map(|entry| entry.path())
        .filter(|dir| Some(dir) != newest.as_ref())
        .filter(|dir| {
            let metadata = fs::read(dir.join("metadata.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<StoredSessionMetadata>(&bytes).ok());
            match metadata {
                Some(metadata) => {
                    metadata.account_id == account_id
                        && log_upload::parse_utc_stamp_ms(&metadata.started_at)
                            .is_some_and(|started| started < cutoff_ms)
                }
                None => modified_ms_of(dir).is_some_and(|modified| modified < cutoff_ms),
            }
        })
        .collect();
    candidates.sort();
    candidates
}

/// Removes this account's session folders older than `olderThanDays` (default 7) from this PC, its newest session always kept. `dryRun`
/// only counts them. Logs already sent to the team stay on the server. Refused while an upload runs (it may be reading one of them).
#[tauri::command]
pub async fn native_clean_old_sessions(
    app: AppHandle,
    account_id: String,
    older_than_days: Option<u32>,
    dry_run: Option<bool>,
) -> Result<CleanupReport, String> {
    let days = older_than_days.unwrap_or(7).clamp(1, 365);
    let dry_run = dry_run.unwrap_or(false);
    if !dry_run && UPLOAD_RUNNING.load(Ordering::Acquire) {
        return Err(
            "Logs are being sent right now. Clean up when the upload has finished.".to_string(),
        );
    }
    tauri::async_runtime::spawn_blocking(move || {
        let root = logs::sessions_root(&app)?;
        let cutoff = log_upload::now_ms().saturating_sub(days as u64 * 86_400_000);
        let mut report = CleanupReport {
            sessions: 0,
            bytes: 0,
            failed: 0,
            dry_run,
            older_than_days: days,
        };
        for dir in cleanup_candidates(&root, &account_id, cutoff) {
            let bytes = folder_bytes(&dir);
            if dry_run || fs::remove_dir_all(&dir).is_ok() {
                report.sessions += 1;
                report.bytes += bytes;
            } else {
                report.failed += 1;
            }
        }
        Ok(report)
    })
    .await
    .map_err(|_| "The clean-up stopped unexpectedly.".to_string())?
}

#[tauri::command]
pub fn native_open_log_folder(app: AppHandle) -> Result<(), String> {
    let root = logs::sessions_root(&app)?;
    fs::create_dir_all(&root).map_err(|e| format!("Couldn't create the log folder: {e}"))?;
    app.opener()
        .open_path(root.to_string_lossy().to_string(), None::<&str>)
        .map_err(|_| "Couldn't open the log folder.".to_string())
}

// ---- the log upload ----------------------------------------------------------------------------------------------
//
// [2026-10-17] "Upload logs" sends the account's newest Play session and the logs written since it started: the
// launcher log, the game client's runtime log from where it stood at Play, the newest hosted-server logs, the
// connection and realm host logs, and the game's settings files (launch/log_upload.rs chooses and cleans them). Only
// files the launcher chooses itself, never a path from the page. The backend checks the tester role and every name
// again (services/launcherLogNames.ts). Without a Play session of the account (a host that only hosts) it sends the
// host's logs of the last day under a new upload id. One file failing does not stop the rest.
//
// [2026-11-08] Any of the account's sessions kept on this PC can be sent, not only the newest: an earlier session's files end
// where the next Play session on this PC began (log_upload.rs `until_ms`). The manifest says which session it is (`selection`
// latest / older, when it was played), so nobody reading the upload mistakes an old session for the latest one. Sending a
// session again reuses its upload id: the server keeps one copy, the newest. After a send the session folder gets
// `log-upload.json` (when, the reference, how often), which the session list shows. `native_plan_session_upload` is the same
// choice without sending anything.

/// Sent before each file: `{index, total, name}` (index from 1).
pub const LOG_UPLOAD_PROGRESS_EVENT: &str = "log-upload-progress";

static UPLOAD_RUNNING: AtomicBool = AtomicBool::new(false);

struct UploadRunning;

impl Drop for UploadRunning {
    fn drop(&mut self) {
        UPLOAD_RUNNING.store(false, Ordering::Release);
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct UploadProgress {
    index: u32,
    total: u32,
    name: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileProblem {
    pub name: String,
    pub reason: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UploadReport {
    pub upload_id: String,
    /// `play` or `host` (no Play session of this account on this PC).
    pub upload_kind: String,
    /// [2026-11-08] The short code of this upload (`XXXX-XXXX`), for the player to quote.
    pub reference: String,
    /// `latest` or `older` (the session sent); none for host logs.
    pub selection: Option<String>,
    pub uploaded: u32,
    pub total: u32,
    pub failed: Vec<FileProblem>,
    pub skipped: Vec<FileProblem>,
    /// Why the upload stopped before its last file (tester access, the hourly limit, the storage limit, sign-in).
    pub stopped: Option<String>,
}

const NETWORK_ERROR: &str = "Couldn't reach the Mystic Paradox server right now.";

/// A whole file can take a while on a slow connection; the shared client's 10 s would cut it off.
fn upload_client() -> Result<reqwest::blocking::Client, String> {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|_| "Couldn't prepare the secure launcher connection.".to_string())?;
    let _ = CLIENT.set(client.clone());
    Ok(CLIENT.get().cloned().unwrap_or(client))
}

#[derive(Debug, PartialEq)]
enum PutError {
    /// The rest of the upload would be refused too.
    Stop(String),
    /// This file only.
    Failed(String),
}

/// What a refusal means for the rest of the upload. Tester access, the hourly limit, the storage limit and sign-in
/// apply to every file, so the upload stops; anything else concerns this file only.
fn classify_refusal(status: u16, code: Option<&str>) -> PutError {
    match code {
        Some("AUTH_TESTER_REQUIRED") => {
            PutError::Stop("Tester access is required to upload logs.".to_string())
        }
        // [2026-11-01] Log upload is open to everyone, but this account has not accepted the Privacy Policy that says so.
        Some("LOG_UPLOAD_PRIVACY_REQUIRED") => PutError::Stop(
            "Accept the updated Privacy Policy in Settings, Logs, to send logs.".to_string(),
        ),
        Some("LOG_UPLOAD_RATE_LIMITED") => PutError::Stop(
            "Too many log files were uploaded in the last hour. Try again later.".to_string(),
        ),
        Some("LOG_UPLOAD_QUOTA") => PutError::Stop(
            "The server's log storage for this account or upload is full. Try again later, or ask the team on Discord."
                .to_string(),
        ),
        _ if status == 429 => PutError::Stop(
            "Too many log files were uploaded in the last hour. Try again later.".to_string(),
        ),
        _ if status == 401 || status == 403 => {
            PutError::Stop(api_error_message(status, code, "Sign in again to upload logs."))
        }
        _ => PutError::Failed(api_error_message(
            status,
            code,
            "The server refused this file.",
        )),
    }
}

/// One file, with one retry on a network error or a server error.
fn put_file(
    app: &AppHandle,
    client: &reqwest::blocking::Client,
    url: &str,
    bytes: &[u8],
) -> Result<(), PutError> {
    let mut attempt = 0;
    loop {
        attempt += 1;
        let sent = send_authorized(app, |token| {
            client
                .put(url)
                .bearer_auth(token)
                .header("Content-Type", "application/octet-stream")
                .body(bytes.to_vec())
                .send()
                .map_err(|_| NETWORK_ERROR.to_string())
        });
        let response = match sent {
            Ok(response) => response,
            Err(message) if message == NETWORK_ERROR && attempt < 2 => continue,
            Err(message) if message == NETWORK_ERROR => return Err(PutError::Failed(message)),
            // The session could not be refreshed: signed out, disabled or unapproved.
            Err(message) => return Err(PutError::Stop(message)),
        };
        let status = response.status().as_u16();
        if response.status().is_success() {
            return Ok(());
        }
        if status >= 500 && attempt < 2 {
            continue;
        }
        let body = response
            .bytes()
            .map(|bytes| bytes.to_vec())
            .unwrap_or_default();
        return Err(classify_refusal(status, error_code_of(&body).as_deref()));
    }
}

fn host_only_metadata(upload_id: &str, account_id: &str, created_at: &str) -> Vec<u8> {
    serde_json::to_vec_pretty(&serde_json::json!({
        "launchSessionId": upload_id,
        "uploadKind": "host",
        "startedAt": created_at,
        "accountId": account_id,
        "authScope": servers::OFFICIAL_ID,
        "launcherVersion": env!("CARGO_PKG_VERSION"),
        "note": "No Play session of this account on this PC: the logs of the servers it hosted in the last day.",
    }))
    .unwrap_or_default()
}

fn game_dir_of(exe: &Path) -> Option<PathBuf> {
    exe.parent().map(Path::to_path_buf)
}

/// One upload, chosen but not sent: the session, its id, and the files with their windows.
struct PreparedUpload {
    upload_id: String,
    upload_kind: &'static str,
    created_at: String,
    session: Option<SelectedSession>,
    game_dirs: Vec<PathBuf>,
    plan: log_upload::UploadPlan,
}

fn prepare_upload(app: &AppHandle, session_id: Option<&str>) -> Result<PreparedUpload, String> {
    let account_id = current_account_id(app)?;
    let root = logs::sessions_root(app)?;
    let logs_dir = logs::logs_dir()
        .or_else(|| root.parent().map(Path::to_path_buf))
        .ok_or_else(|| "Couldn't locate the log folder.".to_string())?;

    let selected = select_session(&root, &account_id, session_id)?;
    let session = selected.as_ref().map(|selected| PlaySession {
        dir: selected.dir.clone(),
        started_ms: log_upload::parse_utc_stamp_ms(&selected.metadata.started_at),
        game_dir: selected
            .metadata
            .game_exe_path
            .as_deref()
            .and_then(|exe| game_dir_of(Path::new(exe))),
        offsets: log_upload::read_session_offsets(&selected.dir),
    });
    // The session's game folder, and the one hosted servers start from (a realm plays from the official install).
    let mut game_dirs: Vec<PathBuf> = session
        .as_ref()
        .and_then(|session| session.game_dir.clone())
        .into_iter()
        .collect();
    if let Some(dir) = paths::load_saved_exe_path(app).and_then(|exe| game_dir_of(&exe)) {
        game_dirs.push(dir);
    }

    let created_at = logs::iso8601_now();
    let (upload_id, upload_kind) = match &selected {
        Some(selected) => (upload_id_of(&selected.dir, &selected.metadata), "play"),
        None => (logs::generate_launch_session_id(), "host"),
    };
    let config_dir = std::env::var("LOCALAPPDATA").ok().map(|local| {
        PathBuf::from(local)
            .join("Archon")
            .join("Saved")
            .join("Config")
            .join("WindowsClient")
    });
    let plan = log_upload::plan_upload(&PlanInputs {
        session: session.as_ref(),
        game_dirs: game_dirs.clone(),
        logs_dir: logs_dir.clone(),
        idle_connection_dir: app
            .path()
            .app_local_data_dir()
            .ok()
            .map(|dir| dir.join("p2p-logs")),
        config_dir,
        host_starts: log_upload::read_host_starts(&logs_dir),
        account_id: &account_id,
        now_ms: log_upload::now_ms(),
        host_only_metadata: host_only_metadata(&upload_id, &account_id, &created_at),
        until_ms: selected.as_ref().and_then(|selected| selected.until_ms),
        next_offsets: selected
            .as_ref()
            .and_then(|selected| selected.next_offsets.as_ref()),
    });
    Ok(PreparedUpload {
        upload_id,
        upload_kind,
        created_at,
        session: selected,
        game_dirs,
        plan,
    })
}

/// [2026-11-08] One group of files of a planned upload (the launcher log, the client log, the game log, ...).
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlannedGroup {
    pub kind: SourceKind,
    pub files: Vec<String>,
    /// The bytes it would send before credential-like values are removed (each file's window, capped at its size limit).
    pub bytes: u64,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UploadPreview {
    pub upload_id: String,
    pub reference: String,
    pub upload_kind: String,
    /// `latest` or `older`; none for host logs.
    pub selection: Option<String>,
    pub newer_sessions: u32,
    pub since: String,
    pub until: Option<String>,
    pub groups: Vec<PlannedGroup>,
    pub total_bytes: u64,
    /// The most one upload sends; files past it are left out.
    pub budget_bytes: u64,
    /// Files that will not be sent, and why (no record of the session's lines, hosted by another account, ...).
    pub unavailable: Vec<FileProblem>,
    /// When this session's logs were last sent from this PC, and how often.
    pub sent_at: Option<String>,
    pub send_count: u32,
}

fn group_sources(sources: &[log_upload::Source]) -> Vec<PlannedGroup> {
    let mut groups: Vec<PlannedGroup> = Vec::new();
    for source in sources {
        let bytes = log_upload::planned_len(source);
        match groups.iter_mut().find(|group| group.kind == source.kind) {
            Some(group) => {
                group.files.push(source.name.clone());
                group.bytes += bytes;
            }
            None => groups.push(PlannedGroup {
                kind: source.kind,
                files: vec![source.name.clone()],
                bytes,
            }),
        }
    }
    groups
}

/// What the plan leaves out that a reader would look for: the game's own log of an earlier session the game no longer keeps.
fn unavailable_of(prepared: &PreparedUpload) -> Vec<FileProblem> {
    let mut unavailable: Vec<FileProblem> = prepared
        .plan
        .skipped
        .iter()
        .map(|skip| FileProblem {
            name: skip.name.clone(),
            reason: skip.reason.clone(),
        })
        .collect();
    let has_game_log = prepared
        .plan
        .sources
        .iter()
        .any(|source| source.kind == SourceKind::GameLog);
    if prepared.upload_kind == "play" && !has_game_log {
        unavailable.push(FileProblem {
            name: log_upload::GAME_LOG_NAME.to_string(),
            reason: "the game's own log of this session is no longer on this PC".to_string(),
        });
    }
    unavailable
}

fn preview_of(prepared: &PreparedUpload) -> UploadPreview {
    let groups = group_sources(&prepared.plan.sources);
    let sent = prepared
        .session
        .as_ref()
        .and_then(|session| log_upload::read_sent_record(&session.dir));
    UploadPreview {
        upload_id: prepared.upload_id.clone(),
        reference: log_upload::upload_reference(&prepared.upload_id),
        upload_kind: prepared.upload_kind.to_string(),
        selection: prepared
            .session
            .as_ref()
            .map(|session| session.selection.to_string()),
        newer_sessions: prepared
            .session
            .as_ref()
            .map_or(0, |session| session.newer_sessions),
        since: millis_to_stamp(prepared.plan.since_ms),
        until: prepared.plan.until_ms.map(millis_to_stamp),
        total_bytes: groups.iter().map(|group| group.bytes).sum(),
        groups,
        budget_bytes: log_upload::UPLOAD_BUDGET,
        unavailable: unavailable_of(prepared),
        sent_at: sent.as_ref().map(|sent| sent.sent_at.clone()),
        send_count: sent.as_ref().map_or(0, |sent| sent.send_count),
    }
}

fn upload_logs(
    app: &AppHandle,
    session_id: Option<&str>,
    note: Option<&str>,
) -> Result<UploadReport, String> {
    let prepared = prepare_upload(app, session_id)?;
    let player_note = log_upload::clean_player_note(note);
    let previous = prepared
        .session
        .as_ref()
        .and_then(|session| log_upload::read_sent_record(&session.dir));
    let send_count = previous.as_ref().map_or(0, |sent| sent.send_count) + 1;
    let reference = log_upload::upload_reference(&prepared.upload_id);
    let PreparedUpload {
        upload_id,
        upload_kind,
        created_at,
        session: selected,
        game_dirs,
        plan,
    } = prepared;
    let sources = plan.sources;

    let client = upload_client()?;
    let base = api_base_url();
    let total = sources.len() as u32 + 1;
    let mut report = UploadReport {
        upload_id: upload_id.clone(),
        upload_kind: upload_kind.to_string(),
        reference: reference.clone(),
        selection: selected
            .as_ref()
            .map(|session| session.selection.to_string()),
        uploaded: 0,
        total,
        failed: Vec::new(),
        skipped: plan
            .skipped
            .iter()
            .map(|skip| FileProblem {
                name: skip.name.clone(),
                reason: skip.reason.clone(),
            })
            .collect(),
        stopped: None,
    };
    let mut manifest_files = Vec::new();
    let mut sent_total: u64 = 0;

    for (index, source) in sources.iter().enumerate() {
        let _ = app.emit(
            LOG_UPLOAD_PROGRESS_EVENT,
            UploadProgress {
                index: index as u32 + 1,
                total,
                name: source.name.clone(),
            },
        );
        let mut entry = ManifestFile {
            name: source.name.clone(),
            kind: source.kind,
            status: "uploaded",
            reason: None,
            source_bytes: None,
            range_start: None,
            range_end: None,
            dropped_bytes: None,
            sent_bytes: 0,
            redactions: Default::default(),
        };
        if let Some(stopped) = &report.stopped {
            entry.status = "failed";
            entry.reason = Some(format!("not sent: {stopped}"));
            report.failed.push(FileProblem {
                name: source.name.clone(),
                reason: "not sent: the upload stopped".to_string(),
            });
            manifest_files.push(entry);
            continue;
        }
        let prepared = match log_upload::prepare(source) {
            Ok(prepared) => prepared,
            Err(_) => {
                entry.status = "failed";
                entry.reason = Some("couldn't read the file".to_string());
                report.failed.push(FileProblem {
                    name: source.name.clone(),
                    reason: "couldn't read the file".to_string(),
                });
                manifest_files.push(entry);
                continue;
            }
        };
        if let Some(window) = &prepared.window {
            entry.source_bytes = Some(window.source_len);
            entry.range_start = Some(window.start);
            entry.range_end = Some(window.end);
            entry.dropped_bytes = (window.dropped > 0).then_some(window.dropped);
        }
        entry.redactions = prepared.redactions.clone();
        let skip_reason = if prepared.bytes.is_empty() {
            Some("nothing written in this window".to_string())
        } else if sent_total + prepared.bytes.len() as u64 > log_upload::UPLOAD_BUDGET {
            Some(format!(
                "over the upload's {} MB limit",
                log_upload::UPLOAD_BUDGET / (1024 * 1024)
            ))
        } else {
            None
        };
        if let Some(reason) = skip_reason {
            entry.status = "skipped";
            entry.reason = Some(reason.clone());
            report.skipped.push(FileProblem {
                name: source.name.clone(),
                reason,
            });
            manifest_files.push(entry);
            continue;
        }
        let url = format!(
            "{base}/launcher/v1/logs/sessions/{upload_id}/{}",
            source.name
        );
        match put_file(app, &client, &url, &prepared.bytes) {
            Ok(()) => {
                entry.sent_bytes = prepared.bytes.len() as u64;
                sent_total += entry.sent_bytes;
                report.uploaded += 1;
            }
            Err(PutError::Failed(reason)) => {
                entry.status = "failed";
                entry.reason = Some(reason.clone());
                report.failed.push(FileProblem {
                    name: source.name.clone(),
                    reason,
                });
            }
            Err(PutError::Stop(reason)) => {
                entry.status = "failed";
                entry.reason = Some(reason.clone());
                report.failed.push(FileProblem {
                    name: source.name.clone(),
                    reason: reason.clone(),
                });
                report.stopped = Some(reason);
            }
        }
        manifest_files.push(entry);
    }

    // The manifest last, so it records what really happened to every file.
    let _ = app.emit(
        LOG_UPLOAD_PROGRESS_EVENT,
        UploadProgress {
            index: total,
            total,
            name: log_upload::MANIFEST_NAME.to_string(),
        },
    );
    if report.stopped.is_some() {
        report.failed.push(FileProblem {
            name: log_upload::MANIFEST_NAME.to_string(),
            reason: "not sent: the upload stopped".to_string(),
        });
        record_sent(selected.as_ref(), &report, send_count);
        return Ok(report);
    }
    let runtime_sha256 = game_dirs
        .iter()
        .map(|dir| dir.join("MysticParadox.dll"))
        .find(|dll| dll.is_file())
        .and_then(|dll| verify::hash_file_sha256_cached(&dll).ok());
    let manifest = log_upload::Manifest {
        schema: 2,
        upload_id: upload_id.clone(),
        upload_kind,
        created_at,
        since: millis_to_stamp(plan.since_ms),
        launcher_version: env!("CARGO_PKG_VERSION"),
        runtime_sha256,
        game_running: process::game_process_id().is_some(),
        files: manifest_files,
        skipped: plan.skipped.clone(),
        selection: selected.as_ref().map(|session| session.selection),
        newer_sessions: selected.as_ref().map(|session| session.newer_sessions),
        session_started_at: selected
            .as_ref()
            .map(|session| session.metadata.started_at.clone()),
        session_exited_at: selected
            .as_ref()
            .and_then(|session| session.metadata.exited_at.clone()),
        session_exit_code: selected
            .as_ref()
            .and_then(|session| session.metadata.exit_code),
        until: plan.until_ms.map(millis_to_stamp),
        player_note,
        reference,
        send_count,
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|_| "Couldn't write the upload manifest.".to_string())?;
    let url = format!(
        "{base}/launcher/v1/logs/sessions/{upload_id}/{}",
        log_upload::MANIFEST_NAME
    );
    match put_file(app, &client, &url, &manifest_bytes) {
        Ok(()) => report.uploaded += 1,
        Err(PutError::Failed(reason)) | Err(PutError::Stop(reason)) => {
            report.failed.push(FileProblem {
                name: log_upload::MANIFEST_NAME.to_string(),
                reason,
            })
        }
    }
    record_sent(selected.as_ref(), &report, send_count);
    Ok(report)
}

/// After a send that reached the server with at least one file: the session folder remembers it (`log-upload.json`).
fn record_sent(session: Option<&SelectedSession>, report: &UploadReport, send_count: u32) {
    let Some(session) = session else {
        return;
    };
    if report.uploaded == 0 {
        return;
    }
    log_upload::write_sent_record(
        &session.dir,
        &log_upload::SentRecord {
            sent_at: logs::iso8601_now(),
            reference: report.reference.clone(),
            send_count,
            uploaded: report.uploaded,
            total: report.total,
            failed: report.failed.len() as u32,
        },
    );
}

fn millis_to_stamp(millis: u64) -> String {
    logs::format_epoch_rfc3339((millis / 1000) as i64, (millis % 1000) as u32)
}

/// Uploads one of this account's Play sessions (`sessionId`; none = its newest) and that session's logs, or its host logs when it has
/// no session. `note`: what the player wrote about the problem (optional).
#[tauri::command]
pub async fn native_upload_logs(
    app: AppHandle,
    session_id: Option<String>,
    note: Option<String>,
) -> Result<UploadReport, String> {
    if UPLOAD_RUNNING.swap(true, Ordering::AcqRel) {
        return Err("An upload is already running.".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _running = UploadRunning;
        upload_logs(&app, session_id.as_deref(), note.as_deref())
    })
    .await
    .map_err(|_| "The upload task stopped unexpectedly.".to_string())?
}

/// [2026-11-08] What `native_upload_logs` would send for this session (none = the newest), without sending anything.
#[tauri::command]
pub async fn native_plan_session_upload(
    app: AppHandle,
    session_id: Option<String>,
) -> Result<UploadPreview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        prepare_upload(&app, session_id.as_deref()).map(|prepared| preview_of(&prepared))
    })
    .await
    .map_err(|_| "The upload check stopped unexpectedly.".to_string())?
}

static CHECK_RUNNING: AtomicBool = AtomicBool::new(false);

/// [2026-10-22] Settings' connection check (launch/connection_check.rs): reads, reports and writes `connection-check.log`,
/// which Upload logs sends. Changes nothing on the PC.
#[tauri::command]
pub async fn native_connection_check(
    app: AppHandle,
) -> Result<crate::launch::connection_check::ConnectionReport, String> {
    if CHECK_RUNNING.swap(true, Ordering::AcqRel) {
        return Err("A connection check is already running.".to_string());
    }
    let result = tauri::async_runtime::spawn_blocking(move || {
        let client = crate::commands::auth::http_client()?;
        let target = servers::active_target(&app);
        let game_dir = target.install_dir().ok();
        // [2026-10-28] Which Dauntless the folder holds, its game program checked against the signed list when it can be had.
        let game_build = target
            .exe_path
            .as_deref()
            .and_then(|exe| crate::launch::game_files::install_root(exe).ok())
            .map(|root| {
                let list = crate::launch::game_files::load_list(&app).ok();
                crate::launch::game_build::check(&root, list.as_ref(), true)
            });
        Ok(crate::launch::connection_check::run(
            &client,
            api_base_url(),
            game_dir,
            game_build,
            // [2026-10-29] Whether the runtime ran in the newest Play session (recorded when that game exited).
            logs::latest_session_dir(&app)
                .ok()
                .flatten()
                .and_then(|dir| logs::runtime_loaded(&dir)),
            logs::logs_dir(),
            env!("CARGO_PKG_VERSION"),
        ))
    })
    .await
    .map_err(|_| "The connection check stopped unexpectedly.".to_string());
    CHECK_RUNNING.store(false, Ordering::Release);
    result?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recent_sessions_are_this_accounts_newest_first() {
        let root = std::env::temp_dir().join(format!(
            "mysticparadox-sessions-test-{}",
            std::process::id()
        ));
        let write = |id: &str, account: &str, started: &str| {
            let dir = root.join(id);
            fs::create_dir_all(&dir).unwrap();
            // Written before the server list existed: no `authScope`, so the official scope's.
            let metadata = serde_json::json!({
                "launchSessionId": id, "startedAt": started, "accountId": account, "displayName": "x",
                "gameExePath": "x", "channel": "stable", "exitCode": 0, "exitedAt": started
            });
            fs::write(dir.join("metadata.json"), metadata.to_string()).unwrap();
        };
        write("a", "me", "2026-10-01T10:00:00.000Z");
        write("b", "me", "2026-10-03T10:00:00.000Z");
        write("c", "someone-else", "2026-10-04T10:00:00.000Z");
        write("d", "me", "2026-10-02T10:00:00.000Z");
        fs::create_dir_all(root.join("no-metadata")).unwrap();

        let ids: Vec<String> = read_recent_sessions(&root, "official", "me", 2)
            .into_iter()
            .map(|s| s.id)
            .collect();
        assert_eq!(ids, vec!["b".to_string(), "d".to_string()]);
        assert!(read_recent_sessions(&root.join("missing"), "official", "me", 5).is_empty());
        // The upload takes this account's newest session, never the other account's newer one.
        let selected = select_session(&root, "me", None).unwrap().unwrap();
        assert_eq!(selected.dir.file_name().unwrap(), "b");
        assert_eq!(selected.metadata.game_exe_path.as_deref(), Some("x"));
        assert_eq!(selected.selection, "latest");
        // ... and its files end where the other account's later session began (a shared PC).
        assert_eq!(
            selected.until_ms,
            log_upload::parse_utc_stamp_ms("2026-10-04T10:00:00.000Z")
        );
        assert!(select_session(&root, "nobody", None).unwrap().is_none());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn an_earlier_session_is_chosen_by_id_and_ends_at_the_next_one() {
        let root = std::env::temp_dir().join(format!(
            "mysticparadox-sessions-select-test-{}",
            std::process::id()
        ));
        let write = |id: &str, account: &str, started: &str| {
            let dir = root.join(id);
            fs::create_dir_all(&dir).unwrap();
            let metadata = serde_json::json!({
                "launchSessionId": id, "startedAt": started, "accountId": account, "displayName": "x",
                "gameExePath": "x", "channel": "stable", "exitCode": 3221225477u32, "exitedAt": started,
                "serverName": "Tempest's Realm", "launcherVersion": "0.1.105"
            });
            fs::write(dir.join("metadata.json"), metadata.to_string()).unwrap();
        };
        write("aaaaaaaa-0001", "me", "2026-11-01T10:00:00.000Z");
        write("bbbbbbbb-0002", "someone-else", "2026-11-02T10:00:00.000Z");
        write("cccccccc-0003", "me", "2026-11-03T10:00:00.000Z");
        write("dddddddd-0004", "me", "2026-11-04T10:00:00.000Z");

        let older = select_session(&root, "me", Some("aaaaaaaa-0001"))
            .unwrap()
            .unwrap();
        assert_eq!(older.selection, "older");
        assert_eq!(older.newer_sessions, 2);
        // The next session on this PC is another account's: the window ends there.
        assert_eq!(
            older.until_ms,
            log_upload::parse_utc_stamp_ms("2026-11-02T10:00:00.000Z")
        );
        let newest = select_session(&root, "me", Some("dddddddd-0004"))
            .unwrap()
            .unwrap();
        assert_eq!(newest.selection, "latest");
        assert_eq!(newest.until_ms, None);
        // Another account's session, or one that is gone, is refused.
        assert!(select_session(&root, "me", Some("bbbbbbbb-0002")).is_err());
        assert!(select_session(&root, "me", Some("eeeeeeee-0005")).is_err());

        // The list carries what the session played on, its reference and whether it was sent.
        log_upload::write_sent_record(
            &root.join("cccccccc-0003"),
            &log_upload::SentRecord {
                sent_at: "2026-11-05T10:00:00.000Z".to_string(),
                reference: "CCCC-CCCC".to_string(),
                send_count: 2,
                uploaded: 7,
                total: 8,
                failed: 1,
            },
        );
        let listed = read_recent_sessions(&root, "official", "me", 10);
        assert_eq!(listed.len(), 3);
        assert_eq!(listed[0].reference, "DDDD-DDDD");
        assert_eq!(listed[0].server_name.as_deref(), Some("Tempest's Realm"));
        assert_eq!(listed[0].launcher_version.as_deref(), Some("0.1.105"));
        assert!(listed[0].uploadable);
        assert_eq!(listed[0].logs_sent_at, None);
        assert_eq!(listed[1].logs_send_count, 2);
        assert_eq!(listed[1].logs_failed, 1);
        assert_eq!(
            listed[1].logs_sent_at.as_deref(),
            Some("2026-11-05T10:00:00.000Z")
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_clean_up_takes_this_accounts_old_sessions_and_keeps_its_newest() {
        let root =
            std::env::temp_dir().join(format!("mysticparadox-cleanup-test-{}", std::process::id()));
        let write = |id: &str, account: &str, started: &str| {
            let dir = root.join(id);
            fs::create_dir_all(&dir).unwrap();
            let metadata = serde_json::json!({
                "launchSessionId": id, "startedAt": started, "accountId": account, "displayName": "x",
                "gameExePath": "x", "channel": "stable", "exitCode": 0, "exitedAt": started
            });
            fs::write(dir.join("metadata.json"), metadata.to_string()).unwrap();
            fs::write(dir.join("launcher.log"), "0123456789").unwrap();
        };
        write("old-1", "me", "2026-10-01T10:00:00.000Z");
        write("old-2", "me", "2026-10-02T10:00:00.000Z");
        write("old-other", "someone-else", "2026-10-01T10:00:00.000Z");
        write("recent", "me", "2026-11-07T10:00:00.000Z");
        let cutoff = log_upload::parse_utc_stamp_ms("2026-11-01T00:00:00.000Z").unwrap();
        let names = |list: Vec<PathBuf>| -> Vec<String> {
            list.iter()
                .map(|dir| dir.file_name().unwrap().to_string_lossy().into_owned())
                .collect()
        };
        assert_eq!(
            names(cleanup_candidates(&root, "me", cutoff)),
            vec!["old-1".to_string(), "old-2".to_string()]
        );
        // Every session old: the newest one is still kept.
        fs::remove_dir_all(root.join("recent")).unwrap();
        assert_eq!(
            names(cleanup_candidates(&root, "me", cutoff)),
            vec!["old-1".to_string()]
        );
        assert_eq!(
            folder_bytes(&root.join("old-1")),
            10 + fs::metadata(root.join("old-1").join("metadata.json"))
                .unwrap()
                .len()
        );
        assert!(cleanup_candidates(&root.join("missing"), "me", cutoff).is_empty());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn a_plan_is_grouped_by_kind_with_its_bytes() {
        let dir = std::env::temp_dir().join(format!(
            "mysticparadox-plan-groups-test-{}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a.log");
        let b = dir.join("b.log");
        fs::write(&a, "0123456789\n").unwrap();
        fs::write(&b, "01234\n").unwrap();
        let source = |name: &str, kind, path: &Path, start| log_upload::Source {
            name: name.to_string(),
            kind,
            body: log_upload::Body::File {
                path: path.to_path_buf(),
                start,
                end: None,
                max: 1024,
                live: true,
            },
            redaction: log_upload::Redaction::Text,
        };
        let groups = group_sources(&[
            source("p2p-a.log", SourceKind::Connection, &a, None),
            source("launcher.log", SourceKind::Launcher, &b, None),
            source("p2p-b.log", SourceKind::Connection, &b, Some(2)),
        ]);
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0].kind, SourceKind::Connection);
        assert_eq!(groups[0].files, vec!["p2p-a.log", "p2p-b.log"]);
        assert_eq!(groups[0].bytes, 11 + 4);
        assert_eq!(groups[1].bytes, 6);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn recent_sessions_never_cross_server_scopes() {
        let root = std::env::temp_dir().join(format!(
            "mysticparadox-sessions-scope-test-{}",
            std::process::id()
        ));
        let write = |id: &str, scope: Option<&str>, started: &str| {
            let dir = root.join(id);
            fs::create_dir_all(&dir).unwrap();
            let mut metadata = serde_json::json!({
                "launchSessionId": id, "startedAt": started, "accountId": "me", "displayName": "x",
                "gameExePath": "x", "channel": "stable", "exitCode": 0, "exitedAt": started
            });
            if let Some(scope) = scope {
                metadata["authScope"] = scope.into();
            }
            fs::write(dir.join("metadata.json"), metadata.to_string()).unwrap();
        };
        write("old", None, "2026-10-01T10:00:00.000Z");
        write("official", Some("official"), "2026-10-02T10:00:00.000Z");
        write(
            "local-a",
            Some("s-aaaaaaaaaaaa"),
            "2026-10-03T10:00:00.000Z",
        );
        write(
            "local-b",
            Some("s-bbbbbbbbbbbb"),
            "2026-10-04T10:00:00.000Z",
        );
        let ids = |scope: &str| -> Vec<String> {
            read_recent_sessions(&root, scope, "me", 10)
                .into_iter()
                .map(|s| s.id)
                .collect()
        };
        assert_eq!(
            ids("official"),
            vec!["official".to_string(), "old".to_string()]
        );
        assert_eq!(ids("s-aaaaaaaaaaaa"), vec!["local-a".to_string()]);
        assert_eq!(ids("s-bbbbbbbbbbbb"), vec!["local-b".to_string()]);
        // Only the official network's sessions may be uploaded to it: the newer local sessions are passed over.
        let selected = select_session(&root, "me", None).unwrap().unwrap();
        assert_eq!(selected.dir.file_name().unwrap(), "official");
        assert!(select_session(&root, "me", Some("local-a")).is_err());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn refusals_that_apply_to_every_file_stop_the_upload() {
        for (status, code) in [
            (403, Some("AUTH_TESTER_REQUIRED")),
            (403, Some("LOG_UPLOAD_PRIVACY_REQUIRED")),
            (429, Some("LOG_UPLOAD_RATE_LIMITED")),
            (413, Some("LOG_UPLOAD_QUOTA")),
            (429, None),
            (401, None),
        ] {
            assert!(
                matches!(classify_refusal(status, code), PutError::Stop(_)),
                "{status} {code:?}"
            );
        }
        for (status, code) in [
            (400, Some("AUTH_VALIDATION_FAILED")),
            (500, None),
            (413, None),
        ] {
            assert!(
                matches!(classify_refusal(status, code), PutError::Failed(_)),
                "{status} {code:?}"
            );
        }
    }

    #[test]
    fn a_host_only_upload_names_itself_in_its_metadata() {
        let bytes = host_only_metadata("abcdef12-0000", "acct1", "2026-10-17T10:00:00.000Z");
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["launchSessionId"], "abcdef12-0000");
        assert_eq!(value["uploadKind"], "host");
        assert_eq!(value["authScope"], "official");
        assert_eq!(
            millis_to_stamp(1_700_000_000_123),
            "2023-11-14T22:13:20.123Z"
        );
    }
}
