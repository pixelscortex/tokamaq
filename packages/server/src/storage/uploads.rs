use super::{FileRecord, Folder, Result, UploadRecord, now, unlink};
use sha2::{Digest, Sha256};
use std::{future::Future, io, path::Path};
use tokio::{
    fs::{self, File},
    io::AsyncReadExt,
};

const SNIFF_BYTES: usize = 8192;

pub(crate) fn declared_type(value: Option<&str>) -> Option<String> {
    value
        .and_then(|value| value.parse::<mime_guess::Mime>().ok())
        .map(|mime| mime.to_string())
}

pub(crate) async fn publish<F: Future<Output = Result<()>>>(
    folder: &Folder,
    part: &Path,
    file: FileRecord,
    finish: impl FnOnce(FileRecord) -> F,
) -> Result<()> {
    if let Some(broker) = folder.broker() {
        let id = file.id.clone();
        broker.upload_part(&file, part).await?;
        if let Err(error) = finish(file).await {
            if let Err(cleanup) = broker.delete_files(&[id]).await {
                eprintln!("Could not discard brokered storage file: {cleanup}");
            }
            return Err(error);
        }
        let _ = unlink(part).await;
        return Ok(());
    }
    let blob = folder.blob(&file.id);
    fs::rename(part, &blob).await?;
    if let Err(error) = finish(file).await {
        if let Err(cleanup) = unlink(&blob).await {
            eprintln!(
                "Could not discard storage file {}: {cleanup}",
                blob.display()
            );
        }
        return Err(error);
    }
    Ok(())
}

pub(crate) async fn inspect(record: &UploadRecord, part: &Path) -> io::Result<Option<FileRecord>> {
    let mut file = File::open(part).await?;
    let mut buffer = vec![0; 64 * 1024];
    let sniff = record.received.min(SNIFF_BYTES as u64) as usize;
    file.read_exact(&mut buffer[..sniff]).await?;
    let content_type = infer::get(&buffer[..sniff]).map_or_else(
        || {
            record
                .declared_type
                .clone()
                .unwrap_or_else(|| "application/octet-stream".into())
        },
        |sniffed| sniffed.mime_type().into(),
    );
    if !accepts(&record.rules.accept, &content_type) {
        return Ok(None);
    }

    // Read the entire part, including bytes written by previous requests or
    // server processes. Async reads yield between chunks.
    let mut hash = Sha256::new();
    hash.update(&buffer[..sniff]);
    loop {
        let len = file.read(&mut buffer).await?;
        if len == 0 {
            break;
        }
        hash.update(&buffer[..len]);
    }
    Ok(Some(FileRecord {
        id: record.id.clone(),
        plugin: record.rules.plugin.clone(),
        field: record.rules.field.clone(),
        path: record.rules.path.clone(),
        name: record.rules.name.clone(),
        content_type,
        size: record.received,
        sha256: format!("{:x}", hash.finalize()),
        created_at: now(),
    }))
}

fn accepts(patterns: &[String], content_type: &str) -> bool {
    let essence = content_type.split(';').next().unwrap_or(content_type);
    patterns.is_empty()
        || patterns.iter().any(|pattern| {
            pattern == "*/*"
                || essence.eq_ignore_ascii_case(pattern)
                || pattern.strip_suffix("/*").is_some_and(|kind| {
                    essence
                        .split_once('/')
                        .is_some_and(|(actual, _)| actual.eq_ignore_ascii_case(kind))
                })
        })
}
