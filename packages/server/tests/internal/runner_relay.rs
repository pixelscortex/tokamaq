use super::*;
use crate::{
    actions::{MachineOwner, RunnerConnection},
    data::Storage,
    identity::Identities,
    machine_wire::{Incoming, Packet, Peer, Request as MachineRequest},
};
use engine::PoolConfig;
use sha2::{Digest, Sha256};
use std::time::Duration;

const SERVER: &str = r#"
export const describe = () => ({
    placement: "server", schema: {version:2, tables:{}}, functions: [],
});
"#;

const RUNNER: &str = r#"
export const describe = () => ({
    placement: "runner", schema: {version:2, tables:{}},
    functions: [
        {name:"files:list", placement:"runner", kind:"query", args:{kind:"object", fields:{}}},
        {name:"files:secret", placement:"runner", visibility:"internal", kind:"query", args:{kind:"object", fields:{}}},
        {name:"files:edit", placement:"runner", kind:"mutation", args:{kind:"object", fields:{}}},
    ],
});
"#;

async fn fixture() -> (tempfile::TempDir, Server, Arc<Identities>) {
    let dir = tempfile::tempdir().unwrap();
    let plugin = dir.path().join("files");
    std::fs::create_dir(&plugin).unwrap();
    let mut hashes = json!({});
    for (name, body) in [
        ("server.js", SERVER),
        ("server.js.map", "{}"),
        ("api.ts", ""),
        ("runner-db.js", RUNNER),
        ("runner-db.js.map", "{}"),
    ] {
        std::fs::write(plugin.join(name), body).unwrap();
        hashes[name] = format!("{:x}", Sha256::digest(body)).into();
    }
    std::fs::write(
        plugin.join("manifest.json"),
        json!({
            "formatVersion":2,
            "plugin":{"id":"files","version":"0.1.0"},
            "entries":{
                "server":{"code":"server.js","map":"server.js.map","api":"api.ts"},
                "runnerDb":{"code":"runner-db.js","map":"runner-db.js.map","api":"api.ts"}
            },
            "runnerFunctions":["files:list","files:secret","files:edit"],
            "publicRunnerFunctions":["files:list","files:edit"],
            "hashes":hashes
        })
        .to_string(),
    )
    .unwrap();
    let db = Database::open(Storage::Memory).await.unwrap();
    let pool = Pool::new(PoolConfig::default()).unwrap();
    let server = Server::load_plugins(db, Arc::new(pool), dir.path())
        .await
        .unwrap();
    let users = Arc::new(Identities::bootstrap("test-bootstrap"));
    server.runner.configure(users.clone(), None, false).unwrap();
    (dir, server, users)
}

fn reply(peer: &Peer, id: u64, value: Json) {
    Incoming::default().receive(
        peer,
        Packet::Reply {
            id,
            result: Ok(value),
        },
        |_, _, _| async { unreachable!() },
    );
}

async fn event(session: &mut Session) -> Event {
    tokio::time::timeout(Duration::from_secs(3), session.recv())
        .await
        .expect("no delivery")
        .unwrap()
        .unwrap()
}

async fn packet(wire: &mut mpsc::Receiver<Packet>) -> Packet {
    tokio::time::timeout(Duration::from_secs(3), wire.recv())
        .await
        .expect("no packet")
        .unwrap()
}

fn route(id: u64, device: &str, name: &str, kind: RunnerDbKind) -> Request {
    Request::RunnerDb {
        id,
        kind,
        name: name.into(),
        args: json!({}),
        on: device.into(),
    }
}

fn issue(users: &Identities, name: &str) -> AuthContext {
    let (_, key) = users.issue_device("owner", name).unwrap();
    users.authenticate(&key).unwrap()
}

async fn register(
    server: &Server,
    users: &Identities,
    link: &DatabaseLink,
    wire: &mut mpsc::Receiver<Packet>,
) -> String {
    let grants = link.maintain(server, users);
    tokio::pin!(grants);
    assert!(futures_util::poll!(&mut grants).is_pending());
    let Packet::Request {
        id,
        request:
            MachineRequest::Grants {
                proof,
                builds,
                functions,
                ..
            },
    } = packet(wire).await
    else {
        panic!("no grants")
    };
    assert_eq!(builds["files"], format!("{:x}", Sha256::digest(RUNNER)));
    assert!(functions["files"].contains(&"files:secret".to_owned()));
    assert!(!link.acknowledged());
    reply(&link.peer, id, Json::Null);
    assert!(futures_util::poll!(&mut grants).is_pending());
    assert!(link.acknowledged());
    proof
}

#[tokio::test]
async fn relay_binds_the_device_rejects_private_calls_and_cancels_the_remote_watch() {
    let (dir, server, users) = fixture().await;
    let mac = issue(&users, "Mac");
    let phone = issue(&users, "Phone");
    let device = &mac.device.id;
    let revoked = users.issued_device(&mac).unwrap();
    let (peer, mut wire) = Peer::new();
    let replaced = CancellationToken::new();
    let link = DatabaseLink::new(peer.clone(), mac.clone(), replaced.clone(), revoked.clone());
    let connection = server
        .runner
        .connect(
            device,
            MachineOwner::Person(mac.user.id.clone()),
            RunnerConnection {
                dispatch: Arc::new(|_| panic!("wrong relay")),
                stage_plans: false,
                database: Some(link.clone()),
            },
            replaced,
            revoked.clone(),
        )
        .unwrap();
    let proof = register(&server, &users, &link, &mut wire).await;
    assert!(!proof.is_empty());
    assert!(link.proof(&server.runner.generation(), &phone).is_err());
    let mut other = phone.clone();
    other.user.id = "other".into();
    assert!(matches!(
        server.runner.database_link(&other, device),
        Err("machineForbidden")
    ));
    assert!(matches!(
        server.runner.database_link(&phone, "machine:plugin"),
        Err("machineForbidden")
    ));

    let binding = check_binding(&server, &mac, revoked, &proof, &dir).await;
    let mut client = server
        .connect_authenticated(phone.clone(), users.issued_device(&phone).unwrap(), false)
        .await
        .unwrap();
    watch(&mut client, &peer, &mut wire, device, &binding["build"]).await;
    reject_spoofed_response(&mut client, &peer, &mut wire, device).await;
    let tx = client.sender();
    tx.request(route(4, device, "files/files:list", RunnerDbKind::Query))
        .unwrap();
    let Packet::Request { id, .. } = packet(&mut wire).await else {
        panic!("missing query")
    };
    assert!(users.revoke_device(&phone, device).is_ok());
    reply(&peer, id, json!(Event::response(4, Ok(json!("late")))));
    assert!(matches!(
        event(&mut client).await,
        Event::Response {
            id: 4,
            result: Err(_),
            ..
        }
    ));
    assert!(server.runner.database_link(&phone, device).is_err());
    drop(connection);
    server.close().await.unwrap();
}

async fn check_binding(
    server: &Server,
    mac: &AuthContext,
    revoked: CancellationToken,
    proof: &str,
    dir: &tempfile::TempDir,
) -> Json {
    let mut window = server
        .connect_authenticated(mac.clone(), revoked.clone(), false)
        .await
        .unwrap();
    window
        .sender()
        .request(Request::Query {
            id: 7,
            name: "tokamaq:runnerBinding".into(),
            args: json!({"plugin":"files"}),
        })
        .unwrap();
    let Event::Response {
        result: Ok(binding),
        ..
    } = event(&mut window).await
    else {
        panic!("binding failed")
    };
    assert_eq!(binding["proof"], proof);
    // Delivery reads the verified snapshot even if a mutable build folder changes.
    std::fs::write(dir.path().join("files/runner-db.js"), "different").unwrap();
    assert_eq!(
        server
            .plugin_runner_asset("files".into(), "runner-db.js".into())
            .await
            .unwrap()
            .unwrap(),
        RUNNER.as_bytes()
    );

    binding
}

async fn watch(
    client: &mut Session,
    peer: &Peer,
    wire: &mut mpsc::Receiver<Packet>,
    device: &str,
    expected_build: &Json,
) {
    let tx = client.sender();
    for name in ["files/files:secret", "files/files:unknown", "auth:caller"] {
        tx.request(route(1, device, name, RunnerDbKind::Query))
            .unwrap();
        assert!(matches!(
            event(client).await,
            Event::Response {
                id: 1,
                result: Err(_),
                ..
            }
        ));
    }
    assert!(wire.try_recv().is_err());
    tx.request(route(
        2,
        device,
        "files/files:list",
        RunnerDbKind::Subscribe,
    ))
    .unwrap();
    let Packet::Request {
        id,
        request:
            MachineRequest::Database {
                plugin,
                build,
                request,
            },
    } = packet(wire).await
    else {
        panic!("wrong destination")
    };
    assert_eq!(plugin, "files");
    assert_eq!(expected_build, &json!(build));
    assert_eq!(
        request,
        json!({"type":"subscribe","name":"files:list","args":{},"id":2})
    );
    // The coordinator must remain available while this machine RPC is pending.
    tx.request(Request::Query {
        id: 3,
        name: "auth:caller".into(),
        args: json!({}),
    })
    .unwrap();
    assert!(matches!(
        event(client).await,
        Event::Response {
            id: 3,
            result: Ok(_),
            ..
        }
    ));
    reply(peer, id, json!(Event::subscription(2, Ok(json!(["a"])))));
    assert_eq!(
        event(client).await,
        Event::subscription(2, Ok(json!(["a"])))
    );
    let Packet::Request {
        id,
        request: MachineRequest::Database { request, .. },
    } = packet(wire).await
    else {
        panic!("missing continuation")
    };
    assert_eq!(
        request["after"],
        machine_wire::result_hash(&json!({"Ok":["a"]}))
    );
    tx.unsubscribe(2).unwrap();
    assert_eq!(event(client).await, Event::Unsubscribed { id: 2 });
    assert!(matches!(packet(wire).await,Packet::Cancel{id:cancel} if cancel==id));
}

async fn reject_spoofed_response(
    client: &mut Session,
    peer: &Peer,
    wire: &mut mpsc::Receiver<Packet>,
    device: &str,
) {
    let tx = client.sender();
    tx.request(route(2, device, "files/files:edit", RunnerDbKind::Mutation))
        .unwrap();
    let Packet::Request {
        id,
        request: MachineRequest::Database { request, .. },
    } = packet(wire).await
    else {
        panic!("missing mutation")
    };
    assert_eq!(request["type"], "mutation");
    reply(peer, id, json!(Event::response(999, Ok(json!(true)))));
    assert!(matches!(
        event(client).await,
        Event::Response {
            id: 2,
            result: Err(_),
            ..
        }
    ));
}

#[tokio::test]
async fn private_workspace_operations_require_an_owner_and_a_current_direct_action() {
    let (_dir, server, users) = fixture().await;
    let owner = issue(&users, "Owner");
    let mut member = owner.clone();
    member.device.id = "member-device".into();
    member.user.id = "member".into();
    member.user.role = crate::identity::Role::Member;
    let member = users.ensure_external_session(&member).unwrap();
    for auth in [member, owner] {
        let revoked = users.issued_device(&auth).unwrap();
        let (peer, mut wire) = Peer::new();
        let replaced = CancellationToken::new();
        let link = DatabaseLink::new(peer, auth.clone(), replaced.clone(), revoked.clone());
        let _registration = server
            .runner
            .connect(
                &auth.device.id,
                MachineOwner::Person(auth.user.id.clone()),
                RunnerConnection {
                    dispatch: Arc::new(|_| panic!("wrong relay")),
                    stage_plans: false,
                    database: Some(link.clone()),
                },
                replaced,
                revoked,
            )
            .unwrap();
        register(&server, &users, &link, &mut wire).await;
        let call = |name: &str| machine_wire::RunnerOperation {
            parents: Vec::new(),
            plugin: "files".into(),
            build: format!("{:x}", Sha256::digest(RUNNER)),
            root: "files:secret".into(),
            thread: None,
            depth: 0,
            name: name.into(),
            payload: json!({"name":"files/files:list","args":{}}),
        };
        let error = server
            .runner_operation(&auth, call("plugin.call"))
            .await
            .unwrap_err();
        if auth.user.role == crate::identity::Role::Member {
            assert!(error.contains("owner Runner"), "{error}");
        } else {
            assert!(error.contains("retired direct Runner action"), "{error}");
            for name in ["callerGrant.mint", "action.env", "crypto.sign"] {
                assert!(server.runner_operation(&auth, call(name)).await.is_err());
            }
            let cancelled = CancellationToken::new();
            cancelled.cancel();
            let error = server
                .local_runner_operation(&AuthContext::local(), call("plugin.call"), cancelled)
                .await
                .unwrap_err();
            assert!(error.contains("Invalid Runner continuation"), "{error}");
            assert!(
                server
                    .local_runner_operation(&auth, call("plugin.call"), CancellationToken::new(),)
                    .await
                    .is_err()
            );
        }
    }
    server.close().await.unwrap();
}

#[tokio::test]
async fn machine_handshake_waits_for_grants_and_replaces_them_when_the_profile_changes() {
    use crate::websocket;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let (_dir, server, users) = fixture().await;
    let server = Arc::new(server);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = CancellationToken::new();
    let serving = tokio::spawn(websocket::serve_with_identities(
        listener,
        server.clone(),
        stop.clone().cancelled_owned(),
        None,
        None,
        users.clone(),
    ));
    let (_, key) = users.issue_device("owner", "Mac").unwrap();
    let mac = users.authenticate(&key).unwrap();
    let mut request = format!("ws://{addr}/machine")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("authorization", format!("Bearer {key}").parse().unwrap());
    request.headers_mut().insert(
        machine_wire::DATABASE_HEADER,
        machine_wire::DATABASE_VERSION.parse().unwrap(),
    );
    let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    let exchange = exchange(&mut socket, &server, &users, &mac);
    tokio::time::timeout(Duration::from_secs(3), exchange)
        .await
        .unwrap();
    stop.cancel();
    serving.await.unwrap().unwrap();
    server.close().await.unwrap();
}

async fn exchange(
    socket: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    server: &Server,
    users: &Identities,
    mac: &AuthContext,
) {
    use crate::websocket;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;

    let first = socket.next().await.unwrap().unwrap();
    let Packet::Request {
        id,
        request: MachineRequest::Grants { auth, proof, .. },
    } = serde_json::from_str(first.to_text().unwrap()).unwrap()
    else {
        panic!("grant must precede the ready heartbeat")
    };
    assert_eq!(auth.as_ref(), mac);
    let link = server.runner.database_link(mac, &mac.device.id).unwrap();
    assert!(!link.acknowledged());
    let ack = |id| {
        Message::Text(
            json!(Packet::Reply {
                id,
                result: Ok(Json::Null)
            })
            .to_string()
            .into(),
        )
    };
    socket.send(ack(id)).await.unwrap();
    assert!(matches!(
        socket.next().await.unwrap().unwrap(),
        Message::Ping(_)
    ));
    socket.flush().await.unwrap();
    assert_eq!(link.proof(&server.runner.generation(), mac).unwrap(), proof);
    let lease = link.lease(&server.runner.generation(), &mac.user).unwrap();
    server
        .update_user(|| users.rename("owner", "Changed"))
        .await
        .unwrap();
    let next = socket.next().await.unwrap().unwrap();
    let Packet::Request {
        id,
        request:
            MachineRequest::Grants {
                auth,
                proof: rotated,
                ..
            },
    } = serde_json::from_str(next.to_text().unwrap()).unwrap()
    else {
        panic!("profile change did not rotate grants")
    };
    assert_eq!(auth.user.name, "Changed");
    assert_ne!(proof, rotated);
    assert!(lease.is_cancelled());
    assert!(!link.acknowledged());
    socket.send(ack(id)).await.unwrap();
    assert!(users.revoke_device(mac, &mac.device.id).is_ok());
    let Message::Close(Some(frame)) = socket.next().await.unwrap().unwrap() else {
        panic!("revocation must close a device connection")
    };
    assert_eq!(u16::from(frame.code), websocket::DEVICE_SIGNED_OUT);
    assert!(link.current(&server.runner.generation()).is_err());
}
