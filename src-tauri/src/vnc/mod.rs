//! Embedded VNC (RFB) sessions (`docs/vnc-prd.md` V2): an RFB 3.8 client written here, drawing into
//! the same tab transport RDP uses.
//!
//! # What V2 is
//!
//! [`session::connect`] dials the server with `TCP_NODELAY`, refuses clear text to a non-private peer
//! (§9, [`rfb::cleartext_allowed`]), runs the version and security handshake and authenticates with
//! `None` or VNC Authentication ([`des`]), then [`session::run_with`] drives the update loop: `Raw`,
//! `CopyRect` and Tight ([`tight`]: fill, JPEG through the pure-Rust `zune-jpeg`, and zlib on four
//! persistent streams) rectangles are applied to a CPU shadow framebuffer ([`fb`]) in the server's
//! order, and the damage is sent to the tab as the RDP frame messages ([`crate::rdp::frames`]) with
//! `surface = 0` (P1). V3 adds Continuous Updates and Fence (R7: with a server that confirms both,
//! the server pushes updates and no request goes out per frame; [`session`]) and the local cursor
//! (R8, [`cursor`]: Cursor With Alpha, Cursor and XCursor shapes sent to the tab as straight RGBA
//! `KIND_CURSOR` messages). Nothing here is drawn in the webview: V4 embeds the pane and decides how
//! the cursor is shown.
//!
//! V4's backend half adds the input path (R11, R13, R14b, [`input`]): the tab's pointer and keyboard
//! events, in the same binary framing RDP uses, become `PointerEvent`s (wheel as buttons 4–7,
//! ExtendedMouseButtons, QEMU relative movement), QEMU Extended Key Events with the XT scancode or,
//! without them, `KeyEvent`s with US-layout keysyms ([`keysym`]); QEMU LED State keeps Caps Lock
//! and Num Lock in step. A view-only session drops all of it; resize requests land in V6.
//!
//! V5 adds the other two encodings and decodes JPEG off the reader (P2): `SetEncodings` names `ZRLE`
//! (16, [`zrle`]) and `Hextile` (5, [`hextile`]) after Tight and before `CopyRect` and `Raw`, and
//! [`decode::Decoders`] holds everything a session decodes with — Tight's four zlib streams, ZRLE's
//! single one ([`zrle::ZrleState`], `zlib-rs`) and the bounded pool Tight's JPEG rectangles are
//! decoded on ([`decode::DecodePool`]). The rectangles that carry stream state stay on the reader,
//! in the server's order; a JPEG is applied in that order too, before the next rectangle that
//! writes pixels.
//!
//! V6 makes the picture follow the link and the pane (R9, R10, R14). [`quality`] holds R9's four
//! levels — `lossless` (Tight without JPEG), `high`, `medium` and `low`, each a set of Tight
//! hints: the JPEG quality level, the fine-grained quality, the chrominance subsampling and the
//! compression level — and the adaptive [`quality::Controller`], which measures the throughput of
//! the updates as they are read and steps a level at a time with R9's hysteresis. A level can change
//! at any time, with no reconnect, through `vnc_set_quality`. A desktop that goes quiet with JPEG on
//! it is asked for again losslessly, box by box, and any input cancels that. [`rfb`] also speaks
//! `ExtendedDesktopSize` and `SetDesktopSize` (R10): the server's layout resizes the shadow
//! framebuffer, and the tab's resize request becomes one screen covering the pane's size. A hidden
//! tab asks for nothing — continuous updates off, no requests — and shown again it is given the whole
//! screen (R14). [`stats`] collects what `vnc_stats` answers for the HUD (encoding, quality, level,
//! throughput, round trip, decode time, request-to-update time and R14's "Server-bound").
//!
//! V7 makes the stream's security R5's (R5, R5b, R6). [`security`] is the choice, a pure function of
//! what the server offers, whether the host has a pin, whether the socket's peer is private and what
//! the session can authenticate with: VeNCrypt with an X.509 sub-type first ([`vencrypt`]: 262
//! `X509Plain`, 261 `X509Vnc`, 260 `X509None`, inside TLS), then RSA-AES — which this version names
//! but does not speak, so it is refused by name rather than downgraded — and only then clear text,
//! which needs a private peer (R5b) or an explicit `none`, and never follows a pin: a host that was
//! encrypted once and now offers no encryption fails as [`VncError::Downgrade`]. A VeNCrypt
//! certificate (or, for RSA-AES, a server key) is trusted by its SubjectPublicKeyInfo fingerprint in
//! `vnc_known_hosts.json` ([`known_hosts`], RDP's store with its own file, lock and atomic write),
//! checked **before the first credential byte**: an unknown host is
//! [`VncError::UnknownHost`] — the fingerprint and the certificate's fields for R6a's prompt, stored
//! by `vnc_trust_host` — and a changed key is [`VncError::CertificateChanged`] until the user forgets
//! the pin with `vnc_forget_host` (R6b). TLS itself is rustls with a verifier that accepts any chain
//! but still checks the handshake signature ([`vencrypt`]'s `AnyCertificate`), and no anonymous-TLS
//! sub-type is ever chosen: rustls has no anonymous key exchange (vnc-prd §13 Q4).
//!
//! V8 (R5a) puts the whole stream inside an SSH session (`security: "ssh-tunnel"`, [`tunnel`]).
//! [`session::connect`] opens no socket of its own for it: [`tunnel::open`] connects the saved SSH
//! target — its jump hosts, proxy command, `known_hosts` policy and credentials, exactly as an SSH tab
//! or a tunnel does — and opens a `direct-tcpip` channel to the VNC host, which the SSH server resolves
//! on its side. So no TCP connection reaches the VNC host from this machine, and the SSH host key is
//! checked before the channel, and so before the first RFB byte, is opened. The channel is a
//! [`rfb::Stream`] like the socket it replaces: the handshake, the decoders and the input path are the
//! same, a VeNCrypt X.509 server still gets TLS inside the tunnel, and clear text (`None`, VNC
//! Authentication) is allowed inside it because SSH already encrypts the leg that leaves this machine
//! (R5b judges the SSH leg, not the VNC host). The tunnel's SSH connection is closed when the session
//! ends — including a `vnc_close` that aborts it — so no SSH task or socket is left behind.
//!
//! V11 (R9a, backend) offers Open H.264 (encoding 50, [`h264`]) — first, before Tight — only when the
//! tab says it decodes H.264 (`vnc_connect`'s `h264`), and refuses it from a server otherwise. Its
//! rectangles are never decoded here: each context (a rectangle's position and size) is one Path A
//! surface on the tab's transport, created and placed when it first appears, and its data is one
//! `KIND_AVC420` chunk on it, so the tab decodes it with RDP's WebCodecs path. The other encodings
//! keep painting the shadow framebuffer; where one paints over an H.264 region, that part is also
//! painted on the context's surface, so the last writer wins. Drops follow the transport's Path A
//! rules, and a context that never gets its key frame back ends the session with the `h264` protocol
//! stage, on which the tab connects again without the flag.
//!
//! # Transport (P1)
//!
//! A session's frames reach its tab exactly as an RDP session's do: [`crate::rdp::transport::bind`]
//! opens a loopback WebSocket with a fresh 256-bit token, [`crate::rdp::transport::VideoServer`]
//! accepts only this app's origin with that token, and [`crate::rdp::transport::FrameQueue`] holds
//! the frames within [`crate::rdp::transport::FRAME_BUDGET`] until the tab takes them. The tab writes
//! its input and requests back on the same socket ([`crate::rdp::input::Control`]).
//!
//! # Commands
//!
//! - `vnc_connect(request)` → `{ id, storageWarning?, video: { port, token } }`: opens the session.
//!   The tab then opens `ws://127.0.0.1:<port>/<token>`. A failure is a typed [`VncError`]; no error
//!   carries a password or a challenge. With `target.security: "ssh-tunnel"` (R5a) the request also
//!   carries `tunnel`, the saved SSH session `tunnelVia` names — its target, jump hosts, proxy command,
//!   `trustedFingerprint` and password `storage`, exactly as `tunnel_start` receives them — and the
//!   session runs inside that SSH connection ([`tunnel`]). `h264: true` (R9a; absent is false) says the
//!   tab decodes H.264 with WebCodecs, so Open H.264 is offered ([`h264`]).
//! - `vnc_close(id)`: closes or cancels it; dropping the socket is the disconnect.
//! - `vnc_set_quality(id, quality)` → `bool`: applies another quality to the live session at once
//!   (R9): `auto`, `lossless`, `high`, `medium` or `low`. False when it is not live; an unknown
//!   quality is a typed [`VncError::InvalidField`].
//! - `vnc_stats(id)` → `{ encoding?, quality, level, throughputBps?, roundTripMs?, decodeMs?,
//!   requestToUpdateMs?, serverBound } | null`: what the live session measured for the status HUD
//!   (R14, [`stats`]). `null` when it is not live; a value that was not measured yet is absent,
//!   never zero. Nothing in it names a host, a user or a byte of the picture.
//! - `vnc_known_hosts()` → `[{ address, spkiSha256, subject, firstSeen }]`: the pinned hosts of
//!   `vnc_known_hosts.json` (R5, R6a), sorted by address. An unreadable file is an error, never an
//!   empty list.
//! - `vnc_trust_host(address, fingerprint, subject)` → `bool`: stores the pin the user accepted in
//!   R6a's prompt. A host already pinned to another key is refused until it is forgotten (R6b).
//! - `vnc_forget_host(address)` → `bool`: forgets a pin, so the next connection asks again (R6b) and
//!   R5's downgrade refusal stops applying.
//!
//! # Event `vnc-session`
//!
//! [`session::SESSION_EVENT`] is emitted to the window that opened the session when it ends by
//! itself: `{ id, kind: "closed" }` when the server closed it, `{ id, kind: "failed", error }` with a
//! typed error, or `{ id, kind: "videoClosed" }` when the tab's video socket closed while the session
//! was alive. A session the user closed with `vnc_close` emits nothing.

pub mod clipboard;
pub mod cursor;
pub mod decode;
pub mod des;
pub mod fb;
pub mod h264;
pub mod hextile;
pub mod input;
pub mod keysym;
pub mod known_hosts;
pub mod native;
pub mod quality;
pub mod rfb;
pub mod security;
pub mod session;
pub mod stats;
pub mod tight;
pub mod tunnel;
pub mod vencrypt;
pub mod zrle;

#[cfg(test)]
mod tests;

use std::path::PathBuf;
use std::sync::Arc;

use tauri::{AppHandle, Emitter, Manager, State};

use crate::rdp::input::Control;
use crate::rdp::session::CertificateInfo;
use crate::rdp::transport::{FRAME_BUDGET, FrameQueue, FrameSink, VideoServer};
use crate::secrets::SharedSecrets;
use fb::FbError;
use session::{Attempt, SessionHooks, VncConnectRequest, VncConnected, VncEvent, VncManager};
use stats::StatsView;

/// The tab's requests that may wait for the session loop; past it the socket stops reading, so the
/// tab's own send buffer holds them (as RDP).
const CONTROL_QUEUE: usize = 64;

/// Live session commands (quality, view-only, clipboard, refresh, screenshot) queued for the loop.
const COMMAND_QUEUE: usize = 16;

/// Maximum wait for the live loop to answer a screenshot snapshot request.
const SCREENSHOT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Every way a VNC session can fail, typed so the UI translates it. `reason`, `stage` and `feature`
/// hold fixed codes from this module; the only server text that travels is the security failure
/// reason (R6: "The server's reason … is shown verbatim"), bounded and stripped of control
/// characters. No error ever carries a password, a challenge or a key.
#[derive(Debug, thiserror::Error, PartialEq, Eq, serde::Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum VncError {
    /// A session field the connection cannot use safely; `field` uses the session's names.
    #[error("The {field} is not valid: {reason}.")]
    InvalidField { field: String, reason: String },
    /// The server asks for VNC Authentication and no password was typed or saved.
    #[error("The password is needed to connect.")]
    PasswordRequired,
    /// The server rejected the authentication; on RFB 3.8 it says why (R6).
    #[error("The server rejected the connection.")]
    AuthFailed {
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// The server offers only security types this client does not speak (R6); `requested` is the
    /// first offered type's name.
    #[error("This server asks for {requested} authentication, which PlexusTerm does not support.")]
    UnsupportedSecurity { requested: String },
    /// The server's certificate (or key) is not pinned yet (`docs/vnc-prd.md` R5): the tab shows the
    /// first-connection prompt built from `certificate` and stores the pin with `vnc_trust_host`.
    #[error("The server's certificate is not known yet.")]
    UnknownHost {
        /// `AA:BB:…` over the certificate's SubjectPublicKeyInfo.
        fingerprint: String,
        certificate: Box<CertificateInfo>,
    },
    /// A pinned host presents another key: refused until the pin is forgotten (R6b).
    #[error("The server's certificate key changed.")]
    CertificateChanged { old: String, new: String },
    /// The certificate the server presented could not be read, so it cannot be pinned.
    #[error("The server's certificate cannot be read.")]
    CertificateUnreadable,
    /// The pin store could not be read or written; `reason` is `unreadable` or `unwritable`.
    #[error("The known VNC hosts cannot be read or written ({reason}).")]
    KnownHosts { reason: String },
    /// A host that has a pin no longer offers encryption (R5): someone may be intercepting it.
    #[error("This server used to offer encryption and no longer does.")]
    Downgrade,
    /// The TLS handshake failed; `reason` is `handshake`, `closed` or `failed`.
    #[error("TLS failed ({reason}).")]
    Tls { reason: String },
    /// Clear text to a peer that is not private, and the session did not choose it (§9, R5b).
    #[error("This connection would not be encrypted.")]
    InsecurePeer,
    /// The session asks for encryption and the server offers none this client can use.
    #[error("This connection needs encryption, which this server does not offer.")]
    EncryptionRequired,
    /// A session setting this version does not implement yet; `feature` is a fixed code.
    #[allow(
        dead_code,
        reason = "the tab still translates this code and a later slice may name another feature; the SSH tunnel it named is V8 (R5a)"
    )]
    #[error("This connection needs {feature}, which PlexusTerm does not offer yet.")]
    Unavailable { feature: String },
    /// R5a: the SSH host key of the tunnel's session is not known yet. `fingerprint` is what the tab's
    /// trust prompt shows and what it hands back as the tunnel's `trustedFingerprint`; `hop` is the
    /// 1-based jump host the key belongs to, when it is not the target itself.
    #[error("The authenticity of the SSH host {host} cannot be established ({fingerprint}).")]
    SshHostKey {
        host: String,
        fingerprint: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        hop: Option<usize>,
    },
    /// R5a: the SSH host key of the tunnel's session changed, so the tunnel is refused.
    #[error("The SSH host key of {host} has changed ({fingerprint}).")]
    SshHostKeyChanged {
        host: String,
        fingerprint: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        hop: Option<usize>,
    },
    /// R5a: the SSH session the tunnel runs in refused the login.
    #[error("The SSH session used for this tunnel refused the login.")]
    SshAuthFailed {
        #[serde(skip_serializing_if = "Option::is_none")]
        hop: Option<usize>,
    },
    /// R5a: the SSH tunnel could not be opened. `reason` is a fixed code, never the SSH backend's own
    /// text: `secretMissing`, `passwordCommand`, `timeout`, `jumps`, `proxy`, `unreachable`, `channel`
    /// (the server refused or could not reach the VNC host) or `failed`; `hop` is the jump host, if any.
    #[error("The SSH tunnel could not be opened ({reason}).")]
    SshTunnel {
        reason: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        hop: Option<usize>,
    },
    /// The host could not be reached; `reason` is `refused`, `timeout`, `dns`, `unreachable` or
    /// `failed`.
    #[error("The server could not be reached ({reason}).")]
    Unreachable { reason: String },
    /// The RFB stream was not what the protocol requires; `stage` names the step.
    #[error("The RFB protocol failed ({stage}).")]
    Protocol { stage: String },
    /// The connection ended or failed while it was running; `reason` is `closed`, `aborted`,
    /// `timeout` or `failed`.
    #[error("The connection failed ({reason}).")]
    Connection { reason: String },
    /// A session with this id is already connecting or connected.
    #[error("This remote desktop is already open.")]
    AlreadyOpen,
    /// The tab was closed while connecting.
    #[error("The connection was cancelled.")]
    Cancelled,
    /// R14b: saving or copying a screenshot failed; `reason` is `encode`, `write` or `clipboard`.
    #[error("The screenshot could not be saved ({reason}).")]
    Screenshot { reason: String },
}

impl From<FbError> for VncError {
    fn from(err: FbError) -> Self {
        let stage = match err {
            FbError::TooLarge => "framebuffer",
            FbError::OutOfBounds => "rect",
        };
        Self::Protocol {
            stage: stage.to_string(),
        }
    }
}

/// Runs a live session (`session`, given the frame sink and the tab's requests) next to its video
/// socket (`video`), exactly as [`crate::rdp::supervise`] does for RDP.
///
/// `release` removes the session's own slot from the [`VncManager`]; `announce` tells the tab how the
/// session ended, after the slot is released and before the socket closes, so the tab never sees its
/// socket close before the reason. Whatever ends first ends both: the session closes the socket, and
/// a socket that ends while the session is alive (the tab closed it, or a webview reload dropped it)
/// drops the session ([`VncEvent::VideoClosed`]). Either way the frame queue is closed, which frees
/// the frames waiting in it.
async fn supervise<F, Fut>(
    session: F,
    video: VideoServer,
    queue: Arc<FrameQueue>,
    id: String,
    release: impl FnOnce() -> bool,
    announce: impl FnOnce(&VncEvent),
) -> Option<VncEvent>
where
    F: FnOnce(Arc<dyn FrameSink>, tokio::sync::mpsc::Receiver<Control>) -> Fut,
    Fut: std::future::Future<Output = Result<(), VncError>>,
{
    let (controls, receiver) = tokio::sync::mpsc::channel(CONTROL_QUEUE);
    let socket_queue = queue.clone();
    let log = session::log_id(&id);
    // The socket runs on its own task, so writing frames never waits for the session loop; the guard
    // aborts it when the session ends or this task is aborted (the tab closed).
    let mut socket = AbortOnDrop(tokio::spawn(async move {
        match video.accept().await {
            Ok(socket) => crate::rdp::transport::serve(socket, socket_queue, controls).await,
            Err(_) => crate::diaglog::warn(&format!(
                "vnc: session {log} video socket not accepted (its ticket or origin was refused)"
            )),
        }
    }));
    let sink: Arc<dyn FrameSink> = queue.clone();
    let running = session(sink, receiver);
    let result = tokio::select! {
        biased;
        result = running => Some(result),
        _ = &mut socket.0 => None,
    };
    // The slot is released and the tab told how the session ended before its socket closes.
    if !release() {
        queue.close();
        return None;
    }
    let event = match result {
        Some(Ok(())) => VncEvent::Closed { id },
        Some(Err(error)) => {
            // S21: the live session's own failure, with the session's id and the error's codes.
            crate::diaglog::error(&format!(
                "vnc: session {} failed ({})",
                session::log_id(&id),
                session::log_code(&error)
            ));
            VncEvent::Failed { id, error }
        }
        None => VncEvent::VideoClosed { id },
    };
    announce(&event);
    queue.close();
    Some(event)
}

/// Aborts a task when dropped: the session's socket ends with the session.
struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Opens the embedded session of `request`. The id is the tab's, so `vnc_close` can cancel the
/// connection while it is still being made. The password never reaches the webview, a log line, an
/// error or disk in clear text.
#[tauri::command]
pub async fn vnc_connect(
    app: AppHandle,
    window: tauri::WebviewWindow,
    request: VncConnectRequest,
    secrets: State<'_, SharedSecrets>,
    manager: State<'_, VncManager>,
) -> Result<VncConnected, VncError> {
    let id = request.id.clone();
    let address = request.target.address();
    // R5: the pin of this host is read before the handshake reaches the certificate.
    let pins = known_hosts_path(&app)?;
    // A claim, not just the id: only this attempt may publish or remove its slot.
    let Attempt { generation, cancel } = manager.begin(&id)?;
    let log_id = session::log_id(&id);
    crate::diaglog::info(&format!("vnc: session {log_id} connecting ({address})"));
    // R5a: the SSH host key of a tunnel is checked against the user's own `known_hosts`, as an SSH
    // tab's is.
    let ssh_known_hosts = crate::platform::known_hosts_path();
    let mut connecting = Box::pin(session::connect(
        &request,
        Some(&*secrets),
        &pins,
        &ssh_known_hosts,
    ));
    let connected = tokio::select! {
        result = &mut connecting => result,
        _ = cancel => Err(VncError::Cancelled),
    };
    let connected = match connected {
        Ok(connected) => connected,
        Err(err) => {
            manager.take(&id, generation);
            crate::diaglog::error(&format!(
                "vnc: session {log_id} to {address} failed ({})",
                session::log_code(&err)
            ));
            return Err(err);
        }
    };
    let warning = connected.storage_warning();
    let desktop_name = connected.desktop_name().to_string();
    // P1: the session's own loopback socket, opened by this window's tab with the ticket.
    let (video, ticket) =
        match crate::rdp::transport::bind(crate::rdp::transport::app_origins()).await {
            Ok(bound) => bound,
            Err(_) => {
                manager.take(&id, generation);
                crate::diaglog::error(&format!("vnc: session {log_id} has no video socket"));
                return Err(VncError::Protocol {
                    stage: "transport".to_string(),
                });
            }
        };
    let label = window.label().to_string();
    let task_app = app.clone();
    let task_id = id.clone();
    let task_log_id = log_id.clone();
    let queue = FrameQueue::new(FRAME_BUDGET);
    // R9/R12/R13/R14b: live commands reach the running loop through this channel, and the loop
    // records what `vnc_stats` answers.
    let (commands, command_rx) = tokio::sync::mpsc::channel(COMMAND_QUEUE);
    let stats = Arc::new(stats::Stats::new());
    let session_stats = stats.clone();
    let name_app = app.clone();
    let name_label = label.clone();
    let name_id = id.clone();
    let hooks = SessionHooks {
        clipboard: Some(Arc::new(clipboard::AppClipboard::new(app.clone()))),
        on_desktop_name: Some(Box::new(move |name| {
            let event = VncEvent::DesktopName {
                id: name_id.clone(),
                name,
            };
            let _ = name_app.emit_to(name_label.as_str(), session::SESSION_EVENT, &event);
        })),
    };
    let task = tokio::spawn(async move {
        let releasing = task_app.clone();
        let release_id = task_id.clone();
        supervise(
            move |sink, controls| {
                session::run_with(connected, sink, controls, command_rx, session_stats, hooks)
            },
            video,
            queue,
            task_id.clone(),
            move || {
                releasing
                    .state::<VncManager>()
                    .take(&release_id, generation)
            },
            move |event| {
                if matches!(event, VncEvent::VideoClosed { .. }) {
                    crate::diaglog::info(&format!(
                        "vnc: video socket closed, session ended ({task_log_id})"
                    ));
                }
                let _ = task_app.emit_to(label.as_str(), session::SESSION_EVENT, event);
            },
        )
        .await;
    });
    if !manager.publish(&id, generation, task.abort_handle(), commands, stats) {
        task.abort();
        return Err(VncError::Cancelled);
    }
    crate::diaglog::info(&format!("vnc: session {log_id} connected to {address}"));
    Ok(VncConnected {
        id,
        desktop_name,
        storage_warning: warning,
        video: ticket,
    })
}

/// Closes or cancels the session of `id`; the remote desktop keeps running on the server.
#[tauri::command]
pub fn vnc_close(id: String, manager: State<'_, VncManager>) -> bool {
    let closed = manager.close(&id);
    if closed {
        crate::diaglog::info(&format!("vnc: session {} closed", session::log_id(&id)));
    }
    closed
}

/// R9: applies another quality to the live session of `id` at once, with no reconnect. `quality` is
/// `auto`, `lossless`, `high`, `medium` or `low` (R9's **Quality** menu). False when there is no
/// live session (or it is not taking requests); an unknown quality is an [`VncError::InvalidField`].
#[tauri::command]
pub fn vnc_set_quality(
    id: String,
    quality: String,
    manager: State<'_, VncManager>,
) -> Result<bool, VncError> {
    let log_id = session::log_id(&id);
    let mode = parse_quality(&quality).ok_or_else(|| {
        // S21: the refused value itself is not logged (it comes from the webview).
        crate::diaglog::error(&format!(
            "vnc: session {log_id} was asked for an unknown quality"
        ));
        VncError::InvalidField {
            field: "quality".to_string(),
            reason: "unknown".to_string(),
        }
    })?;
    let applied = manager.set_quality(&id, mode);
    if applied {
        crate::diaglog::info(&format!("vnc: session {log_id} quality {}", mode.token()));
    } else {
        crate::diaglog::warn(&format!(
            "vnc: session {log_id} has no live session to change the quality of"
        ));
    }
    Ok(applied)
}

/// The quality a token names: R9's four levels, or `auto` for the adaptive controller. The target's
/// older spellings (`lan`, `broadband`) are accepted, as [`session::VncQuality`] accepts them.
fn parse_quality(text: &str) -> Option<quality::Mode> {
    let text = text.trim();
    if text == "auto" {
        return Some(quality::Mode::Auto);
    }
    let known = quality::Level::parse(text).is_some() || matches!(text, "lan" | "broadband");
    known.then(|| quality::Mode::parse(text))
}

/// R14: what the live session of `id` measured for the status HUD, or `None` when it is not live.
/// Every value that was not measured yet is absent, never zero.
#[tauri::command]
pub fn vnc_stats(manager: State<'_, VncManager>, id: String) -> Option<StatsView> {
    manager.stats(&id).map(|stats| stats.view())
}

/// R13: toggles view-only mode on a live session without reconnecting. When `true`, all input is
/// dropped and clipboard sharing stops in both directions.
#[tauri::command]
pub fn vnc_set_view_only(id: String, view_only: bool, manager: State<'_, VncManager>) -> bool {
    let applied = manager.set_view_only(&id, view_only);
    if applied {
        crate::diaglog::info(&format!(
            "vnc: session {} view-only={view_only}",
            session::log_id(&id)
        ));
    }
    applied
}

/// R12: toggles clipboard sharing on a live session without reconnecting.
#[tauri::command]
pub fn vnc_set_clipboard(id: String, enabled: bool, manager: State<'_, VncManager>) -> bool {
    let applied = manager.set_clipboard(&id, enabled);
    if applied {
        crate::diaglog::info(&format!(
            "vnc: session {} clipboard={enabled}",
            session::log_id(&id)
        ));
    }
    applied
}

/// R14b: asks the live session to send a non-incremental `FramebufferUpdateRequest` for the full
/// desktop.
#[tauri::command]
pub fn vnc_refresh(id: String, manager: State<'_, VncManager>) -> bool {
    manager.refresh(&id)
}

/// Converts BGRA pixels (with arbitrary padding byte) into opaque RGBA (`A = 255`).
pub(crate) fn bgra_to_opaque_rgba(bgra: &[u8]) -> Vec<u8> {
    let mut rgba = Vec::with_capacity(bgra.len());
    for pixel in bgra.as_chunks::<4>().0 {
        rgba.extend_from_slice(&[pixel[2], pixel[1], pixel[0], 0xff]);
    }
    rgba
}

/// Encodes a BGRA shadow framebuffer snapshot as a PNG byte vector (R14b).
pub(crate) fn encode_png(width: u16, height: u16, bgra: &[u8]) -> Result<Vec<u8>, VncError> {
    let expected = usize::from(width)
        .checked_mul(usize::from(height))
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| VncError::Screenshot {
            reason: "encode".to_string(),
        })?;
    if width == 0 || height == 0 || bgra.len() != expected {
        return Err(VncError::Screenshot {
            reason: "encode".to_string(),
        });
    }
    let rgba = bgra_to_opaque_rgba(bgra);
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, u32::from(width), u32::from(height));
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|_| VncError::Screenshot {
            reason: "encode".to_string(),
        })?;
        writer
            .write_image_data(&rgba)
            .map_err(|_| VncError::Screenshot {
                reason: "encode".to_string(),
            })?;
    }
    Ok(out)
}

/// R14b: writes a PNG screenshot of the live shadow framebuffer directly to `path`. Returns
/// `Ok(false)` when the session is not live or its framebuffer is empty.
#[tauri::command]
pub async fn vnc_screenshot_to_file(
    id: String,
    path: String,
    manager: State<'_, VncManager>,
) -> Result<bool, VncError> {
    let Some(rx) = manager.screenshot(&id) else {
        return Ok(false);
    };
    let shot = match tokio::time::timeout(SCREENSHOT_TIMEOUT, rx).await {
        Ok(Ok(Some(shot))) => shot,
        _ => return Ok(false),
    };
    let log_id = session::log_id(&id);
    let result = tokio::task::spawn_blocking(move || -> Result<(), VncError> {
        let png_bytes = encode_png(shot.width, shot.height, &shot.bgra)?;
        std::fs::write(&path, &png_bytes).map_err(|_| VncError::Screenshot {
            reason: "write".to_string(),
        })
    })
    .await
    .map_err(|_| VncError::Screenshot {
        reason: "write".to_string(),
    })?;
    if let Err(err) = result {
        crate::diaglog::error(&format!(
            "vnc: session {log_id} screenshot failed ({})",
            session::log_code(&err)
        ));
        return Err(err);
    }
    Ok(true)
}

/// R14b: copies the live shadow framebuffer as an RGBA image to the OS clipboard. Returns
/// `Ok(false)` when the session is not live or its framebuffer is empty.
#[tauri::command]
pub async fn vnc_screenshot_to_clipboard(
    app: AppHandle,
    id: String,
    manager: State<'_, VncManager>,
) -> Result<bool, VncError> {
    let Some(rx) = manager.screenshot(&id) else {
        return Ok(false);
    };
    let shot = match tokio::time::timeout(SCREENSHOT_TIMEOUT, rx).await {
        Ok(Ok(Some(shot))) => shot,
        _ => return Ok(false),
    };
    let log_id = session::log_id(&id);
    let result = tokio::task::spawn_blocking(move || -> Result<(), VncError> {
        use tauri_plugin_clipboard_manager::ClipboardExt as _;
        let rgba = bgra_to_opaque_rgba(&shot.bgra);
        let image =
            tauri::image::Image::new_owned(rgba, u32::from(shot.width), u32::from(shot.height));
        app.clipboard()
            .write_image(&image)
            .map_err(|_| VncError::Screenshot {
                reason: "clipboard".to_string(),
            })
    })
    .await
    .map_err(|_| VncError::Screenshot {
        reason: "clipboard".to_string(),
    })?;
    if let Err(err) = result {
        crate::diaglog::error(&format!(
            "vnc: session {log_id} screenshot clipboard failed ({})",
            session::log_code(&err)
        ));
        return Err(err);
    }
    Ok(true)
}

/// A pinned host as Settings → Known VNC hosts lists it (R5, R6a).
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownVncHost {
    /// `host:port`, IPv6 in brackets: what `vnc_forget_host` and `vnc_trust_host` take.
    pub address: String,
    /// `AA:BB:…` over the certificate's SubjectPublicKeyInfo.
    pub spki_sha256: String,
    /// The certificate's subject when it was trusted (RFC 4514, without control characters).
    pub subject: String,
    /// Unix seconds.
    pub first_seen: u64,
}

/// `vnc_known_hosts.json` in the app config dir.
fn known_hosts_path(app: &AppHandle) -> Result<PathBuf, VncError> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join(known_hosts::FILE))
        .map_err(|_| VncError::KnownHosts {
            reason: "unreadable".to_string(),
        })
}

/// The pinned VNC hosts, sorted by address. An unreadable file is an error: showing an empty list
/// would invite the user to trust every host again (R5, R6a).
#[tauri::command]
pub fn vnc_known_hosts(app: AppHandle) -> Result<Vec<KnownVncHost>, VncError> {
    let result = known_hosts_list(&app);
    if let Err(err) = &result {
        crate::diaglog::error(&format!(
            "vnc: the known hosts could not be read ({})",
            session::log_code(err)
        ));
    }
    result
}

/// [`vnc_known_hosts`], which writes its failure to the diagnostic log (S21).
fn known_hosts_list(app: &AppHandle) -> Result<Vec<KnownVncHost>, VncError> {
    let store = known_hosts::KnownHosts::load(known_hosts_path(app)?).map_err(|_| {
        VncError::KnownHosts {
            reason: "unreadable".to_string(),
        }
    })?;
    Ok(store
        .list()
        .into_iter()
        .map(|(address, host)| KnownVncHost {
            address,
            spki_sha256: host.spki_sha256,
            subject: host.subject,
            first_seen: host.first_seen,
        })
        .collect())
}

/// Stores the pin the user accepted in R6a's prompt: `address` (`host:port`) to `fingerprint`
/// (`AA:BB:…` over the certificate's SubjectPublicKeyInfo). A host already pinned to another key is
/// refused with [`VncError::CertificateChanged`] until it is forgotten (R6b); the next connection
/// checks the pin before it sends a credential.
#[tauri::command]
pub fn vnc_trust_host(
    app: AppHandle,
    address: String,
    fingerprint: String,
    subject: String,
) -> Result<bool, VncError> {
    let result = trust_host(&app, &address, &fingerprint, &subject);
    if let Err(err) = &result {
        crate::diaglog::error(&format!(
            "vnc: the pin of {address} could not be stored ({})",
            session::log_code(err)
        ));
    }
    result
}

/// [`vnc_trust_host`], which writes its failure to the diagnostic log (S21).
fn trust_host(
    app: &AppHandle,
    address: &str,
    fingerprint: &str,
    subject: &str,
) -> Result<bool, VncError> {
    let path = known_hosts_path(app)?;
    let mut store = known_hosts::KnownHosts::load(&path).map_err(|_| VncError::KnownHosts {
        reason: "unreadable".to_string(),
    })?;
    if let Some(pinned) = store.get(address) {
        if !known_hosts::same_fingerprint(&pinned.spki_sha256, fingerprint) {
            return Err(VncError::CertificateChanged {
                old: pinned.spki_sha256.clone(),
                new: known_hosts::normalize(fingerprint),
            });
        }
        return Ok(false);
    }
    store
        .remember(address, fingerprint, subject, known_hosts::now_unix())
        .map_err(|_| VncError::KnownHosts {
            reason: "unwritable".to_string(),
        })?;
    crate::diaglog::info(&format!("vnc: pin of {address} stored"));
    Ok(true)
}

/// Forgets the pin of `address` (R6b): the next connection asks again (R6a), and R5's downgrade
/// refusal stops applying to it. False when the host was not pinned.
#[tauri::command]
pub fn vnc_forget_host(app: AppHandle, address: String) -> Result<bool, VncError> {
    let result = forget_host(&app, &address);
    if let Err(err) = &result {
        crate::diaglog::error(&format!(
            "vnc: the pin of {address} could not be forgotten ({})",
            session::log_code(err)
        ));
    }
    result
}

/// [`vnc_forget_host`], which writes its failure to the diagnostic log (S21).
fn forget_host(app: &AppHandle, address: &str) -> Result<bool, VncError> {
    let path = known_hosts_path(app)?;
    let mut store = known_hosts::KnownHosts::load(&path).map_err(|_| VncError::KnownHosts {
        reason: "unreadable".to_string(),
    })?;
    let forgotten = store.forget(address).map_err(|_| VncError::KnownHosts {
        reason: "unwritable".to_string(),
    })?;
    if forgotten {
        crate::diaglog::info(&format!("vnc: pin of {address} forgotten"));
    }
    Ok(forgotten)
}

/// R15: discovers the native VNC client "Open in native client" will use — the configured
/// `clientPath` override when non-blank, else the first installed viewer in OS priority order.
/// Returns `Ok(None)` when no viewer is found and no override was set; an invalid override path
/// returns a typed [`VncError::InvalidField`].
#[tauri::command]
pub async fn vnc_native_client(
    client_path: Option<String>,
) -> Result<Option<native::NativeVncClientInfo>, VncError> {
    let result = tokio::task::spawn_blocking(move || {
        let probe = native::SystemVncProbe::current();
        native::resolve_client(
            crate::rdp::native::ClientOs::CURRENT,
            client_path.as_deref(),
            &probe,
        )
        .map(|opt| opt.map(|c| c.info()))
    })
    .await
    .map_err(|_| VncError::Connection {
        reason: "failed".to_string(),
    })?;
    if let Err(err) = &result {
        crate::diaglog::error(&format!(
            "vnc: native client lookup failed ({})",
            session::log_code(err)
        ));
    }
    result
}

/// R15–R16: opens a VNC session in the discovered or configured native viewer with security
/// carry-over (`-SecurityTypes` or ephemeral loopback SSH tunnel) and env-only credentials for
/// TigerVNC (`VNC_PASSWORD`, never in argv or disk). Early non-zero exits emit `vnc-native-exited`
/// to the launching window.
#[tauri::command]
pub async fn vnc_launch_native(
    app: AppHandle,
    window: tauri::WebviewWindow,
    request: native::NativeVncLaunchRequest,
    secrets: State<'_, SharedSecrets>,
) -> Result<native::NativeVncLaunched, VncError> {
    let native::NativeVncLaunchRequest {
        target,
        session_id,
        password,
        client_path,
        tunnel,
    } = request;
    let validated = match native::ValidatedVncTarget::validate(&target) {
        Ok(v) => v,
        Err(err) => {
            crate::diaglog::error(&format!(
                "vnc: native launch target invalid ({})",
                session::log_code(&err)
            ));
            return Err(err);
        }
    };
    let client = tokio::task::spawn_blocking(move || {
        let probe = native::SystemVncProbe::current();
        native::resolve_client(
            crate::rdp::native::ClientOs::CURRENT,
            client_path.as_deref(),
            &probe,
        )
    })
    .await
    .map_err(|_| VncError::Connection {
        reason: "failed".to_string(),
    })??
    .ok_or_else(|| VncError::Unavailable {
        feature: "nativeClient".to_string(),
    })?;

    let window_label = window.label().to_string();
    let event_session_id = session_id.clone();
    let on_early_exit: crate::rdp::native::OnEarlyExit = Box::new(move |exit| {
        let exit = crate::rdp::native::EarlyExit {
            session_id: event_session_id,
            ..exit
        };
        let _ = app.emit_to(window_label.as_str(), native::NATIVE_EXITED_EVENT, exit);
    });
    let ssh_known_hosts = crate::platform::known_hosts_path();
    let result = native::launch_native(
        &client,
        &validated,
        &target,
        password,
        session_id.as_deref(),
        Some(&*secrets),
        tunnel.as_ref(),
        &ssh_known_hosts,
        Some(on_early_exit),
    )
    .await;
    match &result {
        Ok(_) => crate::diaglog::info(&format!(
            "vnc: {} opened in {}",
            validated.address(),
            client.label
        )),
        Err(err) => crate::diaglog::error(&format!(
            "vnc: {} could not be opened in {} ({})",
            validated.address(),
            client.label,
            session::log_code(err)
        )),
    }
    result
}
