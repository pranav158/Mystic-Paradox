// Copyright (C) 2026 MysticFox / Pranav Karande (pranav158/Mystic-Paradox)
// Licensed under the GNU Affero General Public License v3.0.
//
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms under AGPLv3 Section 7 apply. See ADDITIONAL_TERMS.md.

//! [2026-11-01] Feed downloads (the runtime and its extra files) that survive a slow link and a closed launcher. On 1 Nov a player at
//! ~50 KB/s started the 66.9 MB quest pak four times: the launcher held the download in memory, showed nothing while Play and Start
//! realm waited for it, and lost it when the player closed the launcher. A download now goes to
//! `%LOCALAPPDATA%\MysticParadox\Downloads\<sha256>.part` (named by the signed hash, so a part of another version is never continued),
//! continues with `Range: bytes=<have>-` (the backend's feed routes answer 206; a server that sends the whole file again starts the
//! part over), retries a transfer that stopped up to `ATTEMPTS` times, reports its progress (event `runtime-download-progress`) and
//! logs each step to `Logs\runtime-update.log`, which Upload logs sends.

use reqwest::{header, Client};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter};

use super::os_errors::explain;

/// The event Home and the Host realm page show a running download with.
pub const PROGRESS_EVENT: &str = "runtime-download-progress";
/// The launcher's update log (`Logs\`), sent by Upload logs.
pub const LOG_FILE: &str = "runtime-update.log";
const LOG_MAX: u64 = 512 * 1024;
const ATTEMPTS: u32 = 3;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);
const RETRY_PAUSE: Duration = Duration::from_secs(2);
/// A part no download asked for in a week is removed.
const PART_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// One file of the signed feed.
pub struct Download<'a> {
    pub name: &'a str,
    pub url: &'a str,
    pub token: Option<&'a str>,
    pub size: u64,
    /// The signed SHA-256, lower or upper case hex.
    pub sha256: &'a str,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub name: String,
    pub received: u64,
    pub total: u64,
    /// The bytes kept from an earlier attempt when this one started.
    pub resumed_from: u64,
    /// "downloading", "done" or "failed".
    pub state: &'static str,
    pub error: Option<String>,
}

/// What the server's answer means for a part holding `have` of `total` bytes.
#[derive(Debug, PartialEq, Eq)]
pub enum Answer {
    /// 206 from exactly `have`: append.
    Append,
    /// 200: the whole file; the part starts over.
    StartOver,
    /// 206 from another byte, or 416: the part is dropped and the next attempt starts from zero.
    Discard,
    /// Anything else: a refusal; trying again does not help.
    Refused,
}

/// Pure: the answer to a request for the bytes from `have` of a `total`-byte file.
pub fn answer(status: u16, content_range: Option<&str>, have: u64, total: u64) -> Answer {
    match status {
        200 => Answer::StartOver,
        206 => match content_range.and_then(parse_content_range) {
            Some((start, end, size)) if start == have && end + 1 == total && size == total => {
                Answer::Append
            }
            _ => Answer::Discard,
        },
        416 => Answer::Discard,
        _ => Answer::Refused,
    }
}

/// `bytes <start>-<end>/<size>` -> (start, end, size).
fn parse_content_range(value: &str) -> Option<(u64, u64, u64)> {
    let rest = value.trim().strip_prefix("bytes ")?;
    let (range, size) = rest.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    Some((
        start.trim().parse().ok()?,
        end.trim().parse().ok()?,
        size.trim().parse().ok()?,
    ))
}

/// Pure: "12.3 of 66.9 MB".
pub fn megabytes(received: u64, total: u64) -> String {
    let mb = |bytes: u64| bytes as f64 / (1024.0 * 1024.0);
    format!("{:.1} of {:.1} MB", mb(received), mb(total))
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn downloads_dir() -> PathBuf {
    std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("MysticParadox")
        .join("Downloads")
}

fn part_path(dir: &Path, sha256: &str) -> PathBuf {
    dir.join(format!("{}.part", sha256.to_ascii_lowercase()))
}

fn file_len(path: &Path) -> u64 {
    std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

/// Removes the parts of other downloads that nothing asked for in `PART_MAX_AGE`.
fn prune_old_parts(dir: &Path, keep: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| SystemTime::now().duration_since(modified).ok())
            .is_some_and(|age| age > PART_MAX_AGE);
        if old && path != keep && path.extension().is_some_and(|ext| ext == "part") {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// One line in the update log, with the time; past `LOG_MAX` the older half is dropped.
pub fn log(line: &str) {
    let Some(dir) = crate::launch::logs::logs_dir() else {
        return;
    };
    let path = dir.join(LOG_FILE);
    let _ = std::fs::create_dir_all(&dir);
    if file_len(&path) > LOG_MAX {
        if let Ok(old) = std::fs::read(&path) {
            let keep = &old[old.len() / 2..];
            let start = keep
                .iter()
                .position(|byte| *byte == b'\n')
                .map_or(0, |index| index + 1);
            let _ = std::fs::write(&path, &keep[start..]);
        }
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = writeln!(file, "[{}] {line}", crate::launch::logs::iso8601_now());
    }
}

fn emit(app: Option<&AppHandle>, progress: Progress) {
    if let Some(app) = app {
        let _ = app.emit(PROGRESS_EVENT, progress);
    }
}

enum Stop {
    /// The transfer stopped (no answer, a stall, a cut connection): the next attempt continues.
    Retry(String),
    /// A refusal or a local failure: trying again does not help.
    Fatal(String),
}

/// Downloads `item` into its part file, continuing what an earlier attempt or launcher run kept, and returns its bytes once their
/// size and SHA-256 match the signed values. The part stays until `finish` (the caller installs the bytes first).
pub async fn fetch(
    app: Option<&AppHandle>,
    client: &Client,
    item: &Download<'_>,
) -> Result<Vec<u8>, String> {
    if !is_sha256(item.sha256) {
        return Err(format!("{}: the update's hash is invalid.", item.name));
    }
    let dir = downloads_dir();
    std::fs::create_dir_all(&dir)
        .map_err(|error| explain("The update could not be downloaded", &error.to_string()))?;
    let part = part_path(&dir, item.sha256);
    prune_old_parts(&dir, &part);
    fetch_into(app, client, item, &part).await
}

async fn fetch_into(
    app: Option<&AppHandle>,
    client: &Client,
    item: &Download<'_>,
    part: &Path,
) -> Result<Vec<u8>, String> {
    let total = item.size;
    let started = Instant::now();
    let first = file_len(part).min(total);
    let mut last_error = String::new();
    for attempt in 1..=ATTEMPTS {
        let mut have = file_len(part);
        if have > total {
            let _ = std::fs::remove_file(part);
            have = 0;
        }
        if have < total {
            match transfer(app, client, item, part, have, attempt).await {
                Ok(()) => {}
                Err(Stop::Fatal(error)) => {
                    log(&format!("{}: stopped: {error}", item.name));
                    return Err(failed(app, item, part, error));
                }
                Err(Stop::Retry(error)) => {
                    log(&format!(
                        "{}: attempt {attempt}/{ATTEMPTS} stopped at {}: {error}",
                        item.name,
                        megabytes(file_len(part), total)
                    ));
                    last_error = error;
                    if attempt < ATTEMPTS {
                        pause(RETRY_PAUSE).await;
                    }
                    continue;
                }
            }
        }
        let bytes = std::fs::read(part).map_err(|error| {
            explain(
                "The downloaded update could not be read",
                &error.to_string(),
            )
        })?;
        let hash = Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        if bytes.len() as u64 == total && hash.eq_ignore_ascii_case(item.sha256) {
            let seconds = started.elapsed().as_secs_f64().max(0.001);
            log(&format!(
                "{}: complete, {} in {:.0} s ({:.0} KB/s{})",
                item.name,
                megabytes(total, total),
                seconds,
                (total - first) as f64 / 1024.0 / seconds,
                if first > 0 {
                    format!("; continued from {}", megabytes(first, total))
                } else {
                    String::new()
                }
            ));
            emit(
                app,
                Progress {
                    name: item.name.to_string(),
                    received: total,
                    total,
                    resumed_from: first,
                    state: "done",
                    error: None,
                },
            );
            return Ok(bytes);
        }
        let _ = std::fs::remove_file(part);
        last_error = "the downloaded file did not match the signed hash".to_string();
        log(&format!(
            "{}: {last_error}; discarded, starting over",
            item.name
        ));
    }
    Err(failed(app, item, part, last_error))
}

/// The player's sentence for a download that did not finish, after the progress event that says so.
fn failed(app: Option<&AppHandle>, item: &Download<'_>, part: &Path, error: String) -> String {
    let kept = file_len(part).min(item.size);
    emit(
        app,
        Progress {
            name: item.name.to_string(),
            received: kept,
            total: item.size,
            resumed_from: kept,
            state: "failed",
            error: Some(error),
        },
    );
    if kept > 0 {
        // [2026-11-01] No file names on screen (the update log keeps them).
        format!(
            "The update download stopped at {}. Press Play or Start realm again to continue from there; check your connection \
             if it keeps stopping.",
            megabytes(kept, item.size)
        )
    } else {
        "Runtime download failed. Check your connection.".to_string()
    }
}

/// The part is installed: it is no longer needed.
pub fn finish(sha256: &str) {
    if is_sha256(sha256) {
        let _ = std::fs::remove_file(part_path(&downloads_dir(), sha256));
    }
}

async fn pause(duration: Duration) {
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(duration)).await;
}

async fn transfer(
    app: Option<&AppHandle>,
    client: &Client,
    item: &Download<'_>,
    part: &Path,
    have: u64,
    attempt: u32,
) -> Result<(), Stop> {
    let total = item.size;
    let mut request = client.get(item.url);
    if let Some(token) = item.token {
        request = request.bearer_auth(token);
    }
    if have > 0 {
        request = request.header(header::RANGE, format!("bytes={have}-"));
    }
    log(&format!(
        "{}: attempt {attempt}/{ATTEMPTS}, {} ({})",
        item.name,
        megabytes(have, total),
        if have > 0 {
            "continuing"
        } else {
            "from the start"
        }
    ));
    let mut response = request
        .send()
        .await
        .map_err(|error| Stop::Retry(format!("no answer ({error})")))?;
    let status = response.status();
    let content_range = response
        .headers()
        .get(header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let start = match answer(status.as_u16(), content_range.as_deref(), have, total) {
        Answer::Append => have,
        Answer::StartOver => {
            if have > 0 {
                log(&format!(
                    "{}: the server sent the whole file again; starting over",
                    item.name
                ));
            }
            0
        }
        Answer::Discard => {
            let _ = std::fs::remove_file(part);
            return Err(Stop::Retry(format!(
                "the server could not continue at byte {have} (status {status})"
            )));
        }
        Answer::Refused if status.is_server_error() => {
            return Err(Stop::Retry(format!("the server answered {status}")));
        }
        Answer::Refused => {
            return Err(Stop::Fatal(format!("the server refused it ({status})")));
        }
    };
    let opened = if start == 0 {
        std::fs::File::create(part)
    } else {
        std::fs::OpenOptions::new().append(true).open(part)
    };
    let mut file = opened.map_err(|error| {
        Stop::Fatal(explain("The update could not be saved", &error.to_string()))
    })?;
    let mut received = start;
    let progress = |received: u64| Progress {
        name: item.name.to_string(),
        received,
        total,
        resumed_from: start,
        state: "downloading",
        error: None,
    };
    emit(app, progress(received));
    let mut last_emit = Instant::now();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if received + chunk.len() as u64 > total {
                    drop(file);
                    let _ = std::fs::remove_file(part);
                    return Err(Stop::Retry(
                        "the server sent more than the file's size".to_string(),
                    ));
                }
                file.write_all(&chunk).map_err(|error| {
                    Stop::Fatal(explain("The update could not be saved", &error.to_string()))
                })?;
                received += chunk.len() as u64;
                if last_emit.elapsed() >= PROGRESS_INTERVAL {
                    emit(app, progress(received));
                    last_emit = Instant::now();
                }
            }
            Ok(None) => break,
            Err(error) => {
                let _ = file.flush();
                return Err(Stop::Retry(format!("the transfer stopped ({error})")));
            }
        }
    }
    file.flush().map_err(|error| {
        Stop::Fatal(explain("The update could not be saved", &error.to_string()))
    })?;
    emit(app, progress(received));
    if received < total {
        return Err(Stop::Retry(format!(
            "the answer ended early, at {}",
            megabytes(received, total)
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::net::TcpListener;

    #[test]
    fn the_answer_decides_append_start_over_or_drop() {
        assert_eq!(
            answer(206, Some("bytes 1000-4095/4096"), 1000, 4096),
            Answer::Append
        );
        assert_eq!(answer(200, None, 1000, 4096), Answer::StartOver);
        assert_eq!(
            answer(206, Some("bytes 0-4095/4096"), 1000, 4096),
            Answer::Discard,
            "a range from another byte"
        );
        assert_eq!(
            answer(206, Some("bytes 1000-4095/9999"), 1000, 4096),
            Answer::Discard,
            "another file's size"
        );
        assert_eq!(answer(206, None, 1000, 4096), Answer::Discard);
        assert_eq!(answer(416, None, 4096, 4096), Answer::Discard);
        assert_eq!(answer(404, None, 0, 4096), Answer::Refused);
        assert_eq!(answer(429, None, 0, 4096), Answer::Refused);
    }

    #[test]
    fn sizes_read_as_megabytes() {
        assert_eq!(megabytes(12_926_521, 66_853_101), "12.3 of 63.8 MB");
        assert_eq!(megabytes(0, 1024 * 1024), "0.0 of 1.0 MB");
    }

    /// A one-request HTTP server on loopback: `respond` gets the request's Range header and returns the raw answer.
    fn serve(
        respond: impl Fn(Option<String>) -> Vec<u8> + Send + 'static,
        requests: usize,
    ) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming().take(requests) {
                let mut stream = stream.unwrap();
                let mut request = Vec::new();
                let mut buffer = [0u8; 1024];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    let read = stream.read(&mut buffer).unwrap();
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                }
                let text = String::from_utf8_lossy(&request).to_string();
                let range = text
                    .lines()
                    .find_map(|line| {
                        line.strip_prefix("range: ")
                            .or(line.strip_prefix("Range: "))
                    })
                    .map(str::to_string);
                let _ = stream.write_all(&respond(range));
            }
        });
        format!("http://{address}/file")
    }

    fn body(status: &str, headers: &str, bytes: &[u8]) -> Vec<u8> {
        let mut answer = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\n{headers}Connection: close\r\n\r\n",
            bytes.len()
        )
        .into_bytes();
        answer.extend_from_slice(bytes);
        answer
    }

    fn test_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("download-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn hex(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    #[test]
    fn a_part_from_an_earlier_run_is_continued_with_a_range_and_the_whole_file_comes_back() {
        let file: Vec<u8> = (0..50_000u32).map(|index| (index % 251) as u8).collect();
        let sha = hex(&file);
        let dir = test_dir("resume");
        let part = part_path(&dir, &sha);
        std::fs::write(&part, &file[..20_000]).unwrap();
        let served = file.clone();
        let url = serve(
            move |range| {
                assert_eq!(range.as_deref(), Some("bytes=20000-"));
                body(
                    "206 Partial Content",
                    "Content-Range: bytes 20000-49999/50000\r\n",
                    &served[20_000..],
                )
            },
            1,
        );
        let item = Download {
            name: "MysticParadoxQuests_P.pak",
            url: &url,
            token: None,
            size: file.len() as u64,
            sha256: &sha,
        };
        let bytes =
            tauri::async_runtime::block_on(fetch_into(None, &Client::new(), &item, &part)).unwrap();
        assert_eq!(bytes, file);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_server_without_ranges_sends_the_whole_file_and_the_part_starts_over() {
        let file: Vec<u8> = (0..30_000u32).map(|index| (index % 13) as u8).collect();
        let sha = hex(&file);
        let dir = test_dir("whole");
        let part = part_path(&dir, &sha);
        std::fs::write(&part, vec![9u8; 10_000]).unwrap();
        let served = file.clone();
        let url = serve(move |_| body("200 OK", "", &served), 1);
        let item = Download {
            name: "x.pak",
            url: &url,
            token: None,
            size: file.len() as u64,
            sha256: &sha,
        };
        let bytes =
            tauri::async_runtime::block_on(fetch_into(None, &Client::new(), &item, &part)).unwrap();
        assert_eq!(bytes, file, "the old part's wrong bytes are gone");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_cut_answer_is_continued_in_the_next_attempt_and_a_refusal_stops_at_once() {
        let file: Vec<u8> = (0..40_000u32).map(|index| (index % 7) as u8).collect();
        let sha = hex(&file);
        let dir = test_dir("cut");
        let part = part_path(&dir, &sha);
        let served = file.clone();
        // First answer promises the whole file but ends after 15 000 bytes; the second continues from there.
        let url = serve(
            move |range| match range {
                None => {
                    let mut answer = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        served.len()
                    )
                    .into_bytes();
                    answer.extend_from_slice(&served[..15_000]);
                    answer
                }
                Some(range) => {
                    assert_eq!(range, "bytes=15000-");
                    body(
                        "206 Partial Content",
                        "Content-Range: bytes 15000-39999/40000\r\n",
                        &served[15_000..],
                    )
                }
            },
            2,
        );
        let item = Download {
            name: "x.pak",
            url: &url,
            token: None,
            size: file.len() as u64,
            sha256: &sha,
        };
        let bytes =
            tauri::async_runtime::block_on(fetch_into(None, &Client::new(), &item, &part)).unwrap();
        assert_eq!(bytes, file);

        let refused = serve(move |_| body("404 Not Found", "", b"no"), 1);
        let item = Download {
            name: "y.pak",
            url: &refused,
            token: None,
            size: 10,
            sha256: &"ab".repeat(32),
        };
        let error = tauri::async_runtime::block_on(fetch_into(
            None,
            &Client::new(),
            &item,
            &part_path(&dir, &"ab".repeat(32)),
        ))
        .unwrap_err();
        assert_eq!(error, "Runtime download failed. Check your connection.");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_a_signed_hash_names_a_part() {
        assert!(is_sha256(&"a".repeat(64)));
        assert!(!is_sha256("../../x"));
        assert!(!is_sha256(&"g".repeat(64)));
        assert_eq!(
            part_path(Path::new("D"), &"AB".repeat(32)),
            Path::new("D").join(format!("{}.part", "ab".repeat(32)))
        );
    }
}
