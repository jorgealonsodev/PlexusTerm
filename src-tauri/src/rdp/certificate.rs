//! What the backend reads from the certificate an RDP server presents after the TLS upgrade
//! (R6, R6a): the pinned fingerprint, the key CredSSP binds, and the text the first-connection
//! prompt shows.
//!
//! The certificate is untrusted data. Its subject and issuer are stripped of control characters
//! before they cross into an event or a file, and nothing here is ever logged.

use sha2::{Digest as _, Sha256};
use x509_cert::Certificate;
use x509_cert::der::Encode as _;

/// What an RDP server's certificate says, as the prompts and the pin store need it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Presented {
    /// SHA-256 of the DER-encoded SubjectPublicKeyInfo, `AA:BB:…` (upper case).
    pub spki_sha256: String,
    /// The public key bits (the `subjectPublicKey` of the SPKI). MS-CSSP's `pubKey`, and what
    /// `ironrdp-tls` provides for CredSSP; the same key the fingerprint covers.
    pub public_key: Vec<u8>,
    /// The subject, RFC 4514, without control characters.
    pub subject: String,
    /// The issuer, RFC 4514, without control characters.
    pub issuer: String,
    /// The validity start, as the certificate encodes it.
    pub not_before: String,
    /// The validity end, as the certificate encodes it.
    pub not_after: String,
    /// Whether the certificate names itself as its issuer. A Windows RDP server's self-signed
    /// certificate does; it is what R6a shows.
    pub self_signed: bool,
}

/// A certificate whose public key could not be read. Never carries certificate bytes; the UI
/// shows its own text (the server sent something PlexusTerm cannot pin).
#[derive(Debug)]
pub struct CertificateError(pub String);

impl std::fmt::Display for CertificateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Reads the fingerprint, the key and the prompt fields of `cert`.
pub fn presented(cert: &Certificate) -> Result<Presented, CertificateError> {
    let tbs = cert.tbs_certificate();
    let spki = tbs.subject_public_key_info();
    let spki_der = spki.to_der().map_err(|err| {
        CertificateError(format!("the subject public key cannot be encoded: {err}"))
    })?;
    let spki_sha256 = fingerprint(&spki_der);
    let public_key = spki
        .subject_public_key
        .as_bytes()
        .ok_or_else(|| CertificateError("the public key has unused bits".into()))?
        .to_vec();
    let subject = clean(&tbs.subject().to_string());
    let issuer = clean(&tbs.issuer().to_string());
    let validity = tbs.validity();
    Ok(Presented {
        spki_sha256,
        public_key,
        self_signed: subject == issuer,
        subject,
        issuer,
        not_before: validity.not_before.to_string(),
        not_after: validity.not_after.to_string(),
    })
}

/// `AA:BB:…` over `bytes`, the form pins are stored and shown in.
pub fn fingerprint(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest
        .iter()
        .map(|byte| format!("{byte:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

/// `text` without control characters: a certificate's names are untrusted.
fn clean(text: &str) -> String {
    text.chars().filter(|c| !c.is_control()).collect()
}
