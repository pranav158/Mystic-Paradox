use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};

const GAME_EXE_NAME: &str = "Dauntless-Win64-Shipping.exe";
static CLIENT_GAME_PID: AtomicU32 = AtomicU32::new(0);
/// [2026-10-13 realms S5] The auth scope (`auth/scope.rs` key: `official`, or a local server's id) the running client
/// was launched under. Sign-out, Guard and the log upload decide by it, so one server's session ending never ends a
/// game that belongs to another.
static CLIENT_SCOPE: Mutex<Option<String>> = Mutex::new(None);
/// Emitted with the exit code when the launcher's own game client exits.
pub const GAME_EXITED_EVENT: &str = "game-exited";
/// [2026-10-29] Sent after `game-exited` when the game ran without the Mystic Paradox runtime; the payload is the player's text.
pub const GAME_RUNTIME_MISSING_EVENT: &str = "game-runtime-missing";
/// A game that ran at least this long has written to the runtime log if the runtime loaded (it logs as it loads).
const RUNTIME_LOG_GRACE: std::time::Duration = std::time::Duration::from_secs(15);

/// [2026-10-29] Whether the runtime wrote to its client log during a Play session (`None`: not known).
pub fn runtime_ran(session_dir: &Path) -> Option<bool> {
    super::log_upload::log_grew(
        super::log_upload::read_session_offsets(session_dir)
            .client_log
            .as_ref(),
    )
}

/// [2026-10-29] A game that closed as it started: its code in hex (as Windows and crash reports write it) and, when the code names
/// one, the cause and the fix.
fn early_exit_message(code: u32) -> String {
    match crate::install::os_errors::exit_code_advice(code) {
        Some(advice) => format!("Dauntless closed as it started (code 0x{code:08X}): {advice}"),
        None => format!(
            "Dauntless closed as it started (code 0x{code:08X}). Check Library, Game files for files another program added, \
             then try again."
        ),
    }
}

/// [2026-10-29] Why a game ran without the runtime.
pub fn runtime_missing_message() -> String {
    format!(
        "Your game ran without the Mystic Paradox runtime, so it could not reach our servers. {}",
        runtime_not_loaded_help()
    )
}

/// [2026-10-29] Why the runtime did not load in the game or a realm server, and what the player can do: under Wine its built-in
/// winmm.dll was used instead of the game folder's; on Windows the file was blocked or replaced.
pub fn runtime_not_loaded_help() -> String {
    match super::wine::host() {
        Some(wine) => format!(
            "{} used its own winmm.dll instead of the one in the game folder. Start Dauntless from this launcher, which sets winmm \
             to native for it. If it happens again, set winmm to \"native, builtin\" in winecfg (Libraries) for this prefix, or \
             start the launcher with WINEDLLOVERRIDES=\"winmm=n,b\".",
            wine.describe()
        ),
        None => "The game folder's winmm.dll did not load: an antivirus may have blocked it (Windows Security > Protection \
                 history), or another program replaced it. Open Library, choose Repair, then try again."
            .to_string(),
    }
}

fn active_session_log_dir() -> &'static Mutex<Option<PathBuf>> {
    static ACTIVE: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(None))
}

pub fn current_session_log_dir() -> Option<PathBuf> {
    active_session_log_dir()
        .lock()
        .ok()
        .and_then(|active| active.clone())
}

pub fn set_active_session_log_dir(path: Option<&Path>) {
    if let Ok(mut active) = active_session_log_dir().lock() {
        *active = path.map(Path::to_path_buf);
    }
}

pub fn append_active_session_log(line: &str) {
    let path = current_session_log_dir();
    if let Some(path) = path {
        super::logs::append_launcher_log(&path, line);
    }
}

/// Releases resources a Play attempt started, on every exit path once nothing needs them.
fn release_play_resources() {
    // A P2P build releases the transport it started for Play.
    #[cfg(mystic_p2p)]
    crate::p2p::release_play_transport();
}

pub fn game_process_id() -> Option<u32> {
    match CLIENT_GAME_PID.load(Ordering::Acquire) {
        0 => None,
        pid => Some(pid),
    }
}

fn set_client_scope(scope: Option<String>) {
    *CLIENT_SCOPE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = scope;
}

/// The scope key of the running client, `None` while no client of this launcher runs.
pub fn running_client_scope() -> Option<String> {
    game_process_id()?;
    CLIENT_SCOPE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// Forgets the client `pid` (it exited, or never started), and the scope it ran under.
fn clear_client(pid: u32) {
    if CLIENT_GAME_PID
        .compare_exchange(pid, 0, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        set_client_scope(None);
    }
}

// A Win32 process handle has no thread affinity (unlike some GUI handles), so it's sound to
// hand off to another thread as long as exactly one thread owns and closes it. windows-sys'
// HANDLE (*mut c_void) isn't Send by default; this newtype asserts that it's fine here.
struct SendableHandle(windows_sys::Win32::Foundation::HANDLE);
unsafe impl Send for SendableHandle {}

pub fn is_game_running() -> Result<bool, String> {
    // The retained process handle monitor clears this only after exit. Skip the process scan
    // for every status check while our own client is alive.
    if game_process_id().is_some() {
        return Ok(true);
    }
    // Ramsgate and Training Dojo are dedicated-server processes using the same executable as
    // the client, so the image name alone would make a healthy local hub look like a running
    // game client. Read each command line and exclude UE's explicit `-server` launch mode.
    // An unreadable command line counts as a client, as the earlier PowerShell/CIM query did.
    Ok(dauntless_processes()?
        .iter()
        .any(|command_line| !command_line.as_deref().is_some_and(is_server_command_line)))
}

/// Runtime DLL updates must wait for both client and dedicated-server
/// processes because either one can have the DLL mapped and locked.
pub fn is_dauntless_process_running() -> Result<bool, String> {
    Ok(!dauntless_processes()?.is_empty())
}

fn is_server_command_line(command_line: &str) -> bool {
    command_line
        .split_whitespace()
        .any(|argument| argument.eq_ignore_ascii_case("-server"))
}

/// The command line of every running Dauntless process (`None` where Windows refuses it).
/// Native Toolhelp + NtQueryInformationProcess: the previous PowerShell/CIM query took 0.5-1.4 s
/// per check and failed Play outright wherever PowerShell was blocked.
fn dauntless_processes() -> Result<Vec<Option<String>>, String> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err("Couldn't check running processes.".to_string());
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut found = Vec::new();
        let mut ok = Process32FirstW(snapshot, &mut entry);
        while ok != 0 {
            let length = entry
                .szExeFile
                .iter()
                .position(|c| *c == 0)
                .unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..length]);
            if name.eq_ignore_ascii_case(GAME_EXE_NAME) {
                found.push(
                    process_command_line(entry.th32ProcessID)
                        .or_else(|| command_line_from_peb(entry.th32ProcessID)),
                );
            }
            ok = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
        Ok(found)
    }
}

fn process_command_line(process_id: u32) -> Option<String> {
    use windows_sys::Wdk::System::Threading::{
        NtQueryInformationProcess, ProcessCommandLineInformation,
    };
    use windows_sys::Win32::Foundation::{CloseHandle, UNICODE_STRING};
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004_u32 as i32;
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process_id);
        if process.is_null() {
            return None;
        }
        // The result is a UNICODE_STRING header followed by its own buffer; u64 storage keeps
        // the header aligned.
        let mut buffer = vec![0u64; 512];
        let mut needed = 0u32;
        let mut status = NtQueryInformationProcess(
            process,
            ProcessCommandLineInformation,
            buffer.as_mut_ptr().cast(),
            (buffer.len() * 8) as u32,
            &mut needed,
        );
        if status == STATUS_INFO_LENGTH_MISMATCH && needed as usize <= 64 * 1024 {
            buffer = vec![0u64; (needed as usize).div_ceil(8)];
            status = NtQueryInformationProcess(
                process,
                ProcessCommandLineInformation,
                buffer.as_mut_ptr().cast(),
                (buffer.len() * 8) as u32,
                &mut needed,
            );
        }
        CloseHandle(process);
        if status < 0 {
            return None;
        }
        let header = &*(buffer.as_ptr() as *const UNICODE_STRING);
        let start = buffer.as_ptr() as usize;
        let end = start + buffer.len() * 8;
        let text = header.Buffer as usize;
        let bytes = header.Length as usize;
        // The string must lie inside the buffer the kernel filled.
        if header.Buffer.is_null() || text < start || text + bytes > end {
            return None;
        }
        Some(String::from_utf16_lossy(std::slice::from_raw_parts(
            header.Buffer,
            bytes / 2,
        )))
    }
}

/// [2026-10-29] The command line read from the process's own parameters (PEB -> RTL_USER_PROCESS_PARAMETERS.CommandLine), for a
/// system that does not answer ProcessCommandLineInformation (older Wine). Without it a realm's servers, which run the game program
/// with `-server`, counted as a running game and Play was refused while the realm ran. x64 layout only, like the launcher.
fn command_line_from_peb(process_id: u32) -> Option<String> {
    use windows_sys::Wdk::System::Threading::{NtQueryInformationProcess, ProcessBasicInformation};
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
    };
    /// PEB.ProcessParameters and RTL_USER_PROCESS_PARAMETERS.CommandLine on x64.
    const PEB_PROCESS_PARAMETERS: usize = 0x20;
    const PARAMETERS_COMMAND_LINE: usize = 0x70;
    unsafe {
        let process = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ,
            0,
            process_id,
        );
        if process.is_null() {
            return None;
        }
        let read = |address: usize, into: &mut [u8]| {
            let mut done = 0usize;
            ReadProcessMemory(
                process,
                address as *const _,
                into.as_mut_ptr().cast(),
                into.len(),
                &mut done,
            ) != 0
                && done == into.len()
        };
        let result = (|| {
            // PROCESS_BASIC_INFORMATION: ExitStatus (padded to 8), PebBaseAddress, ...
            let mut basic = [0usize; 6];
            let status = NtQueryInformationProcess(
                process,
                ProcessBasicInformation,
                basic.as_mut_ptr().cast(),
                std::mem::size_of_val(&basic) as u32,
                std::ptr::null_mut(),
            );
            if status < 0 || basic[1] == 0 {
                return None;
            }
            let mut pointer = [0u8; 8];
            if !read(basic[1] + PEB_PROCESS_PARAMETERS, &mut pointer) {
                return None;
            }
            let parameters = usize::from_le_bytes(pointer);
            // UNICODE_STRING: Length (u16), MaximumLength (u16), padding, Buffer.
            let mut header = [0u8; 16];
            if parameters == 0 || !read(parameters + PARAMETERS_COMMAND_LINE, &mut header) {
                return None;
            }
            let length = u16::from_le_bytes([header[0], header[1]]) as usize;
            let buffer = usize::from_le_bytes(header[8..16].try_into().ok()?);
            if buffer == 0 || length == 0 || !length.is_multiple_of(2) || length > 64 * 1024 {
                return None;
            }
            let mut bytes = vec![0u8; length];
            if !read(buffer, &mut bytes) {
                return None;
            }
            let units: Vec<u16> = bytes
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect();
            Some(String::from_utf16_lossy(&units))
        })();
        CloseHandle(process);
        result
    }
}

pub struct LaunchIdentity {
    pub account_id: String,
    pub display_name: String,
}

/// What the launcher decided for this Play before the spawn: the centrally authorised runtime profile, and the
/// address of a local server's backend (`None` for the official and Paradox-realm servers).
pub struct LaunchSettings<'a> {
    pub runtime_profile: &'a str,
    pub backend_url: Option<&'a str>,
    /// The auth scope key the game is launched under (`AuthScope::key`).
    pub scope_key: &'a str,
    /// [2026-10-30] The graphics settings for this Play (`GRAPHICS_ENV`); `None` = none handed over.
    pub graphics: Option<&'a str>,
}

/// [2026-10-13 realms S1] The address the runtime uses instead of its built-in one. Only the launcher sets it, and
/// only for a local server; an inherited value is always dropped so a stray variable cannot point the official
/// game at another backend.
const BACKEND_URL_ENV: &str = "MYSTICPARADOX_BACKEND_URL";
/// [2026-10-30] The graphics settings an optional launcher module chose for this Play ("upscaler=... latency=..."), read by the
/// runtime in place of switch files beside the game. Set only by the launcher; an inherited value is always dropped.
const GRAPHICS_ENV: &str = "MYSTICPARADOX_GRAPHICS";

/// A graphics settings line is lower-case words, digits, `=`, `.` and spaces, at most 160 characters (the runtime reads 255).
fn valid_graphics_settings(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 160
        && text
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"=. ".contains(&b))
}

fn is_sanitized_runtime_env_name(name: &str) -> bool {
    [
        "MYSTICPARADOX_RUNTIME_PROFILE",
        "MYSTICPARADOX_ALLOW_DAMAGE_DEBUG",
        "MYSTICPARADOX_DEBUG_DAMAGE_MULTIPLIER",
        BACKEND_URL_ENV,
        GRAPHICS_ENV,
    ]
    .iter()
    .any(|blocked| name.eq_ignore_ascii_case(blocked))
}

/// [2026-10-20] The game's web requests (libcurl) follow the HTTP_PROXY / HTTPS_PROXY / ALL_PROXY variables. A proxy on this PC
/// (a loopback address) can only be another project's redirect tool, often long closed, and the game then reaches no server: such a
/// variable is left out of the game's and the realm servers' environment. A proxy elsewhere on the network stays.
pub fn is_local_proxy_variable(name: &str, value: &str) -> bool {
    if !["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]
        .iter()
        .any(|proxy| name.eq_ignore_ascii_case(proxy))
    {
        return false;
    }
    let value = value.trim().to_ascii_lowercase();
    let address = value
        .split_once("://")
        .map_or(value.as_str(), |(_, rest)| rest);
    let address = address.rsplit_once('@').map_or(address, |(_, host)| host);
    let host = match address.strip_prefix('[') {
        Some(v6) => v6.split(']').next().unwrap_or_default(),
        None => address.split([':', '/']).next().unwrap_or_default(),
    };
    host == "localhost" || host.starts_with("127.") || host == "::1" || host == "0.0.0.0"
}

/// `backend_url` is `Some` only for a local server (`ServerTarget::backend_url`); official and Paradox-realm servers
/// pass `None` and get the same environment as before the server list existed.
fn build_game_environment(
    runtime_profile: &str,
    backend_url: Option<&str>,
    graphics: Option<&str>,
) -> Result<Vec<u16>, String> {
    use std::os::windows::ffi::OsStrExt;

    if runtime_profile != "production" && runtime_profile != "development" {
        return Err("Invalid centrally authorized runtime profile.".to_string());
    }
    if graphics.is_some_and(|text| !valid_graphics_settings(text)) {
        return Err("Invalid graphics settings.".to_string());
    }
    // Re-validated here as well: whatever reaches the game's environment is exactly the canonical
    // `scheme://host[:port]` form, never free text.
    if let Some(url) = backend_url {
        if crate::servers::normalize_backend_url(url).as_deref() != Ok(url) {
            return Err("Invalid server address.".to_string());
        }
    }

    // Build a private Unicode environment block instead of mutating the launcher's process-wide
    // environment. That avoids races with concurrent host/join supervisors and guarantees that
    // local MYSTICPARADOX_* mutation switches cannot leak into the protected game process.
    let mut entries = std::env::vars_os()
        .filter_map(|(key, value)| {
            let key_lossy = key.to_string_lossy();
            if is_sanitized_runtime_env_name(&key_lossy)
                || is_local_proxy_variable(&key_lossy, &value.to_string_lossy())
            {
                return None;
            }
            let mut encoded = key.encode_wide().collect::<Vec<_>>();
            encoded.push('=' as u16);
            encoded.extend(value.encode_wide());
            encoded.push(0);
            Some((key_lossy.to_lowercase(), encoded))
        })
        .collect::<Vec<_>>();

    let profile = format!("MYSTICPARADOX_RUNTIME_PROFILE={runtime_profile}");
    let mut profile_encoded = profile.encode_utf16().collect::<Vec<_>>();
    profile_encoded.push(0);
    entries.push(("mysticparadox_runtime_profile".to_string(), profile_encoded));
    if let Some(url) = backend_url {
        let mut encoded = format!("{BACKEND_URL_ENV}={url}")
            .encode_utf16()
            .collect::<Vec<_>>();
        encoded.push(0);
        entries.push((BACKEND_URL_ENV.to_lowercase(), encoded));
    }
    if let Some(text) = graphics {
        let mut encoded = format!("{GRAPHICS_ENV}={text}")
            .encode_utf16()
            .collect::<Vec<_>>();
        encoded.push(0);
        entries.push((GRAPHICS_ENV.to_lowercase(), encoded));
    }
    // [2026-10-29] Under Wine the game has to load the game folder's winmm.dll, the runtime's loader (launch/wine.rs).
    if let Some(overrides) = super::wine::game_dll_overrides() {
        let name = super::wine::DLL_OVERRIDES_ENV;
        entries.retain(|(key, _)| !key.eq_ignore_ascii_case(name));
        let mut encoded = format!("{name}={overrides}")
            .encode_utf16()
            .collect::<Vec<_>>();
        encoded.push(0);
        entries.push((name.to_lowercase(), encoded));
    }
    entries.sort_by(|left, right| left.0.cmp(&right.0));

    let mut block = Vec::new();
    for (_, entry) in entries {
        block.extend(entry);
    }
    block.push(0);
    Ok(block)
}

/// [2026-10-15] Sets the game's three fullscreen keys to borderless in its settings file (`launch/game_settings.rs`).
/// A failure never stops Play: it is written to the session's launcher log and the game starts in whatever mode the
/// file already holds.
fn prepare_borderless_display(session_dir: &Path) {
    let result = match super::game_settings::settings_path() {
        Some(path) => super::game_settings::set_borderless_fullscreen(&path).map(|changed| {
            if changed {
                "borderless display: settings file updated".to_string()
            } else {
                "borderless display: settings file already borderless".to_string()
            }
        }),
        None => Err("LOCALAPPDATA is not set".to_string()),
    };
    match result {
        Ok(line) => super::logs::append_launcher_log(session_dir, &line),
        Err(error) => super::logs::append_launcher_log(
            session_dir,
            &format!("warning: borderless display not set, launching anyway: {error}"),
        ),
    }
}

/// Phase 2 (in-process redirect): the game is launched with NO proxy env vars. The injected
/// DLL's FCurlHttpRequest::SetURL hook rewrites backend URLs straight to paradox.mysticfox.dev,
/// so the old WinDivert interceptor / HTTP_PROXY path is no longer used (matches
/// start-client-direct.bat). epicapp/epicenv/epicsandboxid/epicdeploymentid stay fixed
/// constants matching routes/eos.ts's EOS-compat values; the epic* identity args carry the
/// authenticated player's real account id/display name.
pub fn spawn_game(
    app: &tauri::AppHandle,
    exe_path: &Path,
    exchange_code: &str,
    identity: &LaunchIdentity,
    settings: &LaunchSettings,
    session_dir: &Path,
    mut metadata: super::logs::SessionMetadata,
) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
        InitializeProcThreadAttributeList, OpenProcess, ResumeThread, TerminateProcess,
        UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NEW_PROCESS_GROUP, CREATE_SUSPENDED,
        CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, INFINITE, PROCESS_CREATE_PROCESS,
        PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY,
        PROC_THREAD_ATTRIBUTE_PARENT_PROCESS, STARTUPINFOEXW,
    };
    use windows_sys::Win32::System::WindowsProgramming::{
        PROCESS_CREATION_MITIGATION_POLICY_DEP_ENABLE,
        PROCESS_CREATION_MITIGATION_POLICY_SEHOP_ENABLE,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetShellWindow, GetWindowThreadProcessId};

    use super::logs;

    let game_dir = exe_path
        .parent()
        .ok_or_else(|| "Invalid installation path.".to_string())?;
    // Where the client's runtime log ends before this run writes to it (the log upload sends from here).
    logs::record_play_log_starts(game_dir, session_dir);

    // A P2P build starts its co-op transport here, before the game process exists. The default
    // dedicated-only build has none.
    #[cfg(mystic_p2p)]
    crate::p2p::start_play_transport(game_dir, session_dir)?;

    // Root cause of "no audio only when launched by the launcher" (confirmed: non-elevated, launcher
    // rebuilt with a detached spawn, still silent; `start` from a separate cmd = audio): the game
    // inherits the launcher's process context. Under Parallels that inherited context breaks UE4's
    // audio-device init. The fix is to REPARENT the game under Explorer (the shell) via the
    // PROC_THREAD_ATTRIBUTE_PARENT_PROCESS attribute, so it launches in a clean interactive context
    // exactly like a double-click. Parentage is separate from protection: immediately after creation
    // the suspended process is assigned to the launcher's kill-on-close Job Object. If the shell
    // handle can't be obtained, we fall back to a plain parent (still protected; may lack audio).
    let args: [String; 13] = [
        "-DisableEOS".into(),
        "-EpicPortal".into(),
        "-NoEAC".into(),
        "-AUTH_TYPE=exchangecode".into(),
        // UE's MCP/social subsystem uses AUTH_LOGIN as its local account key; the metagame OAuth
        // endpoint authenticates from AUTH_PASSWORD, so the verified UUID here is correct.
        format!("-AUTH_LOGIN={}", identity.account_id),
        format!("-AUTH_PASSWORD={exchange_code}"),
        "-epicapp=Archon".into(),
        "-epicenv=Prod".into(),
        format!("-epicusername={}", identity.display_name),
        format!("-epicuserid={}", identity.account_id),
        format!("-epicaccountid={}", identity.account_id),
        "-epicsandboxid=jackal".into(),
        "-epicdeploymentid=53565ba467df4edbb6f5a3d939a8b4f2".into(),
    ];

    // Build one command line: "exe" arg1 arg2 ... A -key=value whose value has spaces becomes
    // -key="value"; other space-bearing tokens are wrapped whole.
    let mut cmdline = format!("\"{}\"", exe_path.to_string_lossy());
    for a in &args {
        cmdline.push(' ');
        if a.contains(' ') {
            if let Some(eq) = a.find('=') {
                cmdline.push_str(&a[..eq]);
                cmdline.push_str("=\"");
                cmdline.push_str(&a[eq + 1..]);
                cmdline.push('"');
            } else {
                cmdline.push('"');
                cmdline.push_str(a);
                cmdline.push('"');
            }
        } else {
            cmdline.push_str(a);
        }
    }
    let mut cmdline_w: Vec<u16> = cmdline.encode_utf16().chain(std::iter::once(0)).collect();
    let dir_w: Vec<u16> = game_dir
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // A rejected environment returns here. Release per-Play resources through the same path every
    // other spawn failure uses, so a failed Play attempt leaves nothing running behind it.
    let mut environment = match build_game_environment(
        settings.runtime_profile,
        settings.backend_url,
        settings.graphics,
    ) {
        Ok(value) => value,
        Err(error) => {
            release_play_resources();
            logs::append_launcher_log(session_dir, &format!("game environment rejected: {error}"));
            return Err(error);
        }
    };
    if let (Some(wine), Some(overrides)) = (super::wine::host(), super::wine::game_dll_overrides())
    {
        logs::append_launcher_log(
            session_dir,
            &format!(
                "running on {}: the game starts with {}={overrides}",
                wine.describe(),
                super::wine::DLL_OVERRIDES_ENV
            ),
        );
    }

    // [2026-10-15] Borderless launch: the game reads its display mode from its settings file when it starts, so the
    // mode is set here, before the process exists. Non-fatal: a failure is logged and the game starts anyway.
    prepare_borderless_display(session_dir);

    unsafe {
        // Obtain a handle to the shell (Explorer) process to reparent under.
        let mut parent_handle: HANDLE = ptr::null_mut();
        let shell_hwnd = GetShellWindow();
        if !shell_hwnd.is_null() {
            let mut shell_pid: u32 = 0;
            GetWindowThreadProcessId(shell_hwnd, &mut shell_pid);
            if shell_pid != 0 {
                parent_handle = OpenProcess(PROCESS_CREATE_PROCESS, 0, shell_pid);
            }
        }

        let mut si: STARTUPINFOEXW = std::mem::zeroed();
        si.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;

        // Build one attribute list carrying the compatible DEP/SEHOP policy and, when available,
        // the Explorer parent. Avoid stronger image/signature policies here: this archived UE4
        // build legitimately loads our signed proxy and InternalServer DLLs.
        let mut attr_buf: Vec<u8> = Vec::new();
        let mut have_attr = false;
        let mut attr_initialized = false;
        let parent_for_attr = parent_handle;
        let mitigation_policy: u64 = (PROCESS_CREATION_MITIGATION_POLICY_DEP_ENABLE
            | PROCESS_CREATION_MITIGATION_POLICY_SEHOP_ENABLE)
            as u64;
        let attribute_count = if parent_handle.is_null() { 1 } else { 2 };
        let mut size: usize = 0;
        InitializeProcThreadAttributeList(ptr::null_mut(), attribute_count, 0, &mut size);
        if size > 0 {
            attr_buf.resize(size, 0);
            let list = attr_buf.as_mut_ptr() as *mut core::ffi::c_void;
            if InitializeProcThreadAttributeList(list, attribute_count, 0, &mut size) != 0 {
                attr_initialized = true;
                let mitigation_ok = UpdateProcThreadAttribute(
                    list,
                    0,
                    PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY as usize,
                    &mitigation_policy as *const u64 as *const core::ffi::c_void,
                    std::mem::size_of::<u64>(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                );
                let parent_ok = if parent_handle.is_null() {
                    1
                } else {
                    UpdateProcThreadAttribute(
                        list,
                        0,
                        PROC_THREAD_ATTRIBUTE_PARENT_PROCESS as usize,
                        &parent_for_attr as *const HANDLE as *const core::ffi::c_void,
                        std::mem::size_of::<HANDLE>(),
                        ptr::null_mut(),
                        ptr::null_mut(),
                    )
                };
                if mitigation_ok != 0 && parent_ok != 0 {
                    si.lpAttributeList = list;
                    have_attr = true;
                }
            }
        }

        let mut flags = CREATE_NEW_PROCESS_GROUP | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT;
        if have_attr {
            flags |= EXTENDED_STARTUPINFO_PRESENT;
        }

        let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
        let created = CreateProcessW(
            ptr::null(),
            cmdline_w.as_mut_ptr(),
            ptr::null(),
            ptr::null(),
            0, // bInheritHandles = FALSE
            flags,
            environment.as_mut_ptr().cast(),
            dir_w.as_ptr(),
            &mut si as *mut STARTUPINFOEXW as *mut _,
            &mut pi,
        );

        if attr_initialized {
            DeleteProcThreadAttributeList(attr_buf.as_mut_ptr() as *mut core::ffi::c_void);
        }
        if !parent_handle.is_null() {
            CloseHandle(parent_handle);
        }

        if created == 0 {
            let err = GetLastError();
            release_play_resources();
            logs::append_launcher_log(session_dir, &format!("CreateProcess failed (error {err})"));
            // [2026-10-29] The cause and the fix, not the bare number (the page cut it to "an error").
            return Err(crate::install::os_errors::explain(
                "Dauntless could not start",
                &std::io::Error::from_raw_os_error(err as i32).to_string(),
            ));
        }
        match super::supervisor::assign_process(pi.hProcess) {
            Ok(super::supervisor::Protection::Shared) => {}
            Ok(super::supervisor::Protection::Own { shared_error }) => {
                logs::append_launcher_log(
                    session_dir,
                    &format!(
                        "process protection: own job (the shared job refused it, error {shared_error})"
                    ),
                );
            }
            Err(error) => {
                TerminateProcess(pi.hProcess, 0xE201);
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
                release_play_resources();
                logs::append_launcher_log(
                    session_dir,
                    &format!("process protection failed: {error}"),
                );
                return Err(error);
            }
        }
        if ResumeThread(pi.hThread) == u32::MAX {
            let err = GetLastError();
            TerminateProcess(pi.hProcess, 0xE202);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            release_play_resources();
            logs::append_launcher_log(session_dir, &format!("process resume failed (error {err})"));
            return Err(format!(
                "Couldn't resume protected Dauntless (error {err})."
            ));
        }
        logs::append_launcher_log(
            session_dir,
            &format!("process created (pid {})", pi.dwProcessId),
        );
        set_active_session_log_dir(Some(session_dir));
        // The scope first: a reader that sees the pid must find the scope it belongs to.
        set_client_scope(Some(settings.scope_key.to_string()));
        CLIENT_GAME_PID.store(pi.dwProcessId, Ordering::Release);

        // Wait briefly to catch immediate crashes (missing DLL, wrong working dir, etc.).
        let wait = WaitForSingleObject(pi.hProcess, 500);
        if wait == WAIT_OBJECT_0 {
            let mut code: u32 = 0;
            GetExitCodeProcess(pi.hProcess, &mut code);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            clear_client(pi.dwProcessId);
            release_play_resources();
            logs::append_launcher_log(session_dir, &format!("exited immediately (code {code})"));
            set_active_session_log_dir(None);
            metadata.exit_code = Some(code);
            metadata.exited_at = Some(logs::iso8601_now());
            logs::write_metadata(session_dir, &metadata);
            logs::finish_session_logs(session_dir);
            return Err(early_exit_message(code));
        }

        // Past the previous behavior of discarding the handle here: retain hProcess (an
        // isize-backed HANDLE, trivially Send/Copy) and hand it to a background thread that
        // blocks until the real exit, then finalizes this session's logs. hThread isn't
        // needed for that and is closed immediately.
        CloseHandle(pi.hThread);
        logs::append_launcher_log(
            session_dir,
            "post-spawn crash check passed; monitoring in background",
        );
        // [2026-11-01] Under Wine: whether the game draws through WineD3D (slow) or DXVK (launch/wine_graphics.rs).
        super::wine_graphics::watch(app.clone(), pi.dwProcessId, session_dir.to_path_buf());

        let h_process = SendableHandle(pi.hProcess);
        let process_id = pi.dwProcessId;
        let session_dir_owned = session_dir.to_path_buf();
        let app = app.clone();
        let started = std::time::Instant::now();
        std::thread::spawn(move || {
            // `let h_process = h_process;` forces the closure to capture the whole
            // SendableHandle (and use its `unsafe impl Send`) — with 2021 edition disjoint
            // closure captures, going straight to `h_process.0` below would instead capture
            // just the inner *mut c_void field, silently bypassing the Send wrapper.
            let h_process = h_process;
            let h_process = h_process.0;
            let mut code: u32 = 0;
            WaitForSingleObject(h_process, INFINITE);
            GetExitCodeProcess(h_process, &mut code);
            CloseHandle(h_process);
            clear_client(process_id);
            // [2026-10-14 realms] A realm game's presence loop sends its leave now (it never blocks this exit path).
            crate::servers::realm_presence::client_exited();
            release_play_resources();
            logs::append_launcher_log(&session_dir_owned, &format!("exited (code {code})"));
            set_active_session_log_dir(None);
            metadata.exit_code = Some(code);
            metadata.exited_at = Some(logs::iso8601_now());
            logs::write_metadata(&session_dir_owned, &metadata);
            logs::finish_session_logs(&session_dir_owned);
            // Home flips back from "running" to Play without a manual status check.
            use tauri::Emitter;
            let _ = app.emit(GAME_EXITED_EVENT, code);
            // [2026-10-29] A game that ran without our runtime reached no server of ours; Home says why (after the exit event,
            // which puts Play back).
            let ran = (started.elapsed() >= RUNTIME_LOG_GRACE)
                .then(|| runtime_ran(&session_dir_owned))
                .flatten();
            if let Some(ran) = ran {
                logs::record_runtime_loaded(&session_dir_owned, ran);
            }
            if ran == Some(false) {
                logs::append_launcher_log(
                    &session_dir_owned,
                    "the game ran without the Mystic Paradox runtime: its log did not grow",
                );
                let _ = app.emit(GAME_RUNTIME_MISSING_EVENT, runtime_missing_message());
            }
        });
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_command_line_read_from_the_process_parameters_matches_the_system_answer() {
        let own = std::process::id();
        let from_peb = command_line_from_peb(own).expect("the own command line from the PEB");
        assert_eq!(Some(from_peb), process_command_line(own));
    }

    #[test]
    fn the_runtime_missing_text_says_what_to_do() {
        let text = runtime_missing_message();
        assert!(
            text.starts_with("Your game ran without the Mystic Paradox runtime"),
            "{text}"
        );
        assert!(text.contains("Repair"), "{text}");
    }

    #[test]
    fn dedicated_server_arguments_are_distinct_from_client_arguments() {
        let server = "Dauntless-Win64-Shipping.exe key 8790 map -EpicPortal -server -nullrhi";
        let client = "Dauntless-Win64-Shipping.exe -EpicPortal -NoEAC -AUTH_TYPE=exchangecode";

        assert!(is_server_command_line(server));
        assert!(is_server_command_line(
            "Dauntless-Win64-Shipping.exe -SERVER"
        ));
        assert!(!is_server_command_line(client));
        assert!(!is_server_command_line(
            "Dauntless-Win64-Shipping.exe -serverlog"
        ));
    }

    #[test]
    fn native_process_scan_reads_command_lines() {
        // The test runner itself is not Dauntless; the scan must still enumerate cleanly.
        assert!(dauntless_processes().is_ok());
        let own = process_command_line(std::process::id()).expect("own command line");
        assert!(!own.is_empty());
    }

    #[test]
    fn a_proxy_on_this_pc_is_dropped_and_a_network_proxy_stays() {
        for (name, value) in [
            ("HTTPS_PROXY", "http://127.0.0.1:8888"),
            ("https_proxy", "127.0.0.1:8080"),
            ("ALL_PROXY", "socks5://user:pass@localhost:1080"),
            ("HTTP_PROXY", "http://[::1]:3128/"),
            ("http_proxy", "0.0.0.0:80"),
        ] {
            assert!(is_local_proxy_variable(name, value), "{name}={value}");
        }
        for (name, value) in [
            ("HTTPS_PROXY", "http://proxy.corp.example:3128"),
            ("HTTP_PROXY", "10.0.0.5:8080"),
            ("NO_PROXY", "localhost,127.0.0.1"),
            ("PATH", "127.0.0.1"),
        ] {
            assert!(!is_local_proxy_variable(name, value), "{name}={value}");
        }
    }

    #[test]
    fn protected_game_environment_sanitizes_local_runtime_mutation_switches() {
        assert!(is_sanitized_runtime_env_name(
            "MYSTICPARADOX_RUNTIME_PROFILE"
        ));
        assert!(is_sanitized_runtime_env_name(
            "mysticparadox_allow_damage_debug"
        ));
        assert!(is_sanitized_runtime_env_name(
            "MYSTICPARADOX_DEBUG_DAMAGE_MULTIPLIER"
        ));
        assert!(!is_sanitized_runtime_env_name("SystemRoot"));

        let environment = build_game_environment("production", None, None).unwrap();
        let flattened = String::from_utf16_lossy(&environment).replace('\0', "\n");
        assert!(flattened
            .lines()
            .any(|line| line == "MYSTICPARADOX_RUNTIME_PROFILE=production"));
        assert!(build_game_environment("local-debug", None, None).is_err());
    }

    fn environment_lines(environment: &[u16]) -> Vec<String> {
        String::from_utf16_lossy(environment)
            .split('\0')
            .filter(|line| !line.is_empty())
            .map(str::to_string)
            .collect()
    }

    // [2026-10-13 realms S1] The address variable is set by the launcher for a local server and by nothing else.
    #[test]
    fn backend_url_reaches_the_game_only_for_a_local_server() {
        let name = "MYSTICPARADOX_BACKEND_URL";
        assert!(is_sanitized_runtime_env_name(name));
        assert!(is_sanitized_runtime_env_name("mysticparadox_backend_url"));

        // Official and Paradox realm: nothing new, even when the launcher's own environment carries a value.
        std::env::set_var(name, "https://inherited.example.com");
        let official =
            environment_lines(&build_game_environment("production", None, None).unwrap());
        std::env::remove_var(name);
        assert!(
            !official
                .iter()
                .any(|line| line.to_uppercase().starts_with(name)),
            "an inherited value must not reach the game"
        );
        assert!(official
            .iter()
            .any(|line| line == "MYSTICPARADOX_RUNTIME_PROFILE=production"));

        // Local: exactly one entry, the canonical address, and the rest of the block is the official one.
        let local = environment_lines(
            &build_game_environment("production", Some("https://realm.example.com:8443"), None)
                .unwrap(),
        );
        let entries: Vec<&String> = local
            .iter()
            .filter(|line| line.to_uppercase().starts_with(name))
            .collect();
        assert_eq!(
            entries,
            [&"MYSTICPARADOX_BACKEND_URL=https://realm.example.com:8443".to_string()]
        );
        let mut without = local.clone();
        without.retain(|line| !line.to_uppercase().starts_with(name));
        let mut expected = official.clone();
        expected.sort();
        without.sort();
        assert_eq!(without, expected);

        // Free text is refused, not passed on.
        for bad in [
            "https://realm.example.com/path",
            "http://realm.example.com",
            "https://realm.example.com\nEVIL=1",
            "realm.example.com",
            "",
        ] {
            assert!(
                build_game_environment("production", Some(bad), None).is_err(),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn graphics_settings_reach_the_game_only_from_the_launcher() {
        assert!(is_sanitized_runtime_env_name(GRAPHICS_ENV));

        std::env::set_var(GRAPHICS_ENV, "upscaler=taa");
        let without = environment_lines(&build_game_environment("production", None, None).unwrap());
        let with = environment_lines(
            &build_game_environment("production", None, Some("upscaler=fsr sharpness=0.40"))
                .unwrap(),
        );
        std::env::remove_var(GRAPHICS_ENV);

        assert!(
            !without.iter().any(|line| line.starts_with(GRAPHICS_ENV)),
            "none chosen: the game gets none, not the inherited one"
        );
        let entries: Vec<&String> = with
            .iter()
            .filter(|line| line.starts_with(GRAPHICS_ENV))
            .collect();
        assert_eq!(
            entries,
            [&"MYSTICPARADOX_GRAPHICS=upscaler=fsr sharpness=0.40".to_string()]
        );
        // Words only: no path, no other variable, nothing long.
        for bad in [
            "",
            "upscaler=fsr\nX=1",
            "upscaler=C:\\x",
            "UPSCALER=FSR",
            &"a".repeat(161),
        ] {
            assert!(
                build_game_environment("production", None, Some(bad)).is_err(),
                "{bad:?}"
            );
        }
    }
}
