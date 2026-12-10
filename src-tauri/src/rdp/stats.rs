//! R13: what the status HUD shows of the session's own side (PRD slice 14).
//!
//! The HUD is drawn by the tab, which measures what only it can (presented frames per second, its
//! decoder's time, whether the GPU decodes). What the session knows is recorded here, behind one
//! lock, and read by the `rdp_stats` command:
//!
//! - the EGFX **capability version** the server confirmed (`CapabilitySet`), named as the wire
//!   version: `8`, `8.1`, `10`, `10.1`…`10.7`;
//! - the **codec** that drew the last update (`Codec`), including `legacy` for the bitmap updates of
//!   a server without EGFX;
//! - the **round-trip time** of a frame, from the session's stamp on its `END_FRAME` to the tab's
//!   acknowledgement of it (Path A, P4): one clock measures both ends (§7);
//! - the **decode time** of one graphics message, on the paths and codecs Rust decodes (Path B, and
//!   Path A's ClearCodec, Planar, RemoteFX Progressive and uncompressed updates), smoothed over the
//!   last messages so a single slow one does not make the HUD flicker.
//!
//! Nothing here names a host, a user, a path or a byte of content: it is the session's own shape,
//! which is what the HUD shows and what a diagnostic log may carry.

use std::sync::Mutex;
use std::time::Duration;

use ironrdp_egfx::pdu::{CapabilitySet, Codec1Type};

/// How much of a new decode time the smoothed one takes: one message in five, so the HUD follows a
/// change within a second at 30 fps without jumping on every outlier.
const DECODE_WEIGHT: f64 = 0.2;

/// The codec that drew the last update, as the HUD names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
// The variants are the protocol's own codec names (MS-RDPEGFX `Codec1Type`); renaming them would
// make the wire and the HUD disagree.
#[allow(
    clippy::enum_variant_names,
    reason = "the variants are the protocol's codec names"
)]
pub enum Codec {
    /// H.264 4:2:0, decoded by the tab's WebCodecs on Path A.
    Avc420,
    /// H.264 4:4:4 (both views), which only Path B can take.
    Avc444,
    ClearCodec,
    Planar,
    /// RemoteFX (Progressive and the CAVIDEO form).
    RemoteFx,
    /// The Alpha codec's pixels, after the opacity was applied.
    Alpha,
    Uncompressed,
    /// Legacy bitmap updates: a server without EGFX (Path B's fallback, R7).
    Legacy,
}

impl Codec {
    /// The codec of an EGFX update.
    pub fn of(codec: Codec1Type) -> Self {
        match codec {
            Codec1Type::Avc420 => Self::Avc420,
            Codec1Type::Avc444 | Codec1Type::Avc444v2 => Self::Avc444,
            Codec1Type::ClearCodec => Self::ClearCodec,
            Codec1Type::Planar => Self::Planar,
            Codec1Type::RemoteFx => Self::RemoteFx,
            Codec1Type::Alpha => Self::Alpha,
            Codec1Type::Uncompressed => Self::Uncompressed,
        }
    }

    /// The token the HUD shows (a fixed code the tab translates, never a wire value).
    pub fn token(self) -> &'static str {
        match self {
            Self::Avc420 => "avc420",
            Self::Avc444 => "avc444",
            Self::ClearCodec => "clearCodec",
            Self::Planar => "planar",
            Self::RemoteFx => "remoteFx",
            Self::Alpha => "alpha",
            Self::Uncompressed => "uncompressed",
            Self::Legacy => "legacy",
        }
    }
}

/// The EGFX version of a confirmed capability set, as MS-RDPEGFX numbers it.
pub fn capability_version(set: &CapabilitySet) -> &'static str {
    match set {
        CapabilitySet::V8 { .. } => "8",
        CapabilitySet::V8_1 { .. } => "8.1",
        CapabilitySet::V10 { .. } => "10",
        CapabilitySet::V10_1 => "10.1",
        CapabilitySet::V10_2 { .. } => "10.2",
        CapabilitySet::V10_3 { .. } => "10.3",
        CapabilitySet::V10_4 { .. } => "10.4",
        CapabilitySet::V10_5 { .. } => "10.5",
        // The alternate V10.6 value some peers write: the same version to a user.
        CapabilitySet::V10_6 { .. } | CapabilitySet::V10_6Err { .. } => "10.6",
        CapabilitySet::V10_7 { .. } => "10.7",
    }
}

/// What a session recorded for the HUD; every field is absent until something measured it.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Inner {
    capability: Option<&'static str>,
    codec: Option<Codec>,
    round_trip_ns: Option<u64>,
    decode_ns: Option<f64>,
}

/// A session's HUD values (see the module docs). Shared by the session loop, the graphics thread
/// and the `rdp_stats` command; every update is one field, so the lock is held for nanoseconds.
#[derive(Debug, Default)]
pub struct Stats {
    inner: Mutex<Inner>,
}

/// What `rdp_stats` answers: the session's own measurements, in the units the HUD shows.
#[derive(Debug, Clone, Copy, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsView {
    /// The EGFX version the server confirmed (`8`, `8.1`, `10`…), absent before it did.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capability_version: Option<&'static str>,
    /// The codec of the last update (`avc420`, `clearCodec`, …, `legacy`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codec: Option<&'static str>,
    /// The last frame's round trip (stamp → acknowledgement), in milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub round_trip_ms: Option<f64>,
    /// Rust's smoothed decode time for one graphics message, in milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decode_ms: Option<f64>,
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

    /// The EGFX capability set the server confirmed (R7's acceptance criterion).
    pub fn capability(&self, set: &CapabilitySet) {
        self.lock().capability = Some(capability_version(set));
        crate::diaglog::info(&format!(
            "rdp: graphics capabilities confirmed (V{})",
            capability_version(set)
        ));
    }

    /// The codec of the update just drawn.
    pub fn codec(&self, codec: Codec) {
        self.lock().codec = Some(codec);
    }

    /// A frame was acknowledged `latency` after its `END_FRAME` was stamped (P4, §7).
    pub fn round_trip(&self, latency: Duration) {
        self.lock().round_trip_ns = Some(u64::try_from(latency.as_nanos()).unwrap_or(u64::MAX));
    }

    /// One graphics message was decoded in `elapsed`, smoothed into the time the HUD shows.
    pub fn decode(&self, elapsed: Duration) {
        let nanos = elapsed.as_secs_f64() * 1e9;
        if !nanos.is_finite() || nanos < 0.0 {
            return;
        }
        let mut inner = self.lock();
        inner.decode_ns = Some(match inner.decode_ns {
            Some(smoothed) => smoothed + DECODE_WEIGHT * (nanos - smoothed),
            None => nanos,
        });
    }

    /// What the HUD shows now.
    pub fn view(&self) -> StatsView {
        let inner = *self.lock();
        StatsView {
            capability_version: inner.capability,
            codec: inner.codec.map(Codec::token),
            round_trip_ms: inner.round_trip_ns.map(nanos_to_ms),
            decode_ms: inner.decode_ns.map(|nanos| nanos_to_ms(nanos as u64)),
        }
    }
}

/// Nanoseconds as milliseconds with one decimal: what a HUD can usefully show.
fn nanos_to_ms(nanos: u64) -> f64 {
    (nanos as f64 / 1e6 * 10.0).round() / 10.0
}
