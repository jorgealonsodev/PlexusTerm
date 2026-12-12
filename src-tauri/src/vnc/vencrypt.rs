//! VeNCrypt (security type 19) (R5): the version exchange, the sub-type choice, the TLS upgrade,
//! the pin check and the authentication inside it — plus, when no X.509 sub-type is usable and R5b
//! permits clear text, VeNCrypt's own clear-text sub-types (`VncAuth` 2 and `None` 1).
//!
//! # The protocol
//!
//! ```text
//! client: 0, 2                        (VeNCrypt 0.2)
//! server: 0, 2, ack                   (ack 0; anything else refuses the version)
//! server: count, count × U32          (the sub-types it supports)
//! client: U32 sub-type
//!   ── X.509 sub-types: TLS handshake, then: ──
//!   X509None  (260): SecurityResult
//!   X509Vnc   (261): 16-byte challenge → DES response → SecurityResult
//!   X509Plain (262): U32+user name, U32+password → SecurityResult
//!   ── Clear-text sub-types (only where R5b allows clear text, never after a pin): ──
//!   None      (1):   SecurityResult (on RFB 3.8)
//!   VncAuth   (2):   16-byte challenge → DES response → SecurityResult
//! ```
//!
//! # What this client does with it (R5)
//!
//! - It always prefers `X509Plain`, `X509Vnc` or `X509None`, in that order (a user name and a
//!   password make `Plain` the strongest; without either, the next one), and only one the server
//!   listed. Only when no X.509 sub-type is usable and the session permits clear text
//!   ([`super::security::vencrypt_cleartext_allowed`]: private peer on `auto`, `none`, or inside an
//!   SSH tunnel, and never after a pin) may it fall back to VeNCrypt's `VncAuth` (2) or `None` (1)
//!   without TLS. The clear-text `Plain` (256) and the anonymous-TLS sub-types (257, 258, 259) are
//!   never chosen: rustls has no anonymous key exchange (vnc-prd §13 Q4), and `TLSPlain` puts a
//!   password inside a session nobody authenticated. A server that offers nothing usable is refused
//!   by name (R6).
//! - The TLS certificate is accepted as a certificate and trusted only by its pinned
//!   SubjectPublicKeyInfo ([`super::known_hosts`]). The handshake signature is still verified with
//!   rustls' own algorithms ([`AnyCertificate`]), so replaying a pinned certificate without its
//!   private key fails the handshake rather than passing the pin.
//! - The pin is checked **before the first credential byte**: `X509Plain`'s user name and password
//!   and `X509Vnc`'s DES response are written only after it, so an unknown or changed certificate
//!   costs a prompt, never a password.

use std::sync::Arc;

use tokio::io::AsyncWriteExt as _;
use tokio_rustls::rustls;
use zeroize::Zeroize;

use crate::rdp::certificate;
use crate::rdp::known_hosts::KnownHost;
use crate::vnc::VncError;

use super::known_hosts;
use super::rfb::{self, Security, Transport, Version, Wire};

/// Security type 19: VeNCrypt (chosen by [`super::security`]).
pub const SECURITY_VENCRYPT: u8 = 19;

/// The VeNCrypt version this client speaks, as `[major, minor]`: 0.2, which has the sub-type list
/// and the acknowledgement byte.
pub const VERSION: [u8; 2] = [0, 2];

/// Sub-type 1: VeNCrypt's `None`, no TLS and no authentication. Chosen only where clear text is
/// allowed (R5b) and no X.509 sub-type is usable ([`choose_subtype`]).
pub const SUBTYPE_NONE: u32 = 1;
/// Sub-type 2: VeNCrypt's `VncAuth`, VNC Authentication's DES challenge without TLS. Chosen only
/// where clear text is allowed (R5b) and no X.509 sub-type is usable ([`choose_subtype`]).
pub const SUBTYPE_VNC_AUTH: u32 = 2;
/// Sub-type 256: `Plain`, a user name and a password in clear text. **Never chosen.**
pub const SUBTYPE_PLAIN: u32 = 256;
/// Sub-type 257: `TLSNone`, TLS with no server certificate. **Never chosen** (no anonymous TLS).
pub const SUBTYPE_TLS_NONE: u32 = 257;
/// Sub-type 258: `TLSVnc`, VNC Authentication inside anonymous TLS. **Never chosen.**
pub const SUBTYPE_TLS_VNC: u32 = 258;
/// Sub-type 259: `TLSPlain`, a password inside anonymous TLS. **Never chosen.**
pub const SUBTYPE_TLS_PLAIN: u32 = 259;
/// Sub-type 260: `X509None`, TLS with a certificate and no further authentication.
pub const SUBTYPE_X509_NONE: u32 = 260;
/// Sub-type 261: `X509Vnc`, VNC Authentication inside TLS with a certificate.
pub const SUBTYPE_X509_VNC: u32 = 261;
/// Sub-type 262: `X509Plain`, a user name and a password inside TLS with a certificate.
pub const SUBTYPE_X509_PLAIN: u32 = 262;

/// The most sub-types a server may list: the count is one byte, and one sub-type is four bytes.
pub const MAX_SUBTYPES: usize = 255;

/// The longest user name or password this client writes: the length is bounded before it is sent, so
/// nothing unbounded reaches the server or an allocation (§9).
pub const MAX_CREDENTIAL: usize = 4096;

/// What a session has to authenticate with. Both are `None` when the session has neither, which only
/// `X509None` can use.
#[derive(Debug, Clone, Copy, Default)]
pub struct Credentials<'a> {
    pub username: Option<&'a str>,
    pub password: Option<&'a str>,
}

impl Credentials<'_> {
    /// Whether the session has a user name to give `X509Plain`.
    fn has_username(&self) -> bool {
        self.username
            .map(str::trim)
            .is_some_and(|username| !username.is_empty())
    }

    /// Whether the session has a password to give `X509Vnc` or `X509Plain`.
    fn has_password(&self) -> bool {
        self.password.is_some_and(|password| !password.is_empty())
    }
}

/// What this client does with the sub-types a server lists.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Plan {
    /// Use this sub-type: one of the X.509 ones, over TLS.
    Use(u32),
    /// The sub-type needs a password the session does not have: ask the tab for one (R6).
    NeedsPassword(u32),
    /// Nothing the server lists can be used (R5, R6).
    NoUsableSubtype,
}

/// The sub-type this client picks out of `offered` (R5): `X509Plain` when the session has a user name
/// and a password, then `X509Vnc` when it has a password, then `X509None`; each only when the server
/// listed it. `X509Vnc` and `X509Plain` without a password ask for one through [`Plan::NeedsPassword`]
/// as long as the server listed them and no `X509None` is available.
pub fn plan(offered: &[u32], credentials: Credentials<'_>) -> Plan {
    let has = |subtype: u32| offered.contains(&subtype);
    let has_password = credentials.has_password();
    let has_username = credentials.has_username();
    // R5: the strongest the server offers, with what the session can give. `X509Plain` proves a user
    // name and a password to the server itself, `X509Vnc` one shared password, `X509None` nothing.
    if has(SUBTYPE_X509_PLAIN) && has_username && has_password {
        return Plan::Use(SUBTYPE_X509_PLAIN);
    }
    if has(SUBTYPE_X509_VNC) && has_password {
        return Plan::Use(SUBTYPE_X509_VNC);
    }
    if has(SUBTYPE_X509_NONE) {
        return Plan::Use(SUBTYPE_X509_NONE);
    }
    // R6: a sub-type that needs a password and there is none is what asks the tab for one.
    if has(SUBTYPE_X509_VNC) {
        return Plan::NeedsPassword(SUBTYPE_X509_VNC);
    }
    // `X509Plain` without a user name has nothing to ask for: the refusal names it instead.
    if has(SUBTYPE_X509_PLAIN) && has_username {
        return Plan::NeedsPassword(SUBTYPE_X509_PLAIN);
    }
    Plan::NoUsableSubtype
}

/// [`plan`], then — only when no X.509 sub-type is usable and `cleartext` says this session may use
/// clear text (R5b, [`super::security::vencrypt_cleartext_allowed`]) — VeNCrypt's own clear-text
/// sub-types (`VncAuth` 2 when a password is present, `None` 1 otherwise, or `NeedsPassword(2)` if
/// only `VncAuth` is offered). `Plain` (256) and anonymous TLS (257–259) are never chosen.
pub fn choose_subtype(offered: &[u32], credentials: Credentials<'_>, cleartext: bool) -> Plan {
    let x509 = plan(offered, credentials);
    if x509 != Plan::NoUsableSubtype || !cleartext {
        return x509;
    }
    let has = |subtype: u32| offered.contains(&subtype);
    if has(SUBTYPE_VNC_AUTH) && credentials.has_password() {
        return Plan::Use(SUBTYPE_VNC_AUTH);
    }
    if has(SUBTYPE_NONE) {
        return Plan::Use(SUBTYPE_NONE);
    }
    if has(SUBTYPE_VNC_AUTH) {
        return Plan::NeedsPassword(SUBTYPE_VNC_AUTH);
    }
    Plan::NoUsableSubtype
}

/// The name of a sub-type, for R6's refusal and the log line (never for the wire).
pub fn name(subtype: u32) -> &'static str {
    match subtype {
        SUBTYPE_PLAIN => "VeNCrypt Plain without TLS",
        SUBTYPE_TLS_NONE => "VeNCrypt TLS without a certificate",
        SUBTYPE_TLS_VNC => "VeNCrypt TLS without a certificate",
        SUBTYPE_TLS_PLAIN => "VeNCrypt TLS without a certificate",
        SUBTYPE_X509_NONE => "VeNCrypt X.509 (none)",
        SUBTYPE_X509_VNC => "VeNCrypt X.509 (VNC Authentication)",
        SUBTYPE_X509_PLAIN => "VeNCrypt X.509 (user name and password)",
        _ => "VeNCrypt",
    }
}

/// What a refusal names when nothing the server listed can be used: the strongest thing it did offer
/// (R6), which is what tells the user why their server cannot be reached.
pub fn describe(offered: &[u32]) -> String {
    // The first sub-type the server listed that this client knows is the best description: a server
    // lists its own order of preference.
    offered
        .iter()
        .map(|subtype| name(*subtype))
        .find(|name| *name != "VeNCrypt")
        .unwrap_or("VeNCrypt")
        .to_string()
}

/// Runs the VeNCrypt handshake on `wire` and returns the authenticated wire and security type.
///
/// For X.509 sub-types, upgrades `wire` to TLS and verifies `pin` before sending any credential,
/// returning [`Security::VenCrypt`]. When no X.509 sub-type is usable and `cleartext` allows it
/// (R5b, never when `pin.is_some()`), falls back to VeNCrypt's `VncAuth` (2) or `None` (1) without
/// TLS, returning [`Security::VncAuth`] or [`Security::None`].
pub async fn negotiate(
    mut wire: Wire,
    credentials: Credentials<'_>,
    pin: Option<&KnownHost>,
    host: &str,
    version: Version,
    cleartext: bool,
) -> Result<(Wire, Security), VncError> {
    // The version exchange: this client speaks 0.2, which has the acknowledgement and the sub-type
    // list. A server on another version is not spoken to with the wrong shape.
    wire.write(&VERSION).await.map_err(rfb::io_error)?;
    let mut answer = [0u8; 2];
    wire.read_into(&mut answer).await.map_err(rfb::io_error)?;
    if answer[0] != VERSION[0] || answer[1] < VERSION[1] {
        return Err(protocol());
    }
    if wire.read_byte().await.map_err(rfb::io_error)? != 0 {
        return Err(protocol());
    }
    let count = usize::from(wire.read_byte().await.map_err(rfb::io_error)?);
    // §9: one byte counts them, so at most 255 × 4 bytes are read, and nothing is allocated from what
    // the server says beyond that.
    let mut offered = Vec::with_capacity(count.min(MAX_SUBTYPES));
    for _ in 0..count {
        let mut subtype = [0u8; 4];
        wire.read_into(&mut subtype).await.map_err(rfb::io_error)?;
        offered.push(u32::from_be_bytes(subtype));
    }
    let subtype = match choose_subtype(&offered, credentials, cleartext && pin.is_none()) {
        Plan::Use(subtype) => subtype,
        Plan::NeedsPassword(_) => return Err(VncError::PasswordRequired),
        Plan::NoUsableSubtype => {
            return if pin.is_some() {
                Err(VncError::Downgrade)
            } else {
                Err(VncError::UnsupportedSecurity {
                    requested: describe(&offered),
                })
            };
        }
    };
    wire.write(&subtype.to_be_bytes())
        .await
        .map_err(rfb::io_error)?;
    // Clear-text VeNCrypt sub-types (1 None, 2 VncAuth): no TLS upgrade; standard RFB auth follows.
    if matches!(subtype, SUBTYPE_NONE | SUBTYPE_VNC_AUTH) {
        let kind = if subtype == SUBTYPE_VNC_AUTH {
            rfb::SECURITY_VNC_AUTH
        } else {
            rfb::SECURITY_NONE
        };
        let security =
            rfb::authenticate_cleartext(&mut wire, version, kind, credentials.password).await?;
        crate::diaglog::info(&format!(
            "vnc: veNCrypt sub-type {} accepted (clear text)",
            subtype
        ));
        return Ok((wire, security));
    }
    // TLS comes under the stream now, and the certificate it presents is trusted only by its pin.
    let stream = match wire.into_transport() {
        Transport::Plain(stream) => stream,
        // The security phase never hands VeNCrypt a stream that is already encrypted.
        Transport::Tls(_) => return Err(protocol()),
    };
    let tls = upgrade(stream, host).await?;
    let leaf = tls
        .get_ref()
        .1
        .peer_certificates()
        .and_then(|certificates| certificates.first())
        .map(|certificate| certificate.as_ref().to_vec())
        .ok_or(VncError::CertificateUnreadable)?;
    let certificate = {
        use x509_cert::der::Decode as _;
        x509_cert::Certificate::from_der(&leaf).map_err(|_| VncError::CertificateUnreadable)?
    };
    let presented =
        certificate::presented(&certificate).map_err(|_| VncError::CertificateUnreadable)?;
    // R5: the pin, before the first credential byte.
    known_hosts::verify(pin, &presented)?;
    let mut wire = Wire::from_transport(Transport::Tls(Box::new(tls)));
    let with_reason = version == Version::V3_8;
    match subtype {
        SUBTYPE_X509_NONE => rfb::read_security_result(&mut wire, with_reason).await?,
        SUBTYPE_X509_VNC => {
            let password = credentials.password.ok_or(VncError::PasswordRequired)?;
            let mut challenge = [0u8; 16];
            wire.read_into(&mut challenge).await.map_err(rfb::io_error)?;
            let mut response = super::des::vnc_auth_response(password, &challenge);
            wire.write(&response).await.map_err(rfb::io_error)?;
            // Neither the challenge nor the response outlives the answer.
            challenge.zeroize();
            response.zeroize();
            rfb::read_security_result(&mut wire, with_reason).await?;
        }
        SUBTYPE_X509_PLAIN => {
            let username = credentials.username.unwrap_or_default().trim().to_string();
            let password = credentials.password.ok_or(VncError::PasswordRequired)?;
            write_credential(&mut wire, "username", &username).await?;
            write_credential(&mut wire, "password", password).await?;
            rfb::read_security_result(&mut wire, with_reason).await?;
        }
        other => {
            return Err(VncError::UnsupportedSecurity {
                requested: name(other).to_string(),
            });
        }
    }
    crate::diaglog::info(&format!("vnc: veNCrypt sub-type {} accepted", subtype));
    Ok((wire, Security::VenCrypt { subtype }))
}

/// One length-prefixed credential (`X509Plain`'s user name or password): bounded before a byte is
/// written (§9), and never logged.
async fn write_credential(wire: &mut Wire, field: &str, text: &str) -> Result<(), VncError> {
    let too_long = VncError::InvalidField {
        field: field.to_string(),
        reason: "range".to_string(),
    };
    if text.len() > MAX_CREDENTIAL {
        return Err(too_long);
    }
    let length = u32::try_from(text.len()).map_err(|_| VncError::InvalidField {
        field: field.to_string(),
        reason: "range".to_string(),
    })?;
    wire.write(&length.to_be_bytes())
        .await
        .map_err(rfb::io_error)?;
    wire.write(text.as_bytes()).await.map_err(rfb::io_error)
}

/// A stage code for VeNCrypt's own failures (§9): no server text reaches the tab or the log.
fn protocol() -> VncError {
    VncError::Protocol {
        stage: "vencrypt".to_string(),
    }
}

/// The TLS handshake, with the verifier of R5 (the pin is the gate, the signature is still checked).
/// The stream under it is the TCP connection or, through R5a's tunnel, the SSH channel: a VeNCrypt
/// X.509 server keeps its TLS inside the tunnel.
async fn upgrade<S>(stream: S, host: &str) -> Result<tokio_rustls::client::TlsStream<S>, VncError>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let builder = rustls::ClientConfig::builder();
    let algorithms = builder.crypto_provider().signature_verification_algorithms;
    let mut config = builder
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(AnyCertificate { algorithms }))
        .with_no_client_auth();
    config.resumption = rustls::client::Resumption::disabled();
    let server_name = rustls::pki_types::ServerName::try_from(host.trim().to_string()).map_err(
        |_| VncError::Tls {
            reason: "handshake".to_string(),
        },
    )?;
    let mut tls = tokio_rustls::TlsConnector::from(Arc::new(config))
        .connect(server_name, stream)
        .await
        .map_err(|err| VncError::Tls {
            reason: tls_reason(&err).to_string(),
        })?;
    tls.flush().await.map_err(|err| VncError::Tls {
        reason: tls_reason(&err).to_string(),
    })?;
    Ok(tls)
}

/// The TLS verifier of R5: any certificate chain is accepted here, because the trust gate is the
/// SubjectPublicKeyInfo pin checked right after the handshake ([`super::known_hosts::verify`]). The
/// handshake signature is still verified with the crypto provider's algorithms, so passing the pin
/// check requires the server's private key: a replayed certificate is not enough.
#[derive(Debug)]
struct AnyCertificate {
    algorithms: rustls::crypto::WebPkiSupportedAlgorithms,
}

impl rustls::client::danger::ServerCertVerifier for AnyCertificate {
    fn verify_server_cert(
        &self,
        _end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp_response: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

/// The TLS session's own reason codes, as RDP writes them: no server text ever reaches the UI.
fn tls_reason(err: &std::io::Error) -> &'static str {
    match err.kind() {
        std::io::ErrorKind::UnexpectedEof
        | std::io::ErrorKind::ConnectionReset
        | std::io::ErrorKind::BrokenPipe => "closed",
        std::io::ErrorKind::InvalidData => "handshake",
        _ => "failed",
    }
}
