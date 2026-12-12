//! V9 backend tests (T24a): Extended Clipboard & Latin-1 fallback (R12), clipboard privacy &
//! focus gating (§9), ClipboardAvailability (-318), DesktopName (-307, R13), live view-only
//! toggle (R13), Refresh screen (R14b), and Screenshot PNG encoding (R14b).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use flate2::Compression;
use flate2::write::ZlibEncoder;
use std::io::Write as _;
use tokio::sync::{mpsc, oneshot};

use crate::rdp::input::{Button, Control, InputEvent};
use crate::rdp::transport::{FRAME_BUDGET, FrameQueue, FrameSink};

use super::super::clipboard::{self, ClipboardBackend, ClipboardState, ServerCutAction};
use super::super::rfb;
use super::super::session::{self, SessionCommand, SessionHooks, Timings};
use super::super::stats::Stats;
use super::super::{VncError, encode_png};
use super::{Mock, TEST_TIMEOUT, connect, listening, raw_rect, request, update_header};

/// In-memory fake OS clipboard for tests; tracks read/write counts so privacy rules can assert
/// that unfocused, disabled, or view-only sessions NEVER touch the OS clipboard.
#[derive(Default)]
struct FakeClipboard {
    text: Mutex<Option<String>>,
    reads: AtomicUsize,
    writes: AtomicUsize,
}

impl FakeClipboard {
    fn new(initial: Option<&str>) -> Arc<Self> {
        Arc::new(Self {
            text: Mutex::new(initial.map(str::to_string)),
            reads: AtomicUsize::new(0),
            writes: AtomicUsize::new(0),
        })
    }

    fn set(&self, text: Option<&str>) {
        *self.text.lock().unwrap() = text.map(str::to_string);
    }

    fn get(&self) -> Option<String> {
        self.text.lock().unwrap().clone()
    }

    fn reads(&self) -> usize {
        self.reads.load(Ordering::SeqCst)
    }

    fn writes(&self) -> usize {
        self.writes.load(Ordering::SeqCst)
    }
}

impl ClipboardBackend for FakeClipboard {
    fn read_text(&self) -> Option<String> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        self.text.lock().unwrap().clone()
    }

    fn write_text(&self, text: &str) -> bool {
        self.writes.fetch_add(1, Ordering::SeqCst);
        *self.text.lock().unwrap() = Some(text.to_string());
        true
    }
}

fn zlib_compress(data: &[u8]) -> Vec<u8> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(data).expect("zlib write");
    encoder.finish().expect("zlib finish")
}

/// Builds a `ServerCutText` Extended Clipboard message on the wire.
fn server_extended_cut_text(flags: u32, extra: &[u8]) -> Vec<u8> {
    let payload_len = (4 + extra.len()) as i32;
    let mut msg = vec![3, 0, 0, 0];
    msg.extend_from_slice(&(-payload_len).to_be_bytes());
    msg.extend_from_slice(&flags.to_be_bytes());
    msg.extend_from_slice(extra);
    msg
}

/// Builds a `ServerCutText` Classic Latin-1 message on the wire.
fn server_classic_cut_text(bytes: &[u8]) -> Vec<u8> {
    let mut msg = vec![3, 0, 0, 0];
    msg.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    msg.extend_from_slice(bytes);
    msg
}

/// Reads one `ClientCutText` (type 6) from the mock server and returns `(extended, payload)`.
async fn read_client_cut_text(mock: &mut Mock) -> (bool, Vec<u8>) {
    let head = mock.read(8).await;
    assert_eq!(head[0], 6, "ClientCutText");
    let raw_len = u32::from_be_bytes([head[4], head[5], head[6], head[7]]);
    if (raw_len as i32) < 0 {
        let len = (raw_len as i32).unsigned_abs() as usize;
        (true, mock.read(len).await)
    } else {
        (false, mock.read(raw_len as usize).await)
    }
}

// ---------------------------------------------------------------- Pure clipboard unit tests

#[test]
fn extended_clipboard_caps_and_utf8_provide_round_trip() {
    let now = Instant::now();
    let mut state = ClipboardState::new(true, false);
    state.set_focus(true, now);

    // Server sends CAPS (TEXT | CAPS | REQUEST | NOTIFY | PROVIDE, max unsolicited = 0).
    let mut caps_payload = Vec::new();
    caps_payload.extend_from_slice(&clipboard::CLIENT_CAPS_FLAGS.to_be_bytes());
    caps_payload.extend_from_slice(&0u32.to_be_bytes());
    let reply = state
        .handle_server_cut_text(true, &caps_payload, now)
        .expect("caps");
    match reply {
        ServerCutAction::Send(bytes) => {
            assert_eq!(bytes[0], 6);
            let raw_len = i32::from_be_bytes(bytes[4..8].try_into().unwrap());
            assert_eq!(raw_len, -8);
            let flags = u32::from_be_bytes(bytes[8..12].try_into().unwrap());
            assert_eq!(flags, clipboard::CLIENT_CAPS_FLAGS);
            let unsolicited = u32::from_be_bytes(bytes[12..16].try_into().unwrap());
            assert_eq!(unsolicited, 0, "delayed rendering advertises size 0");
        }
        other => panic!("expected CAPS reply, got {other:?}"),
    }
    assert!(state.snapshot().extended);

    // Server sends NOTIFY(TEXT) -> client sends REQUEST(TEXT).
    let notify_payload = (clipboard::FLAG_TEXT | clipboard::FLAG_NOTIFY).to_be_bytes();
    match state
        .handle_server_cut_text(true, &notify_payload, now)
        .expect("notify")
    {
        ServerCutAction::Send(bytes) => {
            assert_eq!(bytes[0], 6);
            assert_eq!(i32::from_be_bytes(bytes[4..8].try_into().unwrap()), -4);
            assert_eq!(
                u32::from_be_bytes(bytes[8..12].try_into().unwrap()),
                clipboard::FLAG_TEXT | clipboard::FLAG_REQUEST
            );
        }
        other => panic!("expected REQUEST, got {other:?}"),
    }

    // Server sends PROVIDE(TEXT) with UTF-8 "日本語\r\nhello\0".
    let text_wire = "日本語\r\nhello\0".as_bytes();
    let mut plain = Vec::new();
    plain.extend_from_slice(&(text_wire.len() as u32).to_be_bytes());
    plain.extend_from_slice(text_wire);
    let mut provide_payload = Vec::new();
    provide_payload
        .extend_from_slice(&(clipboard::FLAG_TEXT | clipboard::FLAG_PROVIDE).to_be_bytes());
    provide_payload.extend_from_slice(&zlib_compress(&plain));

    match state
        .handle_server_cut_text(true, &provide_payload, now)
        .expect("provide")
    {
        ServerCutAction::ApplyLocal(text) => assert_eq!(text, "日本語\nhello"),
        other => panic!("expected ApplyLocal, got {other:?}"),
    }

    // Echo loop: polling the same text locally must be suppressed.
    assert!(
        state.on_local_text("日本語\nhello", now).is_none(),
        "remote text must not echo back"
    );

    // New local text while focused -> sends NOTIFY(TEXT) (delayed rendering).
    let notify = state
        .on_local_text("新しい\nテキスト", now)
        .expect("notify");
    assert_eq!(notify[0], 6);
    assert_eq!(i32::from_be_bytes(notify[4..8].try_into().unwrap()), -4);
    assert_eq!(
        u32::from_be_bytes(notify[8..12].try_into().unwrap()),
        clipboard::FLAG_TEXT | clipboard::FLAG_NOTIFY
    );

    // Client PROVIDE encoding converts LF -> CRLF + trailing NUL and round-trips.
    let provided = clipboard::client_provide_text_message("新しい\nテキスト").expect("provide");
    assert_eq!(provided[0], 6);
    let raw_len = i32::from_be_bytes(provided[4..8].try_into().unwrap());
    assert!(raw_len < 0);
    assert_eq!(
        u32::from_be_bytes(provided[8..12].try_into().unwrap()),
        clipboard::FLAG_TEXT | clipboard::FLAG_PROVIDE
    );
    let decoded = clipboard::decode_extended_provide_text(&provided[12..]).expect("decode");
    assert_eq!(decoded, "新しい\nテキスト");
}

#[test]
fn extended_clipboard_refuses_zlib_bomb_over_16_mib() {
    // 17 MiB of zeros compresses to ~17 KiB (a classic zlib bomb).
    let bomb_plain = vec![0u8; 17 * 1024 * 1024];
    let compressed = zlib_compress(&bomb_plain);
    assert!(compressed.len() < 100 * 1024, "compressed bomb is tiny");
    let err = clipboard::decode_extended_provide_text(&compressed).unwrap_err();
    assert_eq!(
        err,
        VncError::Protocol {
            stage: "clipboard".to_string()
        }
    );
}

#[test]
fn extended_clipboard_decodes_sync_flush_provide_without_z_finish() {
    // TigerVNC's ZlibOutStream::flush() terminates PROVIDE streams with Z_SYNC_FLUSH
    // (no Z_FINISH block and no Adler-32 trailer).
    let wire_text = b"hello\r\nworld\0";
    let mut plain = Vec::new();
    plain.extend_from_slice(&(wire_text.len() as u32).to_be_bytes());
    plain.extend_from_slice(wire_text);

    let mut compressor = flate2::Compress::new(Compression::default(), true);
    let mut compressed = Vec::with_capacity(plain.len() + 64);
    let status = compressor
        .compress_vec(&plain, &mut compressed, flate2::FlushCompress::Sync)
        .expect("sync flush compress");
    assert_eq!(status, flate2::Status::Ok);
    assert_eq!(compressor.total_in(), plain.len() as u64);

    let decoded = clipboard::decode_extended_provide_text(&compressed)
        .expect("Z_SYNC_FLUSH provide must decode without Z_FINISH");
    assert_eq!(decoded, "hello\nworld");
}

#[test]
fn extended_clipboard_empty_provide_is_ignored_without_error() {
    let now = Instant::now();
    let mut state = ClipboardState::new(true, false);
    state.set_focus(true, now);
    let payload = (clipboard::FLAG_PROVIDE | clipboard::FLAG_TEXT).to_be_bytes();
    let action = state
        .handle_server_cut_text(true, &payload, now)
        .expect("empty PROVIDE(TEXT) must not fail");
    assert!(matches!(action, ServerCutAction::None));
}

#[test]
fn corrupt_extended_clipboard_provide_is_still_a_protocol_error() {
    // Tolerating a `Z_SYNC_FLUSH` ending must not turn genuinely corrupt zlib into "no text".
    let err = clipboard::decode_extended_provide_text(&[0xde, 0xad, 0xbe, 0xef, 0x00, 0x01])
        .expect_err("corrupt provide stays an error");
    assert_eq!(
        err,
        VncError::Protocol {
            stage: "clipboard".to_string()
        }
    );
}

#[test]
fn classic_latin1_replaces_non_latin1_and_tracks_flag() {
    let now = Instant::now();
    let mut state = ClipboardState::new(true, false);
    state.set_focus(true, now);

    // Classic Latin-1 ServerCutText: ISO-8859-1 "caf\xe9\r\n" -> "café\n".
    match state
        .handle_server_cut_text(false, b"caf\xe9\r\n", now)
        .expect("classic")
    {
        ServerCutAction::ApplyLocal(text) => assert_eq!(text, "café\n"),
        other => panic!("expected ApplyLocal, got {other:?}"),
    }

    // Classic ClientCutText: "café 日本語\r\n" -> b"caf\xe9 ???\n" and sets latin1_replaced.
    let msg = state
        .on_local_text("café 日本語\r\n", now)
        .expect("classic client cut text");
    assert_eq!(msg[0], 6);
    let len = u32::from_be_bytes(msg[4..8].try_into().unwrap()) as usize;
    assert_eq!(&msg[8..8 + len], b"caf\xe9 ???\n");
    assert!(state.snapshot().latin1_replaced);
}

#[test]
fn privacy_focus_grace_disabled_view_only_and_debug_never_leaks_text() {
    let t0 = Instant::now();
    let mut state = ClipboardState::new(true, false);

    // Unfocused initially: remote cut text is ignored.
    assert!(matches!(
        state
            .handle_server_cut_text(false, b"secret-unfocused", t0)
            .unwrap(),
        ServerCutAction::None
    ));
    assert!(!state.can_send_local());

    // Focused -> loses focus -> within 1 s grace accepted, after 1 s ignored.
    state.set_focus(true, t0);
    state.set_focus(false, t0 + Duration::from_millis(10));
    assert!(matches!(
        state
            .handle_server_cut_text(false, b"within-grace", t0 + Duration::from_millis(500))
            .unwrap(),
        ServerCutAction::ApplyLocal(ref s) if s == "within-grace"
    ));
    assert!(matches!(
        state
            .handle_server_cut_text(false, b"after-grace", t0 + Duration::from_millis(1500))
            .unwrap(),
        ServerCutAction::None
    ));

    // Clipboard disabled: both directions blocked.
    state.set_focus(true, t0 + Duration::from_secs(2));
    state.set_enabled(false);
    assert!(!state.can_send_local());
    assert!(matches!(
        state
            .handle_server_cut_text(false, b"disabled-text", t0 + Duration::from_secs(2))
            .unwrap(),
        ServerCutAction::None
    ));

    // View-only: both directions blocked even when clipboard is enabled and focused.
    state.set_enabled(true);
    state.set_view_only(true);
    assert!(!state.can_send_local());
    assert!(matches!(
        state
            .handle_server_cut_text(false, b"view-only-text", t0 + Duration::from_secs(2))
            .unwrap(),
        ServerCutAction::None
    ));

    // Debug impls must NEVER print clipboard contents.
    state.set_view_only(false);
    let action = state
        .handle_server_cut_text(
            false,
            b"TOP_SECRET_PASSWORD_123",
            t0 + Duration::from_secs(2),
        )
        .unwrap();
    let dbg_action = format!("{action:?}");
    let dbg_state = format!("{state:?}");
    assert!(
        !dbg_action.contains("TOP_SECRET_PASSWORD_123"),
        "{dbg_action}"
    );
    assert!(
        !dbg_state.contains("TOP_SECRET_PASSWORD_123"),
        "{dbg_state}"
    );
}

#[test]
fn unfocused_request_does_not_serve_local_text() {
    let t0 = Instant::now();
    let mut state = ClipboardState::new(true, false);

    // Negotiate Extended Clipboard CAPS while unfocused.
    let mut caps_payload = Vec::new();
    caps_payload.extend_from_slice(&clipboard::CLIENT_CAPS_FLAGS.to_be_bytes());
    caps_payload.extend_from_slice(&0u32.to_be_bytes());
    assert!(matches!(
        state
            .handle_server_cut_text(true, &caps_payload, t0)
            .unwrap(),
        ServerCutAction::Send(_)
    ));

    let req_payload = (clipboard::FLAG_REQUEST | clipboard::FLAG_TEXT).to_be_bytes();

    // Unfocused: unsolicited server REQUEST(TEXT) must return None (never read local clipboard).
    assert!(matches!(
        state
            .handle_server_cut_text(true, &req_payload, t0)
            .unwrap(),
        ServerCutAction::None
    ));

    // Focused: REQUEST(TEXT) is served.
    state.set_focus(true, t0);
    assert!(matches!(
        state
            .handle_server_cut_text(true, &req_payload, t0)
            .unwrap(),
        ServerCutAction::ServeLocalText
    ));

    // After blur (even within the 1 s remote->local grace window): REQUEST(TEXT) must return None.
    state.set_focus(false, t0 + Duration::from_millis(10));
    assert!(matches!(
        state
            .handle_server_cut_text(true, &req_payload, t0 + Duration::from_millis(100))
            .unwrap(),
        ServerCutAction::None
    ));
}

// ---------------------------------------------------------------- Full session integration tests

#[tokio::test]
async fn extended_clipboard_end_to_end_and_privacy_over_rfb() {
    let (listener, port) = listening().await;
    let fake = FakeClipboard::new(Some("日本語ローカル"));
    let fake_check = fake.clone();

    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        mock.client_init_and_requests(4, 2, true).await;

        // 1. Server sends CAPS -> client replies with CAPS (unsolicited size 0).
        mock.send(&server_extended_cut_text(
            clipboard::CLIENT_CAPS_FLAGS,
            &0u32.to_be_bytes(),
        ))
        .await;
        let (ext, payload) = read_client_cut_text(&mut mock).await;
        assert!(ext);
        assert_eq!(
            u32::from_be_bytes(payload[0..4].try_into().unwrap()),
            clipboard::CLIENT_CAPS_FLAGS
        );
        assert_eq!(u32::from_be_bytes(payload[4..8].try_into().unwrap()), 0);

        // 2. While unfocused, server sends NOTIFY(TEXT): client must NOT request it.
        mock.send(&server_extended_cut_text(
            clipboard::FLAG_TEXT | clipboard::FLAG_NOTIFY,
            &[],
        ))
        .await;
        // Send a raw update so we know the loop processed the NOTIFY above.
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(0, 0, &[[1, 2, 3, 0]]));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0);

        // 3. Now client focuses -> sends NOTIFY(TEXT) for its local "日本語ローカル".
        let (ext, payload) = read_client_cut_text(&mut mock).await;
        assert!(ext);
        assert_eq!(
            u32::from_be_bytes(payload[0..4].try_into().unwrap()),
            clipboard::FLAG_TEXT | clipboard::FLAG_NOTIFY
        );

        // 4. Server sends REQUEST(TEXT) -> client sends PROVIDE(TEXT).
        mock.send(&server_extended_cut_text(
            clipboard::FLAG_TEXT | clipboard::FLAG_REQUEST,
            &[],
        ))
        .await;
        let (ext, payload) = read_client_cut_text(&mut mock).await;
        assert!(ext);
        assert_eq!(
            u32::from_be_bytes(payload[0..4].try_into().unwrap()),
            clipboard::FLAG_TEXT | clipboard::FLAG_PROVIDE
        );
        let decoded = clipboard::decode_extended_provide_text(&payload[4..]).expect("provide");
        assert_eq!(decoded, "日本語ローカル");

        // 5. Server sends NOTIFY(TEXT) while focused -> client sends REQUEST(TEXT).
        mock.send(&server_extended_cut_text(
            clipboard::FLAG_TEXT | clipboard::FLAG_NOTIFY,
            &[],
        ))
        .await;
        let (ext, payload) = read_client_cut_text(&mut mock).await;
        assert!(ext);
        assert_eq!(
            u32::from_be_bytes(payload[0..4].try_into().unwrap()),
            clipboard::FLAG_TEXT | clipboard::FLAG_REQUEST
        );

        // 6. Server sends PROVIDE(TEXT) with "日本語リモート\r\n\0".
        let wire_text = "日本語リモート\r\n\0".as_bytes();
        let mut plain = Vec::new();
        plain.extend_from_slice(&(wire_text.len() as u32).to_be_bytes());
        plain.extend_from_slice(wire_text);
        mock.send(&server_extended_cut_text(
            clipboard::FLAG_TEXT | clipboard::FLAG_PROVIDE,
            &zlib_compress(&plain),
        ))
        .await;

        // Send a final update to synchronize before closing.
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(1, 0, &[[4, 5, 6, 0]]));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0);
    });

    let connected = connect(&request(port))
        .await
        .expect("connected")
        .with_timings(Timings {
            clipboard_poll: Duration::from_millis(50),
            tick: Duration::from_millis(25),
            ..Timings::default()
        });
    let queue = FrameQueue::new(FRAME_BUDGET);
    let sink: Arc<dyn FrameSink> = queue.clone();
    let (controls_tx, controls_rx) = mpsc::channel(16);
    let (_cmd_tx, cmd_rx) = mpsc::channel(16);
    let stats = Arc::new(Stats::new());
    let hooks = SessionHooks {
        clipboard: Some(fake),
        on_desktop_name: None,
    };

    let stats_run = stats.clone();
    let session = tokio::spawn(async move {
        session::run_with(connected, sink, controls_rx, cmd_rx, stats_run, hooks).await
    });

    // Wait for the first pixel update (proves unfocused NOTIFY was processed without touching OS clipboard).
    let mut seen_updates = 0;
    let deadline = Instant::now() + TEST_TIMEOUT;
    while seen_updates < 2 && Instant::now() < deadline {
        if queue.try_next().is_some() {
            seen_updates += 1;
        } else {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    assert_eq!(
        fake_check.reads(),
        0,
        "unfocused session must NEVER read OS clipboard"
    );
    assert_eq!(
        fake_check.writes(),
        0,
        "unfocused session must NEVER write OS clipboard"
    );

    // Focus the pane -> triggers local clipboard read & NOTIFY, then remote PROVIDE.
    controls_tx
        .send(Control::ClipboardFocus { focused: true })
        .await
        .unwrap();

    let result = tokio::time::timeout(TEST_TIMEOUT, session)
        .await
        .expect("session finishes")
        .expect("task ok");
    server.await.expect("server finishes");
    assert_eq!(result, Ok(()));
    assert_eq!(fake_check.get().as_deref(), Some("日本語リモート\n"));
    let view = stats.view();
    assert!(view.clipboard_enabled);
    assert!(view.clipboard_extended);
    assert!(view.clipboard_available);
}

#[tokio::test]
async fn oversized_cut_text_is_refused_before_allocating() {
    for raw_len in [
        // Classic > 16 MiB
        (16 * 1024 * 1024 + 1) as u32,
        // Extended > 16 MiB + 64 (encoded as negative i32)
        (-(16 * 1024 * 1024 + 65_i32)) as u32,
    ] {
        let (listener, port) = listening().await;
        let server = tokio::spawn(async move {
            let mut mock = Mock::accept(&listener).await;
            mock.send(b"RFB 003.008\n").await;
            assert_eq!(mock.read(12).await, b"RFB 003.008\n");
            mock.send(&[1, rfb::SECURITY_NONE]).await;
            assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
            mock.send(&0u32.to_be_bytes()).await;
            mock.client_init_and_requests(4, 2, true).await;
            let mut header = vec![3, 0, 0, 0];
            header.extend_from_slice(&raw_len.to_be_bytes());
            mock.send(&header).await;
        });
        let connected = connect(&request(port)).await.expect("connected");
        let queue = FrameQueue::new(FRAME_BUDGET);
        let sink: Arc<dyn FrameSink> = queue.clone();
        let (_controls_tx, controls_rx) = mpsc::channel(8);
        let result = tokio::time::timeout(TEST_TIMEOUT, session::run(connected, sink, controls_rx))
            .await
            .expect("ends");
        server.await.expect("server finishes");
        assert_eq!(
            result,
            Err(VncError::Protocol {
                stage: "cutText".to_string()
            })
        );
    }
}

#[tokio::test]
async fn desktop_name_update_emits_and_oversized_name_closes_session() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        mock.client_init_and_requests(4, 2, true).await;

        // Valid DesktopName (-307) rectangle + ClipboardAvailability (-318) unavailable.
        let new_name = b"Updated Desktop";
        let mut update = update_header(2);
        // -307 rectangle
        update.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0]);
        update.extend_from_slice(&rfb::ENCODING_DESKTOP_NAME.to_be_bytes());
        update.extend_from_slice(&(new_name.len() as u32).to_be_bytes());
        update.extend_from_slice(new_name);
        // -318 rectangle with x = 0 (unavailable)
        update.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0]);
        update.extend_from_slice(&rfb::ENCODING_CLIPBOARD_AVAILABILITY.to_be_bytes());
        mock.send(&update).await;
        assert!(mock.expect_request().await.0);

        // Oversized DesktopName (> 1024 bytes) -> must close session with desktopNameTooLarge.
        let mut bad = update_header(1);
        bad.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0]);
        bad.extend_from_slice(&rfb::ENCODING_DESKTOP_NAME.to_be_bytes());
        bad.extend_from_slice(&1025u32.to_be_bytes());
        mock.send(&bad).await;
        let _ = mock.read_until_close().await;
    });

    let connected = connect(&request(port)).await.expect("connected");
    assert_eq!(connected.desktop_name(), "mock desktop");
    let queue = FrameQueue::new(FRAME_BUDGET);
    let sink: Arc<dyn FrameSink> = queue.clone();
    let (_controls_tx, controls_rx) = mpsc::channel(8);
    let (_cmd_tx, cmd_rx) = mpsc::channel(8);
    let stats = Arc::new(Stats::new());
    let names = Arc::new(Mutex::new(Vec::<String>::new()));
    let names_cb = names.clone();
    let hooks = SessionHooks {
        clipboard: None,
        on_desktop_name: Some(Box::new(move |name| {
            names_cb.lock().unwrap().push(name);
        })),
    };

    let result = tokio::time::timeout(
        TEST_TIMEOUT,
        session::run_with(connected, sink, controls_rx, cmd_rx, stats.clone(), hooks),
    )
    .await
    .expect("ends");
    server.await.expect("server finishes");
    assert_eq!(
        result,
        Err(VncError::Protocol {
            stage: "desktopNameTooLarge".to_string()
        })
    );
    assert_eq!(*names.lock().unwrap(), vec!["Updated Desktop".to_string()]);
    assert!(!stats.view().clipboard_available);
}

#[tokio::test]
async fn live_view_only_toggle_refresh_and_screenshot_work_without_reconnect() {
    let (listener, port) = listening().await;
    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        mock.client_init_and_requests(2, 1, true).await;

        // Paint 2x1 BGRA pixels: (B=10, G=20, R=30, pad=0) and (B=40, G=50, R=60, pad=0).
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(0, 0, &[[10, 20, 30, 0], [40, 50, 60, 0]]));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0);

        // Expect Refresh screen: exact non-incremental FramebufferUpdateRequest (3, 0, 0, 0, 2, 1).
        let refresh = mock.read(10).await;
        assert_eq!(
            refresh,
            vec![3, 0, 0, 0, 0, 0, 0, 2, 0, 1],
            "vnc_refresh sends exact non-incremental request"
        );

        // While view_only is true, the first button click is dropped; after view_only is toggled
        // back to false, the second button click arrives as PointerEvent (5, mask=1, x=1, y=0).
        let pointer = mock.read(6).await;
        assert_eq!(pointer, vec![5, 1, 0, 1, 0, 0]);
    });

    let connected = connect(&request(port)).await.expect("connected");
    let queue = FrameQueue::new(FRAME_BUDGET);
    let sink: Arc<dyn FrameSink> = queue.clone();
    let (controls_tx, controls_rx) = mpsc::channel(16);
    let (cmd_tx, cmd_rx) = mpsc::channel(16);
    let stats = Arc::new(Stats::new());

    let session = tokio::spawn(async move {
        session::run_with(
            connected,
            sink,
            controls_rx,
            cmd_rx,
            stats,
            SessionHooks::default(),
        )
        .await
    });

    // Wait for size + pixel update.
    let mut seen = 0;
    let deadline = Instant::now() + TEST_TIMEOUT;
    while seen < 2 && Instant::now() < deadline {
        if queue.try_next().is_some() {
            seen += 1;
        } else {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    // 1. Screenshot: verify BGRA -> opaque RGBA PNG encoding.
    let (shot_tx, shot_rx) = oneshot::channel();
    cmd_tx
        .send(SessionCommand::Screenshot(shot_tx))
        .await
        .unwrap();
    let shot = tokio::time::timeout(TEST_TIMEOUT, shot_rx)
        .await
        .expect("screenshot reply")
        .expect("channel ok")
        .expect("screenshot present");
    assert_eq!((shot.width, shot.height), (2, 1));
    let png_bytes = encode_png(shot.width, shot.height, &shot.bgra).expect("png");
    let decoder = png::Decoder::new(std::io::Cursor::new(&png_bytes));
    let mut reader = decoder.read_info().expect("png info");
    let mut decoded = vec![0u8; reader.output_buffer_size()];
    let info = reader.next_frame(&mut decoded).expect("png frame");
    assert_eq!((info.width, info.height), (2, 1));
    assert_eq!(
        &decoded[..info.buffer_size()],
        &[30, 20, 10, 255, 60, 50, 40, 255],
        "BGRA swapped to opaque RGBA"
    );

    // 2. Refresh screen.
    cmd_tx.send(SessionCommand::Refresh).await.unwrap();

    // 3. Toggle view_only ON -> input dropped; toggle OFF -> input delivered.
    cmd_tx.send(SessionCommand::ViewOnly(true)).await.unwrap();
    // Synchronize via a screenshot round-trip so the loop has applied ViewOnly(true).
    let (sync_tx, sync_rx) = oneshot::channel();
    cmd_tx
        .send(SessionCommand::Screenshot(sync_tx))
        .await
        .unwrap();
    let _ = tokio::time::timeout(TEST_TIMEOUT, sync_rx).await.unwrap();

    controls_tx
        .send(Control::Input(vec![InputEvent::Button {
            x: 0,
            y: 0,
            button: Button::Right,
            released: false,
        }]))
        .await
        .unwrap();
    // Give the loop a moment to drain and drop the right-click while view_only is true.
    tokio::time::sleep(Duration::from_millis(25)).await;

    cmd_tx.send(SessionCommand::ViewOnly(false)).await.unwrap();
    let (sync_tx, sync_rx) = oneshot::channel();
    cmd_tx
        .send(SessionCommand::Screenshot(sync_tx))
        .await
        .unwrap();
    let _ = tokio::time::timeout(TEST_TIMEOUT, sync_rx).await.unwrap();

    controls_tx
        .send(Control::Input(vec![InputEvent::Button {
            x: 1,
            y: 0,
            button: Button::Left,
            released: false,
        }]))
        .await
        .unwrap();

    let result = tokio::time::timeout(TEST_TIMEOUT, session)
        .await
        .expect("session ends")
        .expect("task ok");
    server.await.expect("server finishes");
    assert_eq!(result, Ok(()));
}

#[tokio::test]
async fn live_clipboard_toggle_and_classic_latin1_end_to_end() {
    let (listener, port) = listening().await;
    let fake = FakeClipboard::new(None);
    let fake_check = fake.clone();

    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        mock.client_init_and_requests(2, 1, true).await;

        // Server sends classic Latin-1 cut text while clipboard is disabled -> must be discarded.
        mock.send(&server_classic_cut_text(b"ignored")).await;
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(0, 0, &[[1, 2, 3, 0]]));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0);

        // After clipboard is toggled ON and local text changes to "café 日本", client sends classic
        // Latin-1 with '?' replacements.
        let (ext, payload) = read_client_cut_text(&mut mock).await;
        assert!(!ext);
        assert_eq!(payload, b"caf\xe9 ??");
    });

    let mut req = request(port);
    req.target.clipboard = false;
    let connected = connect(&req)
        .await
        .expect("connected")
        .with_timings(Timings {
            clipboard_poll: Duration::from_millis(30),
            tick: Duration::from_millis(15),
            ..Timings::default()
        });
    let queue = FrameQueue::new(FRAME_BUDGET);
    let sink: Arc<dyn FrameSink> = queue.clone();
    let (controls_tx, controls_rx) = mpsc::channel(16);
    let (cmd_tx, cmd_rx) = mpsc::channel(16);
    let stats = Arc::new(Stats::new());
    let hooks = SessionHooks {
        clipboard: Some(fake),
        on_desktop_name: None,
    };

    let stats_run = stats.clone();
    let session = tokio::spawn(async move {
        session::run_with(connected, sink, controls_rx, cmd_rx, stats_run, hooks).await
    });

    controls_tx
        .send(Control::ClipboardFocus { focused: true })
        .await
        .unwrap();

    // Wait for first pixel update (proves "ignored" classic ServerCutText was processed).
    let mut seen = 0;
    let deadline = Instant::now() + TEST_TIMEOUT;
    while seen < 2 && Instant::now() < deadline {
        if queue.try_next().is_some() {
            seen += 1;
        } else {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    assert_eq!(
        fake_check.reads(),
        0,
        "clipboard=false never reads OS clipboard"
    );
    assert_eq!(
        fake_check.writes(),
        0,
        "clipboard=false never writes OS clipboard"
    );
    assert!(!stats.view().clipboard_enabled);

    // Enable clipboard live and set local text with non-Latin-1 chars.
    fake_check.set(Some("café 日本"));
    cmd_tx.send(SessionCommand::Clipboard(true)).await.unwrap();

    let result = tokio::time::timeout(TEST_TIMEOUT, session)
        .await
        .expect("session ends")
        .expect("task ok");
    server.await.expect("server finishes");
    assert_eq!(result, Ok(()));
    let view = stats.view();
    assert!(view.clipboard_enabled);
    assert!(!view.clipboard_extended);
    assert!(view.clipboard_latin1_replaced);
}

#[tokio::test]
async fn unfocused_session_ignores_unsolicited_server_request_without_reading_clipboard() {
    let (listener, port) = listening().await;
    let fake = FakeClipboard::new(Some("SECRET_LOCAL_CLIPBOARD"));
    let fake_check = fake.clone();

    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        mock.client_init_and_requests(4, 2, true).await;

        // 1. Negotiate Extended Clipboard CAPS.
        mock.send(&server_extended_cut_text(
            clipboard::CLIENT_CAPS_FLAGS,
            &0u32.to_be_bytes(),
        ))
        .await;
        let (ext, payload) = read_client_cut_text(&mut mock).await;
        assert!(ext);
        assert_eq!(
            u32::from_be_bytes(payload[0..4].try_into().unwrap()),
            clipboard::CLIENT_CAPS_FLAGS
        );

        // 2. While pane is unfocused, server sends unsolicited REQUEST(TEXT).
        mock.send(&server_extended_cut_text(
            clipboard::FLAG_TEXT | clipboard::FLAG_REQUEST,
            &[],
        ))
        .await;

        // 3. Follow immediately with a framebuffer update and expect the next
        //    FramebufferUpdateRequest (type 3) — if the client sent a PROVIDE (type 6),
        //    expect_request() will fail.
        let mut update = update_header(1);
        update.extend_from_slice(&raw_rect(0, 0, &[[1, 2, 3, 0]]));
        mock.send(&update).await;
        assert!(mock.expect_request().await.0);
    });

    let connected = connect(&request(port))
        .await
        .expect("connected")
        .with_timings(Timings {
            clipboard_poll: Duration::from_millis(50),
            tick: Duration::from_millis(25),
            ..Timings::default()
        });
    let queue = FrameQueue::new(FRAME_BUDGET);
    let sink: Arc<dyn FrameSink> = queue.clone();
    let (_controls_tx, controls_rx) = mpsc::channel(16);
    let (_cmd_tx, cmd_rx) = mpsc::channel(16);
    let stats = Arc::new(Stats::new());
    let hooks = SessionHooks {
        clipboard: Some(fake),
        on_desktop_name: None,
    };

    let session = tokio::spawn(async move {
        session::run_with(connected, sink, controls_rx, cmd_rx, stats, hooks).await
    });

    let result = tokio::time::timeout(TEST_TIMEOUT, session)
        .await
        .expect("session finishes")
        .expect("task ok");
    tokio::time::timeout(TEST_TIMEOUT, server)
        .await
        .expect("server finishes")
        .expect("server task ok");
    assert_eq!(result, Ok(()));
    assert_eq!(
        fake_check.reads(),
        0,
        "unfocused session must make 0 FakeClipboard::read_text() calls on unsolicited REQUEST"
    );
    assert_eq!(fake_check.writes(), 0);
}

#[tokio::test]
async fn malformed_extended_clipboard_provide_does_not_close_session() {
    let (listener, port) = listening().await;
    let fake = FakeClipboard::new(None);
    let fake_check = fake.clone();

    let server = tokio::spawn(async move {
        let mut mock = Mock::accept(&listener).await;
        mock.send(b"RFB 003.008\n").await;
        assert_eq!(mock.read(12).await, b"RFB 003.008\n");
        mock.send(&[1, rfb::SECURITY_NONE]).await;
        assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
        mock.send(&0u32.to_be_bytes()).await;
        mock.client_init_and_requests(4, 2, true).await;

        // 1. Send a malformed Extended Clipboard PROVIDE(TEXT) with corrupt zlib bytes.
        mock.send(&server_extended_cut_text(
            clipboard::FLAG_PROVIDE | clipboard::FLAG_TEXT,
            &[0xde, 0xad, 0xbe, 0xef, 0x00, 0x01],
        ))
        .await;

        // 2. Immediately follow with a valid DesktopName (-307) update and expect the
        //    session to stay alive, process the name, and send the next update request.
        let new_name = b"Still Alive";
        let mut update = update_header(1);
        update.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0]);
        update.extend_from_slice(&rfb::ENCODING_DESKTOP_NAME.to_be_bytes());
        update.extend_from_slice(&(new_name.len() as u32).to_be_bytes());
        update.extend_from_slice(new_name);
        mock.send(&update).await;
        assert!(mock.expect_request().await.0);
    });

    let connected = connect(&request(port)).await.expect("connected");
    let queue = FrameQueue::new(FRAME_BUDGET);
    let sink: Arc<dyn FrameSink> = queue.clone();
    let (_controls_tx, controls_rx) = mpsc::channel(8);
    let (_cmd_tx, cmd_rx) = mpsc::channel(8);
    let stats = Arc::new(Stats::new());
    let names = Arc::new(Mutex::new(Vec::<String>::new()));
    let names_cb = names.clone();
    let hooks = SessionHooks {
        clipboard: Some(fake),
        on_desktop_name: Some(Box::new(move |name| {
            names_cb.lock().unwrap().push(name);
        })),
    };

    let result = tokio::time::timeout(
        TEST_TIMEOUT,
        session::run_with(connected, sink, controls_rx, cmd_rx, stats, hooks),
    )
    .await
    .expect("session finishes");
    tokio::time::timeout(TEST_TIMEOUT, server)
        .await
        .expect("server finishes")
        .expect("server task ok");

    assert_eq!(result, Ok(()), "malformed PROVIDE must not terminate session");
    assert_eq!(*names.lock().unwrap(), vec!["Still Alive".to_string()]);
    assert_eq!(fake_check.writes(), 0);
}
