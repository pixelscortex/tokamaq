//! Offline one-way import. The control plane must first fence the source and
//! enable a new broker token in provisioning state, with no route or Machine.
use super::{Broker, Head, Images, Result, compress, ensure, hash, host};
use crate::{
    data::{Database, Id, RemoteConfig, RemoteSync, Storage, Table},
    plugins::{cloud_sync, install},
    storage::StorageBroker,
};
use anyhow::Context;
use serde_json::{Value, json};
use std::fs;

fn rows(value: &Value) -> Result<Images> {
    let mut images = Images::default();
    for row in value.as_array().context("missing document list")? {
        let table = Table::new(row["table"].as_str().context("missing table")?)?;
        let key = row["key"].as_str().context("missing ID")?;
        let id = Id::new(table, key)?.to_string();
        let created = row["creation_time"]
            .as_i64()
            .context("invalid creation time")?;
        let mut fields = row["fields"]
            .as_object()
            .context("invalid document")?
            .clone();
        ensure!(
            fields.insert("_id".into(), json!(&id)).is_none()
                && fields
                    .insert("_creationTime".into(), json!(created))
                    .is_none(),
            "reserved field in source"
        );
        ensure!(
            images.0.insert(id, Some(Value::Object(fields))).is_none(),
            "duplicate document ID"
        );
    }
    Ok(images)
}

fn validate_members(members: &Value) -> Result<usize> {
    let identities: Vec<crate::identity::Member> =
        serde_json::from_value(members.clone()).context("invalid source identity")?;
    let ids = identities
        .iter()
        .map(|member| &member.user.id)
        .collect::<std::collections::BTreeSet<_>>();
    ensure!(
        ids.len() == identities.len()
            && identities.iter().any(|member| {
                member.user.id == "owner" && member.user.role == crate::identity::Role::Owner
            }),
        "missing or ambiguous source identity"
    );
    Ok(identities.len())
}

pub async fn stage_earth(workspace: String) -> Result<()> {
    let source = RemoteConfig::from_env()?.context("missing source credentials")?;
    ensure!(
        workspace.len() == 12
            && workspace.bytes().all(|b| b.is_ascii_hexdigit())
            && source.database == format!("ws_{workspace}"),
        "source workspace mismatch"
    );
    let broker = Broker::new(
        std::env::var("TOKAMAQ_STORAGE_BROKER_URL")?,
        std::env::var("TOKAMAQ_STORAGE_BROKER_TOKEN")?,
    )?;
    let state = broker.state().await?;
    ensure!(
        state.initialize && state.workspace == workspace && state.head.is_none(),
        "destination is not empty and fenced"
    );
    let source = RemoteSync::connect_for_export(source).await?;
    let documents = source
        .query(
            "SELECT table, key, creation_time, fields FROM _tk_docs;",
            json!({}),
        )
        .await?;
    let images = rows(documents.first().context("missing source records")?)?;
    let members = source
        .get_host_blob("members")
        .await?
        .context("missing source identity")?;
    let member_count = validate_members(&members)?;
    let storage = StorageBroker::from_env()?.context("missing plugin broker")?;
    let stage = tempfile::tempdir()?;
    let root = stage.path();
    let plugins = root.join("plugins");
    fs::create_dir(&plugins)?;
    fs::write(root.join("members.json"), serde_json::to_vec(&members)?)?;
    let sources = cloud_sync::hydrate(&plugins, &source, &storage).await?;
    install::persist_sources(Some(root), &sources)?;
    let snapshot = compress(&images)?;
    let files = host::pack(root, &host::stamp(root)?)?;
    let head = Head {
        version: 1,
        workspace,
        generation: uuid::Uuid::new_v4().simple().to_string(),
        previous: None,
        snapshot: hash(&snapshot),
        deltas: vec![],
        host: hash(&files),
    };
    broker.put(&head.snapshot, snapshot).await?;
    broker.put(&head.host, files).await?;
    verify_upload(&broker, &head, &images).await?;
    broker.commit(&head).await?;
    println!(
        "Verified and staged {} documents, {} members and {} plugin folders.",
        images.0.len(),
        member_count,
        fs::read_dir(plugins)?.count()
    );
    Ok(())
}

/// Verify both digests and round-trip record identity and values through a
/// brand new SurrealKV store before publishing.
async fn verify_upload(broker: &Broker, head: &Head, images: &Images) -> Result<()> {
    let verify = tempfile::tempdir()?;
    host::unpack(verify.path(), &broker.download(&head.host).await?)?;
    let restored = super::expand(&broker.download(&head.snapshot).await?)?;
    let mut db = Database::open(Storage::Journaled(verify.path().join("store"))).await?;
    let result = async {
        db.restore_images(restored).await?;
        ensure!(
            &db.export_images().await? == images,
            "restored rows differ from source"
        );
        anyhow::Ok(())
    }
    .await;
    db.close().await?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refuses_ambiguous_or_malformed_source_rows() {
        let row = json!({"table":"items","key":"007","creation_time":13,"fields":{"a":1}});
        assert!(rows(&json!([row, row])).is_err());
        assert!(rows(&json!([null])).is_err());
        assert_eq!(
            rows(&json!([row])).unwrap().0["items:007"]
                .as_ref()
                .unwrap()["_creationTime"],
            13
        );
    }
}
