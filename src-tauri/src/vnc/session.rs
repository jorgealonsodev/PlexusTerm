//! An embedded VNC session: its target, the connection to the server, the RFB loop that turns
//! updates into frames, and the manager that gives the tab its handle.
//!
//! # The loop (R7, P4, P6)
//!
//! The RFB reader is one tokio task (`vnc_connect` spawns it), so nothing of the network touches the
//! UI thread. It owns the socket, the shadow framebuffer ([`super::fb`]) and the frame sink, and it
//! runs without a round trip per frame:
//!
//! - **Continuous Updates** (R7): `SetEncodings` asks for Continuous Updates and Fence. The server
//!   confirms Fence with a `Fence` of its own and Continuous Updates with `EndOfContinuousUpdates`;
//!   once both are confirmed, the client sends `EnableContinuousUpdates` for the whole framebuffer
//!   after the first update (or as soon as the second confirmation arrives, when the first update
//!   came earlier). From then on the server pushes updates as the screen changes and the client
//!   sends no `FramebufferUpdateRequest` at all; a `DesktopSize` change re-enables them at the new
//!   size. A later `EndOfContinuousUpdates` means the server stopped them: the client falls back to
//!   the request pipeline below for the rest of the session.
//! - **Without them** (LibVNCServer servers, QEMU, macOS, or a server that confirms only one of the
//!   two), one `FramebufferUpdateRequest` is always outstanding. The next one goes out **as soon as
//!   an update starts** — right after its header, before its rectangles are decoded — so the server
//!   is never idle while the client decodes, and the tab's paint is never waited for.
//! - **Fences** (R7): a server fence with the Request bit is answered with its payload and the flags
//!   of [`rfb::fence_reply_flags`]. The reader handles messages in order, so the answer goes out
//!   once every earlier rectangle is decoded and handed to the transport, and never waits for the
//!   tab's `requestAnimationFrame`. R7 also holds replies back while P6's in-flight limit is
//!   reached; that limit is counted from the tab's acks, which arrive with the embedded pane in V4,
//!   so until then the reply is not held back (the transport drops frames and asks for a resync
//!   instead, which costs no server round trip).
//! - The local cursor's shape (R8, [`super::cursor`]) becomes one `KIND_CURSOR` message; the last
//!   one is sent again after a resync, because the transport may have dropped it.
//! - Rectangles are applied in the server's order by the session's decoders ([`Decoders`]): `Raw`,
//!   `CopyRect`, Tight ([`super::tight`], whose four zlib streams live as long as the session, P4),
//!   ZRLE ([`super::zrle`], one stream for the session) and Hextile ([`super::hextile`]). A Tight
//!   JPEG is decoded on the pool ([`super::decode::DecodePool`], P2) while the reader goes on, and
//!   applied in that order before the next rectangle that writes pixels.
//! - Each applied update becomes one `KIND_RECTS` message. While the tab is behind, the transport
//!   drops frames and asks for a resync ([`crate::rdp::transport::FrameQueue`]); the session then
//!   sends the whole shadow framebuffer in one message, because it already holds every pixel — no
//!   round trip, no memory beyond the one framebuffer, and no chance of a queue that grows.
//! - `DesktopSize` resizes the shadow framebuffer, sends `KIND_SIZE` and asks for the new picture
//!   whole. The session starts with `KIND_SIZE` too, before any rectangle.
//! - **Input** (V4, R11, [`super::input`]): the tab's `MSG_INPUT` batches are encoded and written
//!   at once while the server is quiet, each event the moment it is encoded; input the socket does
//!   not take waits in the wire's outbox (moves coalesced), and the loop writes it as soon as the
//!   socket is writable again. The input extensions an update confirms are applied before the next
//!   event. A **view-only** session (R13) drops every event here, before anything is encoded. A
//!   resize request is ignored: VNC resizes the remote desktop only with ExtendedDesktopSize (R10,
//!   V6).
//!
//! # Security (§9, R5, R5b)
//!
//! V2 speaks the two clear-text security types, so the peer rule is enforced before the handshake:
//! after the TCP connection, the **actual peer address** must be private (or loopback), unless the
//! session's `security` is explicitly `none`. A session with `security: "tls"` or `"ssh-tunnel"` is
//! refused rather than silently downgraded: those land in V7 and V8.
//!
//! Passwords come from the request (typed) or from the keyring, keyed by the same
//! `vnc:user@host:port` endpoint R18 uses; they are held in [`Zeroizing`] buffers, never logged, and
//! a VNC Authentication challenge is zeroed after it is answered ([`super::des`]).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;
use zeroize::Zeroizing;

use crate::rdp::frames::Rect;
use crate::rdp::input::{Control, InputEvent};
use crate::rdp::native::Password;
use crate::rdp::transport::{FrameSink, Ticket};
use crate::secrets::{self, PasswordStorage, SharedSecrets};
use crate::vnc::VncError;
use crate::vnc::cursor::CursorShape;
use crate::vnc::decode::Decoders;
use crate::vnc::fb::{FbError, Framebuffer};
use crate::vnc::input::VncInput;
use crate::vnc::rfb::{self, Message, Wire};
#[cfg(test)]
use crate::vnc::rfb::{Security, Version};

/// The event a tab's window gets about its session: `vnc-session`, mirroring RDP's event.
pub const SESSION_EVENT: &str = "vnc-session";

/// How long resolving and connecting may take before the host counts as unreachable.
const DIAL_TIMEOUT: Duration = Duration::from_secs(20);
/// How long one TCP connection attempt may take.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the whole handshake may take: a server that stalls mid-negotiation is dropped instead of
/// keeping the tab waiting.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
/// The keyring update after a successful login (as RDP's).
const STORAGE_TIMEOUT: Duration = Duration::from_secs(10);
/// The requests that may be outstanding at once (R7, P6): one is always in flight, and the next goes
/// out when an update starts, so this is only a safety cap.
const MAX_IN_FLIGHT: u8 = 2;

/// The default display number: `host` alone reaches 5900 (R1).
fn default_port() -> u16 {
    5900
}

/// R13: sessions are shared by default, so another viewer stays connected.
fn shared_by_default() -> bool {
    true
}

/// The encryption chosen for the RFB stream (R5), as `VncTarget["security"]` spells it. V2 speaks
/// only the clear-text types, so `tls` and `ssh-tunnel` are refused until V7 and V8.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VncSecurity {
    /// Take the strongest the server offers.
    #[default]
    Auto,
    /// An encrypted stream (VeNCrypt or anonymous TLS): V7.
    Tls,
    /// Through a saved SSH session's `direct-tcpip` channel: V8.
    SshTunnel,
    /// Clear text on purpose: the only way to reach a public peer in this version.
    None,
}

/// The picture a session asks for (R9), as `VncTarget["quality"]` spells it. Until V6's quality
/// controller adapts the levels while a session runs, each choice is one fixed pair of Tight levels
/// ([`VncQuality::levels`]). A value this version does not know (a newer one wrote it) reads as
/// `auto`, so an old build still connects.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VncQuality {
    #[default]
    Auto,
    /// A fast local network: bandwidth is cheap, so the best JPEG and the least server CPU.
    Lan,
    /// A typical internet link: a good picture in fewer bytes.
    Broadband,
    /// A slow or metered link: the fewest bytes, at the cost of picture and server CPU.
    Low,
}

impl<'de> Deserialize<'de> for VncQuality {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        Ok(match text.as_str() {
            "lan" => Self::Lan,
            "broadband" => Self::Broadband,
            "low" => Self::Low,
            _ => Self::Auto,
        })
    }
}

impl VncQuality {
    /// The Tight JPEG quality and zlib compression levels of each choice:
    ///
    /// | quality     | JPEG | compression | why                                                  |
    /// |-------------|------|-------------|------------------------------------------------------|
    /// | `auto`      | 8    | 2           | TigerVNC's own defaults: a sharp picture, cheap CPU  |
    /// | `lan`       | 9    | 1           | bandwidth is plentiful; spend it on the picture      |
    /// | `broadband` | 6    | 5           | about half the bytes of `auto`, still readable text  |
    /// | `low`       | 3    | 9           | the fewest bytes the server can produce              |
    pub fn levels(self) -> rfb::QualityLevels {
        let (jpeg, compression) = match self {
            Self::Auto => (8, 2),
            Self::Lan => (9, 1),
            Self::Broadband => (6, 5),
            Self::Low => (3, 9),
        };
        rfb::QualityLevels { jpeg, compression }
    }
}

/// A VNC session's target (R1), read from the tab. The fields this version does not use yet (the
/// tunnel, the scaling) are accepted and left to the slices that implement them.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VncTarget {
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub security: VncSecurity,
    /// R13: the ClientInit shared flag.
    #[serde(default = "shared_by_default")]
    pub shared_session: bool,
    /// R9: the Tight levels the session asks for ([`VncQuality::levels`]).
    #[serde(default)]
    pub quality: VncQuality,
    /// R13: no input is sent (the session drops every event the tab sends), and the picture is the
    /// same either way.
    #[serde(default)]
    pub view_only: bool,
}

impl VncTarget {
    /// Refuses a target whose fields could not be used safely: an empty host, control characters
    /// (they would reach the handshake and the log), or a port of 0.
    pub fn validate(&self) -> Result<(), VncError> {
        let host = self.host.trim();
        if host.is_empty() || host.chars().any(char::is_control) {
            return Err(VncError::InvalidField {
                field: "host".to_string(),
                reason: "empty".to_string(),
            });
        }
        if self.port == 0 {
            return Err(VncError::InvalidField {
                field: "port".to_string(),
                reason: "range".to_string(),
            });
        }
        Ok(())
    }

    /// `host:port` for a log line, IPv6 between brackets. Never carries a password.
    pub fn address(&self) -> String {
        if self.host.contains(':') {
            format!("[{}]:{}", self.host.trim(), self.port)
        } else {
            format!("{}:{}", self.host.trim(), self.port)
        }
    }

    /// Where a password for this session is saved (R18): `vnc:user@host:port`, or `vnc:host:port`
    /// without a user name.
    pub fn password_endpoint(&self) -> String {
        match self
            .username
            .as_deref()
            .map(str::trim)
            .filter(|user| !user.is_empty())
        {
            Some(user) => format!("vnc:{user}@{}", self.address()),
            None => format!("vnc:{}", self.address()),
        }
    }
}

/// `vnc_connect`'s request: the tab's id, the target, and where the password comes from (a typed one
/// wins over the session's saved one).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VncConnectRequest {
    /// The session this connection belongs to, chosen by the tab (also `vnc_close`'s id).
    pub id: String,
    pub target: VncTarget,
    /// The saved session, whose saved password the backend may use.
    #[serde(default)]
    pub session_id: Option<String>,
    /// A typed password; wins over the saved one.
    #[serde(default)]
    pub password: Option<Password>,
    /// What to do with the password after a successful login (R18).
    #[serde(default)]
    pub storage: Option<PasswordStorage>,
}

/// A connection that finished its handshake: the socket, and what the server announced.
pub struct Connected {
    wire: Wire,
    /// What the handshake settled on; only the tests read them (the tab is told none of it).
    #[cfg(test)]
    version: Version,
    #[cfg(test)]
    security: Security,
    init: rfb::ServerInit,
    quality: VncQuality,
    /// R13: the tab's input is dropped.
    view_only: bool,
    storage_warning: Option<String>,
}

impl Connected {
    /// The RFB version the session runs on (tests).
    #[cfg(test)]
    pub fn version(&self) -> Version {
        self.version
    }

    /// The security type the session settled on (tests).
    #[cfg(test)]
    pub fn security(&self) -> Security {
        self.security
    }

    /// The desktop name the server announced (tests). R13 makes it the tab's title in V9, which adds
    /// it to `vnc_connect`'s answer; until then the tab is not told it.
    #[cfg(test)]
    pub fn name(&self) -> &str {
        &self.init.name
    }

    /// The desktop's size the server announced (tests); the tab learns it from `KIND_SIZE`.
    #[cfg(test)]
    pub fn width(&self) -> u16 {
        self.init.width
    }

    #[cfg(test)]
    pub fn height(&self) -> u16 {
        self.init.height
    }

    /// The keyring failure after a successful login, if any (never the password).
    pub fn storage_warning(&self) -> Option<String> {
        self.storage_warning.clone()
    }
}

/// The result of `vnc_connect`: the id and where the tab opens the session's video socket.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VncConnected {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_warning: Option<String>,
    /// The same loopback WebSocket ticket RDP hands its tab (P1).
    pub video: Ticket,
}

/// What a live session's window is told when it ends by itself (`vnc-session`).
#[derive(Debug, serde::Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum VncEvent {
    /// The server closed the session.
    Closed { id: String },
    /// The tab's video socket closed while the session was alive (the tab closed it, or a webview
    /// reload dropped it): the session was ended as a disconnect would end it.
    VideoClosed { id: String },
    /// The connection failed after it was established.
    Failed { id: String, error: VncError },
}

/// Opens the session of `request`: dial, the peer rule, the handshake (and authentication), then the
/// saved-password update. Every failure is a typed [`VncError`]; no error carries a password or a
/// challenge.
///
/// `secrets` is the keyring the session may read a saved password from and write a typed one to; a
/// test passes `None`.
pub async fn connect(
    request: &VncConnectRequest,
    secrets: Option<&SharedSecrets>,
) -> Result<Connected, VncError> {
    let address = request.target.address();
    let result = connect_inner(request, secrets).await;
    if let Err(err) = &result {
        crate::diaglog::error(&format!(
            "vnc: connection to {address} failed ({})",
            log_code(err)
        ));
    }
    result
}

/// [`connect`], which writes its failure to the diagnostic log (S21).
async fn connect_inner(
    request: &VncConnectRequest,
    secrets: Option<&SharedSecrets>,
) -> Result<Connected, VncError> {
    let target = &request.target;
    target.validate()?;
    // §9: this version speaks only clear text. A session that demands encryption is refused here,
    // before anything is sent, rather than silently downgraded.
    match target.security {
        VncSecurity::Tls => return Err(VncError::EncryptionRequired),
        VncSecurity::SshTunnel => {
            return Err(VncError::Unavailable {
                feature: "sshTunnel".to_string(),
            });
        }
        VncSecurity::Auto | VncSecurity::None => {}
    }
    let password = session_password(request, secrets).await?;
    let stream = dial(&target.host, target.port).await?;
    // R5b/§9: the peer the socket actually reached decides, never the host name.
    let peer = stream.peer_addr().map_err(rfb::io_error)?;
    if !rfb::cleartext_allowed(peer.ip(), target.security == VncSecurity::None) {
        return Err(VncError::InsecurePeer);
    }
    // R11: pointer moves are sent as soon as they arrive (V4); TCP_NODELAY is set here, once.
    let _ = stream.set_nodelay(true);
    let mut wire = Wire::new(stream);
    let handshake = timeout(
        HANDSHAKE_TIMEOUT,
        rfb::handshake(
            &mut wire,
            password.as_ref().map(|password| password.as_str()),
            target.shared_session,
        ),
    )
    .await
    .map_err(|_| VncError::Unreachable {
        reason: "timeout".to_string(),
    })??;
    let storage_warning = store_password(request, secrets).await;
    Ok(Connected {
        wire,
        #[cfg(test)]
        version: handshake.version,
        #[cfg(test)]
        security: handshake.security,
        init: handshake.init,
        quality: target.quality,
        view_only: target.view_only,
        storage_warning,
    })
}

/// The password the handshake may use: the typed one, else the one saved for this session when it
/// was saved for this very endpoint.
async fn session_password(
    request: &VncConnectRequest,
    secrets: Option<&SharedSecrets>,
) -> Result<Option<Zeroizing<String>>, VncError> {
    if let Some(password) = &request.password {
        let typed = password.expose();
        if !typed.is_empty() {
            return Ok(Some(Zeroizing::new(typed.to_string())));
        }
    }
    let (Some(secrets), Some(session_id)) = (secrets, request.session_id.clone()) else {
        return Ok(None);
    };
    let endpoint = request.target.password_endpoint();
    let value = secrets::run(secrets, move |store| store.get(&session_id))
        .await
        .map_err(|_| VncError::PasswordRequired)?;
    Ok(value
        .as_deref()
        .and_then(|value| secrets::saved_password_for(value, &endpoint))
        .map(Zeroizing::new))
}

/// Saves or forgets the password after a successful login (R18). A keyring failure becomes the
/// returned warning; it never fails the connection and never carries the password.
async fn store_password(
    request: &VncConnectRequest,
    secrets: Option<&SharedSecrets>,
) -> Option<String> {
    let secrets = secrets?;
    let storage = request.storage.clone()?;
    let endpoint = request.target.password_endpoint();
    let typed = request
        .password
        .as_ref()
        .map(|password| password.expose().to_string());
    secrets::apply_storage(secrets, Some(storage), typed, endpoint, STORAGE_TIMEOUT).await
}

/// Resolves `host` and connects, with a bound on the whole lookup and on each attempt. An error is a
/// typed code, never the OS's own text.
async fn dial(host: &str, port: u16) -> Result<TcpStream, VncError> {
    let host = host.trim();
    let addresses = timeout(DIAL_TIMEOUT, tokio::net::lookup_host((host, port)))
        .await
        .map_err(|_| VncError::Unreachable {
            reason: "timeout".to_string(),
        })?
        .map_err(|_| VncError::Unreachable {
            reason: "dns".to_string(),
        })?
        .collect::<Vec<_>>();
    if addresses.is_empty() {
        return Err(VncError::Unreachable {
            reason: "dns".to_string(),
        });
    }
    let mut failure = None;
    for address in addresses {
        match timeout(CONNECT_TIMEOUT, TcpStream::connect(address)).await {
            Ok(Ok(stream)) => return Ok(stream),
            Ok(Err(err)) => failure = Some(err),
            Err(_) => {
                failure = Some(std::io::Error::from(std::io::ErrorKind::TimedOut));
            }
        }
    }
    Err(VncError::Unreachable {
        reason: reach_reason(failure.as_ref()).to_string(),
    })
}

/// The reason code of a failed connection (R12's reconnect decisions read it).
fn reach_reason(err: Option<&std::io::Error>) -> &'static str {
    use std::io::ErrorKind;
    match err.map(std::io::Error::kind) {
        Some(ErrorKind::ConnectionRefused) => "refused",
        Some(ErrorKind::TimedOut) => "timeout",
        Some(ErrorKind::AddrNotAvailable)
        | Some(ErrorKind::NetworkUnreachable)
        | Some(ErrorKind::HostUnreachable) => "unreachable",
        Some(ErrorKind::InvalidInput) | Some(ErrorKind::AddrInUse) => "failed",
        _ => "failed",
    }
}

/// The session's monotonic clock, as the frames' `ts_ns` (P1: the tab echoes it in its acks).
fn stamp(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_nanos()).unwrap_or(u64::MAX)
}

/// The error as a log line carries it: its fixed code and the codes it holds, never the server's
/// own text (R6's rejection reason is shown in the tab, not written to the log) and never a
/// password, a challenge or a key (S21).
pub fn log_code(err: &VncError) -> String {
    match err {
        VncError::InvalidField { field, reason } => {
            format!("invalidField field={field} reason={reason}")
        }
        VncError::PasswordRequired => "passwordRequired".to_string(),
        VncError::AuthFailed { .. } => "authFailed".to_string(),
        VncError::UnsupportedSecurity { .. } => "unsupportedSecurity".to_string(),
        VncError::InsecurePeer => "insecurePeer".to_string(),
        VncError::EncryptionRequired => "encryptionRequired".to_string(),
        VncError::Unavailable { feature } => format!("unavailable feature={feature}"),
        VncError::Unreachable { reason } => format!("unreachable reason={reason}"),
        VncError::Protocol { stage } => format!("protocol stage={stage}"),
        VncError::Connection { reason } => format!("connection reason={reason}"),
        VncError::AlreadyOpen => "alreadyOpen".to_string(),
        VncError::Cancelled => "cancelled".to_string(),
    }
}

/// Runs a connected session until the server closes it: the RFB loop of the module docs.
///
/// Every frame goes to `sink`; `controls` carries what the tab asks for: input (R11, dropped when
/// the session is view-only), a resync (P6), and resize requests, which are ignored.
pub async fn run(
    connected: Connected,
    sink: Arc<dyn FrameSink>,
    controls: mpsc::Receiver<Control>,
) -> Result<(), VncError> {
    let result = run_inner(connected, sink, controls).await;
    if let Err(err) = &result {
        crate::diaglog::error(&format!("vnc: session loop failed ({})", log_code(err)));
    }
    result
}

/// [`run`], which writes the session's own failure to the diagnostic log (S21).
async fn run_inner(
    connected: Connected,
    sink: Arc<dyn FrameSink>,
    controls: mpsc::Receiver<Control>,
) -> Result<(), VncError> {
    let Connected {
        mut wire,
        init,
        quality,
        view_only,
        ..
    } = connected;
    let mut input = VncInput::new();
    let mut framebuffer = Framebuffer::new(init.width, init.height).map_err(VncError::from)?;
    // P4/P2: the decoders of the whole session (Tight's four zlib streams, ZRLE's one, and the pool
    // JPEG rectangles are decoded on).
    let mut decoders = Decoders::new();
    let started = Instant::now();
    // P1: the tab is told the surface's size before any rectangle reaches it.
    sink.send(framebuffer.size_message(stamp(started)));
    wire.write(&rfb::set_pixel_format())
        .await
        .map_err(rfb::io_error)?;
    wire.write(&rfb::set_encodings(quality.levels()))
        .await
        .map_err(rfb::io_error)?;
    // The first request is for the whole desktop.
    let mut outstanding: u8 = 1;
    wire.write(&rfb::update_request(false, whole(&framebuffer)?))
        .await
        .map_err(rfb::io_error)?;
    let mut controls = controls;
    let mut controls_open = true;
    let mut continuous = Continuous::default();
    // The last cursor shape, sent again after a resync (the transport may have dropped it).
    let mut cursor: Option<CursorShape> = None;
    loop {
        // Wait for the server, answering the tab meanwhile. Only one byte is abandoned at most when
        // the tab speaks first, so no message is ever lost (R7).
        let kind = loop {
            tokio::select! {
                biased;
                control = controls.recv(), if controls_open => match control {
                    Some(Control::Input(events)) => {
                        if !view_only {
                            send_input(&mut wire, &mut input, &events, &framebuffer)?;
                        }
                    }
                    // V4: no client-driven resize without ExtendedDesktopSize (R10, V6).
                    Some(Control::Resize(_)) => {}
                    Some(control) => {
                        let local = Local {
                            continuous: continuous.enabled,
                            cursor: cursor.as_ref(),
                            started,
                        };
                        serve_local(control, &mut wire, &mut framebuffer, &sink, &mut outstanding, local)
                            .await?;
                    }
                    None => controls_open = false,
                },
                // R11: input the socket did not take goes out as soon as it can.
                writable = wire.writable(), if wire.input_pending() => {
                    writable.map_err(rfb::io_error)?;
                    wire.flush_input_now()?;
                }
                byte = wire.read_byte() => match byte {
                    Ok(byte) => break byte,
                    // The server ended the session: a clean end, not a failure.
                    Err(err) => {
                        let error = rfb::io_error(err);
                        if is_close(&error) {
                            return Ok(());
                        }
                        return Err(error);
                    }
                },
            }
        };
        match rfb::read_message(&mut wire, kind).await? {
            Message::Update { rectangles } => {
                // R7: without continuous updates, the next request goes out as soon as the update
                // starts, before its rectangles are decoded, so the server is never waiting for the
                // client. With them, the server needs no request at all.
                outstanding = outstanding.saturating_sub(1);
                if !continuous.enabled && outstanding < MAX_IN_FLIGHT {
                    wire.write(&rfb::update_request(true, whole(&framebuffer)?))
                        .await
                        .map_err(rfb::io_error)?;
                    outstanding += 1;
                }
                let outcome =
                    rfb::read_update(&mut wire, rectangles, &mut framebuffer, &mut decoders)
                        .await?;
                input.confirm(outcome.input);
                if outcome.resized {
                    sink.send(framebuffer.size_message(stamp(started)));
                    framebuffer.damage_all();
                    if continuous.enabled {
                        // The server keeps pushing; it only needs the new area (R7).
                        wire.write(&rfb::enable_continuous_updates(true, whole(&framebuffer)?))
                            .await
                            .map_err(rfb::io_error)?;
                    } else {
                        // The new size has to be asked for whole: what arrives incrementally is
                        // damage inside a picture the tab never drew.
                        wire.write(&rfb::update_request(false, whole(&framebuffer)?))
                            .await
                            .map_err(rfb::io_error)?;
                        outstanding = 1;
                    }
                }
                if let Some(shape) = outcome.cursor {
                    sink.send(shape.message(stamp(started)));
                    cursor = Some(shape);
                }
                if let Some(message) = framebuffer.damage_message(stamp(started)) {
                    sink.send(message);
                }
                continuous.updated = true;
                continuous.enable_when_ready(&mut wire, &framebuffer).await?;
            }
            Message::EndOfContinuousUpdates => {
                if continuous.enabled {
                    // The server stopped pushing: back to the request pipeline, for good.
                    continuous.enabled = false;
                    continuous.ended = true;
                    wire.write(&rfb::update_request(true, whole(&framebuffer)?))
                        .await
                        .map_err(rfb::io_error)?;
                    outstanding = 1;
                } else {
                    continuous.supported = true;
                    continuous.enable_when_ready(&mut wire, &framebuffer).await?;
                }
            }
            fence @ Message::Fence { flags, .. } => {
                continuous.fence = true;
                // BlockBefore holds by construction: every earlier message was handled before this
                // one was read. BlockAfter holds too: the reply is written before the next read.
                if flags & rfb::FENCE_REQUEST != 0 {
                    wire.write(&rfb::fence(
                        rfb::fence_reply_flags(flags),
                        fence.fence_payload(),
                    ))
                    .await
                    .map_err(rfb::io_error)?;
                }
                continuous.enable_when_ready(&mut wire, &framebuffer).await?;
            }
            other => rfb::skip_body(&mut wire, other).await?,
        }
    }
}

/// R7's state: what the server confirmed, and whether continuous updates are on.
#[derive(Debug, Default)]
struct Continuous {
    /// The server sent a `Fence`: it speaks Fence.
    fence: bool,
    /// The server sent `EndOfContinuousUpdates` while they were off: it speaks Continuous Updates.
    supported: bool,
    /// The first update was applied (R7 enables continuous updates only after it).
    updated: bool,
    /// `EnableContinuousUpdates` was sent: the server pushes, and no request goes out.
    enabled: bool,
    /// The server stopped them after they were on: they are never enabled again in this session.
    ended: bool,
}

impl Continuous {
    /// Enables continuous updates for the whole framebuffer once both extensions are confirmed and
    /// the first update was applied (R7).
    async fn enable_when_ready(
        &mut self,
        wire: &mut Wire,
        framebuffer: &Framebuffer,
    ) -> Result<(), VncError> {
        if self.enabled || self.ended || !(self.fence && self.supported && self.updated) {
            return Ok(());
        }
        wire.write(&rfb::enable_continuous_updates(true, whole(framebuffer)?))
            .await
            .map_err(rfb::io_error)?;
        self.enabled = true;
        Ok(())
    }
}

/// Encodes the tab's `events` and writes each one as soon as it is encoded (R11); what the socket
/// does not take waits in the wire's outbox.
fn send_input(
    wire: &mut Wire,
    input: &mut VncInput,
    events: &[InputEvent],
    framebuffer: &Framebuffer,
) -> Result<(), VncError> {
    let desktop = (framebuffer.width(), framebuffer.height());
    let mut out = Vec::new();
    for event in events {
        input.encode(*event, desktop, &mut out);
        for message in out.drain(..) {
            wire.send_input(message)?;
        }
    }
    Ok(())
}

/// What [`serve_local`] needs of the session's state.
struct Local<'a> {
    /// Continuous updates are on: the server needs no request.
    continuous: bool,
    /// The last cursor shape, sent again with a resync.
    cursor: Option<&'a CursorShape>,
    started: Instant,
}

/// Handles what the tab asks for while the server is quiet.
///
/// A resync (P6: the transport dropped frames the tab was too slow to take) sends the whole shadow
/// framebuffer in one message — every pixel is already here, so nothing is asked of the server — and
/// the last cursor shape, which may have been dropped too. Without continuous updates it also asks
/// the server for a whole picture once, in case the client's copy is behind; with them the server
/// keeps pushing and no request goes out (R7). Input and resize requests are handled by the loop
/// itself; visibility and acks belong to the slices that implement them and are ignored here.
async fn serve_local(
    control: Control,
    wire: &mut Wire,
    framebuffer: &mut Framebuffer,
    sink: &Arc<dyn FrameSink>,
    outstanding: &mut u8,
    local: Local<'_>,
) -> Result<(), VncError> {
    if !matches!(control, Control::Resync) {
        return Ok(());
    }
    framebuffer.damage_all();
    if let Some(message) = framebuffer.damage_message(stamp(local.started)) {
        sink.send(message);
    }
    if let Some(shape) = local.cursor {
        sink.send(shape.message(stamp(local.started)));
    }
    if local.continuous {
        return Ok(());
    }
    wire.write(&rfb::update_request(false, whole(framebuffer)?))
        .await
        .map_err(rfb::io_error)?;
    *outstanding = 1;
    Ok(())
}

/// The whole framebuffer as the rectangle a request names; an empty framebuffer cannot happen
/// ([`Framebuffer::new`] refuses zero sides).
fn whole(framebuffer: &Framebuffer) -> Result<Rect, VncError> {
    framebuffer
        .whole()
        .ok_or_else(|| VncError::from(FbError::TooLarge))
}

fn is_close(error: &VncError) -> bool {
    matches!(error, VncError::Connection { reason } if reason == "closed")
}

/// An id as a log line may carry it: the webview chooses it, so control characters never reach the
/// diagnostic log.
pub fn log_id(id: &str) -> String {
    id.chars()
        .filter(|c| !c.is_control())
        .take(64)
        .collect()
}

/// The manager's slots: a session is either still connecting (and can be cancelled) or live (and can
/// be aborted). RDP's manager keeps its sessions the same way.
#[derive(Default)]
pub struct VncManager {
    slots: Mutex<HashMap<String, Slot>>,
    /// The next claim's generation (see [`Attempt`]).
    claims: AtomicU64,
}

/// A claimed session id: which claim it is, and the channel that tells it the tab closed.
pub struct Attempt {
    /// Only its own generation may publish into or remove the slot, so an attempt that failed after
    /// the tab reconnected cannot take the newer session down.
    pub generation: u64,
    /// Told when the tab closes while this attempt is connecting.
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
    fn generation(&self) -> u64 {
        match self {
            Self::Connecting { generation, .. } | Self::Live(Live { generation, .. }) => *generation,
        }
    }
}

/// A running session: its task.
struct Live {
    generation: u64,
    task: tokio::task::AbortHandle,
}

impl VncManager {
    /// Claims `id` for a new connection; the returned attempt is told when the tab closes meanwhile.
    pub fn begin(&self, id: &str) -> Result<Attempt, VncError> {
        let mut slots = self.lock();
        if slots.contains_key(id) {
            return Err(VncError::AlreadyOpen);
        }
        let generation = self.claims.fetch_add(1, Ordering::Relaxed);
        let (cancel, cancelled) = oneshot::channel();
        slots.insert(
            id.to_string(),
            Slot::Connecting {
                generation,
                cancel,
            },
        );
        Ok(Attempt {
            generation,
            cancel: cancelled,
        })
    }

    /// Turns `generation`'s connecting slot into a live one. False when the tab was closed meanwhile,
    /// or the slot already belongs to a newer attempt: the caller then drops the session.
    pub fn publish(&self, id: &str, generation: u64, task: tokio::task::AbortHandle) -> bool {
        let mut slots = self.lock();
        match slots.get(id) {
            Some(Slot::Connecting {
                generation: claimed,
                ..
            }) if *claimed == generation => {
                slots.insert(id.to_string(), Slot::Live(Live { generation, task }));
                true
            }
            _ => false,
        }
    }

    /// Removes the slot of `id` when it still belongs to `generation`.
    pub fn take(&self, id: &str, generation: u64) -> bool {
        let mut slots = self.lock();
        match slots.get(id) {
            Some(slot) if slot.generation() == generation => slots.remove(id).is_some(),
            _ => false,
        }
    }

    /// Closes the session of `id`: a connecting one is cancelled, a live one aborted (which drops its
    /// socket). False when there was none.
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
        // Every operation is one insert or remove, so a panic while locked cannot leave the map
        // inconsistent: recovering the guard is better than taking the whole app down.
        self.slots.lock().unwrap_or_else(|err| err.into_inner())
    }
}
