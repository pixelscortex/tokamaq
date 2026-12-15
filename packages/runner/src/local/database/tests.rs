use super::*;
use serde_json::{Value, json};
use server::machine_wire::{Incoming, Packet, result_hash};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::{sync::mpsc, time::timeout};

const BUNDLE: &str = r#"
export const describe = () => ({
    schema: {version:2, tables: {
        replies: {
            placement:"runner", description:{kind:"object", fields:{text:{kind:"string"}}},
            sync:{mode:"one-way",writer:"single-runner",destination:"server",
                visibleFields:["text"],allowAppend:true,allowUpdate:true,allowDelete:false}
        }
    }},
    functions:[
        {name:"output:list",kind:"query",placement:"runner"},
        {name:"output:preview",kind:"query",placement:"runner"},
        {name:"output:add",kind:"mutation",placement:"runner"}
    ]
});
export async function invoke({name,args},host) {
    if(name==="output:preview") {
        const [row] = await host.op("db.query",{table:"replies",where:[],order:"asc",limit:null});
        return row ? {key:"attempt",version:1,writer:row._id,value:row.text} : null;
    }
    if(name==="output:list")
        return host.op("db.query",{table:"replies",where:[],order:"asc",limit:null});
    return host.op("db.insert",{table:"replies",value:args});
}
"#;

const WS: &str = "wss://example.test/w/one/ws";
const PLUGIN: &str = "agent";

fn build() -> String {
    format!("{:x}", Sha256::digest(BUNDLE))
}

fn start(path: &std::path::Path) -> Databases {
    let dir = path.join(PLUGIN);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("runner-db.js"), BUNDLE).unwrap();
    Databases::new(
        path.to_path_buf().into(),
        path.to_path_buf().into(),
        CancellationToken::new(),
    )
}

struct Connection {
    grant: Arc<Grant>,
    peer: Peer,
    packets: mpsc::Receiver<Packet>,
}

fn connect(databases: &Databases, user: &str) -> Connection {
    connect_with(databases, user, "session")
}

fn request(user: &str, proof: &str) -> Request {
    let mut auth = AuthContext::local();
    auth.user.id = user.to_owned();
    auth.device.id = "device:remote".into();
    Request::Grants {
        auth: Box::new(auth),
        proof: proof.into(),
        builds: BTreeMap::from([(PLUGIN.into(), build())]),
        functions: BTreeMap::from([(
            PLUGIN.into(),
            vec![
                "output:add".into(),
                "output:list".into(),
                "output:preview".into(),
            ],
        )]),
        actions: BTreeMap::new(),
        revisions: BTreeMap::from([(PLUGIN.into(), build())]),
        hook_plans: BTreeMap::new(),
        nested: BTreeMap::new(),
        local_builds: BTreeMap::new(),
        local_entries: BTreeMap::new(),
    }
}

fn connect_with(databases: &Databases, user: &str, proof: &str) -> Connection {
    let (peer, packets) = Peer::new();
    databases
        .remote(WS.into(), request(user, proof), peer.clone(), None)
        .unwrap();
    let grant = databases.authorize(WS, user, proof).unwrap();
    Connection {
        grant,
        peer,
        packets,
    }
}

impl Connection {
    async fn received(&mut self) -> (u64, Value) {
        let packet = timeout(Duration::from_secs(8), self.packets.recv())
            .await
            .unwrap()
            .unwrap();
        let Packet::Request {
            id,
            request:
                Request::Publish {
                    plugin,
                    build: hash,
                    batch,
                },
        } = packet
        else {
            panic!("expected publication");
        };
        assert_eq!(plugin, PLUGIN);
        assert_eq!(hash, build());
        (id, batch)
    }

    fn reply(&self, id: u64, accepted: &[bool]) {
        Incoming::default().receive(
            &self.peer,
            Packet::Reply {
                id,
                result: Ok(json!({"accepted":accepted})),
            },
            |_, _, _| async { unreachable!() },
        );
    }

    async fn append(&self, text: &str) {
        let call = json!({"type":"mutation","name":"output:add","args":{"text":text},"id":1});
        let event = self.grant.relay(PLUGIN, &build(), call).await.unwrap();
        assert!(event["result"].get("Ok").is_some(), "{event}");
    }

    async fn list(&self) -> Value {
        let call = json!({"type":"query","name":"output:list","args":{},"id":2});
        let event = self.grant.relay(PLUGIN, &build(), call).await.unwrap();
        assert!(event["result"].get("Ok").is_some(), "{event}");
        event["result"]["Ok"].clone()
    }
}

#[tokio::test]
async fn local_reads_and_live_relay_do_not_wait_for_publication_and_restart_retries_in_order() {
    let folder = tempfile::tempdir().unwrap();
    let db = start(folder.path());
    let mut first = connect(&db, "me");
    first.append("one").await;
    let (_, lost) = first.received().await;
    let initial = first.list().await;
    assert_eq!(initial[0]["text"], "one");
    let grant = first.grant.clone();
    let after = result_hash(&json!({"Ok":initial}));
    let watching = tokio::spawn(async move {
        grant
            .relay(
                PLUGIN,
                &build(),
                json!({
                    "type":"subscribe","name":"output:list","id":3,"args":{},"after":after,
                }),
            )
            .await
    });
    first.append("two").await;
    let next = timeout(Duration::from_secs(4), watching)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(next["result"]["Ok"].as_array().unwrap().len(), 2);
    // The device stopped without receiving either acknowledgement.
    db.close().await;
    assert!(first.grant.revoked.is_cancelled());
    let db = start(folder.path());
    let mut second = connect(&db, "me");
    // No window or user RPC has been created since restart.
    let (id, repeated) = second.received().await;
    assert_eq!(lost[0], repeated[0]);
    assert_eq!(repeated[1]["record"]["text"], "two");
    second.reply(id, &[true, true]);
    let slot = &second.grant.stores[PLUGIN];
    let backend = slot.server(&second.grant, PLUGIN).await.unwrap();
    timeout(Duration::from_secs(3), slot.flush(&backend, "attempt"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(backend.publication_status().await.unwrap().pending, 0);
    db.close().await;
}

#[tokio::test]
async fn identity_switch_fences_old_session_and_rejected_publications_do_not_replay() {
    let folder = tempfile::tempdir().unwrap();
    let db = start(folder.path());
    let mut first = connect(&db, "me");
    let grant = first.grant.clone();
    let slot = &grant.stores[PLUGIN];
    let backend = slot.server(&first.grant, PLUGIN).await.unwrap();
    let mut session = backend
        .connect_runner(first.grant.auth.clone(), first.grant.revoked.clone())
        .await
        .unwrap();
    session
        .sender()
        .runner_transaction(
            PLUGIN,
            "output:add",
            json!({"text":"private"}),
            true,
            "attempt".into(),
        )
        .unwrap();
    slot.dirty.notify_one();
    assert!(matches!(
        session.recv().await.unwrap(),
        Some(server::Event::Response { result: Ok(_), .. })
    ));
    let (id, _) = first.received().await;
    first.reply(id, &[false]);
    assert!(
        timeout(Duration::from_secs(3), slot.flush(&backend, "attempt"))
            .await
            .unwrap()
            .is_err()
    );
    slot.flush(&backend, "unrelated").await.unwrap();
    drop(session);
    // A stopped attempt must not block a later turn in the same store.
    first.append("next").await;
    let (id, batch) = first.received().await;
    assert_eq!(batch[0]["record"]["text"], "next");
    first.reply(id, &[true]);
    timeout(Duration::from_secs(3), slot.flush(&backend, "next"))
        .await
        .unwrap()
        .unwrap();
    let other = connect(&db, "someone");
    assert!(db.authorize(WS, "me", "session").is_err());
    assert!(first.grant.revoked.is_cancelled());
    assert_eq!(other.list().await, json!([]));
    let original = connect(&db, "me");
    assert_eq!(original.list().await[0]["text"], "private");
    let slot = &original.grant.stores[PLUGIN];
    let backend = slot.server(&original.grant, PLUGIN).await.unwrap();
    let status = backend.publication_status().await.unwrap();
    assert_eq!((status.pending, status.rejected), (0, 1));
    db.close().await;
}

#[tokio::test]
async fn rejection_retracts_live_preview_and_stays_rejected_after_reopen() {
    let folder = tempfile::tempdir().unwrap();
    let db = start(folder.path());
    let mut first = connect(&db, "me");
    first.append("private").await;
    let (id, _) = first.received().await;
    let call = json!({"type":"query","name":"output:preview","id":11,"args":{}});
    let before = first
        .grant
        .relay(PLUGIN, &build(), call.clone())
        .await
        .unwrap();
    assert_eq!(before["result"]["Ok"]["value"], "private");
    let slot = &first.grant.stores[PLUGIN];
    let backend = slot.server(&first.grant, PLUGIN).await.unwrap();
    let mut previews = previews::Previews::new(slot, &backend, PLUGIN);
    let event = server::Event::Subscription {
        id: 11,
        result: Ok(before["result"]["Ok"].clone()),
        error: None,
    };
    previews.check(event).await.unwrap();
    first.reply(id, &[false]);
    timeout(Duration::from_secs(3), previews.failures.changed())
        .await
        .unwrap()
        .unwrap();
    let error = previews.rejections().await.unwrap();
    assert_eq!(
        json!(error),
        json!([{"type":"subscription","id":11,"result":{"Err":"publicationRejected"}}])
    );
    db.close().await;
    let db = start(folder.path());
    let next = connect(&db, "me");
    let event = next.grant.relay(PLUGIN, &build(), call).await.unwrap();
    assert_eq!(event["result"]["Err"], "publicationRejected");
    db.close().await;
}

#[tokio::test]
async fn interruption_preserves_existing_readers_only_until_authenticated_renewal_or_expiry() {
    let folder = tempfile::tempdir().unwrap();
    let db = start(folder.path());
    let first = connect(&db, "me");
    let slot = &first.grant.stores[PLUGIN];
    let backend = slot.server(&first.grant, PLUGIN).await.unwrap();
    let mut session = backend
        .connect_runner(first.grant.auth.clone(), first.grant.revoked.clone())
        .await
        .unwrap();
    first.peer.stop().cancel();
    db.disconnected(WS, Duration::from_secs(8));
    assert!(db.authorize(WS, "me", "session").is_err());
    session
        .sender()
        .runner_transaction(
            PLUGIN,
            "output:add",
            json!({"text":"offline"}),
            true,
            "attempt".into(),
        )
        .unwrap();
    slot.dirty.notify_one();
    assert!(matches!(
        session.recv().await.unwrap(),
        Some(server::Event::Response { result: Ok(_), .. })
    ));
    let mut next = connect_with(&db, "me", "new");
    assert!(Arc::ptr_eq(&next.grant, &first.grant));
    assert!(db.authorize(WS, "me", "session").is_err());
    let (id, batch) = next.received().await;
    assert_eq!(batch[0]["record"]["text"], "offline");
    next.reply(id, &[true]);
    timeout(Duration::from_secs(3), slot.flush(&backend, "attempt"))
        .await
        .unwrap()
        .unwrap();
    next.peer.stop().cancel();
    db.disconnected(WS, Duration::ZERO);
    timeout(Duration::from_secs(1), first.grant.revoked.cancelled())
        .await
        .unwrap();
    assert!(db.current(WS).is_none());
    assert!(db.authorize(WS, "me", "new").is_err());
    drop(session);
    db.close().await;
}

#[tokio::test]
async fn rotation_preserves_unrelated_writer_but_retires_changed_hooks_and_old_proofs() {
    let dir = tempfile::tempdir().unwrap();
    let db = start(dir.path());
    let mut first = connect(&db, "me");
    let lease = first.grant.scope(PLUGIN).unwrap().clone();
    first.append("before").await;
    let (id, _) = first.received().await;
    let mut next = request("me", "fresh");
    let Request::Grants { revisions, .. } = &mut next else {
        unreachable!()
    };
    revisions.insert("postcard".into(), "new".into());
    db.remote(WS.into(), next, first.peer.clone(), None)
        .unwrap();
    assert!(db.authorize(WS, "me", "session").is_err());
    let active = db.authorize(WS, "me", "fresh").unwrap();
    assert!(!lease.is_cancelled());
    // A surviving caller may use the new provider for its next invocation.
    // Previously admitted work retains its old view of the catalog.
    let invocation = db.for_invocation(WS, &first.grant, PLUGIN).unwrap();
    assert!(invocation.scope("postcard").is_ok());
    assert!(first.grant.scope("postcard").is_err());
    assert!(Arc::ptr_eq(
        &active.stores[PLUGIN],
        &first.grant.stores[PLUGIN]
    ));
    first.reply(id, &[true]);
    first.append("after").await;
    let (id, batch) = first.received().await;
    assert_eq!(batch[0]["record"]["text"], "after");
    first.reply(id, &[true]);
    let mut change = request("me", "updated");
    let Request::Grants { hook_plans, .. } = &mut change else {
        unreachable!()
    };
    hook_plans.insert("agent/run:turn".into(), json!({"required":"profile"}));
    db.remote(WS.into(), change, first.peer.clone(), None)
        .unwrap();
    assert!(lease.is_cancelled());
    assert!(db.for_invocation(WS, &first.grant, PLUGIN).is_err());
    assert!(
        first
            .grant
            .relay(
                PLUGIN,
                &build(),
                json!({"type":"query","name":"output:list","id":9,"args":{}})
            )
            .await
            .is_err()
    );
    assert!(db.authorize(WS, "me", "fresh").is_err());
    assert!(
        db.authorize(WS, "me", "updated")
            .unwrap()
            .scope(PLUGIN)
            .is_ok()
    );
    db.close().await;
}
