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
//! growing queue, and the session never ends because of it.

use std::collections::VecDeque;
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
    frames: VecDeque<Vec<u8>>,
    bytes: usize,
    /// Frames were dropped since the last resync.
    stale: bool,
    closed: bool,
}

/// The frames waiting for the tab, bounded by a byte budget (see the module docs).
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
        if let Some(frame) = state.frames.pop_front() {
            state.bytes -= frame.len();
            return Some(Next::Frame(frame));
        }
        if state.stale {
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

    /// The session ended: the writer stops and closes the socket; later frames are dropped.
    pub fn close(&self) {
        let mut state = self.lock();
        state.closed = true;
        state.frames.clear();
        state.bytes = 0;
        drop(state);
        self.ready.notify_one();
    }
}

impl FrameSink for FrameQueue {
    fn send(&self, frame: Vec<u8>) {
        let mut state = self.lock();
        if state.closed {
            return;
        }
        let kept = frames::keeps(&frame);
        if !state.frames.is_empty() && state.bytes.saturating_add(frame.len()) > self.budget {
            // The tab is behind: drop the waiting paint messages, keep the surface's size and
            // (Path A) the operations later ones depend on.
            state.frames.retain(|waiting| frames::keeps(waiting));
            state.bytes = state.frames.iter().map(Vec::len).sum();
            state.stale = true;
            if !kept {
                drop(state);
                self.ready.notify_one();
                return;
            }
        }
        state.bytes += frame.len();
        state.frames.push_back(frame);
        drop(state);
        self.ready.notify_one();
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
