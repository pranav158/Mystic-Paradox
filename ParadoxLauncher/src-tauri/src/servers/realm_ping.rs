// [2026-11-02] The last round-trip time measured to each Paradox realm, shown on the Realms page.
//
// While this PC plays in a realm (a hub or a hunt), the co-op transport pings its host every 2 s and reports the smoothed
// round-trip time on its stats line (`rttMs=`). The join loop hands each value here; it is kept per realm name (the selected
// server is the realm being played) and written to `realm-pings.json` next to `servers.json` at most every 30 s, so the page
// can show it after the session and after a restart. Nothing here is sent anywhere.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::AppHandle;

use crate::install::paths;
use crate::launch::logs::iso8601_now;
use crate::servers::{active_target, ServerKind};

const PINGS_FILE: &str = "realm-pings.json";
const WRITE_INTERVAL: Duration = Duration::from_secs(30);
/// Realms kept in the file (the most recently measured first).
const MAX_REALMS: usize = 100;
/// A value above this is not a round trip worth showing (a stalled link).
const MAX_RTT_MS: u64 = 10_000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealmPing {
    /// The smoothed round-trip time to the realm's host (ms).
    pub ms: u64,
    /// When it was measured (UTC, ISO 8601).
    pub at: String,
}

struct State {
    pings: Option<BTreeMap<String, RealmPing>>,
    last_write: Option<Instant>,
}

static STATE: Mutex<State> = Mutex::new(State {
    pings: None,
    last_write: None,
});

fn file_path(app: &AppHandle) -> Option<PathBuf> {
    paths::config_dir(app).ok().map(|dir| dir.join(PINGS_FILE))
}

fn read_file(path: &Path) -> BTreeMap<String, RealmPing> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

/// Pure: the map with `realm`'s new value, trimmed to the MAX_REALMS most recently measured.
fn with_ping(
    mut pings: BTreeMap<String, RealmPing>,
    realm: &str,
    ping: RealmPing,
) -> BTreeMap<String, RealmPing> {
    pings.insert(realm.to_string(), ping);
    if pings.len() > MAX_REALMS {
        let mut by_age: Vec<(String, String)> = pings
            .iter()
            .map(|(name, value)| (value.at.clone(), name.clone()))
            .collect();
        by_age.sort();
        for (_, name) in by_age.into_iter().take(pings.len() - MAX_REALMS) {
            pings.remove(&name);
        }
    }
    pings
}

fn lock() -> std::sync::MutexGuard<'static, State> {
    STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Every realm's last ping (realm name -> value).
pub fn all(app: &AppHandle) -> BTreeMap<String, RealmPing> {
    let mut state = lock();
    if state.pings.is_none() {
        state.pings = Some(
            file_path(app)
                .map(|path| read_file(&path))
                .unwrap_or_default(),
        );
    }
    state.pings.clone().unwrap_or_default()
}

/// The realm name of the selected server, when it is a Paradox realm. A join reads it when it starts, so its pings stay with that
/// realm even if the player picks another one before the join ends.
pub fn selected_realm(app: &AppHandle) -> Option<String> {
    let target = active_target(app);
    if target.server.kind != ServerKind::ParadoxRealm {
        return None;
    }
    target.server.realm_name
}

/// A round-trip time measured in a session of `realm`.
pub fn note(app: &AppHandle, realm: &str, rtt_ms: u64) {
    if rtt_ms == 0 || rtt_ms > MAX_RTT_MS {
        return;
    }
    let path = file_path(app);
    let mut state = lock();
    let pings = match state.pings.take() {
        Some(pings) => pings,
        None => path.as_deref().map(read_file).unwrap_or_default(),
    };
    state.pings = Some(with_ping(
        pings,
        realm,
        RealmPing {
            ms: rtt_ms,
            at: iso8601_now(),
        },
    ));
    let due = state
        .last_write
        .is_none_or(|last| last.elapsed() >= WRITE_INTERVAL);
    if let (true, Some(path)) = (due, path) {
        if let Ok(text) =
            serde_json::to_string_pretty(state.pings.as_ref().unwrap_or(&BTreeMap::new()))
        {
            let temp = path.with_extension("json.tmp");
            if std::fs::write(&temp, text).is_ok() {
                let _ = std::fs::rename(&temp, &path);
            }
        }
        state.last_write = Some(Instant::now());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ping(ms: u64, at: &str) -> RealmPing {
        RealmPing {
            ms,
            at: at.to_string(),
        }
    }

    #[test]
    fn a_new_value_replaces_the_realms_last_one() {
        let pings = with_ping(
            BTreeMap::new(),
            "ember-hold",
            ping(120, "2026-11-02T10:00:00Z"),
        );
        let pings = with_ping(pings, "ember-hold", ping(85, "2026-11-02T10:00:02Z"));
        assert_eq!(pings.len(), 1);
        assert_eq!(pings["ember-hold"], ping(85, "2026-11-02T10:00:02Z"));
    }

    #[test]
    fn only_the_most_recently_measured_realms_are_kept() {
        let mut pings = BTreeMap::new();
        for index in 0..MAX_REALMS {
            pings.insert(
                format!("realm-{index:03}"),
                ping(
                    50,
                    &format!("2026-11-01T00:{:02}:{:02}Z", index / 60, index % 60),
                ),
            );
        }
        let pings = with_ping(pings, "newest", ping(40, "2026-11-02T00:00:00Z"));
        assert_eq!(pings.len(), MAX_REALMS);
        assert!(pings.contains_key("newest"));
        assert!(
            !pings.contains_key("realm-000"),
            "the oldest measurement goes"
        );
        assert!(pings.contains_key("realm-001"));
    }
}
