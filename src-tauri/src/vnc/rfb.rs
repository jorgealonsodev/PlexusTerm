//! The RFB protocol, as `docs/vnc-prd.md` V2 needs it: the version handshake, security negotiation
//! (`None` and VNC Authentication), the initialisation phase, the client messages a session sends
//! and the server messages it reads.
//!
//! # What a session sends
//!
//! - `SetPixelFormat`, immediately after `ServerInit`: 32 bits per pixel, depth 24, little-endian,
//!   true colour with maxima 255 and shifts 16/8/0. Every pixel is then four bytes on the wire in
//!   **BGRA** order, which is exactly what [`crate::rdp::frames`] carries, so no conversion happens
//!   anywhere (P1).
//! - `SetEncodings`, in order of preference: Open H.264 (50, [`super::h264`], R9a) only when the tab
//!   said it decodes H.264 (`vnc_connect`'s `h264`), then `Tight` (7, [`super::tight`]), `ZRLE` (16,
//!   [`super::zrle`]), `Hextile` (5, [`super::hextile`]), `CopyRect` (1), `Raw` (0), the
//!   `DesktopSize` pseudo-encoding (−223) and `ExtendedDesktopSize` (−308, R10), then the Tight
//!   hints of the session's quality ([`Encodings`], [`super::quality`]): the JPEG quality level
//!   (−32..=−23), the fine-grained quality (−512..=−412) and the subsampling level (−768..=−766),
//!   all three only while JPEG is on, and the compression level (−256..=−247). Tight leads so a
//!   server never falls back to `Raw` while it can compress; `CopyRect` stays ahead of `Raw` as in
//!   V2. Then the cursor pseudo-encodings in R8's order, Cursor With Alpha (−314), Cursor (−239)
//!   and XCursor (−240) ([`super::cursor`]), and R7's Continuous Updates (−313) and Fence (−312).
//!   Then R11's input extensions (V4, [`super::input`]): QEMU Extended Key Event (−258), QEMU
//!   Pointer Motion Change (−257), QEMU LED State (−261) and ExtendedMouseButtons (−316), after
//!   every earlier entry, as R9 orders them.
//! - `PointerEvent` (5), `KeyEvent` (4) and QEMU Extended Key Event (255/0), from the tab's input
//!   ([`super::input`]). They go through the [`Wire`]'s input outbox: written at once without
//!   waiting, and queued (moves coalesced) only while the socket does not take them. Every other
//!   write first waits for that queue to drain, so no message is ever interleaved with another.
//! - `EnableContinuousUpdates` (150) for the whole framebuffer, once the server confirmed both
//!   Continuous Updates and Fence (R7, [`super::session`]), and again after a `DesktopSize` change.
//! - `Fence` (248): the answer to a server fence with the Request bit ([`fence_reply_flags`]).
//! - `FramebufferUpdateRequest`, non-incremental first (the whole desktop) and incremental from then
//!   on. The next one goes out as soon as an update **starts** (R7), so the server is never waiting
//!   for the client while the client decodes.
//! - `SetDesktopSize` (251, R10), only once the server has announced `ExtendedDesktopSize`: the
//!   pane's size as one screen covering the whole framebuffer, keeping the first screen's id and
//!   flags so the server recognises its own layout.
//!
//! # Server messages
//!
//! `FramebufferUpdate` (rectangles are applied to the shadow framebuffer in the order they arrive,
//! through the session's decoders, [`super::decode`]: Tight's four persistent zlib streams and its
//! JPEGs on the pool, ZRLE's one, and Hextile; cursor
//! rectangles become the update's cursor shape, [`super::cursor`]; the input extensions' pseudo-rectangles
//! become the update's [`super::input::ServerInput`]; an `ExtendedDesktopSize` pseudo-rectangle
//! becomes the update's [`Layout`], R10), `EndOfContinuousUpdates` (150),
//! `Fence` (248, a payload of at most [`MAX_FENCE_PAYLOAD`] bytes), and `SetColourMapEntries`, `Bell` and `ServerCutText`, which are skipped safely: their bodies are
//! read (or discarded in bounded chunks) so the stream stays in step, and their length is checked
//! before anything is allocated (§9).
//!
//! # Bound checks (§9)
//!
//! Untrusted server data is never trusted: a framebuffer side past [`crate::rdp::frames::MAX_SIDE`],
//! a rectangle that is empty or reaches outside the framebuffer, a rectangle count past
//! [`MAX_RECTS_PER_UPDATE`], a desktop name past [`MAX_DESKTOP_NAME`], a security failure reason past
//! [`MAX_SECURITY_REASON`], cut text past [`MAX_CUT_TEXT`] or an encoding that was not requested all
//! end the session with a typed error. No rectangle is buffered before its bounds are checked, so
//! none of them can allocate anything.
//!
//! # Clear text (§9, R5b)
//!
//! Both security types this module speaks are clear text, so [`cleartext_allowed`] decides, from the
//! **socket peer address** (`RemoteAddr` after DNS, never the host name), whether a session may run:
//! private and loopback peers always, any other only when the session's `security` is explicitly
//! `none`.

use std::net::{IpAddr, Ipv4Addr};

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::rdp::frames::{self, Rect};

use super::VncError;
use super::input::{Out, Outbox, ServerInput};
use zeroize::Zeroize;

/// The version a 3.8 client announces.
pub const PROTOCOL_VERSION_3_8: &[u8; 12] = b"RFB 003.008\n";
/// A 3.7 server's answer.
pub const PROTOCOL_VERSION_3_7: &[u8; 12] = b"RFB 003.007\n";
/// A 3.3 server's answer (RFC 6143 §7.1: the client answers with the version it will speak).
pub const PROTOCOL_VERSION_3_3: &[u8; 12] = b"RFB 003.003\n";

/// Security type 1: no authentication (RFC 6143 §7.1.2).
pub const SECURITY_NONE: u8 = 1;
/// Security type 2: VNC Authentication, the DES challenge (RFC 6143 §7.2.2).
pub const SECURITY_VNC_AUTH: u8 = 2;

/// Encoding 0: uncompressed pixels in the current pixel format.
pub const ENCODING_RAW: i32 = 0;
/// Encoding 1: a copy of pixels already on the screen.
pub const ENCODING_COPY_RECT: i32 = 1;
/// Pseudo-encoding −223: the server resized the framebuffer.
pub const ENCODING_DESKTOP_SIZE: i32 = -223;
/// Pseudo-encoding −308: the server's screen layout, which the client may change with
/// `SetDesktopSize` (R10).
pub const ENCODING_EXTENDED_DESKTOP_SIZE: i32 = -308;
/// Pseudo-encoding −307: the server's desktop name changed (R13, §9).
pub const ENCODING_DESKTOP_NAME: i32 = -307;
/// Pseudo-encoding −512: the fine-grained JPEG quality level 0; −412 is quality 100 (R9).
pub const ENCODING_FINE_GRAINED_QUALITY_0: i32 = -512;
/// Pseudo-encoding −768: no chrominance subsampling (R9's 1X).
pub const ENCODING_SUBSAMPLING_1X: i32 = -768;
/// Pseudo-encoding −767: 4X chrominance subsampling (R9).
pub const ENCODING_SUBSAMPLING_4X: i32 = -767;
/// Pseudo-encoding −766: 2X chrominance subsampling (R9).
pub const ENCODING_SUBSAMPLING_2X: i32 = -766;
/// Client message 251: change the desktop's size and screen layout (R10).
pub const MESSAGE_SET_DESKTOP_SIZE: u8 = 251;
/// Encoding 7: Tight (fill, JPEG and zlib rectangles on four persistent streams), [`super::tight`].
pub const ENCODING_TIGHT: i32 = 7;
/// Encoding 5: Hextile, 16 × 16 tiles of a background with RRE subrectangles, [`super::hextile`].
pub const ENCODING_HEXTILE: i32 = 5;
/// Encoding 16: ZRLE, zlib-compressed tiles with palettes and run lengths, [`super::zrle`].
pub const ENCODING_ZRLE: i32 = 16;
/// Pseudo-encodings −32..=−23: the JPEG quality level 0..=9 a Tight server uses.
pub const ENCODING_JPEG_QUALITY_0: i32 = -32;
/// Pseudo-encodings −256..=−247: the compression level 0..=9 a Tight server uses.
pub const ENCODING_COMPRESS_LEVEL_0: i32 = -256;
/// Pseudo-encoding −314: the cursor shape as pre-multiplied RGBA (R8, [`super::cursor`]).
pub const ENCODING_CURSOR_WITH_ALPHA: i32 = -314;
/// Pseudo-encoding −239: the cursor shape in the pixel format, with a 1-bit mask (R8).
pub const ENCODING_CURSOR: i32 = -239;
/// Pseudo-encoding −240: a two-colour cursor shape with a 1-bit mask (R8).
pub const ENCODING_XCURSOR: i32 = -240;
/// Pseudo-encoding −313: the server may push updates without a request per frame (R7).
pub const ENCODING_CONTINUOUS_UPDATES: i32 = -313;
/// Pseudo-encoding −312: the client understands `Fence` messages (R7).
pub const ENCODING_FENCE: i32 = -312;
/// Pseudo-encoding −258: QEMU Extended Key Event; the server confirms it with an empty rectangle
/// (R11).
pub const ENCODING_QEMU_EXTENDED_KEY_EVENT: i32 = -258;
/// Pseudo-encoding −257: QEMU Pointer Motion Change; the rectangle's x is 1 for absolute and 0 for
/// relative movement (R11).
pub const ENCODING_QEMU_POINTER_MOTION_CHANGE: i32 = -257;
/// Pseudo-encoding −261: QEMU LED State; the rectangle carries one byte of lock states (R11).
pub const ENCODING_QEMU_LED_STATE: i32 = -261;
/// Pseudo-encoding −316: ExtendedMouseButtons; the server confirms it with an empty rectangle (R11).
pub const ENCODING_EXTENDED_MOUSE_BUTTONS: i32 = -316;
/// Pseudo-encoding −1063131698 (`0xc0a1e5ce`): Extended Clipboard (UTF-8, delayed rendering, R12).
pub const ENCODING_EXTENDED_CLIPBOARD: i32 = -1_063_131_698;
/// Pseudo-encoding −318: ClipboardAvailability; signals whether the server can exchange clipboard
/// data (R12).
pub const ENCODING_CLIPBOARD_AVAILABILITY: i32 = -318;

/// Server message 150: the server supports Continuous Updates, or has stopped sending them.
pub const MESSAGE_END_OF_CONTINUOUS_UPDATES: u8 = 150;
/// Client message 150: enables or disables Continuous Updates for an area.
pub const MESSAGE_ENABLE_CONTINUOUS_UPDATES: u8 = 150;
/// Server and client message 248: a fence.
pub const MESSAGE_FENCE: u8 = 248;
/// Fence flag: everything sent before the fence is handled before the fence is.
pub const FENCE_BLOCK_BEFORE: u32 = 0x0000_0001;
/// Fence flag: nothing sent after the fence is handled before the fence's reply is sent.
pub const FENCE_BLOCK_AFTER: u32 = 0x0000_0002;
/// Fence flag: the fence asks for a reply; a reply has it cleared.
pub const FENCE_REQUEST: u32 = 0x8000_0000;
/// The largest fence payload rfbproto allows; a server sending more ends the session (§9).
pub const MAX_FENCE_PAYLOAD: usize = 64;
/// How much chrominance a JPEG rectangle may lose (rfbproto's subsampling pseudo-encodings).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Subsampling {
    /// Every pixel's chrominance is sent (4:4:4): the sharpest text.
    #[default]
    X1,
    /// Every other pixel's (4:2:2), which R9's broadband level uses.
    X2,
    /// Every fourth pixel's (4:2:0), which R9's slow-link level uses.
    X4,
}

impl Subsampling {
    /// The pseudo-encoding that asks for it.
    pub fn pseudo_encoding(self) -> i32 {
        match self {
            Self::X1 => ENCODING_SUBSAMPLING_1X,
            Self::X2 => ENCODING_SUBSAMPLING_2X,
            Self::X4 => ENCODING_SUBSAMPLING_4X,
        }
    }
}

/// The Tight hints a session asks for ([`super::quality::Level::encodings`], R9). Levels are
/// clamped to their pseudo-encoding range, so a level past 9 asks for 9.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Encodings {
    /// The fine-grained JPEG quality, 0..=100 (sent as −512 + quality).
    pub fine: u8,
    /// The chrominance subsampling of a JPEG rectangle.
    pub subsampling: Subsampling,
    /// The JPEG quality level, 0..=9; `None` turns JPEG off, which is what makes the lossless
    /// refresh of R9 lossless (Tight only sends JPEG when the pseudo-encoding is announced).
    pub jpeg: Option<u8>,
    /// The compression level: 0 is the least server CPU, 9 the fewest bytes.
    pub compression: u8,
}

/// The largest desktop name a server may announce (§9).
pub const MAX_DESKTOP_NAME: usize = 1024;
/// The largest security failure reason a server may send; a longer one ends the session.
pub const MAX_SECURITY_REASON: usize = 1024;
/// The largest cut text this client skips: V9 implements the clipboard and bounds it the same way.
pub const MAX_CUT_TEXT: u32 = 16 * 1024 * 1024;
/// The rectangles one update may carry; a server sending more ends the session.
pub const MAX_RECTS_PER_UPDATE: u16 = 4096;
/// How many bytes the skips read at a time, so a long body costs no allocation.
const SKIP_CHUNK: usize = 64 * 1024;

/// The protocol version a session speaks, which decides the shape of the security phase.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Version {
    /// 3.3: the server names one security type, and always sends a `SecurityResult`.
    V3_3,
    /// 3.7: the server lists the types; `SecurityResult` only follows VNC Authentication.
    V3_7,
    /// 3.8: the list, a `SecurityResult` for every type, and a reason when it fails.
    V3_8,
}

impl Version {
    /// The version a server's `ProtocolVersion` announces, or `None` when it is not a version this
    /// client can speak (RFC 6143 §7.1: the lower of the two versions is used).
    pub fn from_word(word: &[u8]) -> Option<Self> {
        let word: &[u8; 12] = word.try_into().ok()?;
        if &word[0..4] != b"RFB " || word[7] != b'.' || word[11] != b'\n' {
            return None;
        }
        let major = decimal(&word[4..7])?;
        let minor = decimal(&word[8..11])?;
        // Only 3.x exists; 3.4–3.6 are answered with 3.3, as 3.3 servers expect.
        match major {
            3 => Some(match minor {
                0..=6 => Self::V3_3,
                7 => Self::V3_7,
                _ => Self::V3_8,
            }),
            _ => None,
        }
    }

    /// What the client answers.
    pub fn answer(&self) -> &'static [u8; 12] {
        match self {
            Self::V3_3 => PROTOCOL_VERSION_3_3,
            Self::V3_7 => PROTOCOL_VERSION_3_7,
            Self::V3_8 => PROTOCOL_VERSION_3_8,
        }
    }
}

/// Three ASCII digits.
fn decimal(bytes: &[u8]) -> Option<u32> {
    if bytes.len() != 3 || !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    Some(
        bytes
            .iter()
            .fold(0u32, |acc, byte| acc * 10 + u32::from(byte - b'0')),
    )
}

/// The pixel format every session asks for: 32 bits per pixel, depth 24, little-endian, true colour
/// with 8 bits per channel and blue in the lowest byte, which puts BGRA on the wire.
pub fn bgra32_pixel_format() -> [u8; 16] {
    let mut format = [0u8; 16];
    format[0] = 32; // bits per pixel
    format[1] = 24; // depth
    format[2] = 0; // big-endian flag: false
    format[3] = 1; // true-colour flag: true
    format[4..6].copy_from_slice(&255u16.to_be_bytes()); // red maximum
    format[6..8].copy_from_slice(&255u16.to_be_bytes()); // green maximum
    format[8..10].copy_from_slice(&255u16.to_be_bytes()); // blue maximum
    format[10] = 16; // red shift
    format[11] = 8; // green shift
    format[12] = 0; // blue shift
    format
}

/// What a session authenticated with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Security {
    /// Security type 1: nothing.
    None,
    /// Security type 2: the DES challenge.
    VncAuth,
    /// Security type 19, VeNCrypt, with the X.509 sub-type it settled on (R5): 260 `X509None`, 261
    /// `X509Vnc` or 262 `X509Plain`. Every one of them ran inside TLS.
    VenCrypt {
        /// The VeNCrypt sub-type the server accepted ([`super::vencrypt`]'s constants).
        subtype: u32,
    },
}

/// What the server announced in `ServerInit`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerInit {
    pub width: u16,
    pub height: u16,
    /// The server's name for the desktop, bounded and stripped of control characters.
    pub name: String,
}

/// A name for a security type this client does not speak, for R6's message.
pub fn security_name(kind: u8) -> String {
    let name = match kind {
        0 => "an invalid type",
        1 => "None",
        2 => "VNC Authentication",
        5 => "RSA-AES",
        6 => "RSA-AES (unencrypted)",
        13 => "RSA-AES (two-step)",
        16 => "Tight",
        18 => "TLS",
        19 => "VeNCrypt",
        20 => "SASL",
        21 => "MD5 hash",
        22 => "XVP",
        30 => "Apple Remote Desktop",
        129 => "RSA-AES 256",
        130 => "RSA-AES 256 (unencrypted)",
        133 => "RSA-AES 256 (two-step)",
        _ => return format!("type {kind}"),
    };
    name.to_string()
}

/// Whether a session may send RFB in clear text to `peer` (§9, R5b): private and loopback addresses
/// always, anything else only when the session's `security` is explicitly `none`.
///
/// The address is the one the socket reports after DNS, never the host name the user typed, so a
/// name that resolves differently later cannot move a session onto a public network. 100.64/10
/// (CGNAT, which carriers and Tailscale use) is not private: those reach a tunnel or an explicit
/// choice.
pub fn cleartext_allowed(peer: IpAddr, explicitly_allowed: bool) -> bool {
    explicitly_allowed || is_private_peer(peer)
}

/// Whether `peer` is in one of R5b's private ranges: 10/8, 172.16/12, 192.168/16, 127/8,
/// 169.254/16, `::1`, `fe80::/10` or `fc00::/7`. An IPv4-mapped IPv6 address is judged as the IPv4
/// address it is.
pub fn is_private_peer(peer: IpAddr) -> bool {
    match peer {
        IpAddr::V4(address) => private_v4(address),
        IpAddr::V6(address) => {
            if let Some(mapped) = address.to_ipv4_mapped() {
                return private_v4(mapped);
            }
            let first = address.segments()[0];
            address.is_loopback()
                || first & 0xffc0 == 0xfe80 // link-local fe80::/10
                || first & 0xfe00 == 0xfc00 // unique-local fc00::/7
        }
    }
}

/// The IPv4 ranges of R5b.
fn private_v4(address: Ipv4Addr) -> bool {
    address.is_loopback() || address.is_private() || address.is_link_local()
}

/// A stream an RFB session can run over: the TCP connection of a direct session, or the
/// `direct-tcpip` channel of an SSH tunnel (R5a). Neither the session nor TLS knows which one it is:
/// a VeNCrypt handshake runs inside the tunnel exactly as it does on TCP.
pub trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}

impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}

/// What the RFB stream runs over (R5, R5a): a stream — the TCP connection, or the SSH channel the
/// tunnel opened — or the TLS session a VeNCrypt X.509 sub-type negotiated on top of it. Nothing
/// above [`Wire`] knows which one it is; the TLS handshake and the pin check happen inside
/// [`super::vencrypt`], before any credential.
pub enum Transport {
    /// A plain stream: `None`, VNC Authentication, or a VeNCrypt sub-type that is not wrapped in TLS.
    Plain(Box<dyn Stream>),
    /// A stream inside the TLS session a VeNCrypt X.509 sub-type established (260, 261, 262).
    Tls(Box<tokio_rustls::client::TlsStream<Box<dyn Stream>>>),
}

impl Transport {
    /// Writes what the stream takes without waiting (R11): with TLS the plaintext is encrypted and
    /// handed on here, and only a TLS or SSH buffer that is full leaves it queued.
    fn try_write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        let mut context = std::task::Context::from_waker(std::task::Waker::noop());
        match AsyncWrite::poll_write(std::pin::Pin::new(self), &mut context, bytes) {
            std::task::Poll::Ready(result) => result,
            std::task::Poll::Pending => Err(std::io::ErrorKind::WouldBlock.into()),
        }
    }
}

impl AsyncRead for Transport {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(stream) => AsyncRead::poll_read(std::pin::Pin::new(&mut **stream), cx, buf),
            Self::Tls(tls) => AsyncRead::poll_read(std::pin::Pin::new(tls.as_mut()), cx, buf),
        }
    }
}

impl AsyncWrite for Transport {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Self::Plain(stream) => {
                AsyncWrite::poll_write(std::pin::Pin::new(&mut **stream), cx, buf)
            }
            Self::Tls(tls) => AsyncWrite::poll_write(std::pin::Pin::new(tls.as_mut()), cx, buf),
        }
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(stream) => AsyncWrite::poll_flush(std::pin::Pin::new(&mut **stream), cx),
            Self::Tls(tls) => AsyncWrite::poll_flush(std::pin::Pin::new(tls.as_mut()), cx),
        }
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(stream) => AsyncWrite::poll_shutdown(std::pin::Pin::new(&mut **stream), cx),
            Self::Tls(tls) => AsyncWrite::poll_shutdown(std::pin::Pin::new(tls.as_mut()), cx),
        }
    }
}

/// What the session's queued input waits on when the stream does not take it (R11).
///
/// A TCP socket (under TLS, the socket below it) can say when it may take more bytes. An SSH channel
/// cannot say so without borrowing the stream the RFB reader owns, so [`Wake::Channel`] never
/// resolves and the session's tick retries the queued input instead ([`super::session`]).
pub enum Wake {
    /// A second handle on the socket under the stream.
    Socket(TcpStream),
    /// The stream is an SSH channel (R5a): the session's tick retries what it did not take.
    Channel,
}

impl Wake {
    /// Resolves once the stream may take more bytes; [`Wake::Channel`] never does (see above).
    pub async fn ready(&mut self) -> std::io::Result<()> {
        match self {
            Self::Socket(stream) => stream.writable().await,
            Self::Channel => std::future::pending().await,
        }
    }
}

/// The session's stream, with every read and write the protocol needs. Reads are exact: nothing is
/// buffered between messages, so a message half read is never lost.
pub struct Wire {
    stream: Transport,
    /// The tab's input that the socket did not take yet (R11's back-pressure).
    input: Outbox,
    /// The bytes read from the server so far, so the session can measure the throughput of an
    /// update (R9: bytes ÷ the time the socket took).
    read: std::sync::atomic::AtomicU64,
}

impl Wire {
    pub fn new(stream: TcpStream) -> Self {
        Self::from_transport(Transport::Plain(Box::new(stream)))
    }

    /// A wire that speaks through `transport`, which is a TLS session once VeNCrypt has one.
    pub fn from_transport(transport: Transport) -> Self {
        Self {
            stream: transport,
            input: Outbox::default(),
            read: std::sync::atomic::AtomicU64::new(0),
        }
    }

    /// The transport itself, so the security phase can put TLS under it and hand it back.
    pub fn into_transport(self) -> Transport {
        self.stream
    }

    /// The bytes read from the server so far (R9's throughput measurement).
    pub fn bytes_read(&self) -> u64 {
        self.read.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Queues one input message and writes what waits without blocking (R11): with a socket that
    /// takes it, the message is on the wire before this returns. A backlog past
    /// [`super::input::MAX_QUEUED_INPUT`] ends the session.
    pub fn send_input(&mut self, out: Out) -> Result<(), VncError> {
        self.input.push(out).map_err(|_| VncError::Connection {
            reason: "timeout".to_string(),
        })?;
        self.flush_input_now()
    }

    /// Input waits for the socket.
    pub fn input_pending(&self) -> bool {
        !self.input.is_empty()
    }

    /// Writes what input waits, without blocking.
    pub fn flush_input_now(&mut self) -> Result<(), VncError> {
        let Self { stream, input, .. } = self;
        input
            .flush(|bytes| stream.try_write(bytes))
            .map_err(io_error)
    }

    /// Waits until every queued input byte is written, so the next message cannot interleave: a
    /// stream that is not ready (a full TLS buffer, an SSH channel whose window is closed) leaves its
    /// waker here, and the next write resumes from where this one stopped.
    async fn drain_input(&mut self) -> std::io::Result<()> {
        let Self { stream, input, .. } = self;
        std::future::poll_fn(|cx| {
            let written = input.flush(|bytes| {
                match AsyncWrite::poll_write(std::pin::Pin::new(&mut *stream), cx, bytes) {
                    std::task::Poll::Ready(result) => result,
                    std::task::Poll::Pending => Err(std::io::ErrorKind::WouldBlock.into()),
                }
            });
            match written {
                Err(err) => std::task::Poll::Ready(Err(err)),
                // Everything is written; or the write that would block left its waker with the
                // stream, which is what resolves this future.
                Ok(()) if input.is_empty() => std::task::Poll::Ready(Ok(())),
                Ok(()) => std::task::Poll::Pending,
            }
        })
        .await
    }

    /// The stream itself, wrapped so every byte a decoder reads is counted: a decoder reads a body
    /// whose length it learns as it goes (Tight, ZRLE, Hextile, a cursor shape), and the session's
    /// throughput measurement (R9) needs those bytes too.
    pub fn reader(&mut self) -> Reader<'_> {
        Reader {
            stream: &mut self.stream,
            read: &self.read,
        }
    }

    pub async fn read_into(&mut self, buf: &mut [u8]) -> std::io::Result<()> {
        self.stream.read_exact(buf).await?;
        self.count(buf.len());
        Ok(())
    }

    /// One byte, on its own: the read a session abandons when the tab speaks first (or the socket
    /// can take queued input). Exactly one byte is asked for, so dropping it can lose nothing: a
    /// read either fills it or does not, and filling it completes the future.
    pub async fn read_byte(&mut self) -> std::io::Result<u8> {
        let mut byte = [0u8; 1];
        self.read_into(&mut byte).await?;
        Ok(byte[0])
    }

    /// Adds `bytes` to the read counter, saturating at its end rather than wrapping.
    fn count(&self, bytes: usize) {
        let bytes = u64::try_from(bytes).unwrap_or(u64::MAX);
        let _ = self.read.fetch_update(
            std::sync::atomic::Ordering::Relaxed,
            std::sync::atomic::Ordering::Relaxed,
            |total| Some(total.saturating_add(bytes)),
        );
    }

    /// Writes one whole message, after any input still queued.
    pub async fn write(&mut self, bytes: &[u8]) -> std::io::Result<()> {
        self.drain_input().await?;
        self.stream.write_all(bytes).await
    }

    /// Discards `length` bytes in bounded chunks, so a long body costs nothing.
    pub async fn skip(&mut self, length: usize) -> std::io::Result<()> {
        let mut chunk = vec![0u8; length.min(SKIP_CHUNK)];
        let mut left = length;
        while left > 0 {
            let take = left.min(chunk.len());
            self.read_into(&mut chunk[..take]).await?;
            left -= take;
        }
        Ok(())
    }

    async fn read_u16(&mut self) -> Result<u16, VncError> {
        let mut bytes = [0u8; 2];
        self.read_into(&mut bytes).await.map_err(io_error)?;
        Ok(u16::from_be_bytes(bytes))
    }

    async fn read_u32(&mut self) -> Result<u32, VncError> {
        let mut bytes = [0u8; 4];
        self.read_into(&mut bytes).await.map_err(io_error)?;
        Ok(u32::from_be_bytes(bytes))
    }

    async fn read_i32(&mut self) -> Result<i32, VncError> {
        let mut bytes = [0u8; 4];
        self.read_into(&mut bytes).await.map_err(io_error)?;
        Ok(i32::from_be_bytes(bytes))
    }
}

/// A socket failure, typed: `closed` when the server ended the connection, `failed` otherwise. It
/// never carries the server's own error text.
pub fn io_error(err: std::io::Error) -> VncError {
    let reason = match err.kind() {
        std::io::ErrorKind::UnexpectedEof | std::io::ErrorKind::ConnectionReset => "closed",
        std::io::ErrorKind::ConnectionAborted => "aborted",
        std::io::ErrorKind::TimedOut => "timeout",
        _ => "failed",
    };
    VncError::Connection {
        reason: reason.to_string(),
    }
}

/// The server's stream as a decoder reads it, counting every byte for R9's throughput measurement.
pub struct Reader<'a> {
    stream: &'a mut Transport,
    read: &'a std::sync::atomic::AtomicU64,
}

impl tokio::io::AsyncRead for Reader<'_> {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let this = self.get_mut();
        let before = buf.filled().len();
        let polled = AsyncRead::poll_read(std::pin::Pin::new(&mut *this.stream), cx, buf);
        if let std::task::Poll::Ready(Ok(())) = &polled {
            let read = u64::try_from(buf.filled().len().saturating_sub(before)).unwrap_or(u64::MAX);
            let _ = this.read.fetch_update(
                std::sync::atomic::Ordering::Relaxed,
                std::sync::atomic::Ordering::Relaxed,
                |total| Some(total.saturating_add(read)),
            );
        }
        polled
    }
}

fn protocol(stage: &str) -> VncError {
    VncError::Protocol {
        stage: stage.to_string(),
    }
}

/// Reads the server's `ProtocolVersion` and answers with the version this client will speak
/// (RFC 6143 §7.1).
pub async fn read_protocol_version(wire: &mut Wire) -> Result<Version, VncError> {
    let mut word = [0u8; 12];
    wire.read_into(&mut word).await.map_err(io_error)?;
    let version = Version::from_word(&word).ok_or_else(|| protocol("version"))?;
    wire.write(version.answer()).await.map_err(io_error)?;
    Ok(version)
}

/// Reads the security types the server offers: one word on 3.3 (RFC 6143 §7.1.1), a counted list on
/// 3.7 and 3.8 (§7.1.2). A server that refuses the connection names no type and fails here.
pub async fn read_security_types(wire: &mut Wire, version: Version) -> Result<Vec<u8>, VncError> {
    match version {
        // 3.3 names one type with a word; the result always follows.
        Version::V3_3 => {
            let named = wire.read_u32().await?;
            if named == 0 {
                // The server refused the connection and says why; nothing of it is used.
                let _ = read_reason(wire).await;
                return Err(protocol("security"));
            }
            let kind = u8::try_from(named).map_err(|_| protocol("security"))?;
            Ok(vec![kind])
        }
        Version::V3_7 | Version::V3_8 => {
            let count = wire.read_byte().await.map_err(io_error)?;
            if count == 0 {
                let _ = read_reason(wire).await;
                return Err(protocol("security"));
            }
            let mut offered = vec![0u8; usize::from(count)];
            wire.read_into(&mut offered).await.map_err(io_error)?;
            Ok(offered)
        }
    }
}

/// Sends the type the session chose; a 3.3 server named it and takes no answer.
pub async fn select_security_type(
    wire: &mut Wire,
    version: Version,
    kind: u8,
) -> Result<(), VncError> {
    if version == Version::V3_3 {
        return Ok(());
    }
    wire.write(&[kind]).await.map_err(io_error)
}

/// Authenticates with one of the clear-text types: `None`, or VNC Authentication's DES challenge
/// (RFC 6143 §7.2.2) when the session has a password.
pub async fn authenticate_cleartext(
    wire: &mut Wire,
    version: Version,
    kind: u8,
    password: Option<&str>,
) -> Result<Security, VncError> {
    if kind == SECURITY_VNC_AUTH {
        let password = password.ok_or(VncError::PasswordRequired)?;
        let mut challenge = [0u8; 16];
        wire.read_into(&mut challenge).await.map_err(io_error)?;
        let mut response = super::des::vnc_auth_response(password, &challenge);
        wire.write(&response).await.map_err(io_error)?;
        // Neither the server's challenge nor the response outlives the answer: nothing of either is
        // logged, formatted or kept.
        challenge.zeroize();
        response.zeroize();
    }
    // 3.8 always sends a result; 3.3 always does; 3.7 only after VNC Authentication.
    if version != Version::V3_7 || kind == SECURITY_VNC_AUTH {
        read_security_result(wire, version == Version::V3_8).await?;
    }
    Ok(if kind == SECURITY_VNC_AUTH {
        Security::VncAuth
    } else {
        Security::None
    })
}

/// `ClientInit` (`shared`, R13) and the `ServerInit` that answers it.
pub async fn initialise(wire: &mut Wire, shared: bool) -> Result<ServerInit, VncError> {
    wire.write(&[u8::from(shared)]).await.map_err(io_error)?;
    read_server_init(wire).await
}

/// `SecurityResult`: 0 is success; anything else fails, with the server's bounded reason on 3.8.
pub async fn read_security_result(wire: &mut Wire, with_reason: bool) -> Result<(), VncError> {
    let status = wire.read_u32().await?;
    if status == 0 {
        return Ok(());
    }
    let reason = if with_reason {
        read_reason(wire).await.ok()
    } else {
        None
    };
    Err(VncError::AuthFailed { reason })
}

/// The reason string that follows a refused handshake, bounded and stripped of control characters.
async fn read_reason(wire: &mut Wire) -> Result<String, VncError> {
    let length = wire.read_u32().await?;
    let length = usize::try_from(length).map_err(|_| protocol("security"))?;
    if length > MAX_SECURITY_REASON {
        return Err(protocol("security"));
    }
    let mut bytes = vec![0u8; length];
    wire.read_into(&mut bytes).await.map_err(io_error)?;
    Ok(sanitize(&bytes))
}

/// Text from the server: UTF-8 (lossily), without control characters, trimmed, and never longer
/// than what the caller allowed.
fn sanitize(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes)
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .to_string()
}

/// `ServerInit`: the framebuffer's size, the server's pixel format (ignored: the client sends its
/// own straight after) and the desktop name.
async fn read_server_init(wire: &mut Wire) -> Result<ServerInit, VncError> {
    let width = wire.read_u16().await?;
    let height = wire.read_u16().await?;
    if width == 0 || height == 0 || width > frames::MAX_SIDE || height > frames::MAX_SIDE {
        return Err(protocol("serverInit"));
    }
    let mut format = [0u8; 16];
    wire.read_into(&mut format).await.map_err(io_error)?;
    let length = wire.read_u32().await?;
    let length = usize::try_from(length).map_err(|_| protocol("serverInit"))?;
    if length > MAX_DESKTOP_NAME {
        return Err(protocol("serverInit"));
    }
    let mut name = vec![0u8; length];
    wire.read_into(&mut name).await.map_err(io_error)?;
    Ok(ServerInit {
        width,
        height,
        name: sanitize(&name),
    })
}

/// The `SetPixelFormat` message every session starts with ([`bgra32_pixel_format`]).
pub fn set_pixel_format() -> [u8; 20] {
    let mut message = [0u8; 20];
    // message[0] is the type (0) and message[1..4] the padding, already zero.
    message[4..].copy_from_slice(&bgra32_pixel_format());
    message
}

/// The `SetEncodings` message: `Tight`, `ZRLE`, `Hextile`, `CopyRect`, `Raw`, `DesktopSize` and
/// `ExtendedDesktopSize`, in that order (R9, R10), then the Tight hints of `encodings` (the JPEG
/// quality level, the fine-grained quality and the subsampling level only while JPEG is on, and the
/// compression level), the cursor pseudo-encodings in R8's order (Cursor With Alpha, Cursor,
/// XCursor), R7's Continuous Updates and Fence, and R11's input extensions (QEMU Extended Key Event,
/// QEMU Pointer Motion Change, QEMU LED State, ExtendedMouseButtons).
pub fn set_encodings(encodings: &Encodings) -> Vec<u8> {
    set_encodings_with(encodings, false)
}

/// [`set_encodings`], led by Open H.264 (50, R9a) when `h264`: the tab said it decodes H.264
/// (`vnc_connect`'s `h264`). Without it the list is exactly [`set_encodings`]'s.
pub fn set_encodings_with(encodings: &Encodings, h264: bool) -> Vec<u8> {
    let mut list = Vec::with_capacity(24);
    if h264 {
        list.push(super::h264::ENCODING_OPEN_H264);
    }
    list.extend_from_slice(&[
        ENCODING_TIGHT,
        ENCODING_ZRLE,
        ENCODING_HEXTILE,
        ENCODING_COPY_RECT,
        ENCODING_RAW,
        ENCODING_DESKTOP_SIZE,
        ENCODING_EXTENDED_DESKTOP_SIZE,
        ENCODING_DESKTOP_NAME,
    ]);
    // R9: leaving the JPEG pseudo-encodings out is what turns JPEG off, so a lossless request lists
    // none of them.
    if let Some(jpeg) = encodings.jpeg {
        list.push(ENCODING_JPEG_QUALITY_0 + i32::from(jpeg.min(9)));
        list.push(ENCODING_FINE_GRAINED_QUALITY_0 + i32::from(encodings.fine.min(100)));
        list.push(encodings.subsampling.pseudo_encoding());
    }
    list.extend_from_slice(&[
        ENCODING_COMPRESS_LEVEL_0 + i32::from(encodings.compression.min(9)),
        ENCODING_CURSOR_WITH_ALPHA,
        ENCODING_CURSOR,
        ENCODING_XCURSOR,
        ENCODING_CONTINUOUS_UPDATES,
        ENCODING_FENCE,
        ENCODING_QEMU_EXTENDED_KEY_EVENT,
        ENCODING_QEMU_POINTER_MOTION_CHANGE,
        ENCODING_QEMU_LED_STATE,
        ENCODING_EXTENDED_MOUSE_BUTTONS,
        ENCODING_EXTENDED_CLIPBOARD,
        ENCODING_CLIPBOARD_AVAILABILITY,
    ]);
    let mut message = Vec::with_capacity(4 + list.len() * 4);
    message.push(2); // SetEncodings
    message.push(0); // padding
    let count = u16::try_from(list.len()).expect("at most twenty-four encodings");
    message.extend_from_slice(&count.to_be_bytes());
    for encoding in list {
        message.extend_from_slice(&encoding.to_be_bytes());
    }
    message
}

/// One screen of a server's layout (`ExtendedDesktopSize`'s `SCREEN`, R10).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Screen {
    pub id: u32,
    pub x: u16,
    pub y: u16,
    pub width: u16,
    pub height: u16,
    /// Unused by the protocol today; kept and echoed back unchanged (rfbproto).
    pub flags: u32,
}

/// The bytes of one `SCREEN` structure.
pub const SCREEN_LEN: usize = 16;
/// The most screens a layout may name: the count is one byte (rfbproto, §9's bounds).
pub const MAX_SCREENS: usize = 255;
/// `ExtendedDesktopSize` reason: the layout changed on the server, or a non-incremental request was
/// answered.
pub const REASON_SERVER: u16 = 0;
/// `ExtendedDesktopSize` reason: the client asked for this layout.
pub const REASON_CLIENT: u16 = 1;
/// `ExtendedDesktopSize` reason: another client asked for it.
pub const REASON_OTHER_CLIENT: u16 = 2;

/// The screen layout an `ExtendedDesktopSize` rectangle announced (R10).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layout {
    /// Why the layout changed ([`REASON_SERVER`], [`REASON_CLIENT`], [`REASON_OTHER_CLIENT`]).
    pub reason: u16,
    /// `0` when the change happened; anything else is the server's refusal (rfbproto's status).
    pub status: u16,
    /// The screens of the layout; a server may send none, which leaves the single-framebuffer
    /// model untouched.
    pub screens: Vec<Screen>,
}

impl Layout {
    /// Whether the layout the server announced is the one it has now, so the framebuffer resizes.
    /// A refusal (a status other than 0) leaves the picture alone.
    pub fn accepted(&self) -> bool {
        self.status == 0
    }

    /// The screen a client-initiated `SetDesktopSize` keeps: the first one's id and flags, so the
    /// server recognises the layout it already has.
    pub fn first(&self) -> Option<Screen> {
        self.screens.first().copied()
    }

    /// Why the layout changed, as a log line may carry it (code only, §9).
    pub fn reason_code(&self) -> &'static str {
        match self.reason {
            REASON_CLIENT => "client",
            REASON_OTHER_CLIENT => "otherClient",
            REASON_SERVER => "server",
            _ => "unknown",
        }
    }
}

/// Reads the body of an `ExtendedDesktopSize` pseudo-rectangle (`number-of-screens`, three padding
/// bytes and the screens); `rect`'s position carries the reason and the status. Bounded by
/// [`MAX_SCREENS`] before a screen is read (§9).
pub async fn read_layout(wire: &mut Wire, rect: Rect) -> Result<Layout, VncError> {
    let mut head = [0u8; 4];
    wire.read_into(&mut head).await.map_err(io_error)?;
    let count = usize::from(head[0]);
    if count > MAX_SCREENS {
        return Err(protocol("extendedDesktopSize"));
    }
    let mut screens = Vec::with_capacity(count);
    for _ in 0..count {
        let mut body = [0u8; SCREEN_LEN];
        wire.read_into(&mut body).await.map_err(io_error)?;
        let field = |at: usize| u16::from_be_bytes([body[at], body[at + 1]]);
        screens.push(Screen {
            id: u32::from_be_bytes([body[0], body[1], body[2], body[3]]),
            x: field(4),
            y: field(6),
            width: field(8),
            height: field(10),
            flags: u32::from_be_bytes([body[12], body[13], body[14], body[15]]),
        });
    }
    Ok(Layout {
        reason: rect.x,
        status: rect.y,
        screens,
    })
}

/// One `SetDesktopSize` (client message 251, R10): the framebuffer's new size and its screens.
/// Only a server that announced `ExtendedDesktopSize` may receive it.
pub fn set_desktop_size(width: u16, height: u16, screens: &[Screen]) -> Vec<u8> {
    let count = u8::try_from(screens.len().min(MAX_SCREENS)).unwrap_or(0);
    let mut message = Vec::with_capacity(8 + usize::from(count) * SCREEN_LEN);
    message.extend_from_slice(&[MESSAGE_SET_DESKTOP_SIZE, 0]);
    message.extend_from_slice(&width.to_be_bytes());
    message.extend_from_slice(&height.to_be_bytes());
    message.extend_from_slice(&[count, 0]);
    for screen in screens.iter().take(usize::from(count)) {
        message.extend_from_slice(&screen.id.to_be_bytes());
        message.extend_from_slice(&screen.x.to_be_bytes());
        message.extend_from_slice(&screen.y.to_be_bytes());
        message.extend_from_slice(&screen.width.to_be_bytes());
        message.extend_from_slice(&screen.height.to_be_bytes());
        message.extend_from_slice(&screen.flags.to_be_bytes());
    }
    message
}

/// One `FramebufferUpdateRequest` for `rect`.
pub fn update_request(incremental: bool, rect: Rect) -> [u8; 10] {
    let mut message = [0u8; 10];
    message[0] = 3; // FramebufferUpdateRequest
    message[1] = u8::from(incremental);
    message[2..4].copy_from_slice(&rect.x.to_be_bytes());
    message[4..6].copy_from_slice(&rect.y.to_be_bytes());
    message[6..8].copy_from_slice(&rect.width.to_be_bytes());
    message[8..10].copy_from_slice(&rect.height.to_be_bytes());
    message
}

/// One `EnableContinuousUpdates` (client message 150) for `rect`: `enable` turns them on (R7).
pub fn enable_continuous_updates(enable: bool, rect: Rect) -> [u8; 10] {
    let mut message = [0u8; 10];
    message[0] = MESSAGE_ENABLE_CONTINUOUS_UPDATES;
    message[1] = u8::from(enable);
    message[2..4].copy_from_slice(&rect.x.to_be_bytes());
    message[4..6].copy_from_slice(&rect.y.to_be_bytes());
    message[6..8].copy_from_slice(&rect.width.to_be_bytes());
    message[8..10].copy_from_slice(&rect.height.to_be_bytes());
    message
}

/// One client `Fence` (message 248) with `flags` and `payload` (at most [`MAX_FENCE_PAYLOAD`] bytes,
/// which the server's own fence guaranteed).
pub fn fence(flags: u32, payload: &[u8]) -> Vec<u8> {
    let length = payload.len().min(MAX_FENCE_PAYLOAD);
    let mut message = Vec::with_capacity(9 + length);
    message.extend_from_slice(&[MESSAGE_FENCE, 0, 0, 0]);
    message.extend_from_slice(&flags.to_be_bytes());
    message.push(u8::try_from(length).unwrap_or(0));
    message.extend_from_slice(&payload[..length]);
    message
}

/// The flags of the reply to a server fence that carries `flags` (with Request): the ones this
/// client honours, and Request cleared. Unknown bits are cleared, as rfbproto asks.
///
/// - **BlockBefore** is honoured: the reader handles messages strictly in order, so every earlier
///   rectangle is decoded and handed to the transport before the fence is even read (R7).
/// - **BlockAfter** is honoured: the reply is written before the next message is read.
/// - **SyncNext** (`0x4`) is cleared: it asks that the message after the fence be handled atomically with it,
///   which matters for a pixel-format change; this client sends none during a session yet (V6), so
///   it does not claim it (TigerVNC's viewer clears it in its replies too).
pub fn fence_reply_flags(flags: u32) -> u32 {
    flags & (FENCE_BLOCK_BEFORE | FENCE_BLOCK_AFTER)
}

/// A server message this client handles (§7.6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Message {
    /// `FramebufferUpdate` with this many rectangles: its rectangles are read next.
    Update { rectangles: u16 },
    /// `SetColourMapEntries`: skipped, `entries` colours follow.
    ColourMap { entries: u16 },
    /// `Bell`: nothing to do (V9 bounds it to one per second).
    Bell,
    /// `ServerCutText` (classic Latin-1 or Extended Clipboard when bit 31 of length was set).
    CutText { length: u32, extended: bool },
    /// `EndOfContinuousUpdates`: the server supports them (the first one), or stopped sending them.
    EndOfContinuousUpdates,
    /// `Fence`: its flags and its payload (`length` bytes of `payload`, at most
    /// [`MAX_FENCE_PAYLOAD`]).
    Fence {
        flags: u32,
        length: u8,
        payload: [u8; MAX_FENCE_PAYLOAD],
    },
}

impl Message {
    /// A fence's payload; empty for any other message.
    pub fn fence_payload(&self) -> &[u8] {
        match self {
            Self::Fence {
                length, payload, ..
            } => &payload[..usize::from(*length)],
            _ => &[],
        }
    }
}

/// Reads one server message, whose type byte the caller already read (so a session can answer the
/// tab while it waits, without losing a byte of the message that follows).
pub async fn read_message(wire: &mut Wire, kind: u8) -> Result<Message, VncError> {
    match kind {
        0 => {
            let mut header = [0u8; 3];
            wire.read_into(&mut header).await.map_err(io_error)?;
            let rectangles = u16::from_be_bytes([header[1], header[2]]);
            if rectangles > MAX_RECTS_PER_UPDATE {
                return Err(protocol("update"));
            }
            Ok(Message::Update { rectangles })
        }
        1 => {
            let mut header = [0u8; 5];
            wire.read_into(&mut header).await.map_err(io_error)?;
            Ok(Message::ColourMap {
                entries: u16::from_be_bytes([header[3], header[4]]),
            })
        }
        2 => Ok(Message::Bell),
        3 => {
            let mut header = [0u8; 7];
            wire.read_into(&mut header).await.map_err(io_error)?;
            let raw_len = u32::from_be_bytes([header[3], header[4], header[5], header[6]]);
            if (raw_len as i32) < 0 {
                // Extended Clipboard: payload length is the absolute value of the negative i32,
                // checked BEFORE allocating (§9).
                let length = (raw_len as i32).unsigned_abs();
                if !(4..=super::clipboard::MAX_EXTENDED_PAYLOAD).contains(&length) {
                    return Err(protocol("cutText"));
                }
                Ok(Message::CutText {
                    length,
                    extended: true,
                })
            } else {
                if raw_len > MAX_CUT_TEXT {
                    return Err(protocol("cutText"));
                }
                Ok(Message::CutText {
                    length: raw_len,
                    extended: false,
                })
            }
        }
        MESSAGE_END_OF_CONTINUOUS_UPDATES => Ok(Message::EndOfContinuousUpdates),
        MESSAGE_FENCE => {
            let mut header = [0u8; 8];
            wire.read_into(&mut header).await.map_err(io_error)?;
            let flags = u32::from_be_bytes([header[3], header[4], header[5], header[6]]);
            let length = header[7];
            // §9: checked before a byte of the payload is read.
            if usize::from(length) > MAX_FENCE_PAYLOAD {
                return Err(protocol("fence"));
            }
            let mut payload = [0u8; MAX_FENCE_PAYLOAD];
            wire.read_into(&mut payload[..usize::from(length)])
                .await
                .map_err(io_error)?;
            Ok(Message::Fence {
                flags,
                length,
                payload,
            })
        }
        _ => Err(protocol("message")),
    }
}

/// Skips the body of a message this client does not use, so the stream stays in step.
pub async fn skip_body(wire: &mut Wire, message: Message) -> Result<(), VncError> {
    match message {
        Message::ColourMap { entries } => {
            wire.skip(usize::from(entries) * 6).await.map_err(io_error)
        }
        Message::CutText { length, .. } => wire
            .skip(usize::try_from(length).unwrap_or(usize::MAX))
            .await
            .map_err(io_error),
        Message::Bell
        | Message::Update { .. }
        | Message::EndOfContinuousUpdates
        | Message::Fence { .. } => Ok(()),
    }
}

/// What one `FramebufferUpdate` changed besides the pixels.
#[derive(Debug, Default)]
pub struct UpdateOutcome {
    /// A `DesktopSize` or `ExtendedDesktopSize` rectangle resized the framebuffer (the caller then
    /// sends the new size).
    pub resized: bool,
    /// The screen layout an `ExtendedDesktopSize` rectangle announced (R10).
    pub layout: Option<Layout>,
    /// The encoding of the last rectangle that painted pixels, as the HUD names it (R14).
    pub encoding: Option<&'static str>,
    /// The rectangles a lossy encoding painted: JPEG (R9's lossless refresh) and `CopyRect`, which
    /// copies pixels that may already be lossy.
    pub lossy: Vec<Rect>,
    /// The rectangles painted losslessly, which stop being tracked as lossy.
    pub lossless: Vec<Rect>,
    /// The last cursor shape the update carried, if any (R8): earlier ones in the same update were
    /// replaced before the tab could show them.
    pub cursor: Option<super::cursor::CursorShape>,
    /// The input extensions the update confirmed, and the pointer mode and lock states it reported
    /// (R11).
    pub input: ServerInput,
    /// R13: the last desktop name announced by a `DesktopName` (`-307`) rectangle, if any.
    pub desktop_name: Option<String>,
    /// R12: server-reported clipboard availability (`-318`), if any.
    pub clipboard_available: Option<bool>,
    /// R9a: what the tab's H.264 surfaces must do, in the server's order ([`super::h264::Op`]).
    pub h264: Vec<super::h264::Op>,
}

impl UpdateOutcome {
    /// Records the rectangle that painted last, and whether it may have lost something (R9, R14).
    /// The part of an H.264 context it painted over is mirrored onto that context's surface (R9a).
    fn painted(
        &mut self,
        rect: Rect,
        encoding: &'static str,
        lossy: bool,
        h264: &super::h264::Contexts,
    ) {
        h264.painted(rect, &mut self.h264);
        self.encoding = Some(encoding);
        if lossy {
            self.lossy.push(rect);
        } else {
            self.lossless.push(rect);
        }
    }
}

/// Reads the rectangles of a `FramebufferUpdate` and applies them to `framebuffer` in the order they
/// arrive; Tight, ZRLE and Hextile rectangles use the session's decoders ([`super::decode::Decoders`])
/// and cursor rectangles become the outcome's cursor shape.
pub async fn read_update(
    wire: &mut Wire,
    rectangles: u16,
    framebuffer: &mut super::fb::Framebuffer,
    decoders: &mut super::decode::Decoders,
) -> Result<UpdateOutcome, VncError> {
    let mut outcome = UpdateOutcome::default();
    for _ in 0..rectangles {
        // P2: a JPEG a worker already decoded is applied in the server's order before this
        // rectangle is read, and never waits for one that is still running.
        decoders.pool.apply_ready(framebuffer)?;
        let x = wire.read_u16().await?;
        let y = wire.read_u16().await?;
        let width = wire.read_u16().await?;
        let height = wire.read_u16().await?;
        let encoding = wire.read_i32().await?;
        let rect = Rect {
            x,
            y,
            width,
            height,
        };
        match encoding {
            ENCODING_RAW => {
                // The pixels this rectangle writes may be read below by a `CopyRect`, so every
                // earlier rectangle, decoded or not, is in place first.
                decoders.pool.apply_pending(framebuffer).await?;
                framebuffer.check(rect).map_err(|_| protocol("rect"))?;
                read_pixels(wire, framebuffer, rect).await?;
                framebuffer.damage(rect);
                outcome.painted(rect, "raw", false, &decoders.h264);
            }
            ENCODING_COPY_RECT => {
                decoders.pool.apply_pending(framebuffer).await?;
                let source_x = wire.read_u16().await?;
                let source_y = wire.read_u16().await?;
                let source = Rect {
                    x: source_x,
                    y: source_y,
                    ..rect
                };
                framebuffer
                    .copy_rect(source, x, y)
                    .map_err(|_| protocol("rect"))?;
                framebuffer.damage(rect);
                // R9: a copy of pixels that may be lossy is lossy too.
                outcome.painted(rect, "copyRect", true, &decoders.h264);
            }
            ENCODING_TIGHT => {
                framebuffer.check(rect).map_err(|_| protocol("rect"))?;
                let mut reader = wire.reader();
                let jpeg = super::tight::read_rect(
                    &mut reader,
                    &mut decoders.tight,
                    framebuffer,
                    rect,
                    &mut decoders.pool,
                )
                .await?;
                framebuffer.damage(rect);
                // R9: only a JPEG rectangle lost anything, and only it is refreshed losslessly.
                if jpeg {
                    outcome.painted(rect, "tightJpeg", true, &decoders.h264);
                } else {
                    outcome.painted(rect, "tight", false, &decoders.h264);
                }
            }
            ENCODING_ZRLE => {
                framebuffer.check(rect).map_err(|_| protocol("rect"))?;
                decoders.pool.apply_pending(framebuffer).await?;
                let mut reader = wire.reader();
                super::zrle::read_rect(&mut reader, &mut decoders.zrle, framebuffer, rect).await?;
                framebuffer.damage(rect);
                outcome.painted(rect, "zrle", false, &decoders.h264);
            }
            ENCODING_HEXTILE => {
                framebuffer.check(rect).map_err(|_| protocol("rect"))?;
                decoders.pool.apply_pending(framebuffer).await?;
                let mut reader = wire.reader();
                super::hextile::read_rect(&mut reader, framebuffer, rect).await?;
                framebuffer.damage(rect);
                outcome.painted(rect, "hextile", false, &decoders.h264);
            }
            // R9a: only when the tab asked for it; a server that sends it anyway is refused below as
            // an encoding that was not requested. Nothing of the framebuffer is touched, so no JPEG
            // needs to be applied first; the data goes to the tab undecoded ([`super::h264`]).
            super::h264::ENCODING_OPEN_H264 if decoders.h264.enabled() => {
                let bounds = (framebuffer.width(), framebuffer.height());
                let mut reader = wire.reader();
                super::h264::read_rect(
                    &mut reader,
                    &mut decoders.h264,
                    rect,
                    bounds,
                    &mut outcome.h264,
                )
                .await?;
                // R9: H.264 replaces what was there; a lossless refresh would only bring H.264 back,
                // so it is not tracked as lossy (R14: the HUD names it).
                outcome.encoding = Some("h264");
                outcome.lossless.push(rect);
            }
            ENCODING_DESKTOP_SIZE => {
                // The rectangle names the whole new framebuffer, anchored at its origin. A JPEG the
                // pool still holds belongs to the picture being replaced, so it is applied first.
                decoders.pool.apply_pending(framebuffer).await?;
                if x != 0 || y != 0 {
                    return Err(protocol("rect"));
                }
                framebuffer
                    .resize(width, height)
                    .map_err(|_| protocol("rect"))?;
                outcome.resized = true;
                // R9a: the contexts belong to the picture being replaced.
                decoders.h264.clear(&mut outcome.h264);
            }
            // R10: the server's screen layout. The rectangle's position carries why it changed and
            // whether the server accepted it (rfbproto's reason and status).
            ENCODING_EXTENDED_DESKTOP_SIZE => {
                decoders.pool.apply_pending(framebuffer).await?;
                let layout = super::rfb::read_layout(wire, rect).await?;
                // §9: the announced size is bounded before anything is sized by it.
                if width == 0 || height == 0 {
                    return Err(protocol("rect"));
                }
                if layout.accepted() {
                    framebuffer
                        .resize(width, height)
                        .map_err(|_| protocol("rect"))?;
                    outcome.resized = true;
                    decoders.h264.clear(&mut outcome.h264);
                }
                outcome.layout = Some(layout);
            }
            // R11: the input extensions' pseudo-rectangles. QEMU names the whole screen in them;
            // they are never checked against the framebuffer, and touch none of it.
            ENCODING_QEMU_EXTENDED_KEY_EVENT => outcome.input.qemu_keys = true,
            ENCODING_EXTENDED_MOUSE_BUTTONS => outcome.input.extended_buttons = true,
            ENCODING_QEMU_POINTER_MOTION_CHANGE => outcome.input.pointer_absolute = Some(x != 0),
            ENCODING_QEMU_LED_STATE => {
                outcome.input.leds = Some(wire.read_byte().await.map_err(io_error)?);
            }
            // R13 & §9: DesktopName (-307); bounded at 1 KiB before allocating.
            ENCODING_DESKTOP_NAME => {
                let length = wire.read_u32().await?;
                let length =
                    usize::try_from(length).map_err(|_| protocol("desktopNameTooLarge"))?;
                if length > MAX_DESKTOP_NAME {
                    return Err(protocol("desktopNameTooLarge"));
                }
                let mut name = vec![0u8; length];
                wire.read_into(&mut name).await.map_err(io_error)?;
                outcome.desktop_name = Some(sanitize(&name));
            }
            // R12: ClipboardAvailability (-318); pseudo-rectangle with no payload.
            ENCODING_CLIPBOARD_AVAILABILITY => {
                outcome.clipboard_available = Some(x != 0);
            }
            // R8: the rectangle is the cursor's shape, its position the hot spot; it is never
            // checked against the framebuffer, and touches none of it.
            encoding if super::cursor::is_cursor_encoding(encoding) => {
                let mut reader = wire.reader();
                outcome.cursor =
                    Some(super::cursor::read_cursor(&mut reader, encoding, rect).await?);
            }
            _ => return Err(protocol("encoding")),
        }
    }
    // P2: the last rectangles of the update may still be on the pool.
    decoders.pool.apply_pending(framebuffer).await?;
    Ok(outcome)
}

/// Reads one `Raw` rectangle's pixels straight into the shadow framebuffer: rows that are whole rows
/// of the picture are read in one piece, the others row by row.
async fn read_pixels(
    wire: &mut Wire,
    framebuffer: &mut super::fb::Framebuffer,
    rect: Rect,
) -> Result<(), VncError> {
    let whole_rows = rect.x == 0 && usize::from(rect.width) == framebuffer.stride() / 4;
    if whole_rows {
        let stride = framebuffer.stride();
        let start = usize::from(rect.y) * stride;
        let length = usize::from(rect.height) * stride;
        wire.read_into(&mut framebuffer.pixels_mut()[start..start + length])
            .await
            .map_err(io_error)?;
        return Ok(());
    }
    for row in rect.y..rect.y.saturating_add(rect.height) {
        let line = framebuffer
            .row_mut(row, rect.x, rect.width)
            .map_err(|_| protocol("rect"))?;
        wire.read_into(line).await.map_err(io_error)?;
    }
    Ok(())
}
