// Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
// Licensed under the GNU Affero General Public License v3.0.
//
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.

// [2026-10-19] The test server: a second backend where staff try new backend code while players stay on the main
// server. Its address is compiled in (MYSTICPARADOX_TEST_API_BASE_URL, set by build-profiles/official.json); a build without it
// has no test server. The switch is a file in the app config dir (`test-server.json`), read once at startup:
//   * on: every official-scope call goes to the test server (`commands::auth::api_base_url`: sign-in, policy, feed, Guard, co-op,
//     realms), the game and the servers this PC hosts get its address (MYSTICPARADOX_BACKEND_URL), and the sign-in is saved
//     apart from the main server's (`store_names`), so switching never mixes the two accounts' tokens;
//   * off: exactly as before.
// Switching writes the file and restarts the launcher (never while a game runs or this PC hosts): a process never holds both
// servers' state. The restarted launcher waits for this one to exit (`RELAUNCH_ARG`, single_instance.rs) instead of handing
// its start to it.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

const SWITCH_FILE: &str = "test-server.json";
/// Passed to the restarted launcher: wait for the old process instead of handing over to it.
pub const RELAUNCH_ARG: &str = "--relaunch";

static ACTIVE: AtomicBool = AtomicBool::new(false);
/// [2026-10-26] The switch is on but the test server did not answer at startup: this run uses the main server.
static FELL_BACK: AtomicBool = AtomicBool::new(false);
/// How long the startup check waits for the test server.
const REACH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

#[derive(Default, Deserialize, Serialize)]
struct SwitchFile {
    #[serde(default)]
    enabled: bool,
}

/// The compiled-in test server address (`scheme://host`), or None for a build without one.
pub fn test_server_url() -> Option<&'static str> {
    option_env!("MYSTICPARADOX_TEST_API_BASE_URL")
        .map(str::trim)
        .filter(|url| crate::servers::normalize_backend_url(url).as_deref() == Ok(*url))
}

/// Whether this run talks to the test server.
pub fn is_active() -> bool {
    ACTIVE.load(Ordering::Relaxed) && test_server_url().is_some()
}

/// The address the game and hosted servers must use instead of the built-in one, while the test server is on.
pub fn game_backend_url() -> Option<&'static str> {
    if is_active() {
        test_server_url()
    } else {
        None
    }
}

fn switch_path(dir: &Path) -> PathBuf {
    dir.join(SWITCH_FILE)
}

/// Pure: the switch saved in `dir` (missing or damaged = off).
pub(crate) fn read_switch(dir: &Path) -> bool {
    std::fs::read(switch_path(dir))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<SwitchFile>(&bytes).ok())
        .map(|file| file.enabled)
        .unwrap_or(false)
}

/// Pure: writes the switch (temp file + rename).
pub(crate) fn write_switch(dir: &Path, enabled: bool) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let temporary = dir.join(format!("{SWITCH_FILE}.tmp"));
    let bytes = serde_json::to_vec(&SwitchFile { enabled }).map_err(|e| e.to_string())?;
    std::fs::write(&temporary, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&temporary, switch_path(dir)).map_err(|e| e.to_string())
}

/// Reads the switch once, before anything calls a backend (lib.rs setup, first thing).
/// [2026-10-26] With the switch
/// on, the test server's status route must answer within REACH_TIMEOUT; otherwise this run uses the main server (its own sign-in,
/// kept apart) and says so. The switch stays on: the next start tries the test server again.
pub fn init(app: &AppHandle) {
    let on = test_server_url().is_some()
        && app
            .path()
            .app_config_dir()
            .map(|dir| read_switch(&dir))
            .unwrap_or(false);
    let reachable = on && test_server_url().is_some_and(reachable);
    if on && !reachable {
        FELL_BACK.store(true, Ordering::Relaxed);
        crate::launch::logs::append_shutdown_log("test server switch: the test server did not answer at startup; this run uses the main server");
    }
    ACTIVE.store(on && reachable, Ordering::Relaxed);
}

/// Whether the test server answers its status route (any HTTP answer below 500).
fn reachable(url: &str) -> bool {
    reqwest::blocking::Client::builder()
        .connect_timeout(REACH_TIMEOUT)
        .timeout(REACH_TIMEOUT)
        .build()
        .ok()
        .and_then(|client| client.get(format!("{url}/launcher/v1/status")).send().ok())
        .is_some_and(|response| response.status().as_u16() < 500)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTestServerStatus {
    /// This build has a test server.
    pub available: bool,
    /// This run talks to it.
    pub active: bool,
    /// [2026-10-26] The switch is on but the test server did not answer at startup: this run uses the main server.
    pub fell_back: bool,
}

#[tauri::command]
pub fn native_test_server_status() -> NativeTestServerStatus {
    NativeTestServerStatus {
        available: test_server_url().is_some(),
        active: is_active(),
        fell_back: FELL_BACK.load(Ordering::Relaxed),
    }
}

/// Turns the test server on or off and restarts the launcher. Refused while a game runs or this PC hosts a realm (a restart
/// would end them), and when this build has no test server.
#[tauri::command]
pub fn native_set_test_server(app: AppHandle, enabled: bool) -> Result<(), String> {
    if test_server_url().is_none() {
        return Err("This launcher has no test server.".to_string());
    }
    // [2026-10-26] After a startup fallback this run already uses the main server: turning the switch off only saves it.
    if !enabled && FELL_BACK.load(Ordering::Relaxed) {
        let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
        write_switch(&dir, false)?;
        FELL_BACK.store(false, Ordering::Relaxed);
        return Ok(());
    }
    if enabled == is_active() {
        return Ok(());
    }
    let game_running = crate::launch::process::is_game_running().unwrap_or(true);
    #[cfg(mystic_p2p)]
    let hosting = crate::p2p::hosting_active();
    #[cfg(not(mystic_p2p))]
    let hosting = false;
    if game_running {
        return Err("Close the game first: switching servers restarts the launcher.".to_string());
    }
    if hosting {
        return Err("Stop hosting first: switching servers restarts the launcher.".to_string());
    }
    // [2026-10-21] Sign in there with this run's main-server sign-in
    // first, so the restarted launcher finds a session; a refusal only means the usual sign-in screen there.
    if enabled {
        if let Some(url) = test_server_url() {
            let outcome = match hand_off_to_test_server(&app, url) {
                Ok(()) => "signed in with the main server's sign-in".to_string(),
                Err(reason) => format!("no sign-in carried over ({reason}); sign in there by hand"),
            };
            crate::launch::logs::append_shutdown_log(&format!("test server switch: {outcome}"));
        }
    }
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    write_switch(&dir, enabled)?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    std::process::Command::new(exe)
        .arg(RELAUNCH_ARG)
        .spawn()
        .map_err(|e| {
            format!(
                "The launcher could not restart itself ({e}). Start it again to finish the switch."
            )
        })?;
    app.exit(0);
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HandoffSession {
    refresh_token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HandoffRequest<'a> {
    main_access_token: &'a str,
    device_id: &'a str,
    device_name: &'a str,
}

/// [2026-10-21] Signs this account in on the test server with the main server's sign-in (backend `testServer/mainHandoff.ts`: the test
/// server asks the main server who it is and whether it is offered the test server, copies the account if needed) and saves that
/// session under the test server's names. Runs before the switch, while this run still talks to the main server.
fn hand_off_to_test_server(app: &AppHandle, test_url: &str) -> Result<(), String> {
    let main_token = crate::commands::auth::current_access_token(app)?;
    let response = crate::commands::auth::http_client()?
        .post(format!("{test_url}/launcher/v1/auth/main-handoff"))
        .json(&HandoffRequest {
            main_access_token: &main_token,
            device_id: "native-windows-launcher",
            device_name: "Windows PC",
        })
        .send()
        .map_err(|_| "the test server did not answer".to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "the test server answered {}",
            response.status().as_u16()
        ));
    }
    let session: HandoffSession = response
        .json()
        .map_err(|_| "the test server's answer was not a session".to_string())?;
    crate::auth::secure_store::save_named(
        app,
        &crate::auth::scope::test_server_store_names(),
        &session.refresh_token,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_switch_file_reads_off_when_missing_or_damaged_and_round_trips() {
        let dir = std::env::temp_dir().join(format!("mp-test-server-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(!read_switch(&dir));
        write_switch(&dir, true).unwrap();
        assert!(read_switch(&dir));
        write_switch(&dir, false).unwrap();
        assert!(!read_switch(&dir));
        std::fs::write(dir.join(SWITCH_FILE), b"{not json").unwrap();
        assert!(!read_switch(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
