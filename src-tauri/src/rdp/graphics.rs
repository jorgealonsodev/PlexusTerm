//! Path B rendering (PRD slice 8, R7, P5, P7): the desktop is decoded in Rust and sent to the tab
//! as BGRA rectangles ([`super::frames`]) through [`super::transport`].
//!
//! # EGFX on its own thread (P5)
//!
//! IronRDP's [`GraphicsPipelineClient`] decodes the graphics pipeline (RemoteFX Progressive,
//! ClearCodec, Planar, uncompressed, solid fills, surface copies and the bitmap cache) and
//! composites it onto the graphics output. It runs on a thread of its own ([`Pipeline::spawn`]),
//! so a slow decode never holds up the session's other channels: the session registers a
//! [`GfxForwarder`] on the dynamic channel instead, which only hands each message to that thread.
//! The thread's replies (capabilities, the frames it finished) come back to the session loop,
//! which encodes them for the channel and writes them (`ironrdp-session`'s
//! `composite_graphics_pipeline` describes this pattern). Path B acknowledges every frame at
//! `EndFrame`, as `GraphicsPipelineClient` does; Path A's acknowledgements are paced by what the
//! tab presents ([`super::pacing`], slice 12).
//!
//! # H.264 only with a verified decoder (S19a)
//!
//! OpenH264 is Cisco's prebuilt binary, downloaded with the user's consent into the app's data
//! folder and verified before it is loaded ([`super::openh264`]); nothing is bundled or built from
//! source (PRD §12). When that library loads, the pipeline gets it
//! ([`ironrdp_egfx::client::GraphicsPipelineClient`] takes an
//! [`ironrdp_egfx::decode::H264Decoder`]) and every capability set advertised enables AVC
//! ([`advertised_capabilities`] with `true`). When it is absent or fails to load, the sets say AVC
//! is disabled (`false`), so the server uses the other codecs and the session always draws.
//!
//! # Path A (slice 10)
//!
//! A session whose tab reported that WebCodecs decodes H.264 ([`video_path`]) runs
//! [`super::path_a`] on this thread instead ([`run_a`]): it advertises AVC420 and forwards the
//! bitstream to the tab. Until the tab's decoder exists (slice 11) the tab never reports it, so
//! every session takes Path B.
//!
//! # Limits (PRD §9)
//!
//! A surface or graphics output larger than [`MAX_SIDE`] on a side, a pipeline error, or more than
//! [`MAX_QUEUED_BYTES`] waiting for the graphics thread ends the session with the graphics error
//! ([`GfxReply::Failed`]), logged by its kind only ([`GraphicsFailure`]); nothing panics. IronRDP's
//! compositor bounds the pixels held by all surfaces and cache slots together to 256 MiB.
//! Rectangles outside the output are dropped by [`super::frames`], and a message reserves at most
//! its surface's pixels plus one header per rectangle ([`super::frames::RectsMessage::new`]).
//!
//! # Legacy graphics
//!
//! Servers without EGFX send bitmap updates, which `ActiveStage` decodes into the session's image;
//! [`legacy_frame`] turns one update's damage into one message, clipped to the image and then
//! coalesced.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use ironrdp_dvc::{DvcClientProcessor, DvcMessage, DvcProcessor};
use ironrdp_egfx::client::{
    BitmapUpdate, GraphicsPipelineClient, GraphicsPipelineHandler, Surface,
};
use ironrdp_egfx::decode::H264Decoder;
use ironrdp_egfx::pdu::{
    CapabilitiesV8Flags, CapabilitiesV10Flags, CapabilitiesV81Flags, CapabilitiesV103Flags,
    CapabilitiesV104Flags, CapabilitiesV107Flags, CapabilitySet,
};
use ironrdp_graphics::image_processing::PixelFormat;
use ironrdp_pdu::PduResult;
use ironrdp_pdu::geometry::{ExclusiveRectangle, InclusiveRectangle};
use ironrdp_session::image::DecodedImage;
use tokio::sync::mpsc::{
    UnboundedReceiver, UnboundedSender, WeakUnboundedSender, unbounded_channel,
};

use super::frames::{self, MAX_SIDE, PixelOrder, Rect, RectsMessage};
use super::path_a::{PathA, Processed};
use super::session::RdpError;
use super::stats::{Codec, Stats};
use super::transport::FrameSink;

/// The session's monotonic clock, which stamps every frame message (`ts_ns`, P1).
#[derive(Debug, Clone, Copy)]
pub struct Clock(Instant);

impl Clock {
    pub fn start() -> Self {
        Self(Instant::now())
    }

    /// Nanoseconds since the session started.
    pub fn now_ns(&self) -> u64 {
        u64::try_from(self.0.elapsed().as_nanos()).unwrap_or(u64::MAX)
    }
}

/// What the session hands the graphics thread: the dynamic channel's lifecycle and its data.
#[derive(Debug)]
pub enum GfxInput {
    Start(u32),
    Data(u32, Vec<u8>),
    Close(u32),
}

/// What the graphics thread hands back to the session loop.
pub enum GfxReply {
    /// Messages to write on the graphics channel `channel_id`.
    Send {
        channel_id: u32,
        messages: Vec<DvcMessage>,
    },
    /// Path A: the frames `frames` ended (on channel `channel_id`), waiting for the tab to close
    /// them: the session acknowledges each one when it does ([`super::pacing`], P4).
    Frames { channel_id: u32, frames: Vec<u32> },
    /// The pipeline failed or a limit was crossed: the session ends with this error.
    Failed(RdpError),
    /// A `ResetGraphics` gave the output this size (within §9): input and redraws cover it.
    Resized { width: u16, height: u16 },
}

/// The dynamic channel processor the session registers for EGFX: it forwards every message to the
/// graphics thread and answers nothing itself (P5). The data waiting for the thread is bounded by
/// a byte budget ([`MAX_QUEUED_BYTES`]); past it, the data is dropped and the session ends with
/// the graphics error, sent on the reply channel (unbounded, so this never blocks).
pub struct GfxForwarder {
    input: mpsc::Sender<GfxInput>,
    /// The bytes forwarded and not processed yet; the graphics thread decrements it.
    queued: Arc<AtomicUsize>,
    budget: usize,
    replies: WeakUnboundedSender<GfxReply>,
    /// The budget was exceeded: the session is ending, and nothing more is forwarded.
    over_budget: bool,
}

impl GfxForwarder {
    fn forward(&self, message: GfxInput) -> PduResult<Vec<DvcMessage>> {
        self.input
            .send(message)
            .map_err(|_| ironrdp_pdu::pdu_other_err!("the graphics thread has ended"))?;
        Ok(Vec::new())
    }

    /// Forwards `payload` if it fits the budget; otherwise ends the session (once) and drops it.
    fn forward_data(&mut self, channel_id: u32, payload: &[u8]) -> PduResult<Vec<DvcMessage>> {
        if self.over_budget {
            return Ok(Vec::new());
        }
        let len = payload.len();
        let before = self.queued.fetch_add(len, Ordering::AcqRel);
        if before
            .checked_add(len)
            .is_none_or(|total| total > self.budget)
        {
            self.queued.fetch_sub(len, Ordering::AcqRel);
            self.over_budget = true;
            let Some(replies) = self.replies.upgrade() else {
                return Err(ironrdp_pdu::pdu_other_err!("the graphics thread has ended"));
            };
            let _ = replies.send(GfxReply::Failed(fail(GraphicsFailure::Queue)));
            return Ok(Vec::new());
        }
        self.forward(GfxInput::Data(channel_id, payload.to_vec()))
            .inspect_err(|_| {
                self.queued.fetch_sub(len, Ordering::AcqRel);
            })
    }
}

impl ironrdp_pdu::AsAny for GfxForwarder {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
        self
    }
}

impl DvcProcessor for GfxForwarder {
    fn channel_name(&self) -> &str {
        ironrdp_egfx::CHANNEL_NAME
    }

    fn start(&mut self, channel_id: u32) -> PduResult<Vec<DvcMessage>> {
        self.forward(GfxInput::Start(channel_id))
    }

    fn process(&mut self, channel_id: u32, payload: &[u8]) -> PduResult<Vec<DvcMessage>> {
        self.forward_data(channel_id, payload)
    }

    fn close(&mut self, channel_id: u32) {
        let _ = self.input.send(GfxInput::Close(channel_id));
    }
}

impl DvcClientProcessor for GfxForwarder {}

/// The capability sets this client advertises: every version IronRDP knows, newest first, then V8.1
/// and V8. Version 10.1 is left out because it has no flags and always implies AVC444, and because
/// it has no small cache, which the session's cache budget (and Path A's ledger) assume.
///
/// `has_h264` is whether the verified OpenH264 library loaded ([`super::openh264::try_load_decoder`]).
/// With it, the V10 versions leave `AVC_DISABLED` out (AVC444 and AVC420) and V8.1 sets
/// `AVC420_ENABLED`; without it every version says AVC is disabled, so the server uses the other
/// codecs and the session always draws.
pub fn advertised_capabilities(has_h264: bool) -> Vec<CapabilitySet> {
    if !has_h264 {
        vec![
            CapabilitySet::V10_7 {
                flags: CapabilitiesV107Flags::SMALL_CACHE | CapabilitiesV107Flags::AVC_DISABLED,
            },
            CapabilitySet::V10_6 {
                flags: CapabilitiesV104Flags::SMALL_CACHE | CapabilitiesV104Flags::AVC_DISABLED,
            },
            CapabilitySet::V10_5 {
                flags: CapabilitiesV104Flags::SMALL_CACHE | CapabilitiesV104Flags::AVC_DISABLED,
            },
            CapabilitySet::V10_4 {
                flags: CapabilitiesV104Flags::SMALL_CACHE | CapabilitiesV104Flags::AVC_DISABLED,
            },
            CapabilitySet::V10_3 {
                flags: CapabilitiesV103Flags::AVC_DISABLED,
            },
            CapabilitySet::V10_2 {
                flags: CapabilitiesV10Flags::SMALL_CACHE | CapabilitiesV10Flags::AVC_DISABLED,
            },
            CapabilitySet::V10 {
                flags: CapabilitiesV10Flags::SMALL_CACHE | CapabilitiesV10Flags::AVC_DISABLED,
            },
            CapabilitySet::V8_1 {
                flags: CapabilitiesV81Flags::SMALL_CACHE,
            },
            CapabilitySet::V8 {
                flags: CapabilitiesV8Flags::SMALL_CACHE,
            },
        ]
    } else {
        vec![
            CapabilitySet::V10_7 {
                flags: CapabilitiesV107Flags::SMALL_CACHE,
            },
            CapabilitySet::V10_6 {
                flags: CapabilitiesV104Flags::SMALL_CACHE,
            },
            CapabilitySet::V10_5 {
                flags: CapabilitiesV104Flags::SMALL_CACHE,
            },
            CapabilitySet::V10_4 {
                flags: CapabilitiesV104Flags::SMALL_CACHE,
            },
            CapabilitySet::V10_3 {
                flags: CapabilitiesV103Flags::empty(),
            },
            CapabilitySet::V10_2 {
                flags: CapabilitiesV10Flags::SMALL_CACHE,
            },
            CapabilitySet::V10 {
                flags: CapabilitiesV10Flags::SMALL_CACHE,
            },
            CapabilitySet::V8_1 {
                flags: CapabilitiesV81Flags::AVC420_ENABLED | CapabilitiesV81Flags::SMALL_CACHE,
            },
            CapabilitySet::V8 {
                flags: CapabilitiesV8Flags::SMALL_CACHE,
            },
        ]
    }
}

/// Why the graphics ended the session. Only this kind is logged ([`GraphicsFailure::log_line`]):
/// never pixels, addresses or credentials (PRD §9 diagnostics).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GraphicsFailure {
    /// The EGFX pipeline could not decode what the server sent.
    Decoder,
    /// A surface over [`MAX_SIDE`] on a side.
    Surface,
    /// A graphics output over [`MAX_SIDE`] on a side.
    Output,
    /// More than [`MAX_QUEUED_BYTES`] waiting for the graphics thread.
    Queue,
    /// A legacy (fast-path) picture could not be decoded.
    Legacy,
    /// The graphics thread could not be started.
    Thread,
    /// A reply of the graphics thread could not be encoded for the channel.
    Reply,
    /// Path A met what it cannot hand to the tab (AVC444, RemoteFX, the Alpha codec, a scaled
    /// output, a capability set it did not advertise): the tab connects again on Path B (PRD
    /// §8.1).
    PathA,
    /// Path A could not decode what the server sent (PRD §8.1: Path B, whose decoder is
    /// IronRDP's, is tried instead).
    PathADecoder,
    /// Path A got an update for a surface that does not exist.
    PathAUnknownSurface,
    /// Path A dropped frames and the server offers no way to send the picture again (neither
    /// Refresh Rect nor Suppress Output), or a surface never got the IDR it needs within its
    /// second timeout ([`super::transport::IDR_TIMEOUT`]): H.264 would never resume.
    PathAKeyFrame,
    /// Path A's queue to the tab held more kept operations than its cap
    /// ([`super::transport::KEPT_CAP`]) while the tab was behind.
    PathABacklog,
}

impl GraphicsFailure {
    fn as_str(self) -> &'static str {
        match self {
            Self::Decoder => "decoder error",
            Self::Surface => "surface over 8192 pixels",
            Self::Output => "output over 8192 pixels",
            Self::Queue => "queue over 64 MiB",
            Self::Legacy => "legacy decoder error",
            Self::Thread => "thread not started",
            Self::Reply => "reply not encodable",
            Self::PathA => "not supported on path A",
            Self::PathADecoder => "decoder error on path A",
            Self::PathAUnknownSurface => "update to an unknown surface on path A",
            Self::PathAKeyFrame => "frames dropped on path A and no key frame could be had",
            Self::PathABacklog => "kept operations over 64 KiB on path A",
        }
    }

    /// The diagnostic log's line for this failure.
    pub fn log_line(self) -> String {
        format!("rdp: graphics failed ({})", self.as_str())
    }

    /// The error the session ends with: the tab shows the graphics text for every kind, except
    /// a Path A failure (stage `pathA`), on which the tab connects again on Path B.
    pub fn error(self) -> RdpError {
        let stage = match self {
            Self::PathA
            | Self::PathADecoder
            | Self::PathAUnknownSurface
            | Self::PathAKeyFrame
            | Self::PathABacklog => "pathA",
            _ => "graphics",
        };
        RdpError::Protocol {
            stage: stage.to_string(),
        }
    }
}

/// Logs `kind` and returns the error the session ends with.
pub fn fail(kind: GraphicsFailure) -> RdpError {
    // S21: every failure that ends a session is an error entry, by kind only.
    crate::diaglog::error(&kind.log_line());
    kind.error()
}

/// What the pipeline's handler noticed that ends the session (a limit crossed).
type Violation = Arc<Mutex<Option<GraphicsFailure>>>;

/// The handler of the pipeline: the capabilities above, the §9 size limits, and what the status
/// HUD shows of the session (R13).
struct OutputHandler {
    violation: Violation,
    stats: Arc<Stats>,
    /// A verified OpenH264 loaded for this pipeline: AVC is advertised (S19a).
    has_h264: bool,
}

impl OutputHandler {
    fn refuse(&self, what: GraphicsFailure) {
        let mut violation = self.violation.lock().unwrap_or_else(|err| err.into_inner());
        violation.get_or_insert(what);
    }
}

impl GraphicsPipelineHandler for OutputHandler {
    fn capabilities(&self) -> Vec<CapabilitySet> {
        advertised_capabilities(self.has_h264)
    }

    /// R7's acceptance criterion: the version the server confirmed is what the HUD shows.
    fn on_capabilities_confirmed(&mut self, caps: &CapabilitySet) {
        self.stats.capability(caps);
    }

    /// R13: the codec of the update that drew (after RemoteFX Progressive's tiles, `Uncompressed`,
    /// as the pipeline reports them).
    fn on_bitmap_updated(&mut self, update: &BitmapUpdate) {
        self.stats.codec(Codec::of(update.codec_id));
    }

    fn on_reset_graphics(&mut self, width: u32, height: u32) {
        if width > u32::from(MAX_SIDE) || height > u32::from(MAX_SIDE) {
            self.refuse(GraphicsFailure::Output);
        }
    }

    fn on_surface_created(&mut self, surface: &Surface) {
        if surface.width > MAX_SIDE || surface.height > MAX_SIDE {
            self.refuse(GraphicsFailure::Surface);
        }
    }
}

/// What the session loop draws with: where frames go, the graphics thread's replies (none until it
/// runs, and none once it ended) and the clock that stamps frames.
pub struct Graphics {
    pub sink: Arc<dyn FrameSink>,
    pub replies: Option<UnboundedReceiver<GfxReply>>,
    pub clock: Clock,
    /// What the status HUD shows of the session (R13).
    pub stats: Arc<Stats>,
}

impl Graphics {
    /// No tab to draw in and no graphics thread (tests).
    #[cfg(test)]
    pub fn discard() -> Self {
        Self {
            sink: Arc::new(super::transport::Discard),
            replies: None,
            clock: Clock::start(),
            stats: Arc::new(Stats::new()),
        }
    }
}

/// The receiving end of the forwarder, until the session starts its thread.
pub struct Pipeline {
    input: mpsc::Receiver<GfxInput>,
    /// The bytes forwarded and not processed yet, which the thread gives back.
    queued: Arc<AtomicUsize>,
    replies: UnboundedSender<GfxReply>,
    receiver: UnboundedReceiver<GfxReply>,
    path: VideoPath,
    /// Where a verified OpenH264 library would be, when the session had one to offer Path B
    /// ([`super::openh264::try_load_decoder`], S19a).
    decoder_dir: Option<PathBuf>,
    /// What the status HUD shows of the session (R13), shared with the thread.
    stats: Arc<Stats>,
}

/// The graphics channel's data the forwarder may hand the graphics thread before the thread has
/// processed it. Past it, the session ends with the graphics error ([`GraphicsFailure::Queue`]):
/// the forwarder never blocks the session loop (P5) and never queues without bound.
pub const MAX_QUEUED_BYTES: usize = 64 * 1024 * 1024;

/// Which delivery path a session's graphics pipeline takes (PRD §8.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VideoPath {
    /// The tab decodes H.264 on the GPU (WebCodecs); Rust forwards the bitstream
    /// ([`super::path_a`]).
    A,
    /// Rust decodes everything and sends rectangles (IronRDP's `GraphicsPipelineClient`).
    B,
}

/// The path of a new session (PRD §8.1): A exactly when the tab reported that WebCodecs decodes
/// H.264 (`VideoDecoder.isConfigSupported`), else B. A session that started on A and fails on it
/// ends with the `pathA` error ([`GraphicsFailure::PathA`]); the tab then connects again
/// without the flag, so B is used. Software decoding over budget (16 ms p95) is measured by the
/// tab, which does the same.
pub fn video_path(web_codecs_h264: bool) -> VideoPath {
    if web_codecs_h264 {
        VideoPath::A
    } else {
        VideoPath::B
    }
}

/// A forwarder to register on the dynamic channel, and the pipeline it feeds (Path B, tests).
#[cfg(test)]
pub fn channel() -> (GfxForwarder, Pipeline) {
    with_budget(MAX_QUEUED_BYTES, VideoPath::B, None)
}

/// [`channel`] for the session's path, and where its verified OpenH264 library is (S19a: `None`
/// when the session has none to offer, which keeps AVC disabled).
pub fn channel_for(path: VideoPath, decoder_dir: Option<PathBuf>) -> (GfxForwarder, Pipeline) {
    with_budget(MAX_QUEUED_BYTES, path, decoder_dir)
}

/// [`channel`] with another byte budget (tests).
#[cfg(test)]
pub fn channel_with_budget(budget: usize) -> (GfxForwarder, Pipeline) {
    with_budget(budget, VideoPath::B, None)
}

fn with_budget(
    budget: usize,
    path: VideoPath,
    decoder_dir: Option<PathBuf>,
) -> (GfxForwarder, Pipeline) {
    let (tx, rx) = mpsc::channel();
    let (replies, receiver) = unbounded_channel();
    let queued = Arc::new(AtomicUsize::new(0));
    (
        GfxForwarder {
            input: tx,
            queued: queued.clone(),
            budget,
            // Weak: the reply channel still closes when the graphics thread ends.
            replies: replies.downgrade(),
            over_budget: false,
        },
        Pipeline {
            input: rx,
            queued,
            replies,
            receiver,
            path,
            decoder_dir,
            stats: Arc::new(Stats::new()),
        },
    )
}

impl Pipeline {
    /// The delivery path this pipeline runs.
    pub fn path(&self) -> VideoPath {
        self.path
    }

    /// What the session's status HUD reads (R13): the same values the graphics thread fills in.
    pub fn stats(&self) -> Arc<Stats> {
        self.stats.clone()
    }

    /// Starts the graphics thread. `desktop` is the output size until a `ResetGraphics` changes it.
    /// The thread ends when the forwarder is dropped (the session ended) or the pipeline fails.
    pub fn spawn(
        self,
        sink: Arc<dyn FrameSink>,
        clock: Clock,
        desktop: (u16, u16),
    ) -> std::io::Result<UnboundedReceiver<GfxReply>> {
        let Pipeline {
            input,
            queued,
            replies,
            receiver,
            path,
            decoder_dir,
            stats,
        } = self;
        std::thread::Builder::new()
            .name("rdp-graphics".to_string())
            .spawn(move || match path {
                VideoPath::A => run_a(&input, &queued, &replies, sink.as_ref(), clock, &stats),
                VideoPath::B => run(
                    &input,
                    &queued,
                    &replies,
                    sink.as_ref(),
                    clock,
                    desktop,
                    &stats,
                    decoder_dir.as_deref(),
                ),
            })?;
        Ok(receiver)
    }
}

/// A fresh pipeline client: the verified H.264 decoder when one was loaded (S19a), else none.
fn new_client(
    violation: &Violation,
    stats: &Arc<Stats>,
    decoder: Option<Box<dyn H264Decoder>>,
) -> GraphicsPipelineClient {
    GraphicsPipelineClient::new(
        Box::new(OutputHandler {
            violation: violation.clone(),
            stats: stats.clone(),
            has_h264: decoder.is_some(),
        }),
        decoder,
    )
}

/// The graphics thread: every message is processed in order, replies go back to the session, and
/// each completed frame's output regions become one message. The bytes of each data message are
/// given back to the forwarder's budget once processed.
///
/// `decoder_dir` is where a verified OpenH264 library would live ([`super::openh264`]): it is
/// loaded when the channel starts, so a fresh channel (or one the server restarted) advertises
/// exactly what this pipeline can decode.
pub fn run(
    input: &mpsc::Receiver<GfxInput>,
    queued: &AtomicUsize,
    replies: &UnboundedSender<GfxReply>,
    sink: &dyn FrameSink,
    clock: Clock,
    desktop: (u16, u16),
    stats: &Arc<Stats>,
    decoder_dir: Option<&Path>,
) {
    let violation: Violation = Arc::default();
    let mut client: Option<GraphicsPipelineClient> = None;
    let mut output = desktop;
    while let Ok(message) = input.recv() {
        let (channel_id, result) = match message {
            GfxInput::Start(channel_id) => {
                let decoder = decoder_dir.and_then(super::openh264::try_load_decoder);
                let fresh = client.insert(new_client(&violation, stats, decoder));
                (channel_id, fresh.start(channel_id))
            }
            GfxInput::Data(channel_id, payload) => {
                // R13: how long one graphics message (decompression and decode) took.
                let started = std::time::Instant::now();
                let result = client
                    .as_mut()
                    .map(|client| client.process(channel_id, &payload));
                if result.is_some() {
                    stats.decode(started.elapsed());
                }
                // Processed (or ignored): the bytes leave the queue's budget.
                queued.fetch_sub(payload.len(), Ordering::AcqRel);
                match result {
                    Some(result) => (channel_id, result),
                    None => continue,
                }
            }
            GfxInput::Close(channel_id) => {
                if let Some(mut closed) = client.take() {
                    closed.close(channel_id);
                }
                continue;
            }
        };
        let messages = match result {
            Ok(messages) => messages,
            Err(_) => {
                let _ = replies.send(GfxReply::Failed(fail(GraphicsFailure::Decoder)));
                return;
            }
        };
        if !messages.is_empty()
            && replies
                .send(GfxReply::Send {
                    channel_id,
                    messages,
                })
                .is_err()
        {
            // The session loop is gone.
            return;
        }
        let refused = *violation.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(kind) = refused {
            let _ = replies.send(GfxReply::Failed(fail(kind)));
            return;
        }
        let Some(client) = client.as_mut() else {
            continue;
        };
        if let Some((width, height)) = client.take_output_reset() {
            if width > MAX_SIDE || height > MAX_SIDE {
                let _ = replies.send(GfxReply::Failed(fail(GraphicsFailure::Output)));
                return;
            }
            output = (width, height);
            sink.send(frames::size_message(clock.now_ns(), width, height));
            let _ = replies.send(GfxReply::Resized { width, height });
        }
        let updates = client.drain_output();
        if updates.is_empty() {
            continue;
        }
        if let Some(message) = egfx_frame(updates, output, clock.now_ns()) {
            sink.send(message);
        }
    }
}

/// Path A's graphics thread ([`super::path_a`]): every message is processed in order; the
/// processor sends the frame messages itself, and its replies (capabilities, frame
/// acknowledgements) and output sizes go back to the session. Its first failure ends the session.
pub fn run_a(
    input: &mpsc::Receiver<GfxInput>,
    queued: &AtomicUsize,
    replies: &UnboundedSender<GfxReply>,
    sink: &dyn FrameSink,
    clock: Clock,
    stats: &Arc<Stats>,
) {
    let mut processor: Option<PathA> = None;
    while let Ok(message) = input.recv() {
        let (channel_id, result) = match message {
            GfxInput::Start(channel_id) => {
                let fresh = processor.insert(PathA::with_stats(stats.clone()));
                (
                    channel_id,
                    Ok(Processed {
                        replies: fresh.start(),
                        frames: Vec::new(),
                        resized: None,
                    }),
                )
            }
            GfxInput::Data(channel_id, payload) => {
                // R13: the time this message took to decode (the codecs Rust decodes here).
                let started = std::time::Instant::now();
                let result = processor
                    .as_mut()
                    .map(|processor| processor.process(&payload, sink, clock.now_ns()));
                queued.fetch_sub(payload.len(), Ordering::AcqRel);
                if result.is_some() {
                    stats.decode(started.elapsed());
                }
                match result {
                    Some(result) => (channel_id, result),
                    None => continue,
                }
            }
            GfxInput::Close(_) => {
                processor = None;
                continue;
            }
        };
        let processed = match result {
            Ok(processed) => processed,
            Err(kind) => {
                let _ = replies.send(GfxReply::Failed(fail(kind)));
                return;
            }
        };
        if let Some((width, height)) = processed.resized {
            let _ = replies.send(GfxReply::Resized { width, height });
        }
        if !processed.frames.is_empty()
            && replies
                .send(GfxReply::Frames {
                    channel_id,
                    frames: processed.frames,
                })
                .is_err()
        {
            return;
        }
        if !processed.replies.is_empty()
            && replies
                .send(GfxReply::Send {
                    channel_id,
                    messages: processed.replies,
                })
                .is_err()
        {
            return;
        }
    }
}

/// One completed EGFX frame as one message: the compositor's regions (RGBA), without the covered
/// ones, as BGRA. `None` when no region is left.
pub fn egfx_frame(
    updates: Vec<ironrdp_egfx::compositor::OutputUpdate>,
    output: (u16, u16),
    ts_ns: u64,
) -> Option<Vec<u8>> {
    egfx_regions(
        updates
            .into_iter()
            .map(|update| (update.region, update.data))
            .collect(),
        output,
        ts_ns,
    )
}

/// [`egfx_frame`] from the regions and their RGBA pixels, in the order they were drained.
pub fn egfx_regions(
    updates: Vec<(ExclusiveRectangle, Vec<u8>)>,
    output: (u16, u16),
    ts_ns: u64,
) -> Option<Vec<u8>> {
    let regions: Vec<(Rect, Vec<u8>)> = updates
        .into_iter()
        .filter_map(|(region, data)| Rect::from_exclusive(&region).map(|rect| (rect, data)))
        .collect();
    let regions = frames::drop_covered(regions);
    let capacity = regions.iter().map(|(_, data)| data.len()).sum();
    let mut message = RectsMessage::new(ts_ns, output, capacity, regions.len());
    for (rect, data) in &regions {
        message.push_tight(*rect, data, PixelOrder::Rgba);
    }
    message.finish()
}

/// The pixel order of the session's image, when it is one this module can send.
fn order_of(format: PixelFormat) -> Option<PixelOrder> {
    match format {
        PixelFormat::BgrA32 | PixelFormat::BgrX32 => Some(PixelOrder::Bgra),
        PixelFormat::RgbA32 | PixelFormat::RgbX32 => Some(PixelOrder::Rgba),
        _ => None,
    }
}

/// One legacy update's damage, coalesced, as one message read from the session's image. `None`
/// when nothing is left to send.
pub fn legacy_frame(
    image: &DecodedImage,
    regions: &[InclusiveRectangle],
    ts_ns: u64,
) -> Option<Vec<u8>> {
    let order = order_of(image.pixel_format())?;
    let surface = (image.width(), image.height());
    // Clipped before coalescing (B1): a merge with damage outside the image would be dropped
    // whole, or be as large as a hostile server likes.
    let rects: Vec<Rect> = regions
        .iter()
        .filter_map(Rect::from_inclusive)
        .filter_map(|rect| rect.clip(surface.0, surface.1))
        .collect();
    let mut rects = frames::coalesce(&rects);
    // Overlapping rectangles repeat pixels: more than the surface's area is sent as one bounding
    // box, so a message never carries more pixels than the surface holds.
    let area: u64 = rects.iter().map(Rect::area).sum();
    if area > u64::from(surface.0) * u64::from(surface.1) {
        rects = frames::bounding_box(&rects).into_iter().collect();
    }
    let capacity = rects
        .iter()
        .map(|rect| usize::from(rect.width) * usize::from(rect.height) * 4)
        .sum();
    let mut message = RectsMessage::new(ts_ns, surface, capacity, rects.len());
    for rect in rects {
        message.push_from_image(rect, image.data(), image.stride(), order);
    }
    message.finish()
}
