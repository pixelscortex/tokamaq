//! Offline preflight. The exclusive SurrealKV lock prevents a live inspection.
use std::path::PathBuf;
use tokamaq_db::{Database, Storage};

fn main() -> anyhow::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let Some((cmd, path)) = args.next().zip(args.next()) else {
        anyhow::bail!("usage: tokamaq-publications status <stopped-store>");
    };
    let path = PathBuf::from(path);
    anyhow::ensure!(
        cmd == "status"
            && args.next().is_none()
            && path.is_dir()
            && path.read_dir()?.next().is_some(),
        "expected status and an existing nonempty store directory"
    );
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let mut db = Database::open(Storage::Disk(path)).await?;
            let mut tx = db.read_only().await?;
            let status = tx.publication_status().await?;
            tx.rollback().await?;
            db.close().await?;
            println!("{}", serde_json::to_string(&status)?);
            Ok(())
        })
}
