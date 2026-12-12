//! The security choice of R5: which of the types a server offers a session may use, and when it must
//! refuse instead of falling back.
//!
//! # The order (R5)
//!
//! 1. **VeNCrypt with X.509** ([`super::vencrypt`]): 19, with the sub-types 262 `X509Plain`, 261
//!    `X509Vnc` and 260 `X509None`, over TLS, with the certificate's SubjectPublicKeyInfo pinned in
//!    `vnc_known_hosts.json` before any credential ([`super::known_hosts`]).
//! 2. **RSA-AES** (129, 5, 133, 13): named but not spoken by this version, so it is refused by name
//!    rather than silently downgraded. Its unencrypted variants (6, 130) count as no encryption.
//! 3. **Anonymous TLS**: rustls has no anonymous (EC)DH key exchange (vnc-prd §13 Q4), so the
//!    anonymous VeNCrypt sub-types (257, 258, 259) and the plain ones (256) are refused.
//! 4. **No encryption** (1 `None`, 2 `VNC Authentication`): only to a peer that is private (R5b), or
//!    when the session says `none`, or inside R5a's SSH tunnel — where the SSH leg is judged, not
//!    the VNC host — and never after a pin (see below).
//!
//! # What never happens
//!
//! - **No downgrade** (R5): once a host has a pin, a connection that offers no encryption at all is
//!   refused ([`VncError::Downgrade`]), whatever the session's `security` says. The user who wants
//!   that connection forgets the pin (Settings → Known VNC hosts) first.
//! - **No clear text on `tls` or `vencrypt`**: a session that asks for encryption fails
//!   ([`VncError::EncryptionRequired`]) instead of connecting in the clear.
//! - **No clear text to a public peer on `auto`** ([`VncError::InsecurePeer`]): R5b judges the peer
//!   the socket actually reached, never the host name.
//! - **No clear text through a tunnel refused**: R5b judges the SSH leg, which the SSH session
//!   authenticated with its own host-key policy, so the VNC stream inside it needs no encryption of
//!   its own — and VeNCrypt is still taken first when the server offers it (R5's order).
//! - **No unencrypted VeNCrypt `Plain`** (256) and no anonymous TLS, chosen by any setting.
//!
//! The decision is a pure function of what the server offered and what the session knows, so every
//! branch of R5, R5b and R6 is tested without a socket.

use super::VncError;
use super::rfb;
use super::session::VncSecurity;

/// Security type 19: VeNCrypt, whose version exchange and sub-types are [`super::vencrypt`].
pub const VENCRYPT: u8 = super::vencrypt::SECURITY_VENCRYPT;

/// The RSA-AES types that are encrypted (R5): 5 `RA2`, 13 `RA2` two-step, 129 `RA2_256` and 133
/// `RA2_256` two-step. They are named in a refusal, never spoken by this version. The unencrypted
/// variants (6, 130) are not here: R5 counts them as no encryption at all, so they reach the
/// clear-text rules.
pub const RSA_AES: [u8; 4] = [5, 13, 129, 133];

/// What a session authenticates with, once the choice is made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Choice {
    /// Type 19: [`super::vencrypt`] negotiates the sub-type and puts TLS under the RFB stream.
    VenCrypt,
    /// Type 2: VNC Authentication's DES challenge, in clear text.
    VncAuth,
    /// Type 1: nothing, in clear text.
    None,
}

/// What the choice depends on besides the offered types.
#[derive(Debug, Clone, Copy)]
pub struct Context {
    /// The session's `security` (R1): `auto`, `tls`, `vencrypt`, `ssh-tunnel` or `none`.
    pub setting: VncSecurity,
    /// The host has a pin in `vnc_known_hosts.json`: it was encrypted once (R5's downgrade rule).
    pub pinned: bool,
    /// Clear text may be used at all: the peer is in one of R5b's private ranges (judged on the
    /// socket's own peer address, after DNS) or the session says `none`. A session whose stream is an
    /// SSH tunnel does not need it: [`VncSecurity::SshTunnel`] allows clear text by itself (R5b).
    pub cleartext_allowed: bool,
    /// The session has a password to give (typed or saved).
    pub has_password: bool,
    /// The handshake version can carry VeNCrypt, which needs 3.7 or 3.8: a 3.3 server names one type
    /// and takes no answer, so VeNCrypt is not usable there.
    pub vencrypt: bool,
}

/// The type this session uses out of what the server offers, or why it refuses.
///
/// Every failure is typed for the tab: [`VncError::UnsupportedSecurity`] names the type in the way
/// (R6), [`VncError::InsecurePeer`] is R5b's clear-text refusal, [`VncError::EncryptionRequired`] a
/// session that asked for encryption the server does not offer, [`VncError::Downgrade`] a pinned
/// host that offers none, and [`VncError::PasswordRequired`] what asks the tab for a password.
pub fn choose(offered: &[u8], context: Context) -> Result<Choice, VncError> {
    let has = |kind: u8| offered.contains(&kind);
    // R5's last step is the session's own choice: clear text, on purpose. A pin refuses it: the user
    // forgets the pin first (R5's downgrade rule).
    if context.setting == VncSecurity::None {
        return if context.pinned {
            Err(VncError::Downgrade)
        } else {
            cleartext(offered, context)
        };
    }
    // R5's steps 1 to 3: VeNCrypt first, then the encrypted types this client does not speak — by
    // name, never a quiet step down to clear text.
    if has(VENCRYPT) {
        return if context.vencrypt {
            Ok(Choice::VenCrypt)
        } else {
            Err(VncError::UnsupportedSecurity {
                requested: rfb::security_name(VENCRYPT),
            })
        };
    }
    if let Some(kind) = rsa_aes(offered) {
        return Err(VncError::UnsupportedSecurity {
            requested: rfb::security_name(kind),
        });
    }
    // R5's downgrade rule: a host that was encrypted once never connects in clear text again.
    if context.pinned {
        return Err(VncError::Downgrade);
    }
    // R5b: through an SSH tunnel the SSH leg is judged, not the VNC host: the tunnel is already
    // encrypted and its host key was checked, so the RFB stream inside it needs no encryption of its
    // own and the VNC host's address is never consulted (there is no socket of our own to judge).
    let cleartext_allowed = context.cleartext_allowed || context.setting == VncSecurity::SshTunnel;
    match context.setting {
        VncSecurity::Auto | VncSecurity::SshTunnel => {
            if cleartext_allowed {
                cleartext(offered, context)
            } else if offered
                .iter()
                .any(|kind| matches!(*kind, rfb::SECURITY_NONE | rfb::SECURITY_VNC_AUTH))
            {
                // R5b: clear text is what this server has, and the peer is not private.
                Err(VncError::InsecurePeer)
            } else {
                Err(unsupported(offered))
            }
        }
        // R5: a session that asks for encryption is refused, never connected in clear text.
        _ => Err(VncError::EncryptionRequired),
    }
}

/// Whether a session that chose VeNCrypt may fall back to VeNCrypt's own clear-text sub-types
/// (`VncAuth` 2, `None` 1) when the server offers no usable X.509 sub-type: the exact same rule as
/// top-level clear text (R5, R5b) — never after a pin, never on `tls`/`vencrypt`, and on `auto`
/// only to a private peer (`none` and `ssh-tunnel` allow clear text by themselves).
pub fn vencrypt_cleartext_allowed(context: Context) -> bool {
    if context.pinned {
        return false;
    }
    match context.setting {
        VncSecurity::None | VncSecurity::SshTunnel => true,
        VncSecurity::Auto => context.cleartext_allowed,
        VncSecurity::Tls | VncSecurity::Vencrypt => false,
    }
}

/// The clear-text type to use, or why clear text is refused: VNC Authentication when the server
/// offers it (a password is the safer of the two, and its absence is what asks the tab for one),
/// `None` otherwise.
fn cleartext(offered: &[u8], context: Context) -> Result<Choice, VncError> {
    let has = |kind: u8| offered.contains(&kind);
    if has(rfb::SECURITY_VNC_AUTH) {
        return if context.has_password {
            Ok(Choice::VncAuth)
        } else {
            Err(VncError::PasswordRequired)
        };
    }
    if has(rfb::SECURITY_NONE) {
        return Ok(Choice::None);
    }
    Err(unsupported(offered))
}

/// The refusal that names what the server asked for (R6).
fn unsupported(offered: &[u8]) -> VncError {
    VncError::UnsupportedSecurity {
        requested: offered
            .first()
            .map(|kind| rfb::security_name(*kind))
            .unwrap_or_else(|| "no security type".to_string()),
    }
}

/// The first RSA-AES type in `offered`, if any, so the refusal names it (R6, R5's step 2).
fn rsa_aes(offered: &[u8]) -> Option<u8> {
    offered.iter().copied().find(|kind| RSA_AES.contains(kind))
}
