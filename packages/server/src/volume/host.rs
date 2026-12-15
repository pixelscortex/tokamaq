//! Only durable host state is included. Never archive telemetry, transient
//! installation staging, user files or raw SurrealKV files.
use super::{MAX_CLEAR, Result, ensure};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use std::{
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
    time::SystemTime,
};

const METADATA: [&str; 4] = [
    "members.json",
    "plugin-sources.json",
    "plugin-install-order.json",
    "plugin-machines.json",
];
#[derive(PartialEq, Eq)]
pub struct Stamp(Vec<(PathBuf, u64, SystemTime)>);

pub fn stamp(root: &Path) -> Result<Stamp> {
    ensure!(
        !root.join(".plugin-swap.json").try_exists()?,
        "plugin installation in progress"
    );
    let mut files = vec![];
    for name in METADATA {
        let path = Path::new(name);
        if root.join(name).try_exists()? {
            visit(root, path, &mut files)?;
        }
    }
    ensure!(
        files.iter().any(|(p, _, _)| p == Path::new("members.json")),
        "missing workspace identity"
    );
    visit(root, Path::new("plugins"), &mut files)?;
    files.sort();
    Ok(Stamp(files))
}

fn visit(root: &Path, rel: &Path, out: &mut Vec<(PathBuf, u64, SystemTime)>) -> Result<()> {
    let path = root.join(rel);
    let meta = fs::symlink_metadata(&path)?;
    if meta.is_dir() {
        for entry in fs::read_dir(path)? {
            let name = entry?.file_name();
            if rel == Path::new("plugins") && name.as_encoded_bytes().starts_with(b".") {
                continue;
            }
            visit(root, &rel.join(name), out)?;
        }
    } else {
        ensure!(meta.is_file(), "unsupported plugin archive entry");
        out.push((rel.to_owned(), meta.len(), meta.modified()?));
    }
    Ok(())
}

pub fn pack(root: &Path, stamp: &Stamp) -> Result<Vec<u8>> {
    let mut archive = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
    let mut size = 0u64;
    for (rel, len, _) in &stamp.0 {
        size = size.saturating_add(*len);
        ensure!(size <= MAX_CLEAR, "host archive is too large");
        let file = fs::File::open(root.join(rel))?;
        let mut header = tar::Header::new_gnu();
        header.set_size(*len);
        header.set_mode(0o600);
        header.set_cksum();
        archive.append_data(&mut header, rel, file)?;
    }
    Ok(archive.into_inner()?.finish()?)
}

pub fn unpack(root: &Path, bytes: &[u8]) -> Result<()> {
    fs::create_dir(root.join("plugins"))?;
    let mut archive = tar::Archive::new(GzDecoder::new(bytes).take(MAX_CLEAR + 8 * 1024 * 1024));
    let mut size = 0u64;
    for entry in archive.entries()? {
        let mut entry = entry?;
        let rel = entry.path()?.into_owned();
        size = size.saturating_add(entry.size());
        ensure!(
            size <= MAX_CLEAR
                && entry.header().entry_type().is_file()
                && rel.components().all(|c| matches!(c, Component::Normal(_)))
                && (rel.starts_with("plugins")
                    || METADATA.iter().any(|name| rel == Path::new(name))),
            "invalid backup archive entry"
        );
        let path = root.join(rel);
        fs::create_dir_all(path.parent().unwrap())?;
        let mut file = fs::File::create_new(path)?;
        std::io::copy(&mut entry, &mut file)?;
        file.sync_all()?;
    }
    stamp(root)?;
    Ok(())
}
