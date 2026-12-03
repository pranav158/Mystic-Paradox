use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::OnceLock;
use tauri::AppHandle;

use crate::commands::auth::{current_access_token, fetch_policy_cached, invalidate_access_token};
use crate::install::download;
use crate::install::os_errors::explain;
use crate::install::verify;
use crate::launch::process;
use crate::servers::{self, ServerTarget};

// "stable" manifests/downloads stay unauthenticated server-side; "beta"/"dev" now require a
// signed-in tester (see requireTesterForNonStableChannel in ParadoxBackend's
// routes/launcherUpdates.ts), so fetch a bearer token for those channels only.
// current_access_token may refresh with reqwest::blocking, so it runs on a blocking thread
// even though this file otherwise uses the async reqwest client.
async fn bearer_token_for_channel(
    app: &AppHandle,
    channel: &str,
) -> Result<Option<String>, String> {
    if channel == "stable" {
        return Ok(None);
    }
    let app = app.clone();
    let token = tauri::async_runtime::spawn_blocking(move || current_access_token(&app))
        .await
        .map_err(|_| "The account session task stopped unexpectedly.".to_string())??;
    Ok(Some(token))
}

/// The channel manifest plus the bearer token that fetched it (reused for the downloads).
/// A cached access token can be rejected after a sign-out elsewhere; drop it and retry once.
async fn fetch_channel_manifest(
    app: &AppHandle,
    channel: &str,
) -> Result<(Option<RuntimeManifest>, Option<String>), String> {
    let token = bearer_token_for_channel(app, channel).await?;
    match fetch_manifest(channel, token.as_deref()).await? {
        ManifestFetch::Found(manifest) => Ok((Some(manifest), token)),
        ManifestFetch::Missing => Ok((None, token)),
        ManifestFetch::Unauthorized => {
            invalidate_access_token();
            let token = bearer_token_for_channel(app, channel).await?;
            match fetch_manifest(channel, token.as_deref()).await? {
                ManifestFetch::Found(manifest) => Ok((Some(manifest), token)),
                ManifestFetch::Missing => Ok((None, token)),
                ManifestFetch::Unauthorized => {
                    Err("Your session expired. Sign in again.".to_string())
                }
            }
        }
    }
}

pub(crate) const TARGET_CHANGELIST: u32 = 647472;

/// The runtime feed: MYSTICPARADOX_RUNTIME_ENDPOINT at build time, else the feed of the build's own server
/// (`<api_base_url>/launcher/v1/runtime`). [2026-10-16] No server is named here (see `api_base_url`).
fn runtime_endpoint() -> &'static str {
    static ENDPOINT: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    ENDPOINT.get_or_init(|| match option_env!("MYSTICPARADOX_RUNTIME_ENDPOINT") {
        // [2026-10-19] The test server serves the same signed feed; its runtime route checks its own sessions.
        Some(_) if crate::auth::test_server::is_active() => format!(
            "{}/launcher/v1/runtime",
            super::auth::api_base_url().trim_end_matches('/')
        ),
        Some(endpoint) => endpoint.to_string(),
        None => format!(
            "{}/launcher/v1/runtime",
            super::auth::api_base_url().trim_end_matches('/')
        ),
    })
}

/// The Ed25519 key runtime updates are signed with: MYSTICPARADOX_RUNTIME_PUBLIC_KEY_B64 at build time. A release build
/// must be given it (each server signs its own runtime); a debug build falls back to the Mystic Paradox public key.
#[cfg(debug_assertions)]
fn runtime_update_public_key_b64() -> &'static str {
    // Public key only. The matching private key is kept outside the repository and
    // is used exclusively by scripts/publish-runtime-update.mjs.
    option_env!("MYSTICPARADOX_RUNTIME_PUBLIC_KEY_B64")
        .unwrap_or("3ZMtA7qUgs1F+1NQs2kmSG2zbOvXfjsh6+axI6eC/tc=")
}

#[cfg(not(debug_assertions))]
fn runtime_update_public_key_b64() -> &'static str {
    env!(
        "MYSTICPARADOX_RUNTIME_PUBLIC_KEY_B64",
        "A release build needs the runtime signing public key of its server: set MYSTICPARADOX_RUNTIME_PUBLIC_KEY_B64 \
         (scripts/configure-selfhost.ps1 does; the official release applies build-profiles/official.json)."
    )
}

/// Downloads must come over HTTPS from the feed's own host and port.
fn is_approved_runtime_url_for(endpoint: &str, candidate: &str) -> bool {
    let (Ok(endpoint), Ok(candidate)) = (Url::parse(endpoint), Url::parse(candidate)) else {
        return false;
    };
    candidate.scheme() == "https"
        && endpoint.scheme() == "https"
        && candidate.host_str() == endpoint.host_str()
        && candidate.port_or_known_default() == endpoint.port_or_known_default()
}

fn is_approved_runtime_url(candidate: &str) -> bool {
    is_approved_runtime_url_for(runtime_endpoint(), candidate)
}
/// [2026-11-01] Runtime and extra-file downloads: time to connect, and the longest wait for the next bytes.
const DOWNLOAD_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);
const DOWNLOAD_STALL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

const MAX_RUNTIME_BYTES: usize = 200 * 1024 * 1024;
pub(crate) const RUNTIME_DLL_NAME: &str = "MysticParadox.dll";

pub(crate) fn runtime_install_lock() -> &'static std::sync::Arc<tokio::sync::Mutex<()>> {
    static LOCK: OnceLock<std::sync::Arc<tokio::sync::Mutex<()>>> = OnceLock::new();
    LOCK.get_or_init(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
}

/// Best-effort first-pass repair started from native launcher setup. This intentionally has no
/// user-visible failure state: if the account/session, saved install, network, or update server is
/// unavailable during startup, Play performs the authoritative second verification/repair pass.
/// We resolve the signed-in account's current policy first so tester accounts do not briefly
/// install the stable runtime before Home/Play switches them back to beta/dev.
pub fn start_runtime_prefetch(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        // [2026-10-13 realms S1] Only the selected server's own folder, and never a local server's: its runtime files
        // are the realm's own, so the feed is not used for it.
        let target = servers::active_target(&app);
        if !target.uses_official_feed() || target.exe_path.is_none() {
            return;
        }
        let policy_app = app.clone();
        let channel = match tauri::async_runtime::spawn_blocking(move || {
            fetch_policy_cached(&policy_app).map(|policy| policy.channel)
        })
        .await
        {
            Ok(Ok(channel)) => channel,
            _ => return,
        };

        if let Err(error) = install_runtime_update(app, channel).await {
            eprintln!("[runtime prefetch] deferred until Play: {error}");
        }
        // [2026-10-19] The co-op switch reads the installed co-op files: read it again with what is installed now.
        #[cfg(mystic_p2p)]
        crate::p2p::recheck_switch_soon();
    });
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeManifest {
    version: String,
    target_changelist: u32,
    size: usize,
    sha256: String,
    signature: String,
    url: String,
    #[serde(default)]
    extra_files: Vec<ExtraFile>,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ExtraFile {
    name: String,
    size: usize,
    sha256: String,
    signature: String,
    url: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeUpdateStatus {
    pub available: bool,
    pub version: Option<String>,
    pub current_sha256: Option<String>,
    pub latest_sha256: Option<String>,
    pub size: Option<usize>,
    /// [2026-10-13 realms S1] False for a local server: its runtime files are the realm's own, the launcher does not
    /// fetch, check or write ours there, and every other field is empty.
    pub feed_managed: bool,
}

/// The answer for a server whose files our feed does not manage.
fn unmanaged_status() -> RuntimeUpdateStatus {
    RuntimeUpdateStatus {
        available: false,
        version: None,
        current_sha256: None,
        latest_sha256: None,
        size: None,
        feed_managed: false,
    }
}

struct InstalledRuntimeState {
    current_hash: Option<String>,
    main_current: bool,
    all_current: bool,
}

fn installed_runtime_state(
    directory: &Path,
    manifest: &RuntimeManifest,
) -> Result<InstalledRuntimeState, String> {
    let current_path = directory.join(RUNTIME_DLL_NAME);
    let current_hash = current_path
        .is_file()
        .then(|| verify::hash_file_sha256(&current_path))
        .transpose()?;
    let main_current = current_path
        .metadata()
        .map(|metadata| metadata.len() == manifest.size as u64)
        .unwrap_or(false)
        && current_hash
            .as_deref()
            .map(|hash| hash.eq_ignore_ascii_case(&manifest.sha256))
            .unwrap_or(false);
    let mut all_current = main_current;

    for extra in &manifest.extra_files {
        if !is_safe_extra_name(&extra.name) {
            return Err("The update lists an unsafe file name.".to_string());
        }
        let path = directory.join(&extra.name);
        let current = path
            .metadata()
            .map(|metadata| metadata.len() == extra.size as u64)
            .unwrap_or(false)
            && verify::hash_file_sha256(&path)
                .map(|hash| hash.eq_ignore_ascii_case(&extra.sha256))
                .unwrap_or(false);
        if !current {
            all_current = false;
        }
    }

    Ok(InstalledRuntimeState {
        current_hash,
        main_current,
        all_current,
    })
}

fn manifest_url(channel: &str) -> Result<String, String> {
    if !matches!(channel, "stable" | "beta" | "dev") {
        return Err("Invalid runtime update channel.".to_string());
    }
    Ok(format!(
        "{}/{channel}/windows-x86_64",
        runtime_endpoint().trim_end_matches('/')
    ))
}

/// [2026-10-29] A refused runtime manifest read: every refusal read as an outage before, also the channel the account no longer has.
fn manifest_refusal(status: u16) -> &'static str {
    match status {
        403 | 409 => "Your account's update channel changed. Restart the launcher, then try again.",
        429 => "Too many update checks in a short time. Wait a minute, then try again.",
        _ => "The update server is temporarily unavailable. Try again later.",
    }
}

enum ManifestFetch {
    Found(RuntimeManifest),
    Missing,
    Unauthorized,
}

async fn fetch_manifest(channel: &str, token: Option<&str>) -> Result<ManifestFetch, String> {
    let url = manifest_url(channel)?;
    let mut request = Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| {
            eprintln!("[runtime update] client build failed: {e}");
            "Can't reach the update server. Check your connection.".to_string()
        })?
        .get(&url);
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.map_err(|e| {
        eprintln!("[runtime update] fetch failed for {url}: {e}");
        "Can't reach the update server. Check your connection.".to_string()
    })?;
    if response.status().as_u16() == 404 || response.status().as_u16() == 204 {
        return Ok(ManifestFetch::Missing);
    }
    if response.status().as_u16() == 401 && token.is_some() {
        return Ok(ManifestFetch::Unauthorized);
    }
    if !response.status().is_success() {
        let status = response.status();
        eprintln!("[runtime update] server returned {status} for {url}");
        return Err(manifest_refusal(status.as_u16()).to_string());
    }
    response
        .json()
        .await
        .map(ManifestFetch::Found)
        .map_err(|e| {
            eprintln!("[runtime update] manifest parse failed: {e}");
            "Couldn't read the update manifest. Try again later.".to_string()
        })
}

fn verify_manifest(manifest: &RuntimeManifest, bytes: &[u8]) -> Result<(), String> {
    if manifest.target_changelist != TARGET_CHANGELIST
        || manifest.size != bytes.len()
        || bytes.len() > MAX_RUNTIME_BYTES
    {
        return Err("Runtime update does not match the supported game build.".to_string());
    }
    let digest = Sha256::digest(bytes);
    let actual_hash = digest
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    if !actual_hash.eq_ignore_ascii_case(&manifest.sha256) {
        return Err("Runtime update hash verification failed.".to_string());
    }
    let public_bytes = BASE64
        .decode(runtime_update_public_key_b64())
        .map_err(|_| "Runtime update public key is invalid.".to_string())?;
    let public_array: [u8; 32] = public_bytes
        .try_into()
        .map_err(|_| "Runtime update public key has the wrong size.".to_string())?;
    let key = VerifyingKey::from_bytes(&public_array)
        .map_err(|_| "Runtime update public key is invalid.".to_string())?;
    let signature_bytes = BASE64
        .decode(&manifest.signature)
        .map_err(|_| "Runtime update signature is invalid.".to_string())?;
    let signature = Signature::from_slice(&signature_bytes)
        .map_err(|_| "Runtime update signature is invalid.".to_string())?;
    key.verify(bytes, &signature)
        .map_err(|_| "Runtime update signature verification failed.".to_string())
}

#[tauri::command]
pub async fn check_runtime_update(
    app: AppHandle,
    channel: String,
) -> Result<RuntimeUpdateStatus, String> {
    // [2026-10-13 realms S1] The selected server is resolved once, before any network work, so the folder checked is
    // the folder of the server that was selected when the check began.
    let target = servers::active_target(&app);
    if !target.uses_official_feed() {
        return Ok(unmanaged_status());
    }
    let (manifest, _token) = fetch_channel_manifest(&app, &channel).await?;
    let Some(manifest) = manifest else {
        return Ok(RuntimeUpdateStatus {
            available: false,
            version: None,
            current_sha256: None,
            latest_sha256: None,
            size: None,
            feed_managed: true,
        });
    };
    let directory = target.install_dir()?;
    let installed = installed_runtime_state(&directory, &manifest)?;
    Ok(RuntimeUpdateStatus {
        available: !installed.all_current,
        version: Some(manifest.version),
        current_sha256: installed.current_hash,
        latest_sha256: Some(manifest.sha256),
        size: Some(manifest.size),
        feed_managed: true,
    })
}

/// [2026-10-15] About -> Runtime: whether the INSTALLED runtime DLL is the signed release. It goes through the same check
/// the updater applies before it installs a file (`verify_manifest`: the size and sha256 of the signed manifest, and its
/// Ed25519 signature under the built-in runtime key). Read-only: nothing is installed or written.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeVerification {
    pub verified: bool,
    /// One line for the About page when `verified` is false.
    pub reason: Option<String>,
    /// The version of the signed release the file was checked against.
    pub version: Option<String>,
}

fn not_verified(reason: &str, version: Option<String>) -> RuntimeVerification {
    RuntimeVerification {
        verified: false,
        reason: Some(reason.to_string()),
        version,
    }
}

#[tauri::command]
pub async fn verify_installed_runtime(
    app: AppHandle,
    channel: String,
) -> Result<RuntimeVerification, String> {
    let target = servers::active_target(&app);
    if !target.uses_official_feed() {
        return Ok(not_verified(
            "This server's runtime files are its own, not the signed release.",
            None,
        ));
    }
    let (manifest, _token) = fetch_channel_manifest(&app, &channel).await?;
    let Some(manifest) = manifest else {
        return Ok(not_verified(
            "No signed runtime is published for this channel yet.",
            None,
        ));
    };
    let version = Some(manifest.version.clone());
    let path = target.install_dir()?.join(RUNTIME_DLL_NAME);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(_) => return Ok(not_verified("The runtime file is not installed.", version)),
    };
    match verify_manifest(&manifest, &bytes) {
        Ok(()) => Ok(RuntimeVerification {
            verified: true,
            reason: None,
            version,
        }),
        Err(reason) => Ok(not_verified(
            &format!("The installed runtime is not the signed release: {reason}"),
            version,
        )),
    }
}

#[tauri::command]
pub async fn install_runtime_update(
    app: AppHandle,
    channel: String,
) -> Result<RuntimeUpdateStatus, String> {
    // [2026-10-13 realms S1] Resolve the selected server once. A local server's folder is never written by our feed.
    let target = servers::active_target(&app);
    if !target.uses_official_feed() {
        return Ok(unmanaged_status());
    }
    install_runtime_update_for(app, channel, target).await
}

/// [2026-10-28] The refusal code of a runtime update that waits only for this PC's realm: its servers use the runtime and no game
/// client runs. Home then offers Restart realm (stop the realm, update, start it again, play) instead of an error.
pub const REALM_RUNTIME_RESTART: &str = "REALM_RUNTIME_RESTART";

/// Why the runtime cannot be replaced now: this PC's realm (the code above), or a game or server process from the folder.
fn runtime_in_use_refusal() -> String {
    #[cfg(mystic_p2p)]
    let hosting = crate::p2p::hosting_active();
    #[cfg(not(mystic_p2p))]
    let hosting = false;
    if hosting && matches!(process::is_game_running(), Ok(false)) {
        format!(
            "{REALM_RUNTIME_RESTART}: Your realm is running on this PC and uses the current runtime. Restart your realm to update \
             the runtime, then play."
        )
    } else {
        "Close Dauntless and its dedicated server before updating the runtime.".to_string()
    }
}

/// The signed runtime install for one resolved server (Play passes the target it resolved at its start, so the
/// folder updated is the folder launched even if the selection changes meanwhile).
pub(crate) async fn install_runtime_update_for(
    app: AppHandle,
    channel: String,
    target: ServerTarget,
) -> Result<RuntimeUpdateStatus, String> {
    if !target.uses_official_feed() {
        return Ok(unmanaged_status());
    }
    // Startup prefetch, Home/Locate, manual Repair and Play all converge here. Serialize them so
    // two callers can never race the shared .new/.bak atomic replacement files.
    let _install_guard = runtime_install_lock().lock().await;
    let (manifest, token) = fetch_channel_manifest(&app, &channel).await?;
    let Some(manifest) = manifest else {
        return Err("No runtime update is published for this channel.".to_string());
    };
    let directory = target.install_dir()?;
    let current_path = directory.join(RUNTIME_DLL_NAME);
    let installed = installed_runtime_state(&directory, &manifest)?;

    // Central Ramsgate/Dojo may legitimately be running from this installation while the local
    // launcher starts a player client. If every signed runtime artifact is already byte-for-byte
    // current, this operation is read-only and must not be blocked by those server processes.
    if installed.all_current {
        return Ok(RuntimeUpdateStatus {
            available: false,
            version: Some(manifest.version),
            current_sha256: installed.current_hash,
            latest_sha256: Some(manifest.sha256),
            size: Some(manifest.size),
            feed_managed: true,
        });
    }

    // A real replacement is still unsafe while either client or dedicated-server processes have
    // DLLs mapped from this installation, so retain the process fence for every mutating path.
    if process::is_dauntless_process_running()? {
        download::log(&format!(
            "runtime {} ({channel}) waits: the game or a server runs from the game folder",
            manifest.version
        ));
        return Err(runtime_in_use_refusal());
    }
    download::log(&format!(
        "runtime {} ({channel}): updating the game folder's files",
        manifest.version
    ));

    // Install extra files first — they must be fetched even when the main DLL is current.
    // Each install_extra_file already skips when the target file matches the published hash.
    for extra in &manifest.extra_files {
        if let Err(error) = install_extra_file(&app, &directory, extra, token.as_deref()).await {
            download::log(&format!("{}: not installed: {error}", extra.name));
            return Err(error);
        }
    }

    // If the main DLL is already current and all extras are installed, we are done.
    if installed.main_current {
        return Ok(RuntimeUpdateStatus {
            available: false,
            version: Some(manifest.version),
            current_sha256: installed.current_hash,
            latest_sha256: Some(manifest.sha256),
            size: Some(manifest.size),
            feed_managed: true,
        });
    }

    if !is_approved_runtime_url(&manifest.url) {
        return Err("Runtime update URL is not an approved HTTPS endpoint.".to_string());
    }
    // [2026-11-01] Kept on disk while it runs and continued after a stop (install/download.rs).
    let bytes = download::fetch(
        Some(&app),
        &download_client()?,
        &download::Download {
            name: RUNTIME_DLL_NAME,
            url: &manifest.url,
            token: token.as_deref(),
            size: manifest.size as u64,
            sha256: &manifest.sha256,
        },
    )
    .await?;
    if let Err(error) = verify_manifest(&manifest, &bytes) {
        download::log(&format!("{RUNTIME_DLL_NAME}: not installed: {error}"));
        return Err(error);
    }

    let staged = directory.join(format!("{RUNTIME_DLL_NAME}.new"));
    let backup = directory.join(format!("{RUNTIME_DLL_NAME}.bak"));
    std::fs::write(&staged, &bytes).map_err(|e| {
        explain(
            "The runtime update could not be saved in the game folder",
            &e.to_string(),
        )
    })?;
    if current_path.exists() {
        let _ = std::fs::remove_file(&backup);
        std::fs::rename(&current_path, &backup).map_err(|e| {
            explain(
                "The runtime file in the game folder could not be replaced",
                &e.to_string(),
            )
        })?;
    }
    if let Err(error) = std::fs::rename(&staged, &current_path) {
        if backup.exists() {
            let _ = std::fs::rename(&backup, &current_path);
        }
        let _ = std::fs::remove_file(&staged);
        return Err(explain(
            "The runtime file in the game folder could not be replaced",
            &error.to_string(),
        ));
    }
    download::finish(&manifest.sha256);
    download::log(&format!(
        "{RUNTIME_DLL_NAME}: runtime {} installed",
        manifest.version
    ));
    Ok(RuntimeUpdateStatus {
        available: false,
        version: Some(manifest.version),
        current_sha256: Some(manifest.sha256.clone()),
        latest_sha256: Some(manifest.sha256),
        size: Some(manifest.size),
        feed_managed: true,
    })
}

/// Every extra the signed feed lists is installed: the winmm proxy and any optional module's runtime files (the
/// co-op files, for example). Their names are feed data, and each file carries its own runtime signature, checked
/// before it is written. Only a flat, plain file name is accepted, and never the runtime DLL itself.
fn is_safe_extra_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 96
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        && !name.contains("..")
        && name != "."
        && !name.eq_ignore_ascii_case(RUNTIME_DLL_NAME)
}

async fn install_extra_file(
    app: &AppHandle,
    directory: &std::path::Path,
    extra: &ExtraFile,
    token: Option<&str>,
) -> Result<(), String> {
    if !is_safe_extra_name(&extra.name) {
        return Err("The update lists an unsafe file name.".to_string());
    }
    if !is_approved_runtime_url(&extra.url) {
        return Err("Extra file URL is not an approved HTTPS endpoint.".to_string());
    }
    let target = directory.join(&extra.name);
    // Already up to date? skip.
    if target.is_file() {
        if let Ok(existing) = verify::hash_file_sha256(&target) {
            if existing.eq_ignore_ascii_case(&extra.sha256) {
                return Ok(());
            }
        }
    }
    if extra.size > MAX_RUNTIME_BYTES {
        return Err("A game update file has the wrong size.".to_string());
    }
    // [2026-11-01] Kept on disk while it runs and continued after a stop, with progress (install/download.rs): the 66 MB quest
    // pak took ~35 min on a ~50 KB/s link and was lost each time the player closed the launcher.
    let bytes = download::fetch(
        Some(app),
        &download_client()?,
        &download::Download {
            name: &extra.name,
            url: &extra.url,
            token,
            size: extra.size as u64,
            sha256: &extra.sha256,
        },
    )
    .await?;
    if bytes.len() != extra.size || bytes.len() > MAX_RUNTIME_BYTES {
        return Err("A game update file has the wrong size.".to_string());
    }
    let digest = Sha256::digest(&bytes);
    let actual_hash = digest
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    if !actual_hash.eq_ignore_ascii_case(&extra.sha256) {
        return Err("A game update file's hash verification failed.".to_string());
    }
    let public_bytes = BASE64
        .decode(runtime_update_public_key_b64())
        .map_err(|_| "Runtime update public key is invalid.".to_string())?;
    let public_array: [u8; 32] = public_bytes
        .try_into()
        .map_err(|_| "Runtime update public key has the wrong size.".to_string())?;
    let key = VerifyingKey::from_bytes(&public_array)
        .map_err(|_| "Runtime update public key is invalid.".to_string())?;
    let signature_bytes = BASE64
        .decode(&extra.signature)
        .map_err(|_| "A game update file's signature is invalid.".to_string())?;
    let signature = Signature::from_slice(&signature_bytes)
        .map_err(|_| "A game update file's signature is invalid.".to_string())?;
    key.verify(&bytes, &signature)
        .map_err(|_| "A game update file failed its signature verification.".to_string())?;

    let staged = directory.join(format!("{}.new", extra.name));
    let backup = directory.join(format!("{}.bak", extra.name));
    std::fs::write(&staged, &bytes).map_err(|e| {
        explain(
            "A game update file could not be saved in the game folder",
            &e.to_string(),
        )
    })?;
    if target.exists() {
        let _ = std::fs::remove_file(&backup);
        std::fs::rename(&target, &backup).map_err(|e| {
            explain(
                "A game update file in the game folder could not be replaced",
                &e.to_string(),
            )
        })?;
    }
    if let Err(error) = std::fs::rename(&staged, &target) {
        if backup.exists() {
            let _ = std::fs::rename(&backup, &target);
        }
        let _ = std::fs::remove_file(&staged);
        return Err(explain(
            "A game update file in the game folder could not be replaced",
            &error.to_string(),
        ));
    }
    download::finish(&extra.sha256);
    download::log(&format!("{}: installed", extra.name));
    Ok(())
}

/// [2026-11-01] Runtime and extra-file downloads: no cap on the whole download (the 66 MB quest pak did not finish in 120 s on slower
/// links), a connect timeout and a stall timeout instead, so any speed works while data keeps arriving.
fn download_client() -> Result<Client, String> {
    Client::builder()
        .connect_timeout(DOWNLOAD_CONNECT_TIMEOUT)
        .read_timeout(DOWNLOAD_STALL_TIMEOUT)
        .build()
        .map_err(|e| {
            eprintln!("[runtime update] download client build failed: {e}");
            "Couldn't prepare the download. Try again.".to_string()
        })
}

/// [2026-10-15] Why the launcher's own update must wait right now, or None (owner's rule: never restart mid-hunt; hold the
/// update for the next launch). Installing closes the launcher - its Job Object then closes a game it started - and ends
/// the realm or sessions this PC hosts. The update toast disables "Update now" while this answers.
pub(crate) fn update_hold_reason(game_running: bool, hosting: bool) -> Option<&'static str> {
    if game_running {
        Some("Installs after you close the game: installing restarts the launcher, which closes the game.")
    } else if hosting {
        Some("Installs after you stop hosting: installing restarts the launcher, which ends your realm's servers.")
    } else {
        None
    }
}

#[tauri::command]
pub fn launcher_update_hold_reason() -> Option<String> {
    // A failed process check does not hold the update: the next check runs in a few seconds.
    let game_running = crate::launch::process::is_game_running().unwrap_or(false);
    #[cfg(mystic_p2p)]
    let hosting = crate::p2p::hosting_active();
    #[cfg(not(mystic_p2p))]
    let hosting = false;
    update_hold_reason(game_running, hosting).map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn the_launcher_update_waits_while_a_game_runs_or_this_pc_hosts() {
        assert!(
            update_hold_reason(true, false).is_some_and(|reason| reason.contains("close the game"))
        );
        assert!(
            update_hold_reason(false, true).is_some_and(|reason| reason.contains("stop hosting"))
        );
        assert!(
            update_hold_reason(true, true).is_some_and(|reason| reason.contains("close the game"))
        );
        assert_eq!(update_hold_reason(false, false), None);
    }

    fn digest(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    fn temporary_directory(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "mystic-launcher-runtime-{label}-{}-{nonce}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn manifest(main: &[u8], extra_name: &str, extra: &[u8]) -> RuntimeManifest {
        RuntimeManifest {
            version: "test".to_string(),
            target_changelist: TARGET_CHANGELIST,
            size: main.len(),
            sha256: digest(main),
            signature: "test".to_string(),
            url: "https://paradox.mysticfox.dev/test".to_string(),
            extra_files: vec![ExtraFile {
                name: extra_name.to_string(),
                size: extra.len(),
                sha256: digest(extra),
                signature: "test".to_string(),
                url: "https://paradox.mysticfox.dev/test-extra".to_string(),
            }],
        }
    }

    #[test]
    fn exact_runtime_set_is_a_read_only_no_op() {
        let directory = temporary_directory("current");
        let main = b"main-runtime";
        let extra = b"winmm-proxy";
        std::fs::write(directory.join(RUNTIME_DLL_NAME), main).unwrap();
        std::fs::write(directory.join("winmm.dll"), extra).unwrap();

        let state =
            installed_runtime_state(&directory, &manifest(main, "winmm.dll", extra)).unwrap();
        assert!(state.main_current);
        assert!(state.all_current);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn stale_extra_keeps_the_mutating_process_fence() {
        let directory = temporary_directory("stale-extra");
        let main = b"main-runtime";
        let extra = b"winmm-proxy";
        std::fs::write(directory.join(RUNTIME_DLL_NAME), main).unwrap();
        std::fs::write(directory.join("winmm.dll"), b"old").unwrap();

        let state =
            installed_runtime_state(&directory, &manifest(main, "winmm.dll", extra)).unwrap();
        assert!(state.main_current);
        assert!(!state.all_current);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn every_feed_extra_is_part_of_the_installed_set() {
        let directory = temporary_directory("feed-extra");
        let main = b"main-runtime";
        std::fs::write(directory.join(RUNTIME_DLL_NAME), main).unwrap();

        let missing =
            installed_runtime_state(&directory, &manifest(main, "coop-module.dll", b"other"))
                .unwrap();
        assert!(missing.main_current);
        assert!(!missing.all_current);

        std::fs::write(directory.join("coop-module.dll"), b"other").unwrap();
        let present =
            installed_runtime_state(&directory, &manifest(main, "coop-module.dll", b"other"))
                .unwrap();
        assert!(present.all_current);
        assert!(
            installed_runtime_state(&directory, &manifest(main, "../escape.dll", b"x")).is_err()
        );
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn runtime_downloads_must_use_the_configured_https_origin() {
        let endpoint = "https://community.example/launcher/v1/runtime";
        assert!(is_approved_runtime_url_for(
            endpoint,
            "https://community.example/launcher/v1/runtime/stable/runtime.dll"
        ));
        assert!(!is_approved_runtime_url_for(
            endpoint,
            "https://attacker.example/runtime.dll"
        ));
        assert!(!is_approved_runtime_url_for(
            endpoint,
            "http://community.example/runtime.dll"
        ));
        assert!(!is_approved_runtime_url_for(
            endpoint,
            "https://community.example.evil.test/runtime.dll"
        ));
        assert!(!is_approved_runtime_url_for(
            endpoint,
            "https://community.example:8443/runtime.dll"
        ));
    }

    #[test]
    fn runtime_extra_files_remain_flat_plain_names() {
        assert!(is_safe_extra_name("winmm.dll"));
        assert!(is_safe_extra_name("WINMM.DLL"));
        assert!(is_safe_extra_name("coop-admission.key"));
        assert!(!is_safe_extra_name("../winmm.dll"));
        assert!(!is_safe_extra_name("nested/winmm.dll"));
        assert!(!is_safe_extra_name("nested\\winmm.dll"));
        assert!(!is_safe_extra_name("name with spaces.dll"));
        assert!(!is_safe_extra_name(""));
        assert!(!is_safe_extra_name(RUNTIME_DLL_NAME));
        assert!(!is_safe_extra_name("mysticparadox.dll"));
        assert!(!is_safe_extra_name("MYSTICPARADOX.DLL"));
    }

    #[test]
    fn an_installed_runtime_that_is_not_the_signed_release_is_refused() {
        // [2026-10-15] About -> Runtime checks the installed DLL with verify_manifest: a file of another size or hash
        // is refused before any signature is read.
        let installed = b"installed runtime bytes".to_vec();
        let manifest = |size: usize, sha256: &str| RuntimeManifest {
            version: "0.2.136".to_string(),
            target_changelist: TARGET_CHANGELIST,
            size,
            sha256: sha256.to_string(),
            signature: String::new(),
            url: String::new(),
            extra_files: Vec::new(),
        };
        let wrong_size =
            verify_manifest(&manifest(installed.len() + 1, &"00".repeat(32)), &installed);
        assert!(wrong_size
            .unwrap_err()
            .contains("does not match the supported game build"));

        let wrong_hash = verify_manifest(&manifest(installed.len(), &"00".repeat(32)), &installed);
        assert!(wrong_hash.unwrap_err().contains("hash verification failed"));
    }
}
