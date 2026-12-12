//! V11 backend tests (T26): Open H.264 (R9a). The encoding is offered only when the tab can decode
//! H.264, its rectangles are parsed strictly (§9) and forwarded as Path A H.264 chunks — one EGFX
//! surface per context — that the transport gates at an IDR after a drop, exactly as RDP's.

use std::sync::Arc;
use std::time::Instant;

use tokio::sync::mpsc;

use crate::rdp::frames::{self, Rect};
use crate::rdp::input::Control;
use crate::rdp::transport::{Clock, FRAME_BUDGET, FrameQueue, FrameSink, Next};

use super::super::VncError;
use super::super::fb::Framebuffer;
use super::super::h264::{self, Contexts, Op};
use super::super::quality;
use super::super::rfb;
use super::super::session;
use super::{Mock, TEST_TIMEOUT, connect, listening, raw_rect, request, update_header};

/// An Annex B access unit whose one NAL unit is an IDR slice (type 5).
const IDR: [u8; 8] = [0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21];
/// An Annex B access unit whose one NAL unit is a non-IDR slice (type 1).
const P_FRAME: [u8; 8] = [0, 0, 0, 1, 0x41, 0x9a, 0x02, 0x04];

fn rect(x: u16, y: u16, width: u16, height: u16) -> Rect {
    Rect {
        x,
        y,
        width,
        height,
    }
}

/// The encodings of a `SetEncodings` message.
fn listed(message: &[u8]) -> Vec<i32> {
    assert_eq!(message[0], 2, "SetEncodings");
    let count = usize::from(u16::from_be_bytes([message[2], message[3]]));
    assert_eq!(message.len(), 4 + count * 4);
    message[4..]
        .chunks_exact(4)
        .map(|chunk| i32::from_be_bytes(chunk.try_into().expect("four bytes")))
        .collect()
}

/// One Open H.264 rectangle on the wire: the RFB rectangle header, then `length`, `flags` and the
/// data.
fn h264_rect(area: Rect, flags: u32, data: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::new();
    for value in [area.x, area.y, area.width, area.height] {
        bytes.extend_from_slice(&value.to_be_bytes());
    }
    bytes.extend_from_slice(&h264::ENCODING_OPEN_H264.to_be_bytes());
    bytes.extend_from_slice(&h264_body(flags, data));
    bytes
}

/// The body of an Open H.264 rectangle: `[u32 length][u32 flags]` big-endian, then the data.
fn h264_body(flags: u32, data: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(&u32::try_from(data.len()).expect("length").to_be_bytes());
    bytes.extend_from_slice(&flags.to_be_bytes());
    bytes.extend_from_slice(data);
    bytes
}

/// Reads one rectangle's body from `body` into fresh contexts of an 8×4 framebuffer.
async fn read_one(
    contexts: &mut Contexts,
    area: Rect,
    body: &[u8],
) -> (Result<(), VncError>, Vec<Op>, usize) {
    let mut reader = body;
    let mut ops = Vec::new();
    let result = h264::read_rect(&mut reader, contexts, area, (8, 4), &mut ops).await;
    (result, ops, reader.len())
}

fn h264_error() -> VncError {
    VncError::Protocol {
        stage: "h264".to_string(),
    }
}

// ---------------------------------------------------------------- SetEncodings (R9, R9a)

/// R9a: Open H.264 (50) is offered first — before Tight — only when the tab says it decodes H.264;
/// without the flag the list is exactly the one every earlier slice sent.
#[test]
fn open_h264_is_offered_first_only_when_the_tab_decodes_it() {
    let encodings = quality::Level::High.encodings();
    let without = listed(&rfb::set_encodings(&encodings));
    assert!(
        !without.contains(&50),
        "never offered by default: {without:?}"
    );
    assert_eq!(listed(&rfb::set_encodings_with(&encodings, false)), without);
    let with = listed(&rfb::set_encodings_with(&encodings, true));
    assert_eq!(with[0], 50, "Open H.264 leads: {with:?}");
    assert_eq!(with[1], rfb::ENCODING_TIGHT, "Tight follows: {with:?}");
    assert_eq!(&with[1..], &without[..], "nothing else changes");
    assert_eq!(h264::ENCODING_OPEN_H264, 50);
}

// ---------------------------------------------------------------- parsing (§9)

/// The header is `[u32 length][u32 flags]`, big-endian; only the two flags rfbproto defines are
/// accepted and the length is bounded at 16 MiB before anything is allocated.
#[test]
fn the_header_is_a_bounded_length_then_the_flags() {
    let header = |length: u32, flags: u32| {
        let mut bytes = [0u8; 8];
        bytes[..4].copy_from_slice(&length.to_be_bytes());
        bytes[4..].copy_from_slice(&flags.to_be_bytes());
        h264::parse_header(bytes)
    };
    assert_eq!(
        header(5, h264::RESET_CONTEXT),
        Ok(h264::Header {
            length: 5,
            flags: h264::RESET_CONTEXT
        })
    );
    assert_eq!(
        header(0, h264::RESET_ALL_CONTEXTS),
        Ok(h264::Header {
            length: 0,
            flags: h264::RESET_ALL_CONTEXTS
        })
    );
    let largest = u32::try_from(h264::MAX_DATA).expect("16 MiB");
    assert_eq!(header(largest, 0).map(|h| h.length), Ok(h264::MAX_DATA));
    assert_eq!(header(largest + 1, 0), Err(h264_error()));
    assert_eq!(header(u32::MAX, 0), Err(h264_error()));
    assert_eq!(header(4, 4), Err(h264_error()), "an undefined flag");
}

/// A valid rectangle creates its context's surface (sized and placed as the rectangle) and forwards
/// its data, untouched, as one chunk.
#[tokio::test]
async fn a_valid_rectangle_creates_its_context_and_forwards_the_data() {
    let mut contexts = Contexts::new(true);
    let area = rect(2, 1, 4, 2);
    let (result, ops, left) = read_one(&mut contexts, area, &h264_body(0, &IDR)).await;
    assert_eq!(result, Ok(()));
    assert_eq!(left, 0, "the whole body was read");
    assert_eq!(
        ops,
        vec![
            Op::Create {
                surface: 1,
                rect: area
            },
            Op::Chunk {
                surface: 1,
                width: 4,
                height: 2,
                data: IDR.to_vec()
            },
        ]
    );
    assert!(contexts.has_contexts());
}

/// A body that ends early is a closed connection, in the header or in the data.
#[tokio::test]
async fn a_truncated_rectangle_ends_the_session() {
    let closed = Err(VncError::Connection {
        reason: "closed".to_string(),
    });
    let mut contexts = Contexts::new(true);
    let body = h264_body(0, &IDR);
    let (result, ops, _) = read_one(&mut contexts, rect(0, 0, 4, 2), &body[..5]).await;
    assert_eq!(result, closed, "a truncated header");
    assert!(ops.is_empty());
    let (result, ops, _) = read_one(&mut contexts, rect(0, 0, 4, 2), &body[..10]).await;
    assert_eq!(result, closed, "truncated data");
    assert!(ops.is_empty(), "nothing is forwarded");
    assert!(!contexts.has_contexts(), "no context was created");
}

/// §9: a rectangle that is empty or outside the framebuffer is refused before a byte of it is read;
/// data past 16 MiB is refused after the header and before it is allocated.
#[tokio::test]
async fn oversized_or_misplaced_rectangles_are_refused_before_their_data() {
    let mut contexts = Contexts::new(true);
    let body = h264_body(0, &IDR);
    for area in [
        rect(0, 0, 0, 2),
        rect(6, 0, 4, 2),
        rect(0, 3, 4, 2),
        rect(0, 0, 9, 4),
        rect(0, 0, 8193, 1),
    ] {
        let (result, ops, left) = read_one(&mut contexts, area, &body).await;
        assert_eq!(result, Err(h264_error()), "{area:?}");
        assert_eq!(left, body.len(), "nothing was read for {area:?}");
        assert!(ops.is_empty());
    }
    let mut oversized = Vec::new();
    oversized
        .extend_from_slice(&(u32::try_from(h264::MAX_DATA).expect("16 MiB") + 1).to_be_bytes());
    oversized.extend_from_slice(&0u32.to_be_bytes());
    oversized.extend_from_slice(&IDR);
    let (result, ops, left) = read_one(&mut contexts, rect(0, 0, 4, 2), &oversized).await;
    assert_eq!(result, Err(h264_error()));
    assert_eq!(left, IDR.len(), "only the header was read");
    assert!(ops.is_empty());
    assert!(!contexts.has_contexts());
}

// ---------------------------------------------------------------- contexts and resets

/// The same rectangle continues its context; `ResetContext` resets that context's surface (deleted
/// and created again) before its data; `ResetAllContexts` deletes every one.
#[test]
fn reset_flags_reset_the_contexts_surfaces() {
    let mut contexts = Contexts::new(true);
    let first = rect(0, 0, 4, 2);
    let second = rect(4, 0, 4, 2);
    let chunk = |surface: u16, data: &[u8]| Op::Chunk {
        surface,
        width: 4,
        height: 2,
        data: data.to_vec(),
    };
    let mut ops = Vec::new();
    contexts.rect(first, 0, IDR.to_vec(), &mut ops);
    contexts.rect(first, 0, P_FRAME.to_vec(), &mut ops);
    assert_eq!(
        ops,
        vec![
            Op::Create {
                surface: 1,
                rect: first
            },
            chunk(1, &IDR),
            chunk(1, &P_FRAME),
        ],
        "the same rectangle is the same context"
    );
    let mut ops = Vec::new();
    contexts.rect(second, 0, IDR.to_vec(), &mut ops);
    contexts.rect(first, h264::RESET_CONTEXT, IDR.to_vec(), &mut ops);
    assert_eq!(
        ops,
        vec![
            Op::Create {
                surface: 2,
                rect: second
            },
            chunk(2, &IDR),
            Op::Delete { surface: 1 },
            Op::Create {
                surface: 1,
                rect: first
            },
            chunk(1, &IDR),
        ],
        "ResetContext resets only its own surface"
    );
    let mut ops = Vec::new();
    contexts.rect(second, h264::RESET_ALL_CONTEXTS, Vec::new(), &mut ops);
    assert_eq!(
        ops,
        vec![Op::Delete { surface: 1 }, Op::Delete { surface: 2 }],
        "ResetAllContexts with no data only deletes"
    );
    assert!(!contexts.has_contexts());
}

/// A desktop resize ends every context: their surfaces are deleted.
#[test]
fn clearing_deletes_every_context() {
    let mut contexts = Contexts::new(true);
    let mut ops = Vec::new();
    contexts.rect(rect(0, 0, 4, 2), 0, IDR.to_vec(), &mut ops);
    contexts.rect(rect(0, 2, 4, 2), 0, IDR.to_vec(), &mut ops);
    let mut ops = Vec::new();
    contexts.clear(&mut ops);
    assert_eq!(
        ops,
        vec![Op::Delete { surface: 1 }, Op::Delete { surface: 2 }]
    );
    assert!(!contexts.has_contexts());
}

/// At most [`h264::MAX_CONTEXTS`] contexts live at once: a new one past it replaces the one used
/// least recently, so a server cannot make the tab hold unbounded decoders.
#[test]
fn contexts_are_bounded_and_the_least_recently_used_goes() {
    let mut contexts = Contexts::new(true);
    let mut ops = Vec::new();
    let max = u16::try_from(h264::MAX_CONTEXTS).expect("a few");
    for index in 0..max {
        contexts.rect(rect(index, 0, 1, 1), 0, IDR.to_vec(), &mut ops);
    }
    // The first context is used again, so the second is now the oldest.
    contexts.rect(rect(0, 0, 1, 1), 0, P_FRAME.to_vec(), &mut ops);
    let mut ops = Vec::new();
    contexts.rect(rect(0, 1, 1, 1), 0, IDR.to_vec(), &mut ops);
    assert_eq!(
        ops,
        vec![
            Op::Delete { surface: 2 },
            Op::Create {
                surface: 2,
                rect: rect(0, 1, 1, 1)
            },
            Op::Chunk {
                surface: 2,
                width: 1,
                height: 1,
                data: IDR.to_vec()
            },
        ]
    );
}

/// The ordering rule: a non-H.264 rectangle painted over an H.264 region is also painted on that
/// region's surface (the last writer wins), in the surface's own coordinates.
#[test]
fn a_rectangle_painted_over_an_h264_region_is_mirrored_onto_its_surface() {
    let mut contexts = Contexts::new(true);
    let mut ops = Vec::new();
    contexts.rect(rect(2, 0, 4, 2), 0, IDR.to_vec(), &mut ops);
    let mut ops = Vec::new();
    contexts.painted(rect(0, 0, 3, 1), &mut ops);
    contexts.painted(rect(6, 0, 2, 2), &mut ops);
    assert_eq!(
        ops,
        vec![Op::Mirror {
            surface: 1,
            context: rect(2, 0, 4, 2),
            area: rect(2, 0, 1, 1)
        }],
        "only the overlap, and only where it overlaps"
    );
    let mut framebuffer = Framebuffer::new(8, 4).expect("a framebuffer");
    framebuffer
        .row_mut(0, 2, 1)
        .expect("a pixel")
        .copy_from_slice(&[10, 20, 30, 0]);
    let messages = h264::messages(ops, &framebuffer, 7);
    assert_eq!(messages.len(), 1);
    let message = &messages[0];
    let mut expected = vec![frames::KIND_SURFACE_RECTS];
    expected.extend_from_slice(&1u32.to_le_bytes());
    expected.extend_from_slice(&7u64.to_le_bytes());
    expected.extend_from_slice(&1u32.to_le_bytes());
    for value in [0u16, 0, 1, 1] {
        expected.extend_from_slice(&value.to_le_bytes());
    }
    expected.extend_from_slice(&[10, 20, 30, 255]);
    assert_eq!(message, &expected);
}

// ---------------------------------------------------------------- wire bytes (P1, Path A)

/// The ops reach the tab as RDP's Path A messages: CREATE and MAP for a new context, then one
/// `KIND_AVC420` chunk on its surface whose destination and only region are the whole surface.
#[test]
fn a_chunk_reaches_the_tab_with_path_a_wire_bytes() {
    let mut contexts = Contexts::new(true);
    let mut ops = Vec::new();
    contexts.rect(rect(2, 1, 4, 2), 0, IDR.to_vec(), &mut ops);
    contexts.rect(rect(2, 1, 4, 2), h264::RESET_CONTEXT, Vec::new(), &mut ops);
    let framebuffer = Framebuffer::new(8, 4).expect("a framebuffer");
    let messages = h264::messages(ops, &framebuffer, 42);
    let mut avc = vec![frames::KIND_AVC420];
    avc.extend_from_slice(&1u32.to_le_bytes());
    avc.extend_from_slice(&42u64.to_le_bytes());
    for value in [0u16, 0, 4, 2] {
        avc.extend_from_slice(&value.to_le_bytes());
    }
    avc.extend_from_slice(&1u16.to_le_bytes());
    for value in [0u16, 0, 4, 2] {
        avc.extend_from_slice(&value.to_le_bytes());
    }
    avc.extend_from_slice(&u32::try_from(IDR.len()).expect("len").to_le_bytes());
    avc.extend_from_slice(&IDR);
    assert_eq!(
        messages,
        vec![
            frames::create_message(42, 1, 4, 2),
            frames::map_message(42, 1, frames::Point { x: 2, y: 1 }),
            avc,
            frames::delete_message(42, 1),
        ]
    );
}

// ---------------------------------------------------------------- the transport's Path A rules

/// A clock the test moves by hand.
struct FixedClock(Instant);

impl Clock for FixedClock {
    fn now(&self) -> Instant {
        self.0
    }
}

/// After the tab falls behind and a chunk is dropped, the context's surface gets no chunk until one
/// with an IDR, each dropped chunk is counted in `KIND_DROPPED`, and the picture is asked for once.
#[tokio::test]
async fn after_a_drop_a_context_resumes_only_at_an_idr() {
    let framebuffer = Framebuffer::new(8, 4).expect("a framebuffer");
    let mut contexts = Contexts::new(true);
    let chunk = |contexts: &mut Contexts, data: &[u8]| {
        let mut ops = Vec::new();
        contexts.rect(rect(0, 0, 4, 2), 0, data.to_vec(), &mut ops);
        h264::messages(ops, &framebuffer, 1)
    };
    let created = chunk(&mut contexts, &IDR);
    let p_frame = chunk(&mut contexts, &P_FRAME);
    assert_eq!(p_frame.len(), 1, "a known context sends only its chunk");
    let budget: usize = created.iter().map(Vec::len).sum::<usize>() + p_frame[0].len();
    let queue = FrameQueue::with_clock(budget, Arc::new(FixedClock(Instant::now())));
    let (controls, mut asked) = mpsc::channel(4);
    queue.on_refresh(controls);
    for message in created {
        queue.send(message);
    }
    queue.send(p_frame[0].clone());
    // Over the budget: the waiting chunks are dropped and the session is asked for the picture.
    queue.send(p_frame[0].clone());
    assert_eq!(asked.try_recv().ok(), Some(Control::Resync), "asked once");
    // A P-frame now needs pictures the tab never got: dropped too, and counted.
    queue.send(p_frame[0].clone());
    let idr = chunk(&mut contexts, &IDR);
    queue.send(idr[0].clone());
    assert!(asked.try_recv().is_err(), "one request at a time");
    let mut delivered = Vec::new();
    while let Some(Next::Frame(frame)) = queue.try_next() {
        delivered.push(frame);
    }
    let kinds: Vec<u8> = delivered.iter().map(|frame| frame[0]).collect();
    assert!(
        kinds.contains(&frames::KIND_SURFACE),
        "CREATE and MAP are kept: {kinds:?}"
    );
    let dropped: Vec<&Vec<u8>> = delivered
        .iter()
        .filter(|frame| frame[0] == frames::KIND_DROPPED)
        .collect();
    assert_eq!(dropped.len(), 1);
    let count = u32::from_le_bytes(
        dropped[0][frames::HEADER_LEN..frames::HEADER_LEN + 4]
            .try_into()
            .expect("count"),
    );
    assert_eq!(
        count, 4,
        "three dropped on overflow, one waiting for the IDR"
    );
    let chunks: Vec<&Vec<u8>> = delivered
        .iter()
        .filter(|frame| frame[0] == frames::KIND_AVC420)
        .collect();
    assert_eq!(chunks.len(), 1, "only the IDR reaches the tab");
    assert!(frames::avc_has_idr(chunks[0]));
}

// ---------------------------------------------------------------- sessions

/// Runs the handshake (`None` security) and returns the encodings the client offered.
async fn handshake(mock: &mut Mock, width: u16, height: u16) -> Vec<i32> {
    mock.send(b"RFB 003.008\n").await;
    assert_eq!(mock.read(12).await, b"RFB 003.008\n");
    mock.send(&[1, rfb::SECURITY_NONE]).await;
    assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
    mock.send(&0u32.to_be_bytes()).await;
    assert_eq!(mock.read(1).await, vec![1], "ClientInit");
    mock.server_init(width, height, "mock desktop").await;
    mock.expect_pixel_format().await;
    let encodings = mock.expect_encodings().await;
    let (incremental, ..) = mock.expect_request().await;
    assert!(!incremental);
    encodings
}

/// Runs a session (`h264` as the tab says) against the mock, keeping the control channel open; the
/// test's `drive` sends controls. Returns the session's end and every frame it delivered.
async fn run_h264_session<F, Fut>(
    port: u16,
    h264: bool,
    drive: F,
) -> (Result<(), VncError>, Vec<Vec<u8>>)
where
    F: FnOnce(mpsc::Sender<Control>) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let mut request = request(port);
    request.h264 = h264;
    let connected = connect(&request).await.expect("connected");
    let queue = FrameQueue::new(FRAME_BUDGET);
    let sink: Arc<dyn FrameSink> = queue.clone();
    let (controls, receiver) = mpsc::channel(8);
    let running = session::run(connected, sink, receiver);
    let (result, ()) = tokio::time::timeout(TEST_TIMEOUT, async {
        tokio::join!(running, drive(controls))
    })
    .await
    .expect("the session ends");
    let mut frames = Vec::new();
    while let Some(Next::Frame(frame)) = queue.try_next() {
        frames.push(frame);
    }
    (result, frames)
}

/// With the flag, the session offers Open H.264 before Tight and forwards a rectangle's data as one
/// chunk on its context's surface, created and placed first; a later `Raw` rectangle over it is
/// mirrored onto the surface, and a desktop resize deletes the context.
#[tokio::test]
async fn the_flag_offers_open_h264_and_its_chunks_reach_the_tab() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        let encodings = handshake(&mut mock, 8, 4).await;
        assert_eq!(encodings[0], 50, "Open H.264 first: {encodings:?}");
        assert_eq!(encodings[1], rfb::ENCODING_TIGHT);
        let mut update = update_header(2);
        update.extend_from_slice(&h264_rect(rect(2, 1, 4, 2), 0, &IDR));
        update.extend_from_slice(&raw_rect(1, 1, &[[1, 2, 3, 0], [4, 5, 6, 0]]));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0);
        let mut update = update_header(1);
        let mut resize = Vec::new();
        for value in [0u16, 0, 6, 3] {
            resize.extend_from_slice(&value.to_be_bytes());
        }
        resize.extend_from_slice(&rfb::ENCODING_DESKTOP_SIZE.to_be_bytes());
        update.extend_from_slice(&resize);
        mock.send(&update).await;
        // The next incremental request, then the new size asked for whole.
        assert!(mock.expect_request().await.0);
        let (incremental, _, _, w, h) = mock.expect_request().await;
        assert!(!incremental);
        assert_eq!((w, h), (6, 3));
    });
    let (result, frames) = run_h264_session(port, true, |_controls| async {}).await;
    server.await.expect("the server finishes");
    assert_eq!(result, Ok(()));
    let mut avc = vec![frames::KIND_AVC420];
    avc.extend_from_slice(&1u32.to_le_bytes());
    avc.extend_from_slice(&frames::ts_of(&frames[4]).expect("a stamp").to_le_bytes());
    for value in [0u16, 0, 4, 2, 1, 0, 0, 4, 2] {
        avc.extend_from_slice(&value.to_le_bytes());
    }
    avc.extend_from_slice(&u32::try_from(IDR.len()).expect("len").to_le_bytes());
    avc.extend_from_slice(&IDR);
    let kinds: Vec<(u8, Option<u8>)> = frames
        .iter()
        .map(|frame| (frame[0], frames::op_of(frame)))
        .collect();
    assert_eq!(
        kinds,
        vec![
            (frames::KIND_SIZE, None),
            (frames::KIND_RECTS, None),
            (frames::KIND_SURFACE, Some(frames::op::CREATE)),
            (frames::KIND_SURFACE, Some(frames::op::MAP)),
            (frames::KIND_AVC420, None),
            (frames::KIND_SURFACE_RECTS, None),
            (frames::KIND_SIZE, None),
            (frames::KIND_RECTS, None),
            (frames::KIND_SURFACE, Some(frames::op::DELETE)),
        ]
    );
    assert_eq!(frames[4], avc, "the chunk's exact wire bytes");
    assert_eq!(
        frames::surface_of(&frames[5]),
        Some(1),
        "mirrored on surface 1"
    );
    assert_eq!(frames::surface_of(&frames[8]), Some(1));
}

/// Without the flag Open H.264 is never offered, and a server that sends it anyway is refused as an
/// encoding that was not requested.
#[tokio::test]
async fn without_the_flag_open_h264_is_never_offered_and_is_refused() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        let encodings = handshake(&mut mock, 8, 4).await;
        assert!(!encodings.contains(&50), "never offered: {encodings:?}");
        let mut update = update_header(1);
        update.extend_from_slice(&h264_rect(rect(0, 0, 4, 2), 0, &IDR));
        mock.send(&update).await;
        let _ = mock.read_until_close().await;
    });
    let (result, frames) = run_h264_session(port, false, |_controls| async {}).await;
    server.await.expect("the server finishes");
    assert_eq!(
        result,
        Err(VncError::Protocol {
            stage: "encoding".to_string()
        })
    );
    assert!(
        frames.iter().all(|frame| frame[0] != frames::KIND_AVC420),
        "nothing of it reached the tab"
    );
}

/// The transport's stall (a context never got its IDR after the second refresh) ends an H.264
/// session with the structured `h264` error, so the tab reconnects without the flag.
#[tokio::test]
async fn a_stalled_context_ends_the_session_with_the_h264_error() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        handshake(&mut mock, 8, 4).await;
        let _ = mock.read_until_close().await;
    });
    let (result, _) = run_h264_session(port, true, |controls| async move {
        controls.send(Control::Stalled).await.expect("sent");
        // Kept open until the session ended, so only the stall can end it.
        controls.closed().await;
    })
    .await;
    server.await.expect("the server finishes");
    assert_eq!(result, Err(h264_error()));
}

/// PRESERVE: without the flag a stall means nothing to a VNC session, as before.
#[tokio::test]
async fn without_the_flag_a_stall_is_ignored() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        handshake(&mut mock, 8, 4).await;
        // The stall is sent before this update; the session still answers it.
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(0, 0, &[[1, 2, 3, 0]]));
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        mock.send(&update).await;
        assert!(mock.expect_request().await.0);
    });
    let (result, _) = run_h264_session(port, false, |controls| async move {
        controls.send(Control::Stalled).await.expect("sent");
        controls.closed().await;
    })
    .await;
    server.await.expect("the server finishes");
    assert_eq!(result, Ok(()));
}
