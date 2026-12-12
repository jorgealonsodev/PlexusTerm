//! R14: what `vnc_stats` answers for the tab's status HUD (`docs/vnc-prd.md` V6).
//!
//! The HUD is drawn by the tab, which measures what only it can (presented frames per second, its
//! compositor's path). What the session knows is recorded here, behind one lock, and read by the
//! `vnc_stats` command:
//!
//! - the **encoding** of the last rectangle that painted pixels (`raw`, `copyRect`, `tight`,
//!   `tightJpeg`, `zrle`, `hextile`);
//! - the **quality mode** the tab chose and the **level** in force (R9, [`super::quality`]);
//! - the **throughput** the auto controller measured, in bytes per second;
//! - the **round trip** of a `Fence` the session sent (R7), in milliseconds;
//! - the **decode time** of one update — the time the reader spends turning an update into pixels,
//!   smoothed over the last updates so one slow one does not make the HUD flicker;
//! - the **request-to-update** time, from a `FramebufferUpdateRequest` to the update that answers
//!   it (only measured while the server waits to be asked, R7);
//! - whether the session is **server-bound**: a fast round trip with slow updates for
//!   [`super::session::Timings::server_bound`] (R14).
//!
//! Every field is absent until something measured it (`null` for a value that was never measured,
//! never zero), and nothing here names a host, a user or a byte of the picture.

use std::sync::Mutex;
use std::time::Duration;

use super::clipboard::ClipboardSnapshot;
use super::quality::{Level, Mode};

/// How much of a new decode time the smoothed one takes: one update in five.
pub const DECODE_WEIGHT: f64 = 0.2;
/// R14: a round trip under this is fast enough for the server to be the one holding updates back.
pub const SLOW_ROUND_TRIP: Duration = Duration::from_millis(20);
/// R14: request-to-update above this is slow enough to say so.
pub const SLOW_UPDATE: Duration = Duration::from_millis(150);

/// What a session recorded for the HUD; every field is absent until something measured it.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Inner {
    encoding: Option<&'static str>,
    quality: Option<&'static str>,
    level: Option<&'static str>,
    throughput: Option<f64>,
    round_trip_ns: Option<u64>,
    decode_ns: Option<f64>,
    request_ns: Option<u64>,
    server_bound: bool,
    clipboard_enabled: bool,
    clipboard_extended: bool,
    clipboard_available: bool,
    clipboard_latin1_replaced: bool,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            encoding: None,
            quality: None,
            level: None,
            throughput: None,
            round_trip_ns: None,
            decode_ns: None,
            request_ns: None,
            server_bound: false,
            clipboard_enabled: false,
            clipboard_extended: false,
            clipboard_available: true,
            clipboard_latin1_replaced: false,
        }
    }
}

/// A session's HUD values (see the module docs). Shared by the session loop and the `vnc_stats`
/// command; every update is one field, so the lock is held for nanoseconds.
#[derive(Debug, Default)]
pub struct Stats {
    inner: Mutex<Inner>,
}

/// What `vnc_stats` answers: the session's own measurements, in the units the HUD shows.
#[derive(Debug, Clone, Copy, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsView {
    /// The encoding of the last rectangle that painted (`raw`, `tight`, `tightJpeg`, …).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<&'static str>,
    /// The quality mode the tab chose (`auto`, `lossless`, `high`, `medium`, `low`).
    pub quality: &'static str,
    /// The level in force (`lossless`, `high`, `medium`, `low`).
    pub level: &'static str,
    /// The auto controller's smoothed throughput, in bytes per second.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub throughput_bps: Option<f64>,
    /// The last fence's round trip, in milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub round_trip_ms: Option<f64>,
    /// The smoothed time the reader spends on one update, in milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decode_ms: Option<f64>,
    /// The last request-to-update time, in milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_to_update_ms: Option<f64>,
    /// R14: a fast round trip with slow updates, held long enough to say the server is the
    /// bottleneck.
    pub server_bound: bool,
    /// R12: whether clipboard sharing is enabled on this session.
    pub clipboard_enabled: bool,
    /// R12: whether the server negotiated Extended Clipboard (UTF-8).
    pub clipboard_extended: bool,
    /// R12: whether the server reports clipboard exchange as available (`-318`).
    pub clipboard_available: bool,
    /// R12: whether classic Latin-1 encoding replaced any character outside Latin-1 with `'?'`.
    pub clipboard_latin1_replaced: bool,
}

impl Stats {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        // A panic while locked cannot half-update a value: every method writes one field.
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The quality mode the tab chose and the level in force (R9).
    pub fn quality(&self, mode: Mode, level: Level) {
        let mut inner = self.lock();
        inner.quality = Some(mode.token());
        inner.level = Some(level.token());
    }

    /// The encoding of the rectangle that painted last.
    pub fn encoding(&self, token: &'static str) {
        self.lock().encoding = Some(token);
    }

    /// The auto controller's smoothed throughput.
    pub fn throughput(&self, bytes_per_second: Option<f64>) {
        let Some(rate) = bytes_per_second.filter(|rate| rate.is_finite() && *rate >= 0.0) else {
            return;
        };
        self.lock().throughput = Some(rate);
    }

    /// The round trip of a fence the session sent (R7).
    pub fn round_trip(&self, elapsed: Duration) {
        self.lock().round_trip_ns = Some(nanos(elapsed));
    }

    /// One update's read and decode, smoothed into the time the HUD shows.
    pub fn decode(&self, elapsed: Duration) {
        let sample = elapsed.as_secs_f64() * 1e9;
        if !sample.is_finite() || sample < 0.0 {
            return;
        }
        let mut inner = self.lock();
        inner.decode_ns = Some(match inner.decode_ns {
            Some(smoothed) => smoothed + DECODE_WEIGHT * (sample - smoothed),
            None => sample,
        });
    }

    /// A request was answered `elapsed` after it went out (R7's request pipeline).
    pub fn request_to_update(&self, elapsed: Duration) {
        self.lock().request_ns = Some(nanos(elapsed));
    }

    /// R14's verdict, from [`ServerBound`].
    pub fn server_bound(&self, bound: bool) {
        self.lock().server_bound = bound;
    }

    /// R12: updates the clipboard status exposed in `vnc_stats`.
    pub fn clipboard(&self, snapshot: ClipboardSnapshot) {
        let mut inner = self.lock();
        inner.clipboard_enabled = snapshot.enabled;
        inner.clipboard_extended = snapshot.extended;
        inner.clipboard_available = snapshot.available;
        inner.clipboard_latin1_replaced = snapshot.latin1_replaced;
    }

    /// What the HUD shows now.
    pub fn view(&self) -> StatsView {
        let inner = *self.lock();
        StatsView {
            encoding: inner.encoding,
            quality: inner.quality.unwrap_or(Mode::Auto.token()),
            level: inner.level.unwrap_or(Level::Medium.token()),
            throughput_bps: inner.throughput,
            round_trip_ms: inner.round_trip_ns.map(nanos_to_ms),
            decode_ms: inner.decode_ns.map(|nanos| nanos_to_ms(nanos as u64)),
            request_to_update_ms: inner.request_ns.map(nanos_to_ms),
            server_bound: inner.server_bound,
            clipboard_enabled: inner.clipboard_enabled,
            clipboard_extended: inner.clipboard_extended,
            clipboard_available: inner.clipboard_available,
            clipboard_latin1_replaced: inner.clipboard_latin1_replaced,
        }
    }
}

/// R14's "Server-bound": a round trip under [`SLOW_ROUND_TRIP`] while request-to-update stays over
/// [`SLOW_UPDATE`], for `threshold` continuously. A sample that does not hold the condition — a fast
/// update, a slow network, or a measurement that is missing — starts the count again.
#[derive(Debug, Clone)]
pub struct ServerBound {
    threshold: Duration,
    held: Duration,
}

impl ServerBound {
    /// A detector that reports the condition once it has held for `threshold`.
    pub fn new(threshold: Duration) -> Self {
        Self {
            threshold,
            held: Duration::ZERO,
        }
    }

    /// One sample, `elapsed` after the previous one: true once the condition held long enough.
    pub fn observe(
        &mut self,
        round_trip: Option<Duration>,
        request_to_update: Option<Duration>,
        elapsed: Duration,
    ) -> bool {
        let holds = match (round_trip, request_to_update) {
            (Some(round_trip), Some(request_to_update)) => {
                round_trip < SLOW_ROUND_TRIP && request_to_update > SLOW_UPDATE
            }
            // A measurement that is missing never claims the server is the bottleneck.
            _ => false,
        };
        if !holds {
            self.held = Duration::ZERO;
            return false;
        }
        self.held = self.held.saturating_add(elapsed);
        self.held >= self.threshold
    }
}

/// Nanoseconds as milliseconds with one decimal: what a HUD can usefully show.
fn nanos_to_ms(nanos: u64) -> f64 {
    (nanos as f64 / 1e6 * 10.0).round() / 10.0
}

fn nanos(elapsed: Duration) -> u64 {
    u64::try_from(elapsed.as_nanos()).unwrap_or(u64::MAX)
}
