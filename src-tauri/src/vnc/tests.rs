//! VNC (RFB) tests: DES and VNC Authentication against published vectors, the private-peer rule of
//! `docs/vnc-prd.md` §9, the shadow framebuffer, and whole sessions against an in-process mock
//! RFB 3.8 server (handshake, `None` and VNC Authentication, `Raw` + `CopyRect`, Tight, pipelining,
//! `DesktopSize`, Continuous Updates and Fence, the local cursor, bounds and clean endings), and the
//! pointer and keyboard path from the tab to the server (V4: R11, R14b).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

use crate::rdp::frames;
use crate::rdp::input::{Button, Control, InputEvent};
use crate::rdp::transport::{FRAME_BUDGET, FrameQueue, FrameSink, Next};

use super::VncError;
use super::decode;
use super::des;
use super::fb::{FbError, Framebuffer};
use super::hextile;
use super::quality;
use super::rfb::{self, Version};
use super::session::{self, VncConnectRequest, VncManager, VncQuality, VncSecurity, VncTarget};
use super::stats;
use super::tight::{self, TightState};
use super::zrle;

/// How long a test may take before it counts as hung (a session that waits forever fails here).
const TEST_TIMEOUT: Duration = Duration::from_secs(10);

/// V11 backend tests (T26): Open H.264 (R9a).
mod h264;
/// V10 backend tests (T25a): native VNC client discovery, security carry-over, env-only credentials, SSH local forward.
mod native;
/// R5a's SSH tunnel tests: a mock SSH server whose `direct-tcpip` channel carries RFB.
mod tunnel;
/// V9 backend tests (T24a): clipboard, DesktopName, live view-only, refresh, screenshot.
mod v9;

// ---------------------------------------------------------------- DES and VNC Authentication

/// The FIPS 46-3 / DES known-answer vectors, all produced independently of this crate.
#[test]
fn des_matches_the_published_vectors() {
    let cases: [([u8; 8], [u8; 8], [u8; 8]); 3] = [
        (
            0x1334_5779_9BBC_DFF1u64.to_be_bytes(),
            0x0123_4567_89AB_CDEFu64.to_be_bytes(),
            0x85E8_1354_0F0A_B405u64.to_be_bytes(),
        ),
        (
            0u64.to_be_bytes(),
            0u64.to_be_bytes(),
            0x8CA6_4DE9_C1B1_23A7u64.to_be_bytes(),
        ),
        // "Now is t" under key 0x0123456789ABCDEF (the classic worked example).
        (
            0x0123_4567_89AB_CDEFu64.to_be_bytes(),
            *b"Now is t",
            [0x3F, 0xA4, 0x0E, 0x8A, 0x98, 0x4D, 0x48, 0x15],
        ),
    ];
    for (key, block, expected) in cases {
        assert_eq!(des::encrypt_block(&key, &block), expected, "key {key:02x?}");
    }
}

/// VNC Authentication reverses the bits of each key byte before DES (RFC 6143 §7.2.2).
#[test]
fn vnc_authentication_reverses_every_key_bit() {
    let key = [0x01, 0x80, 0x0F, 0xF0, 0xAA, 0x55, 0x00, 0xFF];
    assert_eq!(
        des::reverse_key_bits(&key),
        [0x80, 0x01, 0xF0, 0x0F, 0x55, 0xAA, 0x00, 0xFF]
    );
}

/// The 16-byte challenge is encrypted as two independent 8-byte ECB blocks. The expected response
/// was produced by OpenSSL's DES (`openssl enc -provider legacy -des-ecb -nopad`), not by this
/// code, so a defect on either side shows.
#[test]
fn vnc_authentication_encrypts_both_halves_of_the_challenge() {
    let challenge = [
        0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xAA, 0xBB, 0xCC, 0xDD, 0xEE,
        0xFF,
    ];
    assert_eq!(
        des::vnc_auth_response("password", &challenge),
        [
            0xB7, 0xB9, 0xC8, 0x77, 0x77, 0x66, 0x1A, 0x7A, 0x22, 0x99, 0x73, 0x32, 0x09, 0xBF,
            0xDF, 0xCE,
        ]
    );
    // An empty password is eight zero bytes, whose bits are already reversed.
    assert_eq!(
        des::vnc_auth_response("", &[0u8; 16]),
        [0x8C, 0xA6, 0x4D, 0xE9, 0xC1, 0xB1, 0x23, 0xA7]
            .iter()
            .cycle()
            .copied()
            .take(16)
            .collect::<Vec<u8>>()
            .as_slice()
    );
}

/// VNC Authentication only ever uses eight bytes of the password: the rest is ignored (R6), and a
/// shorter one is padded with zeros.
#[test]
fn vnc_authentication_uses_exactly_eight_password_bytes() {
    let challenge = [0x42u8; 16];
    let long = des::vnc_auth_response("password-ignored", &challenge);
    assert_eq!(long, des::vnc_auth_response("password", &challenge));
    assert_eq!(
        des::vnc_auth_response("p", &challenge),
        des::vnc_auth_response("p\0\0\0\0\0\0\0", &challenge)
    );
    assert_eq!(
        des::vnc_auth_response("", &challenge),
        des::vnc_auth_response("\0\0\0\0\0\0\0\0", &challenge)
    );
}

// ---------------------------------------------------------------- the private-peer rule (§9, R5b)

/// R5b: loopback, RFC 1918, link-local and unique-local addresses are private; CGNAT
/// (100.64/10) and every public range are not.
#[test]
fn the_private_ranges_are_exactly_the_prds() {
    let private = [
        "127.0.0.1",
        "127.9.9.9",
        "10.0.0.1",
        "10.255.255.254",
        "172.16.0.1",
        "172.31.255.254",
        "192.168.0.1",
        "169.254.10.10",
        "::1",
        "fe80::1",
        "febf::1",
        "fc00::1",
        "fd12:3456::1",
    ];
    for address in private {
        assert!(
            rfb::is_private_peer(address.parse().expect("address")),
            "{address} is private"
        );
    }
    let public = [
        "8.8.8.8",
        "1.1.1.1",
        "100.64.0.1",
        "100.127.255.254",
        "172.15.0.1",
        "172.32.0.1",
        "11.0.0.1",
        "192.169.0.1",
        "169.255.0.1",
        "0.0.0.0",
        "2001:db8::1",
        "::ffff:8.8.8.8",
    ];
    for address in public {
        assert!(
            !rfb::is_private_peer(address.parse().expect("address")),
            "{address} is not private"
        );
    }
    // An IPv4-mapped IPv6 peer is judged as the IPv4 address it is.
    assert!(rfb::is_private_peer("::ffff:192.168.1.1".parse().unwrap()));
}

/// Clear text reaches a private peer with `security: "auto"`, and a public one only when the
/// session says `security: "none"` (R5, §9).
#[test]
fn clear_text_needs_a_private_peer_or_an_explicit_choice() {
    let private: IpAddr = "192.168.1.10".parse().unwrap();
    let public: IpAddr = "203.0.113.7".parse().unwrap();
    assert!(rfb::cleartext_allowed(private, false));
    assert!(!rfb::cleartext_allowed(public, false));
    assert!(rfb::cleartext_allowed(public, true));
    assert!(rfb::cleartext_allowed(private, true));
    assert!(!rfb::is_private_peer(Ipv4Addr::new(203, 0, 113, 7).into()));
    assert!(rfb::is_private_peer(Ipv6Addr::LOCALHOST.into()));
}

// ---------------------------------------------------------------- the shadow framebuffer (P6)

/// A pixel as the framebuffer and the wire carry it: bytes of a 32-bit little-endian BGRA pixel.
fn pixel(x: u16, y: u16) -> [u8; 4] {
    [x as u8, y as u8, 0xA5, 0xFF]
}

/// Writes one pixel through the same accessor the update reader uses.
fn put(fb: &mut Framebuffer, x: u16, y: u16, value: [u8; 4]) {
    fb.row_mut(y, x, 1)
        .expect("pixel inside")
        .copy_from_slice(&value);
}

/// The pixel at (`x`, `y`).
fn at(fb: &Framebuffer, x: u16, y: u16) -> [u8; 4] {
    let stride = fb.stride();
    let start = usize::from(y) * stride + usize::from(x) * 4;
    fb.pixels()[start..start + 4]
        .try_into()
        .expect("four bytes")
}

/// A `width` × `height` framebuffer whose every pixel names its own position.
fn filled(width: u16, height: u16) -> Framebuffer {
    let mut fb = Framebuffer::new(width, height).expect("framebuffer");
    for y in 0..height {
        for x in 0..width {
            put(&mut fb, x, y, pixel(x, y));
        }
    }
    fb
}

#[test]
fn raw_rectangles_write_the_shadow_and_mark_damage() {
    let mut fb = Framebuffer::new(8, 6).expect("framebuffer");
    let rect = frames::Rect {
        x: 2,
        y: 1,
        width: 3,
        height: 2,
    };
    fb.damage(rect);
    for y in 1..3u16 {
        for x in 2..5u16 {
            put(&mut fb, x, y, [1, 2, 3, 4]);
        }
    }
    assert_eq!(at(&fb, 2, 1), [1, 2, 3, 4]);
    assert_eq!(at(&fb, 4, 2), [1, 2, 3, 4]);
    assert_eq!(at(&fb, 5, 2), [0, 0, 0, 0]);
    let message = fb.damage_message(7).expect("a message");
    assert_eq!(frames::surface_of(&message), Some(0));
    // The fourth byte is the pixel format's padding, not an alpha: it is sent opaque (BGRX).
    assert_eq!(
        rectangles(&message),
        vec![(
            rect,
            vec![
                1, 2, 3, 255, 1, 2, 3, 255, 1, 2, 3, 255, 1, 2, 3, 255, 1, 2, 3, 255, 1, 2, 3, 255,
            ]
        )]
    );
    // The damage was taken: a second message has nothing left to send.
    assert!(fb.damage_message(8).is_none());
}

/// A `CopyRect` reads the pixels before it writes them, in every direction two rectangles can
/// overlap (a scroll up, down, left and right).
#[test]
fn copy_rect_is_overlap_safe_in_all_four_directions() {
    let source = frames::Rect {
        x: 2,
        y: 2,
        width: 4,
        height: 4,
    };
    let expected: Vec<[u8; 4]> = (2..6u16)
        .flat_map(|y| (2..6u16).map(move |x| pixel(x, y)))
        .collect();
    for (dest_x, dest_y) in [(3u16, 3u16), (1, 3), (3, 1), (1, 1)] {
        let mut fb = filled(10, 10);
        fb.copy_rect(source, dest_x, dest_y).expect("copy");
        let mut copied: Vec<[u8; 4]> = Vec::new();
        for y in dest_y..dest_y + 4 {
            for x in dest_x..dest_x + 4 {
                copied.push(at(&fb, x, y));
            }
        }
        assert_eq!(copied, expected, "copied to ({dest_x}, {dest_y})");
    }
    // Down-right by one: every destination pixel is the source's, never a written one.
    let mut fb = filled(10, 10);
    fb.copy_rect(source, 3, 3).expect("copy");
    assert_eq!(at(&fb, 3, 3), pixel(2, 2));
    assert_eq!(at(&fb, 6, 6), pixel(5, 5));
}

#[test]
fn rectangles_outside_the_framebuffer_are_refused() {
    let mut fb = Framebuffer::new(16, 12).expect("framebuffer");
    let outside = frames::Rect {
        x: 14,
        y: 0,
        width: 4,
        height: 2,
    };
    assert_eq!(fb.check(outside), Err(FbError::OutOfBounds));
    assert_eq!(
        fb.check(frames::Rect {
            x: 0,
            y: 11,
            width: 1,
            height: 2
        }),
        Err(FbError::OutOfBounds)
    );
    assert_eq!(
        fb.check(frames::Rect {
            x: 0,
            y: 0,
            width: 0,
            height: 2
        }),
        Err(FbError::OutOfBounds)
    );
    assert_eq!(
        fb.copy_rect(
            frames::Rect {
                x: 15,
                y: 0,
                width: 2,
                height: 1
            },
            0,
            0
        ),
        Err(FbError::OutOfBounds)
    );
    assert_eq!(
        fb.copy_rect(
            frames::Rect {
                x: 0,
                y: 0,
                width: 2,
                height: 1
            },
            15,
            0
        ),
        Err(FbError::OutOfBounds)
    );
}

#[test]
fn framebuffer_sides_are_bounded_and_never_zero() {
    assert_eq!(Framebuffer::new(0, 10).err(), Some(FbError::TooLarge));
    assert_eq!(Framebuffer::new(10, 0).err(), Some(FbError::TooLarge));
    assert_eq!(Framebuffer::new(8193, 10).err(), Some(FbError::TooLarge));
    assert_eq!(Framebuffer::new(10, 8193).err(), Some(FbError::TooLarge));
    assert!(Framebuffer::new(8192, 1).is_ok());
    assert!(Framebuffer::new(1, 8192).is_ok());
}

#[test]
fn resizing_clears_the_picture_and_marks_everything() {
    let mut fb = filled(8, 8);
    fb.resize(4, 3).expect("resize");
    assert_eq!((fb.width(), fb.height()), (4, 3));
    assert_eq!(fb.pixels().len(), 4 * 3 * 4);
    assert_eq!(at(&fb, 0, 0), [0, 0, 0, 0]);
    let message = fb.damage_message(1).expect("a message");
    assert_eq!(rectangles(&message).len(), 1);
    assert_eq!(
        rectangles(&message)[0].0,
        frames::Rect {
            x: 0,
            y: 0,
            width: 4,
            height: 3
        }
    );
    assert_eq!(fb.resize(8193, 1).err(), Some(FbError::TooLarge));
}

/// Damage is merged the way the legacy path merges it: bounded in count (a slow tab can never grow
/// memory, §9), and covering everything that changed.
#[test]
fn damage_is_coalesced_and_bounded() {
    let mut fb = Framebuffer::new(256, 256).expect("framebuffer");
    for index in 0..200u16 {
        fb.damage(frames::Rect {
            x: index,
            y: index,
            width: 1,
            height: 1,
        });
    }
    let message = fb.damage_message(2).expect("a message");
    let rects: Vec<frames::Rect> = rectangles(&message).into_iter().map(|(r, _)| r).collect();
    assert!(
        rects.len() <= frames::MAX_LEGACY_RECTS,
        "bounded count: {}",
        rects.len()
    );
    assert_eq!(
        frames::bounding_box(&rects),
        Some(frames::Rect {
            x: 0,
            y: 0,
            width: 200,
            height: 200
        }),
        "everything that changed is covered"
    );
    // Nearby rectangles merge into one; a far one stays separate.
    let mut fb = Framebuffer::new(64, 64).expect("framebuffer");
    fb.damage(frames::Rect {
        x: 0,
        y: 0,
        width: 2,
        height: 2,
    });
    fb.damage(frames::Rect {
        x: 2,
        y: 0,
        width: 2,
        height: 2,
    });
    fb.damage(frames::Rect {
        x: 40,
        y: 40,
        width: 2,
        height: 2,
    });
    let message = fb.damage_message(3).expect("a message");
    let rects = rectangles(&message);
    assert_eq!(rects.len(), 2);
    assert_eq!(
        rects[0].0,
        frames::Rect {
            x: 0,
            y: 0,
            width: 4,
            height: 2
        }
    );
    for (rect, pixels) in rects {
        assert_eq!(pixels.len(), rect.area() as usize * 4);
    }
}

// ---------------------------------------------------------------- sessions against a mock server

/// An in-process RFB server: the client side talks to it over loopback TCP exactly as it would to
/// a real server. The stream is generic, so the same helpers drive a mock VeNCrypt server once its
/// TLS session is up (R5).
struct Mock<S = TcpStream> {
    stream: S,
}

impl Mock<TcpStream> {
    async fn accept(listener: &TcpListener) -> Self {
        let (stream, _) = listener.accept().await.expect("a connection");
        Self { stream }
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin> Mock<S> {
    /// The same helpers over another stream: `Mock::over(tls)`.
    fn over(stream: S) -> Self {
        Self { stream }
    }

    async fn send(&mut self, bytes: &[u8]) {
        self.stream.write_all(bytes).await.expect("write");
    }

    async fn read(&mut self, count: usize) -> Vec<u8> {
        let mut bytes = vec![0u8; count];
        self.stream.read_exact(&mut bytes).await.expect("read");
        bytes
    }

    /// Everything the client writes before it ends the connection: empty when it refused the host
    /// before sending a credential (R5, R6a), or the bytes it sent first.
    async fn read_until_close(&mut self) -> Vec<u8> {
        let mut written = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            match tokio::time::timeout(Duration::from_secs(2), self.stream.read(&mut chunk)).await {
                Ok(Ok(0)) | Ok(Err(_)) | Err(_) => return written,
                Ok(Ok(read)) => written.extend_from_slice(&chunk[..read]),
            }
        }
    }

    /// The server's `ServerInit`: size, pixel format and desktop name.
    async fn server_init(&mut self, width: u16, height: u16, name: &str) {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&height.to_be_bytes());
        bytes.extend_from_slice(&rfb::bgra32_pixel_format());
        bytes.extend_from_slice(&(name.len() as u32).to_be_bytes());
        bytes.extend_from_slice(name.as_bytes());
        self.send(&bytes).await;
    }

    /// ClientInit, then the three messages every session starts with.
    async fn client_init_and_requests(&mut self, width: u16, height: u16, shared: bool) {
        assert_eq!(self.read(1).await, vec![u8::from(shared)], "ClientInit");
        self.server_init(width, height, "mock desktop").await;
        self.expect_pixel_format().await;
        self.expect_encodings().await;
        let (incremental, x, y, w, h) = self.expect_request().await;
        assert!(!incremental, "the first request is not incremental");
        assert_eq!((x, y, w, h), (0, 0, width, height));
    }

    async fn expect_pixel_format(&mut self) {
        let message = self.read(20).await;
        assert_eq!(message[0], 0, "SetPixelFormat");
        assert_eq!(&message[1..4], &[0, 0, 0]);
        let format = &message[4..];
        assert_eq!(format[0], 32, "bits per pixel");
        assert_eq!(format[1], 24, "depth");
        assert_eq!(format[2], 0, "little-endian");
        assert_eq!(format[3], 1, "true colour");
        assert_eq!(&format[4..10], &[0, 255, 0, 255, 0, 255], "maxima");
        assert_eq!(&format[10..13], &[16, 8, 0], "shifts: red, green, blue");
    }

    async fn expect_encodings(&mut self) -> Vec<i32> {
        let head = self.read(4).await;
        assert_eq!(head[0], 2, "SetEncodings");
        let count = usize::from(u16::from_be_bytes([head[2], head[3]]));
        let body = self.read(count * 4).await;
        let encodings: Vec<i32> = body
            .chunks_exact(4)
            .map(|chunk| i32::from_be_bytes(chunk.try_into().expect("four bytes")))
            .collect();
        assert!(encodings.contains(&rfb::ENCODING_RAW), "Raw: {encodings:?}");
        assert!(
            encodings.contains(&rfb::ENCODING_COPY_RECT),
            "CopyRect: {encodings:?}"
        );
        assert!(
            encodings.contains(&rfb::ENCODING_DESKTOP_SIZE),
            "DesktopSize: {encodings:?}"
        );
        encodings
    }

    /// One `FramebufferUpdateRequest`: (incremental, x, y, width, height).
    async fn expect_request(&mut self) -> (bool, u16, u16, u16, u16) {
        let message = self.read(10).await;
        assert_eq!(message[0], 3, "FramebufferUpdateRequest");
        (
            message[1] != 0,
            u16::from_be_bytes([message[2], message[3]]),
            u16::from_be_bytes([message[4], message[5]]),
            u16::from_be_bytes([message[6], message[7]]),
            u16::from_be_bytes([message[8], message[9]]),
        )
    }
}

/// A `FramebufferUpdate` header: `count` rectangles follow.
fn update_header(count: u16) -> Vec<u8> {
    let mut bytes = vec![0, 0];
    bytes.extend_from_slice(&count.to_be_bytes());
    bytes
}

/// One `Raw` rectangle and its BGRA pixels.
fn raw_rect(x: u16, y: u16, pixels: &[[u8; 4]]) -> Vec<u8> {
    let width = u16::try_from(pixels.len()).expect("width");
    let mut bytes = Vec::new();
    for value in [x, y, width, 1] {
        bytes.extend_from_slice(&value.to_be_bytes());
    }
    bytes.extend_from_slice(&rfb::ENCODING_RAW.to_be_bytes());
    for pixel in pixels {
        bytes.extend_from_slice(pixel);
    }
    bytes
}

/// One `CopyRect` rectangle: 4×1 pixels from (`source_x`, `source_y`) to (`x`, `y`).
fn copy_rect(x: u16, y: u16, source_x: u16, source_y: u16, width: u16) -> Vec<u8> {
    let mut bytes = Vec::new();
    for value in [x, y, width, 1] {
        bytes.extend_from_slice(&value.to_be_bytes());
    }
    bytes.extend_from_slice(&rfb::ENCODING_COPY_RECT.to_be_bytes());
    bytes.extend_from_slice(&source_x.to_be_bytes());
    bytes.extend_from_slice(&source_y.to_be_bytes());
    bytes
}

/// The `KIND_RECTS` rectangles of `message`, with their pixels.
fn rectangles(message: &[u8]) -> Vec<(frames::Rect, Vec<u8>)> {
    assert_eq!(message[0], frames::KIND_RECTS, "kind");
    assert_eq!(frames::surface_of(message), Some(0), "surface 0 (P1)");
    let count = u32::from_le_bytes(
        message[frames::HEADER_LEN..frames::HEADER_LEN + 4]
            .try_into()
            .expect("count"),
    );
    let mut at = frames::HEADER_LEN + 4;
    let mut rects = Vec::new();
    for _ in 0..count {
        let field = |offset: usize| {
            u16::from_le_bytes(
                message[at + offset..at + offset + 2]
                    .try_into()
                    .expect("a rectangle field"),
            )
        };
        let rect = frames::Rect {
            x: field(0),
            y: field(2),
            width: field(4),
            height: field(6),
        };
        at += frames::RECT_HEADER_LEN;
        let length = rect.area() as usize * 4;
        rects.push((rect, message[at..at + length].to_vec()));
        at += length;
    }
    rects
}

/// The (width, height) of a `KIND_SIZE` message.
fn size_of(message: &[u8]) -> (u16, u16) {
    assert_eq!(message[0], frames::KIND_SIZE, "kind");
    assert_eq!(frames::surface_of(message), Some(0), "surface 0 (P1)");
    (
        u16::from_le_bytes(message[13..15].try_into().expect("width")),
        u16::from_le_bytes(message[15..17].try_into().expect("height")),
    )
}

/// Every frame the queue holds, in order.
fn drain(queue: &Arc<FrameQueue>) -> Vec<Vec<u8>> {
    let mut frames = Vec::new();
    loop {
        match queue.try_next() {
            Some(Next::Frame(frame)) => frames.push(frame),
            Some(Next::Closed) | None => break,
            Some(other) => panic!("unexpected queue item {other:?}"),
        }
    }
    frames
}

/// The command channel a live slot holds: the test drops the receiver, so nothing is sent.
fn quality_channel() -> mpsc::Sender<session::SessionCommand> {
    let (sender, receiver) = mpsc::channel(1);
    drop(receiver);
    sender
}

fn target(port: u16) -> VncTarget {
    VncTarget {
        host: Ipv4Addr::LOCALHOST.to_string(),
        port,
        username: None,
        security: VncSecurity::Auto,
        shared_session: true,
        quality: VncQuality::Auto,
        view_only: false,
        clipboard: true,
    }
}

fn request(port: u16) -> VncConnectRequest {
    VncConnectRequest {
        id: "vnc-test".to_string(),
        target: target(port),
        session_id: None,
        password: None,
        storage: None,
        tunnel: None,
        h264: false,
    }
}

/// A fresh `vnc_known_hosts.json` (R5): a test never reads or writes the user's pins.
fn pin_store() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let path = dir.path().join(super::known_hosts::FILE);
    (dir, path)
}

/// A fresh SSH `known_hosts` for R5a's tunnel: a test never reads or writes the user's own.
fn ssh_known_hosts() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let path = dir.path().join("known_hosts");
    (dir, path)
}

/// Connects `request` against a store with no pins at all: what a test that does not care about R5's
/// pinning gets.
async fn connect(request: &VncConnectRequest) -> Result<session::Connected, VncError> {
    let (_dir, pins) = pin_store();
    let (_ssh_dir, ssh) = ssh_known_hosts();
    session::connect(request, None, &pins, &ssh).await
}

/// Binds a mock server on loopback and answers with its port and the listening socket.
async fn listening() -> (TcpListener, u16) {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .expect("bind");
    let port = listener.local_addr().expect("address").port();
    (listener, port)
}

/// Connects a session to the mock and runs it against a real [`FrameQueue`], returning the frames
/// it delivered.
async fn run_session(port: u16) -> (Result<(), VncError>, Vec<Vec<u8>>) {
    run_session_with(port, None).await
}

async fn run_session_with(
    port: u16,
    password: Option<&str>,
) -> (Result<(), VncError>, Vec<Vec<u8>>) {
    let mut request = request(port);
    request.password =
        password.map(|password| crate::rdp::native::Password::from(password.to_string()));
    match connect(&request).await {
        Ok(connected) => {
            let queue = FrameQueue::new(FRAME_BUDGET);
            let sink: Arc<dyn FrameSink> = queue.clone();
            // The tab sends nothing in these tests: the receiver's sender is dropped, which the
            // session must take as "no requests" rather than spin.
            let (controls, receiver) = mpsc::channel(8);
            drop(controls);
            let result =
                tokio::time::timeout(TEST_TIMEOUT, session::run(connected, sink, receiver))
                    .await
                    .expect("the session ends");
            (result, drain(&queue))
        }
        Err(error) => (Err(error), Vec::new()),
    }
}

/// A session with `None` security delivers `KIND_SIZE` and the `Raw` and `CopyRect` rectangles it
/// received, as one frame message per update and with `surface = 0` (P1).
#[tokio::test]
async fn none_security_delivers_size_and_rectangles() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        mock.client_init_and_requests(8, 4, true).await;
        let first = [[1, 2, 3, 0], [4, 5, 6, 0]];
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(1, 0, &first));
        mock.send(&update).await;
        let (incremental, _, _, w, h) = mock.expect_request().await;
        assert!(incremental, "the next request is incremental");
        assert_eq!((w, h), (8, 4));
        let mut update = update_header(1);
        update.extend_from_slice(&copy_rect(4, 3, 1, 0, 2));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0);
        // The server closes the session: the client reports a clean end.
    });
    let (result, frames) = run_session(port).await;
    server.await.expect("the server finishes");
    assert_eq!(result, Ok(()), "the server closed the session");
    assert_eq!(size_of(&frames[0]), (8, 4));
    let first = rectangles(&frames[1]);
    assert_eq!(first.len(), 1);
    assert_eq!(
        first[0].0,
        frames::Rect {
            x: 1,
            y: 0,
            width: 2,
            height: 1
        }
    );
    // The padding byte is not an alpha: it is sent opaque (BGRX).
    assert_eq!(first[0].1, vec![1, 2, 3, 255, 4, 5, 6, 255]);
    let copied = rectangles(&frames[2]);
    assert_eq!(copied.len(), 1);
    assert_eq!(
        copied[0].0,
        frames::Rect {
            x: 4,
            y: 3,
            width: 2,
            height: 1
        }
    );
    assert_eq!(copied[0].1, vec![1, 2, 3, 255, 4, 5, 6, 255]);
}

/// VNC Authentication: the client answers the server's challenge with the DES response for the
/// password, and the session runs after a successful `SecurityResult`.
#[tokio::test]
async fn vnc_authentication_answers_the_challenge() {
    let (listener, port) = listening().await;
    let challenge = [
        0x00u8, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xAA, 0xBB, 0xCC, 0xDD, 0xEE,
        0xFF,
    ];
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_VNC_AUTH]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_VNC_AUTH]);
        mock.send(&challenge).await;
        let response = mock.read(16).await;
        assert_eq!(
            response,
            vec![
                0xB7, 0xB9, 0xC8, 0x77, 0x77, 0x66, 0x1A, 0x7A, 0x22, 0x99, 0x73, 0x32, 0x09, 0xBF,
                0xDF, 0xCE,
            ],
            "the DES response for \"password\""
        );
        mock.send(&0u32.to_be_bytes()).await;
        mock.client_init_and_requests(4, 2, true).await;
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(0, 0, &[[9, 8, 7, 0], [6, 5, 4, 0]]));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0);
    });
    let (result, frames) = run_session_with(port, Some("password")).await;
    server.await.expect("the server finishes");
    assert_eq!(result, Ok(()));
    assert_eq!(size_of(&frames[0]), (4, 2));
    assert_eq!(
        rectangles(&frames[1])[0].1,
        vec![9, 8, 7, 255, 6, 5, 4, 255]
    );
}

/// R6: a rejected password shows the server's bounded reason and nothing is drawn.
#[tokio::test]
async fn a_rejected_password_carries_the_servers_reason() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_VNC_AUTH]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_VNC_AUTH]);
        mock.send(&[0u8; 16]).await;
        assert_eq!(mock.read(16).await.len(), 16);
        mock.send(&1u32.to_be_bytes()).await;
        let reason = b"Too many security failures";
        mock.send(&(reason.len() as u32).to_be_bytes()).await;
        mock.send(reason).await;
        // The client closes at once.
        let mut rest = Vec::new();
        let _ = mock.stream.read_to_end(&mut rest).await;
        assert!(rest.is_empty(), "nothing else is sent: {rest:?}");
    });
    let (result, frames) = run_session_with(port, Some("wrong")).await;
    server.await.expect("the server finishes");
    assert_eq!(
        result,
        Err(VncError::AuthFailed {
            reason: Some("Too many security failures".to_string())
        })
    );
    assert!(frames.is_empty());
}

/// An unsupported security type is refused with its name (R6), never guessed.
#[tokio::test]
async fn an_unsupported_security_type_is_refused() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[2, 30, 16]).await;
        // The client closes without choosing.
        let mut rest = Vec::new();
        let _ = mock.stream.read_to_end(&mut rest).await;
        assert!(rest.is_empty(), "nothing else is sent: {rest:?}");
    });
    let (result, frames) = run_session(port).await;
    server.await.expect("the server finishes");
    assert!(
        matches!(&result, Err(VncError::UnsupportedSecurity { requested }) if requested == "Apple Remote Desktop"),
        "{result:?}"
    );
    assert!(frames.is_empty());
}

/// No security type at all is a refusal: the server's reason travels with it.
#[tokio::test]
async fn an_empty_security_list_is_a_refusal() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[0]).await;
        let reason = b"no security types supported";
        mock.send(&(reason.len() as u32).to_be_bytes()).await;
        mock.send(reason).await;
    });
    let (result, _frames) = run_session(port).await;
    server.await.expect("the server finishes");
    assert_eq!(
        result,
        Err(VncError::Protocol {
            stage: "security".to_string()
        })
    );
}

/// A server that offers only VNC Authentication and a client without a password stops before
/// sending a challenge response.
#[tokio::test]
async fn vnc_authentication_without_a_password_asks_for_it() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_VNC_AUTH]).await;
        let mut rest = Vec::new();
        let _ = mock.stream.read_to_end(&mut rest).await;
        assert!(rest.is_empty(), "no type is chosen: {rest:?}");
    });
    let (result, _frames) = run_session(port).await;
    server.await.expect("the server finishes");
    assert_eq!(result, Err(VncError::PasswordRequired));
}

/// RFB 3.3 and 3.7 servers are accepted, answered with their own version, and driven to the same
/// `ServerInit` (RFC 6143 §7.1).
#[tokio::test]
async fn older_protocol_versions_are_accepted() {
    for (server_version, client_version) in [
        (b"RFB 003.003\n".as_slice(), b"RFB 003.003\n".as_slice()),
        (b"RFB 003.007\n".as_slice(), b"RFB 003.007\n".as_slice()),
    ] {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let mut mock = Mock::accept(&listener).await;
            mock.send(server_version).await;
            assert_eq!(mock.read(12).await, client_version);
            if server_version == b"RFB 003.003\n" {
                // 3.3 names the type with a word, and always sends a SecurityResult.
                mock.send(&(rfb::SECURITY_NONE as u32).to_be_bytes()).await;
                mock.send(&0u32.to_be_bytes()).await;
            } else {
                // 3.7 lists the types, and sends no SecurityResult for `None`.
                mock.send(&[1, rfb::SECURITY_NONE]).await;
                assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
            }
            mock.client_init_and_requests(2, 2, true).await;
            let mut update = update_header(1);
            update.extend_from_slice(&raw_rect(0, 0, &[[1, 1, 1, 0], [2, 2, 2, 0]]));
            mock.send(&update).await;
            assert!(mock.expect_request().await.0);
        });
        let (result, frames) = run_session(port).await;
        server.await.expect("the server finishes");
        assert_eq!(result, Ok(()), "{server_version:?}");
        assert_eq!(size_of(&frames[0]), (2, 2));
    }
}

/// A version this client cannot speak is refused before anything is negotiated.
#[tokio::test]
async fn an_unknown_protocol_version_is_refused() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 002.000\n").await;
    });
    let (result, _frames) = run_session(port).await;
    server.await.expect("the server finishes");
    assert_eq!(
        result,
        Err(VncError::Protocol {
            stage: "version".to_string()
        })
    );
}

/// R7: the next incremental request goes out as soon as an update starts, so the server is never
/// waiting for the client while the client decodes. The mock withholds the rectangles until that
/// request arrives; a client that waited for the whole update would hang here.
#[tokio::test]
async fn the_next_request_goes_out_before_the_rectangles_arrive() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        mock.client_init_and_requests(4, 4, true).await;
        // The update starts: only its header reaches the client.
        mock.send(&update_header(1)).await;
        let (incremental, _, _, w, h) = mock.expect_request().await;
        assert!(incremental);
        assert_eq!((w, h), (4, 4));
        // Now the rectangle, which the client is still reading.
        mock.send(&raw_rect(0, 0, &[[1, 1, 1, 0], [2, 2, 2, 0]]))
            .await;
        // The client has one request outstanding (the one above) and asks for nothing more until
        // the next update starts: the server closes the session here.
    });
    let (result, frames) = run_session(port).await;
    server.await.expect("the server finishes");
    assert_eq!(result, Ok(()));
    assert_eq!(
        rectangles(&frames[1])[0].1,
        vec![1, 1, 1, 255, 2, 2, 2, 255]
    );
}

/// A rectangle outside the framebuffer ends the session before a byte of it is read (§9).
#[tokio::test]
async fn a_rectangle_outside_the_framebuffer_ends_the_session() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        mock.client_init_and_requests(8, 4, true).await;
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(6, 0, &[[0u8; 4]; 4]));
        mock.send(&update).await;
        let mut rest = Vec::new();
        let _ = mock.stream.read_to_end(&mut rest).await;
    });
    let (result, frames) = run_session(port).await;
    server.await.expect("the server finishes");
    assert_eq!(
        result,
        Err(VncError::Protocol {
            stage: "rect".to_string()
        })
    );
    // Only the initial size reached the tab: the refused rectangle drew nothing.
    assert_eq!(frames.len(), 1);
}

/// A framebuffer larger than 8192 on either side is refused before it is allocated (§9).
#[tokio::test]
async fn an_oversized_framebuffer_is_refused() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        assert_eq!(mock.read(1).await, vec![1]);
        mock.server_init(9000, 100, "too big").await;
    });
    let (result, frames) = run_session(port).await;
    server.await.expect("the server finishes");
    assert_eq!(
        result,
        Err(VncError::Protocol {
            stage: "serverInit".to_string()
        })
    );
    assert!(frames.is_empty());
}

/// The desktop name is bounded: a server announcing more than 1 KiB ends the session.
#[tokio::test]
async fn the_desktop_name_is_bounded() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        assert_eq!(mock.read(1).await, vec![1]);
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&8u16.to_be_bytes());
        bytes.extend_from_slice(&8u16.to_be_bytes());
        bytes.extend_from_slice(&rfb::bgra32_pixel_format());
        bytes.extend_from_slice(&5000u32.to_be_bytes());
        mock.send(&bytes).await;
    });
    let (result, _frames) = run_session(port).await;
    server.await.expect("the server finishes");
    assert_eq!(
        result,
        Err(VncError::Protocol {
            stage: "serverInit".to_string()
        })
    );
}

/// `DesktopSize` resizes the picture: the tab is told the new size and gets it whole (§9, R10).
#[tokio::test]
async fn desktop_size_resizes_the_framebuffer() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        mock.client_init_and_requests(8, 4, true).await;
        let mut bytes = update_header(1);
        for value in [0u16, 0, 6, 3] {
            bytes.extend_from_slice(&value.to_be_bytes());
        }
        bytes.extend_from_slice(&rfb::ENCODING_DESKTOP_SIZE.to_be_bytes());
        mock.send(&bytes).await;
        // The request that went out as the update started names the old size (R7: it is sent
        // before the rectangles are even read, so the resize cannot be known yet); the resize then
        // asks for the new size whole.
        let (incremental, _, _, w, h) = mock.expect_request().await;
        assert!(incremental, "the pipelined request is incremental");
        assert_eq!((w, h), (8, 4));
        let (incremental, _, _, w, h) = mock.expect_request().await;
        assert!(!incremental, "the new size is asked for whole");
        assert_eq!((w, h), (6, 3));
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(0, 0, &[[7, 7, 7, 0]]));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0);
    });
    let (result, frames) = run_session(port).await;
    server.await.expect("the server finishes");
    assert_eq!(result, Ok(()));
    assert_eq!(size_of(&frames[0]), (8, 4));
    assert_eq!(size_of(&frames[1]), (6, 3));
    let whole = rectangles(&frames[2]);
    assert_eq!(whole.len(), 1);
    assert_eq!(
        whole[0].0,
        frames::Rect {
            x: 0,
            y: 0,
            width: 6,
            height: 3
        }
    );
}

/// P6: while the tab is behind, the transport asks for a resync; the shadow framebuffer already
/// holds every pixel, so the session sends it whole in one message instead of asking the server
/// again.
#[tokio::test]
async fn a_resync_sends_the_whole_shadow_framebuffer() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        mock.client_init_and_requests(4, 2, true).await;
        // The transport asks for a resync: the client answers from its shadow framebuffer and
        // asks the server for a whole picture (a non-incremental request).
        let (incremental, _, _, w, h) = mock.expect_request().await;
        assert!(!incremental, "the resync asks for the whole desktop");
        assert_eq!((w, h), (4, 2));
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(0, 0, &[[3, 2, 1, 0], [6, 5, 4, 0]]));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0);
    });
    let mut request = request(port);
    request.target.shared_session = true;
    let connected = connect(&request).await.expect("connected");
    let queue = FrameQueue::new(FRAME_BUDGET);
    let sink: Arc<dyn FrameSink> = queue.clone();
    let (controls, receiver) = mpsc::channel(8);
    controls
        .send(Control::Resync)
        .await
        .expect("ask for a resync");
    let result = tokio::time::timeout(TEST_TIMEOUT, session::run(connected, sink, receiver))
        .await
        .expect("the session ends");
    server.await.expect("the server finishes");
    assert_eq!(result, Ok(()));
    let frames = drain(&queue);
    assert!(frames.iter().any(|message| {
        message[0] == frames::KIND_RECTS
            && rectangles(message).iter().any(|(rect, _)| {
                *rect
                    == frames::Rect {
                        x: 0,
                        y: 0,
                        width: 4,
                        height: 2,
                    }
            })
    }));
}

/// A server that ends the connection without a word ends the session cleanly (no error).
#[tokio::test]
async fn a_server_that_closes_ends_the_session_cleanly() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        mock.client_init_and_requests(2, 2, true).await;
        drop(mock);
    });
    let (result, frames) = run_session(port).await;
    server.await.expect("the server finishes");
    assert_eq!(result, Ok(()));
    assert_eq!(size_of(&frames[0]), (2, 2));
}

/// `SetColourMapEntries`, `Bell` and `ServerCutText` are skipped without disturbing the picture
/// (V2 does not use them; skipping them must stay safe, §9).
#[tokio::test]
async fn other_server_messages_are_skipped_safely() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        mock.client_init_and_requests(4, 2, true).await;
        // SetColourMapEntries: first colour 0, two entries.
        let mut colour = vec![1, 0];
        colour.extend_from_slice(&0u16.to_be_bytes());
        colour.extend_from_slice(&2u16.to_be_bytes());
        colour.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        mock.send(&colour).await;
        mock.send(&[2]).await;
        let text = b"hello";
        let mut cut = vec![3, 0, 0, 0];
        cut.extend_from_slice(&(text.len() as u32).to_be_bytes());
        cut.extend_from_slice(text);
        mock.send(&cut).await;
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(0, 0, &[[1, 2, 3, 0], [4, 5, 6, 0]]));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0);
    });
    let (result, frames) = run_session(port).await;
    server.await.expect("the server finishes");
    assert_eq!(result, Ok(()));
    assert_eq!(
        rectangles(&frames[1])[0].1,
        vec![1, 2, 3, 255, 4, 5, 6, 255]
    );
}

/// `security: "tls"` never falls back to clear text: a server that offers only `None` and VNC
/// Authentication is refused before anything is chosen (R5).
#[tokio::test]
async fn a_session_that_demands_encryption_refuses_clear_text() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[2, rfb::SECURITY_NONE, rfb::SECURITY_VNC_AUTH])
            .await;
        // Nothing is chosen: the connection ends instead of going clear.
        assert_eq!(mock.read_until_close().await, Vec::<u8>::new());
    });
    let mut request = request(port);
    request.target.security = VncSecurity::Tls;
    request.password = Some(crate::rdp::native::Password::from("password".to_string()));
    assert_eq!(
        connect(&request).await.err(),
        Some(VncError::EncryptionRequired)
    );
    server.await.expect("the server finishes");
}

/// A port with nothing listening is an unreachable host, typed like RDP's.
#[tokio::test]
async fn a_refused_connection_is_unreachable() {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .expect("bind");
    let port = listener.local_addr().expect("address").port();
    drop(listener);
    let result = connect(&request(port)).await;
    assert_eq!(
        result.err(),
        Some(VncError::Unreachable {
            reason: "refused".to_string()
        })
    );
}

/// What the handshake established is what the rest of the session uses: the version, the security
/// type, the desktop name and the size the server announced.
#[tokio::test]
async fn the_handshake_reports_what_the_server_announced() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_VNC_AUTH]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_VNC_AUTH]);
        mock.send(&[7u8; 16]).await;
        assert_eq!(mock.read(16).await.len(), 16);
        mock.send(&0u32.to_be_bytes()).await;
        assert_eq!(mock.read(1).await, vec![1], "ClientInit shared");
        let name = "mock desktop";
        let mut init = Vec::new();
        init.extend_from_slice(&64u16.to_be_bytes());
        init.extend_from_slice(&48u16.to_be_bytes());
        init.extend_from_slice(&rfb::bgra32_pixel_format());
        init.extend_from_slice(&(name.len() as u32).to_be_bytes());
        init.extend_from_slice(name.as_bytes());
        mock.send(&init).await;
    });
    let mut request = request(port);
    request.password = Some(crate::rdp::native::Password::from("password".to_string()));
    let connected = connect(&request).await.expect("connected");
    assert_eq!(connected.version(), Version::V3_8);
    assert_eq!(connected.security(), rfb::Security::VncAuth);
    assert_eq!(connected.name(), "mock desktop");
    assert_eq!((connected.width(), connected.height()), (64, 48));
    assert_eq!(connected.storage_warning(), None);
    server.await.expect("the server finishes");
}

/// The manager keeps one slot per id and never lets an older attempt take a newer session down.
#[tokio::test]
async fn the_manager_claims_one_slot_per_session() {
    let manager = VncManager::default();
    let attempt = manager.begin("vnc-1").expect("a claim");
    assert_eq!(manager.begin("vnc-1").err(), Some(VncError::AlreadyOpen));
    let task = tokio::spawn(async {});
    assert!(manager.publish(
        "vnc-1",
        attempt.generation,
        task.abort_handle(),
        quality_channel(),
        Arc::new(stats::Stats::new()),
    ));
    assert_eq!(manager.live(), vec!["vnc-1".to_string()]);
    // An attempt that failed after the tab reconnected must not remove the newer session.
    assert!(!manager.take("vnc-1", attempt.generation + 1));
    assert!(manager.take("vnc-1", attempt.generation));
    assert!(manager.live().is_empty());
    let attempt = manager.begin("vnc-2").expect("a claim");
    assert!(!manager.publish(
        "vnc-2",
        attempt.generation + 1,
        task.abort_handle(),
        quality_channel(),
        Arc::new(stats::Stats::new()),
    ));
    assert!(manager.close("vnc-2"));
    assert!(!manager.close("vnc-2"));
}

/// The target reads the session model's own strings (R1): `security` keeps the form's spelling
/// (`ssh-tunnel`), a session that omits a field gets its default, and the password endpoint is the
/// one R18 saves under.
#[test]
fn the_target_reads_the_sessions_fields() {
    let target: VncTarget = serde_json::from_str(
        r#"{"host":"desk.example","port":5901,"username":"ana","security":"ssh-tunnel",
            "tunnelVia":"s1","quality":"lan","viewOnly":true,"sharedSession":false,
            "mode":"embedded","scaling":"fit","clipboard":false}"#,
    )
    .expect("a target with the fields of the session model");
    assert_eq!(target.port, 5901);
    assert_eq!(target.security, VncSecurity::SshTunnel);
    assert!(!target.shared_session);
    assert!(target.view_only);
    assert_eq!(target.address(), "desk.example:5901");
    assert_eq!(target.password_endpoint(), "vnc:ana@desk.example:5901");

    let defaults: VncTarget = serde_json::from_str(r#"{"host":"desk.example"}"#).expect("defaults");
    assert_eq!(defaults.port, 5900);
    assert_eq!(defaults.security, VncSecurity::Auto);
    assert!(defaults.shared_session);
    assert!(!defaults.view_only);
    assert_eq!(defaults.password_endpoint(), "vnc:desk.example:5900");

    // Every security of the form reads, and an IPv6 literal is bracketed.
    for (text, expected) in [
        ("\"auto\"", VncSecurity::Auto),
        ("\"tls\"", VncSecurity::Tls),
        ("\"vencrypt\"", VncSecurity::Vencrypt),
        ("\"ssh-tunnel\"", VncSecurity::SshTunnel),
        ("\"none\"", VncSecurity::None),
    ] {
        assert_eq!(
            serde_json::from_str::<VncSecurity>(text).expect("a security"),
            expected
        );
    }
    let v6: VncTarget = serde_json::from_str(r#"{"host":"::1","port":5902}"#).expect("a target");
    assert_eq!(v6.address(), "[::1]:5902");
    assert_eq!(v6.password_endpoint(), "vnc:[::1]:5902");

    // A target that cannot be used is refused before anything is dialled.
    let blank: VncTarget = serde_json::from_str(r#"{"host":"  "}"#).expect("a target");
    assert!(blank.validate().is_err());
    let violin: VncTarget =
        serde_json::from_str("{\"host\":\"desk.example\",\"port\":0}").expect("a target");
    assert!(violin.validate().is_err());
    let control: VncTarget =
        serde_json::from_str(r#"{"host":"desk\u0000.example"}"#).expect("a target");
    assert!(control.validate().is_err());
}

/// The version enum maps the server's word to what is answered.
#[test]
fn protocol_versions_round_trip() {
    assert_eq!(Version::from_word(b"RFB 003.008\n"), Some(Version::V3_8));
    assert_eq!(Version::from_word(b"RFB 003.007\n"), Some(Version::V3_7));
    assert_eq!(Version::from_word(b"RFB 003.003\n"), Some(Version::V3_3));
    // A newer minor of the same major is spoken as 3.8 (RFC 6143: a client and a server use the
    // lower of the two versions).
    assert_eq!(Version::from_word(b"RFB 003.889\n"), Some(Version::V3_8));
    assert_eq!(Version::from_word(b"RFB 002.000\n"), None);
    assert_eq!(Version::from_word(b"HTTP/1.1 200"), None);
    assert_eq!(Version::V3_8.answer(), b"RFB 003.008\n");
    assert_eq!(Version::V3_7.answer(), b"RFB 003.007\n");
    assert_eq!(Version::V3_3.answer(), b"RFB 003.003\n");
}

// ---------------------------------------------------------------- Tight (V3, encoding 7)

/// How long one Tight decode may take before it counts as hung.
const TIGHT_TIMEOUT: Duration = Duration::from_secs(5);

/// An 8×8 baseline JPEG (4:4:4, quality 100) of the single colour RGB (200, 40, 20), produced by
/// ImageMagick (`convert -size 8x8 xc:'rgb(200,40,20)' -strip -quality 100 -sampling-factor 1x1`),
/// so the decoder is checked against an encoder other than itself.
const JPEG_8X8: [u8; 287] = [
    0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0xFF, 0xDB, 0x00, 0x43, 0x00, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
    0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
    0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
    0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
    0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0xFF, 0xDB, 0x00, 0x43, 0x01, 0x01, 0x01,
    0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
    0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
    0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01,
    0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0xFF, 0xC0,
    0x00, 0x11, 0x08, 0x00, 0x08, 0x00, 0x08, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11,
    0x01, 0xFF, 0xC4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x09, 0xFF, 0xC4, 0x00, 0x14, 0x10, 0x01, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFF, 0xC4, 0x00,
    0x15, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x09, 0x0A, 0xFF, 0xC4, 0x00, 0x14, 0x11, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFF, 0xDA, 0x00, 0x0C, 0x03, 0x01,
    0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3F, 0x00, 0x2B, 0xC6, 0xBA, 0xA4, 0x1F, 0xFF, 0xD9,
];

fn rect(x: u16, y: u16, width: u16, height: u16) -> frames::Rect {
    frames::Rect {
        x,
        y,
        width,
        height,
    }
}

/// A TPIXEL (R, G, B) as the shadow framebuffer holds it: BGRX, opaque.
fn bgrx(rgb: [u8; 3]) -> [u8; 4] {
    [rgb[2], rgb[1], rgb[0], 0xFF]
}

/// Decodes one Tight rectangle body from `bytes` (bounded by [`TIGHT_TIMEOUT`]) and answers how
/// many bytes it left unread: a correct decoder reads exactly its rectangle, so the stream stays in
/// step.
async fn decode_tight(
    framebuffer: &mut Framebuffer,
    state: &mut TightState,
    area: frames::Rect,
    bytes: &[u8],
) -> Result<usize, VncError> {
    let mut reader = bytes;
    // A pool of its own without workers: these are the Tight decoder's own rules, decoded where the
    // test reads them, and the pool's parallelism has its own tests.
    let mut pool = decode::DecodePool::with_workers(0);
    tokio::time::timeout(
        TIGHT_TIMEOUT,
        tight::read_rect(&mut reader, state, framebuffer, area, &mut pool),
    )
    .await
    .expect("the Tight decoder does not hang")?;
    pool.apply_pending(framebuffer).await?;
    Ok(reader.len())
}

/// A Tight compact length (1–3 bytes), written independently of the decoder.
fn compact(length: usize) -> Vec<u8> {
    assert!(length < 1 << 22, "a compact length holds 22 bits");
    let mut bytes = vec![(length & 0x7F) as u8];
    if length > 0x7F {
        bytes[0] |= 0x80;
        bytes.push(((length >> 7) & 0x7F) as u8);
        if length > 0x3FFF {
            bytes[1] |= 0x80;
            bytes.push((length >> 14) as u8);
        }
    }
    bytes
}

/// A server's zlib stream: every chunk ends with a sync flush, as Tight servers send them, and the
/// stream continues across chunks.
struct Deflater(flate2::Compress);

impl Deflater {
    fn new() -> Self {
        Self(flate2::Compress::new(flate2::Compression::default(), true))
    }

    fn chunk(&mut self, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(data.len() * 2 + 1024);
        let before = self.0.total_in();
        self.0
            .compress_vec(data, &mut out, flate2::FlushCompress::Sync)
            .expect("compress");
        assert_eq!(
            (self.0.total_in() - before) as usize,
            data.len(),
            "all input taken"
        );
        out
    }
}

/// The compact length and the bytes of a zlib chunk.
fn zlib_body(deflater: &mut Deflater, data: &[u8]) -> Vec<u8> {
    let compressed = deflater.chunk(data);
    let mut bytes = compact(compressed.len());
    bytes.extend_from_slice(&compressed);
    bytes
}

/// The pixels of `area`, row by row.
fn area_pixels(framebuffer: &Framebuffer, area: frames::Rect) -> Vec<[u8; 4]> {
    let mut pixels = Vec::new();
    for y in area.y..area.y + area.height {
        for x in area.x..area.x + area.width {
            pixels.push(at(framebuffer, x, y));
        }
    }
    pixels
}

/// The framebuffer is still all zeros: a refused rectangle wrote nothing.
fn untouched(framebuffer: &Framebuffer) -> bool {
    framebuffer.pixels().iter().all(|byte| *byte == 0)
}

fn tight_error(stage: &str) -> Result<usize, VncError> {
    Err(VncError::Protocol {
        stage: stage.to_string(),
    })
}

/// Fill (0x8_): one TPIXEL (R, G, B) paints the whole rectangle, and nothing outside it.
#[tokio::test]
async fn tight_fill_paints_the_rectangle() {
    let mut fb = Framebuffer::new(8, 4).expect("framebuffer");
    let mut state = TightState::new();
    let area = rect(2, 1, 3, 2);
    let left = decode_tight(&mut fb, &mut state, area, &[0x80, 200, 40, 20]).await;
    assert_eq!(left, Ok(0));
    assert_eq!(area_pixels(&fb, area), vec![bgrx([200, 40, 20]); 6]);
    assert_eq!(at(&fb, 1, 1), [0, 0, 0, 0]);
    assert_eq!(at(&fb, 5, 2), [0, 0, 0, 0]);
    assert_eq!(at(&fb, 2, 3), [0, 0, 0, 0]);
}

/// Basic Copy with fewer than 12 bytes of data: the TPIXELs follow uncompressed, with or without
/// the explicit filter byte.
#[tokio::test]
async fn tight_basic_copy_under_twelve_bytes_is_raw() {
    let pixels: [[u8; 3]; 3] = [[1, 2, 3], [4, 5, 6], [7, 8, 9]];
    let data: Vec<u8> = pixels.concat();
    for prefix in [vec![0x00u8], vec![0x40, 0x00]] {
        let mut fb = Framebuffer::new(4, 2).expect("framebuffer");
        let mut state = TightState::new();
        let mut bytes = prefix.clone();
        bytes.extend_from_slice(&data);
        let area = rect(1, 1, 3, 1);
        assert_eq!(
            decode_tight(&mut fb, &mut state, area, &bytes).await,
            Ok(0),
            "{prefix:?}"
        );
        assert_eq!(
            area_pixels(&fb, area),
            pixels.iter().copied().map(bgrx).collect::<Vec<_>>(),
            "{prefix:?}"
        );
    }
}

/// Basic Copy with 12 bytes or more: compact length and zlib data on the stream the control byte
/// names (here stream 1).
#[tokio::test]
async fn tight_basic_copy_is_zlib_compressed_from_twelve_bytes() {
    let pixels: Vec<[u8; 3]> = (0..8u8).map(|i| [i * 30, 255 - i, i]).collect();
    let mut deflater = Deflater::new();
    let mut bytes = vec![0x10];
    bytes.extend_from_slice(&zlib_body(&mut deflater, &pixels.concat()));
    let mut fb = Framebuffer::new(6, 3).expect("framebuffer");
    let mut state = TightState::new();
    let area = rect(1, 1, 4, 2);
    assert_eq!(decode_tight(&mut fb, &mut state, area, &bytes).await, Ok(0));
    assert_eq!(
        area_pixels(&fb, area),
        pixels.into_iter().map(bgrx).collect::<Vec<_>>()
    );
}

/// Palette with two colours: one bit per pixel, most significant bit first, each row padded to a
/// whole byte.
#[tokio::test]
async fn tight_two_colour_palette_is_one_bit_per_pixel() {
    let colours = [[10u8, 20, 30], [200, 100, 50]];
    // Row 0: 1 0 1 1 0 0 0 0 | 1 1; row 1: 0 0 0 0 0 0 0 0 | 0 1.
    let bits = [0b1011_0000u8, 0b1100_0000, 0b0000_0000, 0b0100_0000];
    let mut bytes = vec![0x60, 0x01, 0x01];
    bytes.extend_from_slice(&colours.concat());
    bytes.extend_from_slice(&bits);
    let mut fb = Framebuffer::new(10, 2).expect("framebuffer");
    let mut state = TightState::new();
    let area = rect(0, 0, 10, 2);
    assert_eq!(decode_tight(&mut fb, &mut state, area, &bytes).await, Ok(0));
    let expected: Vec<[u8; 4]> = [1, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]
        .iter()
        .map(|index: &usize| bgrx(colours[*index]))
        .collect();
    assert_eq!(area_pixels(&fb, area), expected);
}

/// Palette with more than two colours: one byte per pixel, here zlib-compressed on stream 3. An
/// index past the palette is refused before anything is drawn.
#[tokio::test]
async fn tight_indexed_palette_maps_each_byte() {
    let colours = [[1u8, 2, 3], [40, 50, 60], [250, 128, 7]];
    let indices: Vec<u8> = (0..16u8).map(|i| i % 3).collect();
    let mut deflater = Deflater::new();
    let mut bytes = vec![0x70, 0x01, 0x02];
    bytes.extend_from_slice(&colours.concat());
    bytes.extend_from_slice(&zlib_body(&mut deflater, &indices));
    let mut fb = Framebuffer::new(4, 4).expect("framebuffer");
    let mut state = TightState::new();
    let area = rect(0, 0, 4, 4);
    assert_eq!(decode_tight(&mut fb, &mut state, area, &bytes).await, Ok(0));
    let expected: Vec<[u8; 4]> = indices
        .iter()
        .map(|i| bgrx(colours[usize::from(*i)]))
        .collect();
    assert_eq!(area_pixels(&fb, area), expected);

    // Three raw indices (under 12 bytes), the last one past the three colours.
    let mut bytes = vec![0x40, 0x01, 0x02];
    bytes.extend_from_slice(&colours.concat());
    bytes.extend_from_slice(&[0, 1, 3]);
    let mut fb = Framebuffer::new(4, 4).expect("framebuffer");
    let result = decode_tight(&mut fb, &mut TightState::new(), rect(0, 0, 3, 1), &bytes).await;
    assert_eq!(result, tight_error("tight"));
    assert!(untouched(&fb), "nothing of a refused palette is drawn");
}

/// Gradient: each component is predicted from left + above − above-left (clamped to 0..=255,
/// outside the rectangle counts as 0) and the data is the difference modulo 256.
#[tokio::test]
async fn tight_gradient_filter_reverses_the_prediction() {
    let pixels: Vec<[u8; 3]> = vec![
        [250, 10, 128],
        [255, 0, 127],
        [3, 254, 66],
        [240, 20, 129],
        [0, 255, 1],
        [128, 128, 128],
    ];
    let (width, height) = (3usize, 2usize);
    let sample = |x: isize, y: isize, c: usize| -> i32 {
        if x < 0 || y < 0 {
            0
        } else {
            i32::from(pixels[y as usize * width + x as usize][c])
        }
    };
    let mut data = Vec::new();
    for y in 0..height as isize {
        for x in 0..width as isize {
            for c in 0..3 {
                let predicted = (sample(x - 1, y, c) + sample(x, y - 1, c)
                    - sample(x - 1, y - 1, c))
                .clamp(0, 255);
                data.push((sample(x, y, c) - predicted).rem_euclid(256) as u8);
            }
        }
    }
    let mut deflater = Deflater::new();
    let mut bytes = vec![0x40, 0x02];
    bytes.extend_from_slice(&zlib_body(&mut deflater, &data));
    let mut fb = Framebuffer::new(5, 3).expect("framebuffer");
    let mut state = TightState::new();
    let area = rect(2, 1, 3, 2);
    assert_eq!(decode_tight(&mut fb, &mut state, area, &bytes).await, Ok(0));
    assert_eq!(
        area_pixels(&fb, area),
        pixels.into_iter().map(bgrx).collect::<Vec<_>>()
    );
}

/// The four zlib streams live for the whole session (P4): a second rectangle continues the first
/// one's stream without a zlib header, and the reset bit (bits 0–3) starts a fresh one.
#[tokio::test]
async fn tight_zlib_streams_persist_until_reset() {
    let first: Vec<u8> = (0..12u8).collect();
    let second: Vec<u8> = (100..112u8).collect();
    let third: Vec<u8> = (200..212u8).collect();
    let mut fb = Framebuffer::new(4, 1).expect("framebuffer");
    let mut state = TightState::new();
    let area = rect(0, 0, 4, 1);
    let expect = |data: &[u8]| -> Vec<[u8; 4]> {
        data.chunks_exact(3)
            .map(|rgb| bgrx([rgb[0], rgb[1], rgb[2]]))
            .collect()
    };

    let mut server = Deflater::new();
    let mut bytes = vec![0x00];
    bytes.extend_from_slice(&zlib_body(&mut server, &first));
    assert_eq!(decode_tight(&mut fb, &mut state, area, &bytes).await, Ok(0));
    assert_eq!(area_pixels(&fb, area), expect(&first));

    // The same stream continues: no zlib header in this chunk.
    let mut bytes = vec![0x00];
    bytes.extend_from_slice(&zlib_body(&mut server, &second));
    assert_eq!(decode_tight(&mut fb, &mut state, area, &bytes).await, Ok(0));
    assert_eq!(area_pixels(&fb, area), expect(&second));

    // Another stream (2) is independent of stream 0.
    let mut other = Deflater::new();
    let mut bytes = vec![0x20];
    bytes.extend_from_slice(&zlib_body(&mut other, &first));
    assert_eq!(decode_tight(&mut fb, &mut state, area, &bytes).await, Ok(0));
    assert_eq!(area_pixels(&fb, area), expect(&first));

    // The server restarts stream 0 and says so with bit 0: the chunk opens with a fresh header.
    let mut restarted = Deflater::new();
    let mut bytes = vec![0x01];
    bytes.extend_from_slice(&zlib_body(&mut restarted, &third));
    assert_eq!(decode_tight(&mut fb, &mut state, area, &bytes).await, Ok(0));
    assert_eq!(area_pixels(&fb, area), expect(&third));
}

/// JPEG (0x9_): the blob is decoded and its pixels land in the rectangle as BGRX.
#[tokio::test]
async fn tight_jpeg_is_decoded_into_the_rectangle() {
    let mut bytes = vec![0x90];
    bytes.extend_from_slice(&compact(JPEG_8X8.len()));
    bytes.extend_from_slice(&JPEG_8X8);
    let mut fb = Framebuffer::new(16, 16).expect("framebuffer");
    let mut state = TightState::new();
    let area = rect(4, 4, 8, 8);
    assert_eq!(decode_tight(&mut fb, &mut state, area, &bytes).await, Ok(0));
    for pixel in area_pixels(&fb, area) {
        let close = |value: u8, expected: u8| value.abs_diff(expected) <= 3;
        assert!(
            close(pixel[0], 20) && close(pixel[1], 40) && close(pixel[2], 200) && pixel[3] == 0xFF,
            "BGRX of RGB (200, 40, 20): {pixel:?}"
        );
    }
    assert_eq!(at(&fb, 3, 4), [0, 0, 0, 0]);
    assert_eq!(at(&fb, 12, 11), [0, 0, 0, 0]);
}

/// A JPEG whose size is not the rectangle's is refused before a pixel is written (§9).
#[tokio::test]
async fn tight_jpeg_of_another_size_is_refused() {
    for area in [rect(0, 0, 16, 8), rect(0, 0, 8, 4)] {
        let mut bytes = vec![0x90];
        bytes.extend_from_slice(&compact(JPEG_8X8.len()));
        bytes.extend_from_slice(&JPEG_8X8);
        let mut fb = Framebuffer::new(16, 16).expect("framebuffer");
        let result = decode_tight(&mut fb, &mut TightState::new(), area, &bytes).await;
        assert_eq!(result, tight_error("tightJpeg"), "{area:?}");
        assert!(untouched(&fb), "nothing of a refused JPEG is drawn");
    }
    // Bytes that are not a JPEG are refused the same way.
    let mut bytes = vec![0x90];
    bytes.extend_from_slice(&compact(4));
    bytes.extend_from_slice(&[0xFF, 0xD8, 0x00, 0x00]);
    let mut fb = Framebuffer::new(8, 8).expect("framebuffer");
    let result = decode_tight(&mut fb, &mut TightState::new(), rect(0, 0, 8, 8), &bytes).await;
    assert_eq!(result, tight_error("tightJpeg"));
    assert!(untouched(&fb));
}

/// The compact length is 1, 2 or 3 bytes (7 + 7 + 8 bits), and reads exactly its own bytes.
#[tokio::test]
async fn tight_compact_lengths_take_one_two_or_three_bytes() {
    let cases: [(&[u8], usize); 8] = [
        (&[0x00], 0),
        (&[0x01], 1),
        (&[0x7F], 127),
        (&[0x80, 0x01], 128),
        (&[0xFF, 0x7F], 16_383),
        (&[0x80, 0x80, 0x01], 16_384),
        (&[0x90, 0x8F, 0x02], 0x10 | (0x0F << 7) | (0x02 << 14)),
        (&[0xFF, 0xFF, 0xFF], 4_194_303),
    ];
    for (encoded, expected) in cases {
        let mut bytes = encoded.to_vec();
        bytes.push(0xAB); // the next field: never read by the length
        let mut reader = bytes.as_slice();
        let length = tokio::time::timeout(
            TIGHT_TIMEOUT,
            tight::read_compact_length(&mut reader, usize::MAX),
        )
        .await
        .expect("not hung");
        assert_eq!(length, Ok(expected), "{encoded:02x?}");
        assert_eq!(reader, &[0xAB], "{encoded:02x?} reads exactly its bytes");
        assert_eq!(compact(expected), encoded, "the test's own encoder agrees");
    }
    // Past the caller's cap: refused.
    let mut reader: &[u8] = &[0x80, 0x01];
    let result = tokio::time::timeout(TIGHT_TIMEOUT, tight::read_compact_length(&mut reader, 127))
        .await
        .expect("not hung");
    assert_eq!(
        result,
        Err(VncError::Protocol {
            stage: "tightLength".to_string()
        })
    );
    // A length cut short by the end of the stream is a closed connection.
    let mut reader: &[u8] = &[0x80];
    let result = tokio::time::timeout(
        TIGHT_TIMEOUT,
        tight::read_compact_length(&mut reader, usize::MAX),
    )
    .await
    .expect("not hung");
    assert_eq!(
        result,
        Err(VncError::Connection {
            reason: "closed".to_string()
        })
    );
}

/// A compressed length past what the rectangle can need (its decompressed size plus a small margin,
/// never more than 16 MiB) is refused before its data is read.
#[tokio::test]
async fn tight_compressed_size_is_capped_by_the_rectangle() {
    // A 4×4 Copy needs 48 bytes; 5000 compressed bytes can never be honest.
    assert!(tight::length_cap(48) < 5000);
    assert_eq!(tight::length_cap(usize::MAX / 2), tight::MAX_COMPRESSED);
    assert_eq!(tight::MAX_COMPRESSED, 16 * 1024 * 1024);
    for control in [0x00u8, 0x90] {
        let mut bytes = vec![control];
        bytes.extend_from_slice(&compact(5000));
        let mut fb = Framebuffer::new(4, 4).expect("framebuffer");
        let result = decode_tight(&mut fb, &mut TightState::new(), rect(0, 0, 4, 4), &bytes).await;
        assert_eq!(result, tight_error("tightLength"), "control {control:#04x}");
        assert!(untouched(&fb));
    }
}

/// Decompression stops at exactly the size the rectangle needs: a stream that inflates to more (a
/// zlib bomb) or to less is refused, and nothing is drawn.
#[tokio::test]
async fn tight_decompressed_size_must_match_the_rectangle() {
    // A 4×4 Copy needs 48 bytes; this chunk inflates to 64 KiB.
    let mut deflater = Deflater::new();
    let mut bytes = vec![0x00];
    bytes.extend_from_slice(&zlib_body(&mut deflater, &vec![7u8; 64 * 1024]));
    let mut fb = Framebuffer::new(4, 4).expect("framebuffer");
    let result = decode_tight(&mut fb, &mut TightState::new(), rect(0, 0, 4, 4), &bytes).await;
    assert_eq!(result, tight_error("tightZlib"));
    assert!(untouched(&fb));

    // This one inflates to 20 bytes only.
    let mut deflater = Deflater::new();
    let mut bytes = vec![0x00];
    bytes.extend_from_slice(&zlib_body(&mut deflater, &[9u8; 20]));
    let mut fb = Framebuffer::new(4, 4).expect("framebuffer");
    let result = decode_tight(&mut fb, &mut TightState::new(), rect(0, 0, 4, 4), &bytes).await;
    assert_eq!(result, tight_error("tightZlib"));
    assert!(untouched(&fb));
}

/// Control bytes and filters this client does not know are refused (PNG, the reserved values and
/// an unknown filter id).
#[tokio::test]
async fn tight_unknown_control_bytes_and_filters_are_refused() {
    for bytes in [
        vec![0xA0u8, 0, 0, 0],
        vec![0xB0, 0, 0, 0],
        vec![0xF0, 0, 0, 0],
        vec![0x40, 0x03, 0, 0, 0],
    ] {
        let mut fb = Framebuffer::new(4, 4).expect("framebuffer");
        let result = decode_tight(&mut fb, &mut TightState::new(), rect(0, 0, 1, 1), &bytes).await;
        assert_eq!(result, tight_error("tight"), "{bytes:02x?}");
        assert!(untouched(&fb));
    }
}

/// `SetEncodings` puts Tight first, then ZRLE and Hextile, before CopyRect and Raw (R9), names
/// ExtendedDesktopSize (R10), and carries the Tight hints of the session's quality: the JPEG quality
/// level, the fine-grained quality, the subsampling level and the compression level. The lossless
/// level sends none of the three JPEG pseudo-encodings, which is what turns JPEG off (R9).
#[test]
fn set_encodings_prefers_tight_and_carries_the_quality_levels() {
    let decode = |message: &[u8]| -> Vec<i32> {
        assert_eq!(message[0], 2, "SetEncodings");
        let count = usize::from(u16::from_be_bytes([message[2], message[3]]));
        assert_eq!(message.len(), 4 + count * 4);
        message[4..]
            .chunks_exact(4)
            .map(|chunk| i32::from_be_bytes(chunk.try_into().expect("four bytes")))
            .collect()
    };
    let quality = quality::Level::High;
    let encodings = decode(&rfb::set_encodings(&quality.encodings()));
    assert_eq!(
        encodings,
        vec![
            rfb::ENCODING_TIGHT,
            // V5: ZRLE and Hextile follow Tight and lead CopyRect and Raw (R9).
            rfb::ENCODING_ZRLE,
            rfb::ENCODING_HEXTILE,
            rfb::ENCODING_COPY_RECT,
            rfb::ENCODING_RAW,
            rfb::ENCODING_DESKTOP_SIZE,
            // R10: the screen layout the pane may change.
            rfb::ENCODING_EXTENDED_DESKTOP_SIZE,
            // R13: DesktopName (-307).
            rfb::ENCODING_DESKTOP_NAME,
            // R9's Tight hints: JPEG level 9, fine-grained 95, subsampling 1X, compression 1.
            -32 + 9,
            rfb::ENCODING_FINE_GRAINED_QUALITY_0 + 95,
            rfb::ENCODING_SUBSAMPLING_1X,
            -256 + 1,
            // R8: Cursor With Alpha, then Cursor, then XCursor.
            -314,
            -239,
            -240,
            // R7: Continuous Updates and Fence.
            -313,
            -312,
            // R11 (V4), after every earlier entry: QEMU Extended Key Event, QEMU Pointer Motion
            // Change, QEMU LED State, ExtendedMouseButtons.
            -258,
            -257,
            -261,
            -316,
            // R12 (V9): Extended Clipboard and ClipboardAvailability.
            rfb::ENCODING_EXTENDED_CLIPBOARD,
            rfb::ENCODING_CLIPBOARD_AVAILABILITY,
        ]
    );
    for (level, jpeg, fine, subsampling, compression) in [
        (
            quality::Level::High,
            Some(9),
            95,
            rfb::ENCODING_SUBSAMPLING_1X,
            1,
        ),
        (
            quality::Level::Medium,
            Some(7),
            80,
            rfb::ENCODING_SUBSAMPLING_2X,
            6,
        ),
        (
            quality::Level::Low,
            Some(4),
            30,
            rfb::ENCODING_SUBSAMPLING_4X,
            7,
        ),
    ] {
        let encodings = decode(&rfb::set_encodings(&level.encodings()));
        let jpeg = jpeg.expect("a JPEG level");
        assert!(
            encodings.contains(&(-32 + jpeg)),
            "{level:?}: {encodings:?}"
        );
        assert!(
            encodings.contains(&(rfb::ENCODING_FINE_GRAINED_QUALITY_0 + fine)),
            "{level:?}: {encodings:?}"
        );
        assert!(encodings.contains(&subsampling), "{level:?}: {encodings:?}");
        assert!(
            encodings.contains(&(-256 + compression)),
            "{level:?}: {encodings:?}"
        );
    }
    // R9's lossless level: no JPEG quality level, no fine-grained quality and no subsampling.
    let lossless = decode(&rfb::set_encodings(&quality::Level::Lossless.encodings()));
    let is_jpeg_hint = |encoding: &i32| {
        (-32..=-23).contains(encoding)
            || (rfb::ENCODING_FINE_GRAINED_QUALITY_0..=rfb::ENCODING_FINE_GRAINED_QUALITY_0 + 100)
                .contains(encoding)
            || (rfb::ENCODING_SUBSAMPLING_1X..=-763).contains(encoding)
    };
    assert!(!lossless.iter().any(is_jpeg_hint), "{lossless:?}");
    assert!(
        lossless.contains(&rfb::ENCODING_TIGHT),
        "still Tight: {lossless:?}"
    );
    // Levels past their range are clamped to the last pseudo-encoding of it.
    let clamped = decode(&rfb::set_encodings(&rfb::Encodings {
        fine: 200,
        subsampling: rfb::Subsampling::X1,
        jpeg: Some(200),
        compression: 12,
    }));
    assert!(
        clamped.contains(&-23) && clamped.contains(&-412) && clamped.contains(&-247),
        "{clamped:?}"
    );
    // The session model's spellings read, and an unknown one falls back to auto (R1).
    for (text, expected) in [
        ("\"auto\"", VncQuality::Auto),
        ("\"lan\"", VncQuality::Lan),
        ("\"broadband\"", VncQuality::Broadband),
        ("\"low\"", VncQuality::Low),
        ("\"satellite\"", VncQuality::Auto),
    ] {
        assert_eq!(
            serde_json::from_str::<VncQuality>(text).expect("a quality"),
            expected
        );
    }
    // R9's four levels are what the target's three fixed choices and the menu's four names reach.
    for (quality, expected) in [
        (VncQuality::Auto, quality::Mode::Auto),
        (VncQuality::Lan, quality::Mode::Manual(quality::Level::High)),
        (
            VncQuality::Broadband,
            quality::Mode::Manual(quality::Level::Medium),
        ),
        (VncQuality::Low, quality::Mode::Manual(quality::Level::Low)),
    ] {
        assert_eq!(quality.mode(), expected, "{quality:?}");
    }
    assert_eq!(
        quality::Mode::parse("lossless"),
        quality::Mode::Manual(quality::Level::Lossless)
    );
}

/// A session against the mock: SetEncodings asks for Tight first, and Tight rectangles (a fill and
/// a zlib Copy over part of it, applied in the server's order) reach the tab as one `KIND_RECTS`
/// message.
#[tokio::test]
async fn a_tight_update_reaches_the_tab_as_rectangles() {
    let session = async {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let mut mock = Mock::accept(&listener).await;
            mock.send(b"RFB 003.008\n").await;
            assert_eq!(mock.read(12).await, b"RFB 003.008\n");
            mock.send(&[1, rfb::SECURITY_NONE]).await;
            assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
            mock.send(&0u32.to_be_bytes()).await;
            assert_eq!(mock.read(1).await, vec![1], "ClientInit");
            mock.server_init(4, 2, "mock desktop").await;
            mock.expect_pixel_format().await;
            let encodings = mock.expect_encodings().await;
            let position = |encoding: i32| encodings.iter().position(|e| *e == encoding);
            assert_eq!(
                position(rfb::ENCODING_TIGHT),
                Some(0),
                "Tight first: {encodings:?}"
            );
            assert!(position(rfb::ENCODING_COPY_RECT) < position(rfb::ENCODING_RAW));
            assert!(!mock.expect_request().await.0);

            let mut update = update_header(2);
            for value in [0u16, 0, 4, 2] {
                update.extend_from_slice(&value.to_be_bytes());
            }
            update.extend_from_slice(&rfb::ENCODING_TIGHT.to_be_bytes());
            update.extend_from_slice(&[0x80, 9, 8, 7]);
            for value in [0u16, 1, 4, 1] {
                update.extend_from_slice(&value.to_be_bytes());
            }
            update.extend_from_slice(&rfb::ENCODING_TIGHT.to_be_bytes());
            update.push(0x00);
            let row: Vec<u8> = (1..=12u8).collect();
            update.extend_from_slice(&zlib_body(&mut Deflater::new(), &row));
            mock.send(&update).await;
            assert!(mock.expect_request().await.0);
        });
        let (result, frames) = run_session(port).await;
        server.await.expect("the server finishes");
        (result, frames)
    };
    let (result, frames) = tokio::time::timeout(TEST_TIMEOUT, session)
        .await
        .expect("the Tight session does not hang");
    assert_eq!(result, Ok(()));
    assert_eq!(size_of(&frames[0]), (4, 2));
    assert_eq!(frames.len(), 2, "one message for the update");
    let rects = rectangles(&frames[1]);
    let mut picture = vec![0u8; 4 * 2 * 4];
    for (area, pixels) in rects {
        for row in 0..usize::from(area.height) {
            let start = ((usize::from(area.y) + row) * 4 + usize::from(area.x)) * 4;
            let length = usize::from(area.width) * 4;
            picture[start..start + length]
                .copy_from_slice(&pixels[row * length..(row + 1) * length]);
        }
    }
    let mut expected = Vec::new();
    expected.extend_from_slice(&[7, 8, 9, 255].repeat(4));
    for rgb in (1..=12u8).collect::<Vec<_>>().chunks_exact(3) {
        expected.extend_from_slice(&bgrx([rgb[0], rgb[1], rgb[2]]));
    }
    assert_eq!(picture, expected);
}

// ---------------------------------------------------------------- Continuous Updates, Fence (R7)

/// How long one V3 session test may take before it counts as hung.
const V3_TIMEOUT: Duration = Duration::from_secs(5);
/// Fence flags (rfbproto §7.7.5), spelled out here independently of the client.
const FENCE_BLOCK_BEFORE: u32 = 0x0000_0001;
const FENCE_BLOCK_AFTER: u32 = 0x0000_0002;
const FENCE_SYNC_NEXT: u32 = 0x0000_0004;
const FENCE_REQUEST: u32 = 0x8000_0000;

/// Runs `test` within [`V3_TIMEOUT`]: a session or a mock that waits forever fails here.
async fn bounded<T>(test: impl std::future::Future<Output = T>) -> T {
    tokio::time::timeout(V3_TIMEOUT, test)
        .await
        .expect("the test does not hang")
}

impl Mock<TcpStream> {
    /// The whole opening of a `None` session of `width` × `height`, up to the first
    /// (non-incremental) request; answers the encodings the client asked for.
    async fn open(listener: &TcpListener, width: u16, height: u16) -> (Self, Vec<i32>) {
        let mut mock = Mock::accept(listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        assert_eq!(mock.read(1).await, vec![1], "ClientInit");
        mock.server_init(width, height, "mock desktop").await;
        mock.expect_pixel_format().await;
        let encodings = mock.expect_encodings().await;
        let (incremental, x, y, w, h) = mock.expect_request().await;
        assert!(!incremental, "the first request is not incremental");
        assert_eq!((x, y, w, h), (0, 0, width, height));
        (mock, encodings)
    }

    /// One `EnableContinuousUpdates` (client message 150): (enable, x, y, width, height).
    async fn expect_enable(&mut self) -> (bool, u16, u16, u16, u16) {
        let message = self.read(10).await;
        assert_eq!(message[0], 150, "EnableContinuousUpdates, got {message:?}");
        let field = |at: usize| u16::from_be_bytes([message[at], message[at + 1]]);
        (message[1] != 0, field(2), field(4), field(6), field(8))
    }

    /// One client `Fence` (message 248): (flags, payload).
    async fn expect_fence(&mut self) -> (u32, Vec<u8>) {
        let head = self.read(9).await;
        assert_eq!(head[0], 248, "Fence, got {head:?}");
        assert_eq!(&head[1..4], &[0, 0, 0], "padding");
        let flags = u32::from_be_bytes(head[4..8].try_into().expect("flags"));
        let payload = self.read(usize::from(head[8])).await;
        (flags, payload)
    }

    /// Closes the server's side and answers every byte the client sent after that point: a client
    /// that sends nothing more answers an empty list.
    async fn finish(mut self) -> Vec<u8> {
        self.stream.shutdown().await.expect("shutdown");
        let mut rest = Vec::new();
        let _ = self.stream.read_to_end(&mut rest).await;
        rest
    }
}

/// A server `Fence` (message 248) with `flags` and `payload`; the length byte is the payload's,
/// whatever it is, so an oversized one can be built.
fn server_fence(flags: u32, payload: &[u8]) -> Vec<u8> {
    let mut bytes = vec![248, 0, 0, 0];
    bytes.extend_from_slice(&flags.to_be_bytes());
    bytes.push(u8::try_from(payload.len()).expect("a length byte"));
    bytes.extend_from_slice(payload);
    bytes
}

/// `EndOfContinuousUpdates` (server message 150): the type byte alone.
const END_OF_CONTINUOUS_UPDATES: [u8; 1] = [150];

/// A `DesktopSize` rectangle of `width` × `height`.
fn desktop_size(width: u16, height: u16) -> Vec<u8> {
    let mut bytes = Vec::new();
    for value in [0u16, 0, width, height] {
        bytes.extend_from_slice(&value.to_be_bytes());
    }
    bytes.extend_from_slice(&rfb::ENCODING_DESKTOP_SIZE.to_be_bytes());
    bytes
}

/// R7 with a server that confirms both extensions: after the first update the client enables
/// continuous updates for the whole framebuffer and stops asking for updates; a `DesktopSize`
/// change re-enables them at the new size, still without a `FramebufferUpdateRequest`.
#[tokio::test]
async fn continuous_updates_replace_the_request_pipeline() {
    let (result, frames) = bounded(async {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let (mut mock, _) = Mock::open(&listener, 8, 4).await;
            // TigerVNC confirms Fence with a fence of its own and Continuous Updates with
            // EndOfContinuousUpdates, both straight after SetEncodings.
            mock.send(&server_fence(FENCE_REQUEST, &[])).await;
            assert_eq!(mock.expect_fence().await, (0, Vec::new()));
            mock.send(&END_OF_CONTINUOUS_UPDATES).await;
            // The first update: its pipelined request still goes out (continuous mode is not on
            // yet), and once it is applied the client enables continuous updates.
            let mut update = update_header(1);
            update.extend_from_slice(&raw_rect(0, 0, &[[1, 2, 3, 0]]));
            mock.send(&update).await;
            let (incremental, _, _, w, h) = mock.expect_request().await;
            assert!(incremental);
            assert_eq!((w, h), (8, 4));
            assert_eq!(mock.expect_enable().await, (true, 0, 0, 8, 4));
            // Continuous: the server pushes, and the client asks for nothing.
            let mut update = update_header(1);
            update.extend_from_slice(&raw_rect(1, 1, &[[4, 5, 6, 0]]));
            mock.send(&update).await;
            // A resize re-enables continuous updates at the new size: the next bytes the client
            // sends are that, not a request for the update above.
            let mut update = update_header(1);
            update.extend_from_slice(&desktop_size(6, 3));
            mock.send(&update).await;
            assert_eq!(mock.expect_enable().await, (true, 0, 0, 6, 3));
            let mut update = update_header(1);
            update.extend_from_slice(&raw_rect(0, 2, &[[7, 8, 9, 0]]));
            mock.send(&update).await;
            assert_eq!(
                mock.finish().await,
                Vec::<u8>::new(),
                "no request while continuous"
            );
        });
        let outcome = run_session(port).await;
        server.await.expect("the server finishes");
        outcome
    })
    .await;
    assert_eq!(result, Ok(()));
    assert_eq!(size_of(&frames[0]), (8, 4));
    assert_eq!(rectangles(&frames[1])[0].1, vec![1, 2, 3, 255]);
    assert_eq!(rectangles(&frames[2])[0].1, vec![4, 5, 6, 255]);
    assert_eq!(size_of(&frames[3]), (6, 3));
    let resized = rectangles(&frames[4]);
    assert_eq!(
        resized[0].0,
        frames::Rect {
            x: 0,
            y: 0,
            width: 6,
            height: 3
        },
        "the resized picture is sent whole"
    );
    assert_eq!(rectangles(&frames[5])[0].1, vec![7, 8, 9, 255]);
    assert_eq!(frames.len(), 6);
}

/// R7's fallback: a server without Continuous Updates keeps V2's pipeline, one incremental request
/// per update, and never sees an `EnableContinuousUpdates`.
#[tokio::test]
async fn without_continuous_updates_the_request_pipeline_stays() {
    let (result, _frames) = bounded(async {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let (mut mock, _) = Mock::open(&listener, 4, 2).await;
            for value in 1..=3u8 {
                let mut update = update_header(1);
                update.extend_from_slice(&raw_rect(0, 0, &[[value, value, value, 0]]));
                mock.send(&update).await;
                let (incremental, x, y, w, h) = mock.expect_request().await;
                assert!(incremental, "update {value}");
                assert_eq!((x, y, w, h), (0, 0, 4, 2));
            }
            assert_eq!(
                mock.finish().await,
                Vec::<u8>::new(),
                "nothing else is sent"
            );
        });
        let outcome = run_session(port).await;
        server.await.expect("the server finishes");
        outcome
    })
    .await;
    assert_eq!(result, Ok(()));
}

/// R7: Continuous Updates are only used once Fence is confirmed too (TigerVNC refuses them to a
/// client without Fence), so `EndOfContinuousUpdates` alone keeps the request pipeline.
#[tokio::test]
async fn continuous_updates_wait_for_a_server_fence() {
    let (result, _frames) = bounded(async {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let (mut mock, _) = Mock::open(&listener, 4, 2).await;
            mock.send(&END_OF_CONTINUOUS_UPDATES).await;
            for value in 1..=2u8 {
                let mut update = update_header(1);
                update.extend_from_slice(&raw_rect(0, 0, &[[value, value, value, 0]]));
                mock.send(&update).await;
                assert!(mock.expect_request().await.0, "update {value}");
            }
            assert_eq!(
                mock.finish().await,
                Vec::<u8>::new(),
                "never enabled without a fence"
            );
        });
        let outcome = run_session(port).await;
        server.await.expect("the server finishes");
        outcome
    })
    .await;
    assert_eq!(result, Ok(()));
}

/// A fence with the Request bit is answered with the same payload, the flags this client honours
/// (BlockBefore and BlockAfter) and Request cleared; SyncNext and unknown bits are cleared too. A
/// fence without Request (a reply) is not answered.
#[tokio::test]
async fn a_fence_request_is_echoed_with_request_cleared() {
    let (result, _frames) = bounded(async {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let (mut mock, _) = Mock::open(&listener, 4, 2).await;
            let payload: Vec<u8> = (0..64u8).collect();
            let flags =
                FENCE_REQUEST | FENCE_BLOCK_BEFORE | FENCE_BLOCK_AFTER | FENCE_SYNC_NEXT | 0x100;
            mock.send(&server_fence(flags, &payload)).await;
            let (answered, echoed) = mock.expect_fence().await;
            assert_eq!(answered, FENCE_BLOCK_BEFORE | FENCE_BLOCK_AFTER);
            assert_eq!(echoed, payload);
            mock.send(&server_fence(
                FENCE_REQUEST | FENCE_BLOCK_BEFORE,
                &[9, 8, 7],
            ))
            .await;
            assert_eq!(
                mock.expect_fence().await,
                (FENCE_BLOCK_BEFORE, vec![9, 8, 7])
            );
            // A reply-shaped fence gets no answer: the next thing the client sends is the
            // request of the update that follows.
            mock.send(&server_fence(FENCE_BLOCK_BEFORE, &[1])).await;
            let mut update = update_header(1);
            update.extend_from_slice(&raw_rect(0, 0, &[[1, 1, 1, 0]]));
            mock.send(&update).await;
            assert!(mock.expect_request().await.0);
            assert_eq!(mock.finish().await, Vec::<u8>::new());
        });
        let outcome = run_session(port).await;
        server.await.expect("the server finishes");
        outcome
    })
    .await;
    assert_eq!(result, Ok(()));
}

/// A fence payload over 64 bytes ends the session with a protocol error (rfbproto bounds it, §9).
#[tokio::test]
async fn a_fence_payload_over_64_bytes_ends_the_session() {
    let (result, frames) = bounded(async {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let (mut mock, _) = Mock::open(&listener, 4, 2).await;
            mock.send(&server_fence(FENCE_REQUEST, &[0u8; 65])).await;
            assert_eq!(
                mock.finish().await,
                Vec::<u8>::new(),
                "no reply to a refused fence"
            );
        });
        let outcome = run_session(port).await;
        server.await.expect("the server finishes");
        outcome
    })
    .await;
    assert_eq!(
        result,
        Err(VncError::Protocol {
            stage: "fence".to_string()
        })
    );
    assert_eq!(frames.len(), 1, "only the initial size");
}

// ---------------------------------------------------------------- local cursor (R8)

/// The wire kind of a cursor message (P1 header, then `[u16 w][u16 h][u16 hot_x][u16 hot_y]` and
/// straight RGBA), spelled out independently of the client.
const CURSOR_KIND: u8 = 7;

/// A rectangle header: position, size and encoding.
fn rect_header(x: u16, y: u16, width: u16, height: u16, encoding: i32) -> Vec<u8> {
    let mut bytes = Vec::new();
    for value in [x, y, width, height] {
        bytes.extend_from_slice(&value.to_be_bytes());
    }
    bytes.extend_from_slice(&encoding.to_be_bytes());
    bytes
}

/// The (width, height, hot_x, hot_y, rgba) of a cursor message, after checking its P1 header.
fn cursor_of(message: &[u8]) -> (u16, u16, u16, u16, Vec<u8>) {
    assert_eq!(message[0], CURSOR_KIND, "kind");
    assert_eq!(frames::surface_of(message), Some(0), "surface 0 (P1)");
    let field = |at: usize| u16::from_le_bytes([message[at], message[at + 1]]);
    let at = frames::HEADER_LEN;
    let (width, height) = (field(at), field(at + 2));
    let rgba = message[at + 8..].to_vec();
    assert_eq!(
        rgba.len(),
        usize::from(width) * usize::from(height) * 4,
        "pixel bytes"
    );
    (width, height, field(at + 4), field(at + 6), rgba)
}

/// Runs a session that receives each of `rects` (cursor rectangles) as its own update, and answers
/// the session's result and the frames it delivered.
async fn cursor_session(rects: Vec<Vec<u8>>) -> (Result<(), VncError>, Vec<Vec<u8>>) {
    bounded(async {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let (mut mock, encodings) = Mock::open(&listener, 4, 4).await;
            let position = |encoding: i32| encodings.iter().position(|e| *e == encoding);
            // R8: Cursor With Alpha, then Cursor, then XCursor.
            assert!(position(-314).is_some(), "Cursor With Alpha: {encodings:?}");
            assert!(position(-314) < position(-239) && position(-239) < position(-240));
            for rect in rects {
                let mut update = update_header(1);
                update.extend_from_slice(&rect);
                mock.send(&update).await;
                assert!(mock.expect_request().await.0);
            }
            let _ = mock.finish().await;
        });
        let outcome = run_session(port).await;
        server.await.expect("the server finishes");
        outcome
    })
    .await
}

/// Cursor With Alpha carries a Raw RGBA rectangle with pre-multiplied alpha; the tab gets straight
/// RGBA, the hot spot from the rectangle's position, and the exact P1 bytes.
#[tokio::test]
async fn cursor_with_alpha_reaches_the_tab_as_straight_rgba() {
    let mut rect = rect_header(1, 0, 3, 1, -314);
    rect.extend_from_slice(&rfb::ENCODING_RAW.to_be_bytes());
    // Opaque, half transparent (pre-multiplied), fully transparent.
    rect.extend_from_slice(&[10, 20, 30, 255, 100, 50, 0, 128, 0, 0, 0, 0]);
    let (result, frames) = cursor_session(vec![rect]).await;
    assert_eq!(result, Ok(()));
    assert_eq!(
        frames.len(),
        2,
        "the size, then the cursor (a cursor damages no pixel)"
    );
    let message = &frames[1];
    let rgba = [10u8, 20, 30, 255, 199, 100, 0, 128, 0, 0, 0, 0];
    let mut expected = vec![CURSOR_KIND, 0, 0, 0, 0];
    expected.extend_from_slice(&message[5..13]); // ts_ns, the session's clock
    expected.extend_from_slice(&[3, 0, 1, 0, 1, 0, 0, 0]); // w 3, h 1, hot (1, 0)
    expected.extend_from_slice(&rgba);
    assert_eq!(message, &expected);
    assert_eq!(cursor_of(message), (3, 1, 1, 0, rgba.to_vec()));
    assert_eq!(frames::KIND_CURSOR, CURSOR_KIND);
}

/// Cursor carries pixels in the session's pixel format (BGRX) and a 1-bit mask whose rows are
/// padded to whole bytes; masked-out pixels become transparent.
#[tokio::test]
async fn cursor_pixels_and_mask_become_rgba() {
    // 9 × 2: each mask row takes two bytes, the second padded.
    let mut rect = rect_header(2, 1, 9, 2, -239);
    let pixel = |index: u8| [index, index + 1, index + 2, 0]; // B, G, R, X
    for index in 0..18u8 {
        rect.extend_from_slice(&pixel(index * 3));
    }
    // Row 0: pixels 0, 2 and 8 visible; row 1: pixels 1 and 7.
    rect.extend_from_slice(&[0b1010_0000, 0b1000_0000, 0b0100_0001, 0b0000_0000]);
    let (result, frames) = cursor_session(vec![rect]).await;
    assert_eq!(result, Ok(()));
    let (width, height, hot_x, hot_y, rgba) = cursor_of(&frames[1]);
    assert_eq!((width, height, hot_x, hot_y), (9, 2, 2, 1));
    let visible = [0usize, 2, 8, 9 + 1, 9 + 7];
    for index in 0..18usize {
        let got = &rgba[index * 4..index * 4 + 4];
        let base = u8::try_from(index * 3).expect("small");
        if visible.contains(&index) {
            assert_eq!(got, &[base + 2, base + 1, base, 255], "pixel {index}");
        } else {
            assert_eq!(got, &[0, 0, 0, 0], "pixel {index}");
        }
    }
}

/// XCursor carries a foreground and a background colour, then the image and mask bitmaps.
#[tokio::test]
async fn xcursor_bitmaps_become_rgba() {
    let mut rect = rect_header(2, 1, 3, 2, -240);
    rect.extend_from_slice(&[255, 0, 0]); // foreground: red
    rect.extend_from_slice(&[0, 0, 255]); // background: blue
    rect.extend_from_slice(&[0b1000_0000, 0b0110_0000]); // image
    rect.extend_from_slice(&[0b1100_0000, 0b0110_0000]); // mask
    let (result, frames) = cursor_session(vec![rect]).await;
    assert_eq!(result, Ok(()));
    let (width, height, hot_x, hot_y, rgba) = cursor_of(&frames[1]);
    assert_eq!((width, height, hot_x, hot_y), (3, 2, 2, 1));
    let red = [255u8, 0, 0, 255];
    let blue = [0u8, 0, 255, 255];
    let clear = [0u8; 4];
    let expected: Vec<u8> = [red, blue, clear, clear, red, red].concat();
    assert_eq!(rgba, expected);
}

/// A 0 × 0 cursor in any of the three encodings is a hidden cursor: the tab gets an empty shape.
/// 256 × 256, the largest R8 allows, is accepted.
#[tokio::test]
async fn hidden_and_largest_cursors_are_accepted() {
    let mut alpha = rect_header(0, 0, 0, 0, -314);
    alpha.extend_from_slice(&rfb::ENCODING_RAW.to_be_bytes());
    let plain = rect_header(0, 0, 0, 0, -239);
    let xcursor = rect_header(0, 0, 0, 0, -240);
    let mut largest = rect_header(0, 0, 256, 256, -240);
    largest.extend_from_slice(&[1, 2, 3, 4, 5, 6]);
    largest.extend_from_slice(&vec![0xFF; 32 * 256]);
    largest.extend_from_slice(&vec![0xFF; 32 * 256]);
    let (result, frames) = cursor_session(vec![alpha, plain, xcursor, largest]).await;
    assert_eq!(result, Ok(()));
    assert_eq!(frames.len(), 5, "the size and four cursors");
    for message in &frames[1..4] {
        assert_eq!(cursor_of(message), (0, 0, 0, 0, Vec::new()));
    }
    let (width, height, _, _, rgba) = cursor_of(&frames[4]);
    assert_eq!((width, height), (256, 256));
    assert!(rgba.chunks_exact(4).all(|pixel| pixel == [1, 2, 3, 255]));
}

/// A cursor past 256 on either side is a protocol error, refused before anything is allocated.
#[tokio::test]
async fn a_cursor_past_256_is_refused() {
    for encoding in [-314, -239, -240] {
        let (result, frames) = bounded(async {
            let (listener, port) = listening().await;
            let server = tokio::spawn(async move {
                let (mut mock, _) = Mock::open(&listener, 4, 4).await;
                let mut update = update_header(1);
                update.extend_from_slice(&rect_header(0, 0, 257, 1, encoding));
                mock.send(&update).await;
                let _ = mock.finish().await;
            });
            let outcome = run_session(port).await;
            server.await.expect("the server finishes");
            outcome
        })
        .await;
        assert_eq!(
            result,
            Err(VncError::Protocol {
                stage: "cursor".to_string()
            }),
            "encoding {encoding}"
        );
        assert!(frames.iter().all(|message| message[0] != CURSOR_KIND));
    }
}

/// The transport may drop a cursor message while the tab is behind (it is not a kept message), so
/// a resync sends the last shape again with the whole picture. A hot spot outside the shape is
/// clamped into it.
#[tokio::test]
async fn a_resync_sends_the_cursor_again() {
    let (result, frames) = bounded(async {
        let (listener, port) = listening().await;
        let (resync, resynced) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            let (mut mock, _) = Mock::open(&listener, 4, 4).await;
            let mut update = update_header(1);
            // A 1 × 1 shape whose hot spot (5, 9) lies outside it.
            update.extend_from_slice(&rect_header(5, 9, 1, 1, -239));
            update.extend_from_slice(&[30, 20, 10, 0, 0b1000_0000]);
            mock.send(&update).await;
            assert!(mock.expect_request().await.0);
            resync.send(()).expect("the test waits");
            let (incremental, _, _, w, h) = mock.expect_request().await;
            assert!(!incremental, "the resync asks for the whole desktop");
            assert_eq!((w, h), (4, 4));
            let _ = mock.finish().await;
        });
        let connected = connect(&request(port)).await.expect("connected");
        let queue = FrameQueue::new(FRAME_BUDGET);
        let sink: Arc<dyn FrameSink> = queue.clone();
        let (controls, receiver) = mpsc::channel(8);
        let running = tokio::spawn(session::run(connected, sink, receiver));
        resynced.await.expect("the cursor arrived");
        controls
            .send(Control::Resync)
            .await
            .expect("ask for a resync");
        let result = running.await.expect("the session task");
        server.await.expect("the server finishes");
        (result, drain(&queue))
    })
    .await;
    assert_eq!(result, Ok(()));
    let cursors: Vec<_> = frames
        .iter()
        .filter(|message| message[0] == CURSOR_KIND)
        .map(|message| cursor_of(message))
        .collect();
    let shape = (1, 1, 0, 0, vec![10, 20, 30, 255]);
    assert_eq!(cursors, vec![shape.clone(), shape]);
}

// ---------------------------------------------------------------- pointer and keyboard (R11, V4)

/// A `PointerEvent` (client message 5) in the standard format, spelled out independently of the
/// client: `[5][mask][u16 x][u16 y]`, big-endian.
fn pointer(mask: u8, x: u16, y: u16) -> Vec<u8> {
    let mut bytes = vec![5, mask];
    bytes.extend_from_slice(&x.to_be_bytes());
    bytes.extend_from_slice(&y.to_be_bytes());
    bytes
}

/// A `KeyEvent` (client message 4): `[4][down][0][0][u32 keysym]`.
fn key_event(down: bool, keysym: u32) -> Vec<u8> {
    let mut bytes = vec![4, u8::from(down), 0, 0];
    bytes.extend_from_slice(&keysym.to_be_bytes());
    bytes
}

/// A QEMU Extended Key Event (client message 255, submessage 0):
/// `[255][0][u16 down][u32 keysym][u32 XT keycode]`.
fn qemu_key(down: bool, keysym: u32, keycode: u32) -> Vec<u8> {
    let mut bytes = vec![255, 0];
    bytes.extend_from_slice(&u16::from(down).to_be_bytes());
    bytes.extend_from_slice(&keysym.to_be_bytes());
    bytes.extend_from_slice(&keycode.to_be_bytes());
    bytes
}

/// A scancode press or release as the tab sends it.
fn key(code: u8, extended: bool, released: bool) -> InputEvent {
    InputEvent::Key {
        code,
        extended,
        extended1: false,
        released,
    }
}

fn press_and_release(code: u8, extended: bool) -> [InputEvent; 2] {
    [key(code, extended, false), key(code, extended, true)]
}

fn button(button: Button, x: u16, y: u16, released: bool) -> InputEvent {
    InputEvent::Button {
        button,
        x,
        y,
        released,
    }
}

fn wheel(delta: i16, horizontal: bool) -> InputEvent {
    InputEvent::Wheel {
        x: 1,
        y: 1,
        delta,
        horizontal,
    }
}

/// One update carrying the pseudo-rectangles a server confirms its extensions with.
fn pseudo_update(rects: &[(i32, u16, &[u8])]) -> Vec<u8> {
    let mut update = update_header(u16::try_from(rects.len()).expect("a few rectangles"));
    for (encoding, x, payload) in rects {
        // QEMU names the whole screen in these rectangles; nothing of it is a picture.
        update.extend_from_slice(&rect_header(*x, 0, 8, 4, *encoding));
        update.extend_from_slice(payload);
    }
    update
}

impl Mock<TcpStream> {
    /// Confirms `rects` (see [`pseudo_update`]) and takes the request the update starts.
    async fn confirm(&mut self, rects: &[(i32, u16, &[u8])]) {
        self.send(&pseudo_update(rects)).await;
        assert!(
            self.expect_request().await.0,
            "the update's pipelined request"
        );
    }

    /// The next client message is a non-incremental request: the resync the test sent after its
    /// input, so nothing of that input reached the server.
    async fn expect_resync(&mut self) {
        let (incremental, x, y, w, h) = self.expect_request().await;
        assert!(!incremental, "the resync's request, not input");
        assert_eq!((x, y, w, h), (0, 0, 8, 4));
    }
}

/// Runs an 8 × 4 session whose mock runs `script` after the opening; the test's `controls` reach
/// the session once the script says it is ready. Answers the session's result and its frames.
async fn input_session<S, F>(
    view_only: bool,
    controls: Vec<Control>,
    script: S,
) -> (Result<(), VncError>, Vec<Vec<u8>>)
where
    S: FnOnce(Mock, tokio::sync::oneshot::Sender<()>) -> F + Send + 'static,
    F: std::future::Future<Output = ()> + Send + 'static,
{
    bounded(async move {
        let (listener, port) = listening().await;
        let (ready, readied) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            let (mock, _) = Mock::open(&listener, 8, 4).await;
            script(mock, ready).await;
        });
        let mut request = request(port);
        request.target.view_only = view_only;
        let connected = connect(&request).await.expect("connected");
        let queue = FrameQueue::new(FRAME_BUDGET);
        let sink: Arc<dyn FrameSink> = queue.clone();
        let (sender, receiver) = mpsc::channel(64);
        let running = tokio::spawn(session::run(connected, sink, receiver));
        readied.await.expect("the mock is ready");
        for control in controls {
            sender
                .send(control)
                .await
                .expect("the session takes the control");
        }
        let result = running.await.expect("the session task");
        server.await.expect("the server finishes");
        (result, drain(&queue))
    })
    .await
}

/// R11: each move goes out as its own `PointerEvent` as soon as it arrives, even two in one batch
/// (no coalescing without back-pressure), clamped into the framebuffer.
#[tokio::test]
async fn pointer_moves_go_out_at_once() {
    let controls = vec![
        Control::Input(vec![InputEvent::Move { x: 1, y: 2 }]),
        Control::Input(vec![
            InputEvent::Move { x: 3, y: 1 },
            InputEvent::Move { x: 6, y: 3 },
        ]),
        Control::Input(vec![InputEvent::Move { x: 900, y: 900 }]),
    ];
    let (result, _) = input_session(false, controls, |mut mock, ready| async move {
        ready.send(()).expect("the test waits");
        assert_eq!(mock.read(6).await, pointer(0, 1, 2));
        assert_eq!(mock.read(6).await, pointer(0, 3, 1), "not coalesced");
        assert_eq!(mock.read(6).await, pointer(0, 6, 3));
        assert_eq!(mock.read(6).await, pointer(0, 7, 3), "clamped into 8 × 4");
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
}

/// R11: buttons are bits 0 (left), 1 (middle) and 2 (right) of the mask; a press follows the move
/// before it, a drag carries the held button, and the release keeps its end point. Back and
/// forward are dropped while the server has not confirmed ExtendedMouseButtons.
#[tokio::test]
async fn buttons_follow_the_move_before_them() {
    let controls = vec![
        Control::Input(vec![
            InputEvent::Move { x: 2, y: 2 },
            button(Button::Left, 2, 2, false),
            InputEvent::Move { x: 5, y: 3 },
            button(Button::Left, 5, 3, true),
            button(Button::Right, 5, 3, false),
            button(Button::Right, 5, 3, true),
            button(Button::Middle, 5, 3, false),
            button(Button::Middle, 5, 3, true),
            button(Button::X1, 5, 3, false),
            button(Button::X1, 5, 3, true),
            button(Button::X2, 5, 3, false),
            button(Button::X2, 5, 3, true),
        ]),
        Control::Resync,
    ];
    let (result, _) = input_session(false, controls, |mut mock, ready| async move {
        ready.send(()).expect("the test waits");
        for expected in [
            pointer(0, 2, 2),
            pointer(1, 2, 2),
            pointer(1, 5, 3),
            pointer(0, 5, 3),
            pointer(4, 5, 3),
            pointer(0, 5, 3),
            pointer(2, 5, 3),
            pointer(0, 5, 3),
        ] {
            assert_eq!(mock.read(6).await, expected);
        }
        mock.expect_resync().await;
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
}

/// R11: once the server confirmed ExtendedMouseButtons (−316), back and forward are buttons 8
/// and 9: the extended `PointerEvent` sets bit 7 of the mask and adds the high bits as a fifth
/// byte; a mask without them keeps the standard format.
#[tokio::test]
async fn extended_mouse_buttons_add_back_and_forward() {
    let controls = vec![Control::Input(vec![
        button(Button::X1, 1, 1, false),
        button(Button::X1, 1, 1, true),
        button(Button::X2, 1, 1, false),
        button(Button::X2, 1, 1, true),
    ])];
    let (result, _) = input_session(false, controls, |mut mock, ready| async move {
        mock.confirm(&[(-316, 0, &[])]).await;
        ready.send(()).expect("the test waits");
        assert_eq!(mock.read(7).await, vec![5, 0x80, 0, 1, 0, 1, 0x01], "back");
        assert_eq!(mock.read(6).await, pointer(0, 1, 1));
        assert_eq!(
            mock.read(7).await,
            vec![5, 0x80, 0, 1, 0, 1, 0x02],
            "forward"
        );
        assert_eq!(mock.read(6).await, pointer(0, 1, 1));
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
}

/// R11: a wheel notch (120) up or down is a press and release of button 4 or 5 (mask bits 3, 4);
/// right and left are buttons 7 and 6 (bits 6, 5). Two notches are two clicks, and smaller deltas
/// add up to a notch before anything is sent.
#[tokio::test]
async fn the_wheel_is_buttons_four_to_seven() {
    let controls = vec![Control::Input(vec![
        wheel(120, false),
        wheel(-240, false),
        wheel(120, true),
        wheel(-120, true),
        wheel(60, false),
        wheel(60, false),
    ])];
    let (result, _) = input_session(false, controls, |mut mock, ready| async move {
        ready.send(()).expect("the test waits");
        for mask in [8u8, 16, 16, 64, 32, 8] {
            assert_eq!(mock.read(6).await, pointer(mask, 1, 1), "press {mask}");
            assert_eq!(mock.read(6).await, pointer(0, 1, 1), "release {mask}");
        }
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
}

/// R11: once the server confirmed QEMU Extended Key Event (−258), keys go as the XT scancode (an
/// E0 key with the high bit set, Pause as 0xC6) plus its keysym; the Num Lock code the tab sends
/// after Pause's E1 prefix is part of Pause, not a key of its own.
#[tokio::test]
async fn qemu_extended_key_events_carry_the_xt_scancode() {
    let mut events = Vec::new();
    events.extend(press_and_release(0x4d, true)); // Right arrow (E0 4D)
    events.extend(press_and_release(0x1e, false)); // A
    for released in [false, true] {
        events.push(InputEvent::Key {
            code: 0x1d,
            extended: false,
            extended1: true,
            released,
        });
        events.push(key(0x45, false, released));
    }
    let (result, _) = input_session(
        false,
        vec![Control::Input(events)],
        |mut mock, ready| async move {
            mock.confirm(&[(-258, 0, &[])]).await;
            ready.send(()).expect("the test waits");
            for expected in [
                qemu_key(true, 0xff53, 0xcd),
                qemu_key(false, 0xff53, 0xcd),
                qemu_key(true, 0x61, 0x1e),
                qemu_key(false, 0x61, 0x1e),
                qemu_key(true, 0xff13, 0xc6),
                qemu_key(false, 0xff13, 0xc6),
            ] {
                assert_eq!(mock.read(12).await, expected);
            }
            assert_eq!(mock.finish().await, Vec::<u8>::new());
        },
    )
    .await;
    assert_eq!(result, Ok(()));
}

/// R11: with scancodes and QEMU LED State (−261), the tab's lock states keep the remote Caps Lock
/// and Num Lock in step: each one that differs is pressed and released once, and a second report
/// of the same states sends nothing.
#[tokio::test]
async fn led_state_keeps_caps_and_num_lock_in_step() {
    let controls = vec![
        Control::Input(vec![InputEvent::Sync { locks: 2 | 4 }]),
        Control::Input(vec![InputEvent::Sync { locks: 2 | 4 }]),
        Control::Resync,
    ];
    let (result, _) = input_session(false, controls, |mut mock, ready| async move {
        // Scroll Lock on, Num Lock and Caps Lock off.
        mock.confirm(&[(-258, 0, &[]), (-261, 0, &[0b001])]).await;
        ready.send(()).expect("the test waits");
        for expected in [
            qemu_key(true, 0xffe5, 0x3a),
            qemu_key(false, 0xffe5, 0x3a),
            qemu_key(true, 0xff7f, 0x45),
            qemu_key(false, 0xff7f, 0x45),
        ] {
            assert_eq!(mock.read(12).await, expected);
        }
        mock.expect_resync().await;
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
}

/// R11's fallback without QEMU Extended Key Event: `KeyEvent` with the US-layout keysym of the
/// scancode — letters, digits, Shift and what it changes, an E0 key (Right arrow) — and the release
/// carries the keysym its press sent. Unicode units become their keysyms (Latin-1 as is, anything
/// else `0x01000000 + code point`, surrogate pairs joined). Lock states send nothing.
#[tokio::test]
async fn keysyms_are_the_fallback() {
    let mut events = Vec::new();
    events.extend(press_and_release(0x1e, false)); // a
    events.extend(press_and_release(0x02, false)); // 1
    events.push(key(0x2a, false, false)); // Shift_L
    events.push(key(0x1e, false, false)); // A
    events.push(key(0x02, false, false)); // !
    events.push(key(0x2a, false, true));
    events.push(key(0x1e, false, true)); // released as A
    events.push(key(0x02, false, true)); // released as !
    events.extend(press_and_release(0x4d, true)); // Right arrow
    for (unit, released) in [(0xe9, false), (0xe9, true), (0x20ac, false), (0x20ac, true)] {
        events.push(InputEvent::Unicode { unit, released });
    }
    for (unit, released) in [
        (0xd83d, false),
        (0xde00, false),
        (0xd83d, true),
        (0xde00, true),
    ] {
        events.push(InputEvent::Unicode { unit, released });
    }
    events.push(InputEvent::Sync { locks: 4 });
    let controls = vec![Control::Input(events), Control::Resync];
    let (result, _) = input_session(false, controls, |mut mock, ready| async move {
        ready.send(()).expect("the test waits");
        for expected in [
            key_event(true, 0x61),
            key_event(false, 0x61),
            key_event(true, 0x31),
            key_event(false, 0x31),
            key_event(true, 0xffe1),
            key_event(true, 0x41),
            key_event(true, 0x21),
            key_event(false, 0xffe1),
            key_event(false, 0x41),
            key_event(false, 0x21),
            key_event(true, 0xff53),
            key_event(false, 0xff53),
            key_event(true, 0xe9),
            key_event(false, 0xe9),
            key_event(true, 0x0100_20ac),
            key_event(false, 0x0100_20ac),
            key_event(true, 0x0101_f600),
            key_event(false, 0x0101_f600),
        ] {
            assert_eq!(mock.read(8).await, expected);
        }
        mock.expect_resync().await;
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
}

/// R11: QEMU Pointer Motion Change (−257) with x = 0 switches to relative movement: every pointer
/// event carries its movement since the last one around 0x7FFF; x = 1 switches back.
#[tokio::test]
async fn pointer_motion_change_sends_relative_moves() {
    let controls = vec![Control::Input(vec![
        InputEvent::Move { x: 4, y: 2 },
        InputEvent::Move { x: 6, y: 1 },
        button(Button::Left, 6, 1, false),
    ])];
    let (result, _) = input_session(false, controls, |mut mock, ready| async move {
        mock.confirm(&[(-257, 0, &[])]).await;
        ready.send(()).expect("the test waits");
        assert_eq!(
            mock.read(6).await,
            pointer(0, 0x7fff, 0x7fff),
            "nothing to move by yet"
        );
        assert_eq!(mock.read(6).await, pointer(0, 0x8001, 0x7ffe));
        assert_eq!(mock.read(6).await, pointer(1, 0x7fff, 0x7fff));
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
    // Relative, then absolute again: the last report wins, and positions are absolute.
    let controls = vec![Control::Input(vec![InputEvent::Move { x: 3, y: 3 }])];
    let (result, _) = input_session(false, controls, |mut mock, ready| async move {
        mock.confirm(&[(-257, 0, &[]), (-257, 1, &[])]).await;
        ready.send(()).expect("the test waits");
        assert_eq!(mock.read(6).await, pointer(0, 3, 3));
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
}

/// R13: a view-only session drops every pointer and key event in the backend, whatever the tab
/// sends, so nothing reaches the server before the resync's request.
#[tokio::test]
async fn view_only_drops_every_input_event() {
    let mut events = vec![
        InputEvent::Move { x: 1, y: 1 },
        button(Button::Left, 1, 1, false),
        button(Button::Left, 1, 1, true),
        wheel(120, false),
        wheel(120, true),
        InputEvent::Unicode {
            unit: 0x41,
            released: false,
        },
        InputEvent::Unicode {
            unit: 0x41,
            released: true,
        },
        InputEvent::Sync { locks: 4 },
    ];
    events.extend(press_and_release(0x1e, false));
    events.extend(press_and_release(0x4d, true));
    let controls = vec![Control::Input(events), Control::Resync];
    let (result, _) = input_session(true, controls, |mut mock, ready| async move {
        // Even with every input extension confirmed.
        mock.confirm(&[(-258, 0, &[]), (-261, 0, &[0]), (-316, 0, &[])])
            .await;
        ready.send(()).expect("the test waits");
        mock.expect_resync().await;
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
}

/// V4: VNC has no client-driven resize yet (ExtendedDesktopSize is R10, V6), so a resize request is
/// accepted and ignored: nothing is sent, no size reaches the tab, and the session keeps going.
#[tokio::test]
async fn a_resize_request_is_ignored() {
    let controls = vec![
        Control::Resize(crate::rdp::input::desktop_request(1024, 768, 100)),
        Control::Input(vec![InputEvent::Move { x: 1, y: 1 }]),
    ];
    let (result, frames) = input_session(false, controls, |mut mock, ready| async move {
        ready.send(()).expect("the test waits");
        assert_eq!(
            mock.read(6).await,
            pointer(0, 1, 1),
            "the next bytes are the move"
        );
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
    assert_eq!(frames.len(), 1, "only the initial size");
    assert_eq!(size_of(&frames[0]), (8, 4));
}

/// A socket whose send buffer has `room` bytes left: it takes what fits, then would block.
struct FullSocket {
    taken: Vec<u8>,
    room: usize,
}

impl FullSocket {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if self.room == 0 {
            return Err(std::io::ErrorKind::WouldBlock.into());
        }
        let written = bytes.len().min(self.room);
        self.room -= written;
        self.taken.extend_from_slice(&bytes[..written]);
        Ok(written)
    }
}

/// R11's back-pressure: with a socket that takes everything, every move is written as it is
/// queued. While a write is pending, a newer move replaces the move queued behind it, a button
/// change queues behind that move (so it lands where the pointer was) and is never replaced, and
/// everything goes out in order once the socket takes bytes again. The backlog is bounded.
#[test]
fn moves_are_coalesced_only_under_back_pressure() {
    use super::input::{MAX_QUEUED_INPUT, Out, Outbox};
    let movement = |x: u16| Out::Move(pointer(0, x, 0));
    let click = |mask: u8| Out::Message(pointer(mask, 9, 0));

    let mut outbox = Outbox::default();
    let mut socket = FullSocket {
        taken: Vec::new(),
        room: usize::MAX,
    };
    for x in 1..=3 {
        outbox.push(movement(x)).expect("queued");
        outbox.flush(|bytes| socket.write(bytes)).expect("written");
    }
    assert_eq!(
        socket.taken,
        [pointer(0, 1, 0), pointer(0, 2, 0), pointer(0, 3, 0)].concat()
    );
    assert!(outbox.is_empty());

    // The socket takes four bytes of the first move, then blocks.
    let mut socket = FullSocket {
        taken: Vec::new(),
        room: 4,
    };
    for out in [
        movement(1),
        movement(2),
        movement(3),
        click(1),
        click(0),
        movement(4),
        movement(5),
    ] {
        outbox.push(out).expect("queued");
        outbox
            .flush(|bytes| socket.write(bytes))
            .expect("no error while blocked");
    }
    assert!(!outbox.is_empty(), "input waits for the socket");
    assert_eq!(socket.taken, pointer(0, 1, 0)[..4].to_vec());
    socket.room = usize::MAX;
    outbox.flush(|bytes| socket.write(bytes)).expect("written");
    assert!(outbox.is_empty());
    assert_eq!(
        socket.taken,
        [
            pointer(0, 1, 0),
            pointer(0, 3, 0),
            pointer(1, 9, 0),
            pointer(0, 9, 0),
            pointer(0, 5, 0)
        ]
        .concat(),
        "the started move whole, the last queued move before the clicks, then the last move"
    );

    // A server that stops reading cannot make the backlog grow without bound: behind the bytes
    // already committed to a write, at most MAX_QUEUED_INPUT messages wait.
    let mut socket = FullSocket {
        taken: Vec::new(),
        room: 0,
    };
    outbox.push(click(1)).expect("queued");
    outbox.flush(|bytes| socket.write(bytes)).expect("blocked");
    for _ in 0..MAX_QUEUED_INPUT {
        outbox.push(click(1)).expect("queued");
    }
    assert!(outbox.push(click(0)).is_err(), "past the bound");
    assert!(
        outbox.push(movement(1)).is_err(),
        "a move behind a click is no exception"
    );
}

/// R14b: each Send keys action presses its keys in order and releases them in reverse; these are
/// the bytes it sends on the keysym path and, for Ctrl+Alt+Del, on the QEMU path. A function key
/// number outside 1–12 is no key at all.
#[test]
fn send_keys_press_in_order_and_release_in_reverse() {
    use super::input::{SendKeys, ServerInput, VncInput};
    let encode = |keys: SendKeys, qemu: bool| -> Vec<u8> {
        let mut input = VncInput::new();
        if qemu {
            input.confirm(ServerInput {
                qemu_keys: true,
                ..ServerInput::default()
            });
        }
        let mut out = Vec::new();
        for event in keys.events() {
            input.encode(event, (8, 4), &mut out);
        }
        out.iter()
            .flat_map(|message| message.bytes().to_vec())
            .collect()
    };
    let sequence = |keysyms: &[u32]| -> Vec<u8> {
        let presses = keysyms.iter().map(|keysym| key_event(true, *keysym));
        let releases = keysyms.iter().rev().map(|keysym| key_event(false, *keysym));
        presses.chain(releases).flatten().collect()
    };
    const CONTROL_L: u32 = 0xffe3;
    const ALT_L: u32 = 0xffe9;
    let mut cases = vec![
        (SendKeys::CtrlAltDel, vec![CONTROL_L, ALT_L, 0xffff]),
        (SendKeys::CtrlEsc, vec![CONTROL_L, 0xff1b]),
        (SendKeys::AltF4, vec![ALT_L, 0xffc1]),
        (SendKeys::AltTab, vec![ALT_L, 0xff09]),
        (SendKeys::Win, vec![0xffeb]),
    ];
    for number in 1..=12u8 {
        // XK_F1 is 0xffbe, and F1–F12 are consecutive.
        cases.push((
            SendKeys::CtrlAltF(number),
            vec![CONTROL_L, ALT_L, 0xffbd + u32::from(number)],
        ));
    }
    for (keys, keysyms) in cases {
        assert_eq!(encode(keys, false), sequence(&keysyms), "{keys:?}");
    }
    let qemu: Vec<u8> = [
        qemu_key(true, CONTROL_L, 0x1d),
        qemu_key(true, ALT_L, 0x38),
        qemu_key(true, 0xffff, 0xd3),
        qemu_key(false, 0xffff, 0xd3),
        qemu_key(false, ALT_L, 0x38),
        qemu_key(false, CONTROL_L, 0x1d),
    ]
    .concat();
    assert_eq!(encode(SendKeys::CtrlAltDel, true), qemu);
    for number in [0, 13] {
        assert!(SendKeys::CtrlAltF(number).events().is_empty(), "F{number}");
    }
}

/// R14b through a session: the tab sends Send Ctrl+Alt+Del as an ordinary input batch, and the
/// server gets the six key events.
#[tokio::test]
async fn send_ctrl_alt_del_reaches_the_server() {
    let events = super::input::SendKeys::CtrlAltDel.events();
    let (result, _) = input_session(
        false,
        vec![Control::Input(events)],
        |mut mock, ready| async move {
            ready.send(()).expect("the test waits");
            for expected in [
                key_event(true, 0xffe3),
                key_event(true, 0xffe9),
                key_event(true, 0xffff),
                key_event(false, 0xffff),
                key_event(false, 0xffe9),
                key_event(false, 0xffe3),
            ] {
                assert_eq!(mock.read(8).await, expected);
            }
            assert_eq!(mock.finish().await, Vec::<u8>::new());
        },
    )
    .await;
    assert_eq!(result, Ok(()));
}

// ---------------------------------------------------------------- Diagnostic log (S21, T19b)

/// The password these tests carry through a failing connection: it must never reach the log.
const LOG_SECRET: &str = "hunter2-not-in-the-log";

/// S21: a connection that fails is written to the diagnostic log with its typed code, and the
/// password the request carried is not.
#[tokio::test]
async fn a_failed_connection_is_logged_without_its_password() {
    let captured = crate::diaglog::capture::start();
    // Port 1 on loopback: privileged, so nothing in this test binary ever listens on it and the
    // connection is refused deterministically (an ephemeral port released here could be taken by
    // another test's mock server in between, which would answer instead).
    let port = 1;
    let mut request = request(port);
    request.password = Some(crate::rdp::native::Password::from(LOG_SECRET.to_string()));
    let result = connect(&request).await;
    assert_eq!(
        result.err(),
        Some(VncError::Unreachable {
            reason: "refused".to_string()
        })
    );
    let text = captured.text();
    assert!(text.contains("ERROR vnc:"), "no entry was written: {text}");
    assert!(text.contains("refused"), "no reason code: {text}");
    assert!(
        !text.contains(LOG_SECRET),
        "the password reached the log: {text}"
    );
}

/// S21: a session refused before anything is sent (`tls` against a clear-text server, R5) is logged
/// with its code.
#[tokio::test]
async fn a_refused_session_is_logged() {
    let captured = crate::diaglog::capture::start();
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read_until_close().await, Vec::<u8>::new());
    });
    let mut request = request(port);
    request.target.security = VncSecurity::Tls;
    assert_eq!(
        connect(&request).await.err(),
        Some(VncError::EncryptionRequired)
    );
    server.await.expect("the server finishes");
    let text = captured.text();
    assert!(text.contains("ERROR vnc:"), "no entry was written: {text}");
    assert!(text.contains("encryptionRequired"), "no error code: {text}");
}

/// S21: a live session that ends in a typed failure is logged with the session's id, its code and
/// its stage (what the tab is told, and what the log keeps).
#[tokio::test]
async fn a_live_session_failure_is_logged_with_its_id() {
    let captured = crate::diaglog::capture::start();
    let (server, _ticket) = crate::rdp::transport::bind(crate::rdp::transport::app_origins())
        .await
        .expect("bind");
    let queue = FrameQueue::new(FRAME_BUDGET);
    let event = super::supervise(
        |_sink, _controls| async move {
            Err(VncError::Protocol {
                stage: "rect".to_string(),
            })
        },
        server,
        queue,
        "vnc:logged".to_string(),
        || true,
        |_| {},
    )
    .await;
    assert!(
        matches!(event, Some(super::session::VncEvent::Failed { .. })),
        "{event:?}"
    );
    let text = captured.text();
    assert!(text.contains("ERROR vnc: session"), "no entry: {text}");
    assert!(text.contains("vnc:logged"), "no session id: {text}");
    assert!(text.contains("protocol"), "no error code: {text}");
    assert!(text.contains("stage=rect"), "no stage: {text}");
}

// ---------------------------------------------------------------- ZRLE (V5, encoding 16)

/// How long one ZRLE decode may take before it counts as hung.
const ZRLE_TIMEOUT: Duration = Duration::from_secs(5);

/// A CPIXEL on the wire (RFC 6143 §7.7.6): the three least significant bytes of the negotiated BGRX
/// pixel, which are blue, green and red in that order.
fn cpixel(rgb: [u8; 3]) -> [u8; 3] {
    [rgb[2], rgb[1], rgb[0]]
}

/// A ZRLE rectangle body: its 4-byte length and the zlib bytes of `data`, as a server sends them.
fn zrle_body(deflater: &mut Deflater, data: &[u8]) -> Vec<u8> {
    let compressed = deflater.chunk(data);
    let mut bytes = u32::try_from(compressed.len())
        .expect("a length")
        .to_be_bytes()
        .to_vec();
    bytes.extend_from_slice(&compressed);
    bytes
}

/// Decodes one ZRLE rectangle body from `bytes` (bounded by [`ZRLE_TIMEOUT`]) and answers how many
/// bytes it left unread: a correct decoder reads exactly its rectangle, so the stream stays in step.
async fn decode_zrle(
    framebuffer: &mut Framebuffer,
    state: &mut zrle::ZrleState,
    area: frames::Rect,
    bytes: &[u8],
) -> Result<usize, VncError> {
    let mut reader = bytes;
    tokio::time::timeout(
        ZRLE_TIMEOUT,
        zrle::read_rect(&mut reader, state, framebuffer, area),
    )
    .await
    .expect("the ZRLE decoder does not hang")?;
    Ok(reader.len())
}

fn zrle_error(stage: &str) -> Result<usize, VncError> {
    Err(VncError::Protocol {
        stage: stage.to_string(),
    })
}

/// Solid (1): one CPIXEL paints the whole tile, and nothing outside the rectangle.
#[tokio::test]
async fn zrle_solid_tile_paints_the_whole_rectangle() {
    let mut data = vec![1u8];
    data.extend_from_slice(&cpixel([200, 40, 20]));
    let mut fb = Framebuffer::new(6, 3).expect("framebuffer");
    let area = rect(1, 1, 4, 2);
    let bytes = zrle_body(&mut Deflater::new(), &data);
    assert_eq!(
        decode_zrle(&mut fb, &mut zrle::ZrleState::new(), area, &bytes).await,
        Ok(0)
    );
    assert_eq!(area_pixels(&fb, area), vec![bgrx([200, 40, 20]); 8]);
    assert_eq!(at(&fb, 0, 1), [0, 0, 0, 0]);
    assert_eq!(at(&fb, 5, 2), [0, 0, 0, 0]);
    assert_eq!(at(&fb, 1, 0), [0, 0, 0, 0], "above the rectangle");
}

/// Raw (0): one CPIXEL per pixel, row by row.
#[tokio::test]
async fn zrle_raw_tile_writes_each_pixel() {
    let pixels: Vec<[u8; 3]> = (0..6u8).map(|i| [i * 10, 255 - i, i]).collect();
    let mut data = vec![0u8];
    for pixel in &pixels {
        data.extend_from_slice(&cpixel(*pixel));
    }
    let mut fb = Framebuffer::new(5, 4).expect("framebuffer");
    let area = rect(1, 2, 3, 2);
    let bytes = zrle_body(&mut Deflater::new(), &data);
    assert_eq!(
        decode_zrle(&mut fb, &mut zrle::ZrleState::new(), area, &bytes).await,
        Ok(0)
    );
    assert_eq!(
        area_pixels(&fb, area),
        pixels.into_iter().map(bgrx).collect::<Vec<_>>()
    );
    assert_eq!(at(&fb, 0, 2), [0, 0, 0, 0]);
    assert_eq!(at(&fb, 4, 2), [0, 0, 0, 0]);
}

/// Decompression streams through its staging buffer: a 64 × 64 Raw tile is 12 KiB, more than one
/// buffer, and every pixel still lands in its place.
#[tokio::test]
async fn zrle_a_tile_larger_than_the_staging_buffer_is_decoded() {
    let pixels: Vec<[u8; 3]> = (0..64 * 64u32)
        .map(|i| [(i % 251) as u8, (i % 97) as u8, (i % 61) as u8])
        .collect();
    let mut data = vec![0u8];
    for pixel in &pixels {
        data.extend_from_slice(&cpixel(*pixel));
    }
    let mut fb = Framebuffer::new(64, 64).expect("framebuffer");
    let area = rect(0, 0, 64, 64);
    let bytes = zrle_body(&mut Deflater::new(), &data);
    assert_eq!(
        decode_zrle(&mut fb, &mut zrle::ZrleState::new(), area, &bytes).await,
        Ok(0)
    );
    assert_eq!(
        area_pixels(&fb, area),
        pixels.into_iter().map(bgrx).collect::<Vec<_>>()
    );
}

/// The bit fields of a packed palette, written independently of the decoder: `bits` bits per index,
/// most significant bit first, each row padded to a whole byte.
fn packed_row(indices: &[usize], bits: u32) -> Vec<u8> {
    let mut bytes = vec![0u8; (indices.len() * bits as usize).div_ceil(8)];
    for (x, index) in indices.iter().enumerate() {
        let at = x * bits as usize;
        let shift = 8 - bits as usize - at % 8;
        bytes[at / 8] |= u8::try_from(index << shift).expect("a byte");
    }
    bytes
}

/// Packed palette (2..=16): 1 bit for two colours, 2 bits for three or four and 4 bits for five or
/// more, each row padded to a whole byte.
#[tokio::test]
async fn zrle_packed_palettes_use_one_two_and_four_bits_per_pixel() {
    type Case = (Vec<[u8; 3]>, Vec<Vec<usize>>);
    let cases: [Case; 3] = [
        (
            vec![[10, 20, 30], [200, 100, 50]],
            vec![
                vec![1, 0, 1, 1, 0, 0, 0, 0, 1, 1],
                vec![0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
            ],
        ),
        (
            vec![[1, 2, 3], [4, 5, 6], [7, 8, 9]],
            vec![vec![0, 1, 2, 1, 0], vec![2, 2, 0, 1, 2]],
        ),
        (
            vec![[1, 2, 3], [4, 5, 6], [7, 8, 9], [10, 11, 12], [13, 14, 15]],
            vec![vec![0, 4, 2], vec![3, 1, 0]],
        ),
    ];
    for (colours, rows) in cases {
        let bits = match colours.len() {
            2 => 1,
            3..=4 => 2,
            _ => 4,
        };
        let width = u16::try_from(rows[0].len()).expect("a width");
        let height = u16::try_from(rows.len()).expect("a height");
        let mut data = vec![u8::try_from(colours.len()).expect("a palette")];
        for colour in &colours {
            data.extend_from_slice(&cpixel(*colour));
        }
        for row in &rows {
            data.extend_from_slice(&packed_row(row, bits));
        }
        let mut fb = Framebuffer::new(width + 2, height + 1).expect("framebuffer");
        let area = rect(1, 0, width, height);
        let bytes = zrle_body(&mut Deflater::new(), &data);
        assert_eq!(
            decode_zrle(&mut fb, &mut zrle::ZrleState::new(), area, &bytes).await,
            Ok(0),
            "{} colours",
            colours.len()
        );
        let expected: Vec<[u8; 4]> = rows
            .iter()
            .flatten()
            .map(|index| bgrx(colours[*index]))
            .collect();
        assert_eq!(
            area_pixels(&fb, area),
            expected,
            "{} colours",
            colours.len()
        );
    }
}

/// Plain RLE (128): each run is a CPIXEL and its length as one or more bytes, one more than their
/// sum; runs continue across rows, so 300 pixels are `[255, 44]` and the rest of the tile follows.
#[tokio::test]
async fn zrle_plain_rle_runs_continue_across_rows() {
    let mut data = vec![128u8];
    data.extend_from_slice(&cpixel([1, 2, 3]));
    data.extend_from_slice(&[255, 44]); // 1 + 255 + 44 = 300 pixels
    data.extend_from_slice(&cpixel([4, 5, 6]));
    data.push(99); // 1 + 99 = 100 pixels
    let mut fb = Framebuffer::new(20, 20).expect("framebuffer");
    let area = rect(0, 0, 20, 20);
    let bytes = zrle_body(&mut Deflater::new(), &data);
    assert_eq!(
        decode_zrle(&mut fb, &mut zrle::ZrleState::new(), area, &bytes).await,
        Ok(0)
    );
    let pixels = area_pixels(&fb, area);
    assert_eq!(pixels.len(), 400);
    for (index, pixel) in pixels.iter().enumerate() {
        let expected = if index < 300 {
            bgrx([1, 2, 3])
        } else {
            bgrx([4, 5, 6])
        };
        assert_eq!(*pixel, expected, "pixel {index}");
    }
}

/// Palette RLE (130..=255): an index alone is a run of one; an index with the top bit set is followed
/// by the length bytes.
#[tokio::test]
async fn zrle_palette_rle_uses_an_index_and_a_run_flag() {
    let colours = [[9u8, 8, 7], [1, 2, 3]];
    let mut data = vec![130u8];
    for colour in colours {
        data.extend_from_slice(&cpixel(colour));
    }
    data.push(1); // one pixel of colour 1
    data.extend_from_slice(&[0x80, 4]); // 1 + 4 = 5 pixels of colour 0
    data.extend_from_slice(&[0x81, 1]); // 1 + 1 = 2 pixels of colour 1
    let mut fb = Framebuffer::new(8, 2).expect("framebuffer");
    let area = rect(0, 0, 8, 1);
    let bytes = zrle_body(&mut Deflater::new(), &data);
    assert_eq!(
        decode_zrle(&mut fb, &mut zrle::ZrleState::new(), area, &bytes).await,
        Ok(0)
    );
    let expected: Vec<[u8; 4]> = [1usize, 0, 0, 0, 0, 0, 1, 1]
        .into_iter()
        .map(|index| bgrx(colours[index]))
        .collect();
    assert_eq!(area_pixels(&fb, area), expected);
}

/// A packed-palette index past the palette is refused before a pixel of its row is written (§9).
#[tokio::test]
async fn zrle_a_packed_palette_index_past_the_palette_is_refused() {
    let colours: Vec<[u8; 3]> = (0..5u8).map(|i| [i, i, i]).collect();
    let mut data = vec![5u8];
    for colour in &colours {
        data.extend_from_slice(&cpixel(*colour));
    }
    data.extend_from_slice(&packed_row(&[0, 5], 4));
    let mut fb = Framebuffer::new(2, 1).expect("framebuffer");
    let bytes = zrle_body(&mut Deflater::new(), &data);
    assert_eq!(
        decode_zrle(
            &mut fb,
            &mut zrle::ZrleState::new(),
            rect(0, 0, 2, 1),
            &bytes
        )
        .await,
        zrle_error("zrlePalette")
    );
    assert!(untouched(&fb), "nothing of a refused row is drawn");
}

/// A palette-RLE index past its palette is refused, in both the run-of-one and the run-with-length
/// forms.
#[tokio::test]
async fn zrle_a_palette_rle_index_past_the_palette_is_refused() {
    for run in [vec![2u8], vec![0x82, 3]] {
        let mut data = vec![130u8];
        for colour in [[9u8, 8, 7], [1, 2, 3]] {
            data.extend_from_slice(&cpixel(colour));
        }
        data.extend_from_slice(&run);
        let mut fb = Framebuffer::new(4, 1).expect("framebuffer");
        let bytes = zrle_body(&mut Deflater::new(), &data);
        assert_eq!(
            decode_zrle(
                &mut fb,
                &mut zrle::ZrleState::new(),
                rect(0, 0, 4, 1),
                &bytes
            )
            .await,
            zrle_error("zrlePalette"),
            "{run:02x?}"
        );
    }
}

/// A run longer than the pixels the tile has left is refused, and a length made of `255` bytes stops
/// as soon as it passes the tile.
#[tokio::test]
async fn zrle_a_run_longer_than_the_tile_is_refused() {
    // Plain RLE over four pixels: a run of five.
    let mut data = vec![128u8];
    data.extend_from_slice(&cpixel([0, 0, 0]));
    data.push(4);
    let mut fb = Framebuffer::new(4, 1).expect("framebuffer");
    let bytes = zrle_body(&mut Deflater::new(), &data);
    assert_eq!(
        decode_zrle(
            &mut fb,
            &mut zrle::ZrleState::new(),
            rect(0, 0, 4, 1),
            &bytes
        )
        .await,
        zrle_error("zrleRun")
    );
    // A run whose length bytes never stop.
    let mut data = vec![128u8];
    data.extend_from_slice(&cpixel([0, 0, 0]));
    data.extend_from_slice(&[255, 255, 255, 255]);
    let mut fb = Framebuffer::new(4, 1).expect("framebuffer");
    let bytes = zrle_body(&mut Deflater::new(), &data);
    assert_eq!(
        decode_zrle(
            &mut fb,
            &mut zrle::ZrleState::new(),
            rect(0, 0, 4, 1),
            &bytes
        )
        .await,
        zrle_error("zrleRun")
    );
    // Palette RLE over four pixels: a run of five.
    let mut data = vec![130u8];
    for colour in [[1u8, 2, 3], [4, 5, 6]] {
        data.extend_from_slice(&cpixel(colour));
    }
    data.extend_from_slice(&[0x80, 4]);
    let mut fb = Framebuffer::new(4, 1).expect("framebuffer");
    let bytes = zrle_body(&mut Deflater::new(), &data);
    assert_eq!(
        decode_zrle(
            &mut fb,
            &mut zrle::ZrleState::new(),
            rect(0, 0, 4, 1),
            &bytes
        )
        .await,
        zrle_error("zrleRun")
    );
}

/// The unused subencodings are refused (17..=127 and 129).
#[tokio::test]
async fn zrle_unused_subencodings_are_refused() {
    for subencoding in [17u8, 100, 127, 129] {
        let mut fb = Framebuffer::new(2, 1).expect("framebuffer");
        let bytes = zrle_body(&mut Deflater::new(), &[subencoding]);
        assert_eq!(
            decode_zrle(
                &mut fb,
                &mut zrle::ZrleState::new(),
                rect(0, 0, 2, 1),
                &bytes
            )
            .await,
            zrle_error("zrle"),
            "subencoding {subencoding}"
        );
        assert!(untouched(&fb));
    }
}

/// Tiles are read left to right and top to bottom, and the last tile of a row or column is smaller:
/// a 70 × 66 rectangle in a larger framebuffer is four tiles, and nothing outside it is drawn.
#[tokio::test]
async fn zrle_tiles_cover_the_rectangle_in_order() {
    let colours = [[1u8, 2, 3], [4, 5, 6], [7, 8, 9], [10, 11, 12]];
    let mut data = Vec::new();
    for colour in colours {
        data.push(1u8); // solid
        data.extend_from_slice(&cpixel(colour));
    }
    let mut fb = Framebuffer::new(100, 100).expect("framebuffer");
    let area = rect(2, 1, 70, 66);
    let bytes = zrle_body(&mut Deflater::new(), &data);
    assert_eq!(
        decode_zrle(&mut fb, &mut zrle::ZrleState::new(), area, &bytes).await,
        Ok(0)
    );
    let corners = [(2, 1, 0usize), (66, 1, 1), (2, 65, 2), (66, 65, 3)];
    for (x, y, index) in corners {
        assert_eq!(
            at(&fb, x, y),
            bgrx(colours[index]),
            "tile {index} at ({x}, {y})"
        );
    }
    assert_eq!(
        at(&fb, 71, 1),
        bgrx(colours[1]),
        "the narrow tile's last column"
    );
    assert_eq!(
        at(&fb, 2, 66),
        bgrx(colours[2]),
        "the short tile's last row"
    );
    assert_eq!(at(&fb, 71, 66), bgrx(colours[3]), "the small last tile");
    assert_eq!(at(&fb, 72, 1), [0, 0, 0, 0], "right of the rectangle");
    assert_eq!(at(&fb, 2, 67), [0, 0, 0, 0], "below the rectangle");
    assert_eq!(at(&fb, 1, 1), [0, 0, 0, 0], "left of the rectangle");
}

/// P4: the zlib stream lives for the whole session, so a second rectangle continues it without a
/// zlib header.
#[tokio::test]
async fn zrle_zlib_stream_persists_across_rectangles() {
    let mut fb = Framebuffer::new(3, 1).expect("framebuffer");
    let mut state = zrle::ZrleState::new();
    let area = rect(0, 0, 3, 1);
    let mut server = Deflater::new();
    for colour in [[10u8, 20, 30], [40, 50, 60]] {
        let mut data = vec![1u8];
        data.extend_from_slice(&cpixel(colour));
        let bytes = zrle_body(&mut server, &data);
        assert_eq!(decode_zrle(&mut fb, &mut state, area, &bytes).await, Ok(0));
        assert_eq!(area_pixels(&fb, area), vec![bgrx(colour); 3]);
    }
}

/// §9: the announced compressed length is capped by the rectangle's raw size before a byte of it is
/// read, and never passes 16 MiB.
#[tokio::test]
async fn zrle_the_compressed_length_is_capped() {
    assert!(zrle::length_cap(4 * 4 * 3) < 4096);
    assert_eq!(zrle::length_cap(usize::MAX / 2), zrle::MAX_COMPRESSED);
    assert_eq!(zrle::MAX_COMPRESSED, 16 * 1024 * 1024);
    let mut fb = Framebuffer::new(4, 4).expect("framebuffer");
    for length in [
        4096u32,
        u32::try_from(zrle::MAX_COMPRESSED).expect("a length") + 1,
        u32::MAX,
    ] {
        let bytes = length.to_be_bytes().to_vec();
        assert_eq!(
            decode_zrle(
                &mut fb,
                &mut zrle::ZrleState::new(),
                rect(0, 0, 4, 4),
                &bytes
            )
            .await,
            zrle_error("zrleLength"),
            "length {length}"
        );
    }
    assert!(untouched(&fb), "nothing of a refused body is drawn");
}

/// §9: the decompressed size is bounded and must be exactly what the tiles need — a bomb, a stream
/// that ends early and bytes the tiles do not use are all refused.
#[tokio::test]
async fn zrle_decompressed_output_must_match_the_rectangle() {
    // A zlib bomb: 64 KiB of output for a 4 × 4 rectangle.
    let mut fb = Framebuffer::new(4, 4).expect("framebuffer");
    let bytes = zrle_body(&mut Deflater::new(), &vec![0u8; 64 * 1024]);
    assert_eq!(
        decode_zrle(
            &mut fb,
            &mut zrle::ZrleState::new(),
            rect(0, 0, 4, 4),
            &bytes
        )
        .await,
        zrle_error("zrleZlib")
    );
    assert!(untouched(&fb));

    // A Raw tile of 4 × 4 that the stream stops in the middle of.
    let mut data = vec![0u8];
    data.extend_from_slice(&cpixel([1, 2, 3]));
    let bytes = zrle_body(&mut Deflater::new(), &data);
    assert_eq!(
        decode_zrle(
            &mut fb,
            &mut zrle::ZrleState::new(),
            rect(0, 0, 4, 4),
            &bytes
        )
        .await,
        zrle_error("zrleZlib")
    );

    // A solid tile plus ten bytes no tile uses.
    let mut data = vec![1u8];
    data.extend_from_slice(&cpixel([1, 2, 3]));
    data.extend_from_slice(&[0u8; 10]);
    let bytes = zrle_body(&mut Deflater::new(), &data);
    assert_eq!(
        decode_zrle(
            &mut fb,
            &mut zrle::ZrleState::new(),
            rect(0, 0, 4, 4),
            &bytes
        )
        .await,
        zrle_error("zrleData")
    );
}

/// A rectangle that is empty or reaches outside the framebuffer is refused before anything is read
/// (§9), and so is a framebuffer the caller got wrong.
#[tokio::test]
async fn zrle_a_rectangle_outside_the_framebuffer_is_refused() {
    let mut fb = Framebuffer::new(4, 4).expect("framebuffer");
    for area in [
        rect(0, 0, 5, 1),
        rect(3, 3, 2, 2),
        rect(0, 0, 0, 1),
        rect(0, 0, 1, 0),
    ] {
        assert_eq!(
            decode_zrle(&mut fb, &mut zrle::ZrleState::new(), area, &[]).await,
            zrle_error("rect"),
            "{area:?}"
        );
    }
    assert!(untouched(&fb));
}

/// §7.7.6's CPIXEL rule: three bytes for the format every session negotiates, and for a 32-bit
/// format whose colour bits sit in the most significant three; the whole pixel otherwise.
#[test]
fn zrle_cpixel_size_follows_the_pixel_format() {
    assert_eq!(zrle::cpixel_bytes(&rfb::bgra32_pixel_format()), 3);
    assert_eq!(zrle::CPIXEL, 3);
    // The colour bits in the three most significant bytes of a little-endian pixel: still three.
    let mut high = rfb::bgra32_pixel_format();
    high[10] = 24;
    high[11] = 16;
    high[12] = 8;
    assert_eq!(zrle::cpixel_bytes(&high), 3);
    // A 32-bit format whose depth uses every byte carries the whole pixel.
    let mut deep = rfb::bgra32_pixel_format();
    deep[1] = 32;
    assert_eq!(zrle::cpixel_bytes(&deep), 4);
    // Not true colour: the whole pixel.
    let mut indexed = rfb::bgra32_pixel_format();
    indexed[3] = 0;
    assert_eq!(zrle::cpixel_bytes(&indexed), 4);
    // A 16-bit format carries a two-byte pixel.
    let mut narrow = rfb::bgra32_pixel_format();
    narrow[0] = 16;
    narrow[1] = 16;
    assert_eq!(zrle::cpixel_bytes(&narrow), 2);
}

/// A format whose CPIXEL is the whole pixel is decoded too: the four bytes are the pixel, and the
/// fourth is sent opaque like every other pixel of the shadow framebuffer.
#[tokio::test]
async fn zrle_a_full_pixel_cpixel_is_accepted() {
    let mut data = vec![1u8];
    data.extend_from_slice(&[6, 5, 4, 0x7F]);
    let mut fb = Framebuffer::new(2, 1).expect("framebuffer");
    let bytes = zrle_body(&mut Deflater::new(), &data);
    assert_eq!(
        decode_zrle(
            &mut fb,
            &mut zrle::ZrleState::with_cpixel(4),
            rect(0, 0, 2, 1),
            &bytes
        )
        .await,
        Ok(0)
    );
    assert_eq!(area_pixels(&fb, rect(0, 0, 2, 1)), vec![[6, 5, 4, 255]; 2]);
}

// ---------------------------------------------------------------- Hextile (V5, encoding 5)

/// How long one Hextile decode may take before it counts as hung.
const HEXTILE_TIMEOUT: Duration = Duration::from_secs(5);

/// Decodes one Hextile rectangle from `bytes` (bounded by [`HEXTILE_TIMEOUT`]) and answers how many
/// bytes it left unread.
async fn decode_hextile(
    framebuffer: &mut Framebuffer,
    area: frames::Rect,
    bytes: &[u8],
) -> Result<usize, VncError> {
    let mut reader = bytes;
    tokio::time::timeout(
        HEXTILE_TIMEOUT,
        hextile::read_rect(&mut reader, framebuffer, area),
    )
    .await
    .expect("the Hextile decoder does not hang")?;
    Ok(reader.len())
}

fn hextile_error(stage: &str) -> Result<usize, VncError> {
    Err(VncError::Protocol {
        stage: stage.to_string(),
    })
}

/// One `PIXEL` of a Hextile tile: the session's 4-byte BGRA pixel.
fn pixel_bytes(rgb: [u8; 3]) -> [u8; 4] {
    [rgb[2], rgb[1], rgb[0], 0]
}

/// A subrectangle's two bytes: x and y nibbles, then width − 1 and height − 1.
fn subrect(x: u8, y: u8, width: u8, height: u8) -> [u8; 2] {
    [(x << 4) | y, ((width - 1) << 4) | (height - 1)]
}

/// Raw (1): every pixel of the tile follows as it is.
#[tokio::test]
async fn hextile_raw_tile_writes_each_pixel() {
    let pixels: Vec<[u8; 3]> = (0..6u8).map(|i| [i * 10, 255 - i, i]).collect();
    let mut bytes = vec![hextile::RAW];
    for pixel in &pixels {
        bytes.extend_from_slice(&pixel_bytes(*pixel));
    }
    let mut fb = Framebuffer::new(5, 4).expect("framebuffer");
    let area = rect(1, 2, 3, 2);
    assert_eq!(decode_hextile(&mut fb, area, &bytes).await, Ok(0));
    assert_eq!(
        area_pixels(&fb, area),
        pixels.into_iter().map(bgrx).collect::<Vec<_>>()
    );
    assert_eq!(at(&fb, 0, 2), [0, 0, 0, 0]);
    assert_eq!(at(&fb, 4, 3), [0, 0, 0, 0]);
}

/// A tile of a background with foreground subrectangles: the subrectangles' nibbles are x, y, width
/// − 1 and height − 1, and the rest of the tile keeps the background.
#[tokio::test]
async fn hextile_background_and_foreground_subrects() {
    let background = [10u8, 20, 30];
    let foreground = [200u8, 100, 50];
    let mut bytes =
        vec![hextile::BACKGROUND_SPECIFIED | hextile::FOREGROUND_SPECIFIED | hextile::ANY_SUBRECTS];
    bytes.extend_from_slice(&pixel_bytes(background));
    bytes.extend_from_slice(&pixel_bytes(foreground));
    bytes.push(2); // two subrectangles
    bytes.extend_from_slice(&subrect(0, 0, 2, 1));
    bytes.extend_from_slice(&subrect(2, 1, 1, 2));
    let mut fb = Framebuffer::new(4, 3).expect("framebuffer");
    let area = rect(0, 0, 4, 3);
    assert_eq!(decode_hextile(&mut fb, area, &bytes).await, Ok(0));
    let mut expected = vec![bgrx(background); 12];
    for (x, y) in [(0usize, 0usize), (1, 0), (2, 1), (2, 2)] {
        expected[y * 4 + x] = bgrx(foreground);
    }
    assert_eq!(area_pixels(&fb, area), expected);
}

/// Coloured subrectangles carry their own pixel; the background still fills the tile.
#[tokio::test]
async fn hextile_coloured_subrects_carry_a_pixel_each() {
    let background = [1u8, 2, 3];
    let colours = [[4u8, 5, 6], [7, 8, 9]];
    let mut bytes =
        vec![hextile::BACKGROUND_SPECIFIED | hextile::ANY_SUBRECTS | hextile::SUBRECTS_COLOURED];
    bytes.extend_from_slice(&pixel_bytes(background));
    bytes.push(2);
    for (index, colour) in colours.iter().enumerate() {
        bytes.extend_from_slice(&pixel_bytes(*colour));
        let at = u8::try_from(index).expect("a nibble");
        bytes.extend_from_slice(&subrect(at, 0, 1, 1));
    }
    let mut fb = Framebuffer::new(3, 1).expect("framebuffer");
    let area = rect(0, 0, 3, 1);
    assert_eq!(decode_hextile(&mut fb, area, &bytes).await, Ok(0));
    assert_eq!(
        area_pixels(&fb, area),
        vec![bgrx(colours[0]), bgrx(colours[1]), bgrx(background)]
    );
}

/// RFC 6143 §7.7.4: the background and the foreground carry over to the next tile — unless the
/// previous tile was raw (the background) or coloured (the foreground).
#[tokio::test]
async fn hextile_colours_carry_over_until_a_raw_or_coloured_tile() {
    let background = [10u8, 20, 30];
    let foreground = [200u8, 100, 50];
    let mut bytes =
        vec![hextile::BACKGROUND_SPECIFIED | hextile::FOREGROUND_SPECIFIED | hextile::ANY_SUBRECTS];
    bytes.extend_from_slice(&pixel_bytes(background));
    bytes.extend_from_slice(&pixel_bytes(foreground));
    bytes.push(1);
    bytes.extend_from_slice(&subrect(0, 0, 1, 1));
    // The second tile specifies neither colour and uses both.
    bytes.push(hextile::ANY_SUBRECTS);
    bytes.push(1);
    bytes.extend_from_slice(&subrect(1, 0, 2, 1));
    let mut fb = Framebuffer::new(32, 1).expect("framebuffer");
    let area = rect(0, 0, 32, 1);
    assert_eq!(decode_hextile(&mut fb, area, &bytes).await, Ok(0));
    let pixels = area_pixels(&fb, area);
    for (x, pixel) in pixels.iter().enumerate() {
        let expected = if x == 0 || (17..19).contains(&x) {
            bgrx(foreground)
        } else {
            bgrx(background)
        };
        assert_eq!(*pixel, expected, "pixel {x}");
    }
}

/// A raw tile leaves no background to carry: the next non-raw tile must name one.
#[tokio::test]
async fn hextile_a_raw_tile_drops_the_background() {
    let mut bytes = vec![hextile::BACKGROUND_SPECIFIED];
    bytes.extend_from_slice(&pixel_bytes([1, 2, 3]));
    bytes.push(hextile::RAW);
    for _ in 0..16 {
        bytes.extend_from_slice(&pixel_bytes([4, 5, 6]));
    }
    bytes.push(hextile::ANY_SUBRECTS); // no background specified
    bytes.push(0);
    let mut fb = Framebuffer::new(48, 1).expect("framebuffer");
    assert_eq!(
        decode_hextile(&mut fb, rect(0, 0, 48, 1), &bytes).await,
        hextile_error("hextile")
    );
    // Naming the background again makes the same third tile valid.
    let mut named = vec![hextile::BACKGROUND_SPECIFIED];
    named.extend_from_slice(&pixel_bytes([1, 2, 3]));
    named.push(hextile::RAW);
    for _ in 0..16 {
        named.extend_from_slice(&pixel_bytes([4, 5, 6]));
    }
    named.push(hextile::BACKGROUND_SPECIFIED | hextile::ANY_SUBRECTS);
    named.extend_from_slice(&pixel_bytes([7, 8, 9]));
    named.push(0);
    let mut fb = Framebuffer::new(48, 1).expect("framebuffer");
    assert_eq!(
        decode_hextile(&mut fb, rect(0, 0, 48, 1), &named).await,
        Ok(0)
    );
}

/// A tile with coloured subrectangles passes no foreground on; a later tile that uses one without
/// naming it is refused.
#[tokio::test]
async fn hextile_a_coloured_tile_drops_the_foreground() {
    let mut bytes =
        vec![hextile::BACKGROUND_SPECIFIED | hextile::ANY_SUBRECTS | hextile::SUBRECTS_COLOURED];
    bytes.extend_from_slice(&pixel_bytes([1, 2, 3]));
    bytes.push(1);
    bytes.extend_from_slice(&pixel_bytes([4, 5, 6]));
    bytes.extend_from_slice(&subrect(0, 0, 1, 1));
    bytes.push(hextile::ANY_SUBRECTS);
    bytes.push(1);
    bytes.extend_from_slice(&subrect(1, 0, 1, 1));
    let mut fb = Framebuffer::new(32, 1).expect("framebuffer");
    assert_eq!(
        decode_hextile(&mut fb, rect(0, 0, 32, 1), &bytes).await,
        hextile_error("hextile")
    );
    // Naming the foreground again makes the same second tile valid.
    let mut named =
        vec![hextile::BACKGROUND_SPECIFIED | hextile::ANY_SUBRECTS | hextile::SUBRECTS_COLOURED];
    named.extend_from_slice(&pixel_bytes([1, 2, 3]));
    named.push(1);
    named.extend_from_slice(&pixel_bytes([4, 5, 6]));
    named.extend_from_slice(&subrect(0, 0, 1, 1));
    named.push(hextile::FOREGROUND_SPECIFIED | hextile::ANY_SUBRECTS);
    named.extend_from_slice(&pixel_bytes([7, 8, 9]));
    named.push(1);
    named.extend_from_slice(&subrect(1, 0, 1, 1));
    let mut fb = Framebuffer::new(32, 1).expect("framebuffer");
    assert_eq!(
        decode_hextile(&mut fb, rect(0, 0, 32, 1), &named).await,
        Ok(0)
    );
}

/// **SubrectsColoured** without **AnySubrects** names no subrectangle at all: the bit is ignored and
/// the tile is its background, so a contradictory mask cannot make the decoder expect pixels that
/// are not there.
#[tokio::test]
async fn hextile_coloured_without_subrects_is_ignored() {
    let background = [10u8, 20, 30];
    let mut bytes = vec![hextile::BACKGROUND_SPECIFIED | hextile::FOREGROUND_SPECIFIED];
    bytes.extend_from_slice(&pixel_bytes(background));
    bytes.extend_from_slice(&pixel_bytes([200, 100, 50]));
    bytes.push(hextile::SUBRECTS_COLOURED);
    let mut fb = Framebuffer::new(32, 1).expect("framebuffer");
    let area = rect(0, 0, 32, 1);
    assert_eq!(decode_hextile(&mut fb, area, &bytes).await, Ok(0));
    assert_eq!(area_pixels(&fb, area), vec![bgrx(background); 32]);
}

/// The first non-raw tile of a rectangle must name its background.
#[tokio::test]
async fn hextile_the_first_non_raw_tile_needs_a_background() {
    for bytes in [vec![hextile::ANY_SUBRECTS, 0u8], vec![0u8]] {
        let mut fb = Framebuffer::new(16, 16).expect("framebuffer");
        assert_eq!(
            decode_hextile(&mut fb, rect(0, 0, 16, 16), &bytes).await,
            hextile_error("hextile"),
            "{bytes:02x?}"
        );
    }
    // The same tiles with the background named are accepted: the error is the missing colour, not
    // the data after it.
    let mut bytes = vec![hextile::BACKGROUND_SPECIFIED | hextile::ANY_SUBRECTS];
    bytes.extend_from_slice(&pixel_bytes([1, 2, 3]));
    bytes.push(0);
    let mut fb = Framebuffer::new(16, 16).expect("framebuffer");
    assert_eq!(
        decode_hextile(&mut fb, rect(0, 0, 16, 16), &bytes).await,
        Ok(0)
    );
}

/// A foreground may not be named for a tile whose subrectangles carry their own colours.
#[tokio::test]
async fn hextile_a_foreground_with_coloured_subrects_is_refused() {
    let mut bytes = vec![
        hextile::BACKGROUND_SPECIFIED
            | hextile::FOREGROUND_SPECIFIED
            | hextile::ANY_SUBRECTS
            | hextile::SUBRECTS_COLOURED,
    ];
    bytes.extend_from_slice(&pixel_bytes([1, 2, 3]));
    bytes.extend_from_slice(&pixel_bytes([4, 5, 6]));
    bytes.push(0);
    let mut fb = Framebuffer::new(16, 16).expect("framebuffer");
    assert_eq!(
        decode_hextile(&mut fb, rect(0, 0, 16, 16), &bytes).await,
        hextile_error("hextile")
    );
    // The same tile without the foreground is valid: the error is the contradiction, not the data.
    let mut coloured =
        vec![hextile::BACKGROUND_SPECIFIED | hextile::ANY_SUBRECTS | hextile::SUBRECTS_COLOURED];
    coloured.extend_from_slice(&pixel_bytes([1, 2, 3]));
    coloured.push(0);
    let mut fb = Framebuffer::new(16, 16).expect("framebuffer");
    assert_eq!(
        decode_hextile(&mut fb, rect(0, 0, 16, 16), &coloured).await,
        Ok(0)
    );
}

/// A subrectangle that leaves its tile is refused before a pixel of it is written (§9), whether it
/// leaves it on the right or at the bottom, by one pixel or by a whole nibble.
#[tokio::test]
async fn hextile_a_subrect_outside_its_tile_is_refused() {
    let cases = [
        (subrect(3, 0, 2, 1), "x + width"),
        (subrect(0, 3, 1, 2), "y + height"),
        (subrect(0, 0, 16, 1), "the widest subrect"),
        (subrect(0, 0, 1, 16), "the highest subrect"),
        (subrect(15, 15, 2, 1), "the last pixel"),
    ];
    for (bad, reason) in cases {
        let mut bytes = vec![
            hextile::BACKGROUND_SPECIFIED | hextile::FOREGROUND_SPECIFIED | hextile::ANY_SUBRECTS,
        ];
        bytes.extend_from_slice(&pixel_bytes([1, 2, 3]));
        bytes.extend_from_slice(&pixel_bytes([4, 5, 6]));
        bytes.push(1);
        bytes.extend_from_slice(&bad);
        let mut fb = Framebuffer::new(4, 4).expect("framebuffer");
        assert_eq!(
            decode_hextile(&mut fb, rect(0, 0, 4, 4), &bytes).await,
            hextile_error("hextileSubrect"),
            "{reason}"
        );
    }
}

/// Tiles are read left to right and top to bottom, and the last tile of a row or column is smaller.
#[tokio::test]
async fn hextile_tiles_cover_the_rectangle_in_order() {
    let colours = [[1u8, 2, 3], [4, 5, 6], [7, 8, 9], [10, 11, 12]];
    let mut bytes = Vec::new();
    for (index, colour) in colours.iter().enumerate() {
        bytes.push(hextile::RAW);
        let pixels = match index {
            0 => 16 * 16,
            1 => 16,
            2 => 16,
            _ => 1,
        };
        for _ in 0..pixels {
            bytes.extend_from_slice(&pixel_bytes(*colour));
        }
    }
    let mut fb = Framebuffer::new(20, 20).expect("framebuffer");
    let area = rect(0, 0, 17, 17);
    assert_eq!(decode_hextile(&mut fb, area, &bytes).await, Ok(0));
    for (x, y, index) in [(0u16, 0u16, 0usize), (16, 0, 1), (0, 16, 2), (16, 16, 3)] {
        assert_eq!(at(&fb, x, y), bgrx(colours[index]), "tile {index}");
    }
    assert_eq!(at(&fb, 17, 0), [0, 0, 0, 0], "right of the rectangle");
    assert_eq!(at(&fb, 0, 17), [0, 0, 0, 0], "below the rectangle");
}

/// A rectangle that is empty or reaches outside the framebuffer is refused before anything is read
/// (§9).
#[tokio::test]
async fn hextile_a_rectangle_outside_the_framebuffer_is_refused() {
    let mut fb = Framebuffer::new(4, 4).expect("framebuffer");
    for area in [rect(0, 0, 5, 1), rect(3, 3, 2, 2), rect(0, 0, 0, 1)] {
        assert_eq!(
            decode_hextile(&mut fb, area, &[]).await,
            hextile_error("rect"),
            "{area:?}"
        );
    }
    assert!(untouched(&fb));
}

// ---------------------------------------------------------------- decoder pool (V5, P2)

/// One Tight JPEG rectangle body: the control byte, the compact length and the blob.
fn tight_jpeg_body() -> Vec<u8> {
    let mut bytes = vec![0x90u8];
    bytes.extend_from_slice(&compact(JPEG_8X8.len()));
    bytes.extend_from_slice(&JPEG_8X8);
    bytes
}

/// Whether `pixel` is the BGRX of RGB (200, 40, 20) within the JPEG's own rounding.
fn is_reference_colour(pixel: [u8; 4]) -> bool {
    let close = |value: u8, expected: u8| value.abs_diff(expected) <= 3;
    close(pixel[0], 20) && close(pixel[1], 40) && close(pixel[2], 200) && pixel[3] == 0xFF
}

/// P2: two JPEG rectangles are decoded off the reader and applied to the shadow framebuffer in the
/// order the server sent them.
#[tokio::test]
async fn decoder_pool_decodes_jpegs_into_the_framebuffer() {
    let mut fb = Framebuffer::new(16, 8).expect("framebuffer");
    let mut pool = decode::DecodePool::with_workers(2);
    assert_eq!(pool.workers(), 2);
    for x in [0u16, 8] {
        pool.dispatch(rect(x, 0, 8, 8), JPEG_8X8.to_vec(), &mut fb)
            .await
            .expect("queued");
    }
    pool.apply_pending(&mut fb).await.expect("decoded");
    for area in [rect(0, 0, 8, 8), rect(8, 0, 8, 8)] {
        for pixel in area_pixels(&fb, area) {
            assert!(is_reference_colour(pixel), "{area:?}: {pixel:?}");
        }
    }
}

/// P2: the server's order is kept when rectangles overlap — the first result is applied before the
/// second is even looked at, so a failure in the second leaves the first on the screen.
#[tokio::test]
async fn decoder_pool_keeps_the_servers_order_and_stops_at_a_failure() {
    let mut fb = Framebuffer::new(8, 8).expect("framebuffer");
    let mut pool = decode::DecodePool::with_workers(2);
    pool.dispatch(rect(0, 0, 8, 8), JPEG_8X8.to_vec(), &mut fb)
        .await
        .expect("queued");
    pool.dispatch(rect(0, 0, 8, 8), vec![0xFF, 0xD8, 0x00, 0x00], &mut fb)
        .await
        .expect("queued");
    assert!(
        matches!(
            pool.apply_pending(&mut fb).await,
            Err(VncError::Protocol { stage }) if stage == "tightJpeg"
        ),
        "a broken JPEG is refused"
    );
    let pixels = area_pixels(&fb, rect(0, 0, 8, 8));
    assert!(
        pixels.iter().all(|pixel| is_reference_colour(*pixel)),
        "the rectangle before the failure was applied first"
    );
}

/// A pool without workers decodes on the caller, in order: the picture is the same, and nothing
/// waits on a thread that does not exist.
#[tokio::test]
async fn decoder_pool_without_workers_decodes_inline() {
    let mut fb = Framebuffer::new(8, 8).expect("framebuffer");
    let mut pool = decode::DecodePool::with_workers(0);
    assert_eq!(pool.workers(), 0);
    pool.dispatch(rect(0, 0, 8, 8), JPEG_8X8.to_vec(), &mut fb)
        .await
        .expect("decoded");
    pool.apply_ready(&mut fb).expect("applied");
    for pixel in area_pixels(&fb, rect(0, 0, 8, 8)) {
        assert!(is_reference_colour(pixel), "{pixel:?}");
    }
}

/// P2: the pool is bounded — never more than [`decode::MAX_WORKERS`], whatever the machine or the
/// caller asks for, and never zero on a real machine.
#[test]
fn decoder_pool_is_bounded() {
    assert_eq!(decode::MAX_WORKERS, 4);
    assert_eq!(decode::DecodePool::with_workers(9).workers(), 4);
    assert_eq!(decode::DecodePool::with_workers(1).workers(), 1);
    let workers = decode::DecodePool::new().workers();
    assert!((1..=decode::MAX_WORKERS).contains(&workers), "{workers}");
}

/// P2 through a session: an update with two Tight JPEG rectangles reaches the tab with both of
/// them, decoded on the pool.
#[tokio::test]
async fn a_tight_jpeg_update_is_decoded_through_the_pool() {
    let (result, frames) = bounded(async {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let (mut mock, _) = Mock::open(&listener, 16, 8).await;
            let mut update = update_header(2);
            for x in [0u16, 8] {
                update.extend_from_slice(&rect_header(x, 0, 8, 8, rfb::ENCODING_TIGHT));
                update.extend_from_slice(&tight_jpeg_body());
            }
            mock.send(&update).await;
            let _ = mock.finish().await;
        });
        let outcome = run_session(port).await;
        server.await.expect("the server finishes");
        outcome
    })
    .await;
    assert_eq!(result, Ok(()));
    let mut picture = vec![0u8; 16 * 8 * 4];
    for (area, pixels) in rectangles(&frames[1]) {
        for row in 0..usize::from(area.height) {
            let start = ((usize::from(area.y) + row) * 16 + usize::from(area.x)) * 4;
            let length = usize::from(area.width) * 4;
            picture[start..start + length]
                .copy_from_slice(&pixels[row * length..(row + 1) * length]);
        }
    }
    for pixel in picture.as_chunks::<4>().0 {
        assert!(is_reference_colour(*pixel), "{pixel:?}");
    }
}

/// P2: a rectangle decoded on the pool is applied before a later rectangle the server sent, so a
/// `Raw` rectangle that overwrites a JPEG's pixels wins.
#[tokio::test]
async fn a_raw_rectangle_after_a_jpeg_is_applied_after_it() {
    let (result, frames) = bounded(async {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let (mut mock, _) = Mock::open(&listener, 8, 8).await;
            let mut update = update_header(2);
            update.extend_from_slice(&rect_header(0, 0, 8, 8, rfb::ENCODING_TIGHT));
            update.extend_from_slice(&tight_jpeg_body());
            update.extend_from_slice(&raw_rect(0, 0, &[[9, 8, 7, 0]]));
            mock.send(&update).await;
            let _ = mock.finish().await;
        });
        let outcome = run_session(port).await;
        server.await.expect("the server finishes");
        outcome
    })
    .await;
    assert_eq!(result, Ok(()));
    let mut picture = vec![0u8; 8 * 8 * 4];
    for (area, pixels) in rectangles(&frames[1]) {
        for row in 0..usize::from(area.height) {
            let start = ((usize::from(area.y) + row) * 8 + usize::from(area.x)) * 4;
            let length = usize::from(area.width) * 4;
            picture[start..start + length]
                .copy_from_slice(&pixels[row * length..(row + 1) * length]);
        }
    }
    assert_eq!(picture[0..4], [9, 8, 7, 255], "the Raw pixel wins");
}

/// V5 through a session: `SetEncodings` names ZRLE and Hextile after Tight and before CopyRect and
/// Raw, and a ZRLE rectangle reaches the tab as its pixels.
#[tokio::test]
async fn a_zrle_update_reaches_the_tab_as_rectangles() {
    let (result, frames) = bounded(async {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let (mut mock, encodings) = Mock::open(&listener, 4, 2).await;
            let position = |encoding: i32| encodings.iter().position(|e| *e == encoding);
            let (tight, zrle_at, hextile_at) = (
                position(rfb::ENCODING_TIGHT),
                position(rfb::ENCODING_ZRLE),
                position(rfb::ENCODING_HEXTILE),
            );
            let (copy, raw) = (
                position(rfb::ENCODING_COPY_RECT),
                position(rfb::ENCODING_RAW),
            );
            assert!(tight < zrle_at && zrle_at < hextile_at, "{encodings:?}");
            assert!(hextile_at < copy && copy < raw, "{encodings:?}");
            let mut update = update_header(1);
            update.extend_from_slice(&rect_header(0, 0, 4, 2, rfb::ENCODING_ZRLE));
            let mut data = vec![1u8];
            data.extend_from_slice(&cpixel([9, 8, 7]));
            update.extend_from_slice(&zrle_body(&mut Deflater::new(), &data));
            mock.send(&update).await;
            let _ = mock.finish().await;
        });
        let outcome = run_session(port).await;
        server.await.expect("the server finishes");
        outcome
    })
    .await;
    assert_eq!(result, Ok(()));
    assert_eq!(size_of(&frames[0]), (4, 2));
    let rects = rectangles(&frames[1]);
    assert_eq!(rects[0].0, rect(0, 0, 4, 2));
    assert_eq!(rects[0].1, [7, 8, 9, 255].repeat(8));
}

/// V5 through a session: a Hextile rectangle reaches the tab as its pixels.
#[tokio::test]
async fn a_hextile_update_reaches_the_tab_as_rectangles() {
    let pixels = [[1u8, 2, 3, 0], [4, 5, 6, 0]];
    let (result, frames) = bounded(async move {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let (mut mock, _) = Mock::open(&listener, 2, 1).await;
            let mut update = update_header(1);
            update.extend_from_slice(&rect_header(0, 0, 2, 1, rfb::ENCODING_HEXTILE));
            update.push(hextile::RAW);
            for pixel in pixels {
                update.extend_from_slice(&pixel);
            }
            mock.send(&update).await;
            let _ = mock.finish().await;
        });
        let outcome = run_session(port).await;
        server.await.expect("the server finishes");
        outcome
    })
    .await;
    assert_eq!(result, Ok(()));
    let rects = rectangles(&frames[1]);
    assert_eq!(rects[0].0, rect(0, 0, 2, 1));
    assert_eq!(rects[0].1, [[1u8, 2, 3, 255], [4, 5, 6, 255]].concat());
}

/// S21 (§9): a rectangle a decoder refuses ends the session with its stage, and the diagnostic log
/// keeps the code — never the server's bytes.
#[tokio::test]
async fn a_failed_zrle_decode_is_logged_with_its_code() {
    let captured = crate::diaglog::capture::start();
    let (result, frames) = bounded(async {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let (mut mock, _) = Mock::open(&listener, 4, 2).await;
            let mut update = update_header(1);
            update.extend_from_slice(&rect_header(0, 0, 4, 2, rfb::ENCODING_ZRLE));
            update.extend_from_slice(&4u32.to_be_bytes());
            update.extend_from_slice(&[0xDE, 0xAD, 0xBE, 0xEF]);
            mock.send(&update).await;
            let _ = mock.finish().await;
        });
        let outcome = run_session(port).await;
        server.await.expect("the server finishes");
        outcome
    })
    .await;
    assert!(
        matches!(result, Err(VncError::Protocol { ref stage }) if stage == "zrleZlib"),
        "{result:?}"
    );
    assert_eq!(
        frames.len(),
        1,
        "only the size: no pixels of a refused rectangle"
    );
    let text = captured.text();
    assert!(
        text.contains("ERROR vnc: session loop failed"),
        "no entry: {text}"
    );
    assert!(text.contains("stage=zrleZlib"), "no code: {text}");
}

// ---------------------------------------------------------------- quality controller (R9, V6)

/// A measurement repeated `times`, each over one second, so the EWMA settles on it.
fn measure(controller: &mut quality::Controller, bytes: u64, times: u32) {
    for _ in 0..times {
        controller.measure(bytes, Duration::from_secs(1));
    }
}

/// R9: the adaptive controller starts at the middle level, rises one step after three windows 20 %
/// above the next level's floor, and never switches before its six seconds are up. A window below a
/// level's floor drops one step, but only after two of them.
#[test]
fn the_controller_drops_and_rises_with_r9s_hysteresis() {
    // Medium → High: three fast windows (6 s) 20 % above the LAN threshold.
    let mut controller = quality::Controller::new();
    assert_eq!(controller.level(), quality::Level::Medium);
    for window in 1..=3u32 {
        measure(&mut controller, 5_000_000, 10);
        let expected = (window == 3).then_some(quality::Level::High);
        assert_eq!(
            controller.advance(Duration::from_secs(2)),
            expected,
            "window {window}"
        );
    }
    assert_eq!(controller.level(), quality::Level::High);

    // High → Medium: two slow windows, but not before six seconds since the last switch.
    for window in 1..=3u32 {
        measure(&mut controller, 100_000, 20);
        // The first two windows are the rule's two; only the third brings the six seconds.
        let expected = (window == 3).then_some(quality::Level::Medium);
        assert_eq!(
            controller.advance(Duration::from_secs(2)),
            expected,
            "window {window} from High"
        );
    }
    assert_eq!(controller.level(), quality::Level::Medium);

    // Medium → Low: the same rule at the lower threshold.
    for window in 1..=3u32 {
        // 20 KB/s is under the middle level's floor (R9's 256 kbit/s), and over the 10 KB an update
        // must be for its time to be measured at all.
        measure(&mut controller, 20_000, 20);
        let expected = (window == 3).then_some(quality::Level::Low);
        assert_eq!(
            controller.advance(Duration::from_secs(2)),
            expected,
            "window {window} from Medium"
        );
    }
    // Low is the bottom of the ladder: nothing is below it.
    for _ in 0..6 {
        measure(&mut controller, 20_000, 20);
        assert_eq!(controller.advance(Duration::from_secs(2)), None);
    }
    assert_eq!(controller.level(), quality::Level::Low);
}

/// R9: an idle window is not a slow one, and an update under 10 KB is not measured at all: neither
/// ever lowers the level.
#[test]
fn an_idle_desktop_never_lowers_the_level() {
    let mut controller = quality::Controller::new();
    for _ in 0..4 {
        assert_eq!(controller.advance(Duration::from_secs(2)), None);
    }
    assert_eq!(controller.level(), quality::Level::Medium);
    assert_eq!(controller.throughput(), None, "nothing was measured");

    // A small update (a cursor move, a keystroke's echo) is under R9's 10 KB: its time says nothing
    // about the link.
    measure(&mut controller, 1_000, 20);
    assert_eq!(controller.throughput(), None);
    for _ in 0..4 {
        assert_eq!(controller.advance(Duration::from_secs(2)), None);
    }
    assert_eq!(controller.level(), quality::Level::Medium);

    // A big update is measured and smoothed: 40 KB in 100 ms is 400 KB/s, between the two
    // thresholds, so the middle level stands.
    controller.measure(40_000, Duration::from_millis(100));
    let rate = controller.throughput().expect("a measured rate");
    assert!((rate - 400_000.0).abs() < 1.0, "{rate}");
    for _ in 0..3 {
        assert_eq!(controller.advance(Duration::from_secs(2)), None);
    }
    assert_eq!(controller.level(), quality::Level::Medium);
}

/// R9: the boxes received as JPEG are tracked (a box inside one adds nothing), and a rectangle that
/// covered one losslessly stops it being tracked. Past the limit they collapse into their bounding
/// box, so a server that keeps painting small JPEGs costs no more memory than the framebuffer.
#[test]
fn lossy_areas_are_tracked_until_a_lossless_rectangle_covers_them() {
    let mut lossy = quality::Lossy::default();
    assert!(lossy.is_empty());
    let area = frames::Rect {
        x: 0,
        y: 0,
        width: 8,
        height: 4,
    };
    lossy.add(area);
    lossy.add(area);
    assert_eq!(lossy.count(), 1, "the same area twice is one");
    lossy.add(frames::Rect {
        x: 2,
        y: 1,
        width: 2,
        height: 2,
    });
    assert_eq!(lossy.count(), 1, "a box inside a tracked one adds nothing");

    // A partial cover leaves it tracked; a whole one stops it being lossy.
    lossy.cover(frames::Rect {
        x: 0,
        y: 0,
        width: 4,
        height: 2,
    });
    assert_eq!(lossy.count(), 1, "half a box is not covered");
    lossy.cover(frames::Rect {
        x: 0,
        y: 0,
        width: 8,
        height: 4,
    });
    assert!(lossy.is_empty(), "the lossless rectangle covered it");
    assert!(lossy.take().is_empty());

    // Past MAX_TRACKED the boxes collapse into their bounding box.
    for y in 0..20u16 {
        lossy.add(frames::Rect {
            x: 0,
            y,
            width: 4,
            height: 1,
        });
    }
    assert!(lossy.count() <= quality::MAX_TRACKED, "{}", lossy.count());
    let tracked = lossy.take();
    assert!(!tracked.is_empty());
    assert!(
        tracked.iter().any(|rect| rect.contains(&frames::Rect {
            x: 0,
            y: 19,
            width: 4,
            height: 1
        })),
        "{tracked:?}"
    );
    assert!(lossy.is_empty(), "take empties the tracker");
}

/// R14: "Server-bound" needs a fast round trip and slow updates, held for five seconds; a fast
/// update, a slow network or a missing measurement starts the count again.
#[test]
fn server_bound_needs_a_fast_round_trip_and_five_seconds_of_slow_updates() {
    let fast = Some(Duration::from_millis(5));
    let slow_update = Some(Duration::from_millis(400));
    let mut bound = stats::ServerBound::new(Duration::from_secs(5));
    assert!(!bound.observe(fast, slow_update, Duration::from_secs(2)));
    assert!(!bound.observe(fast, slow_update, Duration::from_secs(2)));
    assert!(
        bound.observe(fast, slow_update, Duration::from_secs(1)),
        "five seconds of a fast round trip and slow updates"
    );

    // A slow round trip is the network, not the server.
    let mut bound = stats::ServerBound::new(Duration::from_secs(5));
    for _ in 0..6 {
        assert!(!bound.observe(
            Some(Duration::from_millis(80)),
            slow_update,
            Duration::from_secs(1)
        ));
    }
    // An update that came back quickly resets the count.
    assert!(!bound.observe(fast, slow_update, Duration::from_secs(3)));
    assert!(!bound.observe(
        fast,
        Some(Duration::from_millis(10)),
        Duration::from_secs(1)
    ));
    assert!(
        !bound.observe(fast, slow_update, Duration::from_secs(3)),
        "the previous three seconds were reset by the fast update"
    );
    // A measurement that is missing (no fence, no request) never claims the server is bound.
    let mut bound = stats::ServerBound::new(Duration::from_secs(5));
    for _ in 0..6 {
        assert!(!bound.observe(None, slow_update, Duration::from_secs(1)));
        assert!(!bound.observe(fast, None, Duration::from_secs(1)));
    }
}

/// R14: `vnc_stats` omits what was never measured (never a zero), always names the quality mode and
/// the level in force, and carries the values once they are measured.
#[test]
fn the_stats_view_omits_what_was_not_measured() {
    let stats = stats::Stats::new();
    let view = stats.view();
    assert_eq!(view.quality, "auto");
    assert_eq!(view.level, "medium");
    assert_eq!(view.encoding, None);
    assert_eq!(view.throughput_bps, None);
    assert_eq!(view.round_trip_ms, None);
    assert_eq!(view.decode_ms, None);
    assert_eq!(view.request_to_update_ms, None);
    assert!(!view.server_bound);
    let json = serde_json::to_value(view).expect("a view");
    assert_eq!(json["quality"], "auto");
    assert_eq!(json["level"], "medium");
    assert_eq!(json["serverBound"], false);
    for absent in [
        "encoding",
        "throughputBps",
        "roundTripMs",
        "decodeMs",
        "requestToUpdateMs",
    ] {
        assert!(json.get(absent).is_none(), "{absent} in {json}");
    }

    stats.quality(
        quality::Mode::Manual(quality::Level::Low),
        quality::Level::Low,
    );
    stats.encoding("tightJpeg");
    stats.throughput(Some(1_500_000.0));
    stats.round_trip(Duration::from_millis(12));
    stats.decode(Duration::from_millis(4));
    stats.request_to_update(Duration::from_millis(300));
    stats.server_bound(true);
    let view = stats.view();
    assert_eq!(view.quality, "low");
    assert_eq!(view.level, "low");
    assert_eq!(view.encoding, Some("tightJpeg"));
    assert_eq!(view.throughput_bps, Some(1_500_000.0));
    assert_eq!(view.round_trip_ms, Some(12.0));
    assert_eq!(view.request_to_update_ms, Some(300.0));
    assert!(view.server_bound);
    // The decode time is smoothed: the first sample stands, a later one moves it a fifth of the way.
    stats.decode(Duration::from_millis(9));
    let smoothed = stats.view().decode_ms.expect("a smoothed decode");
    assert!((smoothed - 5.0).abs() < 0.2, "{smoothed}");
}

// ---------------------------------------------------------------- quality, lossless refresh,
// R10 scaling and R14 hidden tabs (V6)

/// What a V6 session test may drive while the mock runs: the quality (R9), the tab's controls
/// (R10's resize, R14's visibility) and what the HUD would show (R14).
struct V6 {
    quality: mpsc::Sender<session::SessionCommand>,
    controls: mpsc::Sender<Control>,
    stats: Arc<stats::Stats>,
}

impl V6 {
    async fn set_quality(&self, mode: quality::Mode) {
        self.quality
            .send(session::SessionCommand::Quality(mode))
            .await
            .expect("the session takes the quality");
    }

    async fn control(&self, control: Control) {
        self.controls
            .send(control)
            .await
            .expect("the session takes the control");
    }
}

/// Runs a `width` × `height` session on `timings`, with `run_with`'s quality channel and statistics,
/// while `script` drives the mock. Answers the session's result, its frames and its statistics.
async fn v6_session<S, F>(
    timings: session::Timings,
    width: u16,
    height: u16,
    script: S,
) -> (Result<(), VncError>, Vec<Vec<u8>>, Arc<stats::Stats>)
where
    S: FnOnce(Mock, V6) -> F + Send + 'static,
    F: std::future::Future<Output = ()> + Send + 'static,
{
    bounded(async move {
        let (listener, port) = listening().await;
        let (quality, changes) = mpsc::channel(8);
        let (controls, receiver) = mpsc::channel(64);
        let stats = Arc::new(stats::Stats::new());
        let ctx = V6 {
            quality,
            controls,
            stats: stats.clone(),
        };
        let server = tokio::spawn(async move {
            let (mock, _) = Mock::open(&listener, width, height).await;
            script(mock, ctx).await;
        });
        let connected = connect(&request(port))
            .await
            .expect("connected")
            .with_timings(timings);
        let queue = FrameQueue::new(FRAME_BUDGET);
        let sink: Arc<dyn FrameSink> = queue.clone();
        let running = tokio::spawn(session::run_with(
            connected,
            sink,
            receiver,
            changes,
            stats.clone(),
            session::SessionHooks::default(),
        ));
        let result = running.await.expect("the session task");
        server.await.expect("the server finishes");
        (result, drain(&queue), stats)
    })
    .await
}

/// The timings of a V6 test: R9's quiet second and R14's five seconds shortened, and the fence probe
/// far enough away that it never interferes with what the test reads.
fn short_timings() -> session::Timings {
    session::Timings {
        lossless_idle: Duration::from_millis(60),
        fence_probe: Duration::from_secs(60),
        server_bound: Duration::from_secs(5),
        tick: Duration::from_millis(10),
        ..session::Timings::default()
    }
}

impl Mock<TcpStream> {
    /// One `SetDesktopSize` (client message 251, R10): the size, the screen count and the screens as
    /// (id, x, y, width, height).
    async fn expect_set_desktop_size(&mut self) -> (u16, u16, u8, Vec<(u32, u16, u16, u16, u16)>) {
        let head = self.read(8).await;
        assert_eq!(head[0], 251, "SetDesktopSize, got {head:?}");
        assert_eq!(&head[1..2], &[0], "padding");
        assert_eq!(head[7], 0, "padding");
        let width = u16::from_be_bytes([head[2], head[3]]);
        let height = u16::from_be_bytes([head[4], head[5]]);
        let count = head[6];
        let mut screens = Vec::new();
        for _ in 0..count {
            let body = self.read(16).await;
            let field = |at: usize| u16::from_be_bytes([body[at], body[at + 1]]);
            screens.push((
                u32::from_be_bytes([body[0], body[1], body[2], body[3]]),
                field(4),
                field(6),
                field(8),
                field(10),
            ));
        }
        (width, height, count, screens)
    }
}

/// An `ExtendedDesktopSize` rectangle (R10): the reason in x, the status in y, the new framebuffer
/// size and one screen covering it.
fn extended_desktop_size(reason: u16, status: u16, width: u16, height: u16, id: u32) -> Vec<u8> {
    let mut bytes = Vec::new();
    for value in [reason, status, width, height] {
        bytes.extend_from_slice(&value.to_be_bytes());
    }
    bytes.extend_from_slice(&rfb::ENCODING_EXTENDED_DESKTOP_SIZE.to_be_bytes());
    bytes.extend_from_slice(&[1, 0, 0, 0]);
    bytes.extend_from_slice(&id.to_be_bytes());
    for value in [0u16, 0, width, height] {
        bytes.extend_from_slice(&value.to_be_bytes());
    }
    bytes.extend_from_slice(&0u32.to_be_bytes());
    bytes
}

/// R9: the **Quality** menu reaches the running session — a new `SetEncodings` goes out at once, the
/// HUD follows, and going back to `auto` restores the adaptive level's encodings.
#[tokio::test]
async fn a_quality_change_sends_new_encodings_mid_session() {
    let (result, frames, _stats) = v6_session(short_timings(), 8, 8, |mut mock, ctx| async move {
        // An update first, so the HUD has an encoding to show (R14).
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(0, 0, &[[9, 9, 9, 0]]));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0, "the pipelined request");
        assert_eq!(ctx.stats.view().encoding, Some("raw"));
        assert!(ctx.stats.view().request_to_update_ms.is_some());

        // R9's lossless level: no JPEG pseudo-encoding at all.
        ctx.set_quality(quality::Mode::Manual(quality::Level::Lossless))
            .await;
        let encodings = mock.expect_encodings().await;
        assert!(
            !encodings
                .iter()
                .any(|encoding| (-32..=-23).contains(encoding)),
            "{encodings:?}"
        );
        assert!(encodings.contains(&rfb::ENCODING_TIGHT), "{encodings:?}");
        assert_eq!(ctx.stats.view().quality, "lossless");
        assert_eq!(ctx.stats.view().level, "lossless");

        // Back to the adaptive default: the middle level's encodings, JPEG included.
        ctx.set_quality(quality::Mode::Auto).await;
        let encodings = mock.expect_encodings().await;
        assert!(
            encodings
                .iter()
                .any(|encoding| (-32..=-23).contains(encoding)),
            "{encodings:?}"
        );
        assert_eq!(ctx.stats.view().quality, "auto");
        assert_eq!(ctx.stats.view().level, "medium");
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
    assert_eq!(size_of(&frames[0]), (8, 8));
}

/// R9: the desktop goes quiet with a JPEG on screen, so the client asks for that box again with the
/// JPEG pseudo-encodings left out, then restores its own — and only that box, not the whole screen.
#[tokio::test]
async fn a_quiet_desktop_with_a_jpeg_is_refreshed_losslessly() {
    let (result, _frames, _stats) =
        v6_session(short_timings(), 8, 8, |mut mock, _ctx| async move {
            // A JPEG 8 × 8 fills the whole framebuffer, so the tracked box is the whole desktop.
            let mut update = update_header(1);
            update.extend_from_slice(&rect_header(0, 0, 8, 8, rfb::ENCODING_TIGHT));
            update.extend_from_slice(&tight_jpeg_body());
            mock.send(&update).await;
            assert!(
                mock.expect_request().await.0,
                "the update's pipelined request"
            );

            // R9: a second after the desktop goes quiet, the lossless encodings, the request for the
            // lossy box only, and the session's own encodings again.
            let lossless = mock.expect_encodings().await;
            assert!(
                !lossless
                    .iter()
                    .any(|encoding| (-32..=-23).contains(encoding)),
                "{lossless:?}"
            );
            let (incremental, x, y, w, h) = mock.expect_request().await;
            assert!(!incremental, "the refresh is not incremental");
            assert_eq!(
                (x, y, w, h),
                (0, 0, 8, 8),
                "the lossy box, not the whole screen"
            );
            let restored = mock.expect_encodings().await;
            assert!(
                restored
                    .iter()
                    .any(|encoding| (-32..=-23).contains(encoding)),
                "JPEG is back: {restored:?}"
            );
            assert_eq!(mock.finish().await, Vec::<u8>::new());
        })
        .await;
    assert_eq!(result, Ok(()));
}

/// R9: any input cancels a pending lossless refresh, so a session the user is working in never
/// spends a round trip on one.
#[tokio::test]
async fn input_cancels_a_pending_lossless_refresh() {
    let (result, _frames, _stats) = v6_session(short_timings(), 8, 8, |mut mock, ctx| async move {
        let mut update = update_header(1);
        update.extend_from_slice(&rect_header(0, 0, 8, 8, rfb::ENCODING_TIGHT));
        update.extend_from_slice(&tight_jpeg_body());
        mock.send(&update).await;
        assert!(
            mock.expect_request().await.0,
            "the update's pipelined request"
        );
        // The user types: the pending refresh is cancelled, so no encodings and no request follow
        // while the desktop stays quiet. The next message the server sees is the session's move.
        ctx.control(Control::Input(vec![InputEvent::Move { x: 1, y: 2 }]))
            .await;
        assert_eq!(mock.read(6).await, pointer(0, 1, 2));
        assert_eq!(mock.finish().await, Vec::<u8>::new(), "no lossless refresh");
    })
    .await;
    assert_eq!(result, Ok(()));
}

/// R9 with Continuous Updates (R7): the refresh stops the server pushing first — a request for an
/// area means nothing while it is pushing — and the update that answers the refresh turns them back
/// on.
#[tokio::test]
async fn a_lossless_refresh_stops_continuous_updates_first() {
    let (result, _frames, _stats) =
        v6_session(short_timings(), 8, 8, |mut mock, _ctx| async move {
            mock.send(&server_fence(FENCE_REQUEST, &[])).await;
            assert_eq!(mock.expect_fence().await, (0, Vec::new()));
            mock.send(&END_OF_CONTINUOUS_UPDATES).await;
            let mut update = update_header(1);
            update.extend_from_slice(&rect_header(0, 0, 8, 8, rfb::ENCODING_TIGHT));
            update.extend_from_slice(&tight_jpeg_body());
            mock.send(&update).await;
            assert!(mock.expect_request().await.0, "the first update's request");
            assert_eq!(mock.expect_enable().await, (true, 0, 0, 8, 8));

            // The desktop is now quiet with a JPEG on it (R9): continuous updates off for the whole
            // framebuffer, then the lossless encodings, the box asked for again, and the session's own
            // encodings restored.
            assert_eq!(mock.expect_enable().await, (false, 0, 0, 8, 8));
            let lossless = mock.expect_encodings().await;
            assert!(
                !lossless
                    .iter()
                    .any(|encoding| (-32..=-23).contains(encoding)),
                "{lossless:?}"
            );
            let (incremental, x, y, w, h) = mock.expect_request().await;
            assert!(!incremental);
            assert_eq!((x, y, w, h), (0, 0, 8, 8));
            let restored = mock.expect_encodings().await;
            assert!(
                restored
                    .iter()
                    .any(|encoding| (-32..=-23).contains(encoding)),
                "{restored:?}"
            );
            // The update that answers the refresh turns continuous updates back on.
            let mut update = update_header(1);
            update.extend_from_slice(&raw_rect(0, 0, &[[1, 2, 3, 0]]));
            mock.send(&update).await;
            assert!(
                mock.expect_request().await.0,
                "the pipeline while they were off"
            );
            assert_eq!(mock.expect_enable().await, (true, 0, 0, 8, 8));
            assert_eq!(mock.finish().await, Vec::<u8>::new());
        })
        .await;
    assert_eq!(result, Ok(()));
}

/// R10: an `ExtendedDesktopSize` rectangle resizes the desktop, and a resize request becomes
/// `SetDesktopSize` — one screen covering the new size, with the server's own screen id.
#[tokio::test]
async fn extended_desktop_size_resizes_and_a_resize_request_asks_for_a_new_size() {
    let (result, frames, _stats) = v6_session(short_timings(), 8, 8, |mut mock, ctx| async move {
        let mut update = update_header(1);
        update.extend_from_slice(&extended_desktop_size(0, 0, 6, 3, 7));
        mock.send(&update).await;
        // R7's pipeline, then R10's whole picture at the new size.
        assert!(mock.expect_request().await.0, "the update's request");
        let (incremental, x, y, w, h) = mock.expect_request().await;
        assert!(!incremental, "the resized picture is asked for whole");
        assert_eq!((x, y, w, h), (0, 0, 6, 3));
        // R10: the pane's size, as one screen that keeps the server's id.
        ctx.control(Control::Resize(crate::rdp::input::desktop_request(
            1024, 768, 100,
        )))
        .await;
        let (width, height, count, screens) = mock.expect_set_desktop_size().await;
        assert_eq!((width, height, count), (1024, 768, 1));
        assert_eq!(screens, vec![(7, 0, 0, 1024, 768)]);
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
    assert_eq!(size_of(&frames[0]), (8, 8));
    assert_eq!(size_of(&frames[1]), (6, 3), "the tab learns the new size");
}

/// R10: a server that refuses the layout keeps the picture it had, and a resize request to a server
/// that never announced `ExtendedDesktopSize` sends nothing at all (V4's behaviour).
#[tokio::test]
async fn a_refused_or_unsupported_resize_changes_nothing() {
    let (result, frames, _stats) = v6_session(short_timings(), 8, 8, |mut mock, ctx| async move {
        let mut update = update_header(1);
        update.extend_from_slice(&extended_desktop_size(1, 2, 6, 3, 7));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0, "the update's request");
        // Reason 1 with a status is the server refusing: nothing is resized.
        ctx.control(Control::Resize(crate::rdp::input::desktop_request(
            1024, 768, 100,
        )))
        .await;
        let (width, height, count, _screens) = mock.expect_set_desktop_size().await;
        assert_eq!((width, height, count), (1024, 768, 1));
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
    assert_eq!(frames.len(), 1, "the refused layout resized nothing");
    assert_eq!(size_of(&frames[0]), (8, 8));
}

/// R14: a hidden tab asks for nothing more; shown again, it asks for the whole screen
/// non-incrementally and the pipeline resumes.
#[tokio::test]
async fn a_hidden_tab_asks_for_nothing_and_is_asked_for_whole_when_shown() {
    let (result, _frames, _stats) = v6_session(short_timings(), 8, 8, |mut mock, ctx| async move {
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(0, 0, &[[1, 2, 3, 0]]));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0, "the update's request");
        // Hidden. A move confirms the visibility reached the session (the controls are handled in
        // order), so what follows is a hidden tab for certain.
        ctx.control(Control::Visibility {
            visible: false,
            document_hidden: false,
        })
        .await;
        ctx.control(Control::Input(vec![InputEvent::Move { x: 5, y: 5 }]))
            .await;
        assert_eq!(mock.read(6).await, pointer(0, 5, 5));
        // The update the server sends while the tab is hidden asks for nothing: the session is
        // silent, and the next bytes are the request that showing the tab sends.
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(1, 0, &[[4, 5, 6, 0]]));
        mock.send(&update).await;
        ctx.control(Control::Visibility {
            visible: true,
            document_hidden: false,
        })
        .await;
        let (incremental, x, y, w, h) = mock.expect_request().await;
        assert!(!incremental, "shown again, the screen is asked for whole");
        assert_eq!((x, y, w, h), (0, 0, 8, 8));
        // And the pipeline is back: the next update has its request out before its rectangles are
        // read, as R7 asks.
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(2, 0, &[[7, 8, 9, 0]]));
        mock.send(&update).await;
        let requests = tokio::time::timeout(Duration::from_millis(500), async {
            let mut requests = Vec::new();
            loop {
                let (incremental, ..) = mock.expect_request().await;
                requests.push(incremental);
                if requests.len() == 2 {
                    return requests;
                }
            }
        })
        .await
        .expect("the pipeline resumes");
        assert!(
            requests.iter().all(|incremental| *incremental),
            "{requests:?}"
        );
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
}

/// R14 with Continuous Updates (R7): a hidden tab disables them for the whole framebuffer, a shown
/// one asks for the whole screen, and the update that answers it enables them again.
#[tokio::test]
async fn a_hidden_tab_disables_continuous_updates() {
    let (result, _frames, _stats) = v6_session(short_timings(), 8, 8, |mut mock, ctx| async move {
        mock.send(&server_fence(FENCE_REQUEST, &[])).await;
        assert_eq!(mock.expect_fence().await, (0, Vec::new()));
        mock.send(&END_OF_CONTINUOUS_UPDATES).await;
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(0, 0, &[[1, 2, 3, 0]]));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0, "the first update's request");
        assert_eq!(mock.expect_enable().await, (true, 0, 0, 8, 8));

        ctx.control(Control::Visibility {
            visible: false,
            document_hidden: false,
        })
        .await;
        assert_eq!(
            mock.expect_enable().await,
            (false, 0, 0, 8, 8),
            "a hidden tab stops the server pushing"
        );
        ctx.control(Control::Visibility {
            visible: true,
            document_hidden: false,
        })
        .await;
        let (incremental, x, y, w, h) = mock.expect_request().await;
        assert!(!incremental);
        assert_eq!((x, y, w, h), (0, 0, 8, 8));
        // The update that answers it turns continuous updates back on; while they were off, the
        // pipeline asked for the next update as it started (R7).
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(0, 0, &[[4, 5, 6, 0]]));
        mock.send(&update).await;
        assert!(
            mock.expect_request().await.0,
            "the pipeline while they were off"
        );
        assert_eq!(mock.expect_enable().await, (true, 0, 0, 8, 8));
        assert_eq!(mock.finish().await, Vec::<u8>::new());
    })
    .await;
    assert_eq!(result, Ok(()));
}

/// R14: the manager answers the HUD only for a live session, and takes a quality change only then.
#[tokio::test]
async fn the_manager_answers_stats_and_quality_only_for_a_live_session() {
    let manager = VncManager::default();
    assert!(manager.stats("tab").is_none());
    assert!(!manager.set_quality("tab", quality::Mode::Auto));

    let attempt = manager.begin("tab").expect("a claim");
    let task = tokio::spawn(async {});
    let (quality, mut changes) = mpsc::channel(8);
    let stats = Arc::new(stats::Stats::new());
    assert!(manager.publish(
        "tab",
        attempt.generation,
        task.abort_handle(),
        quality,
        stats.clone()
    ));
    assert!(manager.stats("tab").is_some());
    assert!(manager.set_quality("tab", quality::Mode::Manual(quality::Level::High)));
    assert!(
        matches!(
            changes.recv().await,
            Some(session::SessionCommand::Quality(quality::Mode::Manual(
                quality::Level::High
            )))
        ),
        "the session's loop is told"
    );
    assert!(manager.close("tab"));
    assert!(manager.stats("tab").is_none());
}

// ---------------------------------------------------------------- R5, R5b, R6: security and pinning

use std::path::Path;

use super::known_hosts;
use super::security;
use super::vencrypt;

/// The facts [`security::choose`] is given for a private peer with a password and a 3.8 handshake:
/// everything R5's decision may depend on, at its most permissive.
fn context(setting: VncSecurity) -> security::Context {
    security::Context {
        setting,
        pinned: false,
        cleartext_allowed: true,
        has_password: true,
        vencrypt: true,
    }
}

/// R5: with VeNCrypt offered, `auto` takes it, whatever else the server lists (VNC Authentication,
/// `None`, RSA-AES or an unsupported type).
#[test]
fn auto_prefers_vencrypt_over_every_other_type() {
    for offered in [
        vec![2, 19],
        vec![1, 2, 19],
        vec![5, 19],
        vec![19, 129],
        vec![30, 19],
    ] {
        assert_eq!(
            security::choose(&offered, context(VncSecurity::Auto)),
            Ok(security::Choice::VenCrypt),
            "{offered:?}"
        );
    }
    // R5: a `tls` or `vencrypt` session takes it too, so encryption is what it gets.
    for setting in [VncSecurity::Tls, VncSecurity::Vencrypt] {
        assert_eq!(
            security::choose(&[1, 2, 19], context(setting)),
            Ok(security::Choice::VenCrypt),
            "{setting:?}"
        );
    }
}

/// R5/R5b: without an encrypted type, `auto` uses VNC Authentication on a private peer — never `None`
/// when a password is there — and refuses a public one as [`VncError::InsecurePeer`].
#[test]
fn auto_uses_cleartext_only_on_a_private_peer() {
    assert_eq!(
        security::choose(&[1, 2], context(VncSecurity::Auto)),
        Ok(security::Choice::VncAuth)
    );
    assert_eq!(
        security::choose(&[1], context(VncSecurity::Auto)),
        Ok(security::Choice::None)
    );
    // R6: no password is what asks the tab for one, even when `None` is also offered.
    let mut without_password = context(VncSecurity::Auto);
    without_password.has_password = false;
    assert_eq!(
        security::choose(&[1, 2], without_password),
        Err(VncError::PasswordRequired)
    );
    // R5b: a public peer is refused, and the clear text types it offered are not used.
    let mut public = context(VncSecurity::Auto);
    public.cleartext_allowed = false;
    assert_eq!(
        security::choose(&[1, 2], public),
        Err(VncError::InsecurePeer)
    );
    // R5: an explicit `none` clears the way to a public peer.
    let mut explicit = context(VncSecurity::None);
    explicit.cleartext_allowed = true;
    assert_eq!(
        security::choose(&[2], explicit),
        Ok(security::Choice::VncAuth)
    );
}

/// R5/R5b: through R5a's SSH tunnel the SSH leg is judged, not the VNC host, so clear text RFB is
/// allowed inside it without any socket of ours having reached the VNC host. R5's order still holds:
/// VeNCrypt is taken first, RSA-AES is refused by name, a missing password is still asked for, and a
/// pinned host still refuses a downgrade.
#[test]
fn a_tunnel_permits_cleartext_to_a_host_that_is_not_private() {
    let mut tunnel = context(VncSecurity::SshTunnel);
    // There is no peer to judge: the session opened no socket of its own.
    tunnel.cleartext_allowed = false;
    assert_eq!(
        security::choose(&[1, 2], tunnel),
        Ok(security::Choice::VncAuth)
    );
    assert_eq!(security::choose(&[1], tunnel), Ok(security::Choice::None));
    // R6: a server that wants a password and none is there still asks the tab for one.
    let mut without_password = tunnel;
    without_password.has_password = false;
    assert_eq!(
        security::choose(&[1, 2], without_password),
        Err(VncError::PasswordRequired)
    );
    // R5: encryption is still preferred inside the tunnel, and RSA-AES is still named, not downgraded.
    assert_eq!(
        security::choose(&[1, 2, 19], tunnel),
        Ok(security::Choice::VenCrypt)
    );
    assert_eq!(
        security::choose(&[129, 2], tunnel),
        Err(VncError::UnsupportedSecurity {
            requested: "RSA-AES 256".to_string()
        })
    );
    // R5's downgrade rule applies inside the tunnel too.
    let mut pinned = tunnel;
    pinned.pinned = true;
    assert_eq!(security::choose(&[1, 2], pinned), Err(VncError::Downgrade));
}

/// R5's downgrade rule: a host that has a pin and now offers no encryption at all is refused, in
/// every setting — never silently connected in clear text.
#[test]
fn a_pinned_host_that_offers_no_encryption_is_a_downgrade() {
    for setting in [
        VncSecurity::Auto,
        VncSecurity::Tls,
        VncSecurity::Vencrypt,
        VncSecurity::None,
        VncSecurity::SshTunnel,
    ] {
        let mut pinned = context(setting);
        pinned.pinned = true;
        assert_eq!(
            security::choose(&[1, 2], pinned),
            Err(VncError::Downgrade),
            "{setting:?}"
        );
        assert_eq!(
            security::choose(&[2], pinned),
            Err(VncError::Downgrade),
            "{setting:?}"
        );
    }
}

/// R5, R6: RSA-AES is offered by the server and named in the refusal instead of being downgraded to
/// clear text, in every setting; the two-step and 256-bit variants keep their own names.
#[test]
fn rsa_aes_is_refused_by_name() {
    let cases = [
        (vec![5, 1, 2], "RSA-AES"),
        (vec![13], "RSA-AES (two-step)"),
        (vec![129], "RSA-AES 256"),
        (vec![133], "RSA-AES 256 (two-step)"),
    ];
    for (offered, name) in cases {
        for setting in [VncSecurity::Auto, VncSecurity::Tls, VncSecurity::Vencrypt] {
            assert_eq!(
                security::choose(&offered, context(setting)),
                Err(VncError::UnsupportedSecurity {
                    requested: name.to_string()
                }),
                "{offered:?} {setting:?}"
            );
        }
    }
    // A pinned host that still offers an encrypted type is unsupported, not a downgrade.
    let mut pinned = context(VncSecurity::Auto);
    pinned.pinned = true;
    assert_eq!(
        security::choose(&[129], pinned),
        Err(VncError::UnsupportedSecurity {
            requested: "RSA-AES 256".to_string()
        })
    );
}

/// R5: the unencrypted RSA-AES variants (6, 130) count as no encryption, so they reach the clear-text
/// rules and never the encrypted ones.
#[test]
fn an_unencrypted_rsa_aes_type_counts_as_cleartext() {
    assert_eq!(
        security::choose(&[6, 2], context(VncSecurity::Auto)),
        Ok(security::Choice::VncAuth)
    );
    assert_eq!(
        security::choose(&[6], context(VncSecurity::Auto)),
        Err(VncError::UnsupportedSecurity {
            requested: "RSA-AES (unencrypted)".to_string()
        })
    );
    assert_eq!(
        security::choose(&[130, 2], context(VncSecurity::Auto)),
        Ok(security::Choice::VncAuth)
    );
    // Pinned, they are still no encryption: the downgrade refusal applies.
    let mut pinned = context(VncSecurity::Auto);
    pinned.pinned = true;
    assert_eq!(security::choose(&[6, 1], pinned), Err(VncError::Downgrade));
}

/// R5: `tls` and `vencrypt` never fall back to clear text, whatever the server offers instead.
#[test]
fn tls_and_vencrypt_never_fall_back_to_cleartext() {
    for setting in [VncSecurity::Tls, VncSecurity::Vencrypt] {
        assert_eq!(
            security::choose(&[1, 2], context(setting)),
            Err(VncError::EncryptionRequired),
            "{setting:?}"
        );
        assert_eq!(
            security::choose(&[30], context(setting)),
            Err(VncError::EncryptionRequired),
            "{setting:?}"
        );
    }
}

/// R6: a type this client does not speak is refused by the name the tab shows, never connected
/// blindly.
#[test]
fn an_unsupported_type_is_named_in_the_refusal() {
    for (offered, name) in [
        (vec![30], "Apple Remote Desktop"),
        (vec![16], "Tight"),
        (vec![20], "SASL"),
        (vec![200], "type 200"),
    ] {
        assert_eq!(
            security::choose(&offered, context(VncSecurity::Auto)),
            Err(VncError::UnsupportedSecurity {
                requested: name.to_string()
            }),
            "{offered:?}"
        );
    }
}

/// R5: VeNCrypt needs the security list only a 3.7 or 3.8 handshake has, so a 3.3 server that names
/// it is refused by name rather than spoken to with a version exchange it does not expect.
#[test]
fn vencrypt_is_refused_when_the_handshake_cannot_carry_it() {
    let mut legacy = context(VncSecurity::Auto);
    legacy.vencrypt = false;
    assert_eq!(
        security::choose(&[19], legacy),
        Err(VncError::UnsupportedSecurity {
            requested: "VeNCrypt".to_string()
        })
    );
}

/// R5: the sub-type is the strongest one the server lists — `X509Plain` with a user name and a
/// password, then `X509Vnc`, then `X509None`.
#[test]
fn vencrypt_picks_the_strongest_x509_subtype_the_server_lists() {
    let both = vencrypt::Credentials {
        username: Some("user"),
        password: Some("password"),
    };
    let no_user = vencrypt::Credentials {
        username: None,
        password: Some("password"),
    };
    let neither = vencrypt::Credentials::default();
    let all = [
        vencrypt::SUBTYPE_X509_NONE,
        vencrypt::SUBTYPE_X509_VNC,
        vencrypt::SUBTYPE_X509_PLAIN,
    ];
    assert_eq!(
        vencrypt::plan(&all, both),
        vencrypt::Plan::Use(vencrypt::SUBTYPE_X509_PLAIN)
    );
    assert_eq!(
        vencrypt::plan(&all, no_user),
        vencrypt::Plan::Use(vencrypt::SUBTYPE_X509_VNC)
    );
    assert_eq!(
        vencrypt::plan(&all, neither),
        vencrypt::Plan::Use(vencrypt::SUBTYPE_X509_NONE)
    );
    // What the server lists decides, never a fixed order of preference.
    assert_eq!(
        vencrypt::plan(
            &[vencrypt::SUBTYPE_X509_PLAIN, vencrypt::SUBTYPE_X509_NONE],
            both
        ),
        vencrypt::Plan::Use(vencrypt::SUBTYPE_X509_PLAIN)
    );
    assert_eq!(
        vencrypt::plan(&[vencrypt::SUBTYPE_X509_VNC], both),
        vencrypt::Plan::Use(vencrypt::SUBTYPE_X509_VNC)
    );
}

/// R6: a sub-type that needs a password the session does not have asks the tab for one, unless
/// `X509None` is available, which needs nothing.
#[test]
fn vencrypt_asks_for_a_password_rather_than_connecting_without_one() {
    let none = vencrypt::Credentials {
        username: Some("user"),
        password: None,
    };
    assert_eq!(
        vencrypt::plan(&[vencrypt::SUBTYPE_X509_VNC], none),
        vencrypt::Plan::NeedsPassword(vencrypt::SUBTYPE_X509_VNC)
    );
    assert_eq!(
        vencrypt::plan(&[vencrypt::SUBTYPE_X509_PLAIN], none),
        vencrypt::Plan::NeedsPassword(vencrypt::SUBTYPE_X509_PLAIN)
    );
    assert_eq!(
        vencrypt::plan(
            &[vencrypt::SUBTYPE_X509_NONE, vencrypt::SUBTYPE_X509_VNC],
            none
        ),
        vencrypt::Plan::Use(vencrypt::SUBTYPE_X509_NONE)
    );
}

/// R5: the clear-text `Plain` (256) and the anonymous-TLS sub-types (257, 258, 259) are never chosen,
/// whatever the session has to give.
#[test]
fn vencrypt_never_picks_the_clear_text_or_anonymous_subtypes() {
    let both = vencrypt::Credentials {
        username: Some("user"),
        password: Some("password"),
    };
    assert_eq!(
        vencrypt::plan(
            &[
                vencrypt::SUBTYPE_PLAIN,
                vencrypt::SUBTYPE_TLS_NONE,
                vencrypt::SUBTYPE_TLS_VNC,
                vencrypt::SUBTYPE_TLS_PLAIN,
            ],
            both
        ),
        vencrypt::Plan::NoUsableSubtype
    );
    assert_eq!(vencrypt::plan(&[], both), vencrypt::Plan::NoUsableSubtype);
    // One X.509 sub-type among them is enough to use the server.
    assert_eq!(
        vencrypt::plan(
            &[vencrypt::SUBTYPE_TLS_VNC, vencrypt::SUBTYPE_X509_VNC],
            both
        ),
        vencrypt::Plan::Use(vencrypt::SUBTYPE_X509_VNC)
    );
    // The refusal names what the server did offer (R6).
    assert_eq!(
        vencrypt::describe(&[vencrypt::SUBTYPE_TLS_VNC]),
        "VeNCrypt TLS without a certificate"
    );
    assert_eq!(
        vencrypt::describe(&[vencrypt::SUBTYPE_PLAIN]),
        "VeNCrypt Plain without TLS"
    );
}

/// A self-signed certificate for `host`, its private key and the SPKI fingerprint a pin stores (R5).
fn certificate(host: &str) -> (Vec<u8>, Vec<u8>, String) {
    let key = rcgen::KeyPair::generate().expect("a key");
    let params = rcgen::CertificateParams::new(vec![host.to_string()]).expect("parameters");
    let certificate = params.self_signed(&key).expect("a certificate");
    let der = certificate.der().to_vec();
    let fingerprint = fingerprint(&der);
    (der, key.serialize_der(), fingerprint)
}

/// What the pin covers: SHA-256 over the DER SubjectPublicKeyInfo, `AA:BB:…`, exactly as the
/// connection computes it.
fn fingerprint(der: &[u8]) -> String {
    presented(der).spki_sha256
}

/// The certificate as the pin check reads it.
fn presented(der: &[u8]) -> crate::rdp::certificate::Presented {
    use x509_cert::der::Decode as _;
    let parsed = x509_cert::Certificate::from_der(der).expect("a certificate");
    crate::rdp::certificate::presented(&parsed).expect("a readable certificate")
}

/// The pin of a fingerprint, as `vnc_known_hosts.json` stores it.
fn pin(fingerprint: &str) -> known_hosts::KnownHost {
    known_hosts::KnownHost {
        spki_sha256: fingerprint.to_string(),
        subject: "CN=pinned".to_string(),
        first_seen: 1,
    }
}

/// R5, R6a: a pinned key connects; a host with no pin is reported with its fingerprint and the
/// certificate's own fields; a changed key is refused with both fingerprints.
#[test]
fn the_pin_decides_between_a_known_a_new_and_a_changed_certificate() {
    let (der, _, fingerprint) = certificate("vnc-test.local");
    let shown = presented(&der);
    assert_eq!(
        known_hosts::verify(Some(&pin(&fingerprint)), &shown),
        Ok(())
    );
    // The pin is compared in one shape, however it was written.
    let lowercase = fingerprint.to_ascii_lowercase().replace(':', "");
    assert_eq!(known_hosts::verify(Some(&pin(&lowercase)), &shown), Ok(()));
    // First use: what R6a's prompt is built from.
    match known_hosts::verify(None, &shown) {
        Err(VncError::UnknownHost {
            fingerprint: shown_fingerprint,
            certificate,
        }) => {
            assert_eq!(shown_fingerprint, fingerprint);
            assert_eq!(certificate.subject, shown.subject);
            assert_eq!(certificate.issuer, shown.issuer);
            assert!(certificate.self_signed, "a self-signed certificate");
            assert!(!certificate.not_after.is_empty());
        }
        other => panic!("expected unknownHost, got {other:?}"),
    }
    // A pin of another key: refused, with both fingerprints.
    let (_, _, other) = certificate("vnc-test.local");
    assert_eq!(
        known_hosts::verify(Some(&pin(&other)), &shown),
        Err(VncError::CertificateChanged {
            old: other,
            new: fingerprint,
        })
    );
}

/// R5, R6a: the VNC pins live in their own file, remembering and forgetting as RDP's do, and a file
/// that cannot be read is an error rather than an empty list (fail closed).
#[test]
fn the_vnc_pin_store_remembers_forgets_and_never_fails_open() {
    let (_dir, path) = pin_store();
    let mut store = known_hosts::KnownHosts::load(&path).expect("an empty store");
    assert!(store.list().is_empty());
    store
        .remember("host:5901", "AA:BB", "CN=host", 7)
        .expect("stored");
    // A second store sees the pin, and forgetting it leaves the file empty again.
    let mut other = known_hosts::KnownHosts::load(&path).expect("the same store");
    let listed = other.list();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].0, "host:5901");
    assert_eq!(listed[0].1.spki_sha256, "AA:BB");
    assert_eq!(listed[0].1.subject, "CN=host");
    assert_eq!(listed[0].1.first_seen, 7);
    assert!(other.forget("host:5901").expect("forgotten"));
    assert!(!other.forget("host:5901").expect("nothing left to forget"));
    assert!(
        known_hosts::KnownHosts::load(&path)
            .expect("empty")
            .list()
            .is_empty()
    );
    // R6b: another key never overwrites a pin.
    other
        .remember("host:5901", "AA:BB", "CN=host", 7)
        .expect("stored");
    assert!(other.remember("host:5901", "CC:DD", "CN=host", 8).is_err());
    // Fail closed: a malformed file is an error, never an empty list.
    std::fs::write(&path, b"{ not json").expect("write");
    assert!(known_hosts::KnownHosts::load(&path).is_err());
}

/// A TLS server configuration with one certificate and the key it belongs to.
fn server_config(certificate: Vec<u8>, key: Vec<u8>) -> tokio_rustls::rustls::ServerConfig {
    tokio_rustls::rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(
            vec![tokio_rustls::rustls::pki_types::CertificateDer::from(
                certificate,
            )],
            tokio_rustls::rustls::pki_types::PrivateKeyDer::Pkcs8(
                tokio_rustls::rustls::pki_types::PrivatePkcs8KeyDer::from(key),
            ),
        )
        .expect("a TLS server configuration")
}

/// The plain part of a mock VeNCrypt server: the RFB version, security type 19, the VeNCrypt version
/// exchange and the sub-type list. Returns the mock positioned before the client's choice.
async fn accept_vencrypt(listener: &TcpListener, subtypes: &[u32]) -> Mock<TcpStream> {
    accept_vencrypt_offering(listener, &[vencrypt::SECURITY_VENCRYPT], subtypes).await
}

/// [`accept_vencrypt`] with the top-level security list `types` (which must include 19), as a
/// TigerVNC server that also lists VNC Authentication sends it: `[19, 2]`.
async fn accept_vencrypt_offering(
    listener: &TcpListener,
    types: &[u8],
    subtypes: &[u32],
) -> Mock<TcpStream> {
    let mut mock = Mock::accept(listener).await;
    mock.send(b"RFB 003.008\n").await;
    assert_eq!(mock.read(12).await, b"RFB 003.008\n");
    let mut list = vec![u8::try_from(types.len()).expect("at most 255 types")];
    list.extend_from_slice(types);
    mock.send(&list).await;
    assert_eq!(
        mock.read(1).await,
        vec![vencrypt::SECURITY_VENCRYPT],
        "the security type"
    );
    assert_eq!(
        mock.read(2).await,
        vencrypt::VERSION.to_vec(),
        "VeNCrypt 0.2"
    );
    mock.send(&[vencrypt::VERSION[0], vencrypt::VERSION[1], 0])
        .await;
    let mut list = vec![u8::try_from(subtypes.len()).expect("at most 255 sub-types")];
    for subtype in subtypes {
        list.extend_from_slice(&subtype.to_be_bytes());
    }
    mock.send(&list).await;
    mock
}

/// The client's sub-type choice, then the TLS handshake with `certificate`.
async fn upgrade_vencrypt(
    mut mock: Mock<TcpStream>,
    expected: u32,
    certificate: (&[u8], &[u8]),
) -> Mock<tokio_rustls::server::TlsStream<TcpStream>> {
    let chosen = u32::from_be_bytes(mock.read(4).await.try_into().expect("four bytes"));
    assert_eq!(chosen, expected, "the client's sub-type");
    let config = server_config(certificate.0.to_vec(), certificate.1.to_vec());
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
    let tls = acceptor
        .accept(mock.stream)
        .await
        .expect("the TLS handshake");
    Mock::over(tls)
}

/// Connects `request` against `store`, the `vnc_known_hosts.json` the session checks its pins against.
async fn connect_with(
    request: &VncConnectRequest,
    store: &Path,
) -> Result<session::Connected, VncError> {
    let (_ssh_dir, ssh) = ssh_known_hosts();
    session::connect(request, None, store, &ssh).await
}

/// Pins `address` to `fingerprint` in `store`, as `vnc_trust_host` does after R6a's prompt.
fn trust(store: &Path, address: &str, fingerprint: &str) {
    let mut pins = known_hosts::KnownHosts::load(store).expect("an empty store");
    pins.remember(address, fingerprint, "CN=pinned", 1)
        .expect("pinned");
}

/// R5: VeNCrypt `X509Vnc` runs VNC Authentication inside TLS, after the pin of the certificate
/// matched, and the session then lives on that TLS stream exactly as a clear-text one does.
#[tokio::test]
async fn vencrypt_x509_vnc_authenticates_inside_tls_after_the_pin_matched() {
    let (listener, port) = listening().await;
    let (der, key, fingerprint) = certificate("127.0.0.1");
    let challenge = [7u8; 16];
    let server = tokio::spawn({
        let (der, key) = (der.clone(), key.clone());
        async move {
            let plain = accept_vencrypt(&listener, &[vencrypt::SUBTYPE_X509_VNC]).await;
            let mut mock = upgrade_vencrypt(plain, vencrypt::SUBTYPE_X509_VNC, (&der, &key)).await;
            mock.send(&challenge).await;
            assert_eq!(
                mock.read(16).await,
                des::vnc_auth_response("password", &challenge),
                "the DES response, inside TLS"
            );
            mock.send(&0u32.to_be_bytes()).await;
            mock.client_init_and_requests(8, 4, true).await;
            let mut update = update_header(1);
            update.extend_from_slice(&raw_rect(0, 0, &[[1, 2, 3, 0], [4, 5, 6, 0]]));
            mock.send(&update).await;
            assert!(mock.expect_request().await.0, "the pipeline over TLS");
            // The server closes the session: the client reports a clean end.
        }
    });
    let (_dir, store) = pin_store();
    trust(&store, &format!("127.0.0.1:{port}"), &fingerprint);
    let mut request = request(port);
    request.password = Some(crate::rdp::native::Password::from("password".to_string()));
    let connected = connect_with(&request, &store).await.expect("connected");
    assert_eq!(
        connected.security(),
        rfb::Security::VenCrypt {
            subtype: vencrypt::SUBTYPE_X509_VNC
        }
    );
    assert_eq!(connected.version(), Version::V3_8);
    assert_eq!((connected.width(), connected.height()), (8, 4));
    let queue = FrameQueue::new(FRAME_BUDGET);
    let sink: Arc<dyn FrameSink> = queue.clone();
    let (controls, receiver) = mpsc::channel(8);
    drop(controls);
    let result = tokio::time::timeout(TEST_TIMEOUT, session::run(connected, sink, receiver))
        .await
        .expect("the session ends");
    assert_eq!(result, Ok(()));
    server.await.expect("the server finishes");
    let frames = drain(&queue);
    assert_eq!(size_of(&frames[0]), (8, 4));
    assert_eq!(
        rectangles(&frames[1])[0].0,
        frames::Rect {
            x: 0,
            y: 0,
            width: 2,
            height: 1
        }
    );
}

/// R5: a certificate that is not pinned stops the connection before the first credential byte: not
/// one byte of the user name or the password reaches the server, and the tab is told the fingerprint
/// and the certificate it would be trusting (R6a).
#[tokio::test]
async fn vencrypt_refuses_an_unknown_certificate_before_any_credential() {
    let (listener, port) = listening().await;
    let (der, key, fingerprint) = certificate("127.0.0.1");
    let server = tokio::spawn({
        let (der, key) = (der.clone(), key.clone());
        async move {
            let plain = accept_vencrypt(&listener, &[vencrypt::SUBTYPE_X509_PLAIN]).await;
            let mut mock =
                upgrade_vencrypt(plain, vencrypt::SUBTYPE_X509_PLAIN, (&der, &key)).await;
            assert_eq!(
                mock.read_until_close().await,
                Vec::<u8>::new(),
                "no user name and no password were sent"
            );
        }
    });
    let (_dir, store) = pin_store();
    let mut request = request(port);
    request.target.username = Some("user".to_string());
    request.password = Some(crate::rdp::native::Password::from("password".to_string()));
    match connect_with(&request, &store).await.err() {
        Some(VncError::UnknownHost {
            fingerprint: shown,
            certificate: shown_certificate,
        }) => {
            assert_eq!(shown, fingerprint);
            assert_eq!(shown_certificate.subject, presented(&der).subject);
            assert!(shown_certificate.self_signed);
        }
        other => panic!("expected unknownHost, got {other:?}"),
    }
    server.await.expect("the server finishes");
}

/// R5, R6b: a pinned host that presents another key is refused with both fingerprints, and the
/// credential never leaves the client.
#[tokio::test]
async fn vencrypt_refuses_a_changed_certificate() {
    let (listener, port) = listening().await;
    let (der, key, fingerprint) = certificate("127.0.0.1");
    let (_, _, other) = certificate("127.0.0.1");
    let server = tokio::spawn({
        let (der, key) = (der.clone(), key.clone());
        async move {
            let plain = accept_vencrypt(&listener, &[vencrypt::SUBTYPE_X509_VNC]).await;
            let mut mock = upgrade_vencrypt(plain, vencrypt::SUBTYPE_X509_VNC, (&der, &key)).await;
            assert_eq!(
                mock.read_until_close().await,
                Vec::<u8>::new(),
                "no challenge was answered"
            );
        }
    });
    let (_dir, store) = pin_store();
    trust(&store, &format!("127.0.0.1:{port}"), &other);
    let mut request = request(port);
    request.password = Some(crate::rdp::native::Password::from("password".to_string()));
    assert_eq!(
        connect_with(&request, &store).await.err(),
        Some(VncError::CertificateChanged {
            old: other,
            new: fingerprint,
        })
    );
    server.await.expect("the server finishes");
}

/// R5: VeNCrypt `X509Plain` sends the user name and the password inside TLS, once the pin matched.
#[tokio::test]
async fn vencrypt_x509_plain_sends_the_user_name_and_password_inside_tls() {
    let (listener, port) = listening().await;
    let (der, key, fingerprint) = certificate("127.0.0.1");
    let server = tokio::spawn({
        let (der, key) = (der.clone(), key.clone());
        async move {
            let plain = accept_vencrypt(
                &listener,
                &[vencrypt::SUBTYPE_X509_VNC, vencrypt::SUBTYPE_X509_PLAIN],
            )
            .await;
            let mut mock =
                upgrade_vencrypt(plain, vencrypt::SUBTYPE_X509_PLAIN, (&der, &key)).await;
            let length = u32::from_be_bytes(mock.read(4).await.try_into().expect("four bytes"));
            assert_eq!(
                mock.read(usize::try_from(length).expect("a length")).await,
                b"admin".to_vec(),
                "the user name"
            );
            let length = u32::from_be_bytes(mock.read(4).await.try_into().expect("four bytes"));
            assert_eq!(
                mock.read(usize::try_from(length).expect("a length")).await,
                b"password".to_vec(),
                "the password"
            );
            mock.send(&0u32.to_be_bytes()).await;
            assert_eq!(mock.read(1).await, vec![1], "ClientInit shared");
            mock.server_init(4, 2, "mock desktop").await;
            // The test ends the connection after the handshake, which is all this case is about.
        }
    });
    let (_dir, store) = pin_store();
    trust(&store, &format!("127.0.0.1:{port}"), &fingerprint);
    let mut request = request(port);
    request.target.username = Some("admin".to_string());
    request.password = Some(crate::rdp::native::Password::from("password".to_string()));
    let connected = connect_with(&request, &store).await.expect("connected");
    assert_eq!(
        connected.security(),
        rfb::Security::VenCrypt {
            subtype: vencrypt::SUBTYPE_X509_PLAIN
        }
    );
    server.await.expect("the server finishes");
}

/// R5, R6: a server that offers only the anonymous-TLS or clear-text VeNCrypt sub-types is refused by
/// name, and no sub-type is chosen.
#[tokio::test]
async fn vencrypt_refuses_a_server_that_offers_only_anonymous_tls() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = accept_vencrypt(
            &listener,
            &[
                vencrypt::SUBTYPE_PLAIN,
                vencrypt::SUBTYPE_TLS_NONE,
                vencrypt::SUBTYPE_TLS_VNC,
                vencrypt::SUBTYPE_TLS_PLAIN,
            ],
        )
        .await;
        assert_eq!(
            mock.read_until_close().await,
            Vec::<u8>::new(),
            "no sub-type is chosen"
        );
    });
    let (_dir, store) = pin_store();
    let mut request = request(port);
    request.password = Some(crate::rdp::native::Password::from("password".to_string()));
    assert_eq!(
        connect_with(&request, &store).await.err(),
        Some(VncError::UnsupportedSecurity {
            requested: "VeNCrypt Plain without TLS".to_string()
        })
    );
    server.await.expect("the server finishes");
}

/// R5: a pinned host whose server no longer offers an X.509 sub-type is a downgrade, not a silent
/// connection through anonymous TLS.
#[tokio::test]
async fn a_pinned_host_that_loses_its_certificate_is_a_downgrade() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = accept_vencrypt(&listener, &[vencrypt::SUBTYPE_TLS_VNC]).await;
        assert_eq!(
            mock.read_until_close().await,
            Vec::<u8>::new(),
            "nothing chosen"
        );
    });
    let (_dir, store) = pin_store();
    trust(&store, &format!("127.0.0.1:{port}"), "AA:BB");
    let mut request = request(port);
    request.password = Some(crate::rdp::native::Password::from("password".to_string()));
    assert_eq!(
        connect_with(&request, &store).await.err(),
        Some(VncError::Downgrade)
    );
    server.await.expect("the server finishes");
}

/// R5: a pinned host that offers no encryption at all is refused as a downgrade, and the server sees
/// nothing chosen (the choice never leaves the client).
#[tokio::test]
async fn a_pinned_host_that_offers_only_clear_text_is_refused_as_a_downgrade() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[2, rfb::SECURITY_NONE, rfb::SECURITY_VNC_AUTH])
            .await;
        assert_eq!(
            mock.read_until_close().await,
            Vec::<u8>::new(),
            "nothing chosen"
        );
    });
    let (_dir, store) = pin_store();
    trust(&store, &format!("127.0.0.1:{port}"), "AA:BB");
    let mut request = request(port);
    request.password = Some(crate::rdp::native::Password::from("password".to_string()));
    assert_eq!(
        connect_with(&request, &store).await.err(),
        Some(VncError::Downgrade)
    );
    server.await.expect("the server finishes");
}

/// R5: an unreadable `vnc_known_hosts.json` fails closed: the connection is refused instead of being
/// made as if no host had a pin.
#[tokio::test]
async fn an_unreadable_pin_store_refuses_the_connection() {
    let (listener, port) = listening().await;
    let (_dir, store) = pin_store();
    std::fs::write(&store, b"{ not json").expect("write");
    let request = request(port);
    assert_eq!(
        connect_with(&request, &store).await.err(),
        Some(VncError::KnownHosts {
            reason: "unreadable".to_string()
        })
    );
    drop(listener);
}

/// R5: the VeNCrypt version is 0.2; a server that answers another one, or refuses this one, ends the
/// session as a protocol failure instead of being spoken to with the wrong shape.
#[tokio::test]
async fn vencrypt_refuses_a_version_this_client_does_not_speak() {
    for (answer, name) in [(vec![0u8, 1], "0.1"), (vec![0u8, 2, 1], "a refused 0.2")] {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let mut mock = Mock::accept(&listener).await;
            mock.send(b"RFB 003.008\n").await;
            assert_eq!(mock.read(12).await, b"RFB 003.008\n");
            mock.send(&[1, vencrypt::SECURITY_VENCRYPT]).await;
            assert_eq!(mock.read(1).await, vec![vencrypt::SECURITY_VENCRYPT]);
            assert_eq!(mock.read(2).await, vencrypt::VERSION.to_vec());
            mock.send(&answer).await;
            assert_eq!(mock.read_until_close().await, Vec::<u8>::new());
        });
        let mut request = request(port);
        request.password = Some(crate::rdp::native::Password::from("password".to_string()));
        let (_dir, store) = pin_store();
        assert_eq!(
            connect_with(&request, &store).await.err(),
            Some(VncError::Protocol {
                stage: "vencrypt".to_string()
            }),
            "{name}"
        );
        server.await.expect("the server finishes");
    }
}

/// R5: a TLS handshake that never completes is a typed failure, never a session on an unverified
/// stream.
#[tokio::test]
async fn a_vencrypt_tls_handshake_that_fails_is_typed() {
    let (listener, port) = listening().await;
    let (_, _, fingerprint) = certificate("127.0.0.1");
    let server = tokio::spawn(async move {
        let mut mock = accept_vencrypt(&listener, &[vencrypt::SUBTYPE_X509_VNC]).await;
        let chosen = u32::from_be_bytes(mock.read(4).await.try_into().expect("four bytes"));
        assert_eq!(chosen, vencrypt::SUBTYPE_X509_VNC);
        // The server ends the connection instead of answering the TLS ClientHello.
    });
    let (_dir, store) = pin_store();
    trust(&store, &format!("127.0.0.1:{port}"), &fingerprint);
    let mut request = request(port);
    request.password = Some(crate::rdp::native::Password::from("password".to_string()));
    match connect_with(&request, &store).await {
        Err(VncError::Tls { reason }) => assert_eq!(reason, "closed"),
        Err(other) => panic!("expected a TLS failure, got {other:?}"),
        Ok(_) => panic!("expected a TLS failure, got a session"),
    }
    server.await.expect("the server finishes");
}

// ---------------------------------------------------------------- VeNCrypt's clear-text sub-types

/// TigerVNC's default with a password set: `[19, 2]` at the top level and, inside VeNCrypt,
/// `[2 VncAuth, 258 TLSVnc]`.
const TIGERVNC_SUBTYPES: [u32; 2] = [vencrypt::SUBTYPE_VNC_AUTH, vencrypt::SUBTYPE_TLS_VNC];

/// R5, R5b: VeNCrypt's clear-text sub-types are allowed exactly where top-level clear text is: `auto`
/// to a private peer, `none`, or inside an SSH tunnel — never on `tls`/`vencrypt`, never to a public
/// peer on `auto`, and never after a pin.
#[test]
fn vencrypt_cleartext_follows_the_top_level_cleartext_rule() {
    assert!(security::vencrypt_cleartext_allowed(context(
        VncSecurity::Auto
    )));
    assert!(security::vencrypt_cleartext_allowed(context(
        VncSecurity::None
    )));
    let mut tunnel = context(VncSecurity::SshTunnel);
    tunnel.cleartext_allowed = false;
    assert!(security::vencrypt_cleartext_allowed(tunnel));
    for setting in [VncSecurity::Tls, VncSecurity::Vencrypt] {
        assert!(
            !security::vencrypt_cleartext_allowed(context(setting)),
            "{setting:?}"
        );
    }
    let mut public = context(VncSecurity::Auto);
    public.cleartext_allowed = false;
    assert!(!security::vencrypt_cleartext_allowed(public));
    for setting in [VncSecurity::Auto, VncSecurity::None, VncSecurity::SshTunnel] {
        let mut pinned = context(setting);
        pinned.pinned = true;
        assert!(!security::vencrypt_cleartext_allowed(pinned), "{setting:?}");
    }
}

/// R5: with clear text allowed and no usable X.509 sub-type, VeNCrypt's `VncAuth` (2) is used when
/// the session has a password or the server lists only it, `None` (1) otherwise; `Plain` (256) and
/// anonymous TLS never; and an X.509 sub-type still comes first.
#[test]
fn vencrypt_uses_its_cleartext_subtypes_only_where_allowed() {
    let password = vencrypt::Credentials {
        username: None,
        password: Some("password"),
    };
    let nothing = vencrypt::Credentials::default();
    let (none, vnc) = (vencrypt::SUBTYPE_NONE, vencrypt::SUBTYPE_VNC_AUTH);
    assert_eq!(
        vencrypt::choose_subtype(&TIGERVNC_SUBTYPES, password, true),
        vencrypt::Plan::Use(vnc)
    );
    assert_eq!(
        vencrypt::choose_subtype(&TIGERVNC_SUBTYPES, nothing, true),
        vencrypt::Plan::NeedsPassword(vnc)
    );
    assert_eq!(
        vencrypt::choose_subtype(&[none, vnc], password, true),
        vencrypt::Plan::Use(vnc)
    );
    assert_eq!(
        vencrypt::choose_subtype(&[none, vnc], nothing, true),
        vencrypt::Plan::Use(none)
    );
    assert_eq!(
        vencrypt::choose_subtype(&[none], password, true),
        vencrypt::Plan::Use(none)
    );
    // Not allowed: exactly today's answer.
    for offered in [vec![vnc, vencrypt::SUBTYPE_TLS_VNC], vec![none], vec![vnc]] {
        assert_eq!(
            vencrypt::choose_subtype(&offered, password, false),
            vencrypt::Plan::NoUsableSubtype,
            "{offered:?}"
        );
    }
    // Never `Plain` or anonymous TLS, even where clear text is allowed.
    for subtype in [
        vencrypt::SUBTYPE_PLAIN,
        vencrypt::SUBTYPE_TLS_NONE,
        vencrypt::SUBTYPE_TLS_VNC,
        vencrypt::SUBTYPE_TLS_PLAIN,
    ] {
        assert_eq!(
            vencrypt::choose_subtype(&[subtype], password, true),
            vencrypt::Plan::NoUsableSubtype,
            "{subtype}"
        );
    }
    // X.509 first, and an X.509 sub-type that needs a password asks for it before going clear.
    assert_eq!(
        vencrypt::choose_subtype(&[vnc, vencrypt::SUBTYPE_X509_VNC], password, true),
        vencrypt::Plan::Use(vencrypt::SUBTYPE_X509_VNC)
    );
    assert_eq!(
        vencrypt::choose_subtype(&[none, vencrypt::SUBTYPE_X509_NONE], nothing, true),
        vencrypt::Plan::Use(vencrypt::SUBTYPE_X509_NONE)
    );
    assert_eq!(
        vencrypt::choose_subtype(&[none, vencrypt::SUBTYPE_X509_VNC], nothing, true),
        vencrypt::Plan::NeedsPassword(vencrypt::SUBTYPE_X509_VNC)
    );
    // The refusal still names the anonymous TLS type, not the clear-text one.
    assert_eq!(
        vencrypt::describe(&TIGERVNC_SUBTYPES),
        "VeNCrypt TLS without a certificate"
    );
}

/// The request TigerVNC's default answers: `auto`, loopback (private), with or without a password.
fn tigervnc_request(port: u16, password: Option<&str>) -> VncConnectRequest {
    let mut request = request(port);
    request.password =
        password.map(|password| crate::rdp::native::Password::from(password.to_string()));
    request
}

/// Connects with a bounded wait, so a hung handshake fails the test instead of the suite.
async fn connect_bounded(
    request: &VncConnectRequest,
    store: &Path,
) -> Result<session::Connected, VncError> {
    tokio::time::timeout(TEST_TIMEOUT, connect_with(request, store))
        .await
        .expect("the connection attempt ends")
}

/// The mock server's own end, bounded.
async fn finish(server: tokio::task::JoinHandle<()>) {
    tokio::time::timeout(TEST_TIMEOUT, server)
        .await
        .expect("the server ends")
        .expect("the server finishes");
}

/// The real TigerVNC bug: `[19, 2]` with sub-types `[2, 258]` on a private peer with `auto` and a
/// password connects through VeNCrypt's `VncAuth` (2), answering the DES challenge exactly as
/// top-level VNC Authentication does.
#[tokio::test]
async fn vencrypt_vnc_auth_subtype_connects_a_private_peer_in_clear_text() {
    let (listener, port) = listening().await;
    let challenge = [
        0x00u8, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xAA, 0xBB, 0xCC, 0xDD, 0xEE,
        0xFF,
    ];
    let server = tokio::spawn(async move {
        let mut mock = accept_vencrypt_offering(
            &listener,
            &[vencrypt::SECURITY_VENCRYPT, rfb::SECURITY_VNC_AUTH],
            &TIGERVNC_SUBTYPES,
        )
        .await;
        let chosen = u32::from_be_bytes(mock.read(4).await.try_into().expect("four bytes"));
        assert_eq!(chosen, vencrypt::SUBTYPE_VNC_AUTH, "the client's sub-type");
        mock.send(&challenge).await;
        assert_eq!(
            mock.read(16).await,
            vec![
                0xB7, 0xB9, 0xC8, 0x77, 0x77, 0x66, 0x1A, 0x7A, 0x22, 0x99, 0x73, 0x32, 0x09, 0xBF,
                0xDF, 0xCE,
            ],
            "the DES response for \"password\""
        );
        mock.send(&0u32.to_be_bytes()).await;
        assert_eq!(mock.read(1).await, vec![1], "ClientInit shared");
        mock.server_init(4, 2, "mock desktop").await;
    });
    let (_dir, store) = pin_store();
    let connected = connect_bounded(&tigervnc_request(port, Some("password")), &store)
        .await
        .expect("connected");
    assert_eq!(connected.security(), rfb::Security::VncAuth, "clear text");
    assert_eq!((connected.width(), connected.height()), (4, 2));
    finish(server).await;
}

/// VeNCrypt's `None` (1): no TLS, no challenge, then the `SecurityResult`.
#[tokio::test]
async fn vencrypt_none_subtype_connects_a_private_peer_without_a_password() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = accept_vencrypt(
            &listener,
            &[vencrypt::SUBTYPE_NONE, vencrypt::SUBTYPE_TLS_NONE],
        )
        .await;
        let chosen = u32::from_be_bytes(mock.read(4).await.try_into().expect("four bytes"));
        assert_eq!(chosen, vencrypt::SUBTYPE_NONE, "the client's sub-type");
        mock.send(&0u32.to_be_bytes()).await;
        assert_eq!(mock.read(1).await, vec![1], "ClientInit shared");
        mock.server_init(4, 2, "mock desktop").await;
    });
    let (_dir, store) = pin_store();
    let connected = connect_bounded(&tigervnc_request(port, None), &store)
        .await
        .expect("connected");
    assert_eq!(connected.security(), rfb::Security::None, "clear text");
    finish(server).await;
}

/// Without a password, VeNCrypt's `VncAuth` asks the tab for one, as top-level VNC Authentication
/// does, and no sub-type is chosen.
#[tokio::test]
async fn vencrypt_vnc_auth_subtype_without_a_password_asks_for_one() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = accept_vencrypt_offering(
            &listener,
            &[vencrypt::SECURITY_VENCRYPT, rfb::SECURITY_VNC_AUTH],
            &TIGERVNC_SUBTYPES,
        )
        .await;
        assert_eq!(
            mock.read_until_close().await,
            Vec::<u8>::new(),
            "nothing chosen"
        );
    });
    let (_dir, store) = pin_store();
    assert_eq!(
        connect_bounded(&tigervnc_request(port, None), &store)
            .await
            .err(),
        Some(VncError::PasswordRequired)
    );
    finish(server).await;
}

/// `tls` and `vencrypt` never use VeNCrypt's clear-text sub-types: today's refusal, nothing chosen.
#[tokio::test]
async fn vencrypt_cleartext_subtypes_are_refused_on_tls_and_vencrypt() {
    for setting in [VncSecurity::Tls, VncSecurity::Vencrypt] {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let mut mock = accept_vencrypt_offering(
                &listener,
                &[vencrypt::SECURITY_VENCRYPT, rfb::SECURITY_VNC_AUTH],
                &TIGERVNC_SUBTYPES,
            )
            .await;
            assert_eq!(
                mock.read_until_close().await,
                Vec::<u8>::new(),
                "nothing chosen"
            );
        });
        let (_dir, store) = pin_store();
        let mut request = tigervnc_request(port, Some("password"));
        request.target.security = setting;
        assert_eq!(
            connect_bounded(&request, &store).await.err(),
            Some(VncError::UnsupportedSecurity {
                requested: "VeNCrypt TLS without a certificate".to_string()
            }),
            "{setting:?}"
        );
        finish(server).await;
    }
}

/// A pinned host never goes clear through VeNCrypt either: a downgrade, nothing chosen.
#[tokio::test]
async fn a_pinned_host_offering_vencrypt_cleartext_subtypes_is_a_downgrade() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = accept_vencrypt_offering(
            &listener,
            &[vencrypt::SECURITY_VENCRYPT, rfb::SECURITY_VNC_AUTH],
            &TIGERVNC_SUBTYPES,
        )
        .await;
        assert_eq!(
            mock.read_until_close().await,
            Vec::<u8>::new(),
            "nothing chosen"
        );
    });
    let (_dir, store) = pin_store();
    trust(&store, &format!("127.0.0.1:{port}"), "AA:BB");
    assert_eq!(
        connect_bounded(&tigervnc_request(port, Some("password")), &store)
            .await
            .err(),
        Some(VncError::Downgrade)
    );
    finish(server).await;
}

/// `Plain` (256) alone, or anonymous TLS (258) alone, is still refused by name on a private peer.
#[tokio::test]
async fn vencrypt_plain_or_anonymous_tls_alone_is_still_refused() {
    for (subtype, name) in [
        (vencrypt::SUBTYPE_PLAIN, "VeNCrypt Plain without TLS"),
        (
            vencrypt::SUBTYPE_TLS_VNC,
            "VeNCrypt TLS without a certificate",
        ),
    ] {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let mut mock = accept_vencrypt_offering(
                &listener,
                &[vencrypt::SECURITY_VENCRYPT, rfb::SECURITY_VNC_AUTH],
                &[subtype],
            )
            .await;
            assert_eq!(
                mock.read_until_close().await,
                Vec::<u8>::new(),
                "nothing chosen"
            );
        });
        let (_dir, store) = pin_store();
        assert_eq!(
            connect_bounded(&tigervnc_request(port, Some("password")), &store)
                .await
                .err(),
            Some(VncError::UnsupportedSecurity {
                requested: name.to_string()
            }),
            "{subtype}"
        );
        finish(server).await;
    }
}

/// An X.509 sub-type listed next to the clear-text ones is still chosen first: the client picks
/// `X509Vnc` and stops at the unknown certificate, before any credential.
#[tokio::test]
async fn vencrypt_x509_is_still_chosen_over_the_cleartext_subtypes() {
    let (listener, port) = listening().await;
    let (der, key, fingerprint) = certificate("127.0.0.1");
    let server = tokio::spawn(async move {
        let plain = accept_vencrypt_offering(
            &listener,
            &[vencrypt::SECURITY_VENCRYPT, rfb::SECURITY_VNC_AUTH],
            &[
                vencrypt::SUBTYPE_VNC_AUTH,
                vencrypt::SUBTYPE_TLS_VNC,
                vencrypt::SUBTYPE_X509_VNC,
            ],
        )
        .await;
        let mut mock = upgrade_vencrypt(plain, vencrypt::SUBTYPE_X509_VNC, (&der, &key)).await;
        assert_eq!(
            mock.read_until_close().await,
            Vec::<u8>::new(),
            "no credential"
        );
    });
    let (_dir, store) = pin_store();
    match connect_bounded(&tigervnc_request(port, Some("password")), &store)
        .await
        .err()
    {
        Some(VncError::UnknownHost {
            fingerprint: shown, ..
        }) => assert_eq!(shown, fingerprint),
        other => panic!("expected unknownHost, got {other:?}"),
    }
    finish(server).await;
}
