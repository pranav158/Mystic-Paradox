// Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
// Licensed under the GNU Affero General Public License v3.0.
//
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.

//! [2026-10-29] Linux and macOS: the launcher runs inside the game's Wine prefix (Wine, Proton, or a front end built on them such as
//! umu, Lutris, Bottles or CrossOver), next to the game it starts. Wine loads its own built-in `winmm.dll` before the one in the
//! game folder, and that file is the loader of the Mystic Paradox runtime: without it the plain game starts, with its own anti-cheat
//! and the retired official servers, and a realm server never becomes ready. Under Wine the launcher therefore starts the game and
//! the realm's servers with `winmm=n,b` (native first) in `WINEDLLOVERRIDES`, keeping every other override the player set.

use std::ffi::{c_char, CStr};
use std::sync::OnceLock;

/// Wine's override variable, read by each new process at start.
pub const DLL_OVERRIDES_ENV: &str = "WINEDLLOVERRIDES";
/// The runtime's loader in the game folder.
const LOADER_DLL: &str = "winmm";
/// Native (the game folder's) first, Wine's built-in one if there is none.
const LOADER_MODE: &str = "n,b";

/// The Wine this launcher runs on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WineHost {
    /// Wine's own version (`wine_get_version`), e.g. "9.0".
    pub version: String,
    /// The host system Wine runs on (`wine_get_host_version`), e.g. "Linux" or "Darwin".
    pub system: Option<String>,
    /// "Proton" when Steam's or umu's Proton started it, else "Wine".
    pub layer: &'static str,
}

impl WineHost {
    /// For the player: "Linux, Proton (Wine 9.0)".
    pub fn describe(&self) -> String {
        let system = match self.system.as_deref() {
            Some("Darwin") => "macOS",
            Some(other) if !other.is_empty() => other,
            _ => "Wine",
        };
        if system == "Wine" {
            format!("{} {}", self.layer, self.version)
        } else if self.layer == "Wine" {
            format!("{system}, Wine {}", self.version)
        } else {
            format!("{system}, {} (Wine {})", self.layer, self.version)
        }
    }
}

/// The Wine this launcher runs on, or `None` on Windows. Read once: Wine exports `wine_get_version` from its `ntdll.dll`, Windows
/// does not.
pub fn host() -> Option<&'static WineHost> {
    static HOST: OnceLock<Option<WineHost>> = OnceLock::new();
    HOST.get_or_init(detect).as_ref()
}

fn detect() -> Option<WineHost> {
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    let ntdll: Vec<u16> = "ntdll.dll\0".encode_utf16().collect();
    // SAFETY: ntdll is loaded in every process; the two functions are Wine's documented exports, cdecl (the x64 calling
    // convention) and return pointers to static strings.
    unsafe {
        let module = GetModuleHandleW(ntdll.as_ptr());
        if module.is_null() {
            return None;
        }
        let version = GetProcAddress(module, c"wine_get_version".as_ptr().cast())?;
        let version: unsafe extern "C" fn() -> *const c_char = std::mem::transmute(version);
        let version = text(version())?;
        let system =
            GetProcAddress(module, c"wine_get_host_version".as_ptr().cast()).and_then(|function| {
                let function: unsafe extern "C" fn(*mut *const c_char, *mut *const c_char) =
                    std::mem::transmute(function);
                let mut system: *const c_char = std::ptr::null();
                let mut release: *const c_char = std::ptr::null();
                function(&mut system, &mut release);
                text(system)
            });
        Some(WineHost {
            version,
            system,
            layer: layer(|name| std::env::var_os(name).is_some()),
        })
    }
}

unsafe fn text(pointer: *const c_char) -> Option<String> {
    if pointer.is_null() {
        return None;
    }
    let value = CStr::from_ptr(pointer).to_string_lossy().trim().to_string();
    (!value.is_empty()).then_some(value)
}

/// Pure: Steam's Proton sets `STEAM_COMPAT_DATA_PATH`, umu (and the front ends built on it) `PROTONPATH` or `UMU_ID`.
fn layer(is_set: impl Fn(&str) -> bool) -> &'static str {
    if ["STEAM_COMPAT_DATA_PATH", "PROTONPATH", "UMU_ID"]
        .iter()
        .any(|name| is_set(name))
    {
        "Proton"
    } else {
        "Wine"
    }
}

/// The `WINEDLLOVERRIDES` value for the game and the realm's servers under Wine, or `None` on Windows.
pub fn game_dll_overrides() -> Option<String> {
    host()?;
    Some(with_runtime_loader(
        std::env::var(DLL_OVERRIDES_ENV).ok().as_deref(),
    ))
}

/// Pure: `existing` (Wine's `dll[,dll...]=mode` entries joined by `;`) with the runtime's loader set to native first. A `winmm` in
/// another entry is taken out of it (its other DLLs keep their mode); every other entry stays as the player set it.
pub fn with_runtime_loader(existing: Option<&str>) -> String {
    let is_loader = |dll: &str| {
        let dll = dll.trim();
        dll.eq_ignore_ascii_case(LOADER_DLL) || dll.eq_ignore_ascii_case("winmm.dll")
    };
    let mut entries = vec![format!("{LOADER_DLL}={LOADER_MODE}")];
    for entry in existing.unwrap_or_default().split(';') {
        let entry = entry.trim();
        if entry.is_empty() {
            continue;
        }
        let (dlls, mode) = match entry.split_once('=') {
            Some((dlls, mode)) => (dlls, Some(mode)),
            None => (entry, None),
        };
        let kept: Vec<&str> = dlls
            .split(',')
            .map(str::trim)
            .filter(|dll| !dll.is_empty() && !is_loader(dll))
            .collect();
        if kept.is_empty() {
            continue;
        }
        entries.push(match mode {
            Some(mode) => format!("{}={mode}", kept.join(",")),
            None => kept.join(","),
        });
    }
    entries.join(";")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_runtime_loader_is_set_native_first_and_other_overrides_stay() {
        assert_eq!(with_runtime_loader(None), "winmm=n,b");
        assert_eq!(with_runtime_loader(Some("")), "winmm=n,b");
        assert_eq!(
            with_runtime_loader(Some("dxgi=n;d3d11=n,b")),
            "winmm=n,b;dxgi=n;d3d11=n,b"
        );
        // The player's own winmm choice is replaced, whatever its spelling.
        assert_eq!(with_runtime_loader(Some("winmm=b")), "winmm=n,b");
        assert_eq!(with_runtime_loader(Some("WINMM.dll=")), "winmm=n,b");
        // A winmm listed with other DLLs leaves them their mode.
        assert_eq!(
            with_runtime_loader(Some("dsound,winmm,xinput1_3=b; mscoree=")),
            "winmm=n,b;dsound,xinput1_3=b;mscoree="
        );
    }

    #[test]
    fn proton_is_named_when_its_runner_started_the_launcher() {
        assert_eq!(layer(|name| name == "STEAM_COMPAT_DATA_PATH"), "Proton");
        assert_eq!(layer(|name| name == "UMU_ID"), "Proton");
        assert_eq!(layer(|_| false), "Wine");
    }

    #[test]
    fn the_system_reads_plainly() {
        let host = |system: Option<&str>, layer| WineHost {
            version: "9.0".to_string(),
            system: system.map(str::to_string),
            layer,
        };
        assert_eq!(
            host(Some("Linux"), "Proton").describe(),
            "Linux, Proton (Wine 9.0)"
        );
        assert_eq!(host(Some("Linux"), "Wine").describe(), "Linux, Wine 9.0");
        assert_eq!(host(Some("Darwin"), "Wine").describe(), "macOS, Wine 9.0");
        assert_eq!(host(None, "Wine").describe(), "Wine 9.0");
    }

    #[test]
    fn windows_is_not_wine() {
        // The test machine is Windows: no Wine exports, no override.
        assert!(host().is_none());
        assert!(game_dll_overrides().is_none());
    }
}
