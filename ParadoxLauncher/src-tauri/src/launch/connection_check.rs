// Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
// Licensed under the GNU Affero General Public License v3.0.
//
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.

// [2026-10-22] Settings' "Connection check": the common causes of "can't connect" read on this PC and reported, nothing changed.
// Each run is appended to `Logs\connection-check.log`, which "Upload logs" sends (launch/log_upload.rs). The checks:
//   * the Windows clock against our server's (the `Date` header of the status call); a clock minutes off breaks sign-in and TLS;
//   * our server, with its latency (half the quickest TCP connection's round trip, [2026-10-28]);
//   * the co-op relay: a TCP connection to its TLS port (and its latency) and a STUN request over UDP (a firewall or router that
//     drops UDP);
//   * Windows Firewall: block rules (and allow rules) for the launcher and the game, and the profiles turned off, read from the
//     registry keys Windows keeps them in (readable without administrator rights);
//   * which Dauntless the game folder holds ([2026-10-28], launch/game_build.rs: 1.14.7, a later release such as 2.1.1, or a
//     changed game program);
//   * our runtime files beside the game (what an antivirus tends to remove);
//   * the hosts file (launch/hosts_file.rs) and proxy variables.
// [2026-10-23] No PowerShell and no antivirus query any more (0.1.87-0.1.90 ran a hidden PowerShell that read Defender's state and
// detections): antivirus products treat both as malware behaviour. A removed runtime file still shows under "Game files".

use std::io::Write;
use std::net::{TcpStream, ToSocketAddrs, UdpSocket};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Serialize;

pub const CHECK_LOG: &str = "connection-check.log";
const CHECK_LOG_MAX: u64 = 512 * 1024;
const RELAY_HOST: &str = "turn.cloudflare.com";
const STUN_HOST: &str = "stun.cloudflare.com";
const NET_TIMEOUT: Duration = Duration::from_secs(4);
/// TCP connections timed for the latency; the quickest counts (the others met a busy moment on the way).
const LATENCY_SAMPLES: usize = 4;
/// Where Windows keeps the firewall's own rules and profiles, and where Group Policy puts its rules and profile overrides.
const FIREWALL_POLICY_KEY: &str =
    r"SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy";
const FIREWALL_GROUP_POLICY_KEY: &str = r"SOFTWARE\Policies\Microsoft\WindowsFirewall";
/// The registry's profile keys and the names Windows Security shows for them.
const FIREWALL_PROFILES: [(&str, &str); 3] = [
    ("DomainProfile", "Domain"),
    ("StandardProfile", "Private"),
    ("PublicProfile", "Public"),
];
/// The runtime files the launcher installs beside the game (commands/updates.rs and the feed's extras).
const RUNTIME_FILES: [&str; 3] = ["MysticParadox.dll", "winmm.dll", "ParadoxTransport.dll"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Ok,
    Warn,
    Problem,
    Unknown,
}

impl Status {
    fn word(self) -> &'static str {
        match self {
            Status::Ok => "OK",
            Status::Warn => "WARN",
            Status::Problem => "PROBLEM",
            Status::Unknown => "UNKNOWN",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckItem {
    pub id: &'static str,
    pub label: &'static str,
    pub status: Status,
    pub detail: String,
}

fn item(
    id: &'static str,
    label: &'static str,
    status: Status,
    detail: impl Into<String>,
) -> CheckItem {
    CheckItem {
        id,
        label,
        status,
        detail: detail.into(),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionReport {
    pub checked_at: String,
    pub items: Vec<CheckItem>,
    /// [2026-10-28] Our server's latency in ms (half the round trip), or None when it was not measured.
    pub latency_ms: Option<u32>,
    /// Where the run was written (shown on the card), or None when it could not be.
    pub log_file: Option<String>,
}

// ---- pure parts (tested) -----------------------------------------------------------------------------------------

/// [2026-10-28] The latency of a measured round trip: half of it (one way), in whole ms (never 0, so a nearby server reads 1 ms).
pub fn one_way_ms(round_trip: Duration) -> u32 {
    let half = round_trip.as_secs_f64() * 1000.0 / 2.0;
    (half.round() as u32).max(1)
}

/// "Latency 41 ms." [2026-10-28] The plain word, without "one way" or the round trip.
pub fn latency_text(round_trip: Duration) -> String {
    format!("Latency {} ms.", one_way_ms(round_trip))
}

/// An HTTP date (`Sat, 21 Nov 2026 17:10:00 GMT`) as Unix seconds.
pub fn parse_http_date(value: &str) -> Option<i64> {
    let parts: Vec<&str> = value.split_whitespace().collect();
    if parts.len() != 6 || !parts[5].eq_ignore_ascii_case("GMT") {
        return None;
    }
    let day: i64 = parts[1].parse().ok()?;
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let month = MONTHS
        .iter()
        .position(|m| m.eq_ignore_ascii_case(parts[2]))? as i64
        + 1;
    let year: i64 = parts[3].parse().ok()?;
    let hms: Vec<i64> = parts[4]
        .split(':')
        .map(|p| p.parse().ok())
        .collect::<Option<Vec<_>>>()?;
    if hms.len() != 3 || !(1..=31).contains(&day) || hms[0] > 23 || hms[1] > 59 || hms[2] > 60 {
        return None;
    }
    // Days from 1970-01-01 (Howard Hinnant's days_from_civil).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hms[0] * 3600 + hms[1] * 60 + hms[2])
}

/// The clock line from the PC's clock minus the server's, in seconds.
pub fn clock_item(skew_seconds: i64) -> CheckItem {
    let size = skew_seconds.abs();
    let direction = if skew_seconds < 0 {
        "behind"
    } else {
        "ahead of"
    };
    let amount = if size >= 120 {
        format!("{} minutes", size / 60)
    } else {
        format!("{size} seconds")
    };
    if size <= 60 {
        item(
            "clock",
            "Windows clock",
            Status::Ok,
            format!("In time with the server ({amount} difference)."),
        )
    } else if size <= 300 {
        item(
            "clock",
            "Windows clock",
            Status::Warn,
            format!("{amount} {direction} the server. Turn on Settings > Time & language > Date & time > Set time automatically, then Sync now."),
        )
    } else {
        item(
            "clock",
            "Windows clock",
            Status::Problem,
            format!("{amount} {direction} the server: sign-in and secure connections fail. Turn on Settings > Time & language > Date & time > Set time automatically, then Sync now."),
        )
    }
}

/// One firewall rule that names a program.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirewallRule {
    pub name: String,
    pub enabled: bool,
    pub inbound: bool,
    pub block: bool,
    pub program: String,
}

/// What the check read of Windows Firewall: the rules that name a program, and the profiles turned off.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FirewallState {
    pub rules: Vec<FirewallRule>,
    pub off_profiles: Vec<&'static str>,
}

/// A rule as Windows stores it in the registry (`v2.33|Action=Block|Active=TRUE|Dir=In|App=C:\...\x.exe|Name=x|`); None for a rule
/// that names no program.
pub fn parse_firewall_rule(value: &str) -> Option<FirewallRule> {
    let (mut action, mut active, mut direction, mut program, mut name) = ("", "", "", None, None);
    for field in value.split('|') {
        let Some((key, text)) = field.split_once('=') else {
            continue;
        };
        match key {
            "Action" => action = text,
            "Active" => active = text,
            "Dir" => direction = text,
            "App" => program = Some(text),
            "Name" => name = Some(text),
            _ => {}
        }
    }
    Some(FirewallRule {
        name: name.unwrap_or("(no name)").to_string(),
        enabled: active.eq_ignore_ascii_case("TRUE"),
        inbound: direction.eq_ignore_ascii_case("In"),
        block: action.eq_ignore_ascii_case("Block"),
        program: program.filter(|path| !path.is_empty())?.to_string(),
    })
}

fn program_name(path: &str) -> &str {
    path.rsplit(['\\', '/']).next().unwrap_or(path)
}

/// Whether a rule's program is ours: the game exe anywhere, the launcher only in our install folder (`launcher.exe` before 0.1.90 is a
/// common name; Paradox.exe since).
fn ours(program: &str) -> bool {
    let lower = program.to_ascii_lowercase();
    lower.ends_with("dauntless-win64-shipping.exe")
        || ((lower.ends_with("\\launcher.exe") || lower.ends_with("\\paradox.exe"))
            && lower.contains("mystic paradox launcher"))
}

/// The firewall line; `state` None when Windows did not let the launcher read the rules.
pub fn firewall_item(state: Option<&FirewallState>) -> CheckItem {
    let Some(state) = state else {
        return item(
            "firewall",
            "Windows Firewall",
            Status::Unknown,
            "Windows did not let the launcher read the firewall rules.",
        );
    };
    let off = &state.off_profiles;
    let rules: Vec<&FirewallRule> = state
        .rules
        .iter()
        .filter(|rule| ours(&rule.program))
        .collect();
    let blocks: Vec<String> = rules
        .iter()
        .filter(|rule| rule.enabled && rule.block)
        .map(|rule| {
            format!(
                "{} ({}, {})",
                rule.name,
                program_name(&rule.program),
                if rule.inbound { "incoming" } else { "outgoing" }
            )
        })
        .collect();
    let allows = rules
        .iter()
        .filter(|rule| rule.enabled && !rule.block)
        .count();
    let profiles = if off.is_empty() {
        String::new()
    } else {
        format!(" Firewall off for: {}.", off.join(", "))
    };
    if !blocks.is_empty() {
        return item(
            "firewall",
            "Windows Firewall",
            Status::Problem,
            format!(
                "Blocking rule(s): {}. Remove or turn them off in Windows Defender Firewall > Advanced settings.{profiles}",
                blocks.join("; ")
            ),
        );
    }
    item(
        "firewall",
        "Windows Firewall",
        Status::Ok,
        format!("No rule blocks the launcher or the game ({allows} allow rule(s)).{profiles}"),
    )
}

pub fn files_item(folder: Option<&Path>) -> CheckItem {
    let Some(folder) = folder else {
        return item(
            "files",
            "Game files",
            Status::Unknown,
            "No game folder chosen yet.",
        );
    };
    let missing: Vec<&str> = RUNTIME_FILES
        .iter()
        .copied()
        .filter(|name| {
            std::fs::metadata(folder.join(name))
                .map(|m| m.len() == 0)
                .unwrap_or(true)
        })
        .collect();
    if missing.is_empty() {
        item(
            "files",
            "Game files",
            Status::Ok,
            "The Mystic Paradox files are beside the game.",
        )
    } else {
        item(
            "files",
            "Game files",
            Status::Problem,
            format!(
                "Missing: {}. An antivirus often removes them; press Play or Repair in Library to install them again \
                 (Windows Security > Protection history shows what removed them).",
                missing.join(", ")
            ),
        )
    }
}

pub fn report_text(report: &ConnectionReport, version: &str) -> String {
    let mut text = format!(
        "=== Connection check {} (launcher {version}) ===\n",
        report.checked_at
    );
    for entry in &report.items {
        text.push_str(&format!(
            "[{}] {}: {}\n",
            entry.status.word(),
            entry.label,
            entry.detail
        ));
    }
    text
}

// ---- checks that touch the network or the system -----------------------------------------------------------------

/// [2026-10-28] The quickest of LATENCY_SAMPLES TCP connections to `address`. A connection is one round trip on the network (the
/// server's system answers it, with no TLS, HTTP or server work in it), and the name is looked up before the clock starts.
fn tcp_round_trip(address: std::net::SocketAddr) -> Option<Duration> {
    (0..LATENCY_SAMPLES)
        .filter_map(|_| {
            let started = Instant::now();
            TcpStream::connect_timeout(&address, NET_TIMEOUT)
                .ok()
                .map(|_| started.elapsed())
        })
        .min()
}

/// Our server's round trip: TCP connections to its address; where those are refused (a network that allows only its proxy),
/// the quickest of three status calls on the connection the first call opened.
fn server_round_trip(client: &reqwest::blocking::Client, base_url: &str) -> Option<Duration> {
    let direct = reqwest::Url::parse(base_url)
        .ok()
        .and_then(|url| url.socket_addrs(|| None).ok())
        .and_then(|addresses| addresses.into_iter().next())
        .and_then(tcp_round_trip);
    direct.or_else(|| {
        (0..3)
            .filter_map(|_| {
                let started = Instant::now();
                client
                    .get(format!("{base_url}/launcher/v1/status"))
                    .timeout(NET_TIMEOUT)
                    .send()
                    .ok()
                    .map(|_| started.elapsed())
            })
            .min()
    })
}

/// The server and clock items, and the server's round trip when it was measured.
// [2026-10-28] The detail was the time of one HTTPS call ("Reached in 182 ms"): the name lookup, the TCP and TLS handshakes and
// the request together, several round trips, which read far above the real latency. It now shows the latency.
fn server_and_clock(
    client: &reqwest::blocking::Client,
    base_url: &str,
) -> (Vec<CheckItem>, Option<Duration>) {
    match client
        .get(format!("{base_url}/launcher/v1/status"))
        .timeout(Duration::from_secs(10))
        .send()
    {
        Ok(response) => {
            let round_trip = server_round_trip(client, base_url);
            let latency = round_trip.map(latency_text);
            let server_item = if response.status().is_success() {
                item(
                    "server",
                    "Mystic Paradox server",
                    Status::Ok,
                    latency.unwrap_or_else(|| {
                        "Reached; the latency could not be measured.".to_string()
                    }),
                )
            } else {
                let code = response.status().as_u16();
                item(
                    "server",
                    "Mystic Paradox server",
                    Status::Warn,
                    match latency {
                        Some(latency) => format!("Answered {code}. {latency}"),
                        None => format!("Answered {code}."),
                    },
                )
            };
            let server_time = response
                .headers()
                .get("date")
                .and_then(|v| v.to_str().ok())
                .and_then(parse_http_date);
            let local = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let clock = match server_time {
                Some(server) => clock_item(local - server),
                None => item(
                    "clock",
                    "Windows clock",
                    Status::Unknown,
                    "The server's answer carried no time.",
                ),
            };
            (vec![server_item, clock], round_trip)
        }
        Err(error) => {
            let reason = if error.is_timeout() {
                "no answer within 10 s"
            } else if error.is_connect() {
                "the connection was refused or blocked"
            } else {
                "the request failed (a wrong Windows clock or an intercepting proxy or antivirus can cause this)"
            };
            (
                vec![
                    item(
                        "server",
                        "Mystic Paradox server",
                        Status::Problem,
                        format!("Not reached: {reason}."),
                    ),
                    item(
                        "clock",
                        "Windows clock",
                        Status::Unknown,
                        "Not checked: the server was not reached.",
                    ),
                ],
                None,
            )
        }
    }
}

fn relay_item() -> CheckItem {
    // [2026-10-28] Timed like the server's latency: co-op traffic goes through the relay.
    let tcp = (RELAY_HOST, 443)
        .to_socket_addrs()
        .ok()
        .and_then(|mut addresses| addresses.next())
        .map(tcp_round_trip);
    let udp = stun_answers();
    match (tcp, udp) {
        (None, _) => item("relay", "Co-op relay", Status::Problem, format!("{RELAY_HOST} could not be looked up (DNS).")),
        (Some(Some(round_trip)), true) => item(
            "relay",
            "Co-op relay",
            Status::Ok,
            format!("Reached over TCP and UDP. {}", latency_text(round_trip)),
        ),
        (Some(Some(round_trip)), false) => item(
            "relay",
            "Co-op relay",
            Status::Warn,
            format!(
                "Reached over TCP, but UDP got no answer: a firewall, VPN or router may drop UDP, and co-op may then fail. {}",
                latency_text(round_trip)
            ),
        ),
        (Some(None), _) => item(
            "relay",
            "Co-op relay",
            Status::Problem,
            "Not reached: a firewall, VPN or network filter blocks it. Co-op hunts and realms need it.",
        ),
    }
}

/// A STUN binding request over UDP answered by the relay's STUN server.
fn stun_answers() -> bool {
    let Some(address) = (STUN_HOST, 3478)
        .to_socket_addrs()
        .ok()
        .and_then(|mut a| a.find(|a| a.is_ipv4()))
    else {
        return false;
    };
    let Ok(socket) = UdpSocket::bind("0.0.0.0:0") else {
        return false;
    };
    let _ = socket.set_read_timeout(Some(Duration::from_secs(3)));
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut request = vec![0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xA4, 0x42];
    request.extend_from_slice(&nanos.to_be_bytes()[4..16]);
    for _ in 0..2 {
        if socket.send_to(&request, address).is_err() {
            return false;
        }
        let mut answer = [0u8; 512];
        if let Ok((size, _)) = socket.recv_from(&mut answer) {
            if size >= 20
                && answer[0] == 0x01
                && answer[1] == 0x01
                && answer[8..20] == request[8..20]
            {
                return true;
            }
        }
    }
    false
}

/// The firewall's rules (its own and Group Policy's) and the profiles turned off (a Group Policy setting wins), read from the
/// registry; None when the rule key cannot be read.
#[cfg(windows)]
fn firewall_state() -> Option<FirewallState> {
    let mut values = registry::string_values(&format!(r"{FIREWALL_POLICY_KEY}\FirewallRules"))?;
    values.extend(
        registry::string_values(&format!(r"{FIREWALL_GROUP_POLICY_KEY}\FirewallRules"))
            .unwrap_or_default(),
    );
    let off_profiles = FIREWALL_PROFILES
        .iter()
        .filter(|(key, _)| {
            let policy = registry::dword(
                &format!(r"{FIREWALL_GROUP_POLICY_KEY}\{key}"),
                "EnableFirewall",
            );
            policy.or_else(|| {
                registry::dword(&format!(r"{FIREWALL_POLICY_KEY}\{key}"), "EnableFirewall")
            }) == Some(0)
        })
        .map(|(_, name)| *name)
        .collect();
    Some(FirewallState {
        rules: values
            .iter()
            .filter_map(|value| parse_firewall_rule(value))
            .collect(),
        off_profiles,
    })
}

#[cfg(not(windows))]
fn firewall_state() -> Option<FirewallState> {
    None
}

/// Read-only access to `HKEY_LOCAL_MACHINE` values (the firewall's keys are readable by every user).
#[cfg(windows)]
mod registry {
    use windows_sys::Win32::Foundation::{ERROR_MORE_DATA, ERROR_NO_MORE_ITEMS, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegEnumValueW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_LOCAL_MACHINE,
        KEY_READ, REG_DWORD, REG_EXPAND_SZ, REG_SZ,
    };

    /// Values read from one key at most (the rule key holds a few hundred on a normal PC).
    const MAX_VALUES: u32 = 20_000;
    const MAX_VALUE_BYTES: u32 = 64 * 1024;

    struct Key(HKEY);

    impl Drop for Key {
        fn drop(&mut self) {
            // SAFETY: the handle came from RegOpenKeyExW and is closed once, here.
            unsafe { RegCloseKey(self.0) };
        }
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn open(path: &str) -> Option<Key> {
        let path = wide(path);
        let mut key: HKEY = std::ptr::null_mut();
        // SAFETY: `path` is NUL-terminated and outlives the call; `key` receives the handle on success.
        let status =
            unsafe { RegOpenKeyExW(HKEY_LOCAL_MACHINE, path.as_ptr(), 0, KEY_READ, &mut key) };
        (status == ERROR_SUCCESS).then_some(Key(key))
    }

    fn text(data: &[u8]) -> String {
        let units: Vec<u16> = data
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        let end = units
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(units.len());
        String::from_utf16_lossy(&units[..end])
    }

    /// The string values of `HKLM\<path>`; None when the key is missing or not readable.
    pub fn string_values(path: &str) -> Option<Vec<String>> {
        let key = open(path)?;
        let mut values = Vec::new();
        let mut name = vec![0u16; 16_384];
        let mut data = vec![0u8; 4096];
        let mut index = 0;
        while index < MAX_VALUES {
            let mut name_len = name.len() as u32;
            let mut data_len = data.len() as u32;
            let mut kind = 0u32;
            // SAFETY: the buffers and their lengths match; the handle is open for this whole function.
            let status = unsafe {
                RegEnumValueW(
                    key.0,
                    index,
                    name.as_mut_ptr(),
                    &mut name_len,
                    std::ptr::null(),
                    &mut kind,
                    data.as_mut_ptr(),
                    &mut data_len,
                )
            };
            if status == ERROR_NO_MORE_ITEMS {
                break;
            }
            if status == ERROR_MORE_DATA
                && data_len as usize > data.len()
                && data_len <= MAX_VALUE_BYTES
            {
                data.resize(data_len as usize, 0);
                continue;
            }
            if status == ERROR_SUCCESS && (kind == REG_SZ || kind == REG_EXPAND_SZ) {
                values.push(text(&data[..data_len as usize]));
            }
            index += 1;
        }
        Some(values)
    }

    /// The DWORD value `name` of `HKLM\<path>`, or None.
    pub fn dword(path: &str, name: &str) -> Option<u32> {
        let key = open(path)?;
        let name = wide(name);
        let mut value = 0u32;
        let mut size = std::mem::size_of::<u32>() as u32;
        let mut kind = 0u32;
        // SAFETY: `value` is a 4-byte buffer and `size` says so; `name` is NUL-terminated.
        let status = unsafe {
            RegQueryValueExW(
                key.0,
                name.as_ptr(),
                std::ptr::null(),
                &mut kind,
                (&mut value as *mut u32).cast(),
                &mut size,
            )
        };
        (status == ERROR_SUCCESS && kind == REG_DWORD && size == 4).then_some(value)
    }
}

fn hosts_and_proxy_item() -> CheckItem {
    let hosts = super::hosts_file::check();
    let proxies: Vec<String> = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]
        .iter()
        .filter(|name| std::env::var(name).is_ok_and(|value| !value.trim().is_empty()))
        .map(|name| name.to_string())
        .collect();
    if !hosts.overrides.is_empty() {
        let lines: Vec<String> = hosts
            .overrides
            .iter()
            .map(|o| format!("line {}: {} -> {}", o.line, o.host, o.address))
            .collect();
        return item(
            "hosts",
            "Hosts file and proxy",
            Status::Problem,
            format!(
                "The hosts file redirects our servers ({}): remove those lines from {}.",
                lines.join("; "),
                hosts.path
            ),
        );
    }
    if !proxies.is_empty() {
        return item(
            "hosts",
            "Hosts file and proxy",
            Status::Warn,
            format!(
                "Proxy variables set ({}): a proxy can break the game's connections.",
                proxies.join(", ")
            ),
        );
    }
    item(
        "hosts",
        "Hosts file and proxy",
        Status::Ok,
        "No redirect of our servers and no proxy variables.",
    )
}

/// [2026-10-28] The game version row: which Dauntless the folder holds.
pub fn game_version_item(build: Option<&super::game_build::GameBuild>) -> CheckItem {
    use super::game_build::BuildVerdict;
    let Some(build) = build else {
        return item(
            "version",
            "Game version",
            Status::Unknown,
            "Not checked: choose your Dauntless folder in Library first.",
        );
    };
    let status = match build.verdict {
        BuildVerdict::Expected => Status::Ok,
        BuildVerdict::Unknown => Status::Warn,
        BuildVerdict::OtherVersion | BuildVerdict::Changed => Status::Problem,
    };
    item("version", "Game version", status, build.summary.clone())
}

/// [2026-10-29] Linux or macOS: the Wine the launcher runs on, and what it does for the game there. No row on Windows.
/// [2026-11-01] Plus what the last game drew through (launch/wine_graphics.rs): WineD3D is a warning.
pub fn system_item(
    wine: Option<&super::wine::WineHost>,
    graphics: Option<super::wine_graphics::Renderer>,
) -> Option<CheckItem> {
    use super::wine_graphics::Renderer;
    let wine = wine?;
    let mut detail = format!(
        "{}. The launcher starts the game and your realm's servers with the game folder's winmm.dll (the Mystic Paradox \
         runtime's loader).",
        wine.describe()
    );
    let status = match graphics {
        Some(Renderer::WineD3D) => {
            detail.push_str(
                " Your last game drew through WineD3D (Direct3D on OpenGL): slow, with darker lighting. Turn on DXVK (Vulkan) in \
                 Proton, Lutris, Bottles or winetricks.",
            );
            Status::Warn
        }
        Some(Renderer::Other) => {
            detail.push_str(" Your last game did not use WineD3D (DXVK or another fast layer).");
            Status::Ok
        }
        None => Status::Ok,
    };
    Some(item("system", "System", status, detail))
}

/// [2026-10-29] Whether the runtime ran in the last game this launcher started (`None`: no game yet, or not known).
pub fn last_game_item(runtime_loaded: Option<bool>) -> Option<CheckItem> {
    Some(match runtime_loaded? {
        true => item(
            "runtime",
            "Last game",
            Status::Ok,
            "The Mystic Paradox runtime ran in your last game.",
        ),
        false => item(
            "runtime",
            "Last game",
            Status::Problem,
            super::process::runtime_missing_message(),
        ),
    })
}

/// Runs every check and appends the result to `logs_dir\connection-check.log`.
pub fn run(
    client: &reqwest::blocking::Client,
    base_url: &str,
    game_dir: Option<PathBuf>,
    game_build: Option<super::game_build::GameBuild>,
    last_game: Option<bool>,
    logs_dir: Option<PathBuf>,
    version: &str,
) -> ConnectionReport {
    let (mut items, server_round_trip) = server_and_clock(client, base_url);
    items.push(relay_item());
    items.push(firewall_item(firewall_state().as_ref()));
    items.extend(system_item(
        super::wine::host(),
        super::wine_graphics::wine_graphics_status().map(|record| record.renderer),
    ));
    items.push(game_version_item(game_build.as_ref()));
    items.push(files_item(game_dir.as_deref()));
    items.extend(last_game_item(last_game));
    items.push(hosts_and_proxy_item());

    let mut report = ConnectionReport {
        checked_at: super::logs::iso8601_now(),
        items,
        latency_ms: server_round_trip.map(one_way_ms),
        log_file: None,
    };
    if let Some(dir) = logs_dir {
        let path = dir.join(CHECK_LOG);
        if append_capped(&path, &report_text(&report, version)).is_ok() {
            report.log_file = Some(path.display().to_string());
        }
    }
    report
}

/// Appends `text`; past CHECK_LOG_MAX the older half of the file is dropped first.
fn append_capped(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if std::fs::metadata(path)
        .map(|m| m.len() > CHECK_LOG_MAX)
        .unwrap_or(false)
    {
        let old = std::fs::read(path)?;
        let keep = &old[old.len() / 2..];
        // From the first whole run kept (a "=== Connection check" line).
        let start = keep.windows(5).position(|w| w == b"\n=== ").map_or_else(
            || keep.iter().position(|b| *b == b'\n').map_or(0, |i| i + 1),
            |i| i + 1,
        );
        std::fs::write(path, &keep[start..])?;
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    file.write_all(text.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wine_gets_a_system_row_and_windows_none() {
        use super::super::wine_graphics::Renderer;
        assert!(system_item(None, None).is_none());
        assert!(system_item(None, Some(Renderer::WineD3D)).is_none());
        let wine = super::super::wine::WineHost {
            version: "9.0".to_string(),
            system: Some("Linux".to_string()),
            layer: "Proton",
        };
        let row = system_item(Some(&wine), None).unwrap();
        assert_eq!(row.status, Status::Ok);
        assert!(
            row.detail.starts_with("Linux, Proton (Wine 9.0)."),
            "{}",
            row.detail
        );
        // [2026-11-01] The last game's graphics layer: WineD3D warns and says what to turn on.
        let slow = system_item(Some(&wine), Some(Renderer::WineD3D)).unwrap();
        assert_eq!(slow.status, Status::Warn);
        assert!(
            slow.detail.contains("WineD3D") && slow.detail.contains("DXVK"),
            "{}",
            slow.detail
        );
        let fast = system_item(Some(&wine), Some(Renderer::Other)).unwrap();
        assert_eq!(fast.status, Status::Ok);
        assert!(
            fast.detail.contains("did not use WineD3D"),
            "{}",
            fast.detail
        );
    }

    #[test]
    fn the_last_game_row_says_whether_the_runtime_ran() {
        assert!(last_game_item(None).is_none());
        assert_eq!(last_game_item(Some(true)).unwrap().status, Status::Ok);
        let missing = last_game_item(Some(false)).unwrap();
        assert_eq!(missing.status, Status::Problem);
        assert!(missing
            .detail
            .contains("without the Mystic Paradox runtime"));
    }

    #[test]
    fn a_round_trip_reads_as_its_latency() {
        assert_eq!(one_way_ms(Duration::from_millis(82)), 41);
        assert_eq!(one_way_ms(Duration::from_micros(83_400)), 42);
        assert_eq!(one_way_ms(Duration::from_micros(300)), 1, "never 0 ms");
        assert_eq!(latency_text(Duration::from_millis(82)), "Latency 41 ms.");
    }

    #[test]
    fn an_http_date_reads_as_unix_seconds() {
        assert_eq!(parse_http_date("Thu, 01 Jan 1970 00:00:00 GMT"), Some(0));
        assert_eq!(
            parse_http_date("Sat, 21 Nov 2026 17:10:05 GMT"),
            Some(1_795_281_005)
        );
        assert_eq!(parse_http_date("Sat, 21 Nov 2026 17:10:05 +0000"), None);
        assert_eq!(parse_http_date("garbage"), None);
    }

    #[test]
    fn the_clock_is_ok_within_a_minute_and_a_problem_past_five() {
        assert_eq!(clock_item(30).status, Status::Ok);
        assert_eq!(clock_item(-200).status, Status::Warn);
        let late = clock_item(-1800);
        assert_eq!(late.status, Status::Problem);
        assert!(
            late.detail.starts_with("30 minutes behind"),
            "{}",
            late.detail
        );
    }

    fn rules(values: &[&str]) -> Vec<FirewallRule> {
        values
            .iter()
            .filter_map(|value| parse_firewall_rule(value))
            .collect()
    }

    #[test]
    fn a_registry_rule_string_reads_as_a_rule_and_one_without_a_program_is_dropped() {
        let rule = parse_firewall_rule(
            "v2.33|Action=Block|Active=TRUE|Dir=In|Protocol=17|Profile=Public|App=C:\\Games\\Dauntless\\Dauntless-Win64-Shipping.exe|Name=Dauntless|Desc=|",
        )
        .expect("a rule with a program");
        assert_eq!(
            rule,
            FirewallRule {
                name: "Dauntless".to_string(),
                enabled: true,
                inbound: true,
                block: true,
                program: "C:\\Games\\Dauntless\\Dauntless-Win64-Shipping.exe".to_string(),
            }
        );
        let allow = parse_firewall_rule(
            "v2.31|Action=Allow|Active=FALSE|Dir=Out|App=%ProgramFiles%\\x.exe|Name=x|",
        )
        .unwrap();
        assert!(!allow.enabled && !allow.inbound && !allow.block);
        assert_eq!(
            parse_firewall_rule("v2.33|Action=Allow|Active=TRUE|Dir=In|Svc=Dnscache|Name=DNS|"),
            None
        );
        assert_eq!(parse_firewall_rule("garbage"), None);
    }

    #[test]
    fn firewall_block_rules_for_our_programs_are_problems_and_others_are_ignored() {
        let state = FirewallState {
            rules: rules(&[
                "v2.33|Action=Block|Active=TRUE|Dir=In|App=C:\\Games\\Dauntless\\Dauntless-Win64-Shipping.exe|Name=Dauntless|",
                "v2.33|Action=Block|Active=FALSE|Dir=Out|App=C:\\Games\\Dauntless\\Dauntless-Win64-Shipping.exe|Name=Old block|",
                "v2.33|Action=Block|Active=TRUE|Dir=Out|App=C:\\Other\\launcher.exe|Name=Other launcher|",
                "v2.33|Action=Allow|Active=TRUE|Dir=In|App=C:\\Users\\a\\AppData\\Local\\Mystic Paradox Launcher\\launcher.exe|Name=Mystic|",
            ]),
            off_profiles: vec!["Public"],
        };
        let report = firewall_item(Some(&state));
        assert_eq!(report.status, Status::Problem);
        assert!(
            report
                .detail
                .contains("Dauntless (Dauntless-Win64-Shipping.exe, incoming)"),
            "{}",
            report.detail
        );
        assert!(!report.detail.contains("Other launcher") && !report.detail.contains("Old block"));
        assert!(report.detail.contains("Firewall off for: Public."));
        let fine = FirewallState {
            rules: rules(&["v2.33|Action=Allow|Active=TRUE|Dir=In|App=C:\\Users\\a\\AppData\\Local\\Mystic Paradox Launcher\\launcher.exe|Name=Mystic|"]),
            off_profiles: vec![],
        };
        let fine = firewall_item(Some(&fine));
        assert_eq!(fine.status, Status::Ok);
        assert!(fine.detail.contains("1 allow rule"));
        // [2026-10-22] The launcher is Paradox.exe from 0.1.90.
        let renamed = FirewallState {
            rules: rules(&["v2.33|Action=Allow|Active=TRUE|Dir=In|App=C:\\Users\\a\\AppData\\Local\\Mystic Paradox Launcher\\Paradox.exe|Name=Mystic|"]),
            off_profiles: vec![],
        };
        let renamed = firewall_item(Some(&renamed));
        assert!(
            renamed.detail.contains("1 allow rule"),
            "{}",
            renamed.detail
        );
        assert_eq!(firewall_item(None).status, Status::Unknown);
    }

    #[cfg(windows)]
    #[test]
    fn this_pcs_firewall_rules_are_read_from_the_registry_without_administrator_rights() {
        let state = firewall_state().expect("the rule key is readable by every user");
        assert!(!state.rules.is_empty(), "Windows ships program rules");
    }

    #[test]
    fn missing_runtime_files_are_named() {
        let dir = std::env::temp_dir().join(format!("mp-connection-check-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("MysticParadox.dll"), b"x").unwrap();
        std::fs::write(dir.join("winmm.dll"), b"").unwrap();
        let report = files_item(Some(&dir));
        assert_eq!(report.status, Status::Problem);
        assert!(
            report
                .detail
                .starts_with("Missing: winmm.dll, ParadoxTransport.dll."),
            "{}",
            report.detail
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_log_text_has_one_line_per_check_and_the_file_stays_capped() {
        let report = ConnectionReport {
            checked_at: "2026-10-22T00:00:00.000Z".to_string(),
            items: vec![
                clock_item(5),
                item("relay", "Co-op relay", Status::Warn, "UDP"),
            ],
            latency_ms: Some(41),
            log_file: None,
        };
        let text = report_text(&report, "0.1.87");
        assert!(text
            .starts_with("=== Connection check 2026-10-22T00:00:00.000Z (launcher 0.1.87) ===\n"));
        assert!(
            text.contains("[OK] Windows clock: ") && text.ends_with("[WARN] Co-op relay: UDP\n")
        );
        let dir = std::env::temp_dir().join(format!("mp-connection-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join(CHECK_LOG);
        for _ in 0..4000 {
            append_capped(&path, &text).unwrap();
        }
        assert!(std::fs::metadata(&path).unwrap().len() <= CHECK_LOG_MAX + text.len() as u64);
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .starts_with("=== Connection check"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
