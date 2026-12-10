//! Pinned RDP server certificates (R6): the SHA-256 of each host's certificate
//! SubjectPublicKeyInfo, kept in `rdp_known_hosts.json` in the app config dir.
//!
//! Entries are keyed `host:port` (IPv6 in brackets) and hold the fingerprint, the subject it was
//! trusted under and when it was first seen. Pinning the subject public key rather than the
//! certificate means a renewal that keeps the key does not prompt (R6b).
//!
//! A file that cannot be read is an error, not an empty list: treating it as empty would silently
//! drop every pin and ask the user to trust each host again (fail open). A changed key is refused
//! until the user forgets the entry (Settings → Known RDP hosts, R6b).

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// The file, in the app config dir.
pub const FILE: &str = "rdp_known_hosts.json";

/// Format version of the file; another version is unreadable rather than guessed at.
const VERSION: u32 = 1;

/// A pinned host (R6): what Settings → Known RDP hosts lists.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownHost {
    /// `AA:BB:…`, upper case, over the DER-encoded SubjectPublicKeyInfo.
    pub spki_sha256: String,
    /// The certificate's subject when it was trusted (RFC 4514).
    pub subject: String,
    /// Unix seconds: when the pin was first stored.
    pub first_seen: u64,
}

/// A keyring-adjacent cache that could not be read or written. Never carries certificate bytes.
#[derive(Debug)]
pub struct StoreError(pub String);

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct File {
    v: u32,
    hosts: BTreeMap<String, KnownHost>,
}

/// The known hosts, read from `path` and written back through it.
pub struct KnownHosts {
    path: PathBuf,
    hosts: BTreeMap<String, KnownHost>,
}

impl KnownHosts {
    /// Reads the file; a missing one is an empty list, an unreadable or malformed one is an error.
    pub fn load(path: impl Into<PathBuf>) -> Result<Self, StoreError> {
        let path = path.into();
        let hosts = match std::fs::read(&path) {
            Ok(bytes) => {
                let file: File = serde_json::from_slice(&bytes).map_err(|err| {
                    StoreError(format!("{} is unreadable: {err}", path.display()))
                })?;
                if file.v != VERSION {
                    return Err(StoreError(format!(
                        "{} has unsupported version {}",
                        path.display(),
                        file.v
                    )));
                }
                file.hosts
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => BTreeMap::new(),
            Err(err) => return Err(StoreError(format!("{}: {err}", path.display()))),
        };
        Ok(Self { path, hosts })
    }

    /// The pin of `address` (`host:port`), when one is stored.
    pub fn get(&self, address: &str) -> Option<&KnownHost> {
        self.hosts.get(address)
    }

    /// Every pinned host, sorted by address: what Settings → Known RDP hosts shows.
    pub fn list(&self) -> Vec<(String, KnownHost)> {
        self.hosts
            .iter()
            .map(|(address, host)| (address.clone(), host.clone()))
            .collect()
    }

    /// Pins `address` to `spki_sha256`. A host already pinned to another key is not overwritten
    /// here: it must be forgotten first (R6b).
    pub fn remember(
        &mut self,
        address: &str,
        spki_sha256: &str,
        subject: &str,
        now: u64,
    ) -> Result<(), StoreError> {
        match self.hosts.get(address) {
            Some(existing) if !existing.spki_sha256.eq_ignore_ascii_case(spki_sha256) => {
                return Err(StoreError(format!(
                    "{address} is already pinned to another certificate"
                )));
            }
            Some(_) => return Ok(()),
            None => {}
        }
        self.hosts.insert(
            address.to_string(),
            KnownHost {
                spki_sha256: normalize(spki_sha256),
                subject: subject.to_string(),
                first_seen: now,
            },
        );
        self.save()
    }

    /// Forgets `address`; true when a pin was there. A failed write keeps the in-memory pin, so
    /// the caller never believes it was removed when it was not.
    pub fn forget(&mut self, address: &str) -> Result<bool, StoreError> {
        if self.hosts.remove(address).is_none() {
            return Ok(false);
        }
        self.save()?;
        Ok(true)
    }

    fn save(&self) -> Result<(), StoreError> {
        let bytes = serde_json::to_vec_pretty(&File {
            v: VERSION,
            hosts: self.hosts.clone(),
        })
        .map_err(|err| StoreError(format!("the known hosts cannot be written: {err}")))?;
        write_private(&self.path, &bytes)
    }
}

/// A fingerprint in one shape (`AA:BB:…`), so a comparison never depends on how it was written.
pub fn normalize(fingerprint: &str) -> String {
    fingerprint
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .collect::<String>()
        .to_ascii_uppercase()
        .as_bytes()
        .chunks(2)
        .map(|pair| String::from_utf8_lossy(pair).into_owned())
        .collect::<Vec<_>>()
        .join(":")
}

/// Whether two fingerprints name the same key, however they are written.
pub fn same_fingerprint(a: &str, b: &str) -> bool {
    normalize(a) == normalize(b)
}

/// The pin state of the current time, in Unix seconds.
pub fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Writes through a temporary file of the same folder so a crash never leaves half a list, and
/// readable only by the user on Unix (the file names the hosts of the user's network).
fn write_private(path: &Path, bytes: &[u8]) -> Result<(), StoreError> {
    let dir = path
        .parent()
        .ok_or_else(|| StoreError(format!("{} has no folder", path.display())))?;
    std::fs::create_dir_all(dir).map_err(|err| StoreError(format!("{}: {err}", dir.display())))?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let tmp = path.with_extension("json.tmp");
    let result = (|| -> io::Result<()> {
        let mut file = options.open(&tmp)?;
        use std::io::Write as _;
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(&tmp, path)
    })();
    if let Err(err) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(StoreError(format!("{}: {err}", path.display())));
    }
    Ok(())
}
