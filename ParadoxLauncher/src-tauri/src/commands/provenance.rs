// Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
// Licensed under the GNU Affero General Public License v3.0.
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.

//! [2026-10-28] "Check this build" (About page): this launcher and the runtime files in the game folder, verified against the server's
//! signed release for the account's channel by SHA-256. Each file must be the exact file the release lists (the signed Guard
//! manifest's pins), and the latest: a runtime file the signed runtime feed has a newer release of reads "update ready" (Play installs
//! it). It changes nothing. (Until 28 Oct it compared the files with GitHub's release builds; the server's signed release is what the
//! game and Guard accept, so that is what is checked now.)

use serde::Serialize;
use std::path::PathBuf;
use tauri::AppHandle;

use crate::install::{paths, verify};

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FileStatus {
    /// The exact file the server's signed release lists.
    Verified,
    /// Another file, and the server has a newer release of it: Play (or the update message, for the launcher) installs it.
    UpdateReady,
    /// Not the file the server's release lists, and no newer release explains it: changed, or from somewhere else.
    Differs,
    /// The server's release has no such file (co-op files on a channel without co-op).
    NotListed,
    /// The file is not installed (or the game folder is unknown).
    Missing,
    /// The server's signed release could not be read (signed out, no access, no connection).
    Unavailable,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct InstalledFileCheck {
    pub name: String,
    pub label: String,
    pub installed_sha256: Option<String>,
    /// The hash the server's signed release lists.
    pub expected_sha256: Option<String>,
    /// The release it belongs to ("runtime 0.2.248", "launcher 0.1.97"), when known.
    pub release: Option<String>,
    pub status: FileStatus,
    pub note: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct InstalledFilesReport {
    /// The account's channel whose release was checked, when known.
    pub channel: Option<String>,
    pub files: Vec<InstalledFileCheck>,
}

/// Which file each check is: the launcher, or a runtime file the feed installs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Launcher,
    Runtime,
}

/// The runtime files the feed installs beside the game, their names on the page and their roles in the signed release.
const RUNTIME_FILES: [(&str, &str, &str); 3] = [
    ("MysticParadox.dll", "Runtime", "INTERNAL_SERVER"),
    ("winmm.dll", "Runtime loader", "UDP_PROXY"),
    (
        "ParadoxTransport.dll",
        "Co-op transport",
        "TRANSPORT_MODULE",
    ),
];

/// Pure: the status of one file. `listed`: the server's release was read; `expected`: what it lists for this file;
/// `newer_published`: the runtime feed has a newer release than the installed runtime files.
pub(crate) fn classify(
    installed: Option<&str>,
    listed: bool,
    expected: Option<&str>,
    newer_published: bool,
) -> FileStatus {
    let Some(installed) = installed else {
        return FileStatus::Missing;
    };
    if !listed {
        return FileStatus::Unavailable;
    }
    match expected {
        None => FileStatus::NotListed,
        Some(expected) if installed.eq_ignore_ascii_case(expected) => FileStatus::Verified,
        Some(_) if newer_published => FileStatus::UpdateReady,
        Some(_) => FileStatus::Differs,
    }
}

/// Pure: the sentence under a file.
fn note(
    kind: Kind,
    status: FileStatus,
    release: Option<&str>,
    channel: Option<&str>,
    game_located: bool,
) -> String {
    let channel = channel.unwrap_or("your");
    match (kind, status) {
        (Kind::Launcher, FileStatus::Verified) => {
            format!("Verified by the server: the launcher its signed release lists for the {channel} channel.")
        }
        (Kind::Runtime, FileStatus::Verified) => match release {
            Some(release) => format!("Verified by the server: {release}, the latest on the {channel} channel."),
            None => format!("Verified by the server: the file its signed release lists for the {channel} channel."),
        },
        (Kind::Launcher, FileStatus::UpdateReady | FileStatus::Differs) => {
            "Not the launcher the server lists: an older version (the update message installs the current one) or a changed file."
                .to_string()
        }
        (Kind::Runtime, FileStatus::UpdateReady) => match release {
            Some(release) => format!("An older file: the server has {release}. Play installs it."),
            None => "An older file: the server has a newer release. Play installs it.".to_string(),
        },
        (Kind::Runtime, FileStatus::Differs) => {
            "Not the file the server's signed release lists: it was changed, or comes from somewhere else. Repair in Library restores it."
                .to_string()
        }
        (_, FileStatus::NotListed) => "Not part of the server's release for this channel.".to_string(),
        (Kind::Launcher, FileStatus::Missing) => "This launcher could not read its own file.".to_string(),
        (Kind::Runtime, FileStatus::Missing) if !game_located => "Locate the game first.".to_string(),
        (Kind::Runtime, FileStatus::Missing) => "Not installed yet: Play installs it.".to_string(),
        (_, FileStatus::Unavailable) => {
            "The server's signed release could not be read: sign in, or check your connection.".to_string()
        }
    }
}

async fn hash_of(path: PathBuf) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        if path.is_file() {
            verify::hash_file_sha256(&path).ok()
        } else {
            None
        }
    })
    .await
    .ok()
    .flatten()
}

/// The account's channel and what the server's signed release (Guard manifest) pins for it, as (role, hash) pairs; None when it
/// cannot be read (signed out, an account without access, no manifest, no network).
async fn signed_release(app: AppHandle) -> (Option<String>, Option<Vec<(String, String)>>) {
    tauri::async_runtime::spawn_blocking(move || {
        let channel = crate::commands::auth::fetch_policy_cached(&app)
            .ok()
            .map(|policy| policy.channel);
        let pins = channel.as_deref().and_then(|channel| {
            let token = crate::commands::auth::current_access_token(&app).ok()?;
            crate::launch::guard::pinned_artifacts(&app, channel, &token)
                .ok()
                .map(|(artifacts, _)| artifacts)
        });
        (channel, pins)
    })
    .await
    .unwrap_or((None, None))
}

fn pin<'a>(pins: Option<&'a [(String, String)]>, role: &str) -> Option<&'a str> {
    pins?
        .iter()
        .find(|(name, _)| name == role)
        .map(|(_, sha256)| sha256.as_str())
}

/// [2026-10-28] The About page's "Check this build": this launcher and the runtime files against the server's signed release.
#[tauri::command]
pub async fn check_installed_files(app: AppHandle) -> Result<InstalledFilesReport, String> {
    let game_dir = paths::load_saved_exe_path(&app).and_then(|exe| paths::game_dir(&exe).ok());
    let (channel, pins) = signed_release(app.clone()).await;
    // The runtime feed says whether a newer runtime than the installed one is published, and its version.
    let feed = match &channel {
        Some(channel) => {
            crate::commands::updates::check_runtime_update(app.clone(), channel.clone())
                .await
                .ok()
                .filter(|status| status.feed_managed)
        }
        None => None,
    };
    let newer_published = feed.as_ref().is_some_and(|status| status.available);
    let runtime_release = feed
        .as_ref()
        .and_then(|status| status.version.as_deref())
        .map(|version| format!("runtime {version}"));
    let listed = pins.is_some();

    let mut files = Vec::new();
    let exe = std::env::current_exe().ok();
    let launcher_hash = match exe.clone() {
        Some(path) => hash_of(path).await,
        None => None,
    };
    let launcher_status = classify(
        launcher_hash.as_deref(),
        listed,
        pin(pins.as_deref(), "LAUNCHER"),
        false,
    );
    files.push(InstalledFileCheck {
        name: exe
            .as_deref()
            .and_then(|path| path.file_name())
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| crate::launch::LAUNCHER_EXE.to_string()),
        label: "Launcher".into(),
        expected_sha256: pin(pins.as_deref(), "LAUNCHER").map(str::to_string),
        installed_sha256: launcher_hash,
        release: Some(format!("launcher {}", env!("CARGO_PKG_VERSION"))),
        note: note(
            Kind::Launcher,
            launcher_status,
            None,
            channel.as_deref(),
            true,
        ),
        status: launcher_status,
    });

    for (name, label, role) in RUNTIME_FILES {
        let installed = match game_dir.as_ref() {
            Some(dir) => hash_of(dir.join(name)).await,
            None => None,
        };
        // The runtime's own hash also comes from the feed (the newest release), when the signed release does not pin it.
        let expected = pin(pins.as_deref(), role).map(str::to_string).or_else(|| {
            (role == "INTERNAL_SERVER")
                .then(|| {
                    feed.as_ref()
                        .and_then(|status| status.latest_sha256.clone())
                })
                .flatten()
        });
        let status = classify(
            installed.as_deref(),
            listed,
            expected.as_deref(),
            newer_published,
        );
        files.push(InstalledFileCheck {
            name: name.into(),
            label: label.into(),
            note: note(
                Kind::Runtime,
                status,
                runtime_release.as_deref(),
                channel.as_deref(),
                game_dir.is_some(),
            ),
            installed_sha256: installed,
            expected_sha256: expected,
            release: runtime_release.clone(),
            status,
        });
    }
    Ok(InstalledFilesReport { channel, files })
}

/// [2026-10-16] Which kind of launcher this is, for the UNOFFICIAL BUILD / DEVELOPMENT BUILD badge (sidebar, sign-in, About).
/// `MYSTICPARADOX_BUILD_KIND=official` is set only by build-profiles/official.json, which only the official release applies
/// (scripts/use-build-profile.ps1). A courtesy label, not a security check: the source is public, so anyone can set the
/// marker or remove the badge. The backend judges a launcher by its hash (MYSTICPARADOX_UNOFFICIAL_LAUNCHER).
#[tauri::command]
pub fn launcher_build_kind() -> &'static str {
    build_kind(
        option_env!("MYSTICPARADOX_BUILD_KIND"),
        cfg!(debug_assertions),
    )
}

/// A debug build is never a published one, so it is "development" even with the official marker.
fn build_kind(marker: Option<&str>, debug: bool) -> &'static str {
    if debug {
        "development"
    } else if marker == Some("official") {
        "official"
    } else {
        "unofficial"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_release_build_with_the_official_marker_is_official() {
        assert_eq!(build_kind(Some("official"), false), "official");
        assert_eq!(build_kind(None, false), "unofficial");
        assert_eq!(build_kind(Some("Official"), false), "unofficial");
        assert_eq!(build_kind(Some(""), false), "unofficial");
        assert_eq!(build_kind(None, true), "development");
        assert_eq!(build_kind(Some("official"), true), "development");
    }

    #[test]
    fn a_file_is_verified_only_when_it_is_the_one_the_server_lists() {
        let listed = "ab".repeat(32);
        let upper = listed.to_ascii_uppercase();
        assert_eq!(
            classify(Some(&upper), true, Some(&listed), false),
            FileStatus::Verified,
            "hashes compare without case"
        );
        assert_eq!(
            classify(Some("cd"), true, Some(&listed), true),
            FileStatus::UpdateReady,
            "a newer release explains it"
        );
        assert_eq!(
            classify(Some("cd"), true, Some(&listed), false),
            FileStatus::Differs
        );
        assert_eq!(
            classify(Some("cd"), true, None, false),
            FileStatus::NotListed
        );
        assert_eq!(
            classify(None, true, Some(&listed), false),
            FileStatus::Missing
        );
        assert_eq!(
            classify(Some("cd"), false, None, false),
            FileStatus::Unavailable,
            "no release read: nothing is claimed"
        );
    }

    #[test]
    fn the_notes_speak_of_the_server_and_never_of_github() {
        let statuses = [
            FileStatus::Verified,
            FileStatus::UpdateReady,
            FileStatus::Differs,
            FileStatus::NotListed,
            FileStatus::Missing,
            FileStatus::Unavailable,
        ];
        for kind in [Kind::Launcher, Kind::Runtime] {
            for status in statuses {
                let text = note(kind, status, Some("runtime 0.2.248"), Some("stable"), true);
                assert!(!text.to_ascii_lowercase().contains("github"), "{text}");
                assert!(!text.to_ascii_lowercase().contains("operator"), "{text}");
            }
        }
        assert_eq!(
            note(
                Kind::Runtime,
                FileStatus::Verified,
                Some("runtime 0.2.248"),
                Some("stable"),
                true
            ),
            "Verified by the server: runtime 0.2.248, the latest on the stable channel."
        );
        assert_eq!(
            note(Kind::Runtime, FileStatus::Missing, None, None, false),
            "Locate the game first."
        );
    }

    #[test]
    fn statuses_reach_the_page_in_camel_case() {
        assert_eq!(
            serde_json::to_string(&FileStatus::UpdateReady).unwrap(),
            "\"updateReady\""
        );
        assert_eq!(
            serde_json::to_string(&FileStatus::NotListed).unwrap(),
            "\"notListed\""
        );
    }
}
