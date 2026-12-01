use std::collections::BTreeMap;

use ed25519_dalek::{Signer, SigningKey, pkcs8::DecodePrivateKey};
use rentnerproxy_app_catalog::CatalogError;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use time::{Duration, OffsetDateTime, UtcOffset, format_description::well_known::Rfc3339};

use crate::ipc::MAX_GENERATION;

const TIMESTAMP: &str = "metadata/timestamp.json";
const TARGETS_RENEWAL: Duration = Duration::days(14);
const SNAPSHOT_RENEWAL: Duration = Duration::days(2);
const SNAPSHOT_LIFETIME: Duration = Duration::days(7);
const TIMESTAMP_RENEWAL: Duration = Duration::hours(36);
const TIMESTAMP_LIFETIME: Duration = Duration::days(2);

type Result<T> = std::result::Result<T, CatalogError>;

fn invalid() -> CatalogError {
    CatalogError::new("Invalid verified catalog metadata for renewal")
}

#[derive(Clone, Deserialize, Serialize)]
struct Link {
    hashes: BTreeMap<String, String>,
    length: usize,
    version: u64,
}

#[derive(Deserialize)]
struct Envelope {
    signed: OnlineRole,
}

#[derive(Deserialize)]
struct OnlineRole {
    expires: String,
    version: u64,
    #[serde(default)]
    meta: BTreeMap<String, Link>,
}

impl OnlineRole {
    fn expiry(&self) -> Result<OffsetDateTime> {
        OffsetDateTime::parse(&self.expires, &Rfc3339).map_err(|_| invalid())
    }

    fn next_version(&self) -> Result<u64> {
        self.version
            .checked_add(1)
            .filter(|v| *v <= MAX_GENERATION)
            .ok_or_else(invalid)
    }
}

#[derive(Default)]
pub(crate) struct ReadMetadata {
    root: Vec<u8>,
    timestamp: Vec<u8>,
    snapshot: Vec<u8>,
    targets: Vec<u8>,
}

impl ReadMetadata {
    pub(crate) fn retain(&mut self, path: &str, bytes: &[u8]) {
        if !path.starts_with("metadata/") {
            return;
        }
        let destination = if path == TIMESTAMP {
            &mut self.timestamp
        } else if path.ends_with(".root.json") {
            &mut self.root
        } else if path.ends_with(".snapshot.json") {
            &mut self.snapshot
        } else if path.ends_with(".targets.json") {
            &mut self.targets
        } else {
            return;
        };
        destination.clear();
        destination.extend_from_slice(bytes);
    }

    // Called only after read_catalog has verified every retained role and link.
    pub(crate) fn verified(self) -> Result<Metadata> {
        let parse = |bytes| {
            serde_json::from_slice::<Envelope>(bytes)
                .map(|wire| wire.signed)
                .map_err(|_| invalid())
        };
        Ok(Metadata {
            root: serde_json::from_slice(&self.root).map_err(|_| invalid())?,
            root_bytes: self.root,
            timestamp: parse(&self.timestamp)?,
            snapshot: parse(&self.snapshot)?,
            targets: parse(&self.targets)?,
        })
    }
}

pub(crate) struct Metadata {
    root: Value,
    root_bytes: Vec<u8>,
    timestamp: OnlineRole,
    snapshot: OnlineRole,
    targets: OnlineRole,
}

pub(crate) struct Keys {
    snapshot: SigningKey,
    timestamp: SigningKey,
}

impl Keys {
    pub(crate) fn from_pem(snapshot: &str, timestamp: &str) -> Result<Self> {
        let parse = |pem| {
            SigningKey::from_pkcs8_pem(pem)
                .map_err(|_| CatalogError::new("Invalid Ed25519 PKCS#8 renewal key"))
        };
        Ok(Self {
            snapshot: parse(snapshot)?,
            timestamp: parse(timestamp)?,
        })
    }
}

impl Metadata {
    pub(crate) fn targets_due(
        &self,
        now: OffsetDateTime,
        next_root: Option<&[u8]>,
    ) -> Result<bool> {
        Ok(next_root.is_some_and(|root| root != self.root_bytes)
            || self.targets.expiry()? - now <= TARGETS_RENEWAL)
    }

    pub(crate) fn renew(
        &self,
        keys: &Keys,
        now: OffsetDateTime,
    ) -> Result<BTreeMap<String, Vec<u8>>> {
        let expiry = self.root["signed"]["expires"]
            .as_str()
            .ok_or_else(invalid)?;
        if OffsetDateTime::parse(expiry, &Rfc3339).map_err(|_| invalid())? <= now {
            return Err(CatalogError::new("Expired root"));
        }
        let snapshot_id = self.authorized_key("snapshot", &keys.snapshot)?;
        let timestamp_id = self.authorized_key("timestamp", &keys.timestamp)?;
        let snapshot_due = self.snapshot.expiry()? - now <= SNAPSHOT_RENEWAL;
        let timestamp_due = self.timestamp.expiry()? - now <= TIMESTAMP_RENEWAL;
        let mut files = BTreeMap::new();
        if !snapshot_due && !timestamp_due {
            return Ok(files);
        }
        let targets_validity = self.targets.expiry()? - now;
        if targets_validity < TIMESTAMP_LIFETIME
            || (snapshot_due && targets_validity < SNAPSHOT_LIFETIME)
        {
            return Err(CatalogError::new(
                "Targets maintenance is required before renewal",
            ));
        }

        let snapshot_link = if snapshot_due {
            let version = self.snapshot.next_version()?;
            let signed = sign_link(
                "snapshot",
                "targets.json",
                self.snapshot.meta.get("targets.json").ok_or_else(invalid)?,
                version,
                now.checked_add(SNAPSHOT_LIFETIME).ok_or_else(invalid)?,
                &keys.snapshot,
                snapshot_id,
            )?;
            let link = Link {
                hashes: BTreeMap::from([("sha256".into(), hex::encode(Sha256::digest(&signed)))]),
                length: signed.len(),
                version,
            };
            files.insert(format!("metadata/{version}.snapshot.json"), signed);
            link
        } else {
            self.timestamp
                .meta
                .get("snapshot.json")
                .ok_or_else(invalid)?
                .clone()
        };

        files.insert(
            TIMESTAMP.into(),
            sign_link(
                "timestamp",
                "snapshot.json",
                &snapshot_link,
                self.timestamp.next_version()?,
                now.checked_add(TIMESTAMP_LIFETIME).ok_or_else(invalid)?,
                &keys.timestamp,
                timestamp_id,
            )?,
        );
        Ok(files)
    }

    fn authorized_key(&self, role: &str, key: &SigningKey) -> Result<&str> {
        let root = &self.root["signed"];
        let policy = &root["roles"][role];
        let public = hex::encode(key.verifying_key().as_bytes());
        if policy["threshold"].as_u64() == Some(1)
            && let Some(id) = policy["keyids"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .find(|id| root["keys"][*id]["keyval"]["public"].as_str() == Some(public.as_str()))
        {
            return Ok(id);
        }
        Err(CatalogError::new(format!(
            "Signing key is not authorized for {role}"
        )))
    }
}

// The signed fields and nested link fields are in canonical JSON key order.
// Leaves are fixed ASCII identifiers, timestamps, verified hashes, and integers.
#[derive(Serialize)]
struct SignedLink<'a> {
    #[serde(rename = "_type")]
    role: &'a str,
    expires: String,
    meta: BTreeMap<&'a str, &'a Link>,
    spec_version: &'static str,
    version: u64,
}

fn sign_link(
    role: &str,
    name: &str,
    link: &Link,
    version: u64,
    expiry: OffsetDateTime,
    key: &SigningKey,
    id: &str,
) -> Result<Vec<u8>> {
    let expires = expiry
        .to_offset(UtcOffset::UTC)
        .replace_nanosecond(0)
        .map_err(|_| invalid())?
        .format(&Rfc3339)
        .map_err(|_| invalid())?;
    let signed = SignedLink {
        role,
        expires,
        meta: BTreeMap::from([(name, link)]),
        spec_version: "1.0.0",
        version,
    };
    let canonical = serde_json::to_vec(&signed).map_err(|_| invalid())?;
    let signature = hex::encode(key.sign(&canonical).to_bytes());
    serde_json::to_vec(&json!({"signed": signed, "signatures": [{"keyid": id, "sig": signature}]}))
        .map_err(|_| invalid())
}
