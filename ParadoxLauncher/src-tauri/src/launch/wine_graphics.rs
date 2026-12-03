// Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
// Licensed under the GNU Affero General Public License v3.0.
//
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.

//! [2026-11-01] Under Wine the game draws through DXVK (Direct3D on Vulkan, Proton's default) or WineD3D (Direct3D on OpenGL, plain
//! Wine's default). WineD3D is far slower for this game and cannot translate some of its shaders, so the picture is also darker (a
//! Linux player, 1 Nov: "very laggy ... the textures in ramsgate are very dark", Wine's log full of `d3d_shader` GLSL lines). After
//! Play the launcher looks at the game's modules: once `d3d11.dll` is loaded, a `wined3d.dll` beside it is WineD3D (Wine's own
//! d3d11 and dxgi run on it; DXVK's do not load it). The answer goes to the session log, is kept for the next start
//! (`Logs\wine-graphics.json`) and is shown on Home with the steps to turn DXVK on. Nothing happens on Windows.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// The event Home listens to for a game's graphics layer.
pub const WINE_GRAPHICS_EVENT: &str = "wine-graphics";
const RECORD_FILE: &str = "wine-graphics.json";
/// How often, and for how long, the game's modules are read after Play. The game loads its Direct3D files at its start.
const WATCH_STEP: Duration = Duration::from_secs(3);
const WATCH_LIMIT: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Renderer {
    /// Wine's Direct3D on OpenGL: slow for this game.
    #[serde(rename = "wined3d")]
    WineD3D,
    /// Anything that is not WineD3D: DXVK, or Apple's D3DMetal under CrossOver.
    Other,
}

/// What the last game drew through, kept between launcher runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphicsRecord {
    pub renderer: Renderer,
    pub detected_at: String,
    /// The Wine the launcher runs on, for the player ("Linux, Proton (Wine 9.0)").
    pub wine: String,
    /// "Linux" or "Darwin" (macOS), when Wine says.
    pub system: Option<String>,
}

/// Pure: the graphics layer from the game's module names, or `None` while its Direct3D 11 file is not loaded yet.
pub fn classify<'a>(modules: impl IntoIterator<Item = &'a str>) -> Option<Renderer> {
    let mut d3d11 = false;
    let mut wined3d = false;
    for name in modules {
        let name = name.trim();
        d3d11 |= name.eq_ignore_ascii_case("d3d11.dll");
        wined3d |= name.eq_ignore_ascii_case("wined3d.dll");
    }
    d3d11.then_some(if wined3d {
        Renderer::WineD3D
    } else {
        Renderer::Other
    })
}

/// The session log line for an answer.
pub fn log_line(renderer: Renderer) -> &'static str {
    match renderer {
        Renderer::WineD3D => {
            "graphics: WineD3D (Direct3D on OpenGL, wined3d.dll loaded): slow and darker lighting in this game; turn on DXVK"
        }
        Renderer::Other => "graphics: not WineD3D (no wined3d.dll; DXVK or another layer)",
    }
}

fn record_path() -> Option<PathBuf> {
    super::logs::logs_dir().map(|dir| dir.join(RECORD_FILE))
}

fn save(path: &Path, record: &GraphicsRecord) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let text = serde_json::to_string_pretty(record).map_err(std::io::Error::other)?;
    std::fs::write(path, text)
}

fn load(path: &Path) -> Option<GraphicsRecord> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// The last game's graphics layer under Wine; nothing on Windows or before the first game.
#[tauri::command]
pub fn wine_graphics_status() -> Option<GraphicsRecord> {
    super::wine::host()?;
    load(&record_path()?)
}

/// After Play, under Wine only: reads the game's modules until its Direct3D files are loaded (at most `WATCH_LIMIT`, and only while
/// it is still this launcher's game), then logs, keeps and announces the answer.
pub fn watch(app: AppHandle, process_id: u32, session_dir: PathBuf) {
    let Some(wine) = super::wine::host() else {
        return;
    };
    let (wine, system) = (wine.describe(), wine.system.clone());
    std::thread::spawn(move || {
        let started = Instant::now();
        while started.elapsed() < WATCH_LIMIT
            && super::process::game_process_id() == Some(process_id)
        {
            let renderer = module_names(process_id)
                .and_then(|names| classify(names.iter().map(String::as_str)));
            if let Some(renderer) = renderer {
                super::logs::append_launcher_log(&session_dir, log_line(renderer));
                let record = GraphicsRecord {
                    renderer,
                    detected_at: super::logs::iso8601_now(),
                    wine,
                    system,
                };
                if let Some(path) = record_path() {
                    if let Err(error) = save(&path, &record) {
                        super::logs::append_launcher_log(
                            &session_dir,
                            &format!("graphics: the answer was not saved: {error}"),
                        );
                    }
                }
                let _ = app.emit(WINE_GRAPHICS_EVENT, record);
                return;
            }
            std::thread::sleep(WATCH_STEP);
        }
    });
}

/// The file names of the modules loaded in a process (Toolhelp; Wine implements it).
fn module_names(process_id: u32) -> Option<Vec<String>> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Module32FirstW, Module32NextW, MODULEENTRY32W, TH32CS_SNAPMODULE,
        TH32CS_SNAPMODULE32,
    };
    // SAFETY: a snapshot handle checked before use and closed once; the entry is sized as the API asks.
    unsafe {
        let snapshot =
            CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, process_id);
        if snapshot == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut entry: MODULEENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<MODULEENTRY32W>() as u32;
        let mut names = Vec::new();
        let mut ok = Module32FirstW(snapshot, &mut entry);
        while ok != 0 {
            let length = entry
                .szModule
                .iter()
                .position(|unit| *unit == 0)
                .unwrap_or(entry.szModule.len());
            names.push(String::from_utf16_lossy(&entry.szModule[..length]));
            ok = Module32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
        Some(names)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wined3d_beside_d3d11_is_wined3d_and_nothing_is_said_before_d3d11_loads() {
        assert_eq!(classify(["ntdll.dll", "kernel32.dll", "winmm.dll"]), None);
        assert_eq!(
            classify(["ntdll.dll", "wined3d.dll"]),
            None,
            "no answer before the game's own Direct3D 11 file"
        );
        assert_eq!(
            classify([
                "Dauntless-Win64-Shipping.exe",
                "D3D11.DLL",
                "dxgi.dll",
                "WINED3D.dll"
            ]),
            Some(Renderer::WineD3D)
        );
        assert_eq!(
            classify([
                "Dauntless-Win64-Shipping.exe",
                "d3d11.dll",
                "dxgi.dll",
                "vulkan-1.dll"
            ]),
            Some(Renderer::Other),
            "DXVK's d3d11 and dxgi do not load wined3d"
        );
    }

    #[test]
    fn the_record_reads_back_as_written_and_names_the_renderer_for_the_page() {
        let dir = std::env::temp_dir().join(format!("wine-graphics-{}", std::process::id()));
        let path = dir.join(RECORD_FILE);
        let record = GraphicsRecord {
            renderer: Renderer::WineD3D,
            detected_at: "2026-11-01T15:00:00Z".to_string(),
            wine: "Linux, Wine 9.0".to_string(),
            system: Some("Linux".to_string()),
        };
        save(&path, &record).unwrap();
        assert_eq!(load(&path), Some(record));
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("\"renderer\": \"wined3d\""), "{text}");
        assert!(text.contains("\"detectedAt\""), "{text}");
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(load(&path), None);
        assert_eq!(
            serde_json::to_string(&Renderer::Other).unwrap(),
            "\"other\""
        );
    }

    #[test]
    fn windows_has_no_answer() {
        assert!(wine_graphics_status().is_none());
    }
}
