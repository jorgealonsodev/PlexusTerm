//! P4: EGFX frame acknowledgements paced by presentation (PRD slice 12).
//!
//! On Path A the tab holds the H.264 pixels, so it is the one that knows when a frame reached the
//! screen. `EndFrame` therefore no longer acknowledges anything in Rust ([`super::path_a`]); the
//! frame ids go back to the session loop ([`super::graphics::GfxReply::Frames`]), wait here, and
//! are acknowledged when the tab reports the frame **closed** ([`super::input::Control::Ack`]):
//! presented, or replaced by a newer frame before it was shown. Frames the transport itself
//! dropped or collapsed are acknowledged the same way ([`super::transport::Next::Ack`]), so the
//! server's window never stalls while the tab is behind or hidden (P6: a hidden pane keeps
//! acknowledging, it just stops painting).
//!
//! `queue_depth` reports the frames waiting to be presented, as P4 requires. The stamp Rust put
//! on the `END_FRAME` message comes back in the acknowledgement, so the latency of one frame from
//! the session's clock to its presentation is measured with one clock (§7).
//!
//! P4's other half is the tab's: a tab whose decoder queue is deeper than two holds its
//! acknowledgements back, which is what slows the server down (`pathACompositor.ts`).

use std::collections::{BTreeSet, VecDeque};
use std::time::Duration;

use ironrdp_egfx::pdu::{FrameAcknowledgePdu, QueueDepth};

/// The frames that may wait for their acknowledgement. A tab acknowledges every frame it closed,
/// and the transport acknowledges every one it dropped, so this is only a guard against a tab that
/// stopped doing either: past it the oldest wait is acknowledged here rather than grown without
/// bound, so an id the server waits for is never simply forgotten.
pub const MAX_PENDING: usize = 4096;

/// Path A's acknowledgements (see the module docs).
#[derive(Debug, Default)]
pub struct Acks {
    /// The graphics dynamic channel the acknowledgements go on, once the thread reported one.
    channel: Option<u32>,
    /// The frames waiting to be acknowledged, oldest first.
    pending: VecDeque<u32>,
    /// The newest frame the graphics thread reported: frame ids grow, so an earlier one is a
    /// duplicate report and never a frame closed before it was known.
    newest: Option<u32>,
    /// Frames the tab (or the transport) closed before the session loop knew them: the two paths
    /// that report a frame are separate, so the report can arrive first. They are acknowledged as
    /// soon as the frame is known ([`Self::frames`]).
    early: BTreeSet<u32>,
    /// The frames this session finished (the `totalFramesDecoded` the server is told).
    total_decoded: u32,
    /// The last presented frame's latency, from the session's stamp to its acknowledgement (§7).
    pub last_latency: Option<Duration>,
}

impl Acks {
    /// Frames `frames` were finished by the graphics thread on channel `channel_id`; they wait for
    /// the tab to close them. A frame already reported closed (see [`Self::acknowledge`]) is
    /// acknowledged now, in the order its frame id has, and so is a frame the bound pushed out of
    /// the waits ([`MAX_PENDING`]): the server's window keeps moving however far behind the tab is.
    pub fn frames(&mut self, channel_id: u32, frames: &[u32]) -> Vec<FrameAcknowledgePdu> {
        self.channel = Some(channel_id);
        let mut now = Vec::new();
        for frame_id in frames {
            self.total_decoded = self.total_decoded.wrapping_add(1);
            self.newest = Some(*frame_id);
            if self.early.remove(frame_id) {
                now.push(*frame_id);
                continue;
            }
            self.pending.push_back(*frame_id);
            if self.pending.len() > MAX_PENDING {
                // Evicted, not forgotten: the tab is not acknowledging, and this frame may be one
                // the server is still waiting for.
                if let Some(evicted) = self.pending.pop_front() {
                    now.push(evicted);
                }
            }
        }
        // After every frame of this batch is known, so `queue_depth` counts them all.
        now.into_iter()
            .map(|frame_id| FrameAcknowledgePdu {
                queue_depth: self.queue_depth(),
                frame_id,
                total_frames_decoded: self.total_decoded,
            })
            .collect()
    }

    /// The graphics channel to write an acknowledgement on, once it is known.
    pub fn channel(&self) -> Option<u32> {
        self.channel
    }

    /// The acknowledgement of frame `frame_id`, when it was waiting: `ts_ns` is the stamp its
    /// `END_FRAME` carried (absent when the transport dropped the frame and the session
    /// acknowledges it itself), `now_ns` the session clock.
    ///
    /// A frame newer than every one reported so far was closed before this session loop knew it —
    /// the transport's own acknowledgement and the graphics thread's report travel separately —
    /// so it is remembered and acknowledged when its report arrives. A frame older than that is a
    /// second report of one already acknowledged, and nothing is sent.
    pub fn acknowledge(
        &mut self,
        frame_id: u32,
        ts_ns: Option<u64>,
        now_ns: u64,
    ) -> Option<FrameAcknowledgePdu> {
        let at = self.pending.iter().position(|id| *id == frame_id)?;
        self.pending.remove(at);
        // A stamp from the future (a clock that went backwards) is no measurement.
        self.last_latency = ts_ns
            .filter(|ts| *ts <= now_ns)
            .map(|ts| Duration::from_nanos(now_ns - ts));
        Some(FrameAcknowledgePdu {
            queue_depth: self.queue_depth(),
            frame_id,
            total_frames_decoded: self.total_decoded,
        })
    }

    /// P4: a frame was closed before it was known (see [`Self::acknowledge`]). True when it was
    /// remembered, false when it is a second report of an older frame. Bounded like the waits: an
    /// id that never arrives is dropped past [`MAX_PENDING`], and if it does arrive it is
    /// acknowledged when the bound evicts it ([`Self::frames`]).
    pub fn closed_early(&mut self, frame_id: u32) -> bool {
        if self.newest.is_some_and(|newest| frame_id <= newest) {
            return false;
        }
        // Bounded like the waits: a frame id that never arrives cannot grow this without end.
        if self.early.len() >= MAX_PENDING {
            self.early.pop_first();
        }
        self.early.insert(frame_id)
    }

    /// The frames waiting to be presented, as the server is told (P4).
    pub fn queue_depth(&self) -> QueueDepth {
        match u32::try_from(self.pending.len()).unwrap_or(u32::MAX) {
            0 => QueueDepth::Unavailable,
            waiting => QueueDepth::AvailableBytes(waiting),
        }
    }

    /// The frames waiting for their acknowledgement (tests).
    #[cfg(test)]
    pub fn pending(&self) -> usize {
        self.pending.len()
    }

    /// The frames closed before they were known, still waiting for their report (tests).
    #[cfg(test)]
    pub fn early(&self) -> usize {
        self.early.len()
    }
}
