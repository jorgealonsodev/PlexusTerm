//! R9: the quality levels, the adaptive controller and the area a lossy encoding painted
//! (`docs/vnc-prd.md` V6).
//!
//! # Levels
//!
//! A session's picture is one of [`Level`]'s four choices, each a set of the Tight JPEG hints of
//! R9. They are sent as `SetEncodings` pseudo-encodings ([`rfb::set_encodings`]) and can change at
//! any time during a session: every rectangle names its encoding, so no synchronisation is needed
//! (R7).
//!
//! | level      | fine-grained | subsampling | JPEG level | compression | why                              |
//! |------------|--------------|-------------|------------|-------------|----------------------------------|
//! | `lossless` | 100          | 1X          | JPEG off   | 1           | no JPEG pseudo-encoding at all   |
//! | `high`     | 95           | 1X          | 9          | 1           | bandwidth is cheap (LAN)         |
//! | `medium`   | 80           | 2X          | 7          | 6           | a typical internet link          |
//! | `low`      | 30           | 4X          | 4          | 7           | the fewest bytes, at a cost      |
//!
//! Leaving the JPEG quality pseudo-encodings out is how JPEG is turned off in Tight (R9): that is
//! what `lossless` does, and what the lossless refresh ([`super::session`]) uses.
//!
//! # Auto (R9)
//!
//! [`Controller`] measures the throughput of the updates as they are read — bytes over the time the
//! socket took to deliver them, over updates of at least [`MIN_MEASURED`] bytes, smoothed with an
//! EWMA of [`SMOOTHING`] — so an idle desktop never lowers the level. Level changes need
//! hysteresis: one step down after [`BELOW_WINDOWS`] consecutive [`WINDOW`]s under the level's
//! floor, one step up after [`ABOVE_WINDOWS`] windows [`RISE_MARGIN`] above the next level's floor,
//! and never less than [`MIN_SWITCH`] between two switches. An idle window is not a slow one.
//!
//! # Lossy areas (R9)
//!
//! [`Lossy`] tracks the bounding boxes the server has painted with JPEG, so the session can ask for
//! them again losslessly after the desktop went quiet, and refuses to track one that a lossless
//! rectangle has already covered.
//!
//! Nothing here is ever logged with pixel data: the levels, their numbers and the count of tracked
//! areas are the session's own shape.

use std::time::Duration;

use crate::rdp::frames::{self, Rect};

use super::rfb;

/// How much of a new measurement the smoothed throughput takes: one update in four (R9's α).
pub const SMOOTHING: f64 = 0.25;
/// The window level changes are decided on (R9: "2 s windows").
pub const WINDOW: Duration = Duration::from_secs(2);
/// The least time between two level changes (R9: "at least 6 s between switches").
pub const MIN_SWITCH: Duration = Duration::from_secs(6);
/// Consecutive slow windows before the level drops one step (R9).
pub const BELOW_WINDOWS: u8 = 2;
/// Consecutive fast windows before the level rises one step (R9).
pub const ABOVE_WINDOWS: u8 = 3;
/// The throughput above which a level is worth dropping, bytes per second (R9: 16 Mbit/s).
pub const HIGH_RATE: u64 = 2_000_000;
/// The throughput above which the fastest level is worth leaving, bytes per second (R9:
/// 256 kbit/s).
pub const LOW_RATE: u64 = 32_000;
/// How far above a level's floor the throughput must stay to rise, as a factor (R9's 20 %).
pub const RISE_MARGIN: f64 = 1.2;
/// The smallest update whose throughput is measured (R9: "updates over 10 KB").
pub const MIN_MEASURED: u64 = 10 * 1024;
/// The most lossy bounding boxes tracked before they collapse into their bounding box.
pub const MAX_TRACKED: usize = 8;

/// One picture quality of R9.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Level {
    /// JPEG off: every rectangle is lossless.
    Lossless,
    /// R9's LAN level: the best picture, the least server CPU.
    High,
    /// R9's broadband level.
    #[default]
    Medium,
    /// R9's slow-link level: the fewest bytes.
    Low,
}

impl Level {
    /// The level order the controller walks: high, medium, low.
    const LADDER: [Level; 3] = [Level::High, Level::Medium, Level::Low];

    /// The token `vnc_set_quality`, the HUD and the log use.
    pub fn token(self) -> &'static str {
        match self {
            Self::Lossless => "lossless",
            Self::High => "high",
            Self::Medium => "medium",
            Self::Low => "low",
        }
    }

    /// The level a token names; `None` for anything else.
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "lossless" => Some(Self::Lossless),
            "high" => Some(Self::High),
            "medium" => Some(Self::Medium),
            "low" => Some(Self::Low),
            _ => None,
        }
    }

    /// The Tight hints of this level (see the table in the module docs).
    pub fn encodings(self) -> rfb::Encodings {
        let (fine, subsampling, jpeg, compression) = match self {
            Self::Lossless => (100, rfb::Subsampling::X1, None, 1),
            Self::High => (95, rfb::Subsampling::X1, Some(9), 1),
            Self::Medium => (80, rfb::Subsampling::X2, Some(7), 6),
            Self::Low => (30, rfb::Subsampling::X4, Some(4), 7),
        };
        rfb::Encodings {
            fine,
            subsampling,
            jpeg,
            compression,
        }
    }

    /// One step down the adaptive ladder; `None` at the bottom (or below `Lossless`, which the
    /// controller never chooses).
    fn lower(self) -> Option<Self> {
        Self::LADDER
            .iter()
            .position(|level| *level == self)
            .and_then(|at| Self::LADDER.get(at + 1))
            .copied()
    }

    /// One step up the adaptive ladder; `None` at the top.
    fn higher(self) -> Option<Self> {
        Self::LADDER
            .iter()
            .position(|level| *level == self)
            .and_then(|at| at.checked_sub(1))
            .and_then(|at| Self::LADDER.get(at))
            .copied()
    }

    /// The throughput band this level suits, bytes per second: `(floor, ceiling)`.
    fn band(self) -> (u64, Option<u64>) {
        match self {
            Self::High => (HIGH_RATE, None),
            Self::Medium => (LOW_RATE, Some(HIGH_RATE)),
            Self::Low => (0, Some(LOW_RATE)),
            // The controller never runs on the lossless level: it has no band.
            Self::Lossless => (0, None),
        }
    }
}

/// What the tab asked for (R9's **Quality** menu): the adaptive default, or one fixed level.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Mode {
    /// Measure the throughput and pick a level ([`Controller`]).
    #[default]
    Auto,
    /// One level, applied at once and kept until the tab asks for another.
    Manual(Level),
}

impl Mode {
    /// The mode a token names (the target's legacy spellings included, R1). Anything else — an
    /// unknown level, or a value a newer version wrote — reads as `auto`, so an old build still
    /// connects.
    pub fn parse(text: &str) -> Self {
        match text {
            "lossless" => Self::Manual(Level::Lossless),
            "high" | "lan" => Self::Manual(Level::High),
            "medium" | "broadband" => Self::Manual(Level::Medium),
            "low" => Self::Manual(Level::Low),
            _ => Self::Auto,
        }
    }

    /// The token the HUD shows and `vnc_stats` answers (`auto` or a level).
    pub fn token(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Manual(level) => level.token(),
        }
    }

    /// The level in force: the fixed one, or the controller's.
    pub fn level(self, controller: &Controller) -> Level {
        match self {
            Self::Auto => controller.level(),
            Self::Manual(level) => level,
        }
    }

    /// The encodings the session's next `SetEncodings` carries.
    pub fn encodings(self, controller: &Controller) -> rfb::Encodings {
        self.level(controller).encodings()
    }
}

/// R9's adaptive quality: the measured throughput and the level it picks.
#[derive(Debug, Clone)]
pub struct Controller {
    level: Level,
    throughput: Option<f64>,
    window: Duration,
    window_bytes: u64,
    below: u8,
    above: u8,
    since_switch: Duration,
}

impl Default for Controller {
    fn default() -> Self {
        Self::new()
    }
}

impl Controller {
    /// A controller starting at the middle level of R9's ladder: nothing is known about the link
    /// until the first update is measured.
    pub fn new() -> Self {
        Self::with_level(Level::Medium)
    }

    /// A controller starting at `level`.
    pub fn with_level(level: Level) -> Self {
        Self {
            level,
            throughput: None,
            window: Duration::ZERO,
            window_bytes: 0,
            below: 0,
            above: 0,
            since_switch: Duration::ZERO,
        }
    }

    /// The level in force.
    pub fn level(&self) -> Level {
        self.level
    }

    /// The smoothed throughput in bytes per second; `None` until an update was measured.
    pub fn throughput(&self) -> Option<f64> {
        self.throughput
    }

    /// One update's read: `bytes` over `elapsed`, counted only for updates of at least
    /// [`MIN_MEASURED`] bytes so a small update's time is not mistaken for a slow link.
    pub fn measure(&mut self, bytes: u64, elapsed: Duration) {
        // Every byte counts towards the window, so a window with only small updates is not taken
        // for an idle one; only a real picture's time says anything about the link.
        self.window_bytes = self.window_bytes.saturating_add(bytes);
        if bytes < MIN_MEASURED {
            return;
        }
        let seconds = elapsed.as_secs_f64();
        if !seconds.is_finite() || seconds <= 0.0 {
            return;
        }
        let rate = bytes as f64 / seconds;
        if !rate.is_finite() || rate < 0.0 {
            return;
        }
        self.throughput = Some(match self.throughput {
            Some(smoothed) => smoothed + SMOOTHING * (rate - smoothed),
            None => rate,
        });
    }

    /// Advances the window clock by `elapsed` and answers the level the controller switched to
    /// when it did (see the hysteresis in the module docs).
    pub fn advance(&mut self, elapsed: Duration) -> Option<Level> {
        self.since_switch = self.since_switch.saturating_add(elapsed);
        self.window = self.window.saturating_add(elapsed);
        if self.window < WINDOW {
            return None;
        }
        self.window = Duration::ZERO;
        // An idle window says nothing about the link: it neither drops the level nor raises it, and
        // it is not held against the windows that do say something.
        let measured = std::mem::take(&mut self.window_bytes);
        if measured == 0 {
            return None;
        }
        let rate = self.throughput?;

        let (floor, ceiling) = self.level.band();
        if rate < floor as f64 {
            self.below = self.below.saturating_add(1);
            self.above = 0;
        } else if ceiling.is_some_and(|ceiling| rate >= ceiling as f64 * RISE_MARGIN) {
            self.above = self.above.saturating_add(1);
            self.below = 0;
        } else {
            self.below = 0;
            self.above = 0;
        }

        // R9's hysteresis: two slow windows drop one step, three fast ones raise it, and never
        // less than six seconds between two switches.
        if self.since_switch < MIN_SWITCH {
            return None;
        }
        let next = if self.below >= BELOW_WINDOWS {
            self.level.lower()
        } else if self.above >= ABOVE_WINDOWS {
            self.level.higher()
        } else {
            None
        }?;
        self.level = next;
        self.below = 0;
        self.above = 0;
        self.since_switch = Duration::ZERO;
        Some(next)
    }
}

/// The bounding boxes the server painted with a lossy encoding, which R9 refreshes losslessly once
/// the desktop is quiet.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Lossy {
    rects: Vec<Rect>,
}

impl Lossy {
    /// Tracks `rect` as lossy. One already covered by a tracked box, or inside one, adds nothing;
    /// past [`MAX_TRACKED`] boxes the tracked ones collapse into their bounding box, so a server
    /// that keeps sending small JPEGs costs no more memory than the framebuffer.
    pub fn add(&mut self, rect: Rect) {
        if rect.is_empty() || self.rects.iter().any(|tracked| tracked.contains(&rect)) {
            return;
        }
        // A box already tracked inside this one is no longer the whole story: the new one replaces
        // the smaller, which the bigger covers.
        self.rects.retain(|tracked| !rect.contains(tracked));
        self.rects.push(rect);
        if self.rects.len() > MAX_TRACKED {
            let merged = coalesced(&self.rects);
            self.rects = if merged.len() > MAX_TRACKED {
                frames::bounding_box(&merged).into_iter().collect()
            } else {
                merged
            };
        }
    }

    /// A lossless rectangle was applied: any tracked box it wholly covers is no longer lossy.
    pub fn cover(&mut self, rect: Rect) {
        if rect.is_empty() {
            return;
        }
        self.rects.retain(|tracked| !rect.contains(tracked));
    }

    /// Takes the tracked boxes, emptying the tracker.
    pub fn take(&mut self) -> Vec<Rect> {
        std::mem::take(&mut self.rects)
    }

    /// Whether nothing is tracked.
    pub fn is_empty(&self) -> bool {
        self.rects.is_empty()
    }

    /// How many boxes are tracked (tests).
    #[cfg(test)]
    pub fn count(&self) -> usize {
        self.rects.len()
    }
}

/// The boxes `frames::coalesce` merges: the damage helper RDP's legacy path uses.
fn coalesced(rects: &[Rect]) -> Vec<Rect> {
    frames::coalesce(rects)
}
