//! Which running PlexusTerm owns the saved tabs (tabs.json, screens.json, the layout history):
//! the first one started, holding an exclusive lock on `instance.lock` in the config folder for
//! as long as it runs. Another PlexusTerm started meanwhile opens a new terminal and never reads
//! or writes them. The system drops the lock when the process ends, even when it crashes.

use std::fs::{File, OpenOptions};
use std::path::Path;

/// The lock file, in the config folder.
pub const LOCK_FILE: &str = "instance.lock";

/// Whether this process owns the saved tabs, and the lock that keeps it so.
pub struct Instance {
    pub primary: bool,
    _lock: Option<File>,
}

impl Instance {
    /// A launch given a folder or a workspace: it never restores nor saves tabs, so it leaves the
    /// lock to a PlexusTerm started later.
    pub fn without_tabs() -> Self {
        Self {
            primary: false,
            _lock: None,
        }
    }

    /// Takes the lock at `path`. A lock that cannot be tried (an unwritable folder) leaves this
    /// process the owner, as before locks existed.
    pub fn claim(path: &Path) -> Self {
        match try_lock(path) {
            Ok(Some(file)) => Self {
                primary: true,
                _lock: Some(file),
            },
            Ok(None) => Self {
                primary: false,
                _lock: None,
            },
            Err(_) => Self {
                primary: true,
                _lock: None,
            },
        }
    }
}

/// The locked file, or None when another process holds the lock.
fn try_lock(path: &Path) -> std::io::Result<Option<File>> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(e),
    }
}

/// Whether this PlexusTerm owns the saved tabs.
#[tauri::command]
pub fn instance_is_primary(instance: tauri::State<'_, Instance>) -> bool {
    instance.primary
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_first_claim_owns_the_tabs_until_it_ends() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config").join(LOCK_FILE);
        let first = Instance::claim(&path);
        assert!(first.primary);
        assert!(!Instance::claim(&path).primary);
        drop(first);
        assert!(Instance::claim(&path).primary);
    }

    #[test]
    fn a_lock_that_cannot_be_taken_leaves_the_tabs_to_this_process() {
        let dir = tempfile::tempdir().unwrap();
        // A folder where the file should be: it cannot be opened.
        let path = dir.path().join(LOCK_FILE);
        std::fs::create_dir(&path).unwrap();
        assert!(Instance::claim(&path).primary);
    }
}
