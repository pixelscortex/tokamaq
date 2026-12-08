use crate::{
    identity::{AuthContext, CallNote},
    plugins::{Artifact, Loaded},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio_util::sync::CancellationToken;

use super::Machines;

const MAX_TTL_MS: u64 = 6 * 60 * 60 * 1000;
const MAX_GRANTS: usize = 4096;

#[derive(Default)]
pub(super) struct Grants(Mutex<Vec<Grant>>);

struct Grant {
    digest: [u8; 32],
    artifact: Weak<Artifact>,
    note: CallNote,
    expires: Instant,
    revoked: CancellationToken,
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
        revoked: CancellationToken,
        payload: &Value,
    ) -> Result<Value, String> {
        let ttl = payload["ttlMs"]
            .as_u64()
            .filter(|ttl| (1..=MAX_TTL_MS).contains(ttl))
            .ok_or("Caller grant lifetime must be between 1 ms and 6 hours")?;
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).map_err(|_| "Could not create caller grant")?;
        let mut grants = self.0.lock().expect("caller grants lock");
        let now = Instant::now();
        grants.retain(|entry| entry.is_live(now) && entry.artifact.strong_count() > 0);
        if grants.len() >= MAX_GRANTS {
            return Err("Too many active caller grants".into());
        }
        grants.push(Grant {
            digest: Sha256::digest(bytes).into(),
            artifact: Arc::downgrade(artifact),
            note: note.grant_identity(),
            expires: now + Duration::from_millis(ttl),
            revoked,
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
        let mut grants = self.0.lock().expect("caller grants lock");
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
            !(matches && minter)
        });
        before != grants.len()
    }

    pub(super) fn resolve(&self, artifact: &Arc<Artifact>, digest: &[u8; 32]) -> Option<CallNote> {
        let now = Instant::now();
        let grants = self.0.lock().expect("caller grants lock");
        let mut note = None;
        for entry in grants.iter() {
            if entry.matches(artifact, digest, now) {
                note = Some(entry.note.clone());
            }
        }
        note
    }

    pub(super) fn retain_current(&self, loaded: Option<&Loaded>) {
        self.0.lock().expect("caller grants lock").retain(|entry| {
            entry.artifact.upgrade().is_some_and(|artifact| {
                loaded
                    .and_then(|loaded| loaded.catalog.plugins.get(&artifact.manifest.plugin.id))
                    .is_some_and(|current| Arc::ptr_eq(current, &artifact))
            })
        });
    }
}

impl Grant {
    fn is_live(&self, now: Instant) -> bool {
        self.expires > now && !self.revoked.is_cancelled()
    }

    fn matches(&self, artifact: &Arc<Artifact>, digest: &[u8; 32], now: Instant) -> bool {
        let same_digest = bool::from(self.digest.ct_eq(digest));
        same_digest
            && self.is_live(now)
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
