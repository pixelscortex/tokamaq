use crate::{
    identity::{AuthContext, CallNote},
    plugins::{Artifact, Loaded},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    sync::{Arc, RwLock, Weak},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio_util::sync::CancellationToken;

use super::Machines;

const MAX_TTL_MS: u64 = 6 * 60 * 60 * 1000;
const MAX_GRANTS: usize = 4096;
const MAX_MEMBER_PLUGIN_GRANTS: usize = 64;
pub(crate) const CONNECTED_RUNNER_ERROR: &str =
    "caller grants are not available on a Runner connected to a hosted Server yet";
pub(crate) const ACTION_ONLY_ERROR: &str = "Caller grants can only be managed in actions";

pub(crate) struct Validity {
    expires: Instant,
    revoked: CancellationToken,
    credentials: [CancellationToken; 2],
    session: Option<CancellationToken>,
}

impl Validity {
    pub(crate) fn is_live(&self) -> bool {
        self.is_live_at(Instant::now())
    }

    fn is_live_at(&self, now: Instant) -> bool {
        self.expires > now
            && !self.revoked.is_cancelled()
            && !self.credentials.iter().any(CancellationToken::is_cancelled)
            && !self
                .session
                .as_ref()
                .is_some_and(CancellationToken::is_cancelled)
    }
}

#[derive(Default)]
pub(super) struct Grants(RwLock<Vec<Grant>>);

struct Grant {
    digest: [u8; 32],
    artifact: Weak<Artifact>,
    note: CallNote,
    validity: Arc<Validity>,
}

// Compare fixed-size digests; the secret itself is only returned at mint.
pub(crate) fn digest(secret: &str) -> Option<[u8; 32]> {
    let mut bytes = [0; 32];
    hex::decode_to_slice(secret, &mut bytes).ok()?;
    Some(Sha256::digest(bytes).into())
}

impl Grants {
    pub(super) fn mint(
        &self,
        artifact: &Arc<Artifact>,
        note: &CallNote,
        credentials: [CancellationToken; 2],
        payload: &Value,
    ) -> Result<Value, String> {
        let ttl = payload["ttlMs"]
            .as_u64()
            .filter(|ttl| (1..=MAX_TTL_MS).contains(ttl))
            .ok_or("Caller grant lifetime must be between 1 ms and 6 hours")?;
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).map_err(|_| "Could not create caller grant")?;
        let mut grants = self.0.write().expect("caller grants lock");
        let now = Instant::now();
        grants.retain(|entry| entry.validity.is_live_at(now) && entry.artifact.strong_count() > 0);
        let same_scope = |entry: &&Grant| {
            std::ptr::eq(entry.artifact.as_ptr(), Arc::as_ptr(artifact))
                && entry
                    .note
                    .auth
                    .as_ref()
                    .zip(note.auth.as_ref())
                    .is_some_and(|(entry, caller)| entry.user.id == caller.user.id)
        };
        if grants.iter().filter(same_scope).count() >= MAX_MEMBER_PLUGIN_GRANTS {
            return Err("Too many active caller grants for this plugin and member".into());
        }
        if grants.len() >= MAX_GRANTS {
            return Err("Too many active caller grants".into());
        }
        let validity = Validity {
            expires: now + Duration::from_millis(ttl),
            revoked: CancellationToken::new(),
            credentials,
            session: note.session_revoked.clone(),
        };
        if !validity.is_live_at(now) {
            return Err("Caller grants require an active signed-in caller".into());
        }
        grants.push(Grant {
            digest: Sha256::digest(bytes).into(),
            artifact: Arc::downgrade(artifact),
            note: note.grant_identity(),
            validity: Arc::new(validity),
        });
        Ok(json!(hex::encode(bytes)))
    }

    pub(super) fn revoke(
        &self,
        artifact: &Arc<Artifact>,
        note: &CallNote,
        payload: &Value,
    ) -> bool {
        let Some(digest) = payload["grant"].as_str().and_then(digest) else {
            return false;
        };
        let mut grants = self.0.write().expect("caller grants lock");
        let before = grants.len();
        let now = Instant::now();
        grants.retain(|entry| {
            let matches = entry.matches(artifact, &digest, now);
            let minter = entry
                .note
                .auth
                .as_ref()
                .zip(note.auth.as_ref())
                .is_some_and(|(a, b)| a.user.id == b.user.id && a.device.id == b.device.id);
            if matches && minter && note.may_revoke(&entry.validity) {
                entry.validity.revoked.cancel();
                false
            } else {
                true
            }
        });
        before != grants.len()
    }

    pub(super) fn resolve(&self, artifact: &Arc<Artifact>, digest: &[u8; 32]) -> Option<CallNote> {
        let now = Instant::now();
        let grants = self.0.read().expect("caller grants lock");
        let mut note = None;
        for entry in grants.iter() {
            if entry.matches(artifact, digest, now) {
                note = Some(entry.note.clone().with_grant(entry.validity.clone()));
            }
        }
        note
    }

    pub(super) fn retain_current(&self, loaded: Option<&Loaded>) {
        self.0.write().expect("caller grants lock").retain(|entry| {
            let current = entry.artifact.upgrade().is_some_and(|artifact| {
                loaded
                    .and_then(|loaded| loaded.catalog.plugins.get(&artifact.manifest.plugin.id))
                    .is_some_and(|current| Arc::ptr_eq(current, &artifact))
            });
            if !current {
                entry.validity.revoked.cancel();
            }
            current
        });
    }
}

impl Grant {
    fn matches(&self, artifact: &Arc<Artifact>, digest: &[u8; 32], now: Instant) -> bool {
        let same_digest = bool::from(self.digest.ct_eq(digest));
        same_digest
            && self.validity.is_live_at(now)
            && std::ptr::eq(self.artifact.as_ptr(), Arc::as_ptr(artifact))
    }
}

pub(crate) fn register(
    ops: &mut engine::OpRegistry,
    runner: &Arc<Machines>,
    loaded: &Arc<Loaded>,
    owner: &str,
    note: &CallNote,
) -> Result<(), engine::Error> {
    let artifact = loaded.catalog.plugins[owner].clone();
    for operation in ["callerGrant.mint", "callerGrant.revoke"] {
        let (runner, artifact, note) = (runner.clone(), artifact.clone(), note.clone());
        ops.register_sync(operation, move |payload| {
            runner.caller_grant(&artifact, &note, operation, &payload)
        })?;
    }
    Ok(())
}

pub(super) fn person(note: &CallNote) -> Option<&AuthContext> {
    note.auth
        .as_ref()
        .filter(|auth| auth.is_person() && !note.is_http())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc, thread};

    #[test]
    fn resolving_a_grant_can_overlap_another_read() {
        let grants = Grants::default();
        let artifact = artifact();
        let note = CallNote::from(Some(AuthContext::local()));
        let secret = grants
            .mint(
                &artifact,
                &note,
                Default::default(),
                &json!({"ttlMs":60_000}),
            )
            .unwrap();
        let digest = digest(secret.as_str().unwrap()).unwrap();
        let (send, receive) = mpsc::channel();
        thread::scope(|scope| {
            let other_reader = grants.0.read().unwrap();
            scope.spawn(|| {
                send.send(grants.resolve(&artifact, &digest).is_some())
                    .unwrap()
            });
            let result = receive.recv_timeout(Duration::from_secs(2));
            drop(other_reader);
            assert!(result.unwrap());
        });
    }

    #[test]
    fn a_revoked_session_invalidates_even_an_already_resolved_grant() {
        let grants = Grants::default();
        let artifact = artifact();
        let mut note = CallNote::from(Some(AuthContext::local()));
        let session = CancellationToken::new();
        note.session_revoked = Some(session.clone());
        let secret = grants
            .mint(
                &artifact,
                &note,
                Default::default(),
                &json!({"ttlMs":60_000}),
            )
            .unwrap();
        let digest = digest(secret.as_str().unwrap()).unwrap();
        let accepted = grants.resolve(&artifact, &digest).unwrap();
        session.cancel();
        assert_eq!(accepted.check_grant(), Err("Invalid caller grant"));
        assert!(grants.resolve(&artifact, &digest).is_none());
    }

    #[test]
    fn member_and_device_changes_cancel_issued_grants() {
        use crate::identity::{Identities, Role};

        let directory = tempfile::tempdir().unwrap();
        let members = directory.path().join("members.json");
        let alice_key = "alice-fixture-device-key";
        std::fs::write(
            &members,
            json!([{
                "id":"alice","name":"Alice","role":"member","created_at":1,
                "token_hash":format!("{:x}", Sha256::digest(alice_key)),
            }])
            .to_string(),
        )
        .unwrap();
        let owner_key = "owner-fixture-bootstrap-key";
        let identities = Identities::hosted(members, owner_key, "Owner").unwrap();
        let owner = identities.authenticate(owner_key).unwrap();
        let (_, second_key) = identities.issue_device("alice", "Second device").unwrap();
        let (device, device_key) = identities.issue_device(&owner.user.id, "Fixture").unwrap();
        let artifact = artifact();
        let grants = Grants::default();
        let minted = |key| {
            let auth = identities.authenticate(key).unwrap();
            let credentials = identities.caller_grant_credentials(&auth).unwrap();
            let grant = grants
                .mint(
                    &artifact,
                    &CallNote::from(Some(auth)),
                    credentials,
                    &json!({"ttlMs":60_000}),
                )
                .unwrap();
            let digest = digest(grant.as_str().unwrap()).unwrap();
            let note = grants.resolve(&artifact, &digest).unwrap();
            (grant, digest, note)
        };
        let (grant, _, _) = minted(alice_key);
        for key in [&second_key, owner_key] {
            let other = CallNote::from(identities.authenticate(key));
            assert!(!grants.revoke(&artifact, &other, &json!({"grant":grant})));
        }
        let (_, device_grant, device_note) = minted(&device_key);
        for role in [Some(Role::Admin), Some(Role::Member), None] {
            let alice = [minted(alice_key), minted(&second_key)];
            if let Some(role) = role {
                identities.set_role("alice", role).unwrap();
            } else {
                identities.remove_member("alice").unwrap();
            }
            for (_, digest, note) in alice {
                assert_eq!(note.check_grant(), Err("Invalid caller grant"));
                assert!(grants.resolve(&artifact, &digest).is_none());
            }
        }
        assert!(device_note.check_grant().is_ok());
        assert!(identities.revoke_device(&owner, &device.id).is_ok());
        assert_eq!(device_note.check_grant(), Err("Invalid caller grant"));
        assert!(grants.resolve(&artifact, &device_grant).is_none());
    }

    fn artifact() -> Arc<Artifact> {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("manifest.json"),
            json!({
                "formatVersion":1,"plugin":{"id":"fixture","version":"1.0.0"},
                "entries":{},"hashes":{},
            })
            .to_string(),
        )
        .unwrap();
        Arc::new(Artifact::read(dir.path()).unwrap())
    }
}
