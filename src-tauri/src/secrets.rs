//! Saved session passwords, kept only in the system keyring (Secret Service on Linux).
//!
//! Secrets are addressed by the saved session id. They never leave the backend:
//! the frontend can only ask whether one exists, delete it, or connect with it.

use std::collections::HashMap;
use std::sync::Arc;
#[cfg(test)]
use std::sync::Mutex;
use std::time::Duration;

/// Keyring service under which every PlexusTerm secret is stored.
pub const SERVICE: &str = "dev.plexusterm.app";

#[derive(Debug, thiserror::Error, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SecretError {
    #[error("the system keyring is not available")]
    Unavailable,
    #[error("system keyring error: {message}")]
    Keyring { message: String },
}

/// Where saved passwords live. Implementations may block (D-Bus round trips),
/// so async code goes through [`run`].
pub trait SecretStore: Send + Sync {
    /// Whether the store can be used at all (e.g. a Secret Service is running).
    fn available(&self) -> bool;
    fn get(&self, id: &str) -> Result<Option<String>, SecretError>;
    /// Creates or replaces the secret of `id`; `label` is what keyring UIs show.
    fn set(&self, id: &str, label: &str, secret: &str) -> Result<(), SecretError>;
    /// Deletes the secret of `id`; deleting a missing secret succeeds.
    fn delete(&self, id: &str) -> Result<(), SecretError>;
}

pub type SharedSecrets = Arc<dyn SecretStore>;

/// Runs a store operation on the blocking pool so the async runtime never waits on D-Bus.
pub async fn run<T: Send + 'static>(
    store: &SharedSecrets,
    op: impl FnOnce(&dyn SecretStore) -> Result<T, SecretError> + Send + 'static,
) -> Result<T, SecretError> {
    let store = store.clone();
    tokio::task::spawn_blocking(move || op(&*store))
        .await
        .map_err(|err| SecretError::Keyring {
            message: err.to_string(),
        })?
}

/// A store that is never available (the default until a real one is configured).
pub struct NoStore;

impl SecretStore for NoStore {
    fn available(&self) -> bool {
        false
    }
    fn get(&self, _id: &str) -> Result<Option<String>, SecretError> {
        Ok(None)
    }
    fn set(&self, _id: &str, _label: &str, _secret: &str) -> Result<(), SecretError> {
        Err(SecretError::Unavailable)
    }
    fn delete(&self, _id: &str) -> Result<(), SecretError> {
        Ok(())
    }
}

/// The user's keyring through the Secret Service D-Bus API.
pub struct KeyringStore {
    service: String,
}

impl Default for KeyringStore {
    fn default() -> Self {
        Self::with_service(SERVICE)
    }
}

/// Maps keyring errors to messages that never carry secret bytes.
fn keyring_error(err: keyring_core::Error) -> SecretError {
    let message = match err {
        keyring_core::Error::BadEncoding(_) | keyring_core::Error::BadDataFormat(..) => {
            "the saved secret is malformed".to_string()
        }
        keyring_core::Error::Ambiguous(items) => {
            format!("{} keyring items match this session", items.len())
        }
        keyring_core::Error::NoDefaultStore => return SecretError::Unavailable,
        other => other.to_string(),
    };
    SecretError::Keyring { message }
}

impl KeyringStore {
    pub fn with_service(service: &str) -> Self {
        Self {
            service: service.to_string(),
        }
    }

    fn entry(&self, id: &str, label: Option<&str>) -> Result<keyring_core::Entry, SecretError> {
        // Installs the platform's store (Secret Service, Windows or Apple) as keyring-core's default store, once.
        if keyring::Entry::store_status().is_err() {
            return Err(SecretError::Unavailable);
        }
        let modifiers = label.and_then(|label| entry_modifiers(std::env::consts::OS, label));
        let entry = match modifiers {
            Some(modifiers) => {
                keyring_core::Entry::new_with_modifiers(&self.service, id, &modifiers)
            }
            None => keyring_core::Entry::new(&self.service, id),
        };
        entry.map_err(keyring_error)
    }
}

/// The modifiers that give a new keyring item `label` on platform `os`. Only the Secret
/// Service store (Unix except Apple and Android) knows `label`; the Windows and Apple stores
/// reject unknown modifiers, so their items go without one.
fn entry_modifiers<'a>(os: &str, label: &'a str) -> Option<HashMap<&'static str, &'a str>> {
    match os {
        "windows" | "macos" | "ios" | "android" => None,
        _ => Some(HashMap::from([("label", label)])),
    }
}

impl SecretStore for KeyringStore {
    fn available(&self) -> bool {
        keyring::Entry::store_status().is_ok()
    }

    fn get(&self, id: &str) -> Result<Option<String>, SecretError> {
        match self.entry(id, None)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring_core::Error::NoEntry) => Ok(None),
            Err(err) => Err(keyring_error(err)),
        }
    }

    fn set(&self, id: &str, label: &str, secret: &str) -> Result<(), SecretError> {
        // Updated in place: deleting first could lose the old secret if the write then
        // failed. Secret Service keeps the label of an existing item, so it may show an
        // old user@host:port; editing those forgets the secret anyway, so a new item
        // (with a fresh label) is created the next time the password is saved.
        self.entry(id, Some(label))?
            .set_password(secret)
            .map_err(keyring_error)
    }

    fn delete(&self, id: &str) -> Result<(), SecretError> {
        match self.entry(id, None)?.delete_credential() {
            Ok(()) | Err(keyring_core::Error::NoEntry) => Ok(()),
            Err(err) => Err(keyring_error(err)),
        }
    }
}

/// What to do with the saved password of a session once a login succeeded.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PasswordStorage {
    /// Save the typed password in the keyring.
    Remember { session_id: String, label: String },
    /// Delete the saved password.
    Forget { session_id: String },
}

const SAVED_PASSWORD_VERSION: u32 = 1;

/// Keyring value of a saved password: the password bound to the endpoint it was
/// typed for, so it is never sent anywhere else (e.g. after the session was edited).
/// The endpoint is any normalized string naming where the password goes, such as
/// SSH's `user@host:port`. Deliberately not `Debug`.
#[derive(serde::Serialize, serde::Deserialize)]
struct SavedPassword {
    v: u32,
    endpoint: String,
    password: String,
}

impl SavedPassword {
    fn encode(endpoint: String, password: String) -> String {
        serde_json::to_string(&Self {
            v: SAVED_PASSWORD_VERSION,
            endpoint,
            password,
        })
        .expect("a struct of strings always serializes")
    }
}

/// The password when keyring `value` was saved for `endpoint`. Values saved for another
/// endpoint, in another format or as plain text (older builds) yield `None`.
pub(crate) fn saved_password_for(value: &str, endpoint: &str) -> Option<String> {
    let saved: SavedPassword = serde_json::from_str(value).ok()?;
    (saved.v == SAVED_PASSWORD_VERSION && saved.endpoint == endpoint).then_some(saved.password)
}

/// Saves or forgets the session's password after a successful login to `endpoint`. A
/// keyring failure does not fail the login: it becomes the returned warning, which never
/// contains the password.
pub(crate) async fn apply_storage(
    secrets: &SharedSecrets,
    storage: Option<PasswordStorage>,
    typed_password: Option<String>,
    endpoint: String,
    timeout: Duration,
) -> Option<String> {
    let (failure, result) = match (storage, typed_password) {
        (Some(PasswordStorage::Remember { session_id, label }), Some(password)) => {
            let value = SavedPassword::encode(endpoint, password);
            let update = run(secrets, move |s| s.set(&session_id, &label, &value));
            (
                "The password could not be saved in the system keyring",
                bounded(timeout, update).await,
            )
        }
        (Some(PasswordStorage::Forget { session_id }), _) => {
            let update = run(secrets, move |s| s.delete(&session_id));
            (
                "The saved password could not be removed from the system keyring",
                bounded(timeout, update).await,
            )
        }
        _ => return None,
    };
    result.err().map(|reason| format!("{failure}: {reason}"))
}

/// Runs a keyring update for at most `timeout`; the error is a reason for the user.
async fn bounded(
    timeout: Duration,
    update: impl std::future::Future<Output = Result<(), SecretError>>,
) -> Result<(), String> {
    // On timeout the blocking keyring call keeps running in the background and may
    // still complete once the keyring is unlocked; the connection goes on regardless.
    match tokio::time::timeout(timeout, update).await {
        Ok(result) => result.map_err(|err| err.to_string()),
        Err(_) => Err("the system keyring did not respond in time (it may be locked)".into()),
    }
}

/// In-memory store for tests; it also records labels.
#[cfg(test)]
#[derive(Default)]
pub struct MemoryStore {
    entries: Mutex<HashMap<String, (String, String)>>,
}

#[cfg(test)]
impl MemoryStore {
    pub fn shared() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn label(&self, id: &str) -> Option<String> {
        self.entries
            .lock()
            .unwrap()
            .get(id)
            .map(|(label, _)| label.clone())
    }
}

#[cfg(test)]
impl SecretStore for MemoryStore {
    fn available(&self) -> bool {
        true
    }
    fn get(&self, id: &str) -> Result<Option<String>, SecretError> {
        Ok(self
            .entries
            .lock()
            .unwrap()
            .get(id)
            .map(|(_, secret)| secret.clone()))
    }
    fn set(&self, id: &str, label: &str, secret: &str) -> Result<(), SecretError> {
        self.entries
            .lock()
            .unwrap()
            .insert(id.into(), (label.into(), secret.into()));
        Ok(())
    }
    fn delete(&self, id: &str) -> Result<(), SecretError> {
        self.entries.lock().unwrap().remove(id);
        Ok(())
    }
}

/// A keyring that never answers writes until the returned sender is dropped,
/// like a locked Secret Service waiting on its unlock dialog (tests).
#[cfg(test)]
pub struct BlockingStore {
    release: Mutex<std::sync::mpsc::Receiver<()>>,
}

#[cfg(test)]
impl BlockingStore {
    pub fn new() -> (Arc<Self>, std::sync::mpsc::Sender<()>) {
        let (tx, rx) = std::sync::mpsc::channel();
        let store = Self {
            release: Mutex::new(rx),
        };
        (Arc::new(store), tx)
    }

    fn wait(&self) -> Result<(), SecretError> {
        // Returns once the sender is dropped (or sends).
        let _ = self.release.lock().unwrap().recv();
        Err(SecretError::Keyring {
            message: "released".into(),
        })
    }
}

#[cfg(test)]
impl SecretStore for BlockingStore {
    fn available(&self) -> bool {
        true
    }
    fn get(&self, _id: &str) -> Result<Option<String>, SecretError> {
        Ok(None)
    }
    fn set(&self, _id: &str, _label: &str, _secret: &str) -> Result<(), SecretError> {
        self.wait()
    }
    fn delete(&self, _id: &str) -> Result<(), SecretError> {
        self.wait()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An endpoint that is not `user@host:port`, as RDP sessions will use.
    const RDP_ENDPOINT: &str = r"rdp:CORP\alice@desk.example:3389";
    const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

    fn remember_s1() -> Option<PasswordStorage> {
        Some(PasswordStorage::Remember {
            session_id: "s1".into(),
            label: "PlexusTerm RDP".into(),
        })
    }

    #[tokio::test]
    async fn remember_binds_the_password_to_any_endpoint_string() {
        let memory = MemoryStore::shared();
        let store: SharedSecrets = memory.clone();
        let warning = apply_storage(
            &store,
            remember_s1(),
            Some("pw".into()),
            RDP_ENDPOINT.into(),
            TIMEOUT,
        )
        .await;
        assert_eq!(warning, None);
        assert_eq!(memory.label("s1").as_deref(), Some("PlexusTerm RDP"));
        let value = memory.get("s1").unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&value).unwrap(),
            serde_json::json!({"v": 1, "endpoint": RDP_ENDPOINT, "password": "pw"})
        );
        assert_eq!(
            saved_password_for(&value, RDP_ENDPOINT).as_deref(),
            Some("pw")
        );
        // Never handed to another endpoint, e.g. the SSH form of the same user and host.
        assert_eq!(saved_password_for(&value, "alice@desk.example:3389"), None);
        assert_eq!(saved_password_for("pw", RDP_ENDPOINT), None);
    }

    #[tokio::test]
    async fn remember_without_a_typed_password_and_no_storage_change_nothing() {
        let memory = MemoryStore::shared();
        let store: SharedSecrets = memory.clone();
        store.set("s1", "l", "old").unwrap();
        assert_eq!(
            apply_storage(&store, remember_s1(), None, RDP_ENDPOINT.into(), TIMEOUT).await,
            None
        );
        assert_eq!(
            apply_storage(
                &store,
                None,
                Some("pw".into()),
                RDP_ENDPOINT.into(),
                TIMEOUT
            )
            .await,
            None
        );
        assert_eq!(store.get("s1").unwrap().as_deref(), Some("old"));
    }

    #[tokio::test]
    async fn forget_deletes_the_secret_of_any_endpoint() {
        let memory = MemoryStore::shared();
        let store: SharedSecrets = memory.clone();
        store.set("s1", "l", "old").unwrap();
        let forget = Some(PasswordStorage::Forget {
            session_id: "s1".into(),
        });
        assert_eq!(
            apply_storage(&store, forget, None, RDP_ENDPOINT.into(), TIMEOUT).await,
            None
        );
        assert_eq!(store.get("s1").unwrap(), None);
    }

    #[tokio::test]
    async fn a_keyring_failure_is_a_warning_without_the_password() {
        let store: SharedSecrets = Arc::new(NoStore);
        let warning = apply_storage(
            &store,
            remember_s1(),
            Some("hunter2".into()),
            RDP_ENDPOINT.into(),
            TIMEOUT,
        )
        .await
        .unwrap();
        assert_eq!(
            warning,
            "The password could not be saved in the system keyring: the system keyring is not available"
        );
        assert!(!warning.contains("hunter2"));
    }

    #[tokio::test]
    async fn a_keyring_that_does_not_answer_becomes_a_timeout_warning() {
        let (blocking, release) = BlockingStore::new();
        let store: SharedSecrets = blocking;
        let forget = Some(PasswordStorage::Forget {
            session_id: "s1".into(),
        });
        let warning = apply_storage(
            &store,
            forget,
            None,
            RDP_ENDPOINT.into(),
            std::time::Duration::from_millis(50),
        )
        .await;
        assert_eq!(
            warning.as_deref(),
            Some(
                "The saved password could not be removed from the system keyring: the system keyring did not respond in time (it may be locked)"
            )
        );
        drop(release);
    }

    #[tokio::test]
    async fn ssh_endpoint_keeps_the_stored_format() {
        let memory = MemoryStore::shared();
        let store: SharedSecrets = memory.clone();
        let remember = Some(PasswordStorage::Remember {
            session_id: "s1".into(),
            label: "PlexusTerm: u@h:22".into(),
        });
        let warning = apply_storage(
            &store,
            remember,
            Some("pw".into()),
            "u@h:22".into(),
            TIMEOUT,
        )
        .await;
        assert_eq!(warning, None);
        assert_eq!(
            memory.get("s1").unwrap().as_deref(),
            Some(r#"{"v":1,"endpoint":"u@h:22","password":"pw"}"#)
        );
        // The version gate: a value in another format is never handed out.
        assert_eq!(
            saved_password_for(r#"{"v":2,"endpoint":"u@h:22","password":"pw"}"#, "u@h:22"),
            None
        );
    }

    #[tokio::test]
    async fn run_uses_the_blocking_pool_on_a_current_thread_runtime() {
        let store: SharedSecrets = MemoryStore::shared();
        run(&store, |s| s.set("s1", "label", "pw")).await.unwrap();
        let got = run(&store, |s| s.get("s1")).await.unwrap();
        assert_eq!(got.as_deref(), Some("pw"));
        run(&store, |s| s.delete("s1")).await.unwrap();
        run(&store, |s| s.delete("s1")).await.unwrap();
        assert_eq!(run(&store, |s| s.get("s1")).await.unwrap(), None);
    }

    #[test]
    fn only_secret_service_platforms_get_a_label_modifier() {
        let label = |os| entry_modifiers(os, "PlexusTerm AI key (OpenCode Go)");
        for os in ["linux", "freebsd", "openbsd"] {
            assert_eq!(
                label(os),
                Some(HashMap::from([(
                    "label",
                    "PlexusTerm AI key (OpenCode Go)"
                )])),
                "{os}"
            );
        }
        // The Windows and Apple stores reject unknown modifiers ("unknown key").
        for os in ["windows", "macos", "ios", "android"] {
            assert_eq!(label(os), None, "{os}");
        }
    }

    #[test]
    fn no_store_is_unavailable_and_never_stores() {
        assert!(!NoStore.available());
        assert!(matches!(
            NoStore.set("s1", "l", "pw"),
            Err(SecretError::Unavailable)
        ));
        assert_eq!(NoStore.get("s1").unwrap(), None);
    }

    #[test]
    fn errors_serialize_with_a_kind_tag_and_no_secret_bytes() {
        let err = keyring_error(keyring_core::Error::BadEncoding(b"hunter2".to_vec()));
        let json = serde_json::to_string(&err).unwrap();
        assert!(!json.contains("hunter2"), "{json}");
        assert!(json.contains(r#""kind":"keyring""#), "{json}");
    }

    /// Writes to the real keyring under a throwaway service and removes what it created.
    /// Run with `cargo test --lib -- --ignored real_keyring`.
    #[test]
    #[ignore = "touches the user's real keyring"]
    fn real_keyring_round_trip() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let store = KeyringStore::with_service(&format!("dev.plexusterm.test.{nonce}"));
        assert!(store.available(), "no Secret Service on this machine");
        store.set("s1", "PlexusTerm test", "pw").unwrap();
        let got = store.get("s1");
        store.delete("s1").unwrap();
        assert_eq!(got.unwrap().as_deref(), Some("pw"));
        assert_eq!(store.get("s1").unwrap(), None);
    }
}
