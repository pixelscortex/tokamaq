use crate::TelemetryEvent;
use chrono::DateTime;
use serde::Serialize;
use std::{
    fs::{self, File},
    io::{self, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        OnceLock,
        mpsc::{self, SyncSender},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub const EXPORT_BYTES: usize = 5 * 1024 * 1024;
const ROTATE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_BYTES: u64 = 50 * 1024 * 1024;
const MAX_AGE: Duration = Duration::from_secs(24 * 3600);

enum Message {
    Line(u64, String),
    Flush(mpsc::Sender<()>),
}

static SINK: OnceLock<(PathBuf, SyncSender<Message>)> = OnceLock::new();

/// The first directory wins, so an explicit environment override takes precedence.
pub fn set_dir(dir: PathBuf) {
    SINK.get_or_init(|| {
        let (tx, rx) = mpsc::sync_channel(1024);
        let path = dir.clone();
        let _ = std::thread::Builder::new()
            .name("telemetry".into())
            .spawn(move || write_loop(&path, rx));
        (dir, tx)
    });
}

fn write_loop(dir: &Path, rx: mpsc::Receiver<Message>) {
    let _ = fs::create_dir_all(dir);
    let mut total = cleanup(dir);
    let mut active = None;
    for message in rx {
        match message {
            Message::Line(ms, line) => {
                if append(dir, &mut active, &mut total, ms, &line).is_err() {
                    active = None;
                }
            }
            Message::Flush(done) => {
                let _ = done.send(());
            }
        }
    }
}

pub(crate) fn push(event: &TelemetryEvent) {
    if let Some((_, tx)) = SINK.get()
        && let Ok(mut line) = serde_json::to_string(event)
    {
        line.push('\n');
        // Drop disk copies under backpressure; the ring still records the event.
        let _ = tx.try_send(Message::Line(event.timestamp_ms, line));
    }
}

// File writes are unbuffered. Wait only at export/shutdown for queued lines.
pub(crate) fn flush() {
    if let Some((_, tx)) = SINK.get() {
        let (done, rx) = mpsc::channel();
        if tx.try_send(Message::Flush(done)).is_ok() {
            let _ = rx.recv_timeout(Duration::from_secs(1));
        }
    }
}

struct Active {
    hour: u64,
    path: PathBuf,
    file: File,
    size: u64,
}

fn append(
    dir: &Path,
    active: &mut Option<Active>,
    total: &mut u64,
    ms: u64,
    line: &str,
) -> io::Result<()> {
    let hour = ms / 3_600_000;
    if active.as_ref().is_some_and(|current| current.hour != hour) {
        *active = None;
        *total = cleanup(dir);
    }
    if active.is_none() {
        let date = DateTime::from_timestamp_millis(ms as i64).ok_or(io::ErrorKind::InvalidInput)?;
        let path = dir.join(date.format("%Y-%m-%d-%H.jsonl").to_string());
        let mut options = File::options();
        options.create(true).append(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let file = options.open(&path)?;
        let size = file.metadata()?.len();
        *active = Some(Active {
            hour,
            path,
            file,
            size,
        });
    }
    let Some(current) = active else {
        return Ok(());
    };
    current.file.write_all(line.as_bytes())?;
    current.size += line.len() as u64;
    *total += line.len() as u64;
    if current.size >= ROTATE_BYTES {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        fs::rename(
            &current.path,
            current.path.with_extension(format!("{stamp}.jsonl")),
        )?;
        *active = None;
        *total = cleanup(dir);
    } else if *total > MAX_BYTES {
        *total = cleanup(dir);
    }
    Ok(())
}

fn files(dir: &Path) -> Vec<(SystemTime, PathBuf, u64)> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let meta = entry.metadata().ok()?;
            if !meta.is_file() || path.extension()? != "jsonl" {
                return None;
            }
            Some((meta.modified().ok()?, path, meta.len()))
        })
        .collect();
    files.sort_unstable();
    files
}

fn cleanup(dir: &Path) -> u64 {
    let files = files(dir);
    let mut total: u64 = files.iter().map(|(_, _, size)| size).sum();
    for (modified, path, size) in files {
        if total <= MAX_BYTES && modified.elapsed().unwrap_or_default() <= MAX_AGE {
            break;
        }
        if fs::remove_file(path).is_ok() {
            total -= size;
        }
    }
    total
}

/// Return the newest complete records in chronological order.
pub fn export_jsonl(max_bytes: usize) -> Vec<u8> {
    let Some((dir, _)) = SINK.get() else {
        return crate::ring::export(max_bytes);
    };
    flush();
    let mut remaining = max_bytes;
    let mut chunks = Vec::new();
    for (_, path, size) in files(dir).into_iter().rev() {
        let start = size.saturating_sub(remaining as u64);
        if let Ok(chunk) = tail(&path, start, size) {
            remaining -= chunk.len();
            chunks.push(chunk);
        }
        if start > 0 || remaining == 0 {
            break;
        }
    }
    chunks.reverse();
    chunks.concat()
}

fn tail(path: &Path, start: u64, size: u64) -> io::Result<Vec<u8>> {
    let mut file = File::open(path)?;
    // Include the preceding byte so an exact line boundary keeps the first row.
    let offset = start.saturating_sub(1);
    file.seek(SeekFrom::Start(offset))?;
    let mut bytes = Vec::new();
    file.take(size - offset).read_to_end(&mut bytes)?;
    bytes.truncate(bytes.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1));
    if start > 0
        && let Some(i) = bytes.iter().position(|b| *b == b'\n')
    {
        bytes.drain(..=i);
    }
    Ok(bytes)
}

/// Serialize a bounded tail of buffered events, preserving whole lines.
pub fn recent_jsonl<T: Serialize>(
    events: &std::collections::VecDeque<T>,
    mut budget: usize,
) -> Vec<u8> {
    let mut lines = Vec::new();
    for event in events.iter().rev() {
        let Ok(mut line) = serde_json::to_vec(event) else {
            continue;
        };
        line.push(b'\n');
        if line.len() > budget {
            break;
        }
        budget -= line.len();
        lines.push(line);
    }
    lines.reverse();
    lines.concat()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracing_subscriber::layer::SubscriberExt;

    #[test]
    fn exports_redacted_whole_lines_from_ring_then_disk() {
        let dir = tempfile::tempdir().unwrap();
        crate::ring::init_ring("test");
        let subscriber = tracing_subscriber::registry().with(crate::ring::RingLayer);
        tracing::subscriber::with_default(subscriber, || {
            tracing::info!(target: "server", "ring only");
            let ring = export_jsonl(EXPORT_BYTES);
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&ring).unwrap()["message"],
                "ring only"
            );
            set_dir(dir.path().to_owned());
            tracing::info!(target: "server", authorization = "private", "first\nline");
            tracing::info!(target: "server", token = "private", "last");
        });
        let bytes = export_jsonl(EXPORT_BYTES);
        let text = std::str::from_utf8(&bytes).unwrap();
        assert!(text.ends_with('\n'));
        assert!(!text.contains("private"));
        let rows: Vec<serde_json::Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["fields"]["authorization"], "[redacted]");
        assert_eq!(rows[1]["fields"]["token"], "[redacted]");
        let last = &bytes[text.find('\n').unwrap() + 1..];
        assert_eq!(export_jsonl(last.len()), last);
        assert!(export_jsonl(last.len() - 1).is_empty());
        #[cfg(unix)]
        for (_, path, _) in files(dir.path()) {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn cleanup_removes_stale_then_oldest_over_budget() {
        let dir = tempfile::tempdir().unwrap();
        let create = |name: &str, age, size| {
            let path = dir.path().join(name);
            let file = File::create(&path).unwrap();
            file.set_len(size).unwrap();
            file.set_modified(SystemTime::now() - age).unwrap();
            path
        };
        let stale = create("stale.jsonl", MAX_AGE + Duration::from_secs(60), 1);
        let other = create("ignore.txt", MAX_AGE + Duration::from_secs(60), 1);
        assert_eq!(cleanup(dir.path()), 0);
        assert!(!stale.exists() && other.exists());
        let old = create("old.jsonl", Duration::from_secs(60), 1);
        let recent = create("recent.jsonl", Duration::ZERO, MAX_BYTES);
        assert_eq!(cleanup(dir.path()), MAX_BYTES);
        assert!(!old.exists() && recent.exists());
    }

    #[test]
    fn rotates_within_hour_and_at_utc_boundary() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("1970-01-01-00.jsonl");
        File::create(&path)
            .unwrap()
            .set_len(ROTATE_BYTES - 3)
            .unwrap();
        let mut active = None;
        let mut total = cleanup(dir.path());
        for ms in [0, 1, 3_600_000] {
            append(dir.path(), &mut active, &mut total, ms, "{}\n").unwrap();
        }
        assert_eq!(files(dir.path()).len(), 3);
        assert_eq!(fs::read(path).unwrap(), b"{}\n");
        assert_eq!(
            fs::read(dir.path().join("1970-01-01-01.jsonl")).unwrap(),
            b"{}\n"
        );
    }
}
