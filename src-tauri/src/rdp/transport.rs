//! The video transport (PRD P1): how a session's desktop frames ([`super::frames`]) reach its tab,
//! and how the tab's input and resize requests ([`super::input`]) come back. This is the one place
//! the transport is chosen; the pipeline only sees [`FrameSink`] and the session loop only sees
//! [`Control`]s.
//!
//! # The decision (slice 9 spike)
//!
//! Slice 8 used a `tauri::ipc::Channel`. Slice 9 measured it against a per-session loopback
//! WebSocket on WebKitGTK 2.52 (a real Tauri 2.12.4 app, 1–200 KB binary messages): the WebSocket
//! carried 2.2–36× more (unpaced: 1 KB 51 vs 1000–1820 Mbit/s, 200 KB 1830–2260 vs 4590–5100
//! Mbit/s) and, at 30 Mbit/s, kept p95 latency at 0.4–1.8 ms where the Channel took 0.9–2.7 ms
//! (1 KB: 2.0–2.7 ms vs 0.4 ms). That is past P1's "2× better" bar, so the WebSocket is used; the
//! numbers are in `docs/rdp-prd.md` §7 P1. Control events (state, errors) stay on Tauri events.
//!
//! # The socket (PRD §9)
//!
//! - [`bind`] listens on `127.0.0.1` only, on a port the OS picks, after the session connected.
//!   `rdp_connect` returns the port and a 256-bit token from the OS's random generator
//!   ([`Ticket`]); nothing else ever sees the token, and it is never logged.
//! - [`VideoServer::accept`] takes the first client whose request path is `/<token>` (compared in
//!   constant time) and whose `Origin` is one of the app's own pages ([`app_origins`]); any other
//!   is refused with `403` before the upgrade. Handshakes run side by side, so a local process
//!   that connects and sends nothing cannot delay the tab; when too many wait, the ones that
//!   sent the fewest bytes are dropped first, so idle ones go before the tab's request in flight. A
//!   failed accept of one connection is passed over, and a shortage of descriptors, buffers or
//!   memory waits; failures in a row pause longer each time and are logged sparingly
//!   ([`AcceptRetry`]). Any other accept error ends the socket. Once one
//!   client is in, the listener and the other pending handshakes are dropped: a second client
//!   cannot connect at all.
//! - [`serve`] writes frames and reads input until the session ends ([`FrameQueue::close`]) or
//!   the tab goes away; then the socket is closed. Messages from the tab are limited to 64 KiB.
//!   A socket that ends while the session is alive ends the session (`super::supervise`). A
//!   session that ends for its own reason tells the tab (`rdp-session`) before its socket closes.
//!
//! # Back-pressure
//!
//! Frames wait in a [`FrameQueue`] while the socket is busy, so the graphics thread never blocks.
//! The queue holds at most [`FRAME_BUDGET`] bytes: past it, the waiting rectangles are dropped (the
//! last surface size is kept) and, once the tab has caught up, the session is asked to send the
//! whole desktop again ([`Control::Resync`]). A slow tab sees fewer, larger updates instead of a
//! growing queue, and the session never ends because of it. The budget is checked against
//! counters (the bytes waiting, and those of kept messages): the queue is read only when there
//! are paint messages to drop.
//!
//! Path A (the tab composites EGFX surfaces and decodes H.264, [`super::path_a`]) adds rules,
//! because a dropped message there can break later ones:
//!
//! - **H.264 resumes at an IDR.** A surface whose chunk was dropped gets no chunk until one
//!   whose Annex B holds an IDR (NAL type 5): a P-frame refers to the pictures dropped (P3). A
//!   CREATE or DELETE of the surface, or a RESET, starts it afresh.
//! - **The picture is asked for at once**, on the session's control channel
//!   ([`FrameQueue::on_refresh`]; if it is full, the writer asks before its next frame): the
//!   session sends Refresh Rect or Suppress Output, which makes the server send the desktop (and
//!   an IDR) again. MS-RDPEGFX has no key-frame request of its own; a server that offers neither
//!   ends the session on Path A (`super::session::apply_control`).
//! - **No stale cache.** A cache store still waiting, or sent before the tab is whole again,
//!   may read pixels the tab never got: it becomes an eviction of its slot, and the graphics
//!   thread forgets the slot ([`FrameSink::take_evicted`]), so later pastes from it are dropped.
//!   So does any later store reading a surface's pixels that a dropped paint never delivered
//!   (a bounding box per surface), until a delivered paint covers them or the surface is
//!   created, deleted or reset, however the drain and the server's redraw are timed.
//! - **Kept operations stay bounded.** Only the newest frame end waits (the frames between are
//!   presented as one); past [`KEPT_CAP`] of kept operations waiting while stale, the queue
//!   gives up ([`FrameSink::gave_up`]) and the session ends on Path A, so the tab reconnects on
//!   Path B rather than grow memory.
//! - **The tab is told** with a [`frames::KIND_DROPPED`] message, at the point the frames were
//!   dropped.
//!
//! The queue is stale from an overflow until it has drained and every H.264 surface got its
//! IDR; on Path A no second resync is asked for when it drains.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::net::{Ipv4Addr, SocketAddr};
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use futures_util::{SinkExt as _, StreamExt as _};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Notify, mpsc};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;

use super::frames;
use super::input::{Control, parse_message};

/// Takes a session's frame messages. Sending never blocks the pipeline.
pub trait FrameSink: Send + Sync {
    fn send(&self, frame: Vec<u8>);

    /// The cache slots the sink emptied on the tab since the last call (Path A: a cache store
    /// dropped with the tab behind became an [`frames::op::EVICT`]). The sender forgets them, so
    /// later pastes from them are dropped.
    fn take_evicted(&self) -> Vec<u16> {
        Vec::new()
    }

    /// Whether the sink gave up keeping what the tab needs within its bounds (Path A: kept
    /// operations past [`KEPT_CAP`]): the session must end on Path A.
    fn gave_up(&self) -> bool {
        false
    }
}

/// Drops every frame: a session without a tab to draw in (tests).
#[cfg(test)]
pub struct Discard;

#[cfg(test)]
impl FrameSink for Discard {
    fn send(&self, _frame: Vec<u8>) {}
}

/// The bytes of frames that may wait for the tab (see the module docs). One full 4K frame fits.
pub const FRAME_BUDGET: usize = 64 * 1024 * 1024;
/// The kept messages (state operations) that may wait past [`FRAME_BUDGET`] on Path A, once
/// every paint message was dropped; past it the session ends on Path A (see the module docs).
pub const KEPT_CAP: usize = 64 * 1024;
/// How long a client may take to complete the WebSocket handshake.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
/// The handshakes that may wait at once (see [`VideoServer::accept`]).
const MAX_PENDING_HANDSHAKES: usize = 32;
/// The first pause after the system refused a connection for want of resources (see
/// [`VideoServer::accept`]); it doubles up to [`ACCEPT_BACKOFF_MAX`].
const ACCEPT_BACKOFF: Duration = Duration::from_millis(50);
const ACCEPT_BACKOFF_MAX: Duration = Duration::from_secs(1);
/// The largest message the tab may send: input batches and resize requests are far smaller.
const MAX_CONTROL_MESSAGE: usize = 64 * 1024;
/// The token's bytes (256 bits).
const TOKEN_LEN: usize = 32;

/// What the socket's writer does next.
#[derive(Debug, PartialEq, Eq)]
pub enum Next {
    /// Send this frame.
    Frame(Vec<u8>),
    /// Frames were dropped and the tab caught up: ask for the whole desktop again.
    Resync,
    /// The session ended.
    Closed,
}

#[derive(Default)]
struct QueueState {
    /// The messages waiting, in order. An empty one is a frame end collapsed into a later one
    /// (see [`FrameQueue`]): it is skipped.
    frames: VecDeque<Vec<u8>>,
    bytes: usize,
    /// The bytes of the kept messages ([`frames::keeps`]) among `frames`, so the budget is
    /// checked without reading the queue.
    kept_bytes: usize,
    /// The position of `frames[0]` among every message ever queued: positions below stay
    /// valid while messages leave the front.
    front: u64,
    /// Frames were dropped since the last resync (Path B) or since the tab last caught up with
    /// every H.264 surface whole again (Path A).
    stale: bool,
    closed: bool,
    /// Path A messages went through: the Path A rules apply (see [`FrameQueue`]).
    path_a: bool,
    /// Path A: the position of the newest frame end waiting.
    last_end: Option<u64>,
    /// Path A: the position of the [`frames::KIND_DROPPED`] message waiting.
    dropped_at: Option<u64>,
    /// Path A: the surfaces whose H.264 chunks were dropped: their chunks are dropped until one
    /// with an IDR.
    awaiting_idr: BTreeSet<u32>,
    /// Path A: per surface, the bounding box of the pixels the tab may lack because paints for
    /// them were dropped.
    dirty: BTreeMap<u32, frames::Rect>,
    /// Path A: each cache slot's rectangle, from its last store (a paste's size).
    slots: BTreeMap<u16, frames::Rect>,
    /// Path A: the cache slots emptied on the tab that the sender has not forgotten yet.
    evicted: BTreeSet<u16>,
    /// Path A: the kept operations passed [`KEPT_CAP`]; nothing more is queued.
    gave_up: bool,
    /// Path A: the whole picture must be asked for, and could not be at once: the writer does
    /// it before the next frame.
    refresh: bool,
    /// Where the whole picture is asked for at once ([`FrameQueue::on_refresh`]).
    refresh_to: Option<mpsc::Sender<Control>>,
}

impl QueueState {
    /// The index in `frames` of the message at `position`, while it waits.
    fn index(&self, position: Option<u64>) -> Option<usize> {
        let offset = position?.checked_sub(self.front)?;
        usize::try_from(offset)
            .ok()
            .filter(|index| *index < self.frames.len())
    }

    /// Queues `frame` at the back, counting its bytes and remembering where it is.
    fn push(&mut self, frame: Vec<u8>) {
        let position = self.front + self.frames.len() as u64;
        if frames::op_of(&frame) == Some(frames::op::END_FRAME) {
            self.last_end = Some(position);
        } else if frame.first() == Some(&frames::KIND_DROPPED) {
            self.dropped_at = Some(position);
        }
        self.bytes += frame.len();
        if frames::keeps(&frame) {
            self.kept_bytes += frame.len();
        }
        self.frames.push_back(frame);
    }

    /// The message at the front leaves the queue.
    fn pop(&mut self) -> Option<Vec<u8>> {
        let frame = self.frames.pop_front()?;
        self.front += 1;
        self.bytes -= frame.len();
        if frames::keeps(&frame) {
            self.kept_bytes -= frame.len();
        }
        Some(frame)
    }

    /// Path A: a cache store becomes an eviction of its slot (its pixels may be stale), which
    /// the sender is told to forget ([`FrameSink::take_evicted`]). Any other message is kept.
    fn evict_instead(&mut self, frame: Vec<u8>) -> Vec<u8> {
        match frames::to_cache_slot(&frame) {
            Some(slot) => {
                self.evicted.insert(slot);
                frames::evict_message(frames::ts_of(&frame).unwrap_or(0), slot)
            }
            None => frame,
        }
    }

    /// Path A: `frame`, a paint message, was dropped: the tab may lack what it paints.
    fn missed(&mut self, frame: &[u8]) {
        let slots = &self.slots;
        let (Some(surface), Some(rects)) = (
            frames::surface_of(frame),
            frames::painted(frame, |slot| slots.get(&slot).copied()),
        ) else {
            return;
        };
        for rect in rects {
            let dirty = self.dirty.entry(surface).or_insert(rect);
            *dirty = dirty.union(&rect);
        }
    }

    /// Path A: `frame` goes to the tab. A cache store reading pixels the tab lacks becomes an
    /// eviction; a copy of them spreads them; a paint covering them clears them.
    fn delivered(&mut self, frame: Vec<u8>) -> Vec<u8> {
        let Some(surface) = frames::surface_of(&frame) else {
            return frame;
        };
        let lacks = |surface: u32, rect: frames::Rect| {
            self.dirty
                .get(&surface)
                .is_some_and(|dirty| dirty.intersects(&rect))
        };
        if frames::to_cache_rect(&frame).is_some_and(|(_, rect)| lacks(surface, rect)) {
            return self.evict_instead(frame);
        }
        if frames::copy_source(&frame).is_some_and(|(source, rect)| lacks(source, rect)) {
            self.missed(&frame);
        } else if let Some(dirty) = self.dirty.get(&surface)
            && frames::painted(&frame, |slot| self.slots.get(&slot).copied())
                .is_some_and(|rects| rects.iter().any(|rect| rect.contains(dirty)))
        {
            self.dirty.remove(&surface);
        }
        frame
    }

    /// The tab is behind: drops every paint message waiting and returns how many. On Path A,
    /// waiting cache stores become evictions, only the newest frame end is kept, and the
    /// surfaces whose H.264 chunks were dropped wait for an IDR. Runs only when a paint
    /// waits, so a queue of kept messages is never read again.
    fn drop_paints(&mut self) -> u32 {
        let path_a = self.path_a;
        let newest_end = self.index(self.last_end).filter(|_| path_a);
        let waiting = std::mem::take(&mut self.frames);
        self.bytes = 0;
        self.kept_bytes = 0;
        self.last_end = None;
        self.dropped_at = None;
        let mut dropped = 0u32;
        for (index, frame) in waiting.into_iter().enumerate() {
            if frame.is_empty() {
                // A collapsed frame end: its position goes with it.
                continue;
            }
            if !frames::keeps(&frame) {
                dropped = dropped.saturating_add(1);
                if path_a {
                    self.missed(&frame);
                }
                if path_a && frame.first() == Some(&frames::KIND_AVC420) {
                    self.awaiting_idr.extend(frames::surface_of(&frame));
                }
                continue;
            }
            if path_a
                && frames::op_of(&frame) == Some(frames::op::END_FRAME)
                && Some(index) != newest_end
            {
                continue;
            }
            let frame = if path_a {
                self.evict_instead(frame)
            } else {
                frame
            };
            self.push(frame);
        }
        dropped
    }

    /// Path A, while stale: a frame end replaces the one waiting before it (the frames between
    /// them are presented at once). The one replaced is removed when it is the last message,
    /// else emptied in place, so this never reads the queue.
    fn collapse_end(&mut self) {
        let Some(index) = self.index(self.last_end) else {
            return;
        };
        let old = std::mem::take(&mut self.frames[index]);
        self.bytes -= old.len();
        self.kept_bytes -= old.len();
        if index + 1 == self.frames.len() {
            self.frames.pop_back();
        }
        self.last_end = None;
    }

    /// Path A: tells the tab that `count` paint messages were dropped, in the message still
    /// waiting if there is one.
    fn tell_dropped(&mut self, ts_ns: u64, count: u32) {
        match self.index(self.dropped_at) {
            Some(index) => frames::add_dropped(&mut self.frames[index], count),
            None => self.push(frames::dropped_message(ts_ns, count)),
        }
    }

    /// Path A: asks the session for the whole picture now, or flags it for the writer.
    fn ask_refresh(&mut self) {
        let asked = self
            .refresh_to
            .as_ref()
            .is_some_and(|controls| controls.try_send(Control::Resync).is_ok());
        if !asked {
            self.refresh = true;
        }
    }
}

/// The frames waiting for the tab, bounded by a byte budget, with Path A's rules once Path A
/// messages go through it (see the module docs).
pub struct FrameQueue {
    state: Mutex<QueueState>,
    ready: Notify,
    budget: usize,
}

impl FrameQueue {
    pub fn new(budget: usize) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::default(),
            ready: Notify::new(),
            budget,
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, QueueState> {
        // Every operation leaves the state consistent before it can panic.
        self.state.lock().unwrap_or_else(|err| err.into_inner())
    }

    /// The next thing to do, without waiting; `None` when nothing is waiting.
    pub fn try_next(&self) -> Option<Next> {
        let mut state = self.lock();
        if state.closed {
            return Some(Next::Closed);
        }
        if state.refresh {
            state.refresh = false;
            return Some(Next::Resync);
        }
        while let Some(frame) = state.pop() {
            if !frame.is_empty() {
                return Some(Next::Frame(frame));
            }
        }
        if state.stale {
            if state.path_a {
                // The picture was asked for when the frames were dropped; the tab is whole again
                // once every H.264 surface got its IDR.
                state.stale = !state.awaiting_idr.is_empty();
                return None;
            }
            state.stale = false;
            return Some(Next::Resync);
        }
        None
    }

    /// The next thing to do, waiting for it.
    pub async fn next(&self) -> Next {
        loop {
            let ready = self.ready.notified();
            tokio::pin!(ready);
            ready.as_mut().enable();
            if let Some(next) = self.try_next() {
                return next;
            }
            ready.await;
        }
    }

    /// Where an overflow on Path A asks the session for the whole picture at once
    /// ([`Control::Resync`]), without waiting for the writer.
    pub fn on_refresh(&self, controls: mpsc::Sender<Control>) {
        self.lock().refresh_to = Some(controls);
    }

    /// The bytes waiting (tests).
    #[cfg(test)]
    pub fn pending_bytes(&self) -> usize {
        self.lock().bytes
    }

    /// The session ended: the writer stops and closes the socket; later frames are dropped.
    pub fn close(&self) {
        let mut state = self.lock();
        state.closed = true;
        state.frames.clear();
        state.bytes = 0;
        state.kept_bytes = 0;
        drop(state);
        self.ready.notify_one();
    }
}

impl FrameSink for FrameQueue {
    fn send(&self, frame: Vec<u8>) {
        let mut state = self.lock();
        if state.closed || state.gave_up {
            return;
        }
        if matches!(
            frame.first(),
            Some(&(frames::KIND_AVC420 | frames::KIND_SURFACE_RECTS | frames::KIND_SURFACE))
        ) {
            state.path_a = true;
        }
        let path_a = state.path_a;
        if path_a {
            // Chunks after a surface is (re)created or the output reset start a new stream.
            match frames::op_of(&frame) {
                Some(frames::op::CREATE | frames::op::DELETE) => {
                    if let Some(surface) = frames::surface_of(&frame) {
                        state.awaiting_idr.remove(&surface);
                        state.dirty.remove(&surface);
                    }
                }
                Some(frames::op::RESET) => {
                    state.awaiting_idr.clear();
                    state.dirty.clear();
                }
                _ => {}
            }
            if let Some((slot, rect)) = frames::to_cache_rect(&frame) {
                state.slots.insert(slot, rect);
            }
            if frame.first() == Some(&frames::KIND_AVC420)
                && let Some(surface) = frames::surface_of(&frame)
                && state.awaiting_idr.contains(&surface)
            {
                if !frames::avc_has_idr(&frame) {
                    // A P-frame needs the pictures that were dropped (P3).
                    state.missed(&frame);
                    return;
                }
                state.awaiting_idr.remove(&surface);
            }
        }
        let kept = frames::keeps(&frame);
        if !state.frames.is_empty() && state.bytes.saturating_add(frame.len()) > self.budget {
            // The tab is behind: drop the waiting paint messages, keep the surface's size and
            // (Path A) the operations later ones depend on.
            let mut dropped = if state.bytes > state.kept_bytes {
                state.drop_paints()
            } else {
                0
            };
            state.stale = true;
            if !kept {
                dropped = dropped.saturating_add(1);
                if path_a {
                    state.missed(&frame);
                }
                if path_a && frame.first() == Some(&frames::KIND_AVC420) {
                    state.awaiting_idr.extend(frames::surface_of(&frame));
                }
            }
            if path_a {
                state.tell_dropped(frames::ts_of(&frame).unwrap_or(0), dropped);
                state.ask_refresh();
            }
            if !kept {
                drop(state);
                self.ready.notify_one();
                return;
            }
        }
        let frame = if path_a && state.stale {
            if frames::op_of(&frame) == Some(frames::op::END_FRAME) {
                state.collapse_end();
            }
            state.evict_instead(frame)
        } else {
            frame
        };
        let frame = if path_a {
            state.delivered(frame)
        } else {
            frame
        };
        if path_a && kept && state.stale && state.kept_bytes + frame.len() > KEPT_CAP {
            // Operations the tab must get pile up while it is stalled: Path B instead.
            state.gave_up = true;
            state.frames.clear();
            state.bytes = 0;
            state.kept_bytes = 0;
            drop(state);
            self.ready.notify_one();
            return;
        }
        state.push(frame);
        drop(state);
        self.ready.notify_one();
    }

    fn take_evicted(&self) -> Vec<u16> {
        std::mem::take(&mut self.lock().evicted)
            .into_iter()
            .collect()
    }

    fn gave_up(&self) -> bool {
        self.lock().gave_up
    }
}

/// Where the tab connects: `ws://127.0.0.1:<port>/<token>`.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ticket {
    pub port: u16,
    /// 64 hex digits. Never logged: `Debug` leaves it out.
    pub token: String,
}

impl std::fmt::Debug for Ticket {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Ticket")
            .field("port", &self.port)
            .finish_non_exhaustive()
    }
}

/// A connection to the session's socket, counting the bytes the client has sent: a handshake
/// that has sent nothing is the first dropped when too many wait (see [`VideoServer::accept`]).
pub struct Counted {
    inner: TcpStream,
    read: Arc<AtomicUsize>,
}

impl AsyncRead for Counted {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        let before = buf.filled().len();
        let polled = Pin::new(&mut this.inner).poll_read(cx, buf);
        if let Poll::Ready(Ok(())) = polled {
            let read = buf.filled().len().saturating_sub(before);
            this.read.fetch_add(read, Ordering::Relaxed);
        }
        polled
    }
}

impl AsyncWrite for Counted {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }

    fn poll_write_vectored(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[std::io::IoSlice<'_>],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }
}

/// The tab's socket once its handshake passed.
pub type VideoSocket = WebSocketStream<Counted>;

/// Where connections come from: the session's listener, or a test's listener that fails first.
trait Listen {
    fn accept(
        &self,
    ) -> impl std::future::Future<Output = std::io::Result<(TcpStream, SocketAddr)>> + Send;
}

impl Listen for TcpListener {
    fn accept(
        &self,
    ) -> impl std::future::Future<Output = std::io::Result<(TcpStream, SocketAddr)>> + Send {
        TcpListener::accept(self)
    }
}

/// A listener whose first accepts fail with `failures`, in order, then every one with `forever`
/// when set; `calls` counts the accepts (tests).
#[cfg(test)]
struct Failing {
    listener: TcpListener,
    failures: Mutex<VecDeque<std::io::Error>>,
    forever: Option<std::io::ErrorKind>,
    calls: Arc<AtomicUsize>,
}

#[cfg(test)]
impl Listen for Failing {
    async fn accept(&self) -> std::io::Result<(TcpStream, SocketAddr)> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        let failure = self
            .failures
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .pop_front();
        if let Some(err) = failure {
            return Err(err);
        }
        if let Some(kind) = self.forever {
            // Yield, as a real failing accept returns through the reactor.
            tokio::task::yield_now().await;
            return Err(std::io::Error::from(kind));
        }
        self.listener.accept().await
    }
}

/// What an accept failure means for the session's socket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum AcceptFailure {
    /// One connection failed (aborted before it was taken, reset…): take the next one.
    Connection,
    /// The system is short of something (descriptors, buffers, memory): pause, then go on.
    Resources,
    /// The listener itself cannot be used: the tab can never connect.
    Listener,
}

///
/// Only failures known to be transient are retried: an error number `accept` returns for one
/// connection, or for a shortage of descriptors, buffers or memory ([`by_number`]). Any other
/// error number, and an error without one that is not a connection's, is the listener's: the
/// socket ends with it rather than retrying something that may never succeed.
pub(super) fn accept_failure(err: &std::io::Error) -> AcceptFailure {
    use std::io::ErrorKind;
    if let Some(code) = err.raw_os_error() {
        return by_number(code);
    }
    match err.kind() {
        ErrorKind::ConnectionAborted
        | ErrorKind::ConnectionReset
        | ErrorKind::ConnectionRefused
        | ErrorKind::Interrupted
        | ErrorKind::WouldBlock
        | ErrorKind::TimedOut
        | ErrorKind::BrokenPipe
        | ErrorKind::NotConnected => AcceptFailure::Connection,
        ErrorKind::OutOfMemory => AcceptFailure::Resources,
        _ => AcceptFailure::Listener,
    }
}

/// `accept(2)`'s error numbers. A shortage of descriptors, buffers or memory passes; one
/// connection's failure (aborted, interrupted, a firewall's refusal, and the pending network
/// errors Linux reports for the new connection, which its manual says to retry) is passed over;
/// anything else (a bad, closed or non-socket descriptor, or an error `accept` is not known to
/// return) is the listener's.
#[cfg(unix)]
fn by_number(code: i32) -> AcceptFailure {
    #[cfg(any(target_os = "linux", target_os = "android"))]
    if code == libc::ENONET {
        return AcceptFailure::Connection;
    }
    match code {
        libc::EMFILE | libc::ENFILE | libc::ENOBUFS | libc::ENOMEM => AcceptFailure::Resources,
        libc::ECONNABORTED
        | libc::ECONNRESET
        | libc::EINTR
        | libc::EAGAIN
        | libc::ETIMEDOUT
        | libc::EPROTO
        | libc::EPERM
        | libc::ENETDOWN
        | libc::ENETUNREACH
        | libc::EHOSTUNREACH
        | libc::EHOSTDOWN
        | libc::ENOPROTOOPT
        | libc::EOPNOTSUPP => AcceptFailure::Connection,
        // EWOULDBLOCK is EAGAIN on the platforms PlexusTerm runs on, but not by definition.
        code if code == libc::EWOULDBLOCK => AcceptFailure::Connection,
        _ => AcceptFailure::Listener,
    }
}

/// Winsock's: `WSAEMFILE`, `WSAENOBUFS` and the out-of-memory errors are shortages;
/// `WSAEINTR`, `WSAEWOULDBLOCK`, `WSAENETDOWN`, `WSAECONNABORTED`, `WSAECONNRESET` and
/// `WSAETIMEDOUT` one connection's; anything else (`WSAEBADF`, `WSAENOTSOCK`, `WSAEINVAL`, …)
/// the listener's.
#[cfg(not(unix))]
fn by_number(code: i32) -> AcceptFailure {
    match code {
        8 | 14 | 10024 | 10055 => AcceptFailure::Resources,
        10004 | 10035 | 10050 | 10053 | 10054 | 10060 => AcceptFailure::Connection,
        _ => AcceptFailure::Listener,
    }
}

/// What to do after a failed accept: pause before the next one, and whether to log it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Retry {
    pub pause: Option<Duration>,
    pub log: bool,
}

/// The pacing of failed accepts (see [`VideoServer::accept`]): one aborted connection is
/// passed over at once, but failures in a row pause, from [`ACCEPT_BACKOFF`] doubling up to
/// [`ACCEPT_BACKOFF_MAX`] (a shortage pauses from the first), so a failure that persists cannot
/// spin. It is logged on the 1st, 2nd, 4th, 8th… failure in a row, so it cannot flood the log.
#[derive(Debug)]
pub(super) struct AcceptRetry {
    backoff: Duration,
    /// Failures since the last connection taken.
    failures: u32,
}

impl Default for AcceptRetry {
    fn default() -> Self {
        Self {
            backoff: ACCEPT_BACKOFF,
            failures: 0,
        }
    }
}

impl AcceptRetry {
    /// A connection was taken: the next failure starts afresh.
    pub fn succeeded(&mut self) {
        *self = Self::default();
    }

    /// A failure that is not the listener's own (the listener's ends the socket).
    pub fn failed(&mut self, failure: AcceptFailure) -> Retry {
        self.failures = self.failures.saturating_add(1);
        let log = self.failures.is_power_of_two();
        if failure == AcceptFailure::Connection && self.failures == 1 {
            return Retry { pause: None, log };
        }
        let pause = self.backoff;
        self.backoff = self.backoff.saturating_mul(2).min(ACCEPT_BACKOFF_MAX);
        Retry {
            pause: Some(pause),
            log,
        }
    }

    /// Failures since the last connection taken.
    pub fn failures(&self) -> u32 {
        self.failures
    }
}

/// A handshake that is waiting: how to drop it, and how much its client has sent.
struct Waiting {
    handle: tokio::task::AbortHandle,
    read: Arc<AtomicUsize>,
}

/// A session's socket, waiting for its tab.
pub struct VideoServer {
    listener: TcpListener,
    /// `/<token>`, the only path accepted.
    path: String,
    origins: Vec<String>,
}

/// The origins of the app's own pages: `tauri://localhost` (Linux, macOS),
/// `http(s)://tauri.localhost` (Windows), and the dev server in debug builds.
pub fn app_origins() -> Vec<String> {
    let mut origins = vec![
        "tauri://localhost".to_string(),
        "http://tauri.localhost".to_string(),
        "https://tauri.localhost".to_string(),
    ];
    if cfg!(debug_assertions) {
        origins.push("http://localhost:1420".to_string());
    }
    origins
}

/// Opens a session's socket on loopback, with a fresh token.
pub async fn bind(origins: Vec<String>) -> std::io::Result<(VideoServer, Ticket)> {
    use rand::TryRng as _;
    let mut bytes = [0u8; TOKEN_LEN];
    rand::rngs::SysRng
        .try_fill_bytes(&mut bytes)
        .map_err(|_| std::io::Error::other("no random token"))?;
    let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let port = listener.local_addr()?.port();
    Ok((
        VideoServer {
            listener,
            path: format!("/{token}"),
            origins,
        },
        Ticket { port, token },
    ))
}

/// Whether two byte strings are equal, in time that depends only on their lengths.
fn same_bytes(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn forbidden() -> ErrorResponse {
    let mut response = ErrorResponse::new(None);
    *response.status_mut() = StatusCode::FORBIDDEN;
    response
}

impl VideoServer {
    #[cfg(test)]
    pub fn local_addr(&self) -> std::io::Result<std::net::SocketAddr> {
        self.listener.local_addr()
    }

    /// Waits for the tab: the first client with the token and an app origin. Others are refused
    /// and waited past. Handshakes run side by side, each within [`HANDSHAKE_TIMEOUT`], so a
    /// local process that connects and sends nothing never holds the tab back. At most
    /// [`MAX_PENDING_HANDSHAKES`] wait at once; past it the one whose client has sent the fewest
    /// bytes is dropped (the oldest of those), so connections that send nothing go before the
    /// tab's, which sends its whole request at once. A failed accept of one connection, or a
    /// shortage of descriptors, buffers or memory, is passed over, paced by [`AcceptRetry`];
    /// any other accept error ([`accept_failure`]) is returned. On
    /// return the listener and every other pending handshake are dropped, so no second client
    /// can connect.
    pub async fn accept(self) -> std::io::Result<VideoSocket> {
        accept_on(self.listener, self.path.into(), self.origins.into()).await
    }

    /// [`Self::accept`] on a listener whose first accepts fail with `failures` (tests).
    #[cfg(test)]
    pub async fn accept_after_failures(
        self,
        failures: Vec<std::io::Error>,
    ) -> std::io::Result<VideoSocket> {
        let listener = Failing {
            listener: self.listener,
            failures: Mutex::new(failures.into()),
            forever: None,
            calls: Arc::default(),
        };
        accept_on(listener, self.path.into(), self.origins.into()).await
    }

    /// [`Self::accept`] on a listener whose every accept fails with `kind`; `calls` counts them
    /// (tests).
    #[cfg(test)]
    pub async fn accept_failing_forever(
        self,
        kind: std::io::ErrorKind,
        calls: Arc<AtomicUsize>,
    ) -> std::io::Result<VideoSocket> {
        let listener = Failing {
            listener: self.listener,
            failures: Mutex::default(),
            forever: Some(kind),
            calls,
        };
        accept_on(listener, self.path.into(), self.origins.into()).await
    }
}

async fn accept_on(
    listener: impl Listen,
    path: Arc<str>,
    origins: Arc<[String]>,
) -> std::io::Result<VideoSocket> {
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_CONTROL_MESSAGE))
        .max_frame_size(Some(MAX_CONTROL_MESSAGE));
    // Aborted on drop: returning ends every handshake still pending.
    let mut pending = tokio::task::JoinSet::new();
    let mut waiting: Vec<Waiting> = Vec::new();
    let mut retry = AcceptRetry::default();
    // While set, no connection is taken: the system was short of resources (see above).
    let mut paused: Option<tokio::time::Instant> = None;
    loop {
        tokio::select! {
            accepted = listener.accept(), if paused.is_none() => {
                let (tcp, peer) = match accepted {
                    Ok(accepted) => {
                        retry.succeeded();
                        accepted
                    }
                    Err(err) => {
                        // The error is the system's own; it carries no token.
                        let failure = accept_failure(&err);
                        if failure == AcceptFailure::Listener {
                            crate::diaglog::warn(&format!(
                                "rdp: video socket: the listener failed: {err}"
                            ));
                            return Err(err);
                        }
                        let Retry { pause, log } = retry.failed(failure);
                        if log {
                            crate::diaglog::warn(&format!(
                                "rdp: video socket: a connection could not be accepted \
                                 ({failure:?}, {} in a row): {err}",
                                retry.failures()
                            ));
                        }
                        paused = pause.map(|pause| tokio::time::Instant::now() + pause);
                        continue;
                    }
                };
                if !peer.ip().is_loopback() {
                    continue;
                }
                let _ = tcp.set_nodelay(true);
                waiting.retain(|handshake| !handshake.handle.is_finished());
                if waiting.len() >= MAX_PENDING_HANDSHAKES
                    && let Some(least) = least_progress(&waiting)
                {
                    waiting.remove(least).handle.abort();
                }
                let read = Arc::new(AtomicUsize::new(0));
                let tcp = Counted { inner: tcp, read: read.clone() };
                let path = path.clone();
                let origins = origins.clone();
                let handle = pending.spawn(async move {
                    let handshake = handshake(tcp, &path, &origins, config);
                    match tokio::time::timeout(HANDSHAKE_TIMEOUT, handshake).await {
                        Ok(Ok(socket)) => Some(socket),
                        _ => None,
                    }
                });
                waiting.push(Waiting { handle, read });
            }
            () = resume(paused), if paused.is_some() => paused = None,
            Some(done) = pending.join_next() => {
                if let Ok(Some(socket)) = done {
                    return Ok(socket);
                }
            }
        }
    }
}

/// Waits until `at` (at once when `None`).
async fn resume(at: Option<tokio::time::Instant>) {
    if let Some(at) = at {
        tokio::time::sleep_until(at).await;
    }
}

/// The waiting handshake to drop when too many wait: the one whose client has sent the fewest
/// bytes, the oldest of those. A connection that sent nothing goes before one that is sending its
/// request; a request that is complete is checked at once, so it hardly ever waits here.
fn least_progress(waiting: &[Waiting]) -> Option<usize> {
    waiting
        .iter()
        .enumerate()
        .min_by_key(|(_, handshake)| handshake.read.load(Ordering::Relaxed))
        .map(|(index, _)| index)
}

/// One client's WebSocket handshake: accepted only with the session's token as its path and an
/// app origin; any other is refused with `403` before the upgrade.
async fn handshake(
    tcp: Counted,
    path: &str,
    origins: &[String],
    config: WebSocketConfig,
) -> Result<VideoSocket, tokio_tungstenite::tungstenite::Error> {
    let path = path.as_bytes();
    #[allow(
        clippy::result_large_err,
        reason = "tungstenite's handshake callback answers with its own ErrorResponse"
    )]
    let check = |request: &Request, response: Response| {
        let token = same_bytes(request.uri().path().as_bytes(), path);
        let origin = request
            .headers()
            .get("origin")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|origin| origins.iter().any(|allowed| allowed == origin));
        if token && origin {
            Ok(response)
        } else {
            Err(forbidden())
        }
    };
    tokio_tungstenite::accept_hdr_async_with_config(tcp, check, Some(config)).await
}

/// Runs the tab's socket: frames out, input and resize requests in (malformed ones dropped), and
/// a resync request when the queue dropped frames. Ends when the session ends (the socket is
/// closed) or the tab goes away.
pub async fn serve(socket: VideoSocket, queue: Arc<FrameQueue>, controls: mpsc::Sender<Control>) {
    queue.on_refresh(controls.clone());
    let (mut sink, mut stream) = socket.split();
    let resync = controls.clone();
    let writer = async {
        loop {
            match queue.next().await {
                Next::Frame(frame) => {
                    if sink.send(Message::Binary(frame.into())).await.is_err() {
                        return;
                    }
                }
                Next::Resync => {
                    if resync.send(Control::Resync).await.is_err() {
                        return;
                    }
                }
                Next::Closed => {
                    let _ = sink.send(Message::Close(None)).await;
                    let _ = sink.close().await;
                    return;
                }
            }
        }
    };
    let reader = async {
        while let Some(Ok(message)) = stream.next().await {
            match message {
                Message::Binary(bytes) => {
                    // Malformed messages are dropped: nothing of them reaches the server.
                    if let Ok(control) = parse_message(&bytes)
                        && controls.send(control).await.is_err()
                    {
                        return;
                    }
                }
                Message::Close(_) => return,
                _ => {}
            }
        }
    };
    tokio::select! {
        () = writer => {}
        () = reader => {}
    }
}
