// Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
// Licensed under the GNU Affero General Public License v3.0.
//
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.

//! [2026-10-29] The system's own error sentences ("Access is denied. (os error 5)", "The process cannot access the file because it is
//! being used by another process.") reached the player as they were, or with their number cut off by the page: they said what failed
//! but not why or what to do. Most have a cause the player can fix (an antivirus, a running game, a full disk), so the launcher says
//! that instead.

/// Pure: the system error number in an error text ("... (os error 5)").
pub fn os_error_code(text: &str) -> Option<i32> {
    let start = text.rfind("(os error ")? + "(os error ".len();
    let digits: String = text[start..]
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '-')
        .collect();
    digits.parse().ok()
}

/// Pure: the cause and the fix for a system error a player can do something about.
pub fn advice(code: i32) -> Option<&'static str> {
    Some(match code {
        2 | 3 => "the file or folder is gone. An antivirus may have removed it (check its quarantine), or the game folder moved.",
        5 => "the system refused access. An antivirus may be blocking the game folder (allow it there), or the folder needs other \
              permissions: a game folder under Program Files or a protected drive often does.",
        32 | 33 => "another program is using the file: an antivirus scan, or Dauntless or a realm server still running. Wait a \
                    moment or close it, then try again.",
        39 | 112 => "the disk is full. Free some space on the game's drive, then try again.",
        225 | 226 => "the antivirus blocked the file as a threat. Restore it from the antivirus quarantine and allow the game \
                      folder, then try again.",
        1920 => "the file cannot be opened: it may be an online-only placeholder of a sync folder (OneDrive). Keep the game in a \
                 folder that is not synced.",
        193 | 216 => "the game program is damaged or not a 64-bit Windows program. Reinstall Dauntless 1.14.7.",
        740 => "the game program is set to run as administrator. Untick \"Run this program as an administrator\" in its \
                Properties (Compatibility), then try again.",
        _ => return None,
    })
}

/// Pure: `what failed` and why, in the player's words: the advice for the system error in `error`, or the error itself when it has
/// none. `context` is a whole phrase ("The runtime update could not be saved in the game folder").
pub fn explain(context: &str, error: &str) -> String {
    match os_error_code(error).and_then(advice) {
        Some(advice) => format!("{context}: {advice}"),
        None => format!("{context}: {error}"),
    }
}

/// Pure: what an early exit code of the game or a server means, when it names a cause (NTSTATUS values).
pub fn exit_code_advice(code: u32) -> Option<&'static str> {
    Some(match code {
        0xC000_0135 => "a file it needs is missing (a DLL). Install the Microsoft Visual C++ Redistributable (x64) and the \
                        DirectX End-User Runtime, then try again.",
        0xC000_007B => "a DLL in the game folder is damaged or for another system. Check Library, Game files for files another \
                        program added.",
        0xC000_0142 => "a DLL could not start in it: often an overlay or another program that injects itself into games. Close \
                        such programs, then try again.",
        0xC000_0005 | 0xC000_0374 | 0xC000_0409 => "it crashed while starting. Overlays (graphics card, recording or chat \
                        overlays) and files another program added to the game folder are the usual causes.",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_system_error_number_is_read_from_the_text() {
        assert_eq!(os_error_code("Access is denied. (os error 5)"), Some(5));
        assert_eq!(
            os_error_code("Couldn't read file: The process cannot access the file. (os error 32)"),
            Some(32)
        );
        assert_eq!(os_error_code("no number here"), None);
    }

    #[test]
    fn a_known_system_error_becomes_its_cause_and_fix() {
        assert_eq!(
            explain("The runtime update could not be saved in the game folder", "There is not enough space on the disk. (os error 112)"),
            "The runtime update could not be saved in the game folder: the disk is full. Free some space on the game's drive, then try again."
        );
        assert!(explain("x", "Access is denied. (os error 5)").contains("antivirus"));
        // An error with no plain advice keeps its own words.
        assert_eq!(
            explain("x", "Something odd. (os error 1234)"),
            "x: Something odd. (os error 1234)"
        );
    }

    #[test]
    fn known_early_exit_codes_name_their_cause() {
        assert!(exit_code_advice(0xC000_0135)
            .unwrap()
            .contains("Visual C++"));
        assert!(exit_code_advice(0).is_none());
    }
}
