//! Embedded RDP sessions (PRD slice 7): connecting, the certificate pin, NLA and the typed errors
//! the UI answers with. The desktop is drawn through [`super::graphics`] (slice 8, Path B); the
//! tab's input and resize requests arrive as [`Control`]s from [`super::transport`] (slice 9).
//!
//! # Acknowledgements and visibility (P4, P6, slice 12)
//!
//! On Path A the frames the graphics thread finished wait in [`super::pacing::Acks`] and are
//! acknowledged when the tab reports each one closed ([`Control::Ack`]); a frame the transport
//! dropped is acknowledged by the transport. A visibility report ([`Control::Visibility`]) stops
//! the server drawing a hidden pane: at once when the whole page is hidden, after
//! [`HIDE_DELAY`] when only the pane is, and shown again the output is resumed whole and the
//! picture asked for again.
//!
//! # Input and resize (R8, R9, P5)
//!
//! Input batches become fast-path input, or slow-path input events for a server that did not
//! announce fast-path input, with runs of mouse moves coalesced ([`super::input`]). A resize is
//! sent through Display Control (`ActiveStage::encode_resize`) once its channel is ready, and
//! waits until then; a server without Display Control keeps its size and the tab scales the
//! picture. A Server Deactivate All PDU runs the Deactivation-Reactivation Sequence with
//! IronRDP's activation factory, after which the desktop has its new size.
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

use ironrdp_connector::connection_activation::{
    ConnectionActivationFactory, ConnectionActivationState,
};
use ironrdp_connector::{
    ClientConnector, ConnectionResult, ConnectorError, ConnectorErrorKind, Credentials,
    DesktopSize, ServerName, sspi,
};
use ironrdp_displaycontrol::client::DisplayControlClient;
use ironrdp_dvc::DrdynvcClient;
use ironrdp_graphics::image_processing::PixelFormat;
use ironrdp_pdu::geometry::InclusiveRectangle;
use ironrdp_pdu::rdp::capability_sets::InputFlags;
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
use tokio::sync::{mpsc, oneshot};
use tokio_rustls::rustls;
use zeroize::Zeroizing;

use super::certificate::{self, Presented};
use super::clipboard::{self, Clipboard, SystemClipboard};
use super::files::FileShare;
use super::frames;
use super::graphics::{self, GfxReply, Graphics, GraphicsFailure};
use super::input::{self, Control, DesktopRequest};
use super::known_hosts::{self, KnownHost, KnownHosts};
use super::native::{Connection, NativeError, NativeTarget, Password, password_endpoint};
use super::pacing::Acks;
use super::stats::{Codec, Stats};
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
    /// The pane's size, for a session that fits its window (R8): the desktop starts at this size
    /// instead of a default. Ignored for a fixed resolution.
    #[serde(default)]
    pub fit: Option<FitSize>,
    /// The tab's WebCodecs decodes H.264 (`VideoDecoder.isConfigSupported`): the session takes
    /// Path A (PRD §8.1, [`graphics::video_path`]). Absent or false: Path B, with no H.264.
    #[serde(default)]
    pub web_codecs_h264: bool,
}

/// The pane's size in device pixels and the window's scale (`devicePixelRatio` × 100).
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FitSize {
    pub width: u32,
    pub height: u32,
    pub scale: u32,
}

/// The desktop a session starts with: the pane's size and scale when the session fits its window
/// and the tab measured it, else the fixed size (or the default) and the saved scale. Always
/// inside R8's limits.
pub fn initial_desktop(conn: &Connection, fit: Option<&FitSize>) -> DesktopRequest {
    match fit {
        Some(fit) if conn.fits_window() => input::desktop_request(fit.width, fit.height, fit.scale),
        _ => {
            let (width, height) = conn.desktop_size();
            input::desktop_request(
                u32::from(width),
                u32::from(height),
                conn.desktop_scale_factor(),
            )
        }
    }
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

/// The error as a log line carries it: its fixed code and the codes it holds, never the server's
/// own text and never a password, a challenge or a byte of the session (S21).
pub fn log_code(err: &RdpError) -> String {
    match err {
        RdpError::InvalidField { field, reason } => {
            format!("invalidField field={field} reason={reason}")
        }
        RdpError::PasswordRequired => "passwordRequired".to_string(),
        RdpError::UsernameRequired => "usernameRequired".to_string(),
        RdpError::UnknownHost { .. } => "unknownHost".to_string(),
        RdpError::CertificateChanged { .. } => "certificateChanged".to_string(),
        RdpError::AuthFailed => "authFailed".to_string(),
        RdpError::AccountUnavailable { .. } => "accountUnavailable".to_string(),
        RdpError::NlaNotAvailable => "nlaNotAvailable".to_string(),
        RdpError::StandardSecurityOnly => "standardSecurityOnly".to_string(),
        RdpError::Protocol { stage } => format!("protocol stage={stage}"),
        RdpError::Unreachable { reason } => format!("unreachable reason={reason}"),
        RdpError::Tls { reason } => format!("tls reason={reason}"),
        RdpError::CertificateUnreadable => "certificateUnreadable".to_string(),
        RdpError::KnownHosts { reason } => format!("knownHosts reason={reason}"),
        RdpError::AlreadyOpen => "alreadyOpen".to_string(),
        RdpError::Cancelled => "cancelled".to_string(),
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
    /// The tab's video socket closed while the session was alive (the tab closed it, or a
    /// webview reload dropped it): the session was ended as Disconnect does, so the remote
    /// session stays signed in.
    VideoClosed { id: String },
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
    /// Where the tab opens the session's video socket ([`super::transport`]).
    pub video: super::transport::Ticket,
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
    /// The file transfers of its shared clipboard (R10a–R10c), when it shares one.
    files: Option<Arc<FileShare>>,
    /// What the status HUD shows of it (R13).
    stats: Arc<Stats>,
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
    /// reaches the running session, and `files` what its file commands reach (R10a–R10c). False
    /// when the tab was closed meanwhile, or the slot already belongs to a newer attempt: the caller
    /// then drops the session instead of running it.
    pub fn publish(
        &self,
        id: &str,
        generation: u64,
        task: tokio::task::AbortHandle,
        sign_out: oneshot::Sender<()>,
        files: Option<Arc<FileShare>>,
        stats: Arc<Stats>,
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
                    files,
                    stats,
                };
                slots.insert(id.to_string(), Slot::Live(live));
                true
            }
            _ => false,
        }
    }

    /// The file transfers of the live session of `id` (R10a–R10c): `None` when it is not live, or
    /// does not share its clipboard.
    pub fn files(&self, id: &str) -> Option<Arc<FileShare>> {
        match self.lock().get(id) {
            Some(Slot::Live(live)) => live.files.clone(),
            _ => None,
        }
    }

    /// What the live session of `id` reports for the status HUD (R13): `None` when it is not live.
    pub fn stats(&self, id: &str) -> Option<Arc<Stats>> {
        match self.lock().get(id) {
            Some(Slot::Live(live)) => Some(live.stats.clone()),
            _ => None,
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
    /// remote session stays signed in. `announce` (which tells the tab) runs after the slot is
    /// gone and before the session is aborted. Unlike [`Self::close`], a session still connecting
    /// is left alone. False when there is no live session.
    pub fn disconnect(&self, id: &str, announce: impl FnOnce()) -> bool {
        let mut slots = self.lock();
        if !matches!(slots.get(id), Some(Slot::Live(_))) {
            return false;
        }
        let live = match slots.remove(id) {
            Some(Slot::Live(live)) => live,
            // Checked just above, under the same lock.
            _ => return false,
        };
        drop(slots);
        // The tab is told before the task (and so its video socket) is dropped, so it never sees
        // the socket close first.
        announce();
        live.task.abort();
        true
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
    /// The shared clipboard (R10), when the session shares it.
    pub clipboard: Option<Clipboard>,
    /// The file transfers of the shared clipboard (R10a–R10c), when it is shared: what the app's
    /// `rdp_copy_files`, `rdp_save_files` and `rdp_files_state` reach while the session is live.
    pub files: Option<Arc<FileShare>>,
    /// What the server negotiated that input, redraws and reactivation need.
    pub negotiated: Negotiated,
    /// What the session's status HUD shows (R13): the graphics thread fills it in.
    pub stats: Arc<Stats>,
}

/// What the server announced that the session's controls depend on.
pub struct Negotiated {
    /// The server's input capabilities (fast-path, Unicode, extended mouse, horizontal wheel).
    pub input_flags: InputFlags,
    pub refresh_rect: bool,
    pub suppress_output: bool,
    /// Runs the Deactivation-Reactivation Sequence (a resize without Display Control, a
    /// reconnection on the server).
    pub activation: ConnectionActivationFactory,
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
///
/// `local` is the OS clipboard the session may share (R10); it is only used, and the CLIPRDR
/// channel only offered, when the session has its `clipboard` switch on. `openh264_dir` is where a
/// verified Cisco OpenH264 library would be (S19a, [`super::openh264`]): Path B loads it when the
/// session starts, and advertises AVC only when that worked. The webview never chooses this path.
pub async fn connect(
    request: &RdpConnectRequest,
    secrets: &SharedSecrets,
    known_hosts_path: &Path,
    local: Option<Box<dyn SystemClipboard>>,
    openh264_dir: Option<&Path>,
) -> Result<Connected, RdpError> {
    let address = request
        .target
        .validate()
        .map_or_else(|_| "an invalid target".to_string(), |conn| conn.address());
    let result = connect_inner(request, secrets, known_hosts_path, local, openh264_dir).await;
    if let Err(err) = &result {
        crate::diaglog::error(&format!(
            "rdp: connection to {address} failed ({})",
            log_code(err)
        ));
    }
    result
}

/// [`connect`], which writes its failure to the diagnostic log (S21).
async fn connect_inner(
    request: &RdpConnectRequest,
    secrets: &SharedSecrets,
    known_hosts_path: &Path,
    local: Option<Box<dyn SystemClipboard>>,
    openh264_dir: Option<&Path>,
) -> Result<Connected, RdpError> {
    let conn = request.target.validate()?;
    let address = conn.address();
    let host = conn.host().to_string();
    let username = conn.username().map(str::to_string);

    let password = session_password(request, &conn, secrets).await?;
    let mut known = KnownHosts::load(known_hosts_path).map_err(|_| RdpError::KnownHosts {
        reason: "unreadable".to_string(),
    })?;

    let mut config = config_for(
        &conn,
        username.as_deref(),
        password.as_deref().map(String::as_str),
    )?;
    // R8: a session that fits its window starts at the pane's size.
    let desktop = initial_desktop(&conn, request.fit.as_ref());
    config.desktop_size = DesktopSize {
        // Inside 200–8192 (`desktop_request`), so they fit a u16.
        width: u16::try_from(desktop.width).unwrap_or(MAX_SIDE),
        height: u16::try_from(desktop.height).unwrap_or(MAX_SIDE),
    };
    config.desktop_scale_factor = desktop.scale;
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
    // S19a: Path B advertises AVC only when the verified OpenH264 library loads there.
    let (forwarder, pipeline) = graphics::channel_for(
        graphics::video_path(request.web_codecs_h264),
        openh264_dir.map(Path::to_path_buf),
    );
    // Display Control resizes the desktop to the pane (R8); its capabilities need no answer.
    let display = DisplayControlClient::new(|_| Ok(Vec::new()));
    connector.attach_static_channel(
        DrdynvcClient::new()
            .with_dynamic_channel(forwarder)
            .with_dynamic_channel(display),
    );
    // R10: the shared clipboard is a static channel of its own, offered only when the session
    // shares it (off, the server never sees a clipboard and this side announces nothing).
    let mut clipboard = None;
    let mut files = None;
    if let Some((bridged, channel, share)) = clipboard_channel(&conn, local) {
        connector.attach_static_channel(channel);
        clipboard = Some(bridged);
        files = Some(share);
    }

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

    let negotiated = Negotiated {
        input_flags: connected.input_flags,
        refresh_rect: connected.refresh_rect_support,
        suppress_output: connected.suppress_output_support,
        activation: connected.activation_factory.clone(),
    };
    let stats = pipeline.stats();
    let (stage, image) = active_stage(connected);
    Ok(Connected {
        framed,
        stage,
        image,
        pipeline,
        storage_warning,
        // The channel itself went with the connector; the session loop reaches it through the
        // active stage, and this is what it drives ([`Clipboard::backend`]).
        clipboard,
        files,
        negotiated,
        stats,
    })
}

/// The CLIPRDR channel of a session (R10), with the clipboard it bridges: `None` when the session
/// does not share its clipboard (the channel is then never offered) or when the clipboard thread
/// cannot be started (a session without a clipboard is better than no session).
///
/// The channel is attached to the connector and the clipboard is handed to the session loop, which
/// is what reports its events and sends the intents the channel's callbacks queue. The third value
/// is the state the app's file commands share with it (R10a–R10c).
pub fn clipboard_channel(
    conn: &Connection,
    local: Option<Box<dyn SystemClipboard>>,
) -> Option<(Clipboard, ironrdp_cliprdr::CliprdrClient, Arc<FileShare>)> {
    if !conn.clipboard() {
        return None;
    }
    let share = Arc::new(FileShare::new());
    let clipboard = Clipboard::start(local?, share.clone())?;
    let channel = ironrdp_cliprdr::CliprdrClient::new(clipboard.backend());
    Some((clipboard, channel, share))
}

/// Keeps a connected session alive until it ends: see [`drive`]. `sign_out` is the tab menu's
/// Sign out (R14a); the desktop's frames go to `sink`, starting with its size, and the tab's
/// input and resize requests come from `controls`.
pub async fn run(
    connected: Connected,
    sign_out: oneshot::Receiver<()>,
    sink: Arc<dyn FrameSink>,
    controls: mpsc::Receiver<Control>,
) -> Result<Ended, RdpError> {
    let result = run_inner(connected, sign_out, sink, controls).await;
    if let Err(err) = &result {
        crate::diaglog::error(&format!("rdp: session loop failed ({})", log_code(err)));
    }
    result
}

/// [`run`], which writes the session's own failure to the diagnostic log (S21).
async fn run_inner(
    connected: Connected,
    sign_out: oneshot::Receiver<()>,
    sink: Arc<dyn FrameSink>,
    controls: mpsc::Receiver<Control>,
) -> Result<Ended, RdpError> {
    let Connected {
        mut framed,
        mut stage,
        mut image,
        pipeline,
        negotiated,
        clipboard,
        stats,
        ..
    } = connected;
    let mut controls = Controls::new(controls, negotiated);
    controls.path_a = pipeline.path() == graphics::VideoPath::A;
    controls.clipboard = clipboard;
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
        stats,
    };
    drive(
        &mut framed,
        &mut stage,
        &mut image,
        sign_out,
        SIGN_OUT_TIMEOUT,
        &mut graphics,
        &mut controls,
    )
    .await
}

/// How long a pane that is hidden (another tab is shown, or it scrolled out of view) keeps
/// receiving updates before the session suppresses its output (P6). The tab stops painting at
/// once; the desktop keeps arriving, and is acknowledged, until then.
pub const HIDE_DELAY: Duration = Duration::from_secs(2);

/// What the tab asks of a live session (input, resize, resync, acknowledgements, visibility; P4,
/// P5, P6, R8) and what the session negotiated to answer it.
pub struct Controls {
    /// The tab's requests; none once the transport ended.
    pub receiver: Option<mpsc::Receiver<Control>>,
    pub input_flags: InputFlags,
    pub refresh_rect: bool,
    pub suppress_output: bool,
    pub activation: Option<ConnectionActivationFactory>,
    /// A resize waiting for Display Control to be ready.
    pub pending_resize: Option<DesktopRequest>,
    /// The last size sent, so the same request is not sent twice.
    pub asked: Option<DesktopRequest>,
    /// The desktop is drawn by legacy bitmap updates, so the session's image holds all of it.
    pub legacy: bool,
    /// The graphics output's size after a `ResetGraphics` (R8), which the session's image does not
    /// follow: input and redraws cover it. `None` until then, or after a reactivation.
    pub desktop: Option<(u16, u16)>,
    /// The graphics run on Path A (PRD §8.1): a resync must reach the server, which sends the
    /// picture (and an H.264 IDR) again.
    pub path_a: bool,
    /// Path A's frame acknowledgements, waiting for the tab to close each frame (P4).
    pub acks: Acks,
    /// The tab's last visibility report: the pane is on screen, and whether the page is hidden
    /// (P6).
    pub visible: bool,
    pub page_hidden: bool,
    /// The output is suppressed (P6): it is resumed when the pane is shown again.
    pub suppressed: bool,
    /// When a hidden pane's output is suppressed (P6, [`HIDE_DELAY`]).
    pub suppress_at: Option<tokio::time::Instant>,
    /// How long a hidden pane waits before its output is suppressed ([`HIDE_DELAY`]; tests make it
    /// shorter).
    pub hide_delay: Duration,
    /// The shared clipboard (R10), when the session shares it: its events are sent to the remote
    /// and the intents its callbacks queued are written from [`clipboard_pending`].
    pub clipboard: Option<Clipboard>,
}

impl Controls {
    pub fn new(receiver: mpsc::Receiver<Control>, negotiated: Negotiated) -> Self {
        Self {
            receiver: Some(receiver),
            input_flags: negotiated.input_flags,
            refresh_rect: negotiated.refresh_rect,
            suppress_output: negotiated.suppress_output,
            activation: Some(negotiated.activation),
            pending_resize: None,
            asked: None,
            legacy: false,
            desktop: None,
            path_a: false,
            acks: Acks::default(),
            visible: true,
            page_hidden: false,
            suppressed: false,
            suppress_at: None,
            hide_delay: HIDE_DELAY,
            clipboard: None,
        }
    }

    /// No tab sending anything (tests).
    #[cfg(test)]
    pub fn none() -> Self {
        Self {
            receiver: None,
            input_flags: InputFlags::empty(),
            refresh_rect: false,
            suppress_output: false,
            activation: None,
            pending_resize: None,
            asked: None,
            legacy: false,
            desktop: None,
            path_a: false,
            acks: Acks::default(),
            visible: true,
            page_hidden: false,
            suppressed: false,
            suppress_at: None,
            hide_delay: HIDE_DELAY,
            clipboard: None,
        }
    }

    /// The pane is hidden (P6): the page's own visibility suppresses at once, the pane's alone
    /// waits [`Self::hide_delay`]. A server without Suppress Output keeps sending, and the tab
    /// keeps acknowledging without painting. Returns whether the output must be suppressed now.
    pub fn hide(&mut self, document_hidden: bool) -> bool {
        self.visible = false;
        self.page_hidden = document_hidden;
        self.suppress_at = None;
        if self.suppressed || !self.suppress_output {
            return false;
        }
        if document_hidden || self.hide_delay.is_zero() {
            self.suppressed = true;
            return true;
        }
        self.suppress_at = Some(tokio::time::Instant::now() + self.hide_delay);
        false
    }

    /// The pane is shown again (P6): the page and the pane are visible, a suppression still
    /// waiting is dropped, and the output is resumed and asked for again. Returns whether it was
    /// suppressed, so the caller sends the resuming Suppress Output.
    pub fn show(&mut self) -> bool {
        self.visible = true;
        self.page_hidden = false;
        self.suppress_at = None;
        std::mem::replace(&mut self.suppressed, false)
    }

    /// The hidden pane's delay ran out: its output is suppressed now (P6). False when it is no
    /// longer hidden, or was suppressed already.
    pub fn suppress_if_hidden(&mut self) -> bool {
        if self.suppressed || self.visible {
            return false;
        }
        self.suppress_at = None;
        if !self.suppress_output {
            return false;
        }
        self.suppressed = true;
        true
    }
}

/// The error a control that cannot be encoded ends the session with.
fn control_error(stage: &str) -> RdpError {
    RdpError::Protocol {
        stage: stage.to_string(),
    }
}

/// What one of the tab's requests becomes: the frames to write to the server. Input is encoded
/// for the server's input path; a resize waits for Display Control ([`resize_if_ready`]); a
/// resync sends the whole desktop again, from the session's image when legacy graphics drew it
/// (no round trip), else by asking the server for a full redraw. On Path A the redraw is the only
/// way H.264 gets an IDR to resume from (P3): a server that offers neither Refresh Rect nor
/// Suppress Output ends the session on Path A ([`GraphicsFailure::PathAKeyFrame`]). So does
/// [`Control::Stalled`], which the transport sends when a surface never got its IDR within its
/// second timeout ([`super::transport::IDR_TIMEOUT`]), so the tab connects again on Path B.
pub fn apply_control(
    stage: &mut ActiveStage,
    image: &mut DecodedImage,
    controls: &mut Controls,
    control: Control,
    graphics: &Graphics,
) -> Result<Vec<Vec<u8>>, RdpError> {
    match control {
        Control::Input(events) => {
            let events = input::coalesce_moves(&events);
            let desktop = controls.desktop.unwrap_or((image.width(), image.height()));
            if input::takes_fast_path(controls.input_flags) {
                let events = input::to_fast_path(&events, desktop, controls.input_flags);
                let outputs = stage
                    .process_fastpath_input(image, &events)
                    .map_err(|_| control_error("input"))?;
                Ok(outputs
                    .into_iter()
                    .filter_map(|output| match output {
                        ActiveStageOutput::ResponseFrame(bytes) => Some(bytes),
                        _ => None,
                    })
                    .collect())
            } else {
                let events = input::to_slow_path(&events, desktop, controls.input_flags);
                if events.is_empty() {
                    return Ok(Vec::new());
                }
                let mut buf = ironrdp_pdu::WriteBuf::new();
                stage
                    .encode_static(
                        &mut buf,
                        ironrdp_pdu::rdp::headers::ShareDataPdu::Input(
                            ironrdp_pdu::input::InputEventPdu(events),
                        ),
                    )
                    .map_err(|_| control_error("input"))?;
                Ok(vec![buf.into_inner()])
            }
        }
        Control::Resize(request) => {
            controls.pending_resize = Some(request);
            resize_if_ready(stage, controls)
        }
        Control::Resync => {
            let (width, height) = (image.width(), image.height());
            if controls.legacy {
                let whole = InclusiveRectangle {
                    left: 0,
                    top: 0,
                    right: width.saturating_sub(1),
                    bottom: height.saturating_sub(1),
                };
                if let Some(message) =
                    graphics::legacy_frame(image, &[whole], graphics.clock.now_ns())
                {
                    // R13: this desktop is drawn from legacy bitmap updates, not EGFX.
                    graphics.stats.codec(Codec::Legacy);
                    graphics.sink.send(message);
                }
                return Ok(Vec::new());
            }
            if controls.path_a && !controls.refresh_rect && !controls.suppress_output {
                return Err(graphics::fail(GraphicsFailure::PathAKeyFrame));
            }
            let (width, height) = controls.desktop.unwrap_or((width, height));
            stage
                .request_full_redraw(
                    width,
                    height,
                    controls.refresh_rect,
                    controls.suppress_output,
                )
                .map_err(|_| control_error("redraw"))
        }
        // R10: the pane has, or lost, the keyboard focus. A focused pane announces its clipboard
        // and watches it for changes; a pane without it announces nothing.
        Control::ClipboardFocus { focused } => {
            if let Some(clipboard) = controls.clipboard.as_mut() {
                clipboard.focus(focused);
            }
            Ok(Vec::new())
        }
        // Path A: a surface waited out both of its IDR timeouts, so the tab's H.264 stream can
        // never resume: Path B, whose decoder IronRDP drives, is tried instead (P3, §8.1).
        Control::Stalled => Err(graphics::fail(GraphicsFailure::PathAKeyFrame)),
        // P4: the tab closed a frame (presented, or replaced before it was shown): it is
        // acknowledged now, carrying the frames still waiting to be presented.
        Control::Ack { frame_id, ts_ns } => {
            let now = graphics.clock.now_ns();
            let stamp = (ts_ns != 0).then_some(ts_ns);
            let Some(ack) = controls.acks.acknowledge(frame_id, stamp, now) else {
                // A frame closed before this loop knew it (the transport's acknowledgement and the
                // graphics thread's report travel separately) is remembered for its report; a
                // second report of an acknowledged frame sends nothing.
                controls.acks.closed_early(frame_id);
                return Ok(Vec::new());
            };
            // R13: the HUD shows the frame's round trip, measured with one clock (§7).
            if let Some(latency) = controls.acks.last_latency {
                graphics.stats.round_trip(latency);
            }
            let Some(channel_id) = controls.acks.channel() else {
                // The graphics channel was never opened: there is nowhere to acknowledge it.
                return Ok(Vec::new());
            };
            let ack = ironrdp_dvc::DvcMessage::from(Box::new(
                ironrdp_egfx::pdu::GfxPdu::FrameAcknowledge(ack),
            ));
            Ok(vec![encode_graphics_replies(stage, channel_id, vec![ack])?])
        }
        // P6: the pane, or the whole page, went away. The page's own visibility suppresses at
        // once; a hidden pane after [`HIDE_DELAY`] (the session loop's timer). Shown again, a
        // suppressed output is resumed whole and the picture asked for again.
        Control::Visibility {
            visible,
            document_hidden,
        } => visibility(stage, image, controls, visible, document_hidden),
    }
}

/// R10: what the clipboard thread reported becomes what the channel writes (a format list, the
/// data the remote asked for, or a refusal), followed by whatever the channel's callbacks queued
/// meanwhile. A clipboard failure is logged by kind and never ends the session.
pub fn clipboard_event(
    stage: &mut ActiveStage,
    controls: &mut Controls,
    event: Option<clipboard::Event>,
) -> Result<Vec<Vec<u8>>, RdpError> {
    let Some(clipboard) = controls.clipboard.as_mut() else {
        return Ok(Vec::new());
    };
    match event {
        Some(clipboard::Event::Announce(formats)) => {
            clipboard.push(clipboard::Intent::Copy(formats))
        }
        Some(clipboard::Event::Data(data)) => clipboard.push(clipboard::Intent::Data(data)),
        // R10a/R10c: the wake itself carries nothing: what it announced is already queued, and the
        // drain below writes it (which is the point of waking the loop).
        Some(clipboard::Event::Wake) => {}
        Some(clipboard::Event::Failed(failure)) => {
            crate::diaglog::warn(&format!("rdp: clipboard failed ({})", failure.kind()));
        }
        // The clipboard thread ended: the session keeps running without a clipboard.
        None => {
            controls.clipboard = None;
            return Ok(Vec::new());
        }
    }
    clipboard_pending(stage, controls)
}

/// R10: the intents the CLIPRDR channel's callbacks queued are written now, in the order they were
/// produced. A clipboard that cannot be written (the server never joined the channel, a PDU that
/// does not encode) is logged by kind and dropped: it is never a reason to end the session.
///
/// R10c: a download the user asked for arrives as an intent too ([`clipboard::Intent::SaveFiles`]),
/// and starting it queues its first request, so the drain loops until nothing is left (bounded, in
/// case a transfer kept producing).
pub fn clipboard_pending(
    stage: &mut ActiveStage,
    controls: &mut Controls,
) -> Result<Vec<Vec<u8>>, RdpError> {
    let Some(clipboard) = controls.clipboard.as_mut() else {
        return Ok(Vec::new());
    };
    let mut written: Vec<Vec<u8>> = Vec::new();
    // A session's clipboard cannot produce this many in one drain; the bound only keeps a broken
    // transfer from looping here forever.
    for _ in 0..DRAIN_ROUNDS {
        let intents = clipboard.take_intents();
        if intents.is_empty() {
            break;
        }
        let messages: Vec<ironrdp_svc::SvcMessage> = {
            let Some(processor) = stage.get_svc_processor_mut::<ironrdp_cliprdr::CliprdrClient>()
            else {
                crate::diaglog::warn("rdp: clipboard has no channel");
                return Ok(written);
            };
            let mut messages = Vec::new();
            for intent in intents {
                let encoded = match intent {
                    clipboard::Intent::Copy(formats) => processor.initiate_copy(&formats),
                    clipboard::Intent::Paste(format) => processor.initiate_paste(format),
                    clipboard::Intent::Data(data) => processor.submit_format_data(data),
                    clipboard::Intent::FileCopy(files) => processor.initiate_file_copy(files),
                    clipboard::Intent::FileContents(data) => processor.submit_file_contents(data),
                    clipboard::Intent::FileRequest(request) => {
                        processor.request_file_contents(request)
                    }
                    // R10c: the user chose Save copied files…: the download starts here, and the
                    // callbacks queue its first request for the next round of this drain.
                    clipboard::Intent::SaveFiles(dir) => {
                        match processor.downcast_backend_mut::<clipboard::Backend>() {
                            Some(backend) => {
                                backend.start_save(dir);
                            }
                            None => crate::diaglog::warn("rdp: clipboard has no file backend"),
                        }
                        continue;
                    }
                };
                match encoded {
                    Ok(encoded) => messages.extend(Vec::<ironrdp_svc::SvcMessage>::from(encoded)),
                    // A channel the server has not completed (no FormatListResponse yet) or does
                    // not take files refuses these: the log carries the kind, never the clipboard.
                    Err(_) => crate::diaglog::warn("rdp: clipboard message refused"),
                }
            }
            messages
        };
        if messages.is_empty() {
            continue;
        }
        let ready = stage.process_svc_processor_messages(ironrdp_svc::SvcProcessorMessages::<
            ironrdp_cliprdr::CliprdrClient,
        >::new(messages));
        match ready {
            Ok(bytes) => written.push(bytes),
            Err(_) => {
                crate::diaglog::warn("rdp: clipboard is not on the wire");
                return Ok(written);
            }
        }
    }
    Ok(written)
}

/// How many rounds one drain may take (see [`clipboard_pending`]).
const DRAIN_ROUNDS: usize = 64;

/// P4, P6: what the tab's visibility report becomes, the frames to write to the server.
pub fn visibility(
    stage: &mut ActiveStage,
    image: &DecodedImage,
    controls: &mut Controls,
    visible: bool,
    document_hidden: bool,
) -> Result<Vec<Vec<u8>>, RdpError> {
    if !visible || document_hidden {
        if !controls.hide(document_hidden) {
            return Ok(Vec::new());
        }
        return suppress_output(stage);
    }
    let was_suppressed = controls.show();
    let mut written = Vec::new();
    let (width, height) = controls.desktop.unwrap_or((image.width(), image.height()));
    if was_suppressed {
        written.push(suppress_output_rect(stage, Some((width, height)))?);
    }
    // The server stopped drawing what the tab missed: a full redraw brings it back (and, on Path
    // A, an H.264 IDR to resume from, P3).
    if controls.refresh_rect {
        written.extend(
            stage
                .request_full_redraw(width, height, true, false)
                .map_err(|_| control_error("redraw"))?,
        );
    }
    Ok(written)
}

/// P6: the whole output is suppressed (`ActiveStage::encode_static`).
fn suppress_output(stage: &mut ActiveStage) -> Result<Vec<Vec<u8>>, RdpError> {
    Ok(vec![suppress_output_rect(stage, None)?])
}

/// P6: a `Suppress Output` PDU, `None` to suppress the whole desktop, `Some(size)` to resume
/// it with the whole area.
fn suppress_output_rect(
    stage: &mut ActiveStage,
    resume: Option<(u16, u16)>,
) -> Result<Vec<u8>, RdpError> {
    use ironrdp_pdu::rdp::headers::ShareDataPdu;
    use ironrdp_pdu::rdp::suppress_output::SuppressOutputPdu;
    let desktop_rect = resume.map(|(width, height)| InclusiveRectangle {
        left: 0,
        top: 0,
        right: width.saturating_sub(1),
        bottom: height.saturating_sub(1),
    });
    let mut buf = ironrdp_pdu::WriteBuf::new();
    stage
        .encode_static(
            &mut buf,
            ShareDataPdu::SuppressOutput(SuppressOutputPdu { desktop_rect }),
        )
        .map_err(|_| control_error("suppress output"))?;
    Ok(buf.into_inner())
}

/// Sends the waiting resize once Display Control is ready (R8); until then (or on a server
/// without it) the request waits and nothing is sent. A size already asked for is not sent again.
pub fn resize_if_ready(
    stage: &mut ActiveStage,
    controls: &mut Controls,
) -> Result<Vec<Vec<u8>>, RdpError> {
    let Some(request) = controls.pending_resize else {
        return Ok(Vec::new());
    };
    if controls.asked == Some(request) {
        controls.pending_resize = None;
        return Ok(Vec::new());
    }
    match stage.encode_resize(request.width, request.height, Some(request.scale), None) {
        None => Ok(Vec::new()),
        Some(Ok(bytes)) => {
            controls.asked = Some(request);
            controls.pending_resize = None;
            Ok(vec![bytes])
        }
        Some(Err(_)) => Err(control_error("resize")),
    }
}

/// After the Deactivation-Reactivation Sequence: the desktop has the size the server finalized
/// (the session's image is replaced and the tab told), and the server's new input capabilities
/// and redraw support apply.
pub fn apply_activation(
    image: &mut DecodedImage,
    controls: &mut Controls,
    graphics: &Graphics,
    state: &ConnectionActivationState,
) {
    let ConnectionActivationState::Finalized {
        desktop_size,
        input_flags,
        refresh_rect_support,
        suppress_output_support,
        ..
    } = state
    else {
        return;
    };
    let (width, height) = (
        desktop_size.width.clamp(MIN_SIDE, MAX_SIDE),
        desktop_size.height.clamp(MIN_SIDE, MAX_SIDE),
    );
    *image = DecodedImage::new(PixelFormat::BgrA32, width, height);
    controls.input_flags = *input_flags;
    controls.refresh_rect = *refresh_rect_support;
    controls.suppress_output = *suppress_output_support;
    // The server chose the size: a later request for the old one is sent again.
    controls.asked = None;
    controls.desktop = None;
    graphics
        .sink
        .send(frames::size_message(graphics.clock.now_ns(), width, height));
}

/// Runs the Deactivation-Reactivation Sequence (MS-RDPBCGR 1.3.1.3) after a Server Deactivate All
/// PDU, with IronRDP's activation sequence, then reactivates the active stage.
async fn reactivate<S>(
    framed: &mut TokioFramed<S>,
    stage: &mut ActiveStage,
    image: &mut DecodedImage,
    controls: &mut Controls,
    graphics: &Graphics,
) -> Result<(), RdpError>
where
    S: AsyncRead + AsyncWrite + Send + Sync + Unpin,
{
    let error = || control_error("reactivation");
    let mut sequence = controls.activation.as_ref().ok_or_else(error)?.create();
    let mut buf = ironrdp_pdu::WriteBuf::new();
    loop {
        ironrdp_tokio::single_sequence_step(framed, &mut sequence, &mut buf)
            .await
            .map_err(|_| error())?;
        let state = sequence.connection_activation_state();
        if let ConnectionActivationState::Finalized {
            share_id,
            static_channel_chunk_size,
            enable_server_pointer,
            pointer_software_rendering,
            ..
        } = state
        {
            if !stage.reactivate(
                sequence.io_channel_id(),
                sequence.user_channel_id(),
                share_id,
                enable_server_pointer,
                pointer_software_rendering,
                static_channel_chunk_size,
            ) {
                return Err(error());
            }
            apply_activation(image, controls, graphics, &state);
            return Ok(());
        }
    }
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
    controls: &mut Controls,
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
                    Some(GfxReply::Resized { width, height }) => {
                        let side = |side: u16| side.clamp(MIN_SIDE, MAX_SIDE);
                        controls.desktop = Some((side(width), side(height)));
                    }
                    Some(GfxReply::Frames { channel_id, frames }) => {
                        // Path A (P4): these wait for the tab to close them; a frame already
                        // reported closed gets its acknowledgement now.
                        let closed = controls.acks.frames(channel_id, &frames);
                        if !closed.is_empty() {
                            let messages: Vec<ironrdp_dvc::DvcMessage> = closed
                                .into_iter()
                                .map(|ack| {
                                    ironrdp_dvc::DvcMessage::from(Box::new(
                                        ironrdp_egfx::pdu::GfxPdu::FrameAcknowledge(ack),
                                    ))
                                })
                                .collect();
                            let bytes = encode_graphics_replies(stage, channel_id, messages)?;
                            framed
                                .write_all(&bytes)
                                .await
                                .map_err(|err| RdpError::Unreachable {
                                    reason: io_reason(&err).to_string(),
                                })?;
                        }
                    }
                    // The thread ended without failing: nothing more will come.
                    None => graphics.replies = None,
                }
                continue;
            }
            // The branch only runs while the receiver is there, so the `expect` cannot fail.
            control = async { controls.receiver.as_mut().expect("guarded by the branch condition").recv().await },
                if controls.receiver.is_some() =>
            {
                match control {
                    Some(control) => {
                        for bytes in apply_control(stage, image, controls, control, graphics)? {
                            framed
                                .write_all(&bytes)
                                .await
                                .map_err(|err| RdpError::Unreachable {
                                    reason: io_reason(&err).to_string(),
                                })?;
                        }
                    }
                    // The transport ended: the tab sends nothing more.
                    None => controls.receiver = None,
                }
                continue;
            }
            // R10: the clipboard thread reported something (the local clipboard changed, the data
            // the remote asked for is ready). The branch only runs while the clipboard is there,
            // so the `expect` cannot fail.
            event = async { controls.clipboard.as_mut().expect("guarded by the branch condition").next_event().await },
                if controls.clipboard.is_some() =>
            {
                for bytes in clipboard_event(stage, controls, event)? {
                    framed
                        .write_all(&bytes)
                        .await
                        .map_err(|err| RdpError::Unreachable {
                            reason: io_reason(&err).to_string(),
                        })?;
                }
                continue;
            }
            _ = tokio::time::sleep_until(controls.suppress_at.unwrap_or_else(tokio::time::Instant::now)),
                if controls.suppress_at.is_some() =>
            {
                // P6: the hidden pane waited long enough; its output is suppressed until it is
                // shown again.
                controls.suppress_at = None;
                if controls.suppress_if_hidden() {
                    for bytes in suppress_output(stage)? {
                        framed
                            .write_all(&bytes)
                            .await
                            .map_err(|err| RdpError::Unreachable {
                                reason: io_reason(&err).to_string(),
                            })?;
                    }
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
                ActiveStageOutput::DeactivateAll => {
                    reactivate(framed, stage, image, controls, graphics).await?;
                }
                // Graphics are sent below, once per update; the pointer is the tab's own.
                _ => {}
            }
        }
        // R10: what the CLIPRDR channel asked while this PDU was processed (the remote copied, or
        // wants a format this side holds) goes out with the rest of this round.
        for bytes in clipboard_pending(stage, controls)? {
            framed
                .write_all(&bytes)
                .await
                .map_err(|err| RdpError::Unreachable {
                    reason: io_reason(&err).to_string(),
                })?;
        }
        let damage = stage.take_damage_regions();
        if !damage.is_empty() {
            controls.legacy = true;
            if let Some(message) = graphics::legacy_frame(image, &damage, graphics.clock.now_ns()) {
                // R13: a server without EGFX draws with legacy bitmap updates.
                graphics.stats.codec(Codec::Legacy);
                graphics.sink.send(message);
            }
        }
        // A resize that waited for Display Control goes once the channel is ready (R8).
        for bytes in resize_if_ready(stage, controls)? {
            framed
                .write_all(&bytes)
                .await
                .map_err(|err| RdpError::Unreachable {
                    reason: io_reason(&err).to_string(),
                })?;
        }
    }
}

/// The error a PDU the active stage could not process ends the session with. A fast-path PDU
/// carries only the legacy picture (bitmaps, surface bits, pointer and palette), so its failure is
/// a picture the session cannot draw: the graphics error, logged by kind (R4-003). Anything else is
/// the session's protocol error.
pub(crate) fn process_error(
    action: ironrdp_pdu::Action,
    err: &ironrdp_session::SessionError,
) -> RdpError {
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
