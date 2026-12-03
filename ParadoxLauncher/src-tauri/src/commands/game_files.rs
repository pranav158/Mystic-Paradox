//! [2026-10-20] Library's "Game files": check the selected server's game folder against the signed list of a clean install
//! (launch/game_files.rs), quickly (names and sizes) or fully (every file hashed), and the Clean up: config lines pointing at other
//! servers removed (a copy kept), a `Game.ini` with settings moved aside whole, other projects' files moved into
//! `MysticParadox-Removed\<time>\`, then our runtime repaired.

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::launch::game_build::{self, BuildVerdict, GameBuild};
use crate::launch::game_files::{
    self, allowed_hosts, config_issues, effective_mode, install_root, load_list, move_extras,
    refusal, scan, stamp_now, ConfigIssue, GameFilesScan, MovedExtras,
};
use crate::launch::logs::iso8601_now;
use crate::launch::process;
use crate::servers;

/// Progress of a full check: files hashed so far, of all.
pub const GAME_FILES_PROGRESS_EVENT: &str = "game-files-progress";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameFilesProgress {
    pub done: usize,
    pub total: usize,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameFilesReport {
    pub checked_at: String,
    /// block, warn or off.
    pub mode: String,
    pub full: bool,
    /// False when no signed list could be had (an older server and no copy): nothing was checked.
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
    pub scan: GameFilesScan,
    /// [2026-10-28] Which Dauntless the folder holds (launch/game_build.rs), read with or without the signed list.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build: Option<GameBuild>,
    pub config_issues: Vec<ConfigIssue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moved: Option<MovedExtras>,
    /// The Clean up's runtime repair failed (its message); absent when it ran fine or did not run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_error: Option<String>,
    /// The folder is clean (nothing extra, missing or changed, no foreign config line).
    pub clean: bool,
    /// What Play and Start realm say about this folder, without the code; absent when they would start.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refusal: Option<String>,
}

fn policy_mode(app: &AppHandle) -> Option<String> {
    crate::commands::auth::fetch_policy_cached(app)
        .ok()
        .and_then(|policy| policy.game_files)
}

fn game_root(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let target = servers::active_target(app);
    if !target.uses_official_feed() {
        return Err(
            "This server's files are its own: the launcher does not check them.".to_string(),
        );
    }
    let exe = target
        .exe_path
        .clone()
        .ok_or_else(|| "Locate your Dauntless installation first.".to_string())?;
    install_root(&exe)
}

fn report(app: &AppHandle, full: bool, fix: bool) -> Result<GameFilesReport, String> {
    let root = game_root(app)?;
    let mut out = GameFilesReport {
        checked_at: iso8601_now(),
        full,
        ..Default::default()
    };
    let list = match load_list(app) {
        Ok(list) => list,
        Err(error) => {
            out.build = Some(game_build::check(&root, None, true));
            out.mode = "off".to_string();
            out.unavailable_reason = Some(error);
            return Ok(out);
        }
    };
    let build = game_build::check(&root, Some(&list), true);
    out.available = true;
    out.mode = effective_mode(policy_mode(app).as_deref(), &list.mode).to_string();
    let stamp = stamp_now();
    out.config_issues = config_issues(&root, &allowed_hosts(), fix.then_some(stamp.as_str()));
    let mut found = scan(&root, &list)?;
    if fix && !found.extras.is_empty() {
        let moved = move_extras(&root, &found.extras, &stamp);
        found = scan(&root, &list)?;
        out.moved = Some(moved);
    }
    if full {
        let app = app.clone();
        game_files::hash_check(&root, &list, &mut found, &move |done, total| {
            if done == total || done % 10 == 0 {
                let _ = app.emit(GAME_FILES_PROGRESS_EVENT, GameFilesProgress { done, total });
            }
        });
    }
    out.refusal = refusal(&found).map(|text| {
        text.split_once(": ")
            .map_or(text.clone(), |(_, rest)| rest.to_string())
    });
    // [2026-10-28] Another release's files all differ: the version is the one thing to say about it.
    if build.verdict == BuildVerdict::OtherVersion {
        out.refusal = Some(build.summary.clone());
    }
    out.clean = out.refusal.is_none()
        && build.verdict != BuildVerdict::Changed
        && (fix || out.config_issues.is_empty());
    out.build = Some(build);
    out.scan = found;
    Ok(out)
}

/// [2026-10-20] The Windows hosts file's lines that send our servers' or the co-op relay's names elsewhere (launch/hosts_file.rs).
/// Read only: changing the file needs an administrator, so the launcher shows the lines and how to remove them.
#[tauri::command]
pub async fn check_hosts_file() -> Result<crate::launch::hosts_file::HostsReport, String> {
    tauri::async_runtime::spawn_blocking(crate::launch::hosts_file::check)
        .await
        .map_err(|_| "The hosts file check stopped unexpectedly.".to_string())
}

/// Checks the selected server's game folder: names and sizes, or with `full` every file's SHA-256 (a few minutes; progress events).
#[tauri::command]
pub async fn check_game_files(app: AppHandle, full: bool) -> Result<GameFilesReport, String> {
    tauri::async_runtime::spawn_blocking(move || report(&app, full, false))
        .await
        .map_err(|_| "The game files check stopped unexpectedly.".to_string())?
}

/// The Clean up: config lines pointing at other servers removed (a copy kept), extra files moved aside, then our runtime repaired
/// (files of ours that were changed or missing come back from the signed feed). Refused while the game or a realm runs: files in use
/// cannot be moved.
#[tauri::command]
pub async fn clean_game_files(app: AppHandle) -> Result<GameFilesReport, String> {
    #[cfg(mystic_p2p)]
    let hosting = crate::p2p::hosting_active();
    #[cfg(not(mystic_p2p))]
    let hosting = false;
    if hosting || process::is_dauntless_process_running()? {
        return Err(
            "Close Dauntless and stop your realm first: files in use cannot be moved.".to_string(),
        );
    }
    let worker = app.clone();
    let mut out = tauri::async_runtime::spawn_blocking(move || report(&worker, false, true))
        .await
        .map_err(|_| "The clean up stopped unexpectedly.".to_string())??;
    if out.available {
        let channel = crate::commands::auth::fetch_policy_cached(&app)
            .map(|policy| policy.channel)
            .unwrap_or_else(|_| "stable".to_string());
        if let Err(error) =
            crate::commands::updates::install_runtime_update(app.clone(), channel).await
        {
            out.runtime_error = Some(error);
            out.clean = false;
        }
    }
    Ok(out)
}
