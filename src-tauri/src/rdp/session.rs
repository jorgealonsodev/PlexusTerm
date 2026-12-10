//! Embedded RDP sessions (PRD slice 7): connecting, the certificate pin, NLA and the typed errors
//! the UI answers with. The desktop is drawn through [`super::graphics`] (slice 8, Path B); input,
//! resize and the transport decision come in slice 9.
//!
//! # The connection sequence (R6)
//!
//! 1. TCP to `host:port`.
//! 2. The RDP negotiation (`connect_begin`): the client offers NLA, plus TLS without NLA when the
//!    session allows it (`allowNonNla`); standard RDP security is never offered, and the connector
//!    refuses it if a server selects it anyway (PRD §9).
//! 3. The TLS upgrade (rustls; see [`upgrade_tls`]): any certificate is accepted, because the pin
//!    is the trust gate, but the handshake signature is still verified (Q6).
//! 4. **The pin check, before anything else is written.** The SHA-256 of the leaf's
//!    SubjectPublicKeyInfo is compared with the stored pin: a changed key is refused
//!    (`certificateChanged`, R6b) and an unknown one is reported with its details so the prompt can
//!    ask (R6a), unless the caller passes back the fingerprint it shows (`trustedFingerprint`).
//! 5. CredSSP/NLA with NTLM, binding the pinned public key (`server_public_key`).
//!
//! Because step 4 happens between the TLS upgrade and `connect_finalize`, no CredSSP token is ever
//! written for a certificate the user has not accepted: the tests run a real TLS server and read
//! what arrives after the handshake to prove it.
//!
//! # Passwords
//!
//! A typed password travels from the webview once, in `rdp_connect`; a saved one is read from the
//! keyring for the `rdp:` endpoint of [`super::native::password_endpoint`] (R18) and saved back with
//! [`crate::secrets::apply_storage`] after a successful login. The copies this module takes are
//! `zeroize`d when dropped. The ones it cannot reach are not: IronRDP's connector keeps its own
//! `String` copies in the `Config` and `Credentials` it is given and drops them without zeroizing,
//! the saved value belongs to the OS keyring and to the store [`SharedSecrets`] wraps (which keeps
//! its own copy), and the keyring's buffers are its own. A password is never returned, never logged
//! and never part of an error.
//!
//! # The public key CredSSP binds
//!
//! The pin is the SHA-256 of the DER-encoded SubjectPublicKeyInfo (`certificate::presented`), and
//! CredSSP is given the SPKI's `subjectPublicKey` bits — MS-CSSP's `pubKey`, and exactly what
//! `ironrdp-tls::extract_tls_server_public_key` returns. Both come from the same SPKI of the same
//! leaf, so CredSSP's `pubKeyAuth` covers the key the pin covers; it is not the full SPKI DER
//! because the Windows server hashes the key bits, and passing anything else would fail the
//! binding on every real server.

use std::collections::HashMap;
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ironrdp_connector::{
    ClientConnector, ConnectionResult, ConnectorError, ConnectorErrorKind, Credentials,
    DesktopSize, ServerName, sspi,
};
use ironrdp_dvc::DrdynvcClient;
use ironrdp_graphics::image_processing::PixelFormat;
use ironrdp_session::ActiveStage;
use ironrdp_session::ActiveStageBuilder;
use ironrdp_session::ActiveStageOutput;
use ironrdp_session::GracefulDisconnectReason;
use ironrdp_session::image::DecodedImage;
use ironrdp_tokio::{
    FramedWrite as _, NetworkClient, TokioFramed, connect_begin, connect_finalize, mark_as_upgraded,
};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt as _};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio_rustls::rustls;
use zeroize::Zeroizing;

use super::certificate::{self, Presented};
use super::frames;
use super::graphics::{self, GfxReply, Graphics, GraphicsFailure};
use super::known_hosts::{self, KnownHost, KnownHosts};
use super::native::{Connection, NativeError, NativeTarget, Password, password_endpoint};
use super::transport::FrameSink;
use crate::secrets::{self, PasswordStorage, SharedSecrets};

/// The event a tab's window gets when a live session ends on its own (the server closed it, or it
/// failed after connecting): `rdp-session`.
pub const SESSION_EVENT: &str = "rdp-session";

/// How long a TCP connection may take before it counts as unreachable.
const DIAL_TIMEOUT: Duration = Duration::from_secs(20);
/// The keyring update after a successful login (as SSH's).
const STORAGE_TIMEOUT: Duration = Duration::from_secs(10);
/// How long Sign out waits for the server to end the session after the shutdown request (R14a),
/// before it closes the connection itself.
pub const SIGN_OUT_TIMEOUT: Duration = Duration::from_secs(5);
/// The smallest and largest remote desktop side (R8); a saved size outside is clamped here too.
const MIN_SIDE: u16 = 200;
const MAX_SIDE: u16 = 8192;

/// Whether the fingerprint the caller passes back means "remember it" or only "this once" (R6a).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Trust {
    /// Trust this connection, store nothing (default).
    #[default]
    Once,
    /// Trust and store the pin.
    Always,
}

/// `rdp_connect`'s request.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpConnectRequest {
    /// The session this connection belongs to, chosen by the tab (also `rdp_close`'s id). A second
    /// connect with the same id while the first is running is refused.
    pub id: String,
    pub target: NativeTarget,
    /// The saved session, whose saved password the backend may use.
    #[serde(default)]
    pub session_id: Option<String>,
    /// A typed password; wins over the saved one.
    #[serde(default)]
    pub password: Option<Password>,
    /// The fingerprint the user accepted in the prompt (R6a); absent on a first attempt.
    #[serde(default)]
    pub trusted_fingerprint: Option<String>,
    /// What accepting that fingerprint means (R6a); `once` stores nothing.
    #[serde(default)]
    pub trust: Trust,
    /// What to do with the password after a successful login (R18).
    #[serde(default)]
    pub storage: Option<PasswordStorage>,
}

/// What the first-connection prompt shows (R6a).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CertificateInfo {
    pub subject: String,
    pub issuer: String,
    pub not_before: String,
    pub not_after: String,
    pub self_signed: bool,
}

/// Every way a connection can fail, typed so the UI translates it (never a raw string from a
/// server, the OS or a library). `reason` and `stage` hold fixed codes from this module.
#[derive(Debug, thiserror::Error, serde::Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum RdpError {
    /// A session field the connector cannot be given safely; `field` uses the session's names.
    #[error("The {field} is not valid: {reason}.")]
    InvalidField { field: String, reason: String },
    /// NLA is required (either the session refuses TLS-only, or a user name is set) and no password
    /// was typed or saved.
    #[error("The password is needed to connect.")]
    PasswordRequired,
    /// NLA is required and the session has no user name.
    #[error("The user name is needed to connect with Network Level Authentication.")]
    UsernameRequired,
    /// The host is not pinned yet: the prompt shows `certificate` and retries with `fingerprint`.
    #[error("The server's certificate is not known yet.")]
    UnknownHost {
        fingerprint: String,
        /// Boxed: a typed error travels through every call that can fail, and this is its
        /// largest variant.
        certificate: Box<CertificateInfo>,
    },
    /// The pinned key changed (R6b). Only forgetting the pin (Settings → Known RDP hosts) allows
    /// the next attempt to ask again; the prompt never accepts it.
    #[error("The server's certificate key changed.")]
    CertificateChanged { old: String, new: String },
    /// NLA rejected the user name or password (R6c).
    #[error("The user name or password is incorrect.")]
    AuthFailed,
    /// The account cannot sign in (locked, expired, disabled…); `status` is the server's code name.
    #[error("The account cannot sign in ({status}).")]
    AccountUnavailable { status: String },
    /// The server refused NLA and the session does not allow TLS without it.
    #[error("The server does not offer Network Level Authentication.")]
    NlaNotAvailable,
    /// The server only offers standard RDP security, which PlexusTerm refuses.
    #[error("The server only offers standard RDP security.")]
    StandardSecurityOnly,
    /// The server refused the RDP negotiation.
    #[error("The RDP negotiation failed ({stage}).")]
    Protocol { stage: String },
    /// The TCP connection failed; `reason` is `refused`, `timeout`, `dns`, `unreachable` or
    /// `failed`.
    #[error("The server could not be reached ({reason}).")]
    Unreachable { reason: String },
    /// The TLS handshake failed; `reason` is `handshake`, `closed` or `failed`.
    #[error("TLS failed ({reason}).")]
    Tls { reason: String },
    /// The server's certificate could not be read, so it cannot be pinned.
    #[error("The server's certificate cannot be read.")]
    CertificateUnreadable,
    /// `rdp_known_hosts.json` could not be read or written; `reason` is `unreadable` or
    /// `unwritable`.
    #[error("The known hosts could not be used ({reason}).")]
    KnownHosts { reason: String },
    /// A session with this id is already connecting or connected.
    #[error("This remote desktop is already open.")]
    AlreadyOpen,
    /// The tab was closed (or Escape was pressed) while connecting.
    #[error("The connection was cancelled.")]
    Cancelled,
}

impl From<NativeError> for RdpError {
    fn from(err: NativeError) -> Self {
        match err {
            NativeError::InvalidField { field, reason } => Self::InvalidField {
                field: field.to_string(),
                reason: reason.to_string(),
            },
            other => Self::Protocol {
                stage: format!("request: {other}"),
            },
        }
    }
}

/// What a live session's window is told when it ends by itself (`rdp-session`).
#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SessionEvent {
    /// The server closed the session, or the user signed out on the remote.
    Closed { id: String },
    /// The user chose Sign out in the tab menu and the session ended (R14a).
    SignedOut { id: String },
    /// The user chose Disconnect in the tab menu: the connection is closed and the remote session
    /// stays signed in (R14a).
    Disconnected { id: String },
    /// The user chose Sign out and the server kept the session (denied, or no answer in time):
    /// the connection is closed and the remote session may still be signed in (R14a).
    SignOutRefused { id: String },
    /// The connection failed after it was established.
    Failed { id: String, error: RdpError },
}

/// The result of `rdp_connect`: the id (for `rdp_close`) and a warning when the keyring refused.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpConnected {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_warning: Option<String>,
}

/// The manager's slots: a session is either still connecting (and can be cancelled) or live (and
/// can be aborted). Telnet's manager keeps its sessions the same way.
#[derive(Default)]
pub struct RdpManager {
    slots: Mutex<HashMap<String, Slot>>,
    /// The next claim's generation (see [`Attempt`]).
    claims: AtomicU64,
}

/// A claimed session id: which claim it is, and the channel that tells it the tab closed.
pub struct Attempt {
    /// Identifies this claim. Only its own generation may publish into or remove the slot, so an
    /// attempt that failed after the tab reconnected cannot take the newer session down.
    pub generation: u64,
    /// Told when the tab closes (or Escape is pressed) while this attempt is connecting.
    pub cancel: oneshot::Receiver<()>,
}

enum Slot {
    Connecting {
        generation: u64,
        cancel: oneshot::Sender<()>,
    },
    Live(Live),
}

impl Slot {
    /// The claim this slot belongs to (see [`Attempt`]).
    fn generation(&self) -> u64 {
        match self {
            Self::Connecting { generation, .. } | Self::Live(Live { generation, .. }) => {
                *generation
            }
        }
    }
}

/// A running session: its task, and the request that asks it to sign out (taken once used).
struct Live {
    /// The claim this session was published under (see [`Attempt`]).
    generation: u64,
    task: tokio::task::AbortHandle,
    sign_out: Option<oneshot::Sender<()>>,
}

/// How a live session ended without failing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ended {
    /// The server ended it (or the user signed out on the remote desktop itself).
    ByServer,
    /// The user chose Sign out, the shutdown request was sent and the server ended the session.
    SignedOut,
    /// The user chose Sign out and the server kept the session: it denied the request (a signed-in
    /// user's session, MS-RDPBCGR 1.3.1.4.1) or did not end it within [`SIGN_OUT_TIMEOUT`]. The
    /// connection was closed, and the remote session may still be signed in.
    SignOutRefused,
}

impl RdpManager {
    /// Claims `id` for a new connection; the returned attempt is told when the tab closes meanwhile.
    pub fn begin(&self, id: &str) -> Result<Attempt, RdpError> {
        let mut slots = self.lock();
        if slots.contains_key(id) {
            return Err(RdpError::AlreadyOpen);
        }
        let generation = self.claims.fetch_add(1, Ordering::Relaxed);
        let (cancel, cancelled) = oneshot::channel();
        slots.insert(id.to_string(), Slot::Connecting { generation, cancel });
        Ok(Attempt {
            generation,
            cancel: cancelled,
        })
    }

    /// Turns `generation`'s connecting slot into a live one; `sign_out` is how [`Self::sign_out`]
    /// reaches the running session. False when the tab was closed meanwhile, or the slot already
    /// belongs to a newer attempt: the caller then drops the session instead of running it.
    pub fn publish(
        &self,
        id: &str,
        generation: u64,
        task: tokio::task::AbortHandle,
        sign_out: oneshot::Sender<()>,
    ) -> bool {
        let mut slots = self.lock();
        match slots.get(id) {
            Some(Slot::Connecting {
                generation: claimed,
                ..
            }) if *claimed == generation => {
                let live = Live {
                    generation,
                    task,
                    sign_out: Some(sign_out),
                };
                slots.insert(id.to_string(), Slot::Live(live));
                true
            }
            _ => false,
        }
    }

    /// Asks the live session of `id` to sign out (R14a). The slot stays, so the session's end is
    /// reported (`signedOut`) once it has happened. False when there is no live session, or it was
    /// already asked.
    pub fn sign_out(&self, id: &str) -> bool {
        let mut slots = self.lock();
        let Some(Slot::Live(live)) = slots.get_mut(id) else {
            return false;
        };
        // A session whose task already ended dropped the receiver: nothing was asked.
        live.sign_out.take().is_some_and(|ask| ask.send(()).is_ok())
    }

    /// Disconnects the live session of `id` (R14a): it is aborted, which drops its socket, and the
    /// remote session stays signed in. Unlike [`Self::close`], a session still connecting is left
    /// alone. False when there is no live session.
    pub fn disconnect(&self, id: &str) -> bool {
        let mut slots = self.lock();
        if !matches!(slots.get(id), Some(Slot::Live(_))) {
            return false;
        }
        match slots.remove(id) {
            Some(Slot::Live(live)) => {
                live.task.abort();
                true
            }
            // Checked just above, under the same lock.
            _ => false,
        }
    }

    /// Removes the slot of `id` when it still belongs to `generation` (a failed or cancelled
    /// attempt, or a session that ended). A newer attempt for the same id is left alone.
    pub fn take(&self, id: &str, generation: u64) -> bool {
        let mut slots = self.lock();
        match slots.get(id) {
            Some(slot) if slot.generation() == generation => slots.remove(id).is_some(),
            _ => false,
        }
    }

    /// Closes the session of `id`: a connecting one is cancelled, a live one aborted (which drops
    /// its socket). False when there was none.
    pub fn close(&self, id: &str) -> bool {
        match self.lock().remove(id) {
            Some(Slot::Connecting { cancel, .. }) => {
                let _ = cancel.send(());
                true
            }
            Some(Slot::Live(live)) => {
                live.task.abort();
                true
            }
            None => false,
        }
    }

    /// The ids of the live sessions (tests).
    #[cfg(test)]
    pub fn live(&self) -> Vec<String> {
        let slots = self.lock();
        let mut ids: Vec<String> = slots
            .iter()
            .filter(|(_, slot)| matches!(slot, Slot::Live(_)))
            .map(|(id, _)| id.clone())
            .collect();
        ids.sort();
        ids
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Slot>> {
        // A panic while the map is locked cannot leave it inconsistent: every operation is one
        // insert or remove. Recovering the guard is better than taking the whole app down.
        self.slots.lock().unwrap_or_else(|err| err.into_inner())
    }
}

/// A connection that is ready to run: the TLS session, the active stage that keeps it alive, the
/// image legacy bitmap updates are decoded into and the EGFX pipeline its graphics channel feeds.
pub struct Connected {
    pub framed: TokioFramed<ironrdp_tls::TlsStream<TcpStream>>,
    pub stage: ActiveStage,
    pub image: DecodedImage,
    pub pipeline: graphics::Pipeline,
    pub storage_warning: Option<String>,
}

/// Whether the presented fingerprint matches the pin, or must be asked about (R6/R6b).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PinDecision {
    /// Already pinned, or accepted just now without storing it.
    Proceed,
    /// Accepted just now with "Trust and connect": store the pin.
    Remember,
}

/// The pin check that runs after the TLS upgrade and before any CredSSP token (R6).
pub fn pin_decision(
    pin: Option<&KnownHost>,
    presented: &Presented,
    trusted: Option<&str>,
    trust: Trust,
) -> Result<PinDecision, RdpError> {
    match pin {
        Some(pin) if known_hosts::same_fingerprint(&pin.spki_sha256, &presented.spki_sha256) => {
            Ok(PinDecision::Proceed)
        }
        Some(pin) => Err(RdpError::CertificateChanged {
            old: pin.spki_sha256.clone(),
            new: presented.spki_sha256.clone(),
        }),
        None => match trusted {
            Some(fingerprint)
                if known_hosts::same_fingerprint(fingerprint, &presented.spki_sha256) =>
            {
                Ok(match trust {
                    Trust::Always => PinDecision::Remember,
                    Trust::Once => PinDecision::Proceed,
                })
            }
            // The user accepted another certificate than the one presented now: never run with it.
            Some(fingerprint) => Err(RdpError::CertificateChanged {
                old: known_hosts::normalize(fingerprint),
                new: presented.spki_sha256.clone(),
            }),
            None => Err(RdpError::UnknownHost {
                fingerprint: presented.spki_sha256.clone(),
                certificate: Box::new(CertificateInfo {
                    subject: presented.subject.clone(),
                    issuer: presented.issuer.clone(),
                    not_before: presented.not_before.clone(),
                    not_after: presented.not_after.clone(),
                    self_signed: presented.self_signed,
                }),
            }),
        },
    }
}

/// Opens the session of `request` and stops before the active stage: TCP, negotiation, TLS, the pin
/// check, then CredSSP. Any failure is a typed [`RdpError`].
pub async fn connect(
    request: &RdpConnectRequest,
    secrets: &SharedSecrets,
    known_hosts_path: &Path,
) -> Result<Connected, RdpError> {
    let conn = request.target.validate()?;
    let address = conn.address();
    let host = conn.host().to_string();
    let username = conn.username().map(str::to_string);

    let password = session_password(request, &conn, secrets).await?;
    let mut known = KnownHosts::load(known_hosts_path).map_err(|_| RdpError::KnownHosts {
        reason: "unreadable".to_string(),
    })?;

    let config = config_for(
        &conn,
        username.as_deref(),
        password.as_deref().map(String::as_str),
    )?;
    let offer = offered(
        &conn,
        username.as_deref(),
        password.as_deref().map(String::as_str),
    );
    let stream = dial(&host, conn.port()).await?;
    let client_addr = stream.local_addr().map_err(|err| RdpError::Unreachable {
        reason: io_reason(&err).to_string(),
    })?;
    let mut connector = ClientConnector::new(config, client_addr);
    // The graphics pipeline (EGFX) runs on its own thread; the channel only forwards to it (P5).
    let (forwarder, pipeline) = graphics::channel();
    connector.attach_static_channel(DrdynvcClient::new().with_dynamic_channel(forwarder));

    let mut framed = TokioFramed::new(stream);
    let upgrade = connect_begin(&mut framed, &mut connector)
        .await
        .map_err(|err| classify(&err, Stage::Negotiation, offer))?;

    let (stream, leftover) = framed.into_inner();
    let (tls, leaf) = upgrade_tls(stream, &host)
        .await
        .map_err(|err| RdpError::Tls {
            reason: tls_reason(&err).to_string(),
        })?;
    let leaf = {
        use x509_cert::der::Decode as _;
        x509_cert::Certificate::from_der(&leaf).map_err(|_| RdpError::CertificateUnreadable)?
    };
    // R6: the pin is checked here, before `mark_as_upgraded`/`connect_finalize` can write any
    // CredSSP token.
    let presented = certificate::presented(&leaf).map_err(|_| RdpError::CertificateUnreadable)?;
    let decision = pin_decision(
        known.get(&address),
        &presented,
        request.trusted_fingerprint.as_deref(),
        request.trust,
    )?;
    if decision == PinDecision::Remember {
        known
            .remember(
                &address,
                &presented.spki_sha256,
                &presented.subject,
                known_hosts::now_unix(),
            )
            .map_err(|_| RdpError::KnownHosts {
                reason: "unwritable".to_string(),
            })?;
    }

    let mut framed = TokioFramed::new_with_leftover(tls, leftover);
    let upgraded = mark_as_upgraded(upgrade, &mut connector);
    let mut network = NoNetwork;
    // R6: CredSSP is bound to the pinned key. MS-CSSP hashes the SPKI's public key bits (the
    // `subjectPublicKey` of the leaf `upgrade_tls` returned and a Windows server computes), which
    // are part of the SPKI the pin fingerprints, so `pubKeyAuth` covers exactly the key checked
    // above.
    let outcome = connect_finalize(
        upgraded,
        connector,
        &mut framed,
        &mut network,
        ServerName::new(host.clone()),
        presented.public_key.clone(),
        None,
    )
    .await
    .map_err(|err| match err.kind() {
        ConnectorErrorKind::AccessDenied => RdpError::AccountUnavailable {
            status: "STATUS_ACCESS_DENIED".to_string(),
        },
        _ => classify(&err, Stage::Finalize, offer),
    })?;
    let connected = outcome
        .into_connected()
        .map_err(|err| classify(&err, Stage::Finalize, offer))?;

    let storage_warning = apply_storage(request, &conn, secrets).await;

    let (stage, image) = active_stage(connected);
    Ok(Connected {
        framed,
        stage,
        image,
        pipeline,
        storage_warning,
    })
}

/// Keeps a connected session alive until it ends: see [`drive`]. `sign_out` is the tab menu's
/// Sign out (R14a); the desktop's frames go to `sink`, starting with its size.
pub async fn run(
    connected: Connected,
    sign_out: oneshot::Receiver<()>,
    sink: Arc<dyn FrameSink>,
) -> Result<Ended, RdpError> {
    let Connected {
        mut framed,
        mut stage,
        mut image,
        pipeline,
        ..
    } = connected;
    let clock = graphics::Clock::start();
    let desktop = (image.width(), image.height());
    sink.send(frames::size_message(clock.now_ns(), desktop.0, desktop.1));
    let replies = pipeline
        .spawn(sink.clone(), clock, desktop)
        .map_err(|_| graphics::fail(GraphicsFailure::Thread))?;
    let mut graphics = Graphics {
        sink,
        replies: Some(replies),
        clock,
    };
    drive(
        &mut framed,
        &mut stage,
        &mut image,
        sign_out,
        SIGN_OUT_TIMEOUT,
        &mut graphics,
    )
    .await
}

/// The session loop: every PDU is read and processed and response frames are written. A legacy
/// bitmap update's damage becomes one frame message (read from `image`), and the graphics thread's
/// replies (EGFX capabilities and frame acknowledgements) are written on its channel; a pipeline
/// failure ends the session with its error. Pointers wait for slice 9. Returns when the server
/// ends the session or the transport fails.
///
/// Sign out (R14a): RDP has no client-side logoff PDU, so the request IronRDP offers for a client
/// that wants the session to end is sent, the Shutdown Request PDU (MS-RDPBCGR 1.3.1.4.1,
/// [`ActiveStage::graceful_shutdown`]). The loop then waits up to `sign_out_timeout` for the server
/// to end the session ([`Ended::SignedOut`]). A server that denies it (Shutdown Request Denied,
/// which IronRDP answers with the disconnect ultimatum) or does not answer in time kept the
/// session, and the connection is closed ([`Ended::SignOutRefused`]).
pub(crate) async fn drive<S>(
    framed: &mut TokioFramed<S>,
    stage: &mut ActiveStage,
    image: &mut DecodedImage,
    sign_out: oneshot::Receiver<()>,
    sign_out_timeout: Duration,
    graphics: &mut Graphics,
) -> Result<Ended, RdpError>
where
    S: AsyncRead + AsyncWrite + Send + Sync + Unpin,
{
    // The request until it is used (or the tab went away and dropped it).
    let mut sign_out = Some(sign_out);
    // Once Sign out was sent: when to stop waiting for the server.
    let mut signing_out: Option<tokio::time::Instant> = None;
    loop {
        let read = tokio::select! {
            // The branch only runs while the request is there, so the `expect` cannot fail.
            asked = async { sign_out.as_mut().expect("guarded by the branch condition").await },
                if sign_out.is_some() =>
            {
                sign_out = None;
                if asked.is_ok() {
                    let outputs = stage.graceful_shutdown().map_err(|_| RdpError::Protocol {
                        stage: "session".to_string(),
                    })?;
                    for output in outputs {
                        if let ActiveStageOutput::ResponseFrame(bytes) = output {
                            framed
                                .write_all(&bytes)
                                .await
                                .map_err(|err| RdpError::Unreachable {
                                    reason: io_reason(&err).to_string(),
                                })?;
                        }
                    }
                    signing_out = Some(tokio::time::Instant::now() + sign_out_timeout);
                }
                continue;
            }
            // The branch only runs while the receiver is there, so the `expect` cannot fail.
            reply = async { graphics.replies.as_mut().expect("guarded by the branch condition").recv().await },
                if graphics.replies.is_some() =>
            {
                match reply {
                    Some(GfxReply::Send { channel_id, messages }) => {
                        let bytes = encode_graphics_replies(stage, channel_id, messages)?;
                        framed
                            .write_all(&bytes)
                            .await
                            .map_err(|err| RdpError::Unreachable {
                                reason: io_reason(&err).to_string(),
                            })?;
                    }
                    Some(GfxReply::Failed(error)) => return Err(error),
                    // The thread ended without failing: nothing more will come.
                    None => graphics.replies = None,
                }
                continue;
            }
            _ = tokio::time::sleep_until(signing_out.unwrap_or_else(tokio::time::Instant::now)),
                if signing_out.is_some() =>
            {
                // The server kept the session: the connection is closed (dropped) anyway.
                return Ok(Ended::SignOutRefused);
            }
            read = framed.read_pdu() => read,
        };
        let (action, frame) = match read {
            Ok(read) => read,
            // After Sign out, a server that hangs up has ended the session as asked.
            Err(_) if signing_out.is_some() => return Ok(Ended::SignedOut),
            Err(err) => {
                return Err(RdpError::Unreachable {
                    reason: io_reason(&err).to_string(),
                });
            }
        };
        let received_at = framed.last_read_at();
        let outputs = stage
            .process(image, action, &frame, received_at)
            .map_err(|err| process_error(action, &err))?;
        for output in outputs {
            match output {
                ActiveStageOutput::ResponseFrame(bytes) => {
                    framed
                        .write_all(&bytes)
                        .await
                        .map_err(|err| RdpError::Unreachable {
                            reason: io_reason(&err).to_string(),
                        })?;
                }
                ActiveStageOutput::Terminate(reason) => {
                    return Ok(match (signing_out.is_some(), reason) {
                        (false, _) => Ended::ByServer,
                        // IronRDP answers a Shutdown Request Denied with the client's own
                        // disconnect ultimatum and reports it as user-initiated: the server kept
                        // the signed-in session.
                        (true, GracefulDisconnectReason::UserInitiated) => Ended::SignOutRefused,
                        (true, _) => Ended::SignedOut,
                    });
                }
                // Graphics are sent below, once per update; pointers come with slice 9.
                _ => {}
            }
        }
        let damage = stage.take_damage_regions();
        if !damage.is_empty()
            && let Some(message) = graphics::legacy_frame(image, &damage, graphics.clock.now_ns())
        {
            graphics.sink.send(message);
        }
    }
}

/// The error a PDU the active stage could not process ends the session with. A fast-path PDU
/// carries only the legacy picture (bitmaps, surface bits, pointer and palette), so its failure is
/// a picture the session cannot draw: the graphics error, logged by kind (R4-003). Anything else is
/// the session's protocol error.
fn process_error(action: ironrdp_pdu::Action, err: &ironrdp_session::SessionError) -> RdpError {
    let picture = action == ironrdp_pdu::Action::FastPath
        || matches!(
            err.kind(),
            ironrdp_session::SessionErrorKind::InvalidBitmapSourceLength
        );
    if picture {
        graphics::fail(GraphicsFailure::Legacy)
    } else {
        RdpError::Protocol {
            stage: "session".to_string(),
        }
    }
}

/// The graphics thread's replies, encoded for its dynamic channel on the TCP connection (no
/// multitransport tunnel is ever negotiated).
fn encode_graphics_replies(
    stage: &mut ActiveStage,
    channel_id: u32,
    messages: Vec<ironrdp_dvc::DvcMessage>,
) -> Result<Vec<u8>, RdpError> {
    let protocol = || graphics::fail(GraphicsFailure::Reply);
    let messages =
        ironrdp_dvc::encode_dvc_messages(channel_id, messages, ironrdp_svc::ChannelFlags::empty())
            .map_err(|_| protocol())?;
    stage.encode_dvc_messages(messages).map_err(|_| protocol())
}

/// The typed password, else the one saved for the session and this endpoint (R18).
async fn session_password(
    request: &RdpConnectRequest,
    conn: &Connection,
    secrets: &SharedSecrets,
) -> Result<Option<Zeroizing<String>>, RdpError> {
    let typed = request
        .password
        .as_ref()
        .map(Password::expose)
        .filter(|text| !text.is_empty())
        .map(|text| Zeroizing::new(text.to_string()));
    if typed.is_some() {
        return Ok(typed);
    }
    let Some(session_id) = request.session_id.as_deref() else {
        return Ok(None);
    };
    if conn.username().is_none() {
        return Ok(None);
    }
    let endpoint = password_endpoint(conn).ok_or(RdpError::PasswordRequired)?;
    let value = secrets::run(secrets, {
        let session_id = session_id.to_string();
        move |store| store.get(&session_id)
    })
    .await
    .map_err(|_| RdpError::PasswordRequired)?;
    Ok(value
        .as_deref()
        .and_then(|value| secrets::saved_password_for(value, &endpoint))
        .map(Zeroizing::new))
}

/// Saves or forgets the password after a successful login (R18). A keyring failure becomes the
/// returned warning; it never fails the connection and never carries the password.
async fn apply_storage(
    request: &RdpConnectRequest,
    conn: &Connection,
    secrets: &SharedSecrets,
) -> Option<String> {
    let storage = request.storage.clone()?;
    let endpoint = password_endpoint(conn)?;
    let typed = request
        .password
        .as_ref()
        .map(Password::expose)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    secrets::apply_storage(secrets, Some(storage), typed, endpoint, STORAGE_TIMEOUT).await
}

/// What the session offered the server in the negotiation, so a refusal is named as the user can
/// act on (R6c): TLS without NLA, and a login for NLA.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Offered {
    /// The session allows TLS without NLA (`allowNonNla`).
    pub tls: bool,
    /// A user name and a password were given, so NLA could run.
    pub login: bool,
}

/// What `config_for` gives the connector, in the terms a negotiation failure is explained with.
pub(crate) fn offered(
    conn: &Connection,
    username: Option<&str>,
    password: Option<&str>,
) -> Offered {
    Offered {
        tls: conn.allow_non_nla(),
        login: username.is_some() && password.is_some(),
    }
}

/// The connector configuration: NLA whenever there is a login to give, TLS without NLA only when
/// the session allows it, and never standard RDP security (PRD §9).
pub(crate) fn config_for(
    conn: &Connection,
    username: Option<&str>,
    password: Option<&str>,
) -> Result<ironrdp_connector::Config, RdpError> {
    let Offered {
        tls: allow_non_nla,
        login: has_login,
    } = offered(conn, username, password);
    if !has_login && !allow_non_nla {
        return Err(if username.is_none() {
            RdpError::UsernameRequired
        } else {
            RdpError::PasswordRequired
        });
    }
    let (width, height) = conn.desktop_size();
    let connection_type = ironrdp_pdu::gcc::ConnectionType::from_specified(conn.connection_type())
        .unwrap_or(ironrdp_pdu::gcc::ConnectionType::Lan);
    Ok(ironrdp_connector::Config {
        desktop_size: DesktopSize {
            width: width.clamp(MIN_SIDE, MAX_SIDE),
            height: height.clamp(MIN_SIDE, MAX_SIDE),
        },
        desktop_scale_factor: conn.desktop_scale_factor(),
        enable_tls: allow_non_nla,
        enable_credssp: has_login,
        enable_standard_rdp_security: false,
        credentials: Credentials::UsernamePassword {
            username: username.unwrap_or_default().to_string(),
            password: password.unwrap_or_default().to_string(),
        },
        domain: conn.domain().map(str::to_string),
        client_build: 0,
        client_name: client_name(),
        keyboard_type: ironrdp_pdu::gcc::KeyboardType::IBM_ENHANCED,
        keyboard_subtype: 0,
        keyboard_functional_keys_count: 12,
        keyboard_layout: 0,
        connection_type,
        ime_file_name: String::new(),
        bitmap: None,
        dig_product_id: "PlexusTerm".to_string(),
        client_dir: String::new(),
        alternate_shell: String::new(),
        work_dir: String::new(),
        remote_application_mode: false,
        rail_support_level: ironrdp_pdu::rdp::capability_sets::RailSupportLevel::empty(),
        platform: platform(),
        hardware_id: None,
        request_data: None,
        autologon: has_login,
        enable_audio_playback: false,
        enable_audio_capture: false,
        performance_flags: Default::default(),
        license_cache: None,
        timezone_info: Default::default(),
        compression_type: None,
        enable_server_pointer: false,
        pointer_software_rendering: false,
        multitransport_flags: None,
        // The graphics pipeline (EGFX, Path B) is drawn by `graphics`.
        support_dyn_vc_gfx_protocol: true,
        monitor_layout: None,
        desktop_physical_size: None,
        desktop_orientation: None,
        device_scale_factor: None,
        monitor_extended_layout: None,
        relative_mouse_input: false,
    })
}

/// The name the remote session list shows; never the user's own host name when it is not known.
fn client_name() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .filter(|name| !name.is_empty())
        .map(|name| name.chars().take(15).collect())
        .unwrap_or_else(|| "PlexusTerm".to_string())
}

fn platform() -> ironrdp_pdu::rdp::capability_sets::MajorPlatformType {
    if cfg!(windows) {
        ironrdp_pdu::rdp::capability_sets::MajorPlatformType::WINDOWS
    } else if cfg!(target_os = "macos") {
        ironrdp_pdu::rdp::capability_sets::MajorPlatformType::OSX
    } else {
        ironrdp_pdu::rdp::capability_sets::MajorPlatformType::UNIX
    }
}

/// Upgrades the connection to TLS (R6, Q6) and returns the server's leaf certificate in DER.
///
/// The pin, not a certificate chain, is what makes a server trusted: any chain is accepted here.
/// The handshake signature is still verified with the provider's own algorithms, so a machine in
/// the middle that replays a pinned public certificate without holding its private key fails the
/// handshake instead of being pinned. No key log and no resumption: every connection is a fresh
/// handshake for this host.
async fn upgrade_tls(
    stream: TcpStream,
    host: &str,
) -> Result<(ironrdp_tls::TlsStream<TcpStream>, Vec<u8>), io::Error> {
    let builder = rustls::ClientConfig::builder();
    let algorithms = builder.crypto_provider().signature_verification_algorithms;
    let mut config = builder
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(PinnedKeyOnly { algorithms }))
        .with_no_client_auth();
    config.resumption = rustls::client::Resumption::disabled();
    let server_name = rustls::pki_types::ServerName::try_from(host.to_string())
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidInput, err))?;
    let mut tls = tokio_rustls::TlsConnector::from(Arc::new(config))
        .connect(server_name, stream)
        .await?;
    tls.flush().await?;
    // The pin is computed from the same leaf CredSSP is bound to; both come from this certificate.
    let leaf = tls
        .get_ref()
        .1
        .peer_certificates()
        .and_then(|certificates| certificates.first())
        .map(|certificate| certificate.as_ref().to_vec())
        .ok_or_else(|| io::Error::other("the server presented no certificate"))?;
    Ok((tls, leaf))
}

/// The TLS verifier of R6: any certificate chain is accepted, because PlexusTerm's trust gate is
/// the SubjectPublicKeyInfo pin checked right after the upgrade. The handshake signature is still
/// verified with the crypto provider's algorithms, so passing the pin check requires the server's
/// private key: a replayed certificate is not enough. This is what `ironrdp_tls::upgrade` skipped.
#[derive(Debug)]
struct PinnedKeyOnly {
    algorithms: rustls::crypto::WebPkiSupportedAlgorithms,
}

impl rustls::client::danger::ServerCertVerifier for PinnedKeyOnly {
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

async fn dial(host: &str, port: u16) -> Result<TcpStream, RdpError> {
    let dial = TcpStream::connect((host, port));
    let stream = match tokio::time::timeout(DIAL_TIMEOUT, dial).await {
        Ok(Ok(stream)) => stream,
        Ok(Err(err)) => {
            return Err(RdpError::Unreachable {
                reason: io_reason(&err).to_string(),
            });
        }
        Err(_) => {
            return Err(RdpError::Unreachable {
                reason: "timeout".to_string(),
            });
        }
    };
    let _ = stream.set_nodelay(true);
    Ok(stream)
}

/// Builds the active stage and the surface the desktop is decoded into.
fn active_stage(result: ConnectionResult) -> (ActiveStage, DecodedImage) {
    let image = DecodedImage::new(
        PixelFormat::BgrA32,
        result.desktop_size.width.clamp(MIN_SIDE, MAX_SIDE),
        result.desktop_size.height.clamp(MIN_SIDE, MAX_SIDE),
    );
    let stage = ActiveStageBuilder {
        static_channels: result.static_channels,
        user_channel_id: result.user_channel_id,
        io_channel_id: result.io_channel_id,
        message_channel_id: result.message_channel_id,
        share_id: result.share_id,
        compression_type: result.compression_type,
        enable_server_pointer: result.enable_server_pointer,
        pointer_software_rendering: result.pointer_software_rendering,
    }
    .build();
    (stage, image)
}

/// CredSSP is NTLM-only (Kerberos is a non-goal), which makes no network request of its own: a
/// client that only answers with an error is enough and can never reach the network.
struct NoNetwork;

impl NetworkClient for NoNetwork {
    async fn send(
        &mut self,
        _request: &sspi::generator::NetworkRequest,
    ) -> ironrdp_connector::ConnectorResult<Vec<u8>> {
        Err(ConnectorError::new(
            "CredSSP network request",
            ConnectorErrorKind::Reason("network logins are not supported".to_string()),
        ))
    }
}

/// Where a connector error happened, for the typed `Protocol` error.
#[derive(Clone, Copy)]
pub(crate) enum Stage {
    Negotiation,
    Finalize,
}

/// The io reason codes the UI translates.
pub(crate) fn io_reason(err: &io::Error) -> &'static str {
    match err.kind() {
        io::ErrorKind::ConnectionRefused => "refused",
        io::ErrorKind::TimedOut => "timeout",
        io::ErrorKind::HostUnreachable | io::ErrorKind::NetworkUnreachable => "unreachable",
        io::ErrorKind::NotFound => "dns",
        io::ErrorKind::ConnectionReset
        | io::ErrorKind::BrokenPipe
        | io::ErrorKind::UnexpectedEof => "closed",
        _ => {
            // DNS failures surface as "Other" on Linux ("failed to lookup address information").
            let text = err.to_string().to_lowercase();
            if text.contains("lookup") || text.contains("name or service") || text.contains("dns") {
                "dns"
            } else {
                "failed"
            }
        }
    }
}

pub(crate) fn tls_reason(err: &io::Error) -> &'static str {
    match err.kind() {
        io::ErrorKind::UnexpectedEof
        | io::ErrorKind::ConnectionReset
        | io::ErrorKind::BrokenPipe => "closed",
        io::ErrorKind::InvalidData => "handshake",
        _ => "failed",
    }
}

/// Every connector failure as a typed error. The server's own text never reaches the UI: only codes
/// from this module do. `offer` is what the session gave the negotiation, so a server that demands
/// NLA from a session with no user name is answered with the user name it is missing (R6c).
pub(crate) fn classify(err: &ConnectorError, stage: Stage, offer: Offered) -> RdpError {
    let stage_name = match stage {
        Stage::Negotiation => "negotiation",
        Stage::Finalize => "finalize",
    };
    match err.kind() {
        ConnectorErrorKind::Credssp(err) => classify_credssp(err),
        ConnectorErrorKind::Negotiation(failure) => {
            let code = failure.code();
            if code == ironrdp_pdu::nego::FailureCode::SSL_NOT_ALLOWED_BY_SERVER {
                RdpError::StandardSecurityOnly
            } else if code == ironrdp_pdu::nego::FailureCode::HYBRID_REQUIRED_BY_SERVER
                && offer.tls
                && !offer.login
            {
                // The server wants NLA, which needs a user name: TLS without NLA was offered and
                // there is no login, so a user name is what this session is missing (D4).
                RdpError::UsernameRequired
            } else if code == ironrdp_pdu::nego::FailureCode::SSL_REQUIRED_BY_SERVER
                || code == ironrdp_pdu::nego::FailureCode::HYBRID_REQUIRED_BY_SERVER
            {
                // The server demanded a security protocol the session does not allow.
                RdpError::NlaNotAvailable
            } else {
                RdpError::Protocol {
                    stage: stage_name.to_string(),
                }
            }
        }
        ConnectorErrorKind::Reason(reason) => {
            if reason.contains("STANDARD_RDP_SECURITY") || reason.contains("standard RDP security")
            {
                RdpError::StandardSecurityOnly
            } else if reason.contains("but server selected") {
                // The server answered TLS-only while the session refuses TLS without NLA.
                RdpError::NlaNotAvailable
            } else {
                RdpError::Protocol {
                    stage: stage_name.to_string(),
                }
            }
        }
        ConnectorErrorKind::AccessDenied => RdpError::AccountUnavailable {
            status: "STATUS_ACCESS_DENIED".to_string(),
        },
        _ => RdpError::Protocol {
            stage: stage_name.to_string(),
        },
    }
}

/// R6c: a rejected password, and the account states that ask for another client instead. The
/// status code is the server's own NTSTATUS name (never a message it wrote).
pub(crate) fn classify_credssp(err: &sspi::Error) -> RdpError {
    use sspi::credssp::NStatusCode;
    let Some(status) = err.nstatus else {
        return RdpError::Protocol {
            stage: "credssp".to_string(),
        };
    };
    let rejected = [
        NStatusCode::LOGON_FAILURE,
        NStatusCode::WRONG_PASSWORD,
        NStatusCode::NO_SUCH_USER,
        NStatusCode::INVALID_ACCOUNT_NAME,
        NStatusCode::ILL_FORMED_PASSWORD,
    ];
    if rejected.contains(&status) {
        return RdpError::AuthFailed;
    }
    let unavailable = [
        NStatusCode::ACCOUNT_LOCKED_OUT,
        NStatusCode::PASSWORD_EXPIRED,
        NStatusCode::PASSWORD_MUST_CHANGE,
        NStatusCode::ACCOUNT_DISABLED,
        NStatusCode::ACCOUNT_RESTRICTION,
        NStatusCode::INVALID_LOGON_HOURS,
        NStatusCode::INVALID_WORKSTATION,
        NStatusCode::LOGON_NOT_GRANTED,
        NStatusCode::LOGON_TYPE_NOT_GRANTED,
        NStatusCode::INSUFFICIENT_LOGON_INFO,
    ];
    if unavailable.contains(&status) {
        return RdpError::AccountUnavailable {
            status: status.name().unwrap_or("UNKNOWN").to_string(),
        };
    }
    RdpError::Protocol {
        stage: "credssp".to_string(),
    }
}
