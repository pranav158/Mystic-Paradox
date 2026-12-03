//! [2026-10-20] The game-files check. Players who had used other projects' launchers kept those projects' files in the game folder
//! (a script loader and its proxy DLLs, another server's DLL, mods) or config files pointing the game at other servers: the realm
//! hub crashed inside them or the game could not reach our servers. Before Play and before a realm starts, the launcher compares the
//! game folder with a signed list of a clean install (served by our backend, `GET /launcher/v1/game-files/windows-x86_64`):
//!
//! - files the list does not name and that are not this project's (the list's allowed extras: our runtime, its logs and switches)
//!   are moved into `MysticParadox-Removed\<time>\` inside the game folder, where the player can get them back (the "Clean up");
//! - lines of the player's `Engine.ini` (in `Saved\Config`) that point the game at another server are removed, after a copy of the
//!   file is kept next to it (`<name>.removed-<time>`); the player's other settings stay. The player's `Game.ini` is moved aside whole
//!   (`Game.ini.removed-<time>`) when it holds any setting: the game keeps it empty and nothing of ours writes it, so whatever is in
//!   it came from another launcher (other projects redirect the game through it). The address check also catches a
//!   bare host name under an address key (an `[HTTP] HttpProxyAddress` included) and a content `Paths=` line outside the game folder;
//! - mod paks in a `Saved\Paks` folder (the user's or the game folder's; the game mounts them too) are moved aside with their folder
//!   (`Paks.removed-<time>`);
//! - missing or changed game files cannot be restored by the launcher (the game's files are not ours to ship): it says so.
//!
//! The server's policy says how strict this is (`gameFiles`: block, warn or off); the signed list carries a default.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::commands::auth::{api_base_url, http_client, main_api_base_url};
use crate::install::verify;
use crate::launch::guard::verified_envelope_payload;

/// The refusal code of a game folder with extra files; the launcher's Clean up fixes it.
pub const GAME_FILES_DIRTY: &str = "GAME_FILES_DIRTY";
/// The refusal code of a game folder with missing or changed game files; only a reinstall fixes it.
pub const GAME_FILES_DAMAGED: &str = "GAME_FILES_DAMAGED";
/// The folder, inside the game folder, that extra files are moved into.
pub const REMOVED_FOLDER: &str = "MysticParadox-Removed";
/// [2026-10-22] Where a hosted server saves when the game keeps its save folder beside it (`-saveddirsuffix=Host`).
pub const HOST_SAVED_FOLDER: &str = "Archon/SavedHost";

const PLATFORM: &str = "windows-x86_64";
const TARGET_CHANGELIST: u32 = 647472;
const MAX_PAYLOAD_BYTES: usize = 2 * 1024 * 1024;
const MAX_FILES: usize = 50_000;
const CACHE_FILE: &str = "game-files.json";
const LIST_REUSE: Duration = Duration::from_secs(30 * 60);
/// The config files whose server addresses are checked (the player's graphics settings file is never touched).
const CONFIG_FILES: [&str; 2] = ["Game.ini", "Engine.ini"];
/// The config file that is moved aside whole when it holds any setting. A clean install's is empty (2 bytes: this PC and every
/// tester upload of 20 Oct, realm servers included) and neither the launcher nor the runtime writes it; the game writes an empty one
/// again at its next start.
const WHOLE_FILE_CONFIG: &str = "Game.ini";
/// Config keys whose plain address value (no scheme) counts as a server address.
const ADDRESS_KEYS: [&str; 7] = ["addr", "host", "server", "url", "uri", "endpoint", "domain"];

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameFile {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

/// The signed list of a clean install (made by a release tool).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameFilesList {
    pub schema: u32,
    pub kind: String,
    pub platform: String,
    pub target_changelist: u32,
    pub expires_at: String,
    pub mode: String,
    #[serde(default)]
    pub ignored_folders: Vec<String>,
    #[serde(default)]
    pub allowed_extras: Vec<String>,
    pub files: Vec<GameFile>,
}

/// A file or folder that is not the game's and not this project's.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtraEntry {
    pub path: String,
    pub is_dir: bool,
    pub bytes: u64,
}

/// What a check of the game folder found.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameFilesScan {
    pub extras: Vec<ExtraEntry>,
    pub missing: Vec<String>,
    pub wrong_size: Vec<String>,
    /// Full check only: game files whose SHA-256 differs from the list.
    pub modified: Vec<String>,
    pub checked_files: usize,
}

impl GameFilesScan {
    /// Extra files: the Clean up moves them aside.
    pub fn dirty(&self) -> bool {
        !self.extras.is_empty()
    }

    /// Missing or changed game files: only a reinstall restores them.
    pub fn damaged(&self) -> bool {
        !self.missing.is_empty() || !self.wrong_size.is_empty() || !self.modified.is_empty()
    }
}

/// One config file with lines pointing the game at another server, or a `Game.ini` with settings in it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigIssue {
    /// The file, as `Saved\Config\<platform>\<name>`.
    pub file: String,
    /// `key -> host` for each line; for a `Game.ini`, one line naming its settings.
    pub lines: Vec<String>,
    /// The whole file is moved aside (`Game.ini`), not only some of its lines.
    pub whole_file: bool,
    /// Set when the lines were removed: the copy of the file kept next to it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup: Option<String>,
}

// ---- the signed list --------------------------------------------------------------------------------------------------

/// Pure: the list from a signed envelope, checked for kind, platform, game build and expiry.
pub fn parse_signed_list(
    envelope_json: &[u8],
    now: OffsetDateTime,
) -> Result<GameFilesList, String> {
    let payload = verified_envelope_payload(envelope_json, MAX_PAYLOAD_BYTES)?;
    let list: GameFilesList = serde_json::from_slice(&payload)
        .map_err(|_| "The game files list could not be read.".to_string())?;
    if list.schema != 1
        || list.kind != "game-files"
        || list.platform != PLATFORM
        || list.target_changelist != TARGET_CHANGELIST
        || list.files.is_empty()
        || list.files.len() > MAX_FILES
    {
        return Err("The game files list is not for this game build.".to_string());
    }
    let expires = OffsetDateTime::parse(&list.expires_at, &Rfc3339)
        .map_err(|_| "The game files list has no valid expiry.".to_string())?;
    if expires <= now {
        return Err("The game files list has expired.".to_string());
    }
    if list.files.iter().any(|file| {
        file.path.is_empty()
            || file.path.contains('\\')
            || file.path.split('/').any(|part| part == "..")
    }) {
        return Err("The game files list names an unusable path.".to_string());
    }
    Ok(list)
}

static LIST: Mutex<Option<(Instant, GameFilesList)>> = Mutex::new(None);

fn cache_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join(CACHE_FILE))
}

/// The signed list: from our backend (kept on disk for the next time it cannot be reached), or the copy on disk.
pub fn load_list(app: &AppHandle) -> Result<GameFilesList, String> {
    if let Ok(cached) = LIST.lock() {
        if let Some((at, list)) = cached.as_ref() {
            if at.elapsed() < LIST_REUSE {
                return Ok(list.clone());
            }
        }
    }
    let now = OffsetDateTime::now_utc();
    let fetched = http_client().ok().and_then(|client| {
        client
            .get(format!(
                "{}/launcher/v1/game-files/{PLATFORM}",
                api_base_url()
            ))
            .send()
            .ok()
            .filter(|response| response.status().is_success())
            .and_then(|response| response.bytes().ok())
    });
    let list = match fetched
        .as_deref()
        .map(|bytes| (bytes, parse_signed_list(bytes, now)))
    {
        Some((bytes, Ok(list))) => {
            if let Some(path) = cache_path(app) {
                let _ = std::fs::create_dir_all(path.parent().unwrap_or(Path::new(".")));
                let _ = std::fs::write(&path, bytes);
            }
            list
        }
        _ => {
            let path =
                cache_path(app).ok_or_else(|| "No game files list is available.".to_string())?;
            let bytes =
                std::fs::read(path).map_err(|_| "No game files list is available.".to_string())?;
            parse_signed_list(&bytes, now)?
        }
    };
    if let Ok(mut cached) = LIST.lock() {
        *cached = Some((Instant::now(), list.clone()));
    }
    Ok(list)
}

// ---- the game folder --------------------------------------------------------------------------------------------------

/// The game folder from its executable (`<root>\Archon\Binaries\Win64\Dauntless-Win64-Shipping.exe`).
pub fn install_root(exe: &Path) -> Result<PathBuf, String> {
    let win64 = exe.parent();
    let binaries = win64.and_then(Path::parent);
    let archon = binaries.and_then(Path::parent);
    let named = |path: Option<&Path>, name: &str| {
        path.and_then(Path::file_name)
            .is_some_and(|value| value.to_string_lossy().eq_ignore_ascii_case(name))
    };
    if !(named(win64, "Win64") && named(binaries, "Binaries") && named(archon, "Archon")) {
        return Err(
            "The game executable is not in the game's Archon\\Binaries\\Win64 folder.".to_string(),
        );
    }
    archon
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .ok_or_else(|| "The game folder could not be found.".to_string())
}

/// Pure: whether a path matches a list pattern. Both are compared ignoring case; `*` stands for any run of characters within one
/// path part (never a `/`).
pub fn pattern_matches(pattern: &str, path: &str) -> bool {
    fn matches(pattern: &[u8], path: &[u8]) -> bool {
        match pattern.split_first() {
            None => path.is_empty(),
            Some((b'*', rest)) => {
                let mut index = 0;
                loop {
                    if matches(rest, &path[index..]) {
                        return true;
                    }
                    if index == path.len() || path[index] == b'/' {
                        return false;
                    }
                    index += 1;
                }
            }
            Some((head, rest)) => {
                path.first().is_some_and(|first| first == head) && matches(rest, &path[1..])
            }
        }
    }
    matches(
        pattern.to_ascii_lowercase().as_bytes(),
        path.to_ascii_lowercase().as_bytes(),
    )
}

fn folder_bytes(path: &Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            match entry.metadata() {
                Ok(meta) if meta.is_dir() => stack.push(entry.path()),
                Ok(meta) => total = total.saturating_add(meta.len()),
                Err(_) => {}
            }
        }
    }
    total
}

/// The game folder against the list: extra files and folders, missing files, files of another size. Reads names and sizes only.
pub fn scan(root: &Path, list: &GameFilesList) -> Result<GameFilesScan, String> {
    let expected: HashMap<String, &GameFile> = list
        .files
        .iter()
        .map(|file| (file.path.to_ascii_lowercase(), file))
        .collect();
    let mut folders = BTreeSet::new();
    for path in expected.keys() {
        let mut current = path.as_str();
        while let Some(index) = current.rfind('/') {
            current = &current[..index];
            folders.insert(current.to_string());
        }
    }
    let ignored: Vec<String> = list
        .ignored_folders
        .iter()
        .map(|folder| folder.trim_end_matches('/').to_ascii_lowercase())
        .chain(std::iter::once(REMOVED_FOLDER.to_ascii_lowercase()))
        // [2026-10-22] A hosted server's own save folder (p2p session.rs HOST_SAVED_DIR_SWITCH), when the game keeps it in its folder.
        .chain(std::iter::once(HOST_SAVED_FOLDER.to_ascii_lowercase()))
        .collect();
    let is_ignored = |lower: &str| {
        ignored
            .iter()
            .any(|folder| lower == folder || lower.starts_with(&format!("{folder}/")))
    };
    let allowed = |relative: &str| {
        list.allowed_extras
            .iter()
            .any(|pattern| pattern_matches(pattern, relative))
    };

    let mut result = GameFilesScan::default();
    let mut seen = BTreeSet::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, relative)) = stack.pop() {
        let entries = std::fs::read_dir(&dir)
            .map_err(|_| "The game folder could not be read.".to_string())?;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = if relative.is_empty() {
                name.clone()
            } else {
                format!("{relative}/{name}")
            };
            let lower = path.to_ascii_lowercase();
            if is_ignored(&lower) {
                continue;
            }
            // Not followed through links: a linked folder is listed as it stands.
            let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if meta.is_dir() {
                if folders.contains(&lower) {
                    stack.push((entry.path(), path));
                } else if !allowed(&path) {
                    result.extras.push(ExtraEntry {
                        bytes: folder_bytes(&entry.path()),
                        path,
                        is_dir: true,
                    });
                }
                continue;
            }
            match expected.get(&lower) {
                Some(file) => {
                    seen.insert(lower);
                    result.checked_files += 1;
                    if meta.len() != file.size {
                        result.wrong_size.push(file.path.clone());
                    }
                }
                None if allowed(&path) => {}
                None => result.extras.push(ExtraEntry {
                    path,
                    is_dir: false,
                    bytes: meta.len(),
                }),
            }
        }
    }
    result.missing = list
        .files
        .iter()
        .filter(|file| !seen.contains(&file.path.to_ascii_lowercase()))
        .map(|file| file.path.clone())
        .collect();
    result.extras.sort_by(|a, b| a.path.cmp(&b.path));
    result.wrong_size.sort();
    Ok(result)
}

/// The full check: every game file of the right size is hashed and compared with the list. `progress(done, total)` after each.
pub fn hash_check(
    root: &Path,
    list: &GameFilesList,
    scan: &mut GameFilesScan,
    progress: &dyn Fn(usize, usize),
) {
    let skip: BTreeSet<&String> = scan.missing.iter().chain(scan.wrong_size.iter()).collect();
    let total = list.files.len();
    for (index, file) in list.files.iter().enumerate() {
        if !skip.contains(&file.path) {
            let path = file
                .path
                .split('/')
                .fold(root.to_path_buf(), |path, part| path.join(part));
            match verify::hash_file_sha256(&path) {
                Ok(hash) if hash.eq_ignore_ascii_case(&file.sha256) => {}
                _ => scan.modified.push(file.path.clone()),
            }
        }
        progress(index + 1, total);
    }
}

/// What a Clean up moved, and what it could not (a file in use).
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MovedExtras {
    pub folder: Option<String>,
    pub moved: Vec<String>,
    pub failed: Vec<String>,
}

/// Moves the extras into `<root>\MysticParadox-Removed\<stamp>\`, keeping their place in the game folder.
pub fn move_extras(root: &Path, extras: &[ExtraEntry], stamp: &str) -> MovedExtras {
    let folder = root.join(REMOVED_FOLDER).join(stamp);
    let mut result = MovedExtras::default();
    for extra in extras {
        let parts: Vec<&str> = extra.path.split('/').collect();
        if parts.iter().any(|part| part.is_empty() || *part == "..") {
            result.failed.push(extra.path.clone());
            continue;
        }
        let source = parts
            .iter()
            .fold(root.to_path_buf(), |path, part| path.join(part));
        let target = parts
            .iter()
            .fold(folder.clone(), |path, part| path.join(part));
        let moved = target
            .parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| std::fs::rename(&source, &target));
        match moved {
            Ok(()) => result.moved.push(extra.path.clone()),
            Err(_) => result.failed.push(extra.path.clone()),
        }
    }
    if !result.moved.is_empty() {
        result.folder = Some(folder.to_string_lossy().into_owned());
    }
    result
}

// ---- config files -----------------------------------------------------------------------------------------------------

/// The hosts the game may be pointed at: our backend's (and the test server's, in a build that has one).
pub fn allowed_hosts() -> BTreeSet<String> {
    [
        Some(api_base_url()),
        Some(main_api_base_url()),
        crate::auth::test_server::test_server_url(),
    ]
    .into_iter()
    .flatten()
    .filter_map(|url| reqwest::Url::parse(url).ok())
    .filter_map(|url| url.host_str().map(str::to_ascii_lowercase))
    .collect()
}

fn host_after_scheme(value: &str) -> Option<String> {
    let start = value.find("://")? + 3;
    let host: String = value[start..]
        .chars()
        .take_while(|c| {
            !matches!(
                c,
                '/' | ':' | '"' | '\'' | ' ' | ';' | ',' | ')' | '?' | '#' | '\t'
            )
        })
        .collect();
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}

fn ipv4_in(value: &str) -> Option<String> {
    value
        .split(|c: char| !(c.is_ascii_digit() || c == '.'))
        .find(|token| {
            let parts: Vec<&str> = token.split('.').collect();
            parts.len() == 4
                && parts.iter().all(|part| {
                    !part.is_empty()
                        && part.len() <= 3
                        && part.parse::<u16>().is_ok_and(|n| n <= 255)
                })
        })
        .map(str::to_string)
}

/// A plain host name (`chat.other.example`, `localhost`), as the first part of a value: the name before any port or path.
fn plain_host(value: &str) -> Option<String> {
    let host: String = value
        .trim()
        .trim_matches(['"', '\''])
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-')
        .collect::<String>()
        .to_ascii_lowercase();
    if host == "localhost" {
        return Some(host);
    }
    let labels: Vec<&str> = host.split('.').collect();
    let named = labels.len() >= 2
        && labels.iter().all(|label| !label.is_empty())
        && labels
            .last()
            .is_some_and(|top| top.len() >= 2 && top.chars().all(|c| c.is_ascii_alphabetic()));
    named.then_some(host)
}

/// [2026-10-20] A content folder outside the game: `[Core.System] Paths=` lines the game writes are relative to its own folder
/// (`../../../Engine/...`, `%GAMEDIR%Content`); any other one mounts another project's content.
fn outside_content_path(key: &str, value: &str) -> Option<String> {
    if !key.eq_ignore_ascii_case("Paths") {
        return None;
    }
    let path = value.trim().trim_matches(['"', '\'']).replace('\\', "/");
    let rest = path
        .strip_prefix("../../../")
        .or_else(|| path.strip_prefix("%GAMEDIR%"));
    let inside = rest.is_some_and(|rest| !rest.split('/').any(|part| part == ".."));
    (!inside).then_some(path)
}

/// Pure: the lines of an ini text that point the game at a host other than `allowed`: `(line index, "key -> host")`. A line counts
/// when its value holds a `scheme://host` address, or, for an address-like key (ServerAddr, Host, Url, HttpProxyAddress...), a plain
/// IPv4 address or host name; and a content `Paths=` line outside the game's folder.
pub fn foreign_lines(text: &str, allowed: &BTreeSet<String>) -> Vec<(usize, String)> {
    let mut found = Vec::new();
    for (index, line) in text.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with(';')
            || trimmed.starts_with('#')
            || trimmed.starts_with('[')
        {
            continue;
        }
        let Some((key, value)) = trimmed.split_once('=') else {
            continue;
        };
        let key = key.trim().trim_start_matches(['+', '-', '.', '!']);
        if let Some(path) = outside_content_path(key, value) {
            found.push((index, format!("{key} -> {path}")));
            continue;
        }
        let lower_key = key.to_ascii_lowercase();
        let host = host_after_scheme(value).or_else(|| {
            ADDRESS_KEYS
                .iter()
                .any(|word| lower_key.contains(word))
                .then(|| ipv4_in(value).or_else(|| plain_host(value)))
                .flatten()
        });
        if let Some(host) = host.filter(|host| !allowed.contains(host)) {
            found.push((index, format!("{key} -> {host}")));
        }
    }
    found
}

/// Pure: the ini text without the given lines; a section left with nothing in it loses its header too. Line endings are kept.
pub fn without_lines(text: &str, remove: &BTreeSet<usize>) -> String {
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    let kept: Vec<(usize, &str)> = lines
        .iter()
        .enumerate()
        .filter(|(index, _)| !remove.contains(index))
        .map(|(index, line)| (index, *line))
        .collect();
    let mut out = String::with_capacity(text.len());
    let mut position = 0;
    while position < kept.len() {
        let (_, line) = kept[position];
        if line.trim().starts_with('[') && remove_touches_section(&lines, kept[position].0, remove)
        {
            let next_header = kept[position + 1..]
                .iter()
                .position(|(_, other)| other.trim().starts_with('['))
                .map_or(kept.len(), |offset| position + 1 + offset);
            let empty = kept[position + 1..next_header]
                .iter()
                .all(|(_, other)| other.trim().is_empty());
            if empty {
                position = next_header;
                continue;
            }
        }
        out.push_str(line);
        position += 1;
    }
    out
}

fn remove_touches_section(lines: &[&str], header: usize, remove: &BTreeSet<usize>) -> bool {
    let end = lines[header + 1..]
        .iter()
        .position(|line| line.trim().starts_with('['))
        .map_or(lines.len(), |offset| header + 1 + offset);
    remove.range(header + 1..end).next().is_some()
}

/// The player's `Game.ini` / `Engine.ini` of every platform folder under `Saved\Config`: the user one (`%LOCALAPPDATA%\Archon`)
/// and the game folder's own.
pub fn config_files(root: &Path) -> Vec<PathBuf> {
    let mut bases = vec![root.join("Archon").join("Saved").join("Config")];
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        bases.insert(
            0,
            PathBuf::from(local)
                .join("Archon")
                .join("Saved")
                .join("Config"),
        );
    }
    let mut files = Vec::new();
    for base in bases {
        let Ok(platforms) = std::fs::read_dir(&base) else {
            continue;
        };
        for platform in platforms.flatten() {
            if !platform.path().is_dir() {
                continue;
            }
            for name in CONFIG_FILES {
                let file = platform.path().join(name);
                if file.is_file() {
                    files.push(file);
                }
            }
        }
    }
    files
}

fn display_config(file: &Path) -> String {
    let platform = file
        .parent()
        .and_then(Path::file_name)
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let name = file
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    format!("Saved\\Config\\{platform}\\{name}")
}

/// Pure: an ini file's text, UTF-8 (with or without its byte-order mark) or UTF-16 LE with its mark, as the engine may write either.
pub fn decode_ini(bytes: &[u8]) -> Option<String> {
    if let Some(wide) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let units: Vec<u16> = wide
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        return String::from_utf16(&units).ok();
    }
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    std::str::from_utf8(bytes).ok().map(str::to_string)
}

/// Pure: what an ini text holds, comments and blank lines left out: its section names and how many settings (`key=value` lines).
pub fn ini_contents(text: &str) -> (Vec<String>, usize) {
    let mut sections = Vec::new();
    let mut settings = 0;
    for line in text.lines() {
        let trimmed = line.trim().trim_start_matches('\u{feff}');
        if trimmed.is_empty() || trimmed.starts_with(';') || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with('[') {
            sections.push(trimmed.trim_matches(['[', ']']).to_string());
        } else if trimmed.contains('=') {
            settings += 1;
        }
    }
    (sections, settings)
}

/// Pure: the line shown for a `Game.ini` with settings in it, or None when it holds nothing (the game's own empty file).
pub fn whole_file_summary(text: &str) -> Option<String> {
    let (sections, settings) = ini_contents(text);
    if sections.is_empty() && settings == 0 {
        return None;
    }
    let shown: Vec<String> = sections
        .iter()
        .take(3)
        .map(|section| format!("[{section}]"))
        .collect();
    Some(format!(
        "{settings} setting{} from another launcher{}{}",
        if settings == 1 { "" } else { "s" },
        if shown.is_empty() { "" } else { " in " },
        shown.join(", ") + if sections.len() > 3 { ", ..." } else { "" }
    ))
}

/// The config files with foreign server lines, a `Game.ini` with any setting in it and mod files in a `Saved\Paks` folder; with
/// `stamp`, those lines are removed after a copy of the file is kept, the `Game.ini` is moved aside whole (renamed
/// `Game.ini.removed-<stamp>`) and the `Paks` folder too (`Paks.removed-<stamp>`).
pub fn config_issues(
    root: &Path,
    allowed: &BTreeSet<String>,
    stamp: Option<&str>,
) -> Vec<ConfigIssue> {
    let mut issues = config_issues_in(config_files(root), allowed, stamp);
    issues.extend(pak_folder_issues(saved_pak_folders(root), stamp));
    issues
}

/// [2026-10-20] The game mounts every pak under `<Saved>\Paks` as well as its own `Content\Paks` (UE's pak folders): the user's
/// `%LOCALAPPDATA%\Archon\Saved\Paks` and the game folder's `Archon\Saved\Paks`, which the file check leaves out (`Saved` holds the
/// player's logs and settings). A clean install has neither.
pub fn saved_pak_folders(root: &Path) -> Vec<(PathBuf, String)> {
    let mut folders = Vec::new();
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        folders.push((
            PathBuf::from(local)
                .join("Archon")
                .join("Saved")
                .join("Paks"),
            "%LOCALAPPDATA%\\Archon\\Saved\\Paks".to_string(),
        ));
    }
    folders.push((
        root.join("Archon").join("Saved").join("Paks"),
        "Archon\\Saved\\Paks".to_string(),
    ));
    folders
}

fn pak_files(folder: &Path, found: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(folder) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            pak_files(&path, found);
        } else if path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| {
                ["pak", "ucas", "utoc"]
                    .iter()
                    .any(|wanted| extension.eq_ignore_ascii_case(wanted))
            })
        {
            found.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
}

/// The `Saved\Paks` folders (`(folder, label)`) that hold mod files; with `stamp`, each is renamed `Paks.removed-<stamp>`.
pub fn pak_folder_issues(folders: Vec<(PathBuf, String)>, stamp: Option<&str>) -> Vec<ConfigIssue> {
    let mut issues = Vec::new();
    for (folder, label) in folders {
        let mut found = Vec::new();
        pak_files(&folder, &mut found);
        if found.is_empty() {
            continue;
        }
        found.sort();
        let mut issue = ConfigIssue {
            file: label.clone(),
            lines: vec![format!(
                "{} mod file{} ({}{})",
                found.len(),
                if found.len() == 1 { "" } else { "s" },
                found.iter().take(3).cloned().collect::<Vec<_>>().join(", "),
                if found.len() > 3 { ", ..." } else { "" }
            )],
            whole_file: true,
            backup: None,
        };
        if let Some(stamp) = stamp {
            let moved = folder.with_file_name(format!("Paks.removed-{stamp}"));
            if std::fs::rename(&folder, &moved).is_ok() {
                issue.backup = Some(format!("{label}.removed-{stamp}"));
            }
        }
        issues.push(issue);
    }
    issues
}

/// `config_issues` over the given files.
pub fn config_issues_in(
    files: Vec<PathBuf>,
    allowed: &BTreeSet<String>,
    stamp: Option<&str>,
) -> Vec<ConfigIssue> {
    let mut issues = Vec::new();
    for file in files {
        let name = file
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        if name.eq_ignore_ascii_case(WHOLE_FILE_CONFIG) {
            let Some(summary) = std::fs::read(&file)
                .ok()
                .and_then(|bytes| decode_ini(&bytes))
                .and_then(|text| whole_file_summary(&text))
            else {
                continue;
            };
            let mut issue = ConfigIssue {
                file: display_config(&file),
                lines: vec![summary],
                whole_file: true,
                backup: None,
            };
            if let Some(stamp) = stamp {
                let backup = file.with_file_name(format!("{name}.removed-{stamp}"));
                if std::fs::rename(&file, &backup).is_ok() {
                    issue.backup = Some(display_config(&backup));
                }
            }
            issues.push(issue);
            continue;
        }
        // A file that is not UTF-8 text is left alone.
        let Ok(text) = std::fs::read_to_string(&file) else {
            continue;
        };
        let found = foreign_lines(&text, allowed);
        if found.is_empty() {
            continue;
        }
        let mut issue = ConfigIssue {
            file: display_config(&file),
            lines: found.iter().map(|(_, line)| line.clone()).collect(),
            whole_file: false,
            backup: None,
        };
        if let Some(stamp) = stamp {
            let backup = file.with_file_name(format!("{name}.removed-{stamp}"));
            let remove: BTreeSet<usize> = found.iter().map(|(index, _)| *index).collect();
            if std::fs::copy(&file, &backup).is_ok()
                && std::fs::write(&file, without_lines(&text, &remove)).is_ok()
            {
                issue.backup = Some(display_config(&backup));
            }
        }
        issues.push(issue);
    }
    issues
}

/// A timestamp for the moved files' folder and the config copies (`20261020-064512`, UTC).
pub fn stamp_now() -> String {
    let now = OffsetDateTime::now_utc();
    format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    )
}

// ---- the gate before Play and before a realm starts ---------------------------------------------------------------------

/// How strict the check is: the server's policy (`gameFiles`), else the list's own default. block, warn or off.
pub fn effective_mode(policy_mode: Option<&str>, list_mode: &str) -> &'static str {
    match policy_mode
        .unwrap_or(list_mode)
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "off" => "off",
        "warn" => "warn",
        _ => "block",
    }
}

/// The player's words for a folder that is not clean.
pub fn refusal(scan: &GameFilesScan) -> Option<String> {
    if scan.damaged() {
        let count = scan.missing.len() + scan.wrong_size.len() + scan.modified.len();
        return Some(format!(
            "{GAME_FILES_DAMAGED}: {count} game file{} missing or changed in your Dauntless folder (for example {}). Reinstall the game, \
             then try again.",
            if count == 1 { " is" } else { "s are" },
            scan.missing.iter().chain(scan.wrong_size.iter()).chain(scan.modified.iter()).next().map_or("", String::as_str)
        ));
    }
    if scan.dirty() {
        let names: Vec<&str> = scan
            .extras
            .iter()
            .take(3)
            .map(|extra| extra.path.rsplit('/').next().unwrap_or(&extra.path))
            .collect();
        return Some(format!(
            "{GAME_FILES_DIRTY}: Your Dauntless folder has {} file{} from other projects or mods ({}{}). Clean up moves them aside \
             (nothing is deleted).",
            scan.extras.len(),
            if scan.extras.len() == 1 { "" } else { "s" },
            names.join(", "),
            if scan.extras.len() > 3 { ", ..." } else { "" }
        ));
    }
    None
}

/// Before Play and before a realm starts: config lines pointing at other servers are removed (with a copy kept), then the folder is
/// checked. Refuses (block) or only logs (warn). Without a list (an older server, no connection and no copy) nothing is checked.
pub fn gate(
    app: &AppHandle,
    exe: &Path,
    policy_mode: Option<&str>,
    log: &dyn Fn(&str),
) -> Result<(), String> {
    if policy_mode.is_some_and(|mode| mode.eq_ignore_ascii_case("off")) {
        return Ok(());
    }
    let list = match load_list(app) {
        Ok(list) => list,
        Err(error) => {
            log(&format!("game files: not checked ({error})"));
            return Ok(());
        }
    };
    let mode = effective_mode(policy_mode, &list.mode);
    if mode == "off" {
        return Ok(());
    }
    let root = install_root(exe)?;
    let stamp = stamp_now();
    for issue in config_issues(&root, &allowed_hosts(), Some(&stamp)) {
        if issue.whole_file {
            log(&format!(
                "game files: moved {} aside ({}; now {})",
                issue.file,
                issue.lines.join(", "),
                issue.backup.as_deref().unwrap_or("not moved: file in use")
            ));
        } else {
            log(&format!(
                "game files: removed {} line(s) pointing at other servers from {} (copy {})",
                issue.lines.len(),
                issue.file,
                issue.backup.as_deref().unwrap_or("not written")
            ));
        }
    }
    // Reported only: the launcher cannot change the hosts file (an administrator can), and a working redirect may be intended.
    for found in super::hosts_file::check().overrides {
        log(&format!(
            "game files: hosts file line {} sends {} to {}",
            found.line, found.host, found.address
        ));
    }
    let scan = scan(&root, &list)?;
    match refusal(&scan) {
        None => {
            log(&format!(
                "game files: clean ({} files checked)",
                scan.checked_files
            ));
            Ok(())
        }
        Some(message) => {
            log(&format!(
                "game files: extras={} missing={} wrongSize={} mode={mode}",
                scan.extras.len(),
                scan.missing.len(),
                scan.wrong_size.len()
            ));
            // [2026-10-28] A folder of another release (2.1.1 and the like) is named as such, not as thousands of changed files.
            let build = super::game_build::check(&root, None, false);
            let message = if build.verdict == super::game_build::BuildVerdict::OtherVersion {
                log(&format!(
                    "game files: another release ({})",
                    build.version.as_deref().unwrap_or("?")
                ));
                format!("{GAME_FILES_DAMAGED}: {}", build.summary)
            } else {
                message
            };
            if mode == "block" {
                Err(message)
            } else {
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(files: &[(&str, u64)], allowed: &[&str]) -> GameFilesList {
        GameFilesList {
            schema: 1,
            kind: "game-files".to_string(),
            platform: PLATFORM.to_string(),
            target_changelist: TARGET_CHANGELIST,
            expires_at: "2099-01-01T00:00:00Z".to_string(),
            mode: "block".to_string(),
            ignored_folders: vec!["Archon/Saved".to_string()],
            allowed_extras: allowed.iter().map(|pattern| pattern.to_string()).collect(),
            files: files
                .iter()
                .map(|(path, size)| GameFile {
                    path: path.to_string(),
                    size: *size,
                    sha256: "0".repeat(64),
                })
                .collect(),
        }
    }

    fn temp_root(name: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("mp-game-files-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn write(root: &Path, relative: &str, bytes: &[u8]) {
        let path = relative
            .split('/')
            .fold(root.to_path_buf(), |path, part| path.join(part));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn patterns_match_within_one_path_part_ignoring_case() {
        assert!(pattern_matches(
            "Archon/Binaries/Win64/*.log",
            "archon/binaries/win64/MysticParadox_dll_port0.log"
        ));
        assert!(pattern_matches(
            "Archon/Binaries/Win64/MysticParadox.dll*",
            "Archon/Binaries/Win64/MysticParadox.dll.bak"
        ));
        assert!(pattern_matches("Manifest.bin", "manifest.BIN"));
        assert!(!pattern_matches(
            "Archon/Binaries/Win64/*.log",
            "Archon/Binaries/Win64/ue4ss/UE4SS.log"
        ));
        assert!(!pattern_matches(
            "Archon/Binaries/Win64/*.flag",
            "Archon/Binaries/Win64/version.dll"
        ));
        assert!(!pattern_matches("Manifest.bin", "Manifest.bin.json"));
    }

    #[test]
    fn a_folder_with_other_projects_files_lists_them_and_clean_up_moves_them_aside() {
        let root = temp_root("scan");
        let exe = "Archon/Binaries/Win64/Dauntless-Win64-Shipping.exe";
        let paks = "Archon/Content/Paks/Archon_0-WindowsClient.pak";
        write(&root, exe, b"exe!");
        write(&root, paks, b"pak");
        write(&root, "Archon/Binaries/Win64/MysticParadox.dll", b"ours");
        write(
            &root,
            "Archon/Binaries/Win64/mysticparadox_dll_port0.log",
            b"log",
        );
        write(&root, "Archon/Binaries/Win64/version.dll", b"proxy");
        write(&root, "Archon/Binaries/Win64/ue4ss/UE4SS.dll", b"loader");
        write(&root, "Archon/Binaries/Win64/ue4ss/Mods/mods.txt", b"m");
        write(&root, "Archon/Content/Paks/~mods/zzz_mod_P.pak", b"mod");
        write(
            &root,
            "Archon/Saved/Logs/Archon.log",
            b"saved data is not checked",
        );
        let list = list(
            &[
                (exe, 4),
                (paks, 3),
                ("Engine/Binaries/Win64/missing.dll", 1),
            ],
            &[
                "Archon/Binaries/Win64/MysticParadox.dll*",
                "Archon/Binaries/Win64/*.log",
            ],
        );
        let found = scan(&root, &list).unwrap();
        let extras: Vec<(&str, bool)> = found
            .extras
            .iter()
            .map(|extra| (extra.path.as_str(), extra.is_dir))
            .collect();
        assert_eq!(
            extras,
            vec![
                ("Archon/Binaries/Win64/ue4ss", true),
                ("Archon/Binaries/Win64/version.dll", false),
                ("Archon/Content/Paks/~mods", true),
            ]
        );
        assert_eq!(found.extras[0].bytes, 7, "a folder's size is all its files");
        assert_eq!(
            found.missing,
            vec!["Engine/Binaries/Win64/missing.dll".to_string()]
        );
        assert!(found.wrong_size.is_empty());
        assert_eq!(found.checked_files, 2);
        let message = refusal(&found).unwrap();
        assert!(
            message.starts_with(GAME_FILES_DAMAGED),
            "a missing file needs a reinstall first: {message}"
        );

        let moved = move_extras(&root, &found.extras, "20261020-000000");
        assert_eq!(moved.moved.len(), 3);
        assert!(moved.failed.is_empty());
        assert!(root
            .join(REMOVED_FOLDER)
            .join("20261020-000000")
            .join("Archon")
            .join("Binaries")
            .join("Win64")
            .join("version.dll")
            .is_file());
        assert!(!root
            .join("Archon")
            .join("Binaries")
            .join("Win64")
            .join("ue4ss")
            .exists());
        let again = scan(&root, &list).unwrap();
        assert!(
            again.extras.is_empty(),
            "the moved files' folder is never listed"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_file_of_another_size_counts_as_changed() {
        let root = temp_root("size");
        write(&root, "Dauntless.exe", b"12345");
        let found = scan(&root, &list(&[("Dauntless.exe", 4)], &[])).unwrap();
        assert_eq!(found.wrong_size, vec!["Dauntless.exe".to_string()]);
        assert!(refusal(&found).unwrap().starts_with(GAME_FILES_DAMAGED));
        let clean = scan(&root, &list(&[("Dauntless.exe", 5)], &[])).unwrap();
        assert_eq!(refusal(&clean), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// The line found in a tester's Engine.ini (20 Oct): another project's chat server; the player's own settings stay.
    #[test]
    fn config_lines_pointing_at_other_servers_are_found_and_removed_with_their_empty_section() {
        let allowed: BTreeSet<String> = ["paradox.example.test".to_string()].into_iter().collect();
        let text = "[SystemSettings]\r\nr.Tonemapper.Sharpen=0.6\r\n\r\n[OnlineSubsystemMcp.XMPP]\r\nServerAddr=\"ws://127.0.0.1\"\r\n\
                    ServerPort=61099\r\nbUseSSL=false\r\n\r\n[Endpoints]\r\nBackend=https://paradox.example.test/api\r\nOld=https://old.example.org/x\r\n\
                    LegacyHost=10.0.0.5\r\nNote=build 10.0.0.5 notes\r\n";
        let found = foreign_lines(text, &allowed);
        assert_eq!(
            found
                .iter()
                .map(|(_, line)| line.as_str())
                .collect::<Vec<_>>(),
            vec![
                "ServerAddr -> 127.0.0.1",
                "Old -> old.example.org",
                "LegacyHost -> 10.0.0.5"
            ]
        );
        let remove: BTreeSet<usize> = found.iter().map(|(index, _)| *index).collect();
        let cleaned = without_lines(text, &remove);
        assert!(
            cleaned.contains("r.Tonemapper.Sharpen=0.6\r\n"),
            "the player's settings stay"
        );
        assert!(
            cleaned.contains("ServerPort=61099"),
            "only the address line goes; the section keeps its other lines"
        );
        assert!(!cleaned.contains("ws://127.0.0.1"));
        assert!(cleaned.contains("Backend=https://paradox.example.test/api"));
        assert!(!cleaned.contains("old.example.org") && !cleaned.contains("LegacyHost"));
        assert!(
            cleaned.contains("Note=build 10.0.0.5 notes"),
            "a plain address under a non-address key is not a server"
        );

        let only_server = "[OnlineSubsystemMcp.XMPP]\nServerAddr=\"ws://127.0.0.1\"\n\n[Core.System]\nPaths=../../../Engine/Content\n";
        let found = foreign_lines(only_server, &allowed);
        let remove: BTreeSet<usize> = found.iter().map(|(index, _)| *index).collect();
        assert_eq!(
            without_lines(only_server, &remove),
            "[Core.System]\nPaths=../../../Engine/Content\n",
            "an emptied section goes too"
        );
    }

    /// Owner, 20 Oct: other launchers redirect the game through `Game.ini`; the game keeps it empty and we never write it.
    #[test]
    fn a_game_ini_with_any_setting_is_moved_aside_whole_and_an_empty_one_stays() {
        let root = temp_root("game-ini");
        let config = root.join("Saved").join("Config").join("WindowsClient");
        let game = config.join("Game.ini");
        let engine = config.join("Engine.ini");
        write(&root, "Saved/Config/WindowsClient/Game.ini", b"\r\n");
        write(
            &root,
            "Saved/Config/WindowsClient/Engine.ini",
            b"[SystemSettings]\r\nr.Tonemapper.Sharpen=0.6\r\n",
        );
        let allowed: BTreeSet<String> = ["paradox.example.test".to_string()].into_iter().collect();
        let files = || vec![game.clone(), engine.clone()];
        assert!(
            config_issues_in(files(), &allowed, Some("20261020-080000")).is_empty(),
            "the game's own empty Game.ini and a player's own Engine.ini settings are left alone"
        );
        assert!(game.is_file());

        // Another project's endpoints, with no scheme or IPv4 the line check would see.
        write(
            &root,
            "Saved/Config/WindowsClient/Game.ini",
            b"[/Script/Archon.ArchonServices]\r\nServicesHost=services.other-project.example\r\nPort=443\r\n\r\n[Endpoints]\r\nLogin=login.other-project.example\r\n",
        );
        let found = config_issues_in(files(), &allowed, None);
        assert_eq!(found.len(), 1);
        assert!(found[0].whole_file && found[0].backup.is_none());
        assert_eq!(
            found[0].lines,
            vec![
                "3 settings from another launcher in [/Script/Archon.ArchonServices], [Endpoints]"
                    .to_string()
            ]
        );
        assert!(game.is_file(), "a check alone moves nothing");

        let fixed = config_issues_in(files(), &allowed, Some("20261020-080000"));
        assert_eq!(
            fixed[0].backup.as_deref(),
            Some("Saved\\Config\\WindowsClient\\Game.ini.removed-20261020-080000")
        );
        assert!(
            !game.exists(),
            "the game writes an empty one again at its next start"
        );
        assert!(config.join("Game.ini.removed-20261020-080000").is_file());
        assert!(
            std::fs::read_to_string(&engine)
                .unwrap()
                .contains("r.Tonemapper.Sharpen=0.6"),
            "Engine.ini keeps the player's settings"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Other vectors seen in the game (20 Oct): an HTTP proxy or a server written as a bare host name, and a content folder outside
    /// the game; the game's own lines stay.
    #[test]
    fn bare_host_names_proxies_and_outside_content_paths_are_found() {
        let allowed: BTreeSet<String> = ["paradox.example.test".to_string()].into_iter().collect();
        let text = "[Core.System]\r\nPaths=../../../Engine/Content\r\nPaths=%GAMEDIR%Content\r\nPaths=C:/Mods/Content\r\n\
                    Paths=../../../../../Mods/Content\r\n\r\n[HTTP]\r\nHttpProxyAddress=proxy.other-project.example:8080\r\n\r\n\
                    [OnlineSubsystemMcp.XMPP]\r\nServerAddr=chat.other.example\r\nServerPort=61099\r\n\r\n[Ours]\r\n\
                    ServiceHost=paradox.example.test\r\nLocalHost=localhost:9000\r\nServerName=Ember Hold\r\n\
                    bUseServerSideTravel=True\r\n";
        let found: Vec<String> = foreign_lines(text, &allowed)
            .into_iter()
            .map(|(_, line)| line)
            .collect();
        assert_eq!(
            found,
            vec![
                "Paths -> C:/Mods/Content",
                "Paths -> ../../../../../Mods/Content",
                "HttpProxyAddress -> proxy.other-project.example",
                "ServerAddr -> chat.other.example",
                "LocalHost -> localhost",
            ]
        );
    }

    #[test]
    fn mod_paks_in_a_saved_paks_folder_are_moved_aside_with_the_folder() {
        let root = temp_root("saved-paks");
        let folder = root.join("Archon").join("Saved").join("Paks");
        let label = "Archon\\Saved\\Paks".to_string();
        let folders = || vec![(folder.clone(), label.clone())];
        assert!(
            pak_folder_issues(folders(), None).is_empty(),
            "no folder, nothing found"
        );
        write(&root, "Archon/Saved/Paks/readme.txt", b"x");
        assert!(
            pak_folder_issues(folders(), None).is_empty(),
            "no pak in it"
        );
        write(&root, "Archon/Saved/Paks/~mods/zz_other_P.pak", b"pak");
        write(&root, "Archon/Saved/Paks/zz_other_P.utoc", b"toc");
        let found = pak_folder_issues(folders(), None);
        assert_eq!(
            found[0].lines,
            vec!["2 mod files (zz_other_P.pak, zz_other_P.utoc)".to_string()]
        );
        assert!(found[0].whole_file && found[0].backup.is_none());
        let fixed = pak_folder_issues(folders(), Some("20261020-090000"));
        assert_eq!(
            fixed[0].backup.as_deref(),
            Some("Archon\\Saved\\Paks.removed-20261020-090000")
        );
        assert!(!folder.exists());
        assert!(root
            .join("Archon/Saved/Paks.removed-20261020-090000/~mods/zz_other_P.pak")
            .is_file());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn ini_text_is_read_as_utf8_or_utf16_with_its_mark() {
        assert_eq!(
            decode_ini(b"[A]\r\nB=1\r\n").as_deref(),
            Some("[A]\r\nB=1\r\n")
        );
        assert_eq!(decode_ini(b"\xEF\xBB\xBF[A]\n").as_deref(), Some("[A]\n"));
        let wide: Vec<u8> = [0xFF, 0xFE]
            .into_iter()
            .chain("[A]\r\nB=1\r\n".encode_utf16().flat_map(u16::to_le_bytes))
            .collect();
        assert_eq!(decode_ini(&wide).as_deref(), Some("[A]\r\nB=1\r\n"));
        assert_eq!(whole_file_summary("\r\n; a comment\r\n"), None);
        assert_eq!(
            whole_file_summary("[A]\nB=1\n").as_deref(),
            Some("1 setting from another launcher in [A]")
        );
    }

    #[test]
    fn the_mode_follows_the_server_policy_then_the_list() {
        assert_eq!(effective_mode(None, "block"), "block");
        assert_eq!(effective_mode(Some("warn"), "block"), "warn");
        assert_eq!(effective_mode(Some("OFF"), "block"), "off");
        assert_eq!(effective_mode(None, "warn"), "warn");
        assert_eq!(effective_mode(Some("nonsense"), "warn"), "block");
    }

    #[test]
    fn the_game_folder_is_found_from_its_executable() {
        let exe =
            Path::new(r"D:\Games\Dauntless\Archon\Binaries\Win64\Dauntless-Win64-Shipping.exe");
        assert_eq!(
            install_root(exe).unwrap(),
            PathBuf::from(r"D:\Games\Dauntless")
        );
        assert!(install_root(Path::new(
            r"D:\Games\Dauntless\Dauntless-Win64-Shipping.exe"
        ))
        .is_err());
    }

    /// The list our backend serves verifies with the launcher's keys (in the private checkout only; the file is game data).
    #[test]
    fn the_served_list_verifies_when_it_is_present() {
        let file = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("ParadoxBackend")
            .join("game-data")
            .join("game-files-windows-x86_64.json");
        let Ok(bytes) = std::fs::read(file) else {
            return;
        };
        let list =
            parse_signed_list(&bytes, OffsetDateTime::now_utc()).expect("the served list verifies");
        assert!(list.files.len() > 500);
        assert!(list
            .allowed_extras
            .iter()
            .any(|pattern| pattern_matches(pattern, "Archon/Binaries/Win64/winmm.dll")));
        assert!(!list
            .allowed_extras
            .iter()
            .any(|pattern| pattern_matches(pattern, "Archon/Binaries/Win64/version.dll")));
    }

    #[test]
    fn a_list_that_is_not_signed_by_our_keys_is_refused() {
        let envelope =
            br#"{"schema":1,"keyId":"runtime-2026-01","payloadBase64":"e30K","signature":"AAAA"}"#;
        assert!(parse_signed_list(envelope, OffsetDateTime::now_utc()).is_err());
        assert!(parse_signed_list(b"not json", OffsetDateTime::now_utc()).is_err());
    }
}
