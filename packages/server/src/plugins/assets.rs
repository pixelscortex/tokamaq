use super::*;

/// Verified private spool file: disk usage follows the installation, while each
/// transfer reads a bounded chunk. Never reopen mutable build output on requests.
pub struct Asset {
    path: Arc<tempfile::TempPath>,
    source: SourceStamp,
    pub len: u64,
}

/// Reuse a verified immutable snapshot only while file identity and change
/// metadata match. In-place writes and atomic replacements invalidate the stamp.
#[derive(PartialEq, Eq)]
struct SourceStamp {
    path: PathBuf,
    len: u64,
    modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

impl SourceStamp {
    fn read(path: &Path, file: &File) -> Result<Self, Error> {
        let metadata = file.metadata().map_err(|e| invalid(e.to_string()))?;

        Ok(Self {
            path: path.to_owned(),
            len: metadata.len(),
            modified: metadata.modified().ok(),
            #[cfg(unix)]
            identity: {
                use std::os::unix::fs::MetadataExt;
                (
                    metadata.dev(),
                    metadata.ino(),
                    metadata.ctime(),
                    metadata.ctime_nsec(),
                )
            },
        })
    }
}

impl Asset {
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub fn read(&self, offset: u64, maximum: usize) -> Result<Vec<u8>, Error> {
        if offset > self.len {
            return Err(invalid("Invalid asset offset"));
        }

        let count = (self.len - offset).min(maximum as u64) as usize;

        let mut bytes = vec![0; count];

        let mut file = File::open(&*self.path).map_err(|e| invalid(e.to_string()))?;
        file.seek(SeekFrom::Start(offset))
            .map_err(|e| invalid(e.to_string()))?;
        file.read_exact(&mut bytes)
            .map_err(|e| invalid(e.to_string()))?;

        Ok(bytes)
    }

    pub fn page(&self, offset: u64) -> Result<Value, Error> {
        let bytes = self.read(offset, 8192)?;

        let text = match std::str::from_utf8(&bytes) {
            Ok(text) => text,
            Err(error)
                if error.error_len().is_none() && offset + (bytes.len() as u64) < self.len =>
            {
                std::str::from_utf8(&bytes[..error.valid_up_to()])
                    .map_err(|e| invalid(e.to_string()))?
            }

            Err(_) => {
                return Err(invalid(
                    "Invalid asset offset or plugin UI asset is not UTF-8",
                ));
            }
        };

        let next = offset + text.len() as u64;

        Ok(json!({"text":text,"next":next,"done":next == self.len}))
    }

    fn check_backend_size(name: &str, len: u64) -> Result<(), Error> {
        // QuickJS compiles a complete module, and sourcemap builds a complete
        // index. Neither API accepts incremental input, so these cannot page.
        // UI and all other files use the disk spool without a file-size limit.
        const BACKEND_BYTES: u64 = 512 * 1024 * 1024;

        if len > BACKEND_BYTES {
            return Err(invalid(format!(
                "Backend code/source map {name} exceeds 512 MiB; QuickJS and the source-map index require whole-module memory. Split the backend into plugins."
            )));
        }

        Ok(())
    }

    pub(super) fn backend_text(&self, name: &str) -> Result<String, Error> {
        Self::check_backend_size(name, self.len)?;
        String::from_utf8(self.read(0, self.len as usize)?).map_err(|e| invalid(e.to_string()))
    }
}

const LOCAL_FILE_BYTES: u64 = 64 * 1024 * 1024;
const LOCAL_BUILD_BYTES: u64 = 256 * 1024 * 1024;

pub(super) struct LocalAssetBudget(u64);

impl Default for LocalAssetBudget {
    fn default() -> Self {
        Self(LOCAL_BUILD_BYTES)
    }
}

impl LocalAssetBudget {
    fn check(&self, name: &str, file_bytes: u64, read: u64) -> Result<(), Error> {
        if file_bytes > LOCAL_FILE_BYTES {
            return Err(invalid(format!("Local artifact {name} exceeds 64 MiB")));
        }
        if read > self.0 {
            return Err(invalid("Local artifact assets exceed 256 MiB in total"));
        }
        Ok(())
    }
}

pub(super) fn open_local_asset(root: &Path, path: &Path) -> Result<File, Error> {
    let save = |error: std::io::Error| invalid(format!("Read {}: {error}", path.display()));
    let not_regular = || {
        invalid(format!(
            "Artifact {} must be a regular file",
            path.display()
        ))
    };
    if !path.symlink_metadata().map_err(save)?.is_file() {
        return Err(not_regular());
    }
    let file = open_resolved_local_path(root, path).map_err(save)?;
    if !file.metadata().map_err(save)?.is_file() {
        return Err(not_regular());
    }
    Ok(file)
}

#[cfg(unix)]
fn open_resolved_local_path(root: &Path, path: &Path) -> std::io::Result<File> {
    use std::{
        ffi::CString,
        io,
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::{ffi::OsStrExt, fs::OpenOptionsExt},
        },
    };

    let escape = || io::Error::other("Artifact path escapes its directory");
    let relative = path.strip_prefix(root).map_err(|_| escape())?;
    let mut current = File::options()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(root)?;
    let mut parts = relative.components().peekable();
    while let Some(std::path::Component::Normal(part)) = parts.next() {
        let name = CString::new(part.as_bytes())?;
        let flags = libc::O_RDONLY
            | libc::O_CLOEXEC
            | libc::O_NOFOLLOW
            | if parts.peek().is_some() {
                libc::O_DIRECTORY
            } else {
                libc::O_NONBLOCK
            };
        // Open relative to a pinned directory so a concurrent rename cannot
        // redirect the resolved path outside the build. NONBLOCK handles FIFOs.
        // SAFETY: name is NUL-terminated, current stays open, and no mode is required.
        let fd = unsafe { libc::openat(current.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a new descriptor owned by this call.
        current = unsafe { File::from_raw_fd(fd) };
        if parts.peek().is_none() {
            return Ok(current);
        }
    }
    Err(escape())
}

#[cfg(not(unix))]
fn open_resolved_local_path(_root: &Path, path: &Path) -> std::io::Result<File> {
    let mut options = File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options.open(path)
}

pub(super) fn asset(
    root: &Path,
    name: &str,
    hashes: &BTreeMap<String, String>,
    previous: Option<&Artifact>,
    whole_backend: bool,
    mut budget: Option<&mut LocalAssetBudget>,
) -> Result<Arc<Asset>, Error> {
    let path = artifact_path(root, name)?;

    let expected = hashes
        .get(name)
        .ok_or_else(|| invalid(format!("Artifact has no hash for {name}; rebuild it")))?;

    let reusable = previous
        .filter(|p| p.manifest.hashes.get(name) == Some(expected))
        .and_then(|p| p.assets.get(name));

    let mut source = if budget.is_some() {
        open_local_asset(root, &path)?
    } else {
        File::open(&path).map_err(|e| invalid(format!("Read {}: {e}", path.display())))?
    };

    let stamp = SourceStamp::read(&path, &source)?;

    if let Some(budget) = &budget {
        budget.check(name, stamp.len, stamp.len)?;
    }
    if whole_backend {
        Asset::check_backend_size(name, stamp.len)?;
    }
    // Only Unix supplies stable file identity AND change time through std.
    // Other platforms conservatively rehash rather than trusting a restorable
    // modification timestamp. Missing timestamps also disable this fast path.
    #[cfg(unix)]
    if let Some(previous) = reusable
        && stamp.modified.is_some()
        && previous.source == stamp
    {
        if let Some(budget) = &mut budget {
            budget.0 -= stamp.len;
        }
        return Ok(previous.clone());
    }

    let mut snapshot = if reusable.is_none() {
        Some(
            tempfile::Builder::new()
                .suffix(".mjs")
                .tempfile()
                .map_err(|e| invalid(e.to_string()))?,
        )
    } else {
        None
    };

    let (len, hash) = hash_and_spool(&mut source, snapshot.as_mut(), name, whole_backend, budget)?;

    if SourceStamp::read(&path, &source)? != stamp {
        return Err(invalid(format!(
            "Artifact changed while reading {name}; reload the complete build"
        )));
    }

    if format!("{:x}", hash.finalize()) != *expected {
        return Err(invalid(format!(
            "Artifact hash mismatch for {name}; build/reload the complete artifact"
        )));
    }

    Ok(match reusable {
        Some(asset) => Arc::new(Asset {
            path: asset.path.clone(),
            source: stamp,
            len,
        }),
        None => Arc::new(Asset {
            path: Arc::new(snapshot.expect("new snapshot").into_temp_path()),
            source: stamp,
            len,
        }),
    })
}

fn hash_and_spool(
    source: &mut File,
    mut snapshot: Option<&mut tempfile::NamedTempFile>,
    name: &str,
    whole_backend: bool,
    mut budget: Option<&mut LocalAssetBudget>,
) -> Result<(u64, Sha256), Error> {
    let mut hash = Sha256::new();

    let mut len = 0;
    let mut buffer = [0u8; 64 * 1024];

    loop {
        let limit = budget.as_ref().map_or(buffer.len(), |budget| {
            (LOCAL_FILE_BYTES.saturating_sub(len).min(budget.0) + 1).min(buffer.len() as u64)
                as usize
        });
        let count = source
            .read(&mut buffer[..limit])
            .map_err(|e| invalid(e.to_string()))?;

        if count == 0 {
            break;
        }

        if let Some(budget) = &mut budget {
            budget.check(name, len + count as u64, count as u64)?;
            budget.0 -= count as u64;
        }
        if whole_backend {
            Asset::check_backend_size(name, len + count as u64)?;
        }
        hash.update(&buffer[..count]);

        if let Some(file) = &mut snapshot {
            file.write_all(&buffer[..count])
                .map_err(|e| invalid(e.to_string()))?;
        }
        len += count as u64;
    }

    Ok((len, hash))
}

fn artifact_path(root: &Path, name: &str) -> Result<PathBuf, Error> {
    let requested = root.join(relative_asset_path(name)?);
    let path = requested
        .canonicalize()
        .map_err(|e| invalid(format!("Read {}: {e}", requested.display())))?;

    if !path.starts_with(root) {
        return Err(invalid("Artifact symlink escapes its directory"));
    }

    Ok(path)
}

pub(super) fn relative_asset_path(name: &str) -> Result<&Path, Error> {
    let path = Path::new(name);
    if path.is_absolute()
        || path
            .components()
            .any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return Err(invalid("Artifact paths must stay inside their directory"));
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_asset_reads_share_an_aggregate_budget() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().canonicalize().unwrap();
        let bytes = b"abc";
        let hash = format!("{:x}", Sha256::digest(bytes));
        let hashes = BTreeMap::from([("one".into(), hash.clone()), ("two".into(), hash)]);
        std::fs::write(directory.join("one"), bytes).unwrap();
        std::fs::write(directory.join("two"), bytes).unwrap();
        let mut budget = LocalAssetBudget(5);
        assert!(asset(&directory, "one", &hashes, None, false, Some(&mut budget)).is_ok());
        let result = asset(&directory, "two", &hashes, None, false, Some(&mut budget));
        assert!(matches!(result, Err(error) if error.to_string().contains("in total")));
    }
}
