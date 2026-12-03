// Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
// Licensed under the GNU Affero General Public License v3.0.
//
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.

//! [2026-10-28] Which Dauntless a game folder holds. Mystic Paradox runs Dauntless 1.14.7 (build 647472); a player who chose the later
//! Unreal Engine 5 release (2.x, such as 2.1.1) or a folder another project changed only saw files "missing or changed". Read from the
//! folder in a moment:
//!   * the build line of `Version.txt` (`dauntless_rel-1.14.7_Shipping_<date>_647472`);
//!   * Unreal Engine 5's IoStore containers (`.utoc`) in the content folder: 1.14.7 has `.pak` files only;
//!   * the game program's size and SHA-256 against the signed list of a clean install (launch/game_files.rs), when it is at hand.

use std::io::Read;
use std::path::Path;

use serde::Serialize;

use super::game_files::GameFilesList;
use crate::install::verify;

pub const EXPECTED_VERSION: &str = "1.14.7";
pub const EXPECTED_CHANGELIST: u32 = 647472;
/// The game program, as the signed list names it.
pub const GAME_EXE: &str = "Archon/Binaries/Win64/Dauntless-Win64-Shipping.exe";
const VERSION_FILE: &str = "Version.txt";
const VERSION_FILE_MAX: u64 = 4096;
const PAKS_FOLDER: [&str; 3] = ["Archon", "Content", "Paks"];
const WRONG_VERSION_HELP: &str =
    "Mystic Paradox runs Dauntless 1.14.7 (build 647472): choose a folder with that version in Library.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum BuildVerdict {
    /// Dauntless 1.14.7.
    Expected,
    /// Another release of Dauntless (a later one, such as 2.1.1).
    OtherVersion,
    /// 1.14.7, but its game program is not a clean 1.14.7's (changed by another project or a mod).
    Changed,
    /// Nothing in the folder says which build it is.
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameBuild {
    pub verdict: BuildVerdict,
    /// "1.14.7", "2.1.1", or "2.x" for a later release known only by its engine.
    pub version: Option<String>,
    pub changelist: Option<u32>,
    /// One sentence for the player.
    pub summary: String,
}

/// What the folder says about itself.
#[derive(Debug, Clone, Default)]
pub struct FolderFacts {
    pub version_text: Option<String>,
    pub has_iostore: bool,
    pub exe_size: Option<u64>,
    pub exe_sha256: Option<String>,
}

/// The game program of a clean 1.14.7, from the signed list.
#[derive(Debug, Clone, Copy)]
pub struct ExpectedExe<'a> {
    pub size: u64,
    pub sha256: &'a str,
}

/// Pure: `dauntless_rel-1.14.7_Shipping_2024-04-01_14-59-21_647472` -> ("1.14.7", Some(647472)).
pub fn parse_version_line(text: &str) -> Option<(String, Option<u32>)> {
    let line = text.lines().map(str::trim).find(|line| !line.is_empty())?;
    let start = line.to_ascii_lowercase().find("rel-")? + 4;
    let version: String = line[start..]
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    let version = version.trim_end_matches('.').to_string();
    if !version.contains('.') {
        return None;
    }
    let changelist = line
        .rsplit('_')
        .next()
        .and_then(|last| last.trim().parse::<u32>().ok());
    Some((version, changelist))
}

fn build(
    verdict: BuildVerdict,
    version: Option<&str>,
    changelist: Option<u32>,
    summary: String,
) -> GameBuild {
    GameBuild {
        verdict,
        version: version.map(str::to_string),
        changelist,
        summary,
    }
}

/// Pure: the verdict from what the folder says. Another release wins over everything (its files all differ anyway); then the game
/// program against a clean 1.14.7's; then what `Version.txt` says.
pub fn identify(facts: &FolderFacts, expected: Option<ExpectedExe>) -> GameBuild {
    let stated = facts.version_text.as_deref().and_then(parse_version_line);
    if let Some((version, changelist)) = &stated {
        if version != EXPECTED_VERSION || changelist.is_some_and(|cl| cl != EXPECTED_CHANGELIST) {
            let number = changelist.map_or_else(String::new, |cl| format!(" (build {cl})"));
            return build(
                BuildVerdict::OtherVersion,
                Some(version),
                *changelist,
                format!("This folder has Dauntless {version}{number}. {WRONG_VERSION_HELP}"),
            );
        }
    }
    if facts.has_iostore {
        return build(
            BuildVerdict::OtherVersion,
            Some("2.x"),
            None,
            format!(
                "This folder has a later Dauntless (the Unreal Engine 5 release, 2.x such as 2.1.1). {WRONG_VERSION_HELP}"
            ),
        );
    }
    let mut exe_matches = false;
    if let (Some(expected), Some(size)) = (expected, facts.exe_size) {
        if size != expected.size {
            return build(
                BuildVerdict::Changed,
                stated.as_ref().map(|(version, _)| version.as_str()),
                stated.as_ref().and_then(|(_, cl)| *cl),
                "The game program (Dauntless-Win64-Shipping.exe) is not a clean 1.14.7's: it is another build, or another project \
                 changed it. Reinstall Dauntless 1.14.7."
                    .to_string(),
            );
        }
        if let Some(hash) = &facts.exe_sha256 {
            if !hash.eq_ignore_ascii_case(expected.sha256) {
                return build(
                    BuildVerdict::Changed,
                    stated.as_ref().map(|(version, _)| version.as_str()),
                    stated.as_ref().and_then(|(_, cl)| *cl),
                    "The game program (Dauntless-Win64-Shipping.exe) was changed, by another project or a mod. Reinstall \
                     Dauntless 1.14.7."
                        .to_string(),
                );
            }
            exe_matches = true;
        }
    }
    if stated.is_some() || exe_matches {
        return build(
            BuildVerdict::Expected,
            Some(EXPECTED_VERSION),
            Some(EXPECTED_CHANGELIST),
            "Dauntless 1.14.7 (build 647472), the version Mystic Paradox runs.".to_string(),
        );
    }
    build(
        BuildVerdict::Unknown,
        None,
        None,
        format!("This folder does not say which Dauntless it has (no {VERSION_FILE}). {WRONG_VERSION_HELP}"),
    )
}

/// The clean 1.14.7 game program the signed list names.
pub fn expected_exe(list: &GameFilesList) -> Option<ExpectedExe<'_>> {
    list.files
        .iter()
        .find(|file| file.path.eq_ignore_ascii_case(GAME_EXE))
        .map(|file| ExpectedExe {
            size: file.size,
            sha256: &file.sha256,
        })
}

/// Reads the facts from a game folder (`root` holds `Archon`). `hash_exe`: also the game program's SHA-256 (cached per file
/// identity, so a second check is quick).
pub fn read_facts(root: &Path, hash_exe: bool) -> FolderFacts {
    let version_text = std::fs::File::open(root.join(VERSION_FILE))
        .ok()
        .and_then(|file| {
            let mut text = String::new();
            file.take(VERSION_FILE_MAX)
                .read_to_string(&mut text)
                .ok()
                .map(|_| text)
        });
    let paks = PAKS_FOLDER
        .iter()
        .fold(root.to_path_buf(), |path, part| path.join(part));
    let has_iostore = std::fs::read_dir(&paks).is_ok_and(|entries| {
        entries.flatten().any(|entry| {
            Path::new(&entry.file_name())
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("utoc"))
        })
    });
    let exe = GAME_EXE
        .split('/')
        .fold(root.to_path_buf(), |path, part| path.join(part));
    let exe_size = std::fs::metadata(&exe).ok().map(|meta| meta.len());
    let exe_sha256 = (hash_exe && exe_size.is_some())
        .then(|| verify::hash_file_sha256_cached(&exe).ok())
        .flatten();
    FolderFacts {
        version_text,
        has_iostore,
        exe_size,
        exe_sha256,
    }
}

/// Which Dauntless the folder holds; the game program is compared with a clean 1.14.7's when the signed list is given.
pub fn check(root: &Path, list: Option<&GameFilesList>, hash_exe: bool) -> GameBuild {
    identify(&read_facts(root, hash_exe), list.and_then(expected_exe))
}

#[cfg(test)]
mod tests {
    use super::*;

    const V1147: &str = "dauntless_rel-1.14.7_Shipping_2024-04-01_14-59-21_647472\r\n";

    fn facts(
        version: Option<&str>,
        iostore: bool,
        size: Option<u64>,
        hash: Option<&str>,
    ) -> FolderFacts {
        FolderFacts {
            version_text: version.map(str::to_string),
            has_iostore: iostore,
            exe_size: size,
            exe_sha256: hash.map(str::to_string),
        }
    }

    #[test]
    fn the_version_line_gives_the_release_and_its_build() {
        assert_eq!(
            parse_version_line(V1147),
            Some(("1.14.7".to_string(), Some(647472)))
        );
        assert_eq!(
            parse_version_line("\n dauntless_rel-2.1.1_Shipping_2025-05-29_682875 \n"),
            Some(("2.1.1".to_string(), Some(682875)))
        );
        assert_eq!(parse_version_line("something else"), None);
        assert_eq!(parse_version_line(""), None);
    }

    #[test]
    fn a_clean_1_14_7_is_expected_and_another_release_is_named() {
        let clean = ExpectedExe {
            size: 100,
            sha256: "AB",
        };
        assert_eq!(
            identify(
                &facts(Some(V1147), false, Some(100), Some("ab")),
                Some(clean)
            )
            .verdict,
            BuildVerdict::Expected
        );
        assert_eq!(
            identify(&facts(Some(V1147), false, None, None), None).verdict,
            BuildVerdict::Expected
        );
        let other = identify(
            &facts(
                Some("dauntless_rel-2.1.1_Shipping_2025-05-29_682875"),
                true,
                Some(150),
                None,
            ),
            Some(clean),
        );
        assert_eq!(other.verdict, BuildVerdict::OtherVersion);
        assert_eq!(other.version.as_deref(), Some("2.1.1"));
        assert!(other.summary.starts_with(
            "This folder has Dauntless 2.1.1 (build 682875). Mystic Paradox runs Dauntless 1.14.7"
        ));
    }

    #[test]
    fn an_unreal_engine_5_folder_without_a_version_file_is_a_later_release() {
        let later = identify(&facts(None, true, Some(151_444_760), None), None);
        assert_eq!(later.verdict, BuildVerdict::OtherVersion);
        assert_eq!(later.version.as_deref(), Some("2.x"));
        assert!(later.summary.contains("2.1.1"));
    }

    #[test]
    fn a_changed_game_program_is_named_and_a_folder_saying_nothing_is_unknown() {
        let clean = ExpectedExe {
            size: 100,
            sha256: "ab",
        };
        assert_eq!(
            identify(&facts(Some(V1147), false, Some(101), None), Some(clean)).verdict,
            BuildVerdict::Changed
        );
        assert_eq!(
            identify(
                &facts(Some(V1147), false, Some(100), Some("cd")),
                Some(clean)
            )
            .verdict,
            BuildVerdict::Changed
        );
        assert_eq!(
            identify(&facts(None, false, Some(100), Some("AB")), Some(clean)).verdict,
            BuildVerdict::Expected,
            "the program alone is enough"
        );
        assert_eq!(
            identify(&facts(None, false, Some(100), None), None).verdict,
            BuildVerdict::Unknown
        );
    }

    #[test]
    fn the_folder_facts_are_read_from_disk() {
        let root = std::env::temp_dir().join(format!("mp-game-build-{}", std::process::id()));
        let paks = root.join("Archon").join("Content").join("Paks");
        std::fs::create_dir_all(&paks).unwrap();
        std::fs::write(root.join(VERSION_FILE), V1147).unwrap();
        std::fs::write(paks.join("Archon_0-WindowsClient.pak"), b"pak").unwrap();
        let read = read_facts(&root, false);
        assert_eq!(read.version_text.as_deref(), Some(V1147));
        assert!(!read.has_iostore);
        assert_eq!(read.exe_size, None);
        std::fs::write(paks.join("Archon_0-WindowsClient.utoc"), b"toc").unwrap();
        assert!(read_facts(&root, false).has_iostore);
        let _ = std::fs::remove_dir_all(&root);
    }
}
