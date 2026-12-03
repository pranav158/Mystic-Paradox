use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;
use url::Url;

use crate::auth::scope::{self, AuthScope};
use crate::auth::{consent, secure_store, session_epoch};
use crate::commands::account::{
    deactivated_message, ConsentRequest, NativeConsentInput, DEACTIVATED_WITHOUT_DATE,
};
use crate::servers;

// [2026-10-13 realms S5] Every session call below belongs to an `AuthScope` (`auth/scope.rs`): the OFFICIAL backend
// with the original saved session (official server and Paradox realms), or a LOCAL server's own backend with a session
// saved under that server's id. The scope fixes the base URL, the token store, the access-token cache, the refresh
// lock and the session epoch, so nothing of one scope can reach another:
//   * an official token, exchange code or account id is never sent to a local server;
//   * a local server's tokens are never sent to the official backend.
// The functions that keep their old names (`current_access_token`, `send_authorized`, `refresh_native_session`,
// `fetch_policy*`, `api_base_url`) are the OFFICIAL scope's: Guard, the runtime feed, the log upload and the co-op
// module (`p2p/`) belong to our network and call them unchanged. Calls that follow the selected server take a scope.

/// Where a scope's refresh token lives, and what a session that ended must stop. The launcher uses the Credential
/// Manager / DPAPI (`AppHost`); the tests use memory.
pub(crate) trait SessionHost {
    fn load_token(&self, scope: &AuthScope) -> Result<Option<String>, String>;
    fn save_token(&self, scope: &AuthScope, token: &str) -> Result<(), String>;
    fn clear_token(&self, scope: &AuthScope) -> Result<(), String>;
    /// The scope's session ended or was replaced (sign-out, expiry, a new sign-in).
    fn session_ended(&self, scope: &AuthScope);
}

pub(crate) struct AppHost<'a>(pub(crate) &'a AppHandle);

impl SessionHost for AppHost<'_> {
    fn load_token(&self, scope: &AuthScope) -> Result<Option<String>, String> {
        secure_store::load(self.0, scope)
    }

    fn save_token(&self, scope: &AuthScope, token: &str) -> Result<(), String> {
        secure_store::save(self.0, scope, token)
    }

    fn clear_token(&self, scope: &AuthScope) -> Result<(), String> {
        secure_store::clear(self.0, scope)
    }

    fn session_ended(&self, scope: &AuthScope) {
        revoke_local_guard_state(scope);
    }
}

/// Whether a session ending in `scope` must stop the running game: only a game that belongs to that scope.
/// `client_scope` is the scope the running client was launched under (`None`: no client runs, so only a P2P host -
/// which is always on the official network - could be in the job).
fn ends_running_game(scope: &AuthScope, client_scope: Option<&str>) -> bool {
    match client_scope {
        Some(key) => key == scope.key(),
        None => scope.is_official(),
    }
}

/// Revoke all launcher-owned P2P state whenever the local account identity of a scope changes.
/// Guard sessions and protected game/host processes are account-bound; retaining either across
/// logout or account switch could let a later heartbeat or presence tick submit the old session
/// with a new bearer token. The Job Object is the hard boundary for any process that does not
/// stop cleanly. Guard and co-op sessions belong to the official network, so only the official scope touches them;
/// a game is stopped only by the session it was launched under.
fn revoke_local_guard_state(scope: &AuthScope) {
    if scope.is_official() {
        #[cfg(mystic_p2p)]
        crate::p2p::stop_all_sessions();
        crate::launch::guard_loop::clear();
    }
    if ends_running_game(
        scope,
        crate::launch::process::running_client_scope().as_deref(),
    ) {
        let _ = crate::launch::supervisor::terminate_all(0xE304);
    }
}

// Refresh tokens are single-use and rotated by the backend. Several launcher services begin
// together after startup (session restore, policy, and P2P presence), so two concurrent refreshes
// could previously submit the same token. The backend correctly treats that as token reuse and
// revokes the entire session family, which looked like the launcher signed itself out every time.
// Serialize the complete load -> rotate -> save operation so each caller observes the latest token.
// One lock per scope: a slow local server never holds up the official session.
fn refresh_lock(scope: &AuthScope) -> Arc<Mutex<()>> {
    static LOCKS: Mutex<BTreeMap<String, Arc<Mutex<()>>>> = Mutex::new(BTreeMap::new());
    LOCKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .entry(scope.key().to_string())
        .or_default()
        .clone()
}

fn hold(lock: &Mutex<()>) -> MutexGuard<'_, ()> {
    lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The OFFICIAL backend, fixed at build time by `MYSTICPARADOX_API_BASE_URL`; debug builds fall back to `127.0.0.1:3000`.
/// A local server's address is its scope's (`AuthScope::base_url`), never this.
/// [2026-10-16] A release build names no server of its own: without the variable it does not compile, so a build of the
/// public source never talks to the Mystic Paradox servers by default. The official release applies
/// `build-profiles/official.json` (scripts/use-build-profile.ps1); a self-hosted build gets its own address from
/// scripts/configure-selfhost.ps1.
/// [2026-10-19] With the launcher's "Test server" switch on (auth/test_server.rs), the test server's address instead: every
/// official-scope call (sign-in, policy, feed, Guard, co-op, realms) then goes there.
pub(crate) fn api_base_url() -> &'static str {
    if crate::auth::test_server::is_active() {
        if let Some(url) = crate::auth::test_server::test_server_url() {
            return url;
        }
    }
    main_api_base_url()
}

#[cfg(debug_assertions)]
pub(crate) fn main_api_base_url() -> &'static str {
    option_env!("MYSTICPARADOX_API_BASE_URL").unwrap_or("http://127.0.0.1:3000")
}

#[cfg(not(debug_assertions))]
pub(crate) fn main_api_base_url() -> &'static str {
    env!(
        "MYSTICPARADOX_API_BASE_URL",
        "A release build needs its server: set MYSTICPARADOX_API_BASE_URL (and MYSTICPARADOX_RUNTIME_PUBLIC_KEY_B64), \
         for example with scripts/configure-selfhost.ps1. The official release applies build-profiles/official.json."
    )
}

pub(crate) fn http_client() -> Result<reqwest::blocking::Client, String> {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| "Couldn't prepare the secure launcher connection.".to_string())?;
    let _ = CLIENT.set(client.clone());
    Ok(CLIENT.get().cloned().unwrap_or(client))
}

/// The client for a local server: the same timeouts, and no redirects. A launcher API call that is redirected is
/// refused instead of followed, so a server cannot bounce a sign-in (its password and tokens in the body) elsewhere.
fn own_server_client() -> Result<reqwest::blocking::Client, String> {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Couldn't prepare the secure launcher connection.".to_string())?;
    let _ = CLIENT.set(client.clone());
    Ok(CLIENT.get().cloned().unwrap_or(client))
}

/// The HTTP client for `scope`'s backend.
pub(crate) fn http_client_for(scope: &AuthScope) -> Result<reqwest::blocking::Client, String> {
    if scope.is_official() {
        http_client()
    } else {
        own_server_client()
    }
}

pub(crate) async fn run_auth_task<T, F>(operation: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|_| "The launcher authentication task stopped unexpectedly.".to_string())?
}

#[derive(Deserialize)]
struct ErrorEnvelope {
    error: Option<ErrorBody>,
}

#[derive(Deserialize)]
struct ErrorBody {
    code: Option<String>,
    /// [2026-10-16] Read only for a refused username (`username_refusal`) and the launcher rule (`passed_through_message`); every
    /// other refusal uses the launcher's own words.
    #[serde(default)]
    message: Option<String>,
}

/// [2026-10-16] The code of a username the server refused at register or set-username. The screens show its sentence on
/// the username field.
pub(crate) const USERNAME_REFUSED: &str = "AUTH_USERNAME_REFUSED";

/// [2026-10-16] A refused username, as `AUTH_USERNAME_REFUSED: <the server's sentence>`: taken, reserved, not allowed, or
/// against the format rules (the live check normally catches these first; this is the race). The server's own
/// sentence is kept because it says which rule (one line, at most 200 characters); AUTH_VALIDATION_FAILED counts only when its
/// sentence is about the username (the same code also refuses an email or a password).
fn username_refusal(code: Option<&str>, message: Option<&str>) -> Option<String> {
    let sentence = message
        .map(|text| {
            text.split(['\r', '\n'])
                .next()
                .unwrap_or_default()
                .trim()
                .chars()
                .take(200)
                .collect::<String>()
        })
        .filter(|text| !text.is_empty());
    match code {
        Some("AUTH_DISPLAY_NAME_TAKEN") => Some(coded(
            USERNAME_REFUSED,
            sentence
                .as_deref()
                .unwrap_or("That username is already taken."),
        )),
        Some("AUTH_VALIDATION_FAILED") => sentence
            .filter(|text| text.starts_with("Username") || text.starts_with("That username"))
            .map(|text| coded(USERNAME_REFUSED, &text)),
        _ => None,
    }
}

/// [2026-10-16] `parse_success` for register and set-username: a refused username comes back as `username_refusal`.
fn parse_named_success<T: DeserializeOwned>(
    response: reqwest::blocking::Response,
    fallback: &str,
) -> Result<T, String> {
    if response.status().is_success() {
        return response
            .json::<T>()
            .map_err(|_| "The account server returned an invalid response.".to_string());
    }
    let status = response.status().as_u16();
    let body = response
        .bytes()
        .map(|bytes| bytes.to_vec())
        .unwrap_or_default();
    if let Some(message) = deactivated_message(&body) {
        return Err(message);
    }
    let error = serde_json::from_slice::<ErrorEnvelope>(&body)
        .ok()
        .and_then(|envelope| envelope.error);
    let code = error.as_ref().and_then(|error| error.code.as_deref());
    let message = error.as_ref().and_then(|error| error.message.as_deref());
    Err(username_refusal(code, message)
        .unwrap_or_else(|| api_error_message(status, code, fallback)))
}

/// The launcher error code in a refusal body (`{ "error": { "code": ... } }`), when it has one.
pub(crate) fn error_code_of(body: &[u8]) -> Option<String> {
    serde_json::from_slice::<ErrorEnvelope>(body)
        .ok()
        .and_then(|envelope| envelope.error)
        .and_then(|error| error.code)
}

/// [2026-10-14] The sentence for a consent or deletion step the player must take before playing on.
pub(crate) const LAUNCHER_UPDATE_REQUIRED: &str =
    "Update the launcher to read and accept the current Terms of Use and Privacy Policy, then try again.";

/// [2026-10-15] The official server's play switch is off (`officialPlay.available` false, or a game session refused).
pub(crate) const OFFICIAL_UNAVAILABLE: &str =
    "The official server is currently unavailable. Join or host a realm.";

/// [2026-10-15] A refusal the sign-in screens act on by its code: `CODE: sentence`. The screen reads the code, and the
/// sentence is what any other screen shows.
fn coded(code: &str, sentence: &str) -> String {
    format!("{code}: {sentence}")
}

pub(crate) fn safe_api_error(response: reqwest::blocking::Response, fallback: &str) -> String {
    let status = response.status().as_u16();
    let body = response
        .bytes()
        .map(|bytes| bytes.to_vec())
        .unwrap_or_default();
    // [2026-10-14] Every route answers a deactivated account the same way: the sentence with the deletion day.
    if let Some(message) = deactivated_message(&body) {
        return message;
    }
    // [2026-10-29] The launcher-rule refusal: the server's sentence names the launcher version it requires.
    if let Some(message) = passed_through_message(&body) {
        return message;
    }
    api_error_message(status, error_code_of(&body).as_deref(), fallback)
}

/// [2026-10-29] The few refusals whose own sentence the launcher shows, because it carries what the player needs (a version number).
fn passed_through_message(body: &[u8]) -> Option<String> {
    let error = serde_json::from_slice::<ErrorEnvelope>(body).ok()?.error?;
    if error.code.as_deref() != Some("LAUNCHER_UPDATE_REQUIRED") {
        return None;
    }
    error
        .message
        .map(|message| message.trim().to_string())
        .filter(|message| !message.is_empty() && message.len() <= 300)
}

/// The sentence for a refused launcher call: the code's own sentence, or `fallback` with the status. Every launcher
/// refusal is read through this table (`safe_api_error`, the consent and deletion commands).
pub(crate) fn api_error_message(status: u16, code: Option<&str>, fallback: &str) -> String {
    match code {
        Some("AUTH_APPROVAL_PENDING") => {
            "Your closed-test access request is waiting for approval.".to_string()
        }
        // [2026-10-19] An account blocked the old way (refused approval): the sign-in page shows it with how to reach the staff.
        Some("AUTH_APPROVAL_REJECTED") => "This account is blocked.".to_string(),
        Some("AUTH_ACCOUNT_DISABLED") => "This account has been disabled.".to_string(),
        // [2026-10-17] The channel switch from an account that is not a test-channel account.
        // [2026-10-18] A concurrent refresh renewed the session; the caller retries (never a sign-out: no "expired" in it).
        Some("AUTH_REFRESH_SUPERSEDED") => {
            "Your session was renewed a moment ago. Try again.".to_string()
        }
        Some("CHANNEL_SWITCH_UNAVAILABLE") => {
            "This account plays the stable channel only.".to_string()
        }
        Some("AUTH_ACCOUNT_BANNED") => "This account has been banned.".to_string(),
        Some("AUTH_EMAIL_TAKEN") => "That email is already registered.".to_string(),
        Some("AUTH_DISPLAY_NAME_TAKEN") => "That username is already taken.".to_string(),
        Some("AUTH_INVALID_CREDENTIALS") => "The email or password is incorrect.".to_string(),
        Some("AUTH_REFRESH_INVALID") | Some("AUTH_UNAUTHORIZED") => {
            "Your session expired. Sign in again.".to_string()
        }
        Some("AUTH_TESTER_REQUIRED") => "Tester access is required for this.".to_string(),
        Some("AUTH_RATE_LIMITED") => "Too many attempts. Wait a moment and try again.".to_string(),
        // [2026-10-15] The sign-in screens branch on these codes (the code screen, its retry, the reset notice).
        Some("AUTH_EMAIL_UNVERIFIED") => coded(
            "AUTH_EMAIL_UNVERIFIED",
            "Check your email for the 6-digit code.",
        ),
        Some("AUTH_CODE_INVALID") => coded(
            "AUTH_CODE_INVALID",
            "That code is wrong or has expired. Check the latest email or resend the code.",
        ),
        Some("AUTH_EMAIL_UNAVAILABLE") => coded(
            "AUTH_EMAIL_UNAVAILABLE",
            "Email isn't available on this server right now.",
        ),
        Some("OFFICIAL_PLAY_UNAVAILABLE") => OFFICIAL_UNAVAILABLE.to_string(),
        // [2026-10-16] The server refuses Play from an unofficial launcher build (MYSTICPARADOX_UNOFFICIAL_LAUNCHER=refuse).
        Some("LAUNCHER_UNOFFICIAL") => {
            "This launcher isn't an official Mystic Paradox build. Install the official \
            launcher (github.com/pranav158/Mystic-Paradox/releases) to play on Mystic Paradox."
                .to_string()
        }
        // [2026-10-15] Linking and unlinking Discord in Settings.
        // [2026-10-23] Also an account registered through Discord (no password): it sets one by email code first.
        Some("AUTH_DISCORD_ONLY_LOGIN") => "Discord is this account's only sign-in, so it can't be unlinked yet. \
            Set a password first with \"Forgot password?\" on the sign-in screen, then unlink Discord."
            .to_string(),
        Some("AUTH_DISCORD_ALREADY_LINKED") => {
            "That Discord account is already linked to another Mystic Paradox account.".to_string()
        }
        Some("AUTH_DISCORD_ACCOUNT_HAS_LINK") => {
            "This account already has a Discord account linked.".to_string()
        }
        // [2026-10-23] Registering through Discord.
        Some("AUTH_DISCORD_EMAIL_UNVERIFIED") => {
            "Your Discord account has no verified email. Verify it on Discord, or register with your email and password."
                .to_string()
        }
        Some("AUTH_DISCORD_EMAIL_REGISTERED") => {
            "That email already has a Mystic Paradox account. Sign in with it, then link Discord on the Account page."
                .to_string()
        }
        Some("AUTH_REGISTRATION_CLOSED") => {
            "New accounts can't be made on this server.".to_string()
        }
        // [2026-10-15] Unlinking an account with no Discord link (the unlink routes).
        Some("AUTH_DISCORD_NOT_LINKED") => {
            "Discord isn't linked to this account, so there is nothing to unlink.".to_string()
        }
        Some("AUTH_USERNAME_REQUIRED") => {
            "Choose your launcher username before playing.".to_string()
        }
        // [2026-10-29] Said what to do: the game program is not 1.14.7's (a later release, or changed by another program).
        Some("GAME_BUILD_UNSUPPORTED") => {
            "Your Dauntless is not the 1.14.7 release Mystic Paradox runs: a later version, or a game program another program \
             changed. Open Library, Game version and files, and run Full scan; reinstall Dauntless 1.14.7 if it says so."
                .to_string()
        }
        // [2026-10-29] These read "(server status 409/426)" before.
        Some("RUNTIME_BUILD_UNSUPPORTED") => {
            "The Mystic Paradox files in your game folder are not the current release for your account. Open Library and \
             choose Repair, then try again."
                .to_string()
        }
        Some("AUTH_CHANNEL_MISMATCH") => {
            "Your account's update channel changed. Restart the launcher, then try again.".to_string()
        }
        // The server's own sentence names the version (safe_api_error); this is for a body without one.
        Some("LAUNCHER_UPDATE_REQUIRED") => {
            "This server needs a newer launcher. Restart the launcher and choose Update now.".to_string()
        }
        Some("GUARD_REPORT_INVALID") => {
            "Launcher Guard rejected an invalid heartbeat report.".to_string()
        }
        Some("GUARD_SESSION_INVALID") => {
            "Launcher Guard rejected an expired or mismatched session.".to_string()
        }
        Some("GUARD_SIGNATURE_INVALID") => {
            "Launcher Guard rejected the heartbeat signature.".to_string()
        }
        Some("GUARD_MANIFEST_UNAVAILABLE") => {
            "No current signed Launcher Guard manifest is available.".to_string()
        }
        Some("GUARD_MANIFEST_MISMATCH") => {
            "Launcher Guard rejected a manifest or runtime binding mismatch.".to_string()
        }
        Some("GUARD_SEQUENCE_CONFLICT") => {
            "Launcher Guard rejected a superseded heartbeat sequence.".to_string()
        }
        Some("GUARD_REQUIRED") | Some("HOST_GUARD_UNVERIFIED") => {
            "The backend did not verify the required Launcher Guard session.".to_string()
        }
        Some("LEGAL_VERSION_OUTDATED") | Some("CONSENT_REQUIRED") => {
            LAUNCHER_UPDATE_REQUIRED.to_string()
        }
        Some("CONSENT_AGE_REQUIRED") => {
            "You must meet the minimum age in the Terms of Use to create an account.".to_string()
        }
        Some("DELETION_CONFIRMATION_MISMATCH") => {
            "Type your username exactly as it is shown to confirm.".to_string()
        }
        Some("ACCOUNT_DEACTIVATED") => DEACTIVATED_WITHOUT_DATE.to_string(),
        Some("DELETION_HOLD_EXPIRED") => "This account can no longer be restored.".to_string(),
        _ => format!("{fallback} (server status {status})"),
    }
}

fn parse_success<T: DeserializeOwned>(
    response: reqwest::blocking::Response,
    fallback: &str,
) -> Result<T, String> {
    if !response.status().is_success() {
        return Err(safe_api_error(response, fallback));
    }
    response
        .json::<T>()
        .map_err(|_| "The account server returned an invalid response.".to_string())
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeAccount {
    pub user_id: String,
    pub display_name: String,
    pub email: String,
    pub discord_linked: bool,
    pub status: String,
    pub approval_status: String,
    pub needs_username: bool,
    /// [2026-10-15] The account's Discord link. Absent when the server does not send it: the status is then unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discord: Option<NativeDiscordLink>,
}

/// [2026-10-15] `discord` of the account: whether a Discord user is linked, and its name when the server gives one.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeDiscordLink {
    pub linked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// [2026-10-23] The Discord picture (cdn.discordapp.com), when the account is linked to Discord.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
}

/// [2026-10-23] A Discord picture address the UI may load: https on cdn.discordapp.com only (the CSP allows no other image host).
pub(crate) fn checked_avatar_url(url: Option<String>) -> Option<String> {
    url.filter(|url| url.starts_with("https://cdn.discordapp.com/") && url.len() <= 300)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeSession {
    pub access_token: String,
    pub refresh_token: String,
    pub account: NativeAccount,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceRequest<'a> {
    device_id: &'a str,
    device_name: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LoginRequest<'a> {
    email: &'a str,
    password: &'a str,
    device_id: &'a str,
    device_name: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RegisterRequest<'a> {
    /// [2026-10-15] Sent only where the server takes a name at sign-up (a local server's own form). The official server
    /// does not take one: the account asks for its username after the code (`needsUsername`).
    #[serde(skip_serializing_if = "Option::is_none")]
    display_name: Option<&'a str>,
    email: &'a str,
    password: &'a str,
    device_id: &'a str,
    device_name: &'a str,
    /// [2026-10-14] The official backend refuses a registration without it (CONSENT_REQUIRED). Absent on a local server.
    #[serde(skip_serializing_if = "Option::is_none")]
    consent: Option<&'a ConsentRequest>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RefreshRequest<'a> {
    refresh_token: &'a str,
    device_id: &'a str,
    device_name: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingRegistration {
    account: NativeAccount,
    /// [2026-10-15] A code was emailed; the account signs in once the code is entered (`native_verify_email`).
    #[serde(default)]
    verification_required: bool,
}

/// [2026-10-15] The registration answer the UI reads. `verification_required`: a code was emailed, so the code screen comes next.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeRegistration {
    pub account: NativeAccount,
    pub verification_required: bool,
}

/// [2026-10-15] What an email screen gets back: a signed-in account, or one the server holds for approval.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeEmailOutcome {
    pub approval_required: bool,
    pub account: NativeAccount,
}

/// [2026-10-15] `auth/email/verify` and `auth/password/reset` answer like login, or with `approvalRequired` and no tokens.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EmailAnswer {
    account: NativeAccount,
    #[serde(default)]
    approval_required: bool,
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    refresh_token: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EmailVerifyRequest<'a> {
    email: &'a str,
    password: &'a str,
    code: &'a str,
    device_id: &'a str,
    device_name: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EmailRequest<'a> {
    email: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PasswordResetRequest<'a> {
    email: &'a str,
    code: &'a str,
    new_password: &'a str,
    device_id: &'a str,
    device_name: &'a str,
}

// Access tokens are short-lived JWTs (12 minutes on the backend). Routine UI calls reuse the
// current one instead of rotating the refresh token: every rotation is a window in which a lost
// response leaves the stored token already revoked, and the backend then revokes the whole family
// on its next use. The cache is bound to the scope's account epoch, so login/logout/forget drop it, and it holds
// one entry per scope: a token is only ever served to the scope that earned it.
struct CachedAccess {
    epoch: u64,
    access_token: String,
    reuse_until: Instant,
}

static ACCESS_CACHE: Mutex<BTreeMap<String, CachedAccess>> = Mutex::new(BTreeMap::new());

// Stop reusing a token this long before it expires, so a request never races its expiry.
const ACCESS_TOKEN_REUSE_MARGIN: Duration = Duration::from_secs(90);
// Never trust a lifetime longer than this, whatever the token claims.
const ACCESS_TOKEN_MAX_REUSE: Duration = Duration::from_secs(15 * 60);

fn access_cache() -> MutexGuard<'static, BTreeMap<String, CachedAccess>> {
    ACCESS_CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Lifetime from the JWT's own `iat`/`exp`, both server times, so a skewed local clock cannot
/// stretch reuse. The signature is the backend's to check; this only decides when to refresh.
fn access_token_lifetime(access_token: &str) -> Option<Duration> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let payload = access_token.split('.').nth(1)?;
    let claims: serde_json::Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
    let issued = claims.get("iat")?.as_u64()?;
    let expires = claims.get("exp")?.as_u64()?;
    let lifetime = Duration::from_secs(expires.checked_sub(issued)?);
    Some(lifetime.min(ACCESS_TOKEN_MAX_REUSE))
}

pub(crate) fn cache_access(scope: &AuthScope, epoch: u64, session: &NativeSession) {
    let usable = access_token_lifetime(&session.access_token)
        .and_then(|lifetime| lifetime.checked_sub(ACCESS_TOKEN_REUSE_MARGIN));
    let mut cache = access_cache();
    match usable {
        Some(usable) => {
            cache.insert(
                scope.key().to_string(),
                CachedAccess {
                    epoch,
                    access_token: session.access_token.clone(),
                    reuse_until: Instant::now() + usable,
                },
            );
        }
        None => {
            cache.remove(scope.key());
        }
    }
}

fn cached_access(scope: &AuthScope) -> Option<String> {
    let epoch = session_epoch::current(scope.key());
    access_cache()
        .get(scope.key())
        .filter(|entry| entry.epoch == epoch && Instant::now() < entry.reuse_until)
        .map(|entry| entry.access_token.clone())
}

pub(crate) fn invalidate_access_token_for(scope: &AuthScope) {
    access_cache().remove(scope.key());
}

/// The official scope's cached access token.
pub(crate) fn invalidate_access_token() {
    invalidate_access_token_for(&AuthScope::Official);
}

/// A usable access token for `scope`: the cached one while it has life left, otherwise one refresh.
/// Play still refreshes directly so every launch re-checks admission.
fn access_token_with(host: &dyn SessionHost, scope: &AuthScope) -> Result<String, String> {
    if let Some(token) = cached_access(scope) {
        return Ok(token);
    }
    let lock = refresh_lock(scope);
    let _refresh_guard = hold(&lock);
    // Another caller may have refreshed while this one waited for the lock.
    if let Some(token) = cached_access(scope) {
        return Ok(token);
    }
    refresh_locked(host, scope).map(|session| session.access_token)
}

/// A usable access token for the OFFICIAL scope (Guard, the runtime feed, the co-op module).
pub(crate) fn current_access_token(app: &AppHandle) -> Result<String, String> {
    access_token_with(&AppHost(app), &AuthScope::Official)
}

/// The account id an access token names (its `userId` claim). Read without checking the signature: it only chooses
/// this account's own files on this PC (the log upload), and the backend checks the token itself.
fn access_token_account_id(access_token: &str) -> Option<String> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let payload = access_token.split('.').nth(1)?;
    let claims: serde_json::Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
    let account_id = claims.get("userId")?.as_str()?;
    let plausible = !account_id.is_empty()
        && account_id.len() <= 64
        && account_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    plausible.then(|| account_id.to_string())
}

/// [2026-10-17] The signed-in official account's id.
pub(crate) fn current_account_id(app: &AppHandle) -> Result<String, String> {
    let token = current_access_token(app)?;
    access_token_account_id(&token).ok_or_else(|| "Sign in again, then try once more.".to_string())
}

/// Sends an authenticated request with `scope`'s current access token. On 401 (and a 403 that ends the session) the token is
/// dropped and the session refreshed once: the refresh path owns sign-out for expired, revoked, disabled, blocked and banned
/// accounts. Any other 403 is the route's answer and is returned unchanged.
pub(crate) fn send_authorized_with<F>(
    host: &dyn SessionHost,
    scope: &AuthScope,
    send: F,
) -> Result<reqwest::blocking::Response, String>
where
    F: Fn(&str) -> Result<reqwest::blocking::Response, String>,
{
    let token = access_token_with(host, scope)?;
    let response = send(&token)?;
    if !matches!(response.status().as_u16(), 401 | 403) {
        return Ok(response);
    }
    // [2026-10-23] The backend answers an expired or revoked access token with 401; a 403 is a route refusing (maintenance or
    // another access mode, a realm's rules, ...). Refreshing on every such 403 rotated the session each time a background loop
    // was refused, and those rotations could end it. Only a 403 that ends the session (a banned, disabled or blocked account)
    // still goes through the refresh, which then signs out; every other 403 reaches the caller as it came.
    if response.status().as_u16() == 403 {
        let status = response.status();
        let headers = response.headers().clone();
        let body = response
            .bytes()
            .map(|bytes| bytes.to_vec())
            .unwrap_or_default();
        if !ends_session(error_code_of(&body).as_deref()) {
            let mut rebuilt = tauri::http::Response::new(body);
            *rebuilt.status_mut() = status;
            *rebuilt.headers_mut() = headers;
            return Ok(reqwest::blocking::Response::from(rebuilt));
        }
    }
    invalidate_access_token_for(scope);
    let session = refresh_session_with(host, scope)?;
    send(&session.access_token)
}

/// `send_authorized_with` for the selected server's scope.
pub(crate) fn send_authorized_for<F>(
    app: &AppHandle,
    scope: &AuthScope,
    send: F,
) -> Result<reqwest::blocking::Response, String>
where
    F: Fn(&str) -> Result<reqwest::blocking::Response, String>,
{
    send_authorized_with(&AppHost(app), scope, send)
}

/// `send_authorized_for` on the OFFICIAL scope (the log upload, the co-op module, realms). LIMITED_ACCESS while the account
/// is pending: none of those routes serve it.
pub(crate) fn send_authorized<F>(
    app: &AppHandle,
    send: F,
) -> Result<reqwest::blocking::Response, String>
where
    F: Fn(&str) -> Result<reqwest::blocking::Response, String>,
{
    send_authorized_for(app, &AuthScope::Official, send)
}

fn refresh_session_with(
    host: &dyn SessionHost,
    scope: &AuthScope,
) -> Result<NativeSession, String> {
    let lock = refresh_lock(scope);
    let _refresh_guard = hold(&lock);
    refresh_locked(host, scope)
}

/// Rotates `scope`'s refresh token. Play uses this so every launch re-checks admission.
pub(crate) fn refresh_session_for(
    app: &AppHandle,
    scope: &AuthScope,
) -> Result<NativeSession, String> {
    refresh_session_with(&AppHost(app), scope)
}

/// `refresh_session_for` on the OFFICIAL scope (the held co-op bootstraps).
#[cfg_attr(not(mystic_p2p), allow(dead_code))]
pub(crate) fn refresh_native_session(app: &AppHandle) -> Result<NativeSession, String> {
    refresh_session_for(app, &AuthScope::Official)
}

/// [2026-10-18] The refresh lock across launcher processes: an exclusive lock on a per-scope file next to the logs, held for the
/// whole load -> rotate -> save. The in-process lock above only serializes one process; two launcher processes on one PC (a
/// duplicate start) refreshed with the same saved token at the same moment, the backend took the second as a replayed token and
/// revoked the session, and the player was signed out mid-game. Waits at most CROSS_PROCESS_LOCK_WAIT; past that (a hung
/// process) the refresh goes on without it, and the backend's short grace for a just-replaced token covers the race.
const CROSS_PROCESS_LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

struct CrossProcessRefreshLock(Option<std::fs::File>);

impl Drop for CrossProcessRefreshLock {
    fn drop(&mut self) {
        if let Some(file) = self.0.take() {
            let _ = file.unlock();
        }
    }
}

fn cross_process_refresh_lock(scope: &AuthScope) -> CrossProcessRefreshLock {
    #[cfg(not(test))]
    let base = std::env::var_os("LOCALAPPDATA")
        .map(std::path::PathBuf::from)
        .map(|dir| dir.join("MysticParadox"))
        .unwrap_or_else(std::env::temp_dir);
    #[cfg(test)]
    let base = std::env::temp_dir().join("mp-refresh-locks");
    let name: String = scope
        .key()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let path = base.join(format!("refresh-{name}.lock"));
    let _ = std::fs::create_dir_all(&base);
    let Ok(file) = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
    else {
        return CrossProcessRefreshLock(None);
    };
    let started = std::time::Instant::now();
    loop {
        match file.try_lock() {
            Ok(()) => return CrossProcessRefreshLock(Some(file)),
            Err(std::fs::TryLockError::WouldBlock)
                if started.elapsed() < CROSS_PROCESS_LOCK_WAIT =>
            {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(_) => return CrossProcessRefreshLock(None),
        }
    }
}

/// [2026-10-18] The backend's answer for a token another refresh replaced moments ago (a concurrent refresh, not a replay).
const REFRESH_SUPERSEDED: &str = "AUTH_REFRESH_SUPERSEDED";

/// [2026-10-23] The refresh refusals after which the
/// saved sign-in is gone: the backend has revoked the session itself (expired or revoked, or a banned, disabled or blocked account).
/// Every other answer (maintenance or another access mode, a server restart, a rate limit, no network) keeps it. Until 0.1.90 the
/// words of the message decided ("expired", "approval", ...), so a sentence that only mentioned approval signed the player out.
const SESSION_ENDING_CODES: [&str; 4] = [
    "AUTH_REFRESH_INVALID",
    "AUTH_ACCOUNT_BANNED",
    "AUTH_ACCOUNT_DISABLED",
    "AUTH_APPROVAL_REJECTED",
];

pub(crate) fn ends_session(code: Option<&str>) -> bool {
    code.is_some_and(|code| SESSION_ENDING_CODES.contains(&code))
}

/// [2026-10-23] A refusal's code and the sentence `safe_api_error` gives it, from one read of the body.
fn refusal_parts(
    response: reqwest::blocking::Response,
    fallback: &str,
) -> (Option<String>, String) {
    let status = response.status().as_u16();
    let body = response
        .bytes()
        .map(|bytes| bytes.to_vec())
        .unwrap_or_default();
    let code = error_code_of(&body);
    let message = deactivated_message(&body)
        .unwrap_or_else(|| api_error_message(status, code.as_deref(), fallback));
    (code, message)
}

/// Rotates the refresh token. The caller holds the scope's refresh lock.
fn refresh_locked(host: &dyn SessionHost, scope: &AuthScope) -> Result<NativeSession, String> {
    let _cross_process = cross_process_refresh_lock(scope);
    let (epoch, mut token) = {
        let epoch = session_epoch::lock(scope.key());
        let token = host
            .load_token(scope)?
            .ok_or_else(|| "Your session expired. Sign in again.".to_string())?;
        (*epoch, token)
    };
    let mut retried = false;
    let parsed = loop {
        let response = http_client_for(scope)?
            .post(format!("{}/launcher/v1/auth/refresh", scope.base_url()))
            .json(&RefreshRequest {
                refresh_token: &token,
                device_id: "native-windows-launcher",
                device_name: "Windows PC",
            })
            .send()
            .map_err(|_| {
                scope
                    .pick(
                        "Couldn't reach the Mystic Paradox account server.",
                        "Couldn't reach this server.",
                    )
                    .to_string()
            })?;
        if response.status().as_u16() == 409 {
            // Another refresh replaced this token moments ago and saved the newer one: use it once. Never a sign-out.
            let status = response.status().as_u16();
            let body = response
                .bytes()
                .map(|bytes| bytes.to_vec())
                .unwrap_or_default();
            let code = error_code_of(&body);
            if code.as_deref() == Some(REFRESH_SUPERSEDED) && !retried {
                retried = true;
                // The other refresh may still be saving its token: wait up to 2 s for it.
                let mut newer = None;
                for _ in 0..8 {
                    match host.load_token(scope)? {
                        Some(saved) if saved != token => {
                            newer = Some(saved);
                            break;
                        }
                        _ => std::thread::sleep(std::time::Duration::from_millis(250)),
                    }
                }
                if let Some(saved) = newer {
                    token = saved;
                    continue;
                }
            }
            break Err((
                code.clone(),
                api_error_message(
                    status,
                    code.as_deref(),
                    "Couldn't restore your launcher session.",
                ),
            ));
        }
        if !response.status().is_success() {
            break Err(refusal_parts(
                response,
                "Couldn't restore your launcher session.",
            ));
        }
        break response.json::<NativeSession>().map_err(|_| {
            (
                None,
                "The account server returned an invalid response.".to_string(),
            )
        });
    };
    let mut current_epoch = session_epoch::lock(scope.key());
    session_epoch::check(epoch, *current_epoch)?;
    let session = match parsed {
        Ok(session) => session,
        Err((code, error)) => {
            invalidate_access_token_for(scope);
            if ends_session(code.as_deref()) {
                *current_epoch += 1;
                let _ = host.clear_token(scope);
                host.session_ended(scope);
            }
            return Err(error);
        }
    };
    host.save_token(scope, &session.refresh_token)?;
    cache_access(scope, *current_epoch, &session);
    Ok(session)
}

/// Commits a fresh sign-in of `scope`: nothing else may have changed the scope's account meanwhile, the old session's
/// dependants stop, and the new refresh token is saved under the scope that asked.
fn commit_sign_in(
    host: &dyn SessionHost,
    scope: &AuthScope,
    expected_epoch: u64,
    session: NativeSession,
) -> Result<NativeAccount, String> {
    let mut epoch = session_epoch::lock(scope.key());
    session_epoch::check(expected_epoch, *epoch)?;
    *epoch += 1;
    host.session_ended(scope);
    host.save_token(scope, &session.refresh_token)?;
    cache_access(scope, *epoch, &session);
    Ok(session.account)
}

fn login_with(
    host: &dyn SessionHost,
    scope: &AuthScope,
    expected_epoch: u64,
    email: &str,
    password: &str,
) -> Result<NativeAccount, String> {
    let response = http_client_for(scope)?
        .post(format!("{}/launcher/v1/auth/login", scope.base_url()))
        .json(&LoginRequest {
            email,
            password,
            device_id: "native-windows-launcher",
            device_name: "Windows PC",
        })
        .send()
        .map_err(|_| {
            scope
                .pick(
                    "Can't reach the Mystic Paradox server right now.",
                    "Can't reach this server right now.",
                )
                .to_string()
        })?;
    let session: NativeSession = parse_success(response, "Sign-in failed.")?;
    commit_sign_in(host, scope, expected_epoch, session)
}

fn restore_with(
    host: &dyn SessionHost,
    scope: &AuthScope,
) -> Result<Option<NativeAccount>, String> {
    if host.load_token(scope)?.is_none() {
        return Ok(None);
    }
    refresh_session_with(host, scope).map(|session| Some(session.account))
}

/// Local sign-out of `scope`: the epoch moves on, the access token is dropped, the scope's dependants stop and its
/// saved session is cleared before anything is said to the server. Returns the refresh token to revoke there, if one
/// was saved.
fn sign_out_locally(host: &dyn SessionHost, scope: &AuthScope) -> Result<Option<String>, String> {
    let mut epoch = session_epoch::lock(scope.key());
    *epoch += 1;
    invalidate_access_token_for(scope);
    // Revoke local Guard state before propagating any secure-store error. If the
    // credential store is temporarily unavailable, a protected game/host must
    // still be stopped and its account-bound sessions invalidated immediately.
    let refresh_token = host.load_token(scope);
    host.session_ended(scope);
    let refresh_token = refresh_token?;
    host.clear_token(scope)?;
    drop(epoch);
    Ok(refresh_token)
}

/// Rotates the refresh token and revokes the resulting session family on `scope`'s own backend.
fn revoke_remote_session(scope: &AuthScope, refresh_token: &str) -> Result<(), String> {
    let client = http_client_for(scope)?;
    let response = client
        .post(format!("{}/launcher/v1/auth/refresh", scope.base_url()))
        .json(&RefreshRequest {
            refresh_token,
            device_id: "native-windows-launcher",
            device_name: "Windows PC",
        })
        .send()
        .map_err(|_| "Couldn't reach the account server.".to_string())?;
    let session: NativeSession = parse_success(response, "Couldn't revoke the launcher session.")?;
    let response = client
        .post(format!("{}/launcher/v1/auth/logout", scope.base_url()))
        .bearer_auth(&session.access_token)
        .send()
        .map_err(|_| "Couldn't reach the account server.".to_string())?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(safe_api_error(response, "Sign-out failed."))
    }
}

// ---- which scope a command works on -----------------------------------------------------------------------------

/// The scope of the selected server (`server_id`, when the UI names one, must be it), without the warning check.
fn selected_scope(app: &AppHandle, server_id: Option<&str>) -> Result<AuthScope, String> {
    scope::scope_for(&servers::store::load(app), server_id)
}

/// Whether the player has accepted `scope`'s warning: official-network scopes need none.
fn warning_accepted(app: &AppHandle, scope: &AuthScope) -> bool {
    match scope {
        AuthScope::Official => true,
        AuthScope::Local { id, .. } => consent::is_accepted(app, id),
    }
}

/// The scope a command that CONTACTS a server works on: the selected server's, and for a local server only once its
/// LOCAL SERVER WARNING was accepted. Nothing is sent to a local server before that.
pub(crate) fn command_scope(app: &AppHandle, server_id: Option<&str>) -> Result<AuthScope, String> {
    let scope = selected_scope(app, server_id)?;
    if !warning_accepted(app, &scope) {
        return Err(consent::NOT_ACCEPTED.to_string());
    }
    Ok(scope)
}

#[tauri::command]
pub async fn native_restore_session(
    app: AppHandle,
    server_id: Option<String>,
) -> Result<Option<NativeAccount>, String> {
    run_auth_task(move || {
        let scope = command_scope(&app, server_id.as_deref())?;
        restore_with(&AppHost(&app), &scope)
    })
    .await
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeServerStatus {
    pub online: bool,
    pub supported_build_changelist: u32,
    /// [2026-10-15] The official server's play switch. An older backend sends none, which means available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub official_play: Option<NativeOfficialPlay>,
}

/// [2026-10-15] `officialPlay` of `/launcher/v1/status`: the official server cannot be played while `available` is false.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeOfficialPlay {
    #[serde(default = "default_available")]
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

fn default_available() -> bool {
    true
}

/// [2026-10-15] The play switch to show: a status without the field (an older backend) is available.
fn official_play_or_available(play: Option<NativeOfficialPlay>) -> NativeOfficialPlay {
    play.unwrap_or(NativeOfficialPlay {
        available: true,
        message: None,
    })
}

/// `GET /launcher/v1/status` of `scope`'s backend.
pub(crate) fn fetch_status(scope: &AuthScope) -> Result<NativeServerStatus, String> {
    let response = http_client_for(scope)?
        .get(format!("{}/launcher/v1/status", scope.base_url()))
        .send()
        .map_err(|_| {
            scope
                .pick(
                    "Can't reach the Mystic Paradox service right now.",
                    "Can't reach this server right now.",
                )
                .to_string()
        })?;
    parse_success(response, "Couldn't check the service health.")
}

#[tauri::command]
pub async fn native_get_server_status(
    app: AppHandle,
    server_id: Option<String>,
) -> Result<NativeServerStatus, String> {
    run_auth_task(move || {
        let scope = command_scope(&app, server_id.as_deref())?;
        fetch_status(&scope)
    })
    .await
}

#[derive(Deserialize, Serialize)]
pub struct NativeUsernameCheck {
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// The registration screen's availability check, answered by the SELECTED server's backend (a local server's
/// usernames are its own).
#[tauri::command]
pub async fn native_check_username(
    app: AppHandle,
    server_id: Option<String>,
    name: String,
) -> Result<NativeUsernameCheck, String> {
    run_auth_task(move || {
        let scope = command_scope(&app, server_id.as_deref())?;
        let response = http_client_for(&scope)?
            .get(format!("{}/launcher/v1/username", scope.base_url()))
            .query(&[("name", name.as_str())])
            .send()
            .map_err(|_| {
                scope
                    .pick(
                        "Can't reach the Mystic Paradox server right now.",
                        "Can't reach this server right now.",
                    )
                    .to_string()
            })?;
        parse_success(response, "Couldn't check that username.")
    })
    .await
}

#[tauri::command]
pub async fn native_login(
    app: AppHandle,
    server_id: Option<String>,
    email: String,
    password: String,
) -> Result<NativeAccount, String> {
    run_auth_task(move || {
        let scope = command_scope(&app, server_id.as_deref())?;
        let expected_epoch = session_epoch::current(scope.key());
        login_with(&AppHost(&app), &scope, expected_epoch, &email, &password)
    })
    .await
}

/// [2026-10-14] `consent` is the player's acceptance of the Terms of Use and Privacy Policy. The official backend (the
/// official server and Paradox realms) requires it; a local server keeps its own rules, so nothing is sent to it.
#[tauri::command]
pub async fn native_register(
    app: AppHandle,
    server_id: Option<String>,
    email: String,
    password: String,
    consent: Option<NativeConsentInput>,
    display_name: Option<String>,
) -> Result<NativeRegistration, String> {
    run_auth_task(move || {
        let scope = command_scope(&app, server_id.as_deref())?;
        let expected_epoch = session_epoch::current(scope.key());
        let consent = match (&scope, consent) {
            (AuthScope::Official, Some(input)) => Some(input.into_request()?),
            (AuthScope::Official, None) => {
                return Err(
                    "Accept the Terms of Use and the Privacy Policy to create an account."
                        .to_string(),
                )
            }
            (AuthScope::Local { .. }, _) => None,
        };
        let response = http_client_for(&scope)?
            .post(format!("{}/launcher/v1/auth/register", scope.base_url()))
            .json(&RegisterRequest {
                display_name: display_name.as_deref(),
                email: &email,
                password: &password,
                device_id: "native-windows-launcher",
                device_name: "Windows PC",
                consent: consent.as_ref(),
            })
            .send()
            .map_err(|_| {
                scope
                    .pick(
                        "Can't reach the Mystic Paradox server right now.",
                        "Can't reach this server right now.",
                    )
                    .to_string()
            })?;
        let pending: PendingRegistration = parse_named_success(response, "Registration failed.")?;
        // [2026-10-15] Only the official backend sends codes; a local server's answer is taken as it was before.
        let verification_required = scope.is_official() && pending.verification_required;
        end_pending_sign_in(&AppHost(&app), &scope, expected_epoch)?;
        Ok(NativeRegistration {
            account: pending.account,
            verification_required,
        })
    })
    .await
}

// ---- [2026-10-15] email codes, password resets and the official play switch ------------------------------------------
// The email routes belong to the official backend (the official server and Paradox realms), as account deletion does: a
// local server keeps its own accounts and is refused before any request. A verify or reset that succeeds signs in exactly
// as login does (same device, same base URL, same epoch check and saved refresh token).

const EMAIL_CODES_ON_OFFICIAL_ONLY: &str = "Email codes and password resets belong to Mystic Paradox accounts. This server keeps its own accounts.";

/// Ends a sign-in the server holds for approval: nothing stays signed in and the scope's epoch moves on.
fn end_pending_sign_in(
    host: &dyn SessionHost,
    scope: &AuthScope,
    expected_epoch: u64,
) -> Result<(), String> {
    let mut epoch = session_epoch::lock(scope.key());
    session_epoch::check(expected_epoch, *epoch)?;
    *epoch += 1;
    let _ = host.clear_token(scope);
    host.session_ended(scope);
    Ok(())
}

/// The scope of the email routes: the official one only.
fn require_official_email(scope: AuthScope) -> Result<AuthScope, String> {
    if scope.is_official() {
        Ok(scope)
    } else {
        Err(EMAIL_CODES_ON_OFFICIAL_ONLY.to_string())
    }
}

fn official_email_scope(app: &AppHandle, server_id: Option<&str>) -> Result<AuthScope, String> {
    require_official_email(selected_scope(app, server_id)?)
}

fn unreachable_account_server(scope: &AuthScope) -> String {
    scope
        .pick(
            "Can't reach the Mystic Paradox server right now.",
            "Can't reach this server right now.",
        )
        .to_string()
}

/// Signs in from a verify or reset answer, as login does. An answer that waits for approval ends the attempt instead.
fn settle_email_answer(
    host: &dyn SessionHost,
    scope: &AuthScope,
    expected_epoch: u64,
    answer: EmailAnswer,
) -> Result<NativeEmailOutcome, String> {
    if answer.approval_required {
        end_pending_sign_in(host, scope, expected_epoch)?;
        return Ok(NativeEmailOutcome {
            approval_required: true,
            account: answer.account,
        });
    }
    let (Some(access_token), Some(refresh_token)) = (answer.access_token, answer.refresh_token)
    else {
        return Err("The account server returned an invalid response.".to_string());
    };
    let session = NativeSession {
        access_token,
        refresh_token,
        account: answer.account,
    };
    let account = commit_sign_in(host, scope, expected_epoch, session)?;
    Ok(NativeEmailOutcome {
        approval_required: false,
        account,
    })
}

/// `POST /launcher/v1/auth/email/verify`: the password AND the emailed code must match.
pub(crate) fn verify_email_with(
    host: &dyn SessionHost,
    scope: &AuthScope,
    expected_epoch: u64,
    email: &str,
    password: &str,
    code: &str,
) -> Result<NativeEmailOutcome, String> {
    let response = http_client_for(scope)?
        .post(format!(
            "{}/launcher/v1/auth/email/verify",
            scope.base_url()
        ))
        .json(&EmailVerifyRequest {
            email,
            password,
            code,
            device_id: "native-windows-launcher",
            device_name: "Windows PC",
        })
        .send()
        .map_err(|_| unreachable_account_server(scope))?;
    let answer: EmailAnswer = parse_success(response, "Couldn't verify your email.")?;
    settle_email_answer(host, scope, expected_epoch, answer)
}

/// `POST /launcher/v1/auth/password/reset`: a new password with the emailed code. It verifies the address as well.
pub(crate) fn reset_password_with(
    host: &dyn SessionHost,
    scope: &AuthScope,
    expected_epoch: u64,
    email: &str,
    code: &str,
    new_password: &str,
) -> Result<NativeEmailOutcome, String> {
    let response = http_client_for(scope)?
        .post(format!(
            "{}/launcher/v1/auth/password/reset",
            scope.base_url()
        ))
        .json(&PasswordResetRequest {
            email,
            code,
            new_password,
            device_id: "native-windows-launcher",
            device_name: "Windows PC",
        })
        .send()
        .map_err(|_| unreachable_account_server(scope))?;
    let answer: EmailAnswer = parse_success(response, "Couldn't set your new password.")?;
    settle_email_answer(host, scope, expected_epoch, answer)
}

/// The routes that send only the address (a new code, a forgotten password). A success is a generic answer.
fn send_email_request(
    scope: &AuthScope,
    path: &str,
    email: &str,
    fallback: &str,
) -> Result<(), String> {
    let response = http_client_for(scope)?
        .post(format!("{}{}", scope.base_url(), path))
        .json(&EmailRequest { email })
        .send()
        .map_err(|_| unreachable_account_server(scope))?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(safe_api_error(response, fallback))
    }
}

pub(crate) fn resend_email_code_with(scope: &AuthScope, email: &str) -> Result<(), String> {
    send_email_request(
        scope,
        "/launcher/v1/auth/email/resend",
        email,
        "Couldn't send a new code.",
    )
}

pub(crate) fn forgot_password_with(scope: &AuthScope, email: &str) -> Result<(), String> {
    send_email_request(
        scope,
        "/launcher/v1/auth/password/forgot",
        email,
        "Couldn't send a code.",
    )
}

#[tauri::command]
pub async fn native_verify_email(
    app: AppHandle,
    server_id: Option<String>,
    email: String,
    password: String,
    code: String,
) -> Result<NativeEmailOutcome, String> {
    run_auth_task(move || {
        let scope = official_email_scope(&app, server_id.as_deref())?;
        let expected_epoch = session_epoch::current(scope.key());
        verify_email_with(
            &AppHost(&app),
            &scope,
            expected_epoch,
            &email,
            &password,
            &code,
        )
    })
    .await
}

#[tauri::command]
pub async fn native_resend_email_code(
    app: AppHandle,
    server_id: Option<String>,
    email: String,
) -> Result<(), String> {
    run_auth_task(move || {
        let scope = official_email_scope(&app, server_id.as_deref())?;
        resend_email_code_with(&scope, &email)
    })
    .await
}

#[tauri::command]
pub async fn native_forgot_password(
    app: AppHandle,
    server_id: Option<String>,
    email: String,
) -> Result<(), String> {
    run_auth_task(move || {
        let scope = official_email_scope(&app, server_id.as_deref())?;
        forgot_password_with(&scope, &email)
    })
    .await
}

#[tauri::command]
pub async fn native_reset_password(
    app: AppHandle,
    server_id: Option<String>,
    email: String,
    code: String,
    new_password: String,
) -> Result<NativeEmailOutcome, String> {
    run_auth_task(move || {
        let scope = official_email_scope(&app, server_id.as_deref())?;
        let expected_epoch = session_epoch::current(scope.key());
        reset_password_with(
            &AppHost(&app),
            &scope,
            expected_epoch,
            &email,
            &code,
            &new_password,
        )
    })
    .await
}

/// [2026-10-15] The official server's play switch, read from its own status whichever server is selected (the server list
/// marks the official server while another is chosen). No token is sent; an unreadable status is an error the UI ignores.
#[tauri::command]
pub async fn native_official_play() -> Result<NativeOfficialPlay, String> {
    run_auth_task(|| {
        fetch_status(&AuthScope::Official)
            .map(|status| official_play_or_available(status.official_play))
    })
    .await
}

/// Discord sign-in belongs to the official account system: it always completes on the OFFICIAL scope, whichever
/// server is selected. (The UI offers it on official servers only.)
#[tauri::command]
pub async fn native_discord_complete(
    app: AppHandle,
    code: String,
) -> Result<NativeAccount, String> {
    run_auth_task(move || {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct CompleteRequest<'a> {
            code: &'a str,
            device_id: &'a str,
            device_name: &'a str,
        }
        let scope = AuthScope::Official;
        let expected_epoch = session_epoch::current(scope.key());
        let response = http_client()?
            .post(format!(
                "{}/launcher/v1/auth/discord/complete",
                scope.base_url()
            ))
            .json(&CompleteRequest {
                code: &code,
                device_id: "native-windows-launcher",
                device_name: "Windows PC",
            })
            .send()
            .map_err(|_| "Couldn't complete Discord sign-in.".to_string())?;
        let session: NativeSession = parse_success(response, "Discord sign-in failed.")?;
        commit_sign_in(&AppHost(&app), &scope, expected_epoch, session)
    })
    .await
}

#[tauri::command]
pub async fn native_start_discord_login(app: AppHandle) -> Result<(), String> {
    run_auth_task(move || {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct StartResponse {
            authorize_url: String,
        }

        let response = http_client()?
            .post(format!("{}/launcher/v1/auth/discord/start", api_base_url()))
            .json(&DeviceRequest {
                device_id: "native-windows-launcher",
                device_name: "Windows PC",
            })
            .send()
            .map_err(|_| "Couldn't start Discord sign-in.".to_string())?;
        let start: StartResponse = parse_success(response, "Couldn't start Discord sign-in.")?;
        let parsed = Url::parse(&start.authorize_url)
            .map_err(|_| "Discord returned an invalid URL.".to_string())?;
        if parsed.scheme() != "https" || parsed.host_str() != Some("discord.com") {
            return Err("Refusing to open a non-Discord URL.".to_string());
        }
        app.opener()
            .open_url(start.authorize_url, None::<&str>)
            .map_err(|_| "Couldn't open Discord in your browser.".to_string())
    })
    .await
}

// ---- [2026-10-15] linking and unlinking Discord in Settings (the official account) ---------------------------------
// Discord never creates an account: sign-in with an unlinked Discord user is refused by the backend (the callback's
// `auth/error` deep link), and linking happens here, for the signed-in account. The callback comes back as
// `mysticparadox://link/done` or `mysticparadox://link/error?code=...` (auth/deep_link.rs).

/// The Discord address the browser is sent to: https on discord.com only, as the sign-in checks it.
pub(crate) fn checked_discord_url(url: &str) -> Result<String, String> {
    let parsed = Url::parse(url).map_err(|_| "Discord returned an invalid URL.".to_string())?;
    if parsed.scheme() != "https" || parsed.host_str() != Some("discord.com") {
        return Err("Refusing to open a non-Discord URL.".to_string());
    }
    Ok(url.to_string())
}

/// `POST /launcher/v1/account/discord/link/start` with the signed-in session: the authorise address for this account.
pub(crate) fn discord_link_start_with(
    host: &dyn SessionHost,
    scope: &AuthScope,
) -> Result<String, String> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct LinkStart {
        authorize_url: String,
    }

    let response = send_authorized_with(host, scope, |token| {
        http_client_for(scope)?
            .post(format!(
                "{}/launcher/v1/account/discord/link/start",
                scope.base_url()
            ))
            .bearer_auth(token)
            .send()
            .map_err(|_| "Couldn't start linking Discord.".to_string())
    })?;
    let start: LinkStart = parse_success(response, "Couldn't start linking Discord.")?;
    checked_discord_url(&start.authorize_url)
}

/// [2026-10-15] The sentence for a rate-limited unlink. The Account panel reads its code, so it keeps the code.
const UNLINK_RATE_LIMITED: &str = "Too many tries. Wait a minute and try again.";

/// [2026-10-15] The answer of an unlink route. A rate limit keeps its code; every other refusal reads as the shared table
/// reads it (`safe_api_error`), so the coded ones (`AUTH_CODE_INVALID`, `AUTH_EMAIL_UNAVAILABLE`) keep their code too.
fn unlink_answer<T: DeserializeOwned>(
    response: reqwest::blocking::Response,
    fallback: &str,
) -> Result<T, String> {
    if response.status().is_success() {
        return response
            .json::<T>()
            .map_err(|_| "The account server returned an invalid response.".to_string());
    }
    let status = response.status().as_u16();
    let body = response
        .bytes()
        .map(|bytes| bytes.to_vec())
        .unwrap_or_default();
    if let Some(message) = deactivated_message(&body) {
        return Err(message);
    }
    match error_code_of(&body).as_deref() {
        Some("AUTH_RATE_LIMITED") => Err(coded("AUTH_RATE_LIMITED", UNLINK_RATE_LIMITED)),
        code => Err(api_error_message(status, code, fallback)),
    }
}

/// [2026-10-15] The code a Discord unlink was mailed to, masked (`s***@example.com`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeUnlinkCode {
    pub email: String,
}

/// [2026-10-15] `POST /launcher/v1/account/discord/unlink/start` (signed in, body `{}`): mails the unlink code. The
/// answer is `{ sent, email }`, the address masked; a resend calls this again.
pub(crate) fn start_discord_unlink_with(
    host: &dyn SessionHost,
    scope: &AuthScope,
) -> Result<NativeUnlinkCode, String> {
    #[derive(Deserialize)]
    struct Started {
        email: String,
    }

    let response = send_authorized_with(host, scope, |token| {
        http_client_for(scope)?
            .post(format!(
                "{}/launcher/v1/account/discord/unlink/start",
                scope.base_url()
            ))
            .bearer_auth(token)
            .json(&serde_json::json!({}))
            .send()
            .map_err(|_| "Couldn't reach the account server.".to_string())
    })?;
    let started: Started = unlink_answer(response, "Couldn't start unlinking Discord.")?;
    Ok(NativeUnlinkCode {
        email: started.email,
    })
}

/// [2026-10-15] `POST /launcher/v1/account/discord/unlink` (signed in) `{ code }`: checks the emailed code and unlinks
/// Discord. The account without its Discord link, as `{ account }`.
pub(crate) fn confirm_discord_unlink_with(
    host: &dyn SessionHost,
    scope: &AuthScope,
    code: &str,
) -> Result<NativeAccount, String> {
    #[derive(Serialize)]
    struct CodeRequest<'a> {
        code: &'a str,
    }
    #[derive(Deserialize)]
    struct Unlinked {
        account: NativeAccount,
    }

    let response = send_authorized_with(host, scope, |token| {
        http_client_for(scope)?
            .post(format!(
                "{}/launcher/v1/account/discord/unlink",
                scope.base_url()
            ))
            .bearer_auth(token)
            .json(&CodeRequest { code })
            .send()
            .map_err(|_| "Couldn't reach the account server.".to_string())
    })?;
    let unlinked: Unlinked = unlink_answer(response, "Couldn't unlink Discord.")?;
    Ok(unlinked.account)
}

/// Opens Discord's authorise page for linking this account. The result comes back by deep link.
#[tauri::command]
pub async fn native_start_discord_link(app: AppHandle) -> Result<(), String> {
    run_auth_task(move || {
        let url = discord_link_start_with(&AppHost(&app), &AuthScope::Official)?;
        app.opener()
            .open_url(url, None::<&str>)
            .map_err(|_| "Couldn't open Discord in your browser.".to_string())
    })
    .await
}

/// [2026-10-15] Unlinking step one: emails the code and answers the masked address it went to. Refused
/// (`AUTH_DISCORD_ONLY_LOGIN`) when Discord is the account's only sign-in.
#[tauri::command]
pub async fn native_start_discord_unlink(app: AppHandle) -> Result<NativeUnlinkCode, String> {
    run_auth_task(move || start_discord_unlink_with(&AppHost(&app), &AuthScope::Official)).await
}

/// [2026-10-15] Unlinking step two: checks the emailed code and unlinks Discord. A wrong or expired code is
/// `AUTH_CODE_INVALID`.
#[tauri::command]
pub async fn native_confirm_discord_unlink(
    app: AppHandle,
    code: String,
) -> Result<NativeAccount, String> {
    run_auth_task(move || confirm_discord_unlink_with(&AppHost(&app), &AuthScope::Official, &code))
        .await
}

#[tauri::command]
pub async fn native_set_username(
    app: AppHandle,
    server_id: Option<String>,
    username: String,
) -> Result<NativeAccount, String> {
    run_auth_task(move || {
        #[derive(Serialize)]
        struct UsernameRequest<'a> {
            username: &'a str,
        }
        let scope = command_scope(&app, server_id.as_deref())?;
        let response = send_authorized_for(&app, &scope, |token| {
            http_client_for(&scope)?
                .post(format!("{}/launcher/v1/username", scope.base_url()))
                .bearer_auth(token)
                .json(&UsernameRequest {
                    username: &username,
                })
                .send()
                .map_err(|_| "Couldn't set your username.".to_string())
        })?;
        let account: NativeAccount = parse_named_success(response, "Couldn't set your username.")?;
        // The cached token still carries the pre-username account view.
        invalidate_access_token_for(&scope);
        Ok(account)
    })
    .await
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeLogUpload {
    pub auto: bool,
    /// [2026-11-05] Whether this account may send "Upload logs" now (backend `LogUploadPolicyField`: testers, or every player once
    /// the operator opens it). Read by Settings' Logs card; before this field reached the page, every player who was not a tester
    /// saw "available to tester accounts" even with the upload open to everyone. Absent on an older server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed: Option<bool>,
    /// Uploads are open, but this account must accept the Privacy Policy that says so first (Settings shows the accept card).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub privacy_needed: Option<bool>,
    /// That Privacy Policy's version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub privacy_version: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePolicy {
    pub policy_version: String,
    pub roles: Vec<String>,
    pub channel: String,
    pub managed_feature_ids: Vec<String>,
    pub log_upload: NativeLogUpload,
    pub guard_enforcement: String,
    pub diagnostics_profile: String,
    /// The server's half of the co-op switch (p2p/mod.rs); absent on a dedicated-only server.
    #[serde(default)]
    pub coop_hunts: bool,
    /// [2026-10-20] How strict the game-files check is (block, warn or off; launch/game_files.rs). Absent on an older server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub game_files: Option<String>,
    /// [2026-10-21] The main server's test server offer (backend `TestServerField`), read by Settings' test server card
    /// (auth/test_server.rs). Without this field the offer was dropped here and the card never showed. Absent for an account
    /// that is not offered it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_server: Option<NativeTestServerOffer>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTestServerOffer {
    #[serde(default)]
    pub offered: bool,
    #[serde(default)]
    pub current: bool,
}

// Shared by native_get_policy (badge/channel, exposed to JS) and secure_launch's flag
// reconciliation (Rust-internal, right before spawn_game) so both reuse a single already
//-fetched access token instead of each rotating the refresh token separately.
/// `GET /launcher/v1/policy` of `scope`'s backend with `access_token` (which must be that scope's own).
pub(crate) fn fetch_policy_from(
    scope: &AuthScope,
    access_token: &str,
) -> Result<NativePolicy, String> {
    let response = http_client_for(scope)?
        .get(format!("{}/launcher/v1/policy", scope.base_url()))
        .bearer_auth(access_token)
        .send()
        .map_err(|_| {
            scope
                .pick(
                    "Can't reach the Mystic Paradox server right now.",
                    "Can't reach this server right now.",
                )
                .to_string()
        })?;
    parse_success(response, "Couldn't refresh your account policy.")
}

/// `fetch_policy_from` on the OFFICIAL scope (the held co-op bootstraps).
#[cfg_attr(not(mystic_p2p), allow(dead_code))]
pub(crate) fn fetch_policy(access_token: &str) -> Result<NativePolicy, String> {
    fetch_policy_from(&AuthScope::Official, access_token)
}

fn fetch_policy_cached_with(
    host: &dyn SessionHost,
    scope: &AuthScope,
) -> Result<NativePolicy, String> {
    let response = send_authorized_with(host, scope, |token| {
        http_client_for(scope)?
            .get(format!("{}/launcher/v1/policy", scope.base_url()))
            .bearer_auth(token)
            .send()
            .map_err(|_| {
                scope
                    .pick(
                        "Can't reach the Mystic Paradox server right now.",
                        "Can't reach this server right now.",
                    )
                    .to_string()
            })
    })?;
    parse_success(response, "Couldn't refresh your account policy.")
}

/// `fetch_policy_from` with the cached access token, for callers that do not already hold one (OFFICIAL scope).
pub(crate) fn fetch_policy_cached(app: &AppHandle) -> Result<NativePolicy, String> {
    fetch_policy_cached_with(&AppHost(app), &AuthScope::Official)
}

// Called after login, after session restore, and immediately before Play — the runtime
// caches several flags for the process lifetime, so this must run before spawn_game(),
// not just periodically in the background. secure_launch re-fetches it with a fresh session.
#[tauri::command]
pub async fn native_get_policy(
    app: AppHandle,
    server_id: Option<String>,
) -> Result<NativePolicy, String> {
    run_auth_task(move || {
        let scope = command_scope(&app, server_id.as_deref())?;
        fetch_policy_cached_with(&AppHost(&app), &scope)
    })
    .await
}

/// The periodic account-status check. It reads `/launcher/v1/me` with the cached access token
/// instead of rotating the refresh token every two minutes; the backend still re-checks the
/// session family and account admission on every request.
#[tauri::command]
pub async fn native_refresh_account(
    app: AppHandle,
    server_id: Option<String>,
) -> Result<NativeAccount, String> {
    run_auth_task(move || {
        let scope = command_scope(&app, server_id.as_deref())?;
        let response = send_authorized_for(&app, &scope, |token| {
            http_client_for(&scope)?
                .get(format!("{}/launcher/v1/me", scope.base_url()))
                .bearer_auth(token)
                .send()
                .map_err(|_| {
                    scope
                        .pick(
                            "Couldn't reach the Mystic Paradox account server.",
                            "Couldn't reach this server.",
                        )
                        .to_string()
                })
        })?;
        let account: NativeAccount =
            parse_success(response, "Couldn't refresh your account status.")?;
        Ok(account)
    })
    .await
}

#[tauri::command]
pub async fn native_logout(app: AppHandle, server_id: Option<String>) -> Result<(), String> {
    run_auth_task(move || {
        // Signing out needs no warning check: it clears this PC's saved session. The server is told only when it may
        // be contacted.
        let scope = selected_scope(&app, server_id.as_deref())?;
        let may_contact = warning_accepted(&app, &scope);
        logout_local_session(&app, &scope, may_contact)
    })
    .await
}

fn logout_local_session(
    app: &AppHandle,
    scope: &AuthScope,
    may_contact: bool,
) -> Result<(), String> {
    let refresh_token = sign_out_locally(&AppHost(app), scope)?;

    // Local sign-out must never wait for an offline server. If a token existed,
    // rotate it and revoke the resulting session family in the background.
    if let (Some(refresh_token), true) = (refresh_token, may_contact) {
        let scope = scope.clone();
        let _background_revoke = tauri::async_runtime::spawn_blocking(move || {
            revoke_remote_session(&scope, &refresh_token)
        });
    }

    Ok(())
}

/// [2026-10-23] Whether the selected server's sign-in is still saved. The screens ask after a failed restore or account read:
/// the native side removes it only when the server ended the session (`ends_session`), so a sign-in that is still saved means
/// "try again", never "signed out".
#[tauri::command]
pub async fn native_has_saved_session(
    app: AppHandle,
    server_id: Option<String>,
) -> Result<bool, String> {
    run_auth_task(move || {
        let scope = selected_scope(&app, server_id.as_deref())?;
        Ok(AppHost(&app).load_token(&scope)?.is_some())
    })
    .await
}

#[tauri::command]
pub async fn native_forget_session(
    app: AppHandle,
    server_id: Option<String>,
) -> Result<(), String> {
    run_auth_task(move || {
        let scope = selected_scope(&app, server_id.as_deref())?;
        let host = AppHost(&app);
        let mut epoch = session_epoch::lock(scope.key());
        *epoch += 1;
        invalidate_access_token_for(&scope);
        // Wait for process registration on a blocking worker, never on the UI thread.
        // Revoke protected processes even if the credential store is unavailable.
        let clear_result = host.clear_token(&scope);
        host.session_ended(&scope);
        clear_result
    })
    .await
}

/// A removed local server leaves nothing behind: its saved session (Credential Manager entry and DPAPI file), its
/// cached access token, and the choices made in its warning.
pub(crate) fn forget_server(app: &AppHandle, entry: &servers::ServerEntry) {
    consent::forget(app, &entry.id);
    if let Ok(scope @ AuthScope::Local { .. }) = AuthScope::from_entry(entry) {
        invalidate_access_token_for(&scope);
        let _ = secure_store::clear(app, &scope);
    }
}

#[cfg(test)]
mod tests {
    use super::super::test_support::{access_token, error_json, mock_backend, session_json};
    use super::*;

    #[test]
    fn the_policy_keeps_the_test_server_offer_for_the_settings_card() {
        let base = r#""policyVersion":"1","roles":["admin"],"channel":"dev","managedFeatureIds":[],"logUpload":{"auto":false},"guardEnforcement":"observe","diagnosticsProfile":"production""#;
        let offered: NativePolicy = serde_json::from_str(&format!(
            r#"{{{base},"testServer":{{"offered":true,"current":false}}}}"#
        ))
        .unwrap();
        let page = serde_json::to_value(&offered).unwrap();
        assert_eq!(
            page["testServer"]["offered"], true,
            "the page reads policy.testServer.offered"
        );
        assert_eq!(page["testServer"]["current"], false);
        let none: NativePolicy = serde_json::from_str(&format!("{{{base}}}")).unwrap();
        assert!(none.test_server.is_none());
        assert!(serde_json::to_value(&none)
            .unwrap()
            .get("testServer")
            .is_none());
    }

    #[test]
    fn the_policy_keeps_the_log_upload_access_for_the_settings_card() {
        let base = r#""policyVersion":"1","roles":[],"channel":"stable","managedFeatureIds":[],"guardEnforcement":"observe","diagnosticsProfile":"production""#;
        let open: NativePolicy = serde_json::from_str(&format!(
            r#"{{{base},"logUpload":{{"auto":false,"allowed":true,"privacyNeeded":false,"privacyVersion":"2026-11-01"}}}}"#
        ))
        .unwrap();
        let page = serde_json::to_value(&open).unwrap();
        assert_eq!(
            page["logUpload"]["allowed"], true,
            "the page reads policy.logUpload.allowed"
        );
        assert_eq!(page["logUpload"]["privacyNeeded"], false);
        assert_eq!(page["logUpload"]["privacyVersion"], "2026-11-01");
        let accept: NativePolicy = serde_json::from_str(&format!(
            r#"{{{base},"logUpload":{{"auto":false,"allowed":false,"privacyNeeded":true,"privacyVersion":"2026-11-01"}}}}"#
        ))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&accept).unwrap()["logUpload"]["privacyNeeded"],
            true
        );
        let older: NativePolicy =
            serde_json::from_str(&format!(r#"{{{base},"logUpload":{{"auto":false}}}}"#)).unwrap();
        let older_page = serde_json::to_value(&older).unwrap();
        assert!(older_page["logUpload"].get("allowed").is_none());
        assert!(older_page["logUpload"].get("privacyNeeded").is_none());
    }

    #[test]
    fn the_account_id_comes_from_the_access_tokens_user_id_claim() {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
        let token = |claims: &str| format!("h.{}.s", URL_SAFE_NO_PAD.encode(claims));
        assert_eq!(
            access_token_account_id(&token(r#"{"userId":"4f6a2d1e00004000","sid":"x"}"#))
                .as_deref(),
            Some("4f6a2d1e00004000")
        );
        assert_eq!(
            access_token_account_id(&access_token("a")),
            None,
            "no userId claim"
        );
        assert_eq!(
            access_token_account_id(&token(r#"{"userId":"../x"}"#)),
            None
        );
        assert_eq!(access_token_account_id(&token(r#"{"userId":""}"#)), None);
        assert_eq!(access_token_account_id("not-a-token"), None);
    }

    // ---- an in-memory host and a mock backend --------------------------------------------------------------

    #[derive(Default)]
    struct TestHost {
        tokens: Mutex<BTreeMap<String, String>>,
        ended: Mutex<Vec<String>>,
    }

    impl TestHost {
        fn with(tokens: &[(&AuthScope, &str)]) -> Self {
            let host = Self::default();
            for (scope, token) in tokens {
                host.tokens
                    .lock()
                    .unwrap()
                    .insert(scope.key().to_string(), token.to_string());
            }
            host
        }

        fn token(&self, scope: &AuthScope) -> Option<String> {
            self.tokens.lock().unwrap().get(scope.key()).cloned()
        }

        fn ended(&self) -> Vec<String> {
            self.ended.lock().unwrap().clone()
        }
    }

    impl SessionHost for TestHost {
        fn load_token(&self, scope: &AuthScope) -> Result<Option<String>, String> {
            Ok(self.token(scope))
        }

        fn save_token(&self, scope: &AuthScope, token: &str) -> Result<(), String> {
            self.tokens
                .lock()
                .unwrap()
                .insert(scope.key().to_string(), token.to_string());
            Ok(())
        }

        fn clear_token(&self, scope: &AuthScope) -> Result<(), String> {
            self.tokens.lock().unwrap().remove(scope.key());
            Ok(())
        }

        fn session_ended(&self, scope: &AuthScope) {
            self.ended.lock().unwrap().push(scope.key().to_string());
        }
    }

    fn local(id: &str, base: &str) -> AuthScope {
        AuthScope::Local {
            id: id.to_string(),
            base_url: base.to_string(),
        }
    }

    // ---- routing: which backend, which store ---------------------------------------------------------------

    #[test]
    fn a_local_refresh_posts_only_the_local_token_to_the_local_backend() {
        let (base, requests) = mock_backend(vec![(200, session_json("local-a", "rotated-local"))]);
        let scope = local("s-auth-refresh", &base);
        let host = TestHost::with(&[
            (&AuthScope::Official, "official-refresh-secret"),
            (&scope, "local-refresh-secret"),
        ]);
        let session = refresh_session_with(&host, &scope).unwrap();
        assert_eq!(session.account.user_id, "user-local-a");

        let request = requests.recv().unwrap();
        assert_eq!(request.method, "post");
        assert_eq!(request.path, "/launcher/v1/auth/refresh");
        assert!(request.text.contains("local-refresh-secret"));
        assert!(
            !request.text.contains("official-refresh-secret"),
            "the official refresh token never reaches a local server"
        );
        // The rotated token went to the local store; the official one is untouched.
        assert_eq!(host.token(&scope).as_deref(), Some("rotated-local"));
        assert_eq!(
            host.token(&AuthScope::Official).as_deref(),
            Some("official-refresh-secret")
        );
        assert!(requests.try_recv().is_err(), "exactly one request");
    }

    #[test]
    fn the_official_scope_never_reads_a_local_servers_saved_session() {
        let scope = local("s-auth-nofallback", "http://127.0.0.1:9");
        let host = TestHost::with(&[(&scope, "local-refresh-secret")]);
        // No official token: the official scope has no session, whatever the local store holds, and no request is made.
        let error = access_token_with(&host, &AuthScope::Official).unwrap_err();
        assert!(error.contains("expired"), "{error}");
        assert!(restore_with(&host, &AuthScope::Official).unwrap().is_none());
        assert_eq!(host.token(&scope).as_deref(), Some("local-refresh-secret"));
    }

    #[test]
    fn a_local_scope_never_reads_the_official_session() {
        let scope = local("s-auth-nofallback2", "http://127.0.0.1:9");
        let host = TestHost::with(&[(&AuthScope::Official, "official-refresh-secret")]);
        assert!(restore_with(&host, &scope).unwrap().is_none());
        assert!(access_token_with(&host, &scope).is_err());
        assert_eq!(
            host.token(&AuthScope::Official).as_deref(),
            Some("official-refresh-secret")
        );
    }

    #[test]
    fn access_tokens_are_cached_per_scope() {
        let a = local("s-auth-cache-a", "http://127.0.0.1:9");
        let b = local("s-auth-cache-b", "http://127.0.0.1:9");
        let session = |label: &str| NativeSession {
            access_token: access_token(label),
            refresh_token: "r".into(),
            account: serde_json::from_str::<NativeSession>(&session_json(label, "r"))
                .unwrap()
                .account,
        };
        cache_access(&a, session_epoch::current(a.key()), &session("a"));
        assert_eq!(cached_access(&a), Some(access_token("a")));
        assert_eq!(cached_access(&b), None, "another scope has no token");
        cache_access(&b, session_epoch::current(b.key()), &session("b"));
        assert_eq!(cached_access(&b), Some(access_token("b")));
        assert_eq!(cached_access(&a), Some(access_token("a")));
        invalidate_access_token_for(&a);
        assert_eq!(cached_access(&a), None);
        assert_eq!(
            cached_access(&b),
            Some(access_token("b")),
            "dropping one keeps the other"
        );
        // A sign-out (epoch bump) of one scope drops only its own cache.
        *session_epoch::lock(b.key()) += 1;
        assert_eq!(cached_access(&b), None);
    }

    // [2026-10-18] Two launcher processes refreshing with the same saved token.
    #[test]
    fn a_superseded_refresh_retries_once_with_the_token_the_other_refresh_saved() {
        let (base, requests) = mock_backend(vec![
            (409, error_json("AUTH_REFRESH_SUPERSEDED")),
            (200, session_json("local-race", "rotated-after-race")),
        ]);
        let scope = local("s-auth-superseded", &base);
        let host = TestHost::with(&[(&scope, "old-refresh")]);
        let session = std::thread::scope(|threads| {
            // The other process saves its newer token a moment after this one's refresh is refused.
            threads.spawn(|| {
                std::thread::sleep(std::time::Duration::from_millis(150));
                host.save_token(&scope, "newer-refresh").unwrap();
            });
            refresh_session_with(&host, &scope)
        })
        .unwrap();
        assert_eq!(session.account.user_id, "user-local-race");
        assert!(requests.recv().unwrap().text.contains("old-refresh"));
        assert!(
            requests.recv().unwrap().text.contains("newer-refresh"),
            "the retry uses the newer token"
        );
        assert_eq!(host.token(&scope).as_deref(), Some("rotated-after-race"));
        assert!(host.ended().is_empty(), "no sign-out");
    }

    #[test]
    fn a_superseded_refresh_without_a_newer_token_is_an_error_but_never_a_sign_out() {
        let (base, _requests) = mock_backend(vec![(409, error_json("AUTH_REFRESH_SUPERSEDED"))]);
        let scope = local("s-auth-superseded-alone", &base);
        let host = TestHost::with(&[(&scope, "old-refresh")]);
        let Err(error) = refresh_session_with(&host, &scope) else {
            panic!("a superseded refresh with no newer token must fail");
        };
        assert!(error.contains("renewed a moment ago"), "{error}");
        assert!(!error.contains("expired"));
        assert_eq!(
            host.token(&scope).as_deref(),
            Some("old-refresh"),
            "the saved session is kept"
        );
        assert!(host.ended().is_empty());
    }

    #[test]
    fn the_cross_process_refresh_lock_makes_a_second_holder_wait() {
        let scope = local("s-auth-cross-process-lock", "http://127.0.0.1:9");
        let first = cross_process_refresh_lock(&scope);
        assert!(first.0.is_some(), "the lock file opens");
        let started = std::time::Instant::now();
        let waited = std::thread::scope(|threads| {
            let second = threads.spawn(|| {
                let guard = cross_process_refresh_lock(&scope);
                (guard.0.is_some(), started.elapsed())
            });
            std::thread::sleep(std::time::Duration::from_millis(300));
            drop(first);
            second.join().unwrap()
        });
        assert!(waited.0, "the second holder gets the lock");
        assert!(
            waited.1 >= std::time::Duration::from_millis(250),
            "it waited for the first: {:?}",
            waited.1
        );
    }

    #[test]
    fn a_rejected_token_refreshes_the_same_scope_and_retries_there() {
        let (base, requests) = mock_backend(vec![
            (401, error_json("AUTH_UNAUTHORIZED")),
            (200, session_json("local-new", "rotated-local")),
            (200, "{}".to_string()),
        ]);
        let scope = local("s-auth-retry", &base);
        let host = TestHost::with(&[
            (&AuthScope::Official, "official-refresh-secret"),
            (&scope, "local-refresh-secret"),
        ]);
        // A cached token for the scope, which the server rejects.
        let stale = NativeSession {
            access_token: access_token("stale"),
            refresh_token: "r".into(),
            account: serde_json::from_str::<NativeSession>(&session_json("s", "r"))
                .unwrap()
                .account,
        };
        cache_access(&scope, session_epoch::current(scope.key()), &stale);

        let sent = Mutex::new(Vec::new());
        let response = send_authorized_with(&host, &scope, |token| {
            sent.lock().unwrap().push(token.to_string());
            http_client_for(&scope)?
                .get(format!("{}/launcher/v1/me", scope.base_url()))
                .bearer_auth(token)
                .send()
                .map_err(|_| "unreachable".to_string())
        })
        .unwrap();
        assert!(response.status().is_success());
        assert_eq!(
            *sent.lock().unwrap(),
            vec![access_token("stale"), access_token("local-new")]
        );

        let first = requests.recv().unwrap();
        assert_eq!(first.path, "/launcher/v1/me");
        assert!(first.text.contains(&access_token("stale").to_lowercase()));
        let second = requests.recv().unwrap();
        assert_eq!(second.path, "/launcher/v1/auth/refresh");
        assert!(second.text.contains("local-refresh-secret"));
        let third = requests.recv().unwrap();
        assert!(third
            .text
            .contains(&access_token("local-new").to_lowercase()));
        for request in [&first, &second, &third] {
            assert!(!request.text.contains("official-refresh-secret"));
        }
        assert_eq!(host.token(&scope).as_deref(), Some("rotated-local"));
        assert_eq!(
            host.token(&AuthScope::Official).as_deref(),
            Some("official-refresh-secret")
        );
        assert!(host.ended().is_empty());
    }

    fn cache_stale_access(scope: &AuthScope) {
        let stale = NativeSession {
            access_token: access_token("stale"),
            refresh_token: "r".into(),
            account: serde_json::from_str::<NativeSession>(&session_json("s", "r"))
                .unwrap()
                .account,
        };
        cache_access(scope, session_epoch::current(scope.key()), &stale);
    }

    fn get_me(scope: &AuthScope, token: &str) -> Result<reqwest::blocking::Response, String> {
        http_client_for(scope)?
            .get(format!("{}/launcher/v1/me", scope.base_url()))
            .bearer_auth(token)
            .send()
            .map_err(|_| "unreachable".to_string())
    }

    #[test]
    fn a_routes_403_reaches_the_caller_with_its_code_and_never_rotates_the_session() {
        // [2026-10-23] Maintenance refuses hosting with 403 every few seconds; each one used to rotate the session.
        let (base, requests) = mock_backend(vec![(403, error_json("AUTH_APPROVAL_PENDING"))]);
        let scope = local("s-auth-403-refusal", &base);
        let host = TestHost::with(&[(&scope, "kept-refresh")]);
        cache_stale_access(&scope);
        let response = send_authorized_with(&host, &scope, |token| get_me(&scope, token)).unwrap();
        assert_eq!(response.status().as_u16(), 403);
        let body = response.bytes().unwrap().to_vec();
        assert_eq!(
            error_code_of(&body).as_deref(),
            Some("AUTH_APPROVAL_PENDING")
        );
        assert_eq!(requests.recv().unwrap().path, "/launcher/v1/me");
        assert!(requests.try_recv().is_err(), "no refresh was sent");
        assert_eq!(host.token(&scope).as_deref(), Some("kept-refresh"));
        assert!(host.ended().is_empty());
    }

    #[test]
    fn a_refresh_refused_for_maintenance_an_outage_or_a_rate_limit_keeps_the_saved_sign_in() {
        let (base, _requests) = mock_backend(vec![
            (403, error_json("AUTH_APPROVAL_PENDING")),
            (503, String::new()),
            (429, error_json("AUTH_RATE_LIMITED")),
        ]);
        let scope = local("s-auth-keep-sign-in", &base);
        let host = TestHost::with(&[(&scope, "kept-refresh")]);
        for _ in 0..3 {
            let error = refresh_session_with(&host, &scope).err().expect("refused");
            assert_eq!(
                host.token(&scope).as_deref(),
                Some("kept-refresh"),
                "{error}"
            );
        }
        assert!(host.ended().is_empty());
    }

    #[test]
    fn an_expired_session_or_a_banned_account_ends_the_sign_in() {
        let (base, _requests) = mock_backend(vec![(401, error_json("AUTH_REFRESH_INVALID"))]);
        let scope = local("s-auth-expired", &base);
        let host = TestHost::with(&[(&scope, "dead-refresh")]);
        assert!(refresh_session_with(&host, &scope).is_err());
        assert_eq!(host.token(&scope), None);
        assert_eq!(host.ended(), vec![scope.key().to_string()]);

        // A route refusing a banned account goes through the refresh, which the server refuses the same way: signed out.
        let (base, requests) = mock_backend(vec![
            (403, error_json("AUTH_ACCOUNT_BANNED")),
            (403, error_json("AUTH_ACCOUNT_BANNED")),
        ]);
        let scope = local("s-auth-banned", &base);
        let host = TestHost::with(&[(&scope, "banned-refresh")]);
        cache_stale_access(&scope);
        let error = send_authorized_with(&host, &scope, |token| get_me(&scope, token)).unwrap_err();
        assert_eq!(error, "This account has been banned.");
        assert_eq!(requests.recv().unwrap().path, "/launcher/v1/me");
        assert_eq!(requests.recv().unwrap().path, "/launcher/v1/auth/refresh");
        assert_eq!(host.token(&scope), None);
        assert_eq!(host.ended(), vec![scope.key().to_string()]);
    }

    #[test]
    fn an_expired_local_session_ends_only_the_local_scope() {
        let (base, requests) = mock_backend(vec![(401, error_json("AUTH_REFRESH_INVALID"))]);
        let scope = local("s-auth-expire", &base);
        let host = TestHost::with(&[
            (&AuthScope::Official, "official-refresh-secret"),
            (&scope, "local-refresh-secret"),
        ]);
        let official_epoch = session_epoch::current(AuthScope::Official.key());
        let local_epoch = session_epoch::current(scope.key());

        let error = refresh_session_with(&host, &scope).err().unwrap();
        assert!(error.contains("expired"), "{error}");
        requests.recv().unwrap();

        assert_eq!(host.token(&scope), None, "the local session is cleared");
        assert_eq!(
            host.token(&AuthScope::Official).as_deref(),
            Some("official-refresh-secret"),
            "the official session is not"
        );
        assert_eq!(host.ended(), vec![scope.key().to_string()]);
        assert_eq!(session_epoch::current(scope.key()), local_epoch + 1);
        assert_eq!(
            session_epoch::current(AuthScope::Official.key()),
            official_epoch
        );
    }

    #[test]
    fn a_sign_in_is_saved_under_the_scope_that_asked_and_sent_to_its_backend() {
        let (base, requests) =
            mock_backend(vec![(200, session_json("login", "fresh-local-refresh"))]);
        let scope = local("s-auth-login", &base);
        let host = TestHost::with(&[(&AuthScope::Official, "official-refresh-secret")]);
        let expected = session_epoch::current(scope.key());

        let account = login_with(
            &host,
            &scope,
            expected,
            "friend@example.com",
            "hunter2-password",
        )
        .unwrap();
        assert_eq!(account.user_id, "user-login");
        let request = requests.recv().unwrap();
        assert_eq!(request.path, "/launcher/v1/auth/login");
        assert!(request.text.contains("friend@example.com"));
        assert!(!request.text.contains("official-refresh-secret"));

        assert_eq!(host.token(&scope).as_deref(), Some("fresh-local-refresh"));
        assert_eq!(
            host.token(&AuthScope::Official).as_deref(),
            Some("official-refresh-secret")
        );
        assert_eq!(host.ended(), vec![scope.key().to_string()]);
        assert_eq!(session_epoch::current(scope.key()), expected + 1);
    }

    #[test]
    fn a_sign_in_that_lost_a_race_with_a_sign_out_is_not_saved() {
        let (base, requests) = mock_backend(vec![(200, session_json("late", "late-refresh"))]);
        let scope = local("s-auth-race", &base);
        let host = TestHost::default();
        let expected = session_epoch::current(scope.key());
        // The scope's account changed while the sign-in was in flight.
        *session_epoch::lock(scope.key()) += 1;
        assert!(login_with(&host, &scope, expected, "a@example.com", "pw-pw-pw-pw").is_err());
        requests.recv().unwrap();
        assert_eq!(host.token(&scope), None);
        assert!(host.ended().is_empty());
    }

    #[test]
    fn a_sign_in_while_another_scope_changes_still_commits() {
        let (base, requests) = mock_backend(vec![(200, session_json("ok", "ok-refresh"))]);
        let scope = local("s-auth-parallel-a", &base);
        let other = local("s-auth-parallel-b", "http://127.0.0.1:9");
        let host = TestHost::default();
        let expected = session_epoch::current(scope.key());
        *session_epoch::lock(other.key()) += 1;
        login_with(&host, &scope, expected, "a@example.com", "pw-pw-pw-pw").unwrap();
        requests.recv().unwrap();
        assert_eq!(host.token(&scope).as_deref(), Some("ok-refresh"));
    }

    #[test]
    fn signing_out_clears_only_the_scopes_own_session() {
        let scope = local("s-auth-logout", "http://127.0.0.1:9");
        let other = local("s-auth-logout-other", "http://127.0.0.1:9");
        let host = TestHost::with(&[
            (&AuthScope::Official, "official-refresh-secret"),
            (&scope, "local-refresh-secret"),
            (&other, "other-refresh-secret"),
        ]);
        let revoked = sign_out_locally(&host, &scope).unwrap();
        assert_eq!(revoked.as_deref(), Some("local-refresh-secret"));
        assert_eq!(host.token(&scope), None);
        assert_eq!(
            host.token(&AuthScope::Official).as_deref(),
            Some("official-refresh-secret")
        );
        assert_eq!(host.token(&other).as_deref(), Some("other-refresh-secret"));
        assert_eq!(host.ended(), vec![scope.key().to_string()]);
    }

    #[test]
    fn the_remote_revoke_goes_to_the_scopes_own_backend_with_its_own_token() {
        let (base, requests) = mock_backend(vec![
            (200, session_json("revoke", "rotated")),
            (200, "{}".to_string()),
        ]);
        let scope = local("s-auth-revoke", &base);
        revoke_remote_session(&scope, "local-refresh-secret").unwrap();
        let refresh = requests.recv().unwrap();
        assert_eq!(refresh.path, "/launcher/v1/auth/refresh");
        assert!(refresh.text.contains("local-refresh-secret"));
        let logout = requests.recv().unwrap();
        assert_eq!(logout.path, "/launcher/v1/auth/logout");
        assert!(logout.text.contains(&access_token("revoke").to_lowercase()));
    }

    #[test]
    fn a_local_server_that_redirects_is_not_followed() {
        // A redirect from a local server's login would carry the password body elsewhere; it is refused instead.
        let (base, requests) = mock_backend(vec![(307, "{}".to_string())]);
        let scope = local("s-auth-redirect", &base);
        let host = TestHost::default();
        let result = login_with(
            &host,
            &scope,
            session_epoch::current(scope.key()),
            "a@example.com",
            "pw-pw-pw-pw",
        );
        assert!(result.is_err());
        requests.recv().unwrap();
        assert!(
            requests.recv_timeout(Duration::from_millis(300)).is_err(),
            "no second request was made"
        );
        assert_eq!(host.token(&scope), None);
    }

    #[test]
    fn the_policy_is_read_from_the_scopes_backend_with_the_token_it_was_given() {
        let policy = serde_json::json!({
            "policyVersion": "v", "roles": [], "channel": "stable", "managedFeatureIds": [],
            "logUpload": { "auto": false }, "guardEnforcement": "OBSERVE", "diagnosticsProfile": "PRODUCTION"
        })
        .to_string();
        let (base, requests) = mock_backend(vec![(200, policy)]);
        let scope = local("s-auth-policy", &base);
        let policy = fetch_policy_from(&scope, "the-local-access-token").unwrap();
        assert_eq!(policy.channel, "stable");
        assert!(!policy.coop_hunts);
        let request = requests.recv().unwrap();
        assert_eq!(request.path, "/launcher/v1/policy");
        assert!(request.text.contains("bearer the-local-access-token"));
    }

    #[test]
    fn the_status_chip_reads_the_selected_servers_backend() {
        let (base, requests) = mock_backend(vec![(
            200,
            r#"{"online":true,"supportedBuildChangelist":647472}"#.to_string(),
        )]);
        let scope = local("s-auth-status", &base);
        let status = fetch_status(&scope).unwrap();
        assert!(status.online);
        assert_eq!(status.supported_build_changelist, 647472);
        let request = requests.recv().unwrap();
        assert_eq!(request.path, "/launcher/v1/status");
        assert!(
            !request.text.contains("authorization"),
            "the status call carries no token"
        );
    }

    // ---- what a session ending may stop ------------------------------------------------------------------

    // ---- [2026-10-14] the shared refusal table and the registration's consent ----------------------------------

    #[test]
    fn consent_and_deletion_refusals_read_as_their_sentences() {
        assert_eq!(
            api_error_message(409, Some("LEGAL_VERSION_OUTDATED"), "x"),
            LAUNCHER_UPDATE_REQUIRED
        );
        assert_eq!(
            api_error_message(400, Some("CONSENT_REQUIRED"), "x"),
            LAUNCHER_UPDATE_REQUIRED
        );
        assert!(api_error_message(400, Some("CONSENT_AGE_REQUIRED"), "x").contains("minimum age"));
        assert_eq!(
            api_error_message(403, Some("ACCOUNT_DEACTIVATED"), "x"),
            DEACTIVATED_WITHOUT_DATE
        );
        assert_eq!(
            api_error_message(409, Some("DELETION_HOLD_EXPIRED"), "x"),
            "This account can no longer be restored."
        );
        // A code the table does not know keeps the caller's fallback and the status, as before.
        assert_eq!(
            api_error_message(500, Some("SOMETHING_NEW"), "Couldn't read it."),
            "Couldn't read it. (server status 500)"
        );
        assert_eq!(
            api_error_message(401, None, "Sign-out failed."),
            "Sign-out failed. (server status 401)"
        );
        // The deletion's own mismatch sentence is the one the Account page shows.
        assert_eq!(
            error_code_of(br#"{"error":{"code":"DELETION_CONFIRMATION_MISMATCH"}}"#).as_deref(),
            Some("DELETION_CONFIRMATION_MISMATCH")
        );
        assert_eq!(error_code_of(b"<html>"), None);
    }

    #[test]
    fn the_register_body_carries_consent_only_when_it_is_given() {
        let plain = RegisterRequest {
            display_name: Some("Slayer"),
            email: "slayer@example.com",
            password: "a long password",
            device_id: "native-windows-launcher",
            device_name: "Windows PC",
            consent: None,
        };
        let json = serde_json::to_value(&plain).unwrap();
        assert!(
            json.get("consent").is_none(),
            "a local server gets no consent field"
        );
        assert_eq!(
            json["displayName"], "Slayer",
            "a local server's own form names the account"
        );

        // [2026-10-15] The official server takes no name at sign-up: the field is left out, not sent empty.
        let unnamed = RegisterRequest {
            display_name: None,
            ..plain
        };
        let json = serde_json::to_value(&unnamed).unwrap();
        assert!(json.get("displayName").is_none(), "no displayName is sent");

        let accepted = ConsentRequest {
            terms_version: "2026-10-14".into(),
            privacy_version: "2026-10-14".into(),
            age_confirmed: true,
        };
        let json = serde_json::to_value(&RegisterRequest {
            consent: Some(&accepted),
            ..plain
        })
        .unwrap();
        assert_eq!(json["consent"]["termsVersion"], "2026-10-14");
        assert_eq!(json["consent"]["privacyVersion"], "2026-10-14");
        assert_eq!(json["consent"]["ageConfirmed"], true);
    }

    #[test]
    fn a_session_ending_stops_only_a_game_that_belongs_to_it() {
        let official = AuthScope::Official;
        let local = local("s-auth-ends", "http://127.0.0.1:9");
        // An official or realm client is stopped by the official session, never by a local one.
        assert!(ends_running_game(&official, Some("official")));
        assert!(!ends_running_game(&local, Some("official")));
        // A local client is stopped by its own server's session only.
        assert!(ends_running_game(&local, Some("s-auth-ends")));
        assert!(!ends_running_game(&official, Some("s-auth-ends")));
        assert!(!ends_running_game(
            &self::local("s-other", "http://127.0.0.1:9"),
            Some("s-auth-ends")
        ));
        // No client: only the official scope can have a P2P host in the job.
        assert!(ends_running_game(&official, None));
        assert!(!ends_running_game(&local, None));
    }

    // ---- [2026-10-15] email codes, the approval answer, resets and the play switch ---------------------------

    fn email_account(approval: &str) -> serde_json::Value {
        serde_json::json!({
            "userId": "user-mail", "displayName": "Slayer", "email": "slayer@example.com", "discordLinked": false,
            "status": "active", "approvalStatus": approval, "needsUsername": false
        })
    }

    #[test]
    fn a_verified_email_signs_in_as_a_login_does() {
        let (base, requests) =
            mock_backend(vec![(200, session_json("verified", "verified-refresh"))]);
        let scope = local("s-mail-verify", &base);
        let host = TestHost::with(&[(&AuthScope::Official, "official-refresh-secret")]);
        let expected = session_epoch::current(scope.key());

        let outcome = verify_email_with(
            &host,
            &scope,
            expected,
            "slayer@example.com",
            "hunter2-password",
            "123456",
        )
        .unwrap();
        assert!(!outcome.approval_required);
        assert_eq!(outcome.account.user_id, "user-verified");

        let request = requests.recv().unwrap();
        assert_eq!(request.method, "post");
        assert_eq!(request.path, "/launcher/v1/auth/email/verify");
        assert!(request.text.contains("123456"));
        assert!(request.text.contains("hunter2-password"));
        assert!(request.text.contains("native-windows-launcher"));
        assert!(!request.text.contains("official-refresh-secret"));
        assert_eq!(host.token(&scope).as_deref(), Some("verified-refresh"));
        assert_eq!(host.ended(), vec![scope.key().to_string()]);
        assert_eq!(session_epoch::current(scope.key()), expected + 1);
    }

    #[test]
    fn an_approval_pending_after_the_code_keeps_nothing_signed_in() {
        let answer =
            serde_json::json!({ "approvalRequired": true, "account": email_account("pending") });
        let (base, requests) = mock_backend(vec![(200, answer.to_string())]);
        let scope = local("s-mail-pending", &base);
        let host = TestHost::with(&[(&scope, "old-local-refresh")]);
        let expected = session_epoch::current(scope.key());

        let outcome = verify_email_with(
            &host,
            &scope,
            expected,
            "slayer@example.com",
            "pw-pw-pw-pw",
            "123456",
        )
        .unwrap();
        requests.recv().unwrap();
        assert!(outcome.approval_required);
        assert_eq!(outcome.account.approval_status, "pending");
        assert_eq!(host.token(&scope), None, "no session is kept");
        assert_eq!(host.ended(), vec![scope.key().to_string()]);
        assert_eq!(session_epoch::current(scope.key()), expected + 1);
    }

    #[test]
    fn a_wrong_code_reaches_the_caller_as_a_code_and_signs_nothing_out() {
        let (base, requests) = mock_backend(vec![(400, error_json("AUTH_CODE_INVALID"))]);
        let scope = local("s-mail-code", &base);
        let host = TestHost::with(&[(&scope, "kept-refresh")]);
        let error = verify_email_with(
            &host,
            &scope,
            session_epoch::current(scope.key()),
            "slayer@example.com",
            "pw-pw-pw-pw",
            "000000",
        )
        .err()
        .unwrap();
        requests.recv().unwrap();
        assert!(error.starts_with("AUTH_CODE_INVALID: "), "{error}");
        assert_eq!(host.token(&scope).as_deref(), Some("kept-refresh"));
        assert!(host.ended().is_empty());
    }

    #[test]
    fn an_unverified_login_reaches_the_caller_as_a_code() {
        let (base, requests) = mock_backend(vec![(403, error_json("AUTH_EMAIL_UNVERIFIED"))]);
        let scope = local("s-mail-login", &base);
        let host = TestHost::default();
        let error = login_with(
            &host,
            &scope,
            session_epoch::current(scope.key()),
            "slayer@example.com",
            "pw-pw-pw-pw",
        )
        .err()
        .unwrap();
        requests.recv().unwrap();
        assert!(error.starts_with("AUTH_EMAIL_UNVERIFIED: "), "{error}");
        assert_eq!(host.token(&scope), None, "a refused sign-in saves nothing");
    }

    #[test]
    fn a_new_code_and_a_forgotten_password_send_only_the_address() {
        let sent = r#"{"sent":true}"#.to_string();
        let (base, requests) = mock_backend(vec![(200, sent.clone()), (200, sent)]);
        let scope = local("s-mail-send", &base);
        resend_email_code_with(&scope, "slayer@example.com").unwrap();
        let resend = requests.recv().unwrap();
        forgot_password_with(&scope, "slayer@example.com").unwrap();
        let forgot = requests.recv().unwrap();
        assert_eq!(resend.path, "/launcher/v1/auth/email/resend");
        assert_eq!(forgot.path, "/launcher/v1/auth/password/forgot");
        for request in [&resend, &forgot] {
            assert!(request.text.contains("slayer@example.com"));
            assert!(!request.text.contains("authorization"), "no token is sent");
        }
    }

    #[test]
    fn a_server_that_cannot_send_email_says_so_as_a_code() {
        let (base, requests) = mock_backend(vec![(503, error_json("AUTH_EMAIL_UNAVAILABLE"))]);
        let scope = local("s-mail-down", &base);
        let error = forgot_password_with(&scope, "slayer@example.com")
            .err()
            .unwrap();
        requests.recv().unwrap();
        assert!(error.starts_with("AUTH_EMAIL_UNAVAILABLE: "), "{error}");
        assert!(error.contains("isn't available"), "{error}");
    }

    #[test]
    fn a_reset_sends_the_code_and_the_new_password_and_signs_in() {
        let (base, requests) = mock_backend(vec![(200, session_json("reset", "reset-refresh"))]);
        let scope = local("s-mail-reset", &base);
        let host = TestHost::default();
        let expected = session_epoch::current(scope.key());

        let outcome = reset_password_with(
            &host,
            &scope,
            expected,
            "slayer@example.com",
            "654321",
            "brand-new-pass",
        )
        .unwrap();
        assert!(!outcome.approval_required);
        let request = requests.recv().unwrap();
        assert_eq!(request.path, "/launcher/v1/auth/password/reset");
        assert!(request.text.contains("654321"));
        assert!(request.text.contains("brand-new-pass"));
        assert!(
            request.text.contains("newpassword"),
            "the body names newPassword"
        );
        assert_eq!(host.token(&scope).as_deref(), Some("reset-refresh"));
        assert_eq!(session_epoch::current(scope.key()), expected + 1);
    }

    #[test]
    fn the_email_routes_belong_to_the_official_backend_only() {
        assert!(require_official_email(AuthScope::Official).is_ok());
        assert_eq!(
            require_official_email(local("s-mail-local", "http://127.0.0.1:9")),
            Err(EMAIL_CODES_ON_OFFICIAL_ONLY.to_string())
        );
    }

    #[test]
    fn a_registration_that_emailed_a_code_says_so() {
        let account = email_account("pending");
        let coded: PendingRegistration = serde_json::from_str(
            &serde_json::json!({ "approvalRequired": true, "verificationRequired": true, "email": "a@example.com", "account": account })
                .to_string(),
        )
        .unwrap();
        assert!(coded.verification_required);
        let plain: PendingRegistration =
            serde_json::from_str(&serde_json::json!({ "account": account }).to_string()).unwrap();
        assert!(!plain.verification_required);
    }

    #[test]
    fn the_official_play_switch_is_read_and_a_missing_one_is_available() {
        let status = r#"{"online":true,"supportedBuildChangelist":647472,"officialPlay":{"available":false,"message":"Maintenance until 18:00."}}"#;
        let (base, requests) = mock_backend(vec![(200, status.to_string())]);
        let scope = local("s-mail-play", &base);
        let read = fetch_status(&scope).unwrap();
        requests.recv().unwrap();
        assert_eq!(
            read.official_play,
            Some(NativeOfficialPlay {
                available: false,
                message: Some("Maintenance until 18:00.".to_string()),
            })
        );
        assert!(!official_play_or_available(read.official_play).available);

        // An older backend sends no field: the official server is available, with no note.
        assert_eq!(
            official_play_or_available(None),
            NativeOfficialPlay {
                available: true,
                message: None,
            }
        );
        // A field without `available` counts as available too.
        let partial: NativeOfficialPlay = serde_json::from_str(r#"{"message":"x"}"#).unwrap();
        assert!(partial.available);
    }

    #[test]
    fn the_email_refusals_lead_with_their_code() {
        assert_eq!(
            api_error_message(403, Some("AUTH_EMAIL_UNVERIFIED"), "x"),
            "AUTH_EMAIL_UNVERIFIED: Check your email for the 6-digit code."
        );
        assert!(api_error_message(400, Some("AUTH_CODE_INVALID"), "x")
            .starts_with("AUTH_CODE_INVALID: That code is wrong or has expired."));
        assert_eq!(
            api_error_message(503, Some("AUTH_EMAIL_UNAVAILABLE"), "x"),
            "AUTH_EMAIL_UNAVAILABLE: Email isn't available on this server right now."
        );
        assert_eq!(
            api_error_message(409, Some("OFFICIAL_PLAY_UNAVAILABLE"), "x"),
            OFFICIAL_UNAVAILABLE
        );
        // [2026-10-16] An unofficial launcher build refused at Play gets the sentence, not "x (server status 403)".
        assert!(api_error_message(403, Some("LAUNCHER_UNOFFICIAL"), "x")
            .starts_with("This launcher isn't an official Mystic Paradox build."));
    }

    #[test]
    fn a_refused_username_keeps_the_servers_sentence_for_the_username_field() {
        let not_allowed = "That username isn't allowed. Choose another.";
        assert_eq!(
            username_refusal(Some("AUTH_VALIDATION_FAILED"), Some(not_allowed)),
            Some(format!("AUTH_USERNAME_REFUSED: {not_allowed}"))
        );
        assert_eq!(
            username_refusal(Some("AUTH_DISPLAY_NAME_TAKEN"), None),
            Some("AUTH_USERNAME_REFUSED: That username is already taken.".to_string())
        );
        assert_eq!(
            username_refusal(
                Some("AUTH_VALIDATION_FAILED"),
                Some("That username is reserved. Choose another.")
            ),
            Some("AUTH_USERNAME_REFUSED: That username is reserved. Choose another.".to_string())
        );
        assert_eq!(
            username_refusal(
                Some("AUTH_VALIDATION_FAILED"),
                Some("Username needs at least one letter.\nsecond line")
            ),
            Some("AUTH_USERNAME_REFUSED: Username needs at least one letter.".to_string())
        );
        // The same code refuses an email or a password: those are not the username field's.
        assert_eq!(
            username_refusal(
                Some("AUTH_VALIDATION_FAILED"),
                Some("Enter a valid email address.")
            ),
            None
        );
        assert_eq!(username_refusal(Some("AUTH_VALIDATION_FAILED"), None), None);
        assert_eq!(
            username_refusal(Some("AUTH_EMAIL_TAKEN"), Some("Username x")),
            None
        );
        let long = format!("Username {}", "a".repeat(400));
        assert_eq!(
            username_refusal(Some("AUTH_VALIDATION_FAILED"), Some(&long))
                .unwrap()
                .chars()
                .count(),
            "AUTH_USERNAME_REFUSED: ".len() + 200
        );
    }

    #[test]
    fn linking_discord_starts_with_the_session_and_opens_only_discord() {
        let (base, requests) = mock_backend(vec![(
            200,
            r#"{"authorizeUrl":"https://discord.com/oauth2/authorize?client_id=1&state=2"}"#
                .to_string(),
        )]);
        let scope = local("s-discord-link", &base);
        let host = TestHost::default();
        // A cached access token, so the call goes straight out with the signed-in session.
        let session = NativeSession {
            access_token: access_token("linking"),
            refresh_token: "r".into(),
            account: serde_json::from_str::<NativeSession>(&session_json("linking", "r"))
                .unwrap()
                .account,
        };
        cache_access(&scope, session_epoch::current(scope.key()), &session);

        let url = discord_link_start_with(&host, &scope).unwrap();
        assert!(url.starts_with("https://discord.com/oauth2/authorize"));
        let request = requests.recv().unwrap();
        assert_eq!(request.method, "post");
        assert_eq!(request.path, "/launcher/v1/account/discord/link/start");
        assert!(request
            .text
            .contains(&access_token("linking").to_lowercase()));
    }

    #[test]
    fn a_discord_address_is_opened_only_over_https_on_discord() {
        assert!(checked_discord_url("https://discord.com/oauth2/authorize?x=1").is_ok());
        assert!(checked_discord_url("http://discord.com/oauth2/authorize").is_err());
        assert!(checked_discord_url("https://discord.example.com/oauth2").is_err());
        assert!(checked_discord_url("https://evil.example/discord.com").is_err());
        assert!(checked_discord_url("not a url").is_err());
    }

    // ---- [2026-10-15] unlinking takes an emailed code: start mails it, confirm checks it and unlinks ----------------

    fn unlinking_session(name: &str) -> NativeSession {
        NativeSession {
            access_token: access_token(name),
            refresh_token: "r".into(),
            account: serde_json::from_str::<NativeSession>(&session_json(name, "r"))
                .unwrap()
                .account,
        }
    }

    #[test]
    fn starting_an_unlink_mails_a_code_and_answers_the_masked_address() {
        let (base, requests) = mock_backend(vec![(
            200,
            r#"{"sent":true,"email":"s***@example.com"}"#.to_string(),
        )]);
        let scope = local("s-unlink-start", &base);
        let host = TestHost::default();
        cache_access(
            &scope,
            session_epoch::current(scope.key()),
            &unlinking_session("unlink-start"),
        );

        let started = start_discord_unlink_with(&host, &scope).unwrap();
        assert_eq!(
            started,
            NativeUnlinkCode {
                email: "s***@example.com".to_string()
            }
        );
        let request = requests.recv().unwrap();
        assert_eq!(request.method, "post");
        assert_eq!(request.path, "/launcher/v1/account/discord/unlink/start");
        assert!(request
            .text
            .contains(&access_token("unlink-start").to_lowercase()));
        assert!(request.text.ends_with("{}"), "the body is empty");
    }

    #[test]
    fn confirming_the_code_unlinks_and_returns_the_account() {
        let mut account = email_account("approved");
        account["discord"] = serde_json::json!({ "linked": false });
        let (base, requests) = mock_backend(vec![(
            200,
            serde_json::json!({ "account": account }).to_string(),
        )]);
        let scope = local("s-unlink-confirm", &base);
        let host = TestHost::default();
        cache_access(
            &scope,
            session_epoch::current(scope.key()),
            &unlinking_session("unlink-confirm"),
        );

        let unlinked = confirm_discord_unlink_with(&host, &scope, "123456").unwrap();
        assert_eq!(
            unlinked.discord,
            Some(NativeDiscordLink {
                linked: false,
                username: None,
                avatar_url: None,
            })
        );
        let request = requests.recv().unwrap();
        assert_eq!(request.method, "post");
        assert_eq!(request.path, "/launcher/v1/account/discord/unlink");
        assert!(
            request.text.contains(r#""code":"123456""#),
            "{}",
            request.text
        );
    }

    #[test]
    fn the_unlink_refusals_reach_the_caller_with_their_codes_or_sentences() {
        let (base, requests) = mock_backend(vec![
            (400, error_json("AUTH_CODE_INVALID")),
            (503, error_json("AUTH_EMAIL_UNAVAILABLE")),
            (429, error_json("AUTH_RATE_LIMITED")),
            (409, error_json("AUTH_DISCORD_ONLY_LOGIN")),
            (409, error_json("AUTH_DISCORD_NOT_LINKED")),
        ]);
        let scope = local("s-unlink-refused", &base);
        let host = TestHost::default();
        cache_access(
            &scope,
            session_epoch::current(scope.key()),
            &unlinking_session("unlink-refused"),
        );

        let wrong = confirm_discord_unlink_with(&host, &scope, "000000")
            .err()
            .unwrap();
        requests.recv().unwrap();
        assert!(wrong.starts_with("AUTH_CODE_INVALID: "), "{wrong}");

        let unavailable = start_discord_unlink_with(&host, &scope).err().unwrap();
        requests.recv().unwrap();
        assert!(
            unavailable.starts_with("AUTH_EMAIL_UNAVAILABLE: "),
            "{unavailable}"
        );

        let limited = start_discord_unlink_with(&host, &scope).err().unwrap();
        requests.recv().unwrap();
        assert_eq!(
            limited,
            "AUTH_RATE_LIMITED: Too many tries. Wait a minute and try again."
        );

        let sole = start_discord_unlink_with(&host, &scope).err().unwrap();
        requests.recv().unwrap();
        assert_eq!(
            sole,
            "Discord is this account's only sign-in, so it can't be unlinked yet. \
             Set a password first with \"Forgot password?\" on the sign-in screen, then unlink Discord."
        );

        let not_linked = confirm_discord_unlink_with(&host, &scope, "123456")
            .err()
            .unwrap();
        requests.recv().unwrap();
        assert_eq!(
            not_linked,
            "Discord isn't linked to this account, so there is nothing to unlink."
        );
    }

    #[test]
    fn an_account_without_the_discord_field_is_read_as_unknown() {
        let account: NativeAccount = serde_json::from_value(email_account("approved")).unwrap();
        assert_eq!(
            account.discord, None,
            "a missing field is unknown, not unlinked"
        );
    }
}
