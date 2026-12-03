//! [2026-10-20] The Windows hosts file can send our server's name, or the co-op relay's, to another address: lines left by other
//! projects' launchers or old guides. The launcher and the game then reach the wrong place, or nothing. Any user can read the file;
//! only an administrator can change it, so the launcher shows what it found and how to remove it, and never edits it.

use std::collections::BTreeSet;
use std::path::PathBuf;

use serde::Serialize;

use super::game_files::allowed_hosts;

/// The co-op relay's names (Cloudflare TURN and STUN, `P2P_*` relay settings on the backend).
const RELAY_HOSTS: [&str; 2] = ["turn.cloudflare.com", "stun.cloudflare.com"];

/// One line of the hosts file that points a name we use somewhere.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostsOverride {
    /// The name, as we use it (lower case).
    pub host: String,
    /// Where the line sends it.
    pub address: String,
    /// The line's number in the file (from 1).
    pub line: usize,
    /// The line as written, without its comment.
    pub text: String,
}

/// What the check found.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostsReport {
    /// The file that was read.
    pub path: String,
    /// False when it could not be read (absent, or refused): nothing to report then.
    pub readable: bool,
    pub overrides: Vec<HostsOverride>,
}

/// `%SystemRoot%\System32\drivers\etc\hosts`.
pub fn hosts_path() -> PathBuf {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
    PathBuf::from(root)
        .join("System32")
        .join("drivers")
        .join("etc")
        .join("hosts")
}

/// Our servers' names (the backend, and the test server in a build that has one) and the relay's.
pub fn watched_hosts() -> BTreeSet<String> {
    let mut hosts = allowed_hosts();
    hosts.extend(RELAY_HOSTS.iter().map(|host| host.to_string()));
    hosts
}

/// Pure: the lines of a hosts file that name one of `watched` (`address name [name...]  # comment`; names ignore case).
pub fn overrides(text: &str, watched: &BTreeSet<String>) -> Vec<HostsOverride> {
    let mut found = Vec::new();
    for (index, raw) in text.lines().enumerate() {
        let line = raw.split('#').next().unwrap_or_default().trim();
        let mut parts = line.split_whitespace();
        let Some(address) = parts.next() else {
            continue;
        };
        for name in parts {
            let name = name.trim_end_matches('.').to_ascii_lowercase();
            if watched.contains(&name) {
                found.push(HostsOverride {
                    host: name,
                    address: address.to_string(),
                    line: index + 1,
                    text: line.to_string(),
                });
            }
        }
    }
    found
}

/// Reads the hosts file and reports the lines that name our servers or the relay. Reading never needs an administrator.
pub fn check() -> HostsReport {
    let path = hosts_path();
    let mut report = HostsReport {
        path: path.display().to_string(),
        ..Default::default()
    };
    if let Ok(bytes) = std::fs::read(&path) {
        report.readable = true;
        report.overrides = overrides(&String::from_utf8_lossy(&bytes), &watched_hosts());
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_naming_our_servers_or_the_relay_are_found_and_others_are_not() {
        let watched: BTreeSet<String> = ["paradox.example.test", "turn.cloudflare.com"]
            .iter()
            .map(|host| host.to_string())
            .collect();
        let text = "# Copyright (c) 1993-2009 Microsoft Corp.\r\n#\r\n# 127.0.0.1 paradox.example.test\r\n\
                    127.0.0.1 localhost\r\n  127.0.0.1 us-east1.gce.latency-test.steelyard.ca\r\n\
                    203.0.113.7\tParadox.Example.Test. other.example  # an old guide\r\n\
                    0.0.0.0 turn.cloudflare.com\r\n\r\n";
        assert_eq!(
            overrides(text, &watched),
            vec![
                HostsOverride {
                    host: "paradox.example.test".to_string(),
                    address: "203.0.113.7".to_string(),
                    line: 6,
                    text: "203.0.113.7\tParadox.Example.Test. other.example".to_string(),
                },
                HostsOverride {
                    host: "turn.cloudflare.com".to_string(),
                    address: "0.0.0.0".to_string(),
                    line: 7,
                    text: "0.0.0.0 turn.cloudflare.com".to_string(),
                },
            ]
        );
    }

    #[test]
    fn the_watched_names_hold_our_backend_and_the_relay() {
        let watched = watched_hosts();
        assert!(watched.contains("turn.cloudflare.com"));
        assert!(watched.len() >= 3, "{watched:?}");
    }
}
