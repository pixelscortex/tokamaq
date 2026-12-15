use super::*;
use axum::{
    Router,
    http::StatusCode,
    routing::{get, post},
};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

#[tokio::test]
async fn lost_commit_and_failed_recheck_preserve_recovery_marker() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    fs::create_dir(root.join("plugins"))?;
    fs::write(root.join("members.json"), b"[]")?;
    let workspace = "123456abcdef";
    let head = Head {
        workspace: workspace.into(),
        version: 1,
        generation: "accepted".into(),
        previous: None,
        snapshot: "snapshot".into(),
        deltas: vec![],
        host: "host".into(),
    };
    let state =
        serde_json::json!({"workspace":workspace,"initialize":false,"head":head}).to_string();
    let offline = Arc::new(AtomicBool::new(true));
    let route = {
        let offline = offline.clone();
        get(move || async move {
            if offline.load(Ordering::SeqCst) {
                Err(StatusCode::SERVICE_UNAVAILABLE)
            } else {
                Ok(state)
            }
        })
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let broker = Broker::new(format!("http://{}", listener.local_addr()?), "test".into())?;
    let app = Router::new()
        .route("/backup/head", route)
        .route("/backup/commit", post(|| async { StatusCode::BAD_GATEWAY }));
    let task = tokio::spawn(async move { axum::serve(listener, app).await });
    let mut volume = Volume {
        root: root.to_path_buf(),
        workspace: workspace.into(),
        broker,
        head: None,
        uncertain: None,
        stamp: None,
        _lock: fs::File::create(root.join(".workspace.lock"))?,
    };
    assert!(volume.publish(head, host::stamp(root)?).await.is_err());
    assert!(volume.reconcile_pending().await.is_err());
    let marker =
        || -> Result<Marker> { Ok(serde_json::from_slice(&fs::read(root.join(MARKER))?)?) };
    assert_eq!(marker()?.pending.as_deref(), Some("accepted"));
    offline.store(false, Ordering::SeqCst);
    volume.reconcile_pending().await?;
    assert_eq!(marker()?.generation.as_deref(), Some("accepted"));
    assert!(marker()?.pending.is_none());
    task.abort();
    Ok(())
}
