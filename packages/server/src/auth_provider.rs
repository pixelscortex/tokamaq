//! Pluggable external JWT authentication primitive (JWKS-verified).
//! Tokamaq Cloud uses this with Control Plane-signed workspace JWTs; self-hosters
//! can point it at any OIDC/JWKS issuer or leave it unset for local/token auth.

use crate::identity::{AuthContext, Device, Role, User};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header, jwk::JwkSet};
use serde::Deserialize;
use std::{
    io,
    sync::Once,
    time::{Duration, Instant},
};
use tokio::sync::RwLock;

static INSTALL_CRYPTO: Once = Once::new();

fn ensure_crypto_provider() {
    INSTALL_CRYPTO.call_once(|| {
        let _ = jsonwebtoken::crypto::rust_crypto::DEFAULT_PROVIDER.install_default();
    });
}

const JWKS_TTL: Duration = Duration::from_secs(600);
const REFRESH_COOLDOWN: Duration = Duration::from_secs(15);

#[derive(Clone, Debug)]
pub struct CloudJwtConfig {
    pub jwks_url: String,
    pub issuer: Option<String>,
    pub audience: Option<String>,
}

impl CloudJwtConfig {
    pub fn from_env() -> io::Result<Option<Self>> {
        let Ok(jwks_url) = std::env::var("TOKAMAQ_AUTH_JWKS_URL") else {
            return Ok(None);
        };
        let jwks_url = jwks_url.trim().to_owned();
        if jwks_url.is_empty() {
            return Ok(None);
        }
        let parsed = reqwest::Url::parse(&jwks_url)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidInput, error))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "TOKAMAQ_AUTH_JWKS_URL must use http or https",
            ));
        }
        let issuer = non_empty_env("TOKAMAQ_AUTH_ISSUER");
        let audience = non_empty_env("TOKAMAQ_AUTH_AUDIENCE");
        Ok(Some(Self {
            jwks_url,
            issuer,
            audience,
        }))
    }
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

struct CachedJwks {
    keys: Option<JwkSet>,
    fetched_at: Option<Instant>,
    last_attempt: Option<Instant>,
}

enum Source {
    Remote {
        url: String,
        client: reqwest::Client,
        cache: RwLock<CachedJwks>,
    },
    #[cfg(test)]
    Static(JwkSet),
}

pub struct CloudJwtVerifier {
    source: Source,
    issuer: Option<String>,
    audience: Option<String>,
}

#[derive(Debug, Deserialize)]
struct WorkspaceClaims {
    sub: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    device_id: Option<String>,
    #[serde(default)]
    device_name: Option<String>,
}

impl CloudJwtVerifier {
    pub fn from_env() -> io::Result<Option<Self>> {
        let Some(config) = CloudJwtConfig::from_env()? else {
            return Ok(None);
        };
        Self::new(config).map(Some)
    }

    pub fn new(config: CloudJwtConfig) -> io::Result<Self> {
        ensure_crypto_provider();
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(io::Error::other)?;
        Ok(Self {
            source: Source::Remote {
                url: config.jwks_url,
                client,
                cache: RwLock::new(CachedJwks {
                    keys: None,
                    fetched_at: None,
                    last_attempt: None,
                }),
            },
            issuer: config.issuer,
            audience: config.audience,
        })
    }

    #[cfg(test)]
    pub(crate) fn from_static(
        keys: JwkSet,
        issuer: Option<String>,
        audience: Option<String>,
    ) -> Self {
        ensure_crypto_provider();
        Self {
            source: Source::Static(keys),
            issuer,
            audience,
        }
    }

    pub async fn verify(&self, token: &str) -> Option<AuthContext> {
        ensure_crypto_provider();
        if token.is_empty() || token.len() > 8192 {
            return None;
        }
        let header = decode_header(token).ok()?;
        if !matches!(
            header.alg,
            Algorithm::EdDSA | Algorithm::RS256 | Algorithm::ES256
        ) {
            return None;
        }
        let jwk = self.resolve_jwk(header.kid.as_deref()).await?;
        let key = DecodingKey::from_jwk(&jwk).ok()?;
        let mut validation = Validation::new(header.alg);
        validation.validate_exp = true;
        if let Some(issuer) = &self.issuer {
            validation.set_issuer(&[issuer]);
        }
        if let Some(audience) = &self.audience {
            validation.set_audience(&[audience]);
        } else {
            validation.validate_aud = false;
        }
        let data = decode::<WorkspaceClaims>(token, &key, &validation).ok()?;
        claims_to_auth(data.claims)
    }

    async fn resolve_jwk(&self, kid: Option<&str>) -> Option<jsonwebtoken::jwk::Jwk> {
        match &self.source {
            #[cfg(test)]
            Source::Static(set) => select_jwk(set, kid),
            Source::Remote { url, client, cache } => {
                if let Some(jwk) = cached_jwk(cache, kid).await {
                    return Some(jwk);
                }
                refresh_jwks(url, client, cache).await;
                let guard = cache.read().await;
                guard.keys.as_ref().and_then(|set| select_jwk(set, kid))
            }
        }
    }
}

async fn cached_jwk(
    cache: &RwLock<CachedJwks>,
    kid: Option<&str>,
) -> Option<jsonwebtoken::jwk::Jwk> {
    let guard = cache.read().await;
    let fresh = guard.fetched_at.is_some_and(|at| at.elapsed() < JWKS_TTL);
    if !fresh {
        return None;
    }
    guard.keys.as_ref().and_then(|set| select_jwk(set, kid))
}

async fn refresh_jwks(url: &str, client: &reqwest::Client, cache: &RwLock<CachedJwks>) {
    {
        let mut guard = cache.write().await;
        if guard
            .last_attempt
            .is_some_and(|at| at.elapsed() < REFRESH_COOLDOWN)
        {
            return;
        }
        guard.last_attempt = Some(Instant::now());
    }
    let response = match client.get(url).send().await {
        Ok(response) if response.status().is_success() => response,
        Ok(response) => {
            eprintln!("Cloud auth JWKS fetch failed: HTTP {}", response.status());
            return;
        }
        Err(error) => {
            eprintln!("Cloud auth JWKS fetch failed: {error}");
            return;
        }
    };
    match response.json::<JwkSet>().await {
        Ok(set) => {
            let mut guard = cache.write().await;
            guard.keys = Some(set);
            guard.fetched_at = Some(Instant::now());
        }
        Err(error) => eprintln!("Cloud auth JWKS decode failed: {error}"),
    }
}

fn select_jwk(set: &JwkSet, kid: Option<&str>) -> Option<jsonwebtoken::jwk::Jwk> {
    if let Some(kid) = kid {
        return set.find(kid).cloned();
    }
    (set.keys.len() == 1).then(|| set.keys[0].clone())
}

fn claims_to_auth(claims: WorkspaceClaims) -> Option<AuthContext> {
    let id = claims.sub.trim();
    if id.is_empty() || id.len() > 128 || id.chars().any(char::is_control) {
        return None;
    }
    let name = claims
        .name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.chars().count() <= 100)
        .unwrap_or(id)
        .to_owned();
    let role = match claims.role.as_deref().map(str::trim) {
        Some("owner") => Role::Owner,
        Some("admin") => Role::Admin,
        Some("member") | None => Role::Member,
        Some(_) => return None,
    };
    let device_id = claims
        .device_id
        .filter(|value| !value.trim().is_empty() && value.len() <= 128)
        .unwrap_or_else(|| format!("device:cloud:{id}"));
    let device_name = claims
        .device_name
        .filter(|value| !value.trim().is_empty() && value.chars().count() <= 100)
        .unwrap_or_else(|| "Cloud session".into());
    Some(AuthContext {
        user: User {
            id: id.to_owned(),
            name,
            role,
        },
        device: Device {
            id: device_id,
            name: device_name,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use jsonwebtoken::{EncodingKey, Header, encode, jwk::Jwk};
    use serde::Serialize;

    #[derive(Serialize)]
    struct TestClaims<'a> {
        sub: &'a str,
        name: &'a str,
        role: &'a str,
        iss: &'a str,
        aud: &'a str,
        exp: usize,
    }

    fn ed25519_pair() -> (EncodingKey, Jwk) {
        use base64::Engine as _;
        // Fixed RFC 8032 test seed (32 bytes) + derived public key for deterministic tests.
        let seed: [u8; 32] = [7u8; 32];
        let signing = ed25519_dalek::SigningKey::from_bytes(&seed);
        let pub_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(signing.verifying_key().as_bytes());
        // PKCS#8 v1 Ed25519 DER prefix (16 bytes) + 32-byte seed.
        let mut pkcs8 = vec![
            0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22,
            0x04, 0x20,
        ];
        pkcs8.extend_from_slice(&seed);
        let encoding = EncodingKey::from_ed_der(&pkcs8);
        let jwk: Jwk = serde_json::from_value(serde_json::json!({
            "kty": "OKP",
            "crv": "Ed25519",
            "kid": "k1",
            "alg": "EdDSA",
            "use": "sig",
            "x": pub_b64,
        }))
        .unwrap();
        (encoding, jwk)
    }

    fn future_exp() -> usize {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as usize
            + 3600
    }

    #[tokio::test]
    async fn verifies_valid_jwt_and_rejects_wrong_audience_or_expired() {
        let (encoding, jwk) = ed25519_pair();
        let verifier = CloudJwtVerifier::from_static(
            JwkSet { keys: vec![jwk] },
            Some("https://cloud.tokamaq.dev".into()),
            Some("workspace:ws_a".into()),
        );
        let mut header = Header::new(Algorithm::EdDSA);
        header.kid = Some("k1".into());

        let ok_token = encode(
            &header,
            &TestClaims {
                sub: "user_1",
                name: "Kira",
                role: "owner",
                iss: "https://cloud.tokamaq.dev",
                aud: "workspace:ws_a",
                exp: future_exp(),
            },
            &encoding,
        )
        .unwrap();
        let auth = verifier.verify(&ok_token).await.expect("valid jwt");
        assert_eq!(auth.user.id, "user_1");
        assert_eq!(auth.user.name, "Kira");
        assert_eq!(auth.user.role, Role::Owner);

        // Token minted for workspace B MUST be rejected by workspace A.
        let wrong_aud = encode(
            &header,
            &TestClaims {
                sub: "user_1",
                name: "Kira",
                role: "owner",
                iss: "https://cloud.tokamaq.dev",
                aud: "workspace:ws_b",
                exp: future_exp(),
            },
            &encoding,
        )
        .unwrap();
        assert!(verifier.verify(&wrong_aud).await.is_none());

        // Expired token must be rejected.
        let expired = encode(
            &header,
            &TestClaims {
                sub: "user_1",
                name: "Kira",
                role: "owner",
                iss: "https://cloud.tokamaq.dev",
                aud: "workspace:ws_a",
                exp: 1000,
            },
            &encoding,
        )
        .unwrap();
        assert!(verifier.verify(&expired).await.is_none());
    }
}
