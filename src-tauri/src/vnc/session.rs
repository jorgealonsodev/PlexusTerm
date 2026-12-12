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
//! - **Open H.264** (R9a, [`super::h264`]), when the tab decodes H.264: each update's H.264 contexts
//!   reach the tab as Path A operations and chunks after its `KIND_RECTS`; a resync also asks the
//!   server for a non-incremental update while contexts are live (an Open H.264 server answers with
//!   key frames), and the transport's stall (`Control::Stalled`) ends the session with the `h264`
//!   protocol stage, so the tab connects again without the flag.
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
//! # Security (§9, R5, R5b, R6)
//!
//! The security phase is [`security::choose`]: VeNCrypt with an X.509 sub-type first
//! ([`vencrypt`]), then RSA-AES by name (not spoken here), then clear text — and clear text only to a
//! **private** peer (R5b: the socket's own peer address, after DNS, never the host name) or when the
//! session says `none`, and never after the host was pinned. A host with a pin that now offers no
//! encryption is refused as a downgrade instead of silently going clear (R5).
//!
//! A VeNCrypt X.509 connection sends nothing before the certificate's SubjectPublicKeyInfo was
//! checked against `vnc_known_hosts.json` ([`known_hosts`]): an unknown host fails with
//! [`VncError::UnknownHost`] (R6a's prompt), a changed one with [`VncError::CertificateChanged`]
//! (R6b), and only a pinned one reaches the password or the user name.
//!
//! Passwords come from the request (typed) or from the keyring, keyed by the same
//! `vnc:user@host:port` endpoint R18 uses; they are held in [`Zeroizing`] buffers, never logged, and
//! a VNC Authentication challenge is zeroed after it is answered ([`super::des`]).

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;
use zeroize::Zeroizing;

use crate::rdp::frames::Rect;
use crate::rdp::input::{Control, DesktopRequest};
use crate::rdp::known_hosts::KnownHost;
use crate::rdp::native::Password;
use crate::rdp::transport::{FrameSink, Ticket};
use crate::secrets::{self, PasswordStorage, SharedSecrets};
use crate::vnc::VncError;
use crate::vnc::clipboard::{self, ClipboardBackend, ClipboardState, ServerCutAction};
use crate::vnc::cursor::CursorShape;
use crate::vnc::decode::Decoders;
use crate::vnc::fb;
use crate::vnc::fb::{FbError, Framebuffer};
use crate::vnc::h264;
use crate::vnc::input::VncInput;
use crate::vnc::known_hosts;
use crate::vnc::quality;
use crate::vnc::rfb::{self, Message, Security, Transport, Version, Wake, Wire};
use crate::vnc::security;
use crate::vnc::stats::{ServerBound, Stats};
use crate::vnc::tunnel::{self, VncTunnel};
use crate::vnc::vencrypt;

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

/// R12: clipboard sharing is on by default (gated by focus and view-only, §9).
fn clipboard_by_default() -> bool {
    true
}

/// The encryption chosen for the RFB stream (R5), as `VncTarget["security"]` spells it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VncSecurity {
    /// Take the strongest the server offers (R5): VeNCrypt X.509, then the rest in order.
    #[default]
    Auto,
    /// An encrypted stream, without clear text ever: VeNCrypt X.509 here, and whole-stream TLS as a
    /// name for the same requirement. `TLSPlain` needs this setting in R5 and is still refused (it is
    /// a password inside a session nobody authenticated).
    Tls,
    /// VeNCrypt only: no clear text and no other encryption (R5's step 1).
    Vencrypt,
    /// Through a saved SSH session's `direct-tcpip` channel (R5a, [`super::tunnel`]): the RFB stream
    /// runs inside the SSH connection, so the VNC host is reached by the SSH server and clear text
    /// inside the tunnel is encrypted by SSH (R5b judges the SSH leg, not the VNC host).
    SshTunnel,
    /// Clear text on purpose: what R5's "Connect without encryption" sets.
    None,
}

/// The picture a session asks for (R9), as `VncTarget["quality"]` spells it: the adaptive default
/// or one fixed level ([`quality::Mode`]). A value this version does not know (a newer one wrote it)
/// reads as `auto`, so an old build still connects.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VncQuality {
    /// Measure the throughput and pick a level ([`quality::Controller`]).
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
            "lan" | "high" => Self::Lan,
            "broadband" | "medium" => Self::Broadband,
            "low" => Self::Low,
            // `lossless` and everything else the target does not spell: the adaptive default, which
            // can still reach the lossless level from the tab's Quality menu.
            _ => Self::Auto,
        })
    }
}

impl VncQuality {
    /// The quality mode each target choice means (R9's levels, [`quality::Mode`]).
    pub fn mode(self) -> quality::Mode {
        match self {
            Self::Auto => quality::Mode::Auto,
            Self::Lan => quality::Mode::Manual(quality::Level::High),
            Self::Broadband => quality::Mode::Manual(quality::Level::Medium),
            Self::Low => quality::Mode::Manual(quality::Level::Low),
        }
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
    /// R9: the quality the session asks for ([`VncQuality::mode`]); it can change at any time with
    /// `vnc_set_quality`.
    #[serde(default)]
    pub quality: VncQuality,
    /// R13: no input is sent (the session drops every event the tab sends), and the picture is the
    /// same either way.
    #[serde(default)]
    pub view_only: bool,
    /// R12: share clipboard text (focus-gated, disabled in view-only mode).
    #[serde(default = "clipboard_by_default")]
    pub clipboard: bool,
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
    /// R5a: the saved SSH session the tunnel runs through, `tunnelVia` resolved by the tab. It is
    /// required when the target's `security` is `ssh-tunnel` and unused otherwise.
    #[serde(default)]
    pub tunnel: Option<VncTunnel>,
    /// R9a: the tab can decode H.264 (WebCodecs), so Open H.264 may be offered. Absent: false.
    #[serde(default)]
    pub h264: bool,
}

/// A connection that finished its handshake: the socket, and what the server announced.
pub struct Connected {
    wire: Wire,
    /// What R11's input back-pressure waits on: a second handle on the socket, or nothing for a
    /// tunnel (R5a), where the session's tick retries what the channel did not take.
    wake: Wake,
    /// R5a: the SSH connection the stream runs in, kept alive for as long as the session. Dropping it
    /// disconnects the SSH session and its jump hosts; `None` for a direct connection.
    tunnel: Option<tunnel::Tunnel>,
    /// What the handshake settled on; only the tests read them (the tab is told none of it).
    #[cfg(test)]
    version: Version,
    #[cfg(test)]
    security: Security,
    init: rfb::ServerInit,
    /// R9: the quality the session starts with (`auto`, or one level).
    mode: quality::Mode,
    /// R9/R14: the deadlines the session runs on; a test shortens them.
    timings: Timings,
    /// R13: the tab's input is dropped.
    view_only: bool,
    /// R12: whether clipboard sharing starts enabled.
    clipboard: bool,
    /// R9a: the tab decodes H.264, so Open H.264 is offered ([`super::h264`]).
    h264: bool,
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

    /// The desktop name the server announced in `ServerInit` (R13).
    pub fn desktop_name(&self) -> &str {
        &self.init.name
    }

    /// The desktop name the server announced (tests alias).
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

    /// Runs the session on `timings` instead of the defaults: a test shortens R9's one second of
    /// quiet and R14's five seconds of slow updates rather than waiting for them.
    #[cfg(test)]
    pub fn with_timings(mut self, timings: Timings) -> Self {
        self.timings = timings;
        self
    }
}

/// The result of `vnc_connect`: the id, desktop name, and where the tab opens the session's video socket.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VncConnected {
    pub id: String,
    /// R13: the server's initial desktop name from `ServerInit`.
    pub desktop_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_warning: Option<String>,
    /// The same loopback WebSocket ticket RDP hands its tab (P1).
    pub video: Ticket,
}

/// What a live session's window is told about lifecycle and desktop name changes (`vnc-session`).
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
    /// R13: the server updated the desktop name via the `DesktopName` (`-307`) pseudo-encoding.
    DesktopName { id: String, name: String },
}

/// Opens the session of `request`: dial (or, for R5a's tunnel, open the SSH channel), the security
/// phase (R5), then the saved-password update. Every failure is a typed [`VncError`]; no error carries
/// a password or a challenge.
///
/// `secrets` is the keyring the session may read a saved password from and write a typed one to; a
/// test passes `None`. `known_hosts_path` is `vnc_known_hosts.json` (R5): the pin a VeNCrypt X.509
/// connection is checked against before it sends a credential. `ssh_known_hosts` is the user's SSH
/// `known_hosts`, which R5a's tunnel checks the SSH host key against before any RFB byte.
pub async fn connect(
    request: &VncConnectRequest,
    secrets: Option<&SharedSecrets>,
    known_hosts_path: &Path,
    ssh_known_hosts: &Path,
) -> Result<Connected, VncError> {
    let address = request.target.address();
    let result = connect_inner(request, secrets, known_hosts_path, ssh_known_hosts).await;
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
    known_hosts_path: &Path,
    ssh_known_hosts: &Path,
) -> Result<Connected, VncError> {
    let target = &request.target;
    target.validate()?;
    let address = target.address();
    let password = session_password(request, secrets).await?;
    // R5: the pin is read before the handshake can reach a certificate. An unreadable store is an
    // error, never an empty list: connecting would otherwise skip the pin without telling anyone.
    let pins =
        known_hosts::KnownHosts::load(known_hosts_path).map_err(|_| VncError::KnownHosts {
            reason: "unreadable".to_string(),
        })?;
    let pin = pins.get(&address);
    let password = password.as_deref().map(String::as_str);
    let (wire, wake, cleartext, tunnel) = match target.security {
        // R5a: no socket of our own is opened to the VNC host. The RFB stream is a `direct-tcpip`
        // channel of the saved SSH session, whose host key is checked before the channel — and so
        // before the first RFB byte — is opened.
        VncSecurity::SshTunnel => {
            let ssh = request
                .tunnel
                .as_ref()
                .ok_or_else(|| VncError::InvalidField {
                    field: "tunnelVia".to_string(),
                    reason: "missing".to_string(),
                })?;
            let (stream, tunnel) =
                tunnel::open(ssh, secrets, ssh_known_hosts, (&target.host, target.port)).await?;
            // R5b: there is no socket of ours to judge, so no peer rule applies here: the SSH leg was
            // judged instead, and `security::choose` allows clear text inside a tunnel by itself.
            (
                Wire::from_transport(Transport::Plain(stream)),
                Wake::Channel,
                false,
                Some(tunnel),
            )
        }
        _ => {
            let (stream, wake) = dial(&target.host, target.port).await?;
            // R5b: the peer the socket actually reached decides, never the host name.
            let peer = stream.peer_addr().map_err(rfb::io_error)?;
            // R11: pointer moves are sent as soon as they arrive (V4); TCP_NODELAY is set here, once.
            let _ = stream.set_nodelay(true);
            let cleartext = rfb::cleartext_allowed(peer.ip(), target.security == VncSecurity::None);
            (Wire::new(stream), Wake::Socket(wake), cleartext, None)
        }
    };
    let handshake = timeout(
        HANDSHAKE_TIMEOUT,
        handshake(wire, target, cleartext, pin, password),
    )
    .await
    .map_err(|_| VncError::Unreachable {
        reason: "timeout".to_string(),
    })?;
    let (wire, _version, security, init) = match handshake {
        Ok(handshake) => handshake,
        Err(err) => {
            if let VncError::UnknownHost { fingerprint, .. } = &err {
                // The fingerprint is public data (it is what R6a's prompt shows); nothing else is
                // logged, and no credential was sent (R5).
                crate::diaglog::info(&format!(
                    "vnc: {address} presented an unknown certificate ({fingerprint})"
                ));
            }
            return Err(err);
        }
    };
    if let Security::VenCrypt { subtype } = security {
        crate::diaglog::info(&format!(
            "vnc: {address} authenticated over TLS ({})",
            vencrypt::name(subtype)
        ));
    }
    let storage_warning = store_password(request, secrets).await;
    Ok(Connected {
        wire,
        wake,
        tunnel,
        #[cfg(test)]
        version: _version,
        #[cfg(test)]
        security,
        init,
        mode: target.quality.mode(),
        timings: Timings::default(),
        view_only: target.view_only,
        clipboard: target.clipboard,
        h264: request.h264,
        storage_warning,
    })
}

/// The security phase of R5: the version, what the server offers, [`security::choose`], and then
/// either [`vencrypt::negotiate`] (which puts TLS under the stream and checks the pin before any
/// credential) or one of the clear-text types; then `ClientInit` and `ServerInit`.
///
/// `cleartext` is whether the stream may carry clear text by the address it reached (R5b); a tunnel
/// passes `false` and `security::choose` allows clear text there by itself, because the SSH leg was
/// judged instead of the VNC host.
async fn handshake(
    mut wire: Wire,
    target: &VncTarget,
    cleartext: bool,
    pin: Option<&KnownHost>,
    password: Option<&str>,
) -> Result<(Wire, Version, Security, rfb::ServerInit), VncError> {
    let version = rfb::read_protocol_version(&mut wire).await?;
    let offered = rfb::read_security_types(&mut wire, version).await?;
    let context = security::Context {
        setting: target.security,
        pinned: pin.is_some(),
        cleartext_allowed: cleartext,
        has_password: password.is_some(),
        // VeNCrypt's version exchange needs the list only a 3.7 or 3.8 server sends.
        vencrypt: version != Version::V3_3,
    };
    let choice = security::choose(&offered, context)?;
    let credentials = vencrypt::Credentials {
        username: target.username.as_deref(),
        password,
    };
    let (mut wire, security) = match choice {
        security::Choice::VenCrypt => {
            rfb::select_security_type(&mut wire, version, security::VENCRYPT).await?;
            let cleartext_subtype = security::vencrypt_cleartext_allowed(context);
            vencrypt::negotiate(
                wire,
                credentials,
                pin,
                &target.host,
                version,
                cleartext_subtype,
            )
            .await?
        }
        security::Choice::VncAuth | security::Choice::None => {
            let kind = if choice == security::Choice::VncAuth {
                rfb::SECURITY_VNC_AUTH
            } else {
                rfb::SECURITY_NONE
            };
            rfb::select_security_type(&mut wire, version, kind).await?;
            let security = rfb::authenticate_cleartext(&mut wire, version, kind, password).await?;
            (wire, security)
        }
    };
    let init = rfb::initialise(&mut wire, target.shared_session).await?;
    Ok((wire, version, security, init))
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
async fn dial(host: &str, port: u16) -> Result<(TcpStream, TcpStream), VncError> {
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
            Ok(Ok(stream)) => return duplicate(stream),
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

/// The connection and a second handle on the same socket. R11's queued input waits on the second one,
/// so waiting for the socket never borrows the wire the RFB reader owns.
fn duplicate(stream: TcpStream) -> Result<(TcpStream, TcpStream), VncError> {
    let socket = stream.into_std().map_err(rfb::io_error)?;
    let second = socket.try_clone().map_err(rfb::io_error)?;
    let first = TcpStream::from_std(socket).map_err(rfb::io_error)?;
    let second = TcpStream::from_std(second).map_err(rfb::io_error)?;
    Ok((first, second))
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
        // S21: never a fingerprint's other fields, never a challenge, never a password.
        VncError::UnknownHost { .. } => "unknownHost".to_string(),
        VncError::CertificateChanged { .. } => "certificateChanged".to_string(),
        VncError::CertificateUnreadable => "certificateUnreadable".to_string(),
        VncError::KnownHosts { reason } => format!("knownHosts reason={reason}"),
        VncError::Downgrade => "downgrade".to_string(),
        VncError::Tls { reason } => format!("tls reason={reason}"),
        VncError::Unavailable { feature } => format!("unavailable feature={feature}"),
        VncError::Unreachable { reason } => format!("unreachable reason={reason}"),
        // R5a: the hop is the position, never a host, and the fingerprint is public data (the trust
        // prompt shows it); nothing here carries a password, a passphrase or a key.
        VncError::SshHostKey { hop, .. } => match hop {
            Some(hop) => format!("sshHostKey hop={hop}"),
            None => "sshHostKey".to_string(),
        },
        VncError::SshHostKeyChanged { hop, .. } => match hop {
            Some(hop) => format!("sshHostKeyChanged hop={hop}"),
            None => "sshHostKeyChanged".to_string(),
        },
        VncError::SshAuthFailed { hop } => match hop {
            Some(hop) => format!("sshAuthFailed hop={hop}"),
            None => "sshAuthFailed".to_string(),
        },
        VncError::SshTunnel { reason, hop } => match hop {
            Some(hop) => format!("sshTunnel hop={hop} reason={reason}"),
            None => format!("sshTunnel reason={reason}"),
        },
        VncError::Protocol { stage } => format!("protocol stage={stage}"),
        VncError::Connection { reason } => format!("connection reason={reason}"),
        VncError::AlreadyOpen => "alreadyOpen".to_string(),
        VncError::Cancelled => "cancelled".to_string(),
        VncError::Screenshot { reason } => format!("screenshot reason={reason}"),
    }
}

/// How long a fence probe waits for its reply before another one may go out.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// The timer's period: the latest a deadline of [`Timings`] may be noticed.
const TICK: Duration = Duration::from_millis(250);

/// The timings a session runs on: R9's lossless refresh and fence probes, and R14's server-bound
/// detection. A test shortens them (see [`Connected::with_timings`]).
#[derive(Debug, Clone, Copy)]
pub struct Timings {
    /// R9: how long the desktop must be quiet before the area received as JPEG is asked for again
    /// losslessly.
    pub lossless_idle: Duration,
    /// R9: how often the round trip is measured with a fence, once the server confirmed `Fence`.
    pub fence_probe: Duration,
    /// R14: how long "a fast round trip, slow updates" must hold before the session says the server
    /// is the bottleneck.
    pub server_bound: Duration,
    /// How often the session looks at its deadlines.
    pub tick: Duration,
    /// R12: how often the local clipboard is polled for changes while the pane is focused.
    pub clipboard_poll: Duration,
}

impl Default for Timings {
    fn default() -> Self {
        Self {
            lossless_idle: Duration::from_secs(1),
            fence_probe: Duration::from_secs(2),
            server_bound: Duration::from_secs(5),
            tick: TICK,
            clipboard_poll: clipboard::POLL_INTERVAL,
        }
    }
}

/// Snapshot of the live shadow framebuffer (BGRA pixels) for `vnc_screenshot_*`.
pub struct Screenshot {
    pub width: u16,
    pub height: u16,
    pub bgra: Vec<u8>,
}

/// §9: never prints frame pixels.
impl std::fmt::Debug for Screenshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Screenshot")
            .field("width", &self.width)
            .field("height", &self.height)
            .finish_non_exhaustive()
    }
}

/// Live commands sent from Tauri commands to a running VNC session loop.
pub enum SessionCommand {
    /// R9: change picture quality mode without reconnecting.
    Quality(quality::Mode),
    /// R13: toggle view-only mode without reconnecting.
    ViewOnly(bool),
    /// R12: toggle clipboard sharing without reconnecting.
    Clipboard(bool),
    /// R14b: send a non-incremental `FramebufferUpdateRequest` for the whole desktop.
    Refresh,
    /// R14b: capture a snapshot of the current shadow framebuffer.
    Screenshot(oneshot::Sender<Option<Screenshot>>),
}

impl std::fmt::Debug for SessionCommand {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Quality(mode) => f.debug_tuple("Quality").field(mode).finish(),
            Self::ViewOnly(v) => f.debug_tuple("ViewOnly").field(v).finish(),
            Self::Clipboard(v) => f.debug_tuple("Clipboard").field(v).finish(),
            Self::Refresh => f.write_str("Refresh"),
            Self::Screenshot(_) => f.write_str("Screenshot(..)"),
        }
    }
}

/// Optional hooks injected into a live VNC session loop (OS clipboard & desktop name callback).
#[derive(Default)]
pub struct SessionHooks {
    pub clipboard: Option<Arc<dyn ClipboardBackend>>,
    pub on_desktop_name: Option<Box<dyn Fn(String) + Send>>,
}

/// Runs a connected session until the server closes it: the RFB loop of the module docs, without a
/// command channel or statistics — what a test that only drives input, resyncs and visibility asks
/// for. The app uses [`run_with`].
///
/// Every frame goes to `sink`; `controls` carries what the tab asks for: input (R11, dropped when
/// the session is view-only), a resync (P6), a resize request (R10) and the pane's visibility (R14).
#[cfg(test)]
pub async fn run(
    connected: Connected,
    sink: Arc<dyn FrameSink>,
    controls: mpsc::Receiver<Control>,
) -> Result<(), VncError> {
    let (commands, receiver) = mpsc::channel(1);
    drop(commands);
    run_with(
        connected,
        sink,
        controls,
        receiver,
        Arc::new(Stats::new()),
        SessionHooks::default(),
    )
    .await
}

/// [`run`] with live commands (R9/R12/R13/R14b), statistics (R14), and hooks (clipboard, desktop name).
pub async fn run_with(
    connected: Connected,
    sink: Arc<dyn FrameSink>,
    controls: mpsc::Receiver<Control>,
    commands: mpsc::Receiver<SessionCommand>,
    stats: Arc<Stats>,
    hooks: SessionHooks,
) -> Result<(), VncError> {
    let result = run_inner(connected, sink, controls, commands, stats, hooks).await;
    if let Err(err) = &result {
        crate::diaglog::error(&format!("vnc: session loop failed ({})", log_code(err)));
    }
    result
}

/// [`run_with`], which writes the session's own failure to the diagnostic log (S21).
async fn run_inner(
    connected: Connected,
    sink: Arc<dyn FrameSink>,
    controls: mpsc::Receiver<Control>,
    commands: mpsc::Receiver<SessionCommand>,
    stats: Arc<Stats>,
    hooks: SessionHooks,
) -> Result<(), VncError> {
    let Connected {
        wire,
        wake,
        tunnel,
        init,
        mode,
        view_only,
        clipboard: clipboard_enabled,
        h264,
        timings,
        ..
    } = connected;
    // R5a: the tunnel lives exactly as long as the session — its guard disconnects the SSH connection
    // (and its jump hosts) when this future ends, whether the server closed the session, it failed, or
    // the tab closed it and the task was aborted. Declared before the loop so the stream (and so the
    // channel) is dropped first.
    let _tunnel = tunnel;
    let clipboard = ClipboardState::new(clipboard_enabled, view_only);
    stats.clipboard(clipboard.snapshot());
    let mut session = Loop {
        // R11: what queued input waits for, so waiting for the stream never borrows the wire the
        // reader owns.
        wake,
        wire,
        framebuffer: Framebuffer::new(init.width, init.height).map_err(VncError::from)?,
        // P4/P2: the decoders of the whole session (Tight's four zlib streams, ZRLE's one, and the
        // pool JPEG rectangles are decoded on).
        decoders: Decoders {
            // R9a: Open H.264 is offered, and accepted, only when the tab decodes it.
            h264: h264::Contexts::new(h264),
            ..Decoders::new()
        },
        input: VncInput::new(),
        sink: &sink,
        stats: stats.clone(),
        mode,
        controller: quality::Controller::new(),
        lossy: quality::Lossy::default(),
        continuous: Continuous::default(),
        layout: None,
        outstanding: 1,
        paused: false,
        bound: ServerBound::new(timings.server_bound),
        rtt: None,
        request_to_update: None,
        last_bound_sample: Instant::now(),
        last_advance: Instant::now(),
        timers: Timers::new(&timings),
        timings,
        started: Instant::now(),
        view_only,
        cursor: None,
        clipboard,
        clipboard_backend: hooks.clipboard,
        on_desktop_name: hooks.on_desktop_name,
        h264_started: false,
        last_clipboard_poll: Instant::now(),
    };
    if h264 {
        crate::diaglog::info("vnc: Open H.264 offered (the tab decodes H.264)");
    }
    // P1: the tab is told the surface's size before any rectangle reaches it.
    let size = session.framebuffer.size_message(stamp(session.started));
    session.sink.send(size);
    session
        .wire
        .write(&rfb::set_pixel_format())
        .await
        .map_err(rfb::io_error)?;
    session.send_encodings().await?;
    // The first request is for the whole desktop.
    session.request(false).await?;
    let mut controls = controls;
    let mut controls_open = true;
    let mut commands = commands;
    let mut commands_open = true;
    let mut tick = tokio::time::interval(session.timings.tick);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        // Wait for the server, answering the tab meanwhile. Only one byte is abandoned at most when
        // the tab speaks first, so no message is ever lost (R7).
        let kind = loop {
            // R11: whether queued input is waiting for the socket, read before the futures below are
            // created so the guard borrows nothing.
            let pending_input = session.wire.input_pending();
            tokio::select! {
                biased;
                // R9/R12/R13/R14b: live session commands (e.g. view-only, clipboard toggle) take
                // priority over queued tab input.
                cmd = commands.recv(), if commands_open => match cmd {
                    Some(cmd) => session.command(cmd).await?,
                    None => commands_open = false,
                },
                control = controls.recv(), if controls_open => match control {
                    Some(control) => session.control(control).await?,
                    None => controls_open = false,
                },
                // R11: input the stream did not take goes out as soon as it can.
                writable = session.wake.ready(), if pending_input => {
                    writable.map_err(rfb::io_error)?;
                    session.wire.flush_input_now()?;
                }
                // R9/R12/R14: the deadlines (fence probe, lossless refresh, clipboard poll).
                _ = tick.tick() => session.timer().await?,
                byte = session.wire.read_byte() => match byte {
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
        match rfb::read_message(&mut session.wire, kind).await? {
            Message::Update { rectangles } => session.update(rectangles).await?,
            Message::EndOfContinuousUpdates => session.end_of_continuous_updates().await?,
            fence @ Message::Fence { flags, .. } => {
                session.fence(flags, fence.fence_payload()).await?
            }
            Message::CutText { length, extended } => session.cut_text(length, extended).await?,
            other => rfb::skip_body(&mut session.wire, other).await?,
        }
    }
}

/// What the loop carries from one message to the next.
struct Loop<'a> {
    wire: Wire,
    /// R11: what queued input waits for without borrowing `wire`: a second handle on the socket, or
    /// [`Wake::Channel`] for a tunnel (R5a), where the tick below retries instead.
    wake: Wake,
    framebuffer: Framebuffer,
    decoders: Decoders,
    input: VncInput,
    sink: &'a Arc<dyn FrameSink>,
    /// R14: what `vnc_stats` answers.
    stats: Arc<Stats>,
    /// R9: the quality the tab chose, and the controller that picks a level while it is `auto`.
    mode: quality::Mode,
    controller: quality::Controller,
    /// R9: the area the server painted with JPEG, refreshed losslessly once the desktop is quiet.
    lossy: quality::Lossy,
    /// R7's Continuous Updates state.
    continuous: Continuous,
    /// R10: the screen layout, once the server announced `ExtendedDesktopSize`.
    layout: Option<rfb::Layout>,
    /// R7: the requests outstanding (never more than [`MAX_IN_FLIGHT`]).
    outstanding: u8,
    /// R14: the tab is hidden, so nothing is asked of the server.
    paused: bool,
    /// R14: whether the server is the bottleneck.
    bound: ServerBound,
    /// The last measured round trip (R9's fence) and request-to-update time (R14).
    rtt: Option<Duration>,
    request_to_update: Option<Duration>,
    last_bound_sample: Instant,
    /// When the controller last looked at its window (R9).
    last_advance: Instant,
    timers: Timers,
    timings: Timings,
    started: Instant,
    view_only: bool,
    /// The last cursor shape, sent again after a resync (the transport may have dropped it).
    cursor: Option<CursorShape>,
    /// R12: clipboard state machine (Extended Clipboard + Latin-1, focus-gated).
    clipboard: ClipboardState,
    /// R12: OS clipboard backend (`AppClipboard` in production, fake or `None` in tests).
    clipboard_backend: Option<Arc<dyn ClipboardBackend>>,
    /// R13: callback invoked when a `DesktopName` (`-307`) rectangle updates the title.
    on_desktop_name: Option<Box<dyn Fn(String) + Send>>,
    /// R9a: the first H.264 data was logged.
    h264_started: bool,
    /// R12: when the local clipboard was last polled while focused.
    last_clipboard_poll: Instant,
}

impl Loop<'_> {
    /// The whole framebuffer as the rectangle a request names; an empty framebuffer cannot happen
    /// ([`Framebuffer::new`] refuses zero sides).
    fn whole(&self) -> Result<Rect, VncError> {
        whole(&self.framebuffer)
    }

    /// Sends the encodings the session's quality asks for, and records it for the HUD (R9, R14).
    async fn send_encodings(&mut self) -> Result<(), VncError> {
        let encodings = self.mode.encodings(&self.controller);
        self.wire
            .write(&rfb::set_encodings_with(
                &encodings,
                self.decoders.h264.enabled(),
            ))
            .await
            .map_err(rfb::io_error)?;
        self.stats
            .quality(self.mode, self.mode.level(&self.controller));
        Ok(())
    }

    /// One `FramebufferUpdateRequest` for the whole framebuffer, stamped for R14's
    /// request-to-update measurement.
    async fn request(&mut self, incremental: bool) -> Result<(), VncError> {
        let whole = self.whole()?;
        self.wire
            .write(&rfb::update_request(incremental, whole))
            .await
            .map_err(rfb::io_error)?;
        self.timers.requested = Some(Instant::now());
        Ok(())
    }

    /// One `FramebufferUpdate`: its rectangles, then the tab's frame and the follow-ups (R7, R9,
    /// R14).
    async fn update(&mut self, rectangles: u16) -> Result<(), VncError> {
        // R7: without continuous updates, the next request goes out as soon as the update starts,
        // before its rectangles are decoded, so the server is never waiting for the client. With
        // them, the server needs no request at all; a hidden tab asks for nothing (R14).
        self.outstanding = self.outstanding.saturating_sub(1);
        let wants_more = !self.continuous.enabled && !self.paused;
        if wants_more && self.outstanding < MAX_IN_FLIGHT {
            self.request(true).await?;
            self.outstanding += 1;
        }
        let before = self.wire.bytes_read();
        let at = Instant::now();
        let mut outcome = rfb::read_update(
            &mut self.wire,
            rectangles,
            &mut self.framebuffer,
            &mut self.decoders,
        )
        .await?;
        let elapsed = at.elapsed();
        let bytes = self.wire.bytes_read().saturating_sub(before);
        // R14: what the HUD shows of this update.
        if let Some(requested) = self.timers.requested.take() {
            let answered = requested.elapsed();
            self.request_to_update = Some(answered);
            self.stats.request_to_update(answered);
        }
        self.stats.decode(elapsed);
        if let Some(token) = outcome.encoding {
            self.stats.encoding(token);
        }
        // R9: an update is measured only while it is read, so an idle desktop never lowers the
        // level; and only the throughput of a real picture is worth smoothing.
        self.controller.measure(bytes, elapsed);
        self.stats.throughput(self.controller.throughput());
        // R9: what the server painted lossily, and what it has already covered losslessly.
        for rect in &outcome.lossy {
            self.lossy.add(*rect);
        }
        for rect in &outcome.lossless {
            self.lossy.cover(*rect);
        }
        self.input.confirm(outcome.input);
        if let Some(name) = outcome.desktop_name
            && let Some(cb) = &self.on_desktop_name
        {
            cb(name);
        }
        if let Some(available) = outcome.clipboard_available {
            self.clipboard.set_available(available);
            self.stats.clipboard(self.clipboard.snapshot());
        }
        if let Some(layout) = outcome.layout {
            // R10: a refused resize leaves the picture as it is; the server's status is logged as
            // the number it is (no server text, §9).
            if !layout.accepted() {
                crate::diaglog::warn(&format!(
                    "vnc: desktop resize refused ({} status={})",
                    layout.reason_code(),
                    layout.status
                ));
            }
            self.layout = Some(layout);
        }
        if outcome.resized {
            self.resized().await?;
        }
        if let Some(shape) = outcome.cursor {
            self.sink.send(shape.message(stamp(self.started)));
            self.cursor = Some(shape);
        }
        if let Some(message) = self.framebuffer.damage_message(stamp(self.started)) {
            self.sink.send(message);
        }
        // R9a: the H.264 contexts' operations, after the update's size and rectangles.
        self.send_h264(std::mem::take(&mut outcome.h264))?;
        // R9: the desktop changed, so a lossless refresh is not due yet.
        self.timers.changed();
        self.continuous.updated = true;
        self.continuous
            .enable_when_ready(&mut self.wire, &self.framebuffer)
            .await?;
        self.observe_bound();
        self.advance_quality().await
    }

    /// R9a: one update's H.264 operations reach the tab as Path A messages ([`h264::messages`]). A
    /// transport that gave up keeping the surfaces' operations (Path A's kept bound) ends the session
    /// with the `h264` error, so the tab connects again without H.264.
    fn send_h264(&mut self, ops: Vec<h264::Op>) -> Result<(), VncError> {
        if ops.is_empty() {
            return Ok(());
        }
        if !self.h264_started && ops.iter().any(|op| matches!(op, h264::Op::Chunk { .. })) {
            self.h264_started = true;
            crate::diaglog::info("vnc: the server sends Open H.264");
        }
        for message in h264::messages(ops, &self.framebuffer, stamp(self.started)) {
            self.sink.send(message);
        }
        if self.sink.gave_up() {
            crate::diaglog::warn("vnc: H.264 surface operations past the transport's bound");
            return Err(h264::failure());
        }
        Ok(())
    }

    /// R10/R7: the desktop changed size: the tab is told, the whole new picture is sent, and the
    /// request pipeline restarts at the new size.
    async fn resized(&mut self) -> Result<(), VncError> {
        let size = self.framebuffer.size_message(stamp(self.started));
        self.sink.send(size);
        self.framebuffer.damage_all();
        if self.continuous.enabled {
            // The server keeps pushing; it only needs the new area (R7).
            let whole = self.whole()?;
            self.wire
                .write(&rfb::enable_continuous_updates(true, whole))
                .await
                .map_err(rfb::io_error)?;
        } else {
            // The new size has to be asked for whole: what arrives incrementally is damage inside a
            // picture the tab never drew.
            self.request(false).await?;
            self.outstanding = 1;
        }
        Ok(())
    }

    /// R14: one sample of "a fast round trip, slow updates" that, held long enough, says the server
    /// is the bottleneck.
    fn observe_bound(&mut self) {
        let elapsed = self.last_bound_sample.elapsed();
        self.last_bound_sample = Instant::now();
        let bound = self
            .bound
            .observe(self.rtt, self.request_to_update, elapsed);
        self.stats.server_bound(bound);
    }

    /// R9: in `auto`, the level changes when the controller says so, and the new encodings go out at
    /// once — no synchronisation is needed, because every rectangle names its encoding (R7).
    async fn advance_quality(&mut self) -> Result<(), VncError> {
        if self.mode != quality::Mode::Auto {
            self.last_advance = Instant::now();
            return Ok(());
        }
        let elapsed = self.last_advance.elapsed();
        self.last_advance = Instant::now();
        let Some(level) = self.controller.advance(elapsed) else {
            return Ok(());
        };
        self.send_encodings().await?;
        crate::diaglog::info(&format!("vnc: quality level {} (auto)", level.token()));
        Ok(())
    }

    /// The server stopped, or confirmed, Continuous Updates (R7).
    async fn end_of_continuous_updates(&mut self) -> Result<(), VncError> {
        if self.continuous.enabled {
            // The server stopped pushing: back to the request pipeline, for good.
            self.continuous.enabled = false;
            self.continuous.ended = true;
            if !self.paused {
                self.request(true).await?;
                self.outstanding = 1;
            }
        } else {
            self.continuous.supported = true;
            self.continuous
                .enable_when_ready(&mut self.wire, &self.framebuffer)
                .await?;
        }
        Ok(())
    }

    /// R7/R9: one server fence. A request is answered with its payload echoed; the answer to the
    /// session's own probe is the round trip the HUD shows.
    async fn fence(&mut self, flags: u32, payload: &[u8]) -> Result<(), VncError> {
        self.continuous.fence = true;
        // BlockBefore holds by construction: every earlier message was handled before this one was
        // read. BlockAfter holds too: the reply is written before the next read.
        if flags & rfb::FENCE_REQUEST != 0 {
            self.wire
                .write(&rfb::fence(rfb::fence_reply_flags(flags), payload))
                .await
                .map_err(rfb::io_error)?;
        } else if let Some((sent, token)) = self.timers.probe {
            // A reply echoes the payload and clears Request: ours is the token it carried.
            if payload == token.to_be_bytes() {
                self.timers.probe = None;
                let elapsed = sent.elapsed();
                self.rtt = Some(elapsed);
                self.stats.round_trip(elapsed);
            }
        }
        self.continuous
            .enable_when_ready(&mut self.wire, &self.framebuffer)
            .await?;
        Ok(())
    }

    /// R9/R14: the deadlines of a quiet session.
    async fn timer(&mut self) -> Result<(), VncError> {
        // R11/R5a: input an SSH channel did not take is retried here. A channel cannot say when it may
        // take more bytes without borrowing the reader's stream ([`Wake::Channel`]), so the session's
        // own tick does it; with a socket the branch above wakes at once instead.
        if self.wire.input_pending() {
            self.wire.flush_input_now()?;
        }
        let now = Instant::now();
        // R9: a fence probe, once the server confirmed Fence, measures the round trip.
        if self.continuous.fence {
            let due = self.timers.next_probe.is_none_or(|due| now >= due);
            let waiting = self
                .timers
                .probe
                .is_some_and(|(sent, _)| now.duration_since(sent) < PROBE_TIMEOUT);
            if due && !waiting {
                let token = self.timers.probes.wrapping_add(1);
                self.timers.probes = token;
                self.timers.probe = Some((now, token));
                self.timers.next_probe = Some(now + self.timings.fence_probe);
                self.wire
                    .write(&rfb::fence(rfb::FENCE_REQUEST, &token.to_be_bytes()))
                    .await
                    .map_err(rfb::io_error)?;
            }
        }
        // R9: the desktop went quiet with JPEG on it: ask for that area again, losslessly.
        let quiet = self
            .timers
            .quiet
            .is_some_and(|quiet| now.duration_since(quiet) >= self.timings.lossless_idle);
        if quiet {
            self.timers.quiet = None;
            if !self.paused && !self.lossy.is_empty() {
                self.refresh_losslessly().await?;
            }
        }
        // R12 & §9: poll local clipboard ONLY while focused, enabled, and not view-only.
        if self.clipboard.can_send_local()
            && now.saturating_duration_since(self.last_clipboard_poll)
                >= self.timings.clipboard_poll
        {
            self.last_clipboard_poll = now;
            self.poll_local_clipboard().await?;
        }
        Ok(())
    }

    /// R9's lossless refresh: the areas the server painted with JPEG are asked for again with the
    /// JPEG pseudo-encodings left out, then the session's own encodings are restored. Only the lossy
    /// bounding boxes are asked for; a server that already covered them losslessly has them removed
    /// from the tracker before this runs.
    async fn refresh_losslessly(&mut self) -> Result<(), VncError> {
        let areas = self.lossy.take();
        if areas.is_empty() {
            return Ok(());
        }
        // A request means nothing to a server that is pushing (R7), so continuous updates go off
        // for the whole framebuffer first; the update that answers the refresh turns them back on
        // ([`Continuous::enable_when_ready`]).
        if self.continuous.enabled {
            let whole = self.whole()?;
            self.wire
                .write(&rfb::enable_continuous_updates(false, whole))
                .await
                .map_err(rfb::io_error)?;
            self.continuous.enabled = false;
        }
        self.wire
            .write(&rfb::set_encodings(&quality::Level::Lossless.encodings()))
            .await
            .map_err(rfb::io_error)?;
        let (width, height) = (self.framebuffer.width(), self.framebuffer.height());
        let mut asked = 0u8;
        for area in areas
            .iter()
            .filter(|area| !area.is_empty() && area.within(width, height))
        {
            self.wire
                .write(&rfb::update_request(false, *area))
                .await
                .map_err(rfb::io_error)?;
            asked = asked.saturating_add(1);
        }
        self.send_encodings().await?;
        self.outstanding = MAX_IN_FLIGHT;
        crate::diaglog::info(&format!(
            "vnc: asked for {asked} lossy area(s) again losslessly"
        ));
        Ok(())
    }

    /// What the tab asked for while the server was quiet.
    async fn control(&mut self, control: Control) -> Result<(), VncError> {
        match control {
            Control::Input(events) => {
                if !self.view_only {
                    let desktop = (self.framebuffer.width(), self.framebuffer.height());
                    let mut out = Vec::new();
                    for event in events {
                        self.input.encode(event, desktop, &mut out);
                        for message in out.drain(..) {
                            self.wire.send_input(message)?;
                        }
                    }
                }
                // R9: any input cancels a pending lossless refresh.
                self.timers.cancel_refresh();
            }
            // R10: the pane's size becomes the desktop's, once the server announced
            // ExtendedDesktopSize.
            Control::Resize(request) => self.resize(request).await?,
            // R14: a hidden tab asks for nothing; shown again, it is given a whole picture.
            Control::Visibility { visible, .. } => self.visibility(visible).await?,
            // P6: the transport dropped frames; the shadow framebuffer has every pixel.
            Control::Resync => self.resync().await?,
            // R12 & §9: pane focus gates clipboard read/write in both directions.
            Control::ClipboardFocus { focused } => {
                let should_poll = self.clipboard.set_focus(focused, Instant::now());
                if should_poll {
                    self.last_clipboard_poll = Instant::now();
                    self.poll_local_clipboard().await?;
                }
            }
            // R9a: an H.264 context never got its IDR, even after the second request: the tab can
            // never resume it, so the session ends and the tab connects again without H.264.
            Control::Stalled if self.decoders.h264.enabled() => {
                crate::diaglog::warn("vnc: an H.264 context never got a key frame after a drop");
                return Err(h264::failure());
            }
            // Acks belong to RDP's session; without H.264 there is no stall.
            Control::Ack { .. } | Control::Stalled => {}
        }
        Ok(())
    }

    /// R10: **Remote** scaling: the pane's size is requested with `SetDesktopSize`. A server that
    /// never announced `ExtendedDesktopSize` cannot be resized, and the request is ignored as it was
    /// in V4.
    async fn resize(&mut self, request: DesktopRequest) -> Result<(), VncError> {
        let Some(layout) = self.layout.clone() else {
            return Ok(());
        };
        let side = |value: u32| {
            u16::try_from(value.clamp(1, u32::from(fb::MAX_SIDE))).unwrap_or(fb::MAX_SIDE)
        };
        let (width, height) = (side(request.width), side(request.height));
        // One screen covering the whole framebuffer, keeping the server's own first screen id and
        // flags so it recognises the layout it already has (rfbproto's Screen Model).
        let first = layout.first();
        let screen = rfb::Screen {
            id: first.map_or(0, |screen| screen.id),
            x: 0,
            y: 0,
            width,
            height,
            flags: first.map_or(0, |screen| screen.flags),
        };
        self.wire
            .write(&rfb::set_desktop_size(width, height, &[screen]))
            .await
            .map_err(rfb::io_error)?;
        crate::diaglog::info(&format!("vnc: asked for a {width}x{height} desktop"));
        Ok(())
    }

    /// R14: a hidden tab stops asking for updates — continuous updates are disabled for the whole
    /// framebuffer, and the request pipeline sends nothing more. Shown again, the screen is asked
    /// for whole, non-incrementally.
    async fn visibility(&mut self, visible: bool) -> Result<(), VncError> {
        if self.paused == !visible {
            return Ok(());
        }
        self.paused = !visible;
        if self.paused {
            if self.continuous.enabled {
                let whole = self.whole()?;
                self.wire
                    .write(&rfb::enable_continuous_updates(false, whole))
                    .await
                    .map_err(rfb::io_error)?;
                // Off, not ended: the next update after showing the tab enables them again.
                self.continuous.enabled = false;
            }
            return Ok(());
        }
        self.timers.cancel_refresh();
        self.request(false).await?;
        self.outstanding = 1;
        Ok(())
    }

    /// P6: the transport dropped frames the tab was too slow to take. The shadow framebuffer holds
    /// every pixel, so it is sent whole, with the last cursor shape; without continuous updates the
    /// server is also asked for a whole picture once (R7).
    async fn resync(&mut self) -> Result<(), VncError> {
        self.framebuffer.damage_all();
        if let Some(message) = self.framebuffer.damage_message(stamp(self.started)) {
            self.sink.send(message);
        }
        if let Some(shape) = self.cursor.as_ref() {
            self.sink.send(shape.message(stamp(self.started)));
        }
        // R9a: H.264 contexts need key frames, which only the server can send: a non-incremental
        // request makes an Open H.264 server send them, even while it pushes continuous updates.
        let h264 = self.decoders.h264.has_contexts();
        if self.continuous.enabled && !h264 {
            return Ok(());
        }
        self.request(false).await?;
        if !self.continuous.enabled {
            self.outstanding = 1;
        }
        Ok(())
    }

    /// R9: the tab picked a quality; it is applied at once, with no reconnect.
    async fn change(&mut self, mode: quality::Mode) -> Result<(), VncError> {
        // The controller keeps measuring while a manual level is on, so going back to `auto` resumes
        // where the link says it should.
        self.mode = mode;
        self.send_encodings().await?;
        crate::diaglog::info(&format!("vnc: quality {}", mode.token()));
        Ok(())
    }

    /// Handles a live [`SessionCommand`] from Tauri commands without reconnecting.
    async fn command(&mut self, cmd: SessionCommand) -> Result<(), VncError> {
        match cmd {
            SessionCommand::Quality(mode) => self.change(mode).await?,
            SessionCommand::ViewOnly(view_only) => {
                self.view_only = view_only;
                self.clipboard.set_view_only(view_only);
                self.stats.clipboard(self.clipboard.snapshot());
                if self.clipboard.can_send_local() {
                    self.last_clipboard_poll = Instant::now();
                    self.poll_local_clipboard().await?;
                }
            }
            SessionCommand::Clipboard(enabled) => {
                self.clipboard.set_enabled(enabled);
                self.stats.clipboard(self.clipboard.snapshot());
                if self.clipboard.can_send_local() {
                    self.last_clipboard_poll = Instant::now();
                    self.poll_local_clipboard().await?;
                }
            }
            SessionCommand::Refresh => {
                self.request(false).await?;
                if !self.continuous.enabled {
                    self.outstanding = self.outstanding.max(1);
                }
            }
            SessionCommand::Screenshot(reply) => {
                let (width, height) = (self.framebuffer.width(), self.framebuffer.height());
                let shot = if width > 0 && height > 0 {
                    Some(Screenshot {
                        width,
                        height,
                        bgra: self.framebuffer.pixels_mut().to_vec(),
                    })
                } else {
                    None
                };
                let _ = reply.send(shot);
            }
        }
        Ok(())
    }

    /// R12 & §9: handles an incoming `ServerCutText` (classic Latin-1 or Extended Clipboard).
    async fn cut_text(&mut self, length: u32, extended: bool) -> Result<(), VncError> {
        let mut payload = vec![0u8; usize::try_from(length).unwrap_or(0)];
        self.wire
            .read_into(&mut payload)
            .await
            .map_err(rfb::io_error)?;
        let action = match self
            .clipboard
            .handle_server_cut_text(extended, &payload, Instant::now())
        {
            Ok(action) => action,
            // R12 & §9: every byte of the `ServerCutText` body is already off the socket, so refusing
            // one payload leaves the stream synchronized. A payload PlexusTerm cannot decode costs
            // the clipboard update it carried, never the session.
            Err(err) => {
                crate::diaglog::warn(&format!(
                    "vnc: clipboard payload discarded ({})",
                    log_code(&err)
                ));
                return Ok(());
            }
        };
        self.stats.clipboard(self.clipboard.snapshot());
        match action {
            ServerCutAction::None => {}
            ServerCutAction::Send(bytes) => {
                self.wire.write(&bytes).await.map_err(rfb::io_error)?;
            }
            ServerCutAction::ApplyLocal(text) => {
                if let Some(backend) = self.clipboard_backend.clone() {
                    let ok = tokio::task::spawn_blocking(move || backend.write_text(&text))
                        .await
                        .unwrap_or(false);
                    if !ok {
                        crate::diaglog::warn("vnc: clipboard write failed");
                    }
                }
            }
            ServerCutAction::ServeLocalText => {
                let msg = if let Some(backend) = self.clipboard_backend.clone() {
                    let text = tokio::task::spawn_blocking(move || backend.read_text())
                        .await
                        .ok()
                        .flatten();
                    text.as_deref()
                        .and_then(clipboard::client_provide_text_message)
                        .unwrap_or_else(clipboard::client_provide_empty_message)
                } else {
                    clipboard::client_provide_empty_message()
                };
                self.wire.write(&msg).await.map_err(rfb::io_error)?;
            }
            ServerCutAction::Peek => {
                let has_text = if self.clipboard.can_send_local() {
                    if let Some(backend) = self.clipboard_backend.clone() {
                        tokio::task::spawn_blocking(move || backend.read_text())
                            .await
                            .ok()
                            .flatten()
                            .is_some_and(|t| !t.is_empty())
                    } else {
                        false
                    }
                } else {
                    false
                };
                self.wire
                    .write(&clipboard::client_notify_text_message(has_text))
                    .await
                    .map_err(rfb::io_error)?;
            }
        }
        Ok(())
    }

    /// R12 & §9: reads the local OS clipboard (never called while unfocused/disabled/view-only)
    /// and notifies/sends to the server if it changed and is not an echo.
    async fn poll_local_clipboard(&mut self) -> Result<(), VncError> {
        if !self.clipboard.can_send_local() {
            return Ok(());
        }
        let Some(backend) = self.clipboard_backend.clone() else {
            return Ok(());
        };
        let text = tokio::task::spawn_blocking(move || backend.read_text())
            .await
            .ok()
            .flatten();
        if let Some(text) = text
            && let Some(msg) = self.clipboard.on_local_text(&text, Instant::now())
        {
            self.stats.clipboard(self.clipboard.snapshot());
            self.wire.write(&msg).await.map_err(rfb::io_error)?;
        }
        Ok(())
    }
}

/// The deadlines a session keeps (R9's quiet desktop and fence probe, R14's request).
#[derive(Debug, Clone, Copy)]
struct Timers {
    /// When the desktop last changed; a quiet one has its lossy area refreshed (R9).
    quiet: Option<Instant>,
    /// The fence probe waiting for its reply, with the token it carries.
    probe: Option<(Instant, u32)>,
    /// When the next probe is due.
    next_probe: Option<Instant>,
    /// The last token a probe carried.
    probes: u32,
    /// When the request outstanding went out (R14's request-to-update).
    requested: Option<Instant>,
}

impl Timers {
    fn new(timings: &Timings) -> Self {
        Self {
            quiet: None,
            probe: None,
            next_probe: Some(Instant::now() + timings.fence_probe),
            probes: 0,
            requested: None,
        }
    }

    /// An update arrived: a lossless refresh is a second away again (R9).
    fn changed(&mut self) {
        self.quiet = Some(Instant::now());
    }

    /// Input arrived: a pending lossless refresh is cancelled (R9).
    fn cancel_refresh(&mut self) {
        self.quiet = None;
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
    id.chars().filter(|c| !c.is_control()).take(64).collect()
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
            Self::Connecting { generation, .. } | Self::Live(Live { generation, .. }) => {
                *generation
            }
        }
    }
}

/// A running session: its task, live command channel (R9/R12/R13/R14b) and what the HUD shows (R14).
struct Live {
    generation: u64,
    task: tokio::task::AbortHandle,
    /// Live commands sent to the running loop (quality, view-only, clipboard, refresh, screenshot).
    commands: mpsc::Sender<SessionCommand>,
    /// R14: the measurements `vnc_stats` answers.
    stats: Arc<Stats>,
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
        slots.insert(id.to_string(), Slot::Connecting { generation, cancel });
        Ok(Attempt {
            generation,
            cancel: cancelled,
        })
    }

    /// Turns `generation`'s connecting slot into a live one; `quality` is how `vnc_set_quality`
    /// reaches the running loop (R9) and `stats` what `vnc_stats` answers (R14). False when the tab
    /// was closed meanwhile, or the slot already belongs to a newer attempt: the caller then drops
    /// the session.
    pub fn publish(
        &self,
        id: &str,
        generation: u64,
        task: tokio::task::AbortHandle,
        commands: mpsc::Sender<SessionCommand>,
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
                    commands,
                    stats,
                };
                slots.insert(id.to_string(), Slot::Live(live));
                true
            }
            _ => false,
        }
    }

    /// Sends one [`SessionCommand`] to a live session without blocking.
    fn send_command(&self, id: &str, cmd: SessionCommand) -> bool {
        match self.lock().get(id) {
            Some(Slot::Live(live)) => live.commands.try_send(cmd).is_ok(),
            _ => false,
        }
    }

    /// R9: asks the live session of `id` for another quality. False when it is not live, or the
    /// session is not taking requests yet (its queue is bounded and never waited on here).
    pub fn set_quality(&self, id: &str, mode: quality::Mode) -> bool {
        self.send_command(id, SessionCommand::Quality(mode))
    }

    /// R13: toggles view-only mode on a live session without reconnecting.
    pub fn set_view_only(&self, id: &str, view_only: bool) -> bool {
        self.send_command(id, SessionCommand::ViewOnly(view_only))
    }

    /// R12: toggles clipboard sharing on a live session without reconnecting.
    pub fn set_clipboard(&self, id: &str, enabled: bool) -> bool {
        self.send_command(id, SessionCommand::Clipboard(enabled))
    }

    /// R14b: asks the live session to send a non-incremental `FramebufferUpdateRequest`.
    pub fn refresh(&self, id: &str) -> bool {
        self.send_command(id, SessionCommand::Refresh)
    }

    /// R14b: requests a shadow framebuffer snapshot from the live session.
    pub fn screenshot(&self, id: &str) -> Option<oneshot::Receiver<Option<Screenshot>>> {
        let (tx, rx) = oneshot::channel();
        self.send_command(id, SessionCommand::Screenshot(tx))
            .then_some(rx)
    }

    /// R14: what the live session of `id` reports for the status HUD; `None` when it is not live.
    pub fn stats(&self, id: &str) -> Option<Arc<Stats>> {
        match self.lock().get(id) {
            Some(Slot::Live(live)) => Some(live.stats.clone()),
            _ => None,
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
