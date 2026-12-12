//! Pinned VNC servers (§9, R5, R6): the certificate a server presents is trusted by its
//! SubjectPublicKeyInfo fingerprint, kept in `vnc_known_hosts.json`, and checked **before any
//! credential is sent**.
//!
//! The store itself is RDP's ([`crate::rdp::known_hosts`]): one file per protocol, the same
//! versioned JSON, the same process-wide mutation lock, the same atomic private write, and the same
//! fail-closed read (a file that cannot be read is an error, never an empty list, which would ask the
//! user to trust every host again). Only the file name differs, and the reason each store exists.
//!
//! What the VNC side adds is the decision the pin makes, [`verify`], which runs inside the TLS
//! session of a VeNCrypt X.509 sub-type before the password or the user name is written:
//!
//! - a pinned host whose key matches connects, as it did before the pin existed;
//! - a host with no pin at all fails with [`VncError::UnknownHost`], carrying the fingerprint and the
//!   certificate's own fields for R6a's first-connection prompt;
//! - a pinned host whose key changed fails with [`VncError::CertificateChanged`], carrying both
//!   fingerprints: it is refused until the user forgets the pin (`vnc_forget_host`, R6b).
//!
//! The trust itself is stored by `vnc_trust_host`, never implicitly by a connection: a VNC server
//! sends no password-authenticated token bound to its key (unlike RDP's CredSSP), so the pin the
//! user accepted is the whole trust decision.

use crate::rdp::certificate::Presented;
use crate::rdp::session::CertificateInfo;

use super::VncError;

/// The pin store's file, in the app config dir. The JSON itself is
/// [`crate::rdp::known_hosts`]'s format (`{ v, hosts: { "host:port": { spkiSha256, subject,
/// firstSeen } } }`).
pub const FILE: &str = "vnc_known_hosts.json";

/// Reused as they are: the entry, the store, its error, the fingerprint helpers and the clock.
pub use crate::rdp::known_hosts::{KnownHost, KnownHosts, normalize, now_unix, same_fingerprint};

/// The certificate as the first-connection prompt shows it (R6a).
pub fn info(presented: &Presented) -> CertificateInfo {
    CertificateInfo {
        subject: presented.subject.clone(),
        issuer: presented.issuer.clone(),
        not_before: presented.not_before.clone(),
        not_after: presented.not_after.clone(),
        self_signed: presented.self_signed,
    }
}

/// Whether `presented` may be used, given the pin of its host (§9, R5, R6a–R6b): `Ok(())` when the
/// pin matches, [`VncError::UnknownHost`] on first use (the tab prompts, and `vnc_trust_host`
/// stores the pin) and [`VncError::CertificateChanged`] when the pinned key is not the one presented.
pub fn verify(pin: Option<&KnownHost>, presented: &Presented) -> Result<(), VncError> {
    match pin {
        Some(pin) if same_fingerprint(&pin.spki_sha256, &presented.spki_sha256) => Ok(()),
        Some(pin) => Err(VncError::CertificateChanged {
            old: normalize(&pin.spki_sha256),
            new: presented.spki_sha256.clone(),
        }),
        None => Err(VncError::UnknownHost {
            fingerprint: presented.spki_sha256.clone(),
            certificate: Box::new(info(presented)),
        }),
    }
}
