//! Windows parts of the native launcher (R17): the session-only `TERMSRV/<host>` credential
//! `mstsc` reads, and the owner-only ACL of the folder connection files go to.

use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr::null_mut;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use windows_sys::Win32::Foundation::{FILETIME, HLOCAL, LocalFree};
use windows_sys::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::Credentials::{
    CRED_PERSIST_SESSION, CRED_TYPE_DOMAIN_PASSWORD, CREDENTIALW, CredDeleteW, CredEnumerateW,
    CredFree, CredReadW, CredWriteW,
};
use windows_sys::Win32::Security::{
    DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
    SetFileSecurityW,
};
use windows_sys::Win32::System::SystemInformation::GetSystemTimeAsFileTime;

use super::native::{CredentialLeases, CredentialStore, WindowsCredential, Written};

/// The comment that tags credentials PlexusTerm wrote, so only those are ever deleted.
const COMMENT: &str = "PlexusTerm: temporary credential for one Remote Desktop launch";

/// Only the folder's owner, with inheritance to the files created in it; inherited entries
/// from the profile are dropped (protected DACL).
const OWNER_ONLY_SDDL: &str = "D:P(A;OICI;FA;;;OW)";

/// FILETIME ticks (100 ns) per second.
const TICKS_PER_SECOND: u64 = 10_000_000;

fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain(std::iter::once(0)).collect()
}

/// A NUL-terminated UTF-16 string from the credential API.
///
/// # Safety
/// `ptr` must be null or point to a NUL-terminated UTF-16 string.
unsafe fn read_wide(ptr: *const u16) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    let mut len = 0usize;
    // SAFETY: the caller guarantees a NUL terminator, so every offset up to it is readable.
    while unsafe { *ptr.add(len) } != 0 {
        len += 1;
    }
    // SAFETY: `len` units were just read from `ptr`.
    let units = unsafe { std::slice::from_raw_parts(ptr, len) };
    String::from_utf16(units).ok()
}

/// A credential returned by `CredReadW`, freed with `CredFree`.
struct ReadCredential(*mut CREDENTIALW);

impl ReadCredential {
    fn is_ours(&self) -> bool {
        // SAFETY: the pointer came from a successful CredReadW and lives until CredFree.
        unsafe { is_ours(&*self.0) }
    }
}

impl Drop for ReadCredential {
    fn drop(&mut self) {
        // SAFETY: the pointer came from CredReadW and is freed exactly once.
        unsafe { CredFree(self.0.cast()) };
    }
}

/// Whether `credential` carries PlexusTerm's tag.
///
/// # Safety
/// `credential.Comment` must be null or a NUL-terminated UTF-16 string (true for credentials
/// returned by the credential API).
unsafe fn is_ours(credential: &CREDENTIALW) -> bool {
    // SAFETY: guaranteed by the caller.
    unsafe { read_wide(credential.Comment) }.as_deref() == Some(COMMENT)
}

fn read(target: &str) -> Option<ReadCredential> {
    let name = wide(OsStr::new(target));
    let mut found: *mut CREDENTIALW = null_mut();
    // SAFETY: `name` is NUL-terminated and outlives the call; `found` is written by the call.
    let ok = unsafe { CredReadW(name.as_ptr(), CRED_TYPE_DOMAIN_PASSWORD, 0, &mut found) };
    // Lazily: a ReadCredential frees its pointer on drop, so one must exist only for a real
    // credential.
    (ok != 0 && !found.is_null()).then(|| ReadCredential(found))
}

/// Windows' credential manager, as the launcher's [`CredentialStore`].
struct SystemCredentials;

impl CredentialStore for SystemCredentials {
    fn write(&self, credential: &WindowsCredential) -> std::io::Result<Written> {
        write_credential(credential)
    }

    fn delete(&self, target: &str) {
        delete_credential(target);
    }
}

/// This process's leases on the credentials it writes (see [`CredentialLeases`]).
pub fn leases() -> &'static Arc<CredentialLeases> {
    static LEASES: OnceLock<Arc<CredentialLeases>> = OnceLock::new();
    LEASES.get_or_init(|| CredentialLeases::new(Box::new(SystemCredentials)))
}

/// Writes the session-only (`CRED_PERSIST_SESSION`) credential `mstsc` reads for the host.
pub fn write_credential(credential: &WindowsCredential) -> std::io::Result<Written> {
    if let Some(existing) = read(credential.target())
        && !existing.is_ours()
    {
        return Ok(Written::KeptExisting);
    }
    let mut target = wide(OsStr::new(credential.target()));
    let mut user = wide(OsStr::new(credential.username()));
    let mut comment = wide(OsStr::new(COMMENT));
    let blob = credential.password_utf16();
    let size = blob
        .len()
        .checked_mul(2)
        .and_then(|bytes| u32::try_from(bytes).ok())
        .ok_or_else(|| std::io::Error::other("the password is too long"))?;
    let record = CREDENTIALW {
        Type: CRED_TYPE_DOMAIN_PASSWORD,
        TargetName: target.as_mut_ptr(),
        Comment: comment.as_mut_ptr(),
        CredentialBlobSize: size,
        // CredWriteW only reads the blob.
        CredentialBlob: blob.as_ptr().cast::<u8>().cast_mut(),
        Persist: CRED_PERSIST_SESSION,
        UserName: user.as_mut_ptr(),
        ..Default::default()
    };
    // SAFETY: every pointer in `record` points into a buffer that outlives the call; the API
    // copies what it needs.
    if unsafe { CredWriteW(&record, 0) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(Written::Ours)
}

/// Deletes the credential for `target`, only if it is still the one PlexusTerm wrote.
pub fn delete_credential(target: &str) {
    if !read(target).is_some_and(|c| c.is_ours()) {
        return;
    }
    let name = wide(OsStr::new(target));
    // SAFETY: `name` is NUL-terminated and outlives the call.
    unsafe { CredDeleteW(name.as_ptr(), CRED_TYPE_DOMAIN_PASSWORD, 0) };
}

fn ticks(time: FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

/// Deletes PlexusTerm's tagged `TERMSRV/*` credentials written more than `older_than` ago.
pub fn delete_leftover_credentials(older_than: Duration) {
    let filter = wide(OsStr::new("TERMSRV/*"));
    let mut count = 0u32;
    let mut list: *mut *mut CREDENTIALW = null_mut();
    // SAFETY: `filter` is NUL-terminated and outlives the call; `count` and `list` are written.
    if unsafe { CredEnumerateW(filter.as_ptr(), 0, &mut count, &mut list) } == 0 || list.is_null() {
        return;
    }
    let mut now = FILETIME::default();
    // SAFETY: `now` is a valid FILETIME to write to.
    unsafe { GetSystemTimeAsFileTime(&mut now) };
    let now = ticks(now);
    let limit = older_than.as_secs().saturating_mul(TICKS_PER_SECOND);
    let mut targets = Vec::new();
    {
        // SAFETY: CredEnumerateW returned `count` valid credential pointers in `list`.
        let items = unsafe { std::slice::from_raw_parts(list, count as usize) };
        for &item in items {
            // SAFETY: each item is a valid credential until CredFree(list).
            let credential = unsafe { &*item };
            let old = now
                .checked_sub(ticks(credential.LastWritten))
                .is_some_and(|age| age > limit);
            // SAFETY: strings of an enumerated credential are NUL-terminated or null.
            if credential.Type == CRED_TYPE_DOMAIN_PASSWORD && old && unsafe { is_ours(credential) }
            {
                // SAFETY: as above.
                if let Some(target) = unsafe { read_wide(credential.TargetName) } {
                    targets.push(target);
                }
            }
        }
    }
    // SAFETY: `list` came from CredEnumerateW and is freed once, after its last use.
    unsafe { CredFree(list.cast()) };
    for target in targets {
        delete_credential(&target);
    }
}

/// Gives `dir` a protected DACL that only its owner can use.
pub fn restrict_to_owner(dir: &Path) -> std::io::Result<()> {
    let sddl = wide(OsStr::new(OWNER_ONLY_SDDL));
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: `sddl` is NUL-terminated; `descriptor` is written and freed with LocalFree below.
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let path = wide(dir.as_os_str());
    // SAFETY: `path` is NUL-terminated and `descriptor` is a valid security descriptor.
    let set = unsafe {
        SetFileSecurityW(
            path.as_ptr(),
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            descriptor,
        )
    };
    let result = if set == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    };
    // SAFETY: `descriptor` was allocated by the conversion above and is freed once.
    unsafe { LocalFree(descriptor as HLOCAL) };
    result
}
