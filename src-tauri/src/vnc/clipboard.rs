//! R12 & §9: VNC shared clipboard — Extended Clipboard (UTF-8, delayed rendering) and classic
//! Latin-1 fallback, with focus gating, echo-loop suppression, and bounded decompression.
//!
//! **Privacy & security (§9):**
//! - Remote → local text is applied ONLY while the pane is focused or within [`FOCUS_GRACE`] (1 s)
//!   of losing focus.
//! - Local → remote text is checked and announced on focus and on change while focused, NEVER while
//!   unfocused.
//! - When clipboard sharing is disabled OR the session is view-only, neither direction runs and the
//!   OS clipboard is never read or written. Incoming `ServerCutText` messages are still validated for
//!   framing and §9 bounds before being discarded.
//! - Clipboard text is NEVER logged, NEVER stored in error values, and NEVER printed by `Debug`.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash as _, Hasher as _};
use std::io::{ErrorKind, Read as _, Write as _};
use std::time::{Duration, Instant};

use flate2::Compression;
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;

use super::VncError;

/// Extended Clipboard format flag: UTF-8 text (bit 0).
pub const FLAG_TEXT: u32 = 1 << 0;
/// Extended Clipboard action flag: advertise capabilities (bit 24).
pub const FLAG_CAPS: u32 = 1 << 24;
/// Extended Clipboard action flag: request clipboard data (bit 25).
pub const FLAG_REQUEST: u32 = 1 << 25;
/// Extended Clipboard action flag: query available formats (bit 26).
pub const FLAG_PEEK: u32 = 1 << 26;
/// Extended Clipboard action flag: notify peer that clipboard changed (bit 27).
pub const FLAG_NOTIFY: u32 = 1 << 27;
/// Extended Clipboard action flag: deliver clipboard data (bit 28).
pub const FLAG_PROVIDE: u32 = 1 << 28;

/// Capabilities advertised by PlexusTerm: UTF-8 text with delayed rendering (`unsolicited size = 0`).
pub const CLIENT_CAPS_FLAGS: u32 =
    FLAG_TEXT | FLAG_CAPS | FLAG_REQUEST | FLAG_NOTIFY | FLAG_PROVIDE;

/// RFB `ClientCutText` message type (RFC 6143 §7.5.6).
pub const MESSAGE_CLIENT_CUT_TEXT: u8 = 6;

/// Maximum text length in bytes either way (§9: 16 MiB).
pub const MAX_TEXT_BYTES: usize = 16 * 1024 * 1024;
/// Maximum wire payload for an Extended Clipboard `ServerCutText` message (16 MiB + 64 B header).
pub const MAX_EXTENDED_PAYLOAD: u32 = (MAX_TEXT_BYTES as u32) + 64;
/// Maximum decompressed size for an Extended Clipboard `PROVIDE` stream (anti-bomb cap).
pub const MAX_DECOMPRESSED_BYTES: usize = MAX_TEXT_BYTES + 64;
/// Grace window after losing focus during which remote clipboard updates are still accepted (§9).
pub const FOCUS_GRACE: Duration = Duration::from_secs(1);
/// Window during which text received from the remote is suppressed from echoing back.
pub const LOOP_WINDOW: Duration = Duration::from_secs(2);
/// Default poll period for local clipboard changes while the pane is focused.
pub const POLL_INTERVAL: Duration = Duration::from_millis(500);
/// Chunk size used for bounded streaming inflation.
const INFLATE_CHUNK: usize = 8 * 1024;

/// OS clipboard abstraction: [`AppClipboard`] in production, a fake in tests.
pub trait ClipboardBackend: Send + Sync {
    /// Reads plain text from the OS clipboard, if any.
    fn read_text(&self) -> Option<String>;
    /// Writes plain text to the OS clipboard; returns `false` if the OS refused it.
    fn write_text(&self, text: &str) -> bool;
}

/// Production OS clipboard backed by `tauri-plugin-clipboard-manager`.
pub struct AppClipboard {
    app: tauri::AppHandle,
}

impl AppClipboard {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
}

/// §9: never prints clipboard contents.
impl std::fmt::Debug for AppClipboard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppClipboard").finish_non_exhaustive()
    }
}

impl ClipboardBackend for AppClipboard {
    fn read_text(&self) -> Option<String> {
        use tauri_plugin_clipboard_manager::ClipboardExt as _;
        self.app.clipboard().read_text().ok()
    }

    fn write_text(&self, text: &str) -> bool {
        use tauri_plugin_clipboard_manager::ClipboardExt as _;
        self.app.clipboard().write_text(text).is_ok()
    }
}

/// Digest of normalized text for change detection and loop suppression (never retains raw text).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TextDigest {
    hash: u64,
    len: usize,
}

impl TextDigest {
    fn of(text: &str) -> Self {
        let mut hasher = DefaultHasher::new();
        text.hash(&mut hasher);
        Self {
            hash: hasher.finish(),
            len: text.len(),
        }
    }
}

/// Snapshot of clipboard status reported in `vnc_stats`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClipboardSnapshot {
    pub enabled: bool,
    pub extended: bool,
    pub available: bool,
    pub latin1_replaced: bool,
}

/// Action the session loop should take after handling a `ServerCutText` message.
pub enum ServerCutAction {
    /// Nothing to send or apply (discarded or handled internally).
    None,
    /// Write these `ClientCutText` bytes to the wire (e.g. `CAPS` reply or `REQUEST`).
    Send(Vec<u8>),
    /// Apply this decoded UTF-8 text to the local OS clipboard.
    ApplyLocal(String),
    /// Server sent `REQUEST(TEXT)`: read the local OS clipboard and send `PROVIDE`.
    ServeLocalText,
    /// Server sent `PEEK`: reply with `NOTIFY`.
    Peek,
}

/// §9: never prints clipboard text or payload bytes.
impl std::fmt::Debug for ServerCutAction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::None => f.write_str("None"),
            Self::Send(bytes) => f
                .debug_struct("Send")
                .field("bytes", &bytes.len())
                .finish_non_exhaustive(),
            Self::ApplyLocal(text) => f
                .debug_struct("ApplyLocal")
                .field("bytes", &text.len())
                .finish_non_exhaustive(),
            Self::ServeLocalText => f.write_str("ServeLocalText"),
            Self::Peek => f.write_str("Peek"),
        }
    }
}

/// Pure clipboard state machine for a live VNC session (no I/O, no stored clipboard text).
pub struct ClipboardState {
    enabled: bool,
    view_only: bool,
    available: bool,
    extended: bool,
    server_caps: u32,
    latin1_replaced: bool,
    focused: bool,
    lost_focus_at: Option<Instant>,
    last_local: Option<TextDigest>,
    last_remote: Option<(TextDigest, Instant)>,
}

/// §9: prints only shape/flags, never clipboard text.
impl std::fmt::Debug for ClipboardState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClipboardState")
            .field("enabled", &self.enabled)
            .field("view_only", &self.view_only)
            .field("available", &self.available)
            .field("extended", &self.extended)
            .field("focused", &self.focused)
            .field("latin1_replaced", &self.latin1_replaced)
            .finish_non_exhaustive()
    }
}

impl ClipboardState {
    pub fn new(enabled: bool, view_only: bool) -> Self {
        Self {
            enabled,
            view_only,
            available: true,
            extended: false,
            server_caps: 0,
            latin1_replaced: false,
            focused: false,
            lost_focus_at: None,
            last_local: None,
            last_remote: None,
        }
    }

    pub fn snapshot(&self) -> ClipboardSnapshot {
        ClipboardSnapshot {
            enabled: self.enabled,
            extended: self.extended,
            available: self.available,
            latin1_replaced: self.latin1_replaced,
        }
    }

    /// Whether remote → local text may be accepted at `now` (§9: focused or within 1 s of blur).
    pub fn can_receive_remote(&self, now: Instant) -> bool {
        if !self.enabled || self.view_only || !self.available {
            return false;
        }
        self.focused
            || self
                .lost_focus_at
                .is_some_and(|at| now.saturating_duration_since(at) <= FOCUS_GRACE)
    }

    /// Whether local → remote clipboard polling/sending is allowed right now (§9: focused only).
    pub fn can_send_local(&self) -> bool {
        self.enabled && !self.view_only && self.available && self.focused
    }

    /// Updates focus state; returns `true` when transitioning into focused while sending is allowed.
    pub fn set_focus(&mut self, focused: bool, now: Instant) -> bool {
        if self.focused == focused {
            return false;
        }
        self.focused = focused;
        if focused {
            self.lost_focus_at = None;
            self.can_send_local()
        } else {
            self.lost_focus_at = Some(now);
            false
        }
    }

    /// Toggles clipboard sharing on a live session without reconnecting.
    pub fn set_enabled(&mut self, enabled: bool) {
        self.enabled = enabled;
        if !enabled {
            self.last_local = None;
        }
    }

    /// Updates live view-only state; view-only disables both clipboard directions.
    pub fn set_view_only(&mut self, view_only: bool) {
        self.view_only = view_only;
        if view_only {
            self.last_local = None;
        }
    }

    /// Updates server-reported clipboard availability (`-318` pseudo-encoding).
    pub fn set_available(&mut self, available: bool) {
        self.available = available;
    }

    /// Handles an incoming `ServerCutText` payload (already bounded before allocation).
    pub fn handle_server_cut_text(
        &mut self,
        extended: bool,
        payload: &[u8],
        now: Instant,
    ) -> Result<ServerCutAction, VncError> {
        if !extended {
            if !self.can_receive_remote(now) {
                return Ok(ServerCutAction::None);
            }
            let text = decode_latin1(payload);
            self.record_remote(&text, now);
            return Ok(ServerCutAction::ApplyLocal(text));
        }

        if payload.len() < 4 {
            return Err(clipboard_protocol_err());
        }
        let flags = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
        let body = &payload[4..];

        // 1. CAPS: always negotiate even if clipboard is currently off/view-only, so toggling it
        //    on later mid-session uses Extended Clipboard without reconnecting.
        if flags & FLAG_CAPS != 0 {
            self.extended = true;
            self.server_caps = flags;
            return Ok(ServerCutAction::Send(client_caps_message()));
        }

        // 2. NOTIFY: delayed rendering — request TEXT only if we are allowed to receive it.
        if flags & FLAG_NOTIFY != 0 {
            if (flags & FLAG_TEXT != 0) && self.can_receive_remote(now) {
                return Ok(ServerCutAction::Send(client_request_text_message()));
            }
            return Ok(ServerCutAction::None);
        }

        // 3. PROVIDE: ALWAYS stream-inflate and validate bounds (§9 anti-bomb) even if discarded.
        if flags & FLAG_PROVIDE != 0 {
            if flags & FLAG_TEXT == 0 {
                return Ok(ServerCutAction::None);
            }
            // An empty `TEXT` body carries no stream at all: the server's selection went away
            // between `NOTIFY` and `REQUEST`. That is not a protocol failure, just nothing to apply.
            if body.is_empty() {
                return Ok(ServerCutAction::None);
            }
            let text = decode_extended_provide_text(body)?;
            if !self.can_receive_remote(now) {
                return Ok(ServerCutAction::None);
            }
            self.record_remote(&text, now);
            return Ok(ServerCutAction::ApplyLocal(text));
        }

        // 4. REQUEST: serve local text only when focused, enabled, available, and not view-only (§9).
        if flags & FLAG_REQUEST != 0 {
            if (flags & FLAG_TEXT != 0) && self.can_send_local() {
                return Ok(ServerCutAction::ServeLocalText);
            }
            return Ok(ServerCutAction::None);
        }

        // 5. PEEK: reply with NOTIFY indicating whether we have text.
        if flags & FLAG_PEEK != 0 {
            return Ok(ServerCutAction::Peek);
        }

        Ok(ServerCutAction::None)
    }

    /// Processes text read from the local OS clipboard while focused. Returns the `ClientCutText`
    /// bytes to send if the text changed and is not an echo of a recent remote copy.
    pub fn on_local_text(&mut self, text: &str, now: Instant) -> Option<Vec<u8>> {
        if !self.can_send_local() {
            return None;
        }
        let normalized = normalize_lf(text);
        let digest = TextDigest::of(&normalized);
        if self.last_local == Some(digest) {
            return None;
        }
        self.last_local = Some(digest);
        if let Some((remote_digest, at)) = self.last_remote
            && remote_digest == digest
            && now.saturating_duration_since(at) <= LOOP_WINDOW
        {
            return None;
        }
        if normalized.is_empty() {
            return None;
        }
        if self.extended {
            Some(client_notify_text_message(true))
        } else {
            let (msg, replaced) = client_classic_cut_text(&normalized)?;
            if replaced {
                self.latin1_replaced = true;
            }
            Some(msg)
        }
    }

    fn record_remote(&mut self, text: &str, now: Instant) {
        let digest = TextDigest::of(text);
        self.last_remote = Some((digest, now));
        self.last_local = Some(digest);
    }
}

fn clipboard_protocol_err() -> VncError {
    VncError::Protocol {
        stage: "clipboard".to_string(),
    }
}

fn normalize_lf(text: &str) -> String {
    text.replace("\r\n", "\n")
}

/// Builds an Extended Clipboard `ClientCutText` message with negative length encoding.
fn extended_client_cut_text(flags: u32, extra: &[u8]) -> Option<Vec<u8>> {
    let payload_len = 4usize.checked_add(extra.len())?;
    if payload_len > MAX_EXTENDED_PAYLOAD as usize {
        return None;
    }
    let neg_len = -(i32::try_from(payload_len).ok()?);
    let mut msg = Vec::with_capacity(8 + payload_len);
    msg.extend_from_slice(&[MESSAGE_CLIENT_CUT_TEXT, 0, 0, 0]);
    msg.extend_from_slice(&neg_len.to_be_bytes());
    msg.extend_from_slice(&flags.to_be_bytes());
    msg.extend_from_slice(extra);
    Some(msg)
}

/// Client `CAPS`: advertises `TEXT | CAPS | REQUEST | NOTIFY | PROVIDE` with unsolicited size `0`
/// (delayed rendering: server notifies, client requests data on demand).
pub fn client_caps_message() -> Vec<u8> {
    extended_client_cut_text(CLIENT_CAPS_FLAGS, &0u32.to_be_bytes())
        .expect("CAPS message is always 8 bytes")
}

/// Client `REQUEST` for UTF-8 `TEXT`.
pub fn client_request_text_message() -> Vec<u8> {
    extended_client_cut_text(FLAG_TEXT | FLAG_REQUEST, &[])
        .expect("REQUEST message is always 4 bytes")
}

/// Client `NOTIFY` advertising whether UTF-8 `TEXT` is available locally.
pub fn client_notify_text_message(has_text: bool) -> Vec<u8> {
    let flags = if has_text {
        FLAG_TEXT | FLAG_NOTIFY
    } else {
        FLAG_NOTIFY
    };
    extended_client_cut_text(flags, &[]).expect("NOTIFY message is always 4 bytes")
}

/// Client `PROVIDE` with no formats (used when local clipboard is empty or refused on `REQUEST`).
pub fn client_provide_empty_message() -> Vec<u8> {
    extended_client_cut_text(FLAG_PROVIDE, &[]).expect("empty PROVIDE is always 4 bytes")
}

/// Encodes local UTF-8 text as an Extended Clipboard `PROVIDE` message:
/// LF → CRLF + trailing NUL, `[u32 BE len][bytes]`, zlib-compressed, capped at 16 MiB.
pub fn client_provide_text_message(text: &str) -> Option<Vec<u8>> {
    let lf = normalize_lf(text);
    let mut crlf = lf.replace('\n', "\r\n");
    crlf.push('\0');
    let bytes = crlf.as_bytes();
    if bytes.len() > MAX_TEXT_BYTES {
        return None;
    }
    let len = u32::try_from(bytes.len()).ok()?;
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(&len.to_be_bytes()).ok()?;
    encoder.write_all(bytes).ok()?;
    let compressed = encoder.finish().ok()?;
    extended_client_cut_text(FLAG_TEXT | FLAG_PROVIDE, &compressed)
}

/// Encodes local UTF-8 text as a classic Latin-1 `ClientCutText` message.
/// Normalizes CRLF → LF; characters > U+00FF are replaced with `'?'` and reported via the bool.
pub fn client_classic_cut_text(text: &str) -> Option<(Vec<u8>, bool)> {
    let lf = normalize_lf(text);
    let mut latin1 = Vec::with_capacity(lf.len());
    let mut replaced = false;
    for ch in lf.chars() {
        let code = ch as u32;
        if code <= 0xFF {
            latin1.push(code as u8);
        } else {
            latin1.push(b'?');
            replaced = true;
        }
    }
    if latin1.len() > MAX_TEXT_BYTES {
        return None;
    }
    let len = u32::try_from(latin1.len()).ok()?;
    let mut msg = Vec::with_capacity(8 + latin1.len());
    msg.extend_from_slice(&[MESSAGE_CLIENT_CUT_TEXT, 0, 0, 0]);
    msg.extend_from_slice(&len.to_be_bytes());
    msg.extend_from_slice(&latin1);
    Some((msg, replaced))
}

/// Decodes classic ISO-8859-1 bytes to UTF-8 with CRLF → LF normalization.
pub fn decode_latin1(bytes: &[u8]) -> String {
    let text: String = bytes.iter().map(|&b| char::from(b)).collect();
    normalize_lf(&text)
}

/// Stream-inflates zlib `compressed` bytes with a hard `cap` on decompressed output (§9 anti-bomb).
///
/// TigerVNC ends an Extended Clipboard `PROVIDE` stream with `ZlibOutStream::flush()`, i.e.
/// `Z_SYNC_FLUSH`: there is no final block and no Adler-32 trailer, so once the last byte is
/// decompressed the decoder reports end-of-input rather than a clean stream end. That end-of-input
/// is how such a stream ends normally, so every byte already decompressed is returned; a corrupt
/// stream still fails, and the `cap` is enforced whatever the stream claims.
pub fn inflate_bounded(compressed: &[u8], cap: usize) -> Result<Vec<u8>, VncError> {
    let mut decoder = ZlibDecoder::new(compressed);
    let mut out = Vec::new();
    let mut chunk = [0u8; INFLATE_CHUNK];
    loop {
        match decoder.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if out.len().saturating_add(n) > cap {
                    return Err(clipboard_protocol_err());
                }
                out.extend_from_slice(&chunk[..n]);
            }
            // `Z_SYNC_FLUSH` leaves no `Z_FINISH` block behind, so the stream runs out of input.
            Err(err) if err.kind() == ErrorKind::UnexpectedEof => break,
            Err(_) => return Err(clipboard_protocol_err()),
        }
    }
    Ok(out)
}

/// Decodes an Extended Clipboard `PROVIDE(TEXT)` zlib payload into normalized UTF-8 text.
pub fn decode_extended_provide_text(compressed: &[u8]) -> Result<String, VncError> {
    let raw = inflate_bounded(compressed, MAX_DECOMPRESSED_BYTES)?;
    if raw.len() < 4 {
        return Err(clipboard_protocol_err());
    }
    let text_len = u32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize;
    if text_len > MAX_TEXT_BYTES || raw.len() < 4usize.saturating_add(text_len) {
        return Err(clipboard_protocol_err());
    }
    let slice = &raw[4..4 + text_len];
    let trimmed = match slice.iter().rposition(|&b| b != 0) {
        Some(last) => &slice[..=last],
        None => &[],
    };
    let text = String::from_utf8_lossy(trimmed);
    Ok(normalize_lf(&text))
}
