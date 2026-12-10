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
//!
//! Every mutation reloads the file under a process-wide lock and writes it through a unique
//! temporary file in the same folder, so two connections that started at the same time never drop
//! each other's pins (R6).

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// The file, in the app config dir.
pub const FILE: &str = "rdp_known_hosts.json";

/// Format version of the file; another version is unreadable rather than guessed at.
const VERSION: u32 = 1;

/// The name a temporary file starts with, so one left behind by a crash is recognisable.
const TEMP_PREFIX: &str = ".rdp-known-hosts";
/// Serializes this process's mutations of the store: every one reloads the file under this lock and
/// writes it back, so two connections that loaded the same snapshot cannot drop each other's pins
/// (R6). One PlexusTerm process serves every window; the atomic rename covers other processes.
static STORE_MUTATION: Mutex<()> = Mutex::new(());

/// The store's mutation lock, kept usable after a panic: a poisoned lock says a mutation panicked,
/// not that the file is damaged (the write is one atomic rename).
fn lock_store() -> std::sync::MutexGuard<'static, ()> {
    STORE_MUTATION.lock().unwrap_or_else(|err| err.into_inner())
}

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
        let hosts = read_hosts(&path)?;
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
    /// here: it must be forgotten first (R6b). The file is read again first, so a pin another
    /// connection stored since this store was loaded is kept.
    pub fn remember(
        &mut self,
        address: &str,
        spki_sha256: &str,
        subject: &str,
        now: u64,
    ) -> Result<(), StoreError> {
        let _store = lock_store();
        self.reload()?;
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
        if let Err(err) = self.save() {
            // Nothing reached the file: the store goes back to what it holds.
            self.restore_on_failure();
            return Err(err);
        }
        Ok(())
    }

    /// Forgets `address`; true when a pin was there. The file is read again first, so a pin another
    /// connection stored meanwhile is kept and one it forgot is not brought back. A failed write
    /// leaves the pin in the file and in this store, so the caller never believes it was removed
    /// when it was not.
    pub fn forget(&mut self, address: &str) -> Result<bool, StoreError> {
        let _store = lock_store();
        self.reload()?;
        if !self.hosts.contains_key(address) {
            return Ok(false);
        }
        self.hosts.remove(address);
        if let Err(err) = self.save() {
            self.restore_on_failure();
            return Err(err);
        }
        Ok(true)
    }

    /// Re-reads the file, so a mutation never writes this store's stale snapshot back over another
    /// connection's change (R6).
    fn reload(&mut self) -> Result<(), StoreError> {
        self.hosts = read_hosts(&self.path)?;
        Ok(())
    }

    /// Puts the store back to the file's content after a failed write.
    fn restore_on_failure(&mut self) {
        let _ = self.reload();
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

/// The pins in `path`: a missing file is an empty list, an unreadable or malformed one is an error.
fn read_hosts(path: &Path) -> Result<BTreeMap<String, KnownHost>, StoreError> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let file: File = serde_json::from_slice(&bytes)
                .map_err(|err| StoreError(format!("{} is unreadable: {err}", path.display())))?;
            if file.v != VERSION {
                return Err(StoreError(format!(
                    "{} has unsupported version {}",
                    path.display(),
                    file.v
                )));
            }
            Ok(file.hosts)
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(err) => Err(StoreError(format!("{}: {err}", path.display()))),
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

/// Writes through a unique temporary file of the same folder, created exclusively and readable
/// only by the user on Unix (the file names the hosts of the user's network), so a crash never
/// leaves half a list and two writers never share one temporary file.
fn write_private(path: &Path, bytes: &[u8]) -> Result<(), StoreError> {
    let dir = path
        .parent()
        .ok_or_else(|| StoreError(format!("{} has no folder", path.display())))?;
    std::fs::create_dir_all(dir).map_err(|err| StoreError(format!("{}: {err}", dir.display())))?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(TEMP_PREFIX).suffix(".json.tmp");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        builder.permissions(std::fs::Permissions::from_mode(0o600));
    }
    let mut file = builder
        .tempfile_in(dir)
        .map_err(|err| StoreError(format!("{}: {err}", path.display())))?;
    let written = (|| -> io::Result<()> {
        use std::io::Write as _;
        file.write_all(bytes)?;
        file.as_file().sync_all()?;
        // The atomic rename; a failure drops the temporary file.
        file.persist(path).map_err(|err| err.error)?;
        Ok(())
    })();
    // A temporary file that could not be written or renamed is removed by its drop.
    written.map_err(|err| StoreError(format!("{}: {err}", path.display())))
}
