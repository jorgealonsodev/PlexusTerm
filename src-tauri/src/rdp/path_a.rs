//! Path A (PRD §8.1, slice 10): PlexusTerm's own EGFX processor, for a tab whose WebCodecs
//! decodes H.264 ([`super::graphics::video_path`]). It runs on the graphics thread in place of
//! IronRDP's `GraphicsPipelineClient` (P5) and is built from IronRDP's public pieces: ZGFX
//! decompression, `GfxPdu::decode` and the codec decoders of `ironrdp-graphics`.
//!
//! # What it does
//!
//! - **Capabilities (R7):** it advertises V8.1 with AVC420, then V8, never a set that implies
//!   AVC444 ([`PathA::capabilities`]): AVC444 has no GPU route (§8.1).
//! - **H.264:** an AVC420 update is not decoded. Its bitstream is normalised to Annex B
//!   (`avc_to_annex_b` when the server sent AVC format) and forwarded with its destination and
//!   region rectangles ([`super::frames::avc420_message`]); the tab's Worker decodes it (slice 11).
//! - **The other codecs** (ClearCodec, Planar, RemoteFX Progressive, uncompressed) are decoded
//!   here, as on Path B, and sent as BGRA rectangles for their surface.
//! - **Surfaces, cache and frames:** the tab composites (it holds the H.264 pixels), so the
//!   pipeline's surface, fill, copy and cache operations and the frame ends are forwarded as
//!   operations ([`super::frames`]). This processor keeps only what bounds them: each surface's
//!   size, each cache slot's tile size, and the bytes both hold.
//! - **Acknowledgements (P4):** a frame end sends no acknowledgement of its own: its id goes back
//!   to the session loop, which acknowledges it when the tab reports the frame closed, presented
//!   or replaced ([`super::pacing`]). Frames the transport dropped or collapsed are acknowledged
//!   by the session itself, so the server's window never stalls while the tab is behind or
//!   hidden (P6). Slice 12 replaced this slice's acknowledgement at every `EndFrame`.
//!
//! # Limits (PRD §9)
//!
//! A surface or output over [`MAX_SIDE`] on a side, or surfaces over [`MAX_SURFACE_BYTES`]
//! together, end the session with the graphics error. Rectangles are clipped to their surface; a
//! decoded update outside it, or over [`MAX_DECODED_BYTES`] of pixels, is dropped before it is
//! decoded, so a hostile size never allocates (Planar's run-length stream, for one, can be far
//! smaller than its picture). The cache is the small cache whatever the server confirms (4,096
//! slots, 16 MiB, [`SMALL_CACHE_SLOTS`], [`SMALL_CACHE_BYTES`]): a store to a slot outside it is
//! dropped, and a store past its bytes empties the slot it would have replaced (the server's
//! slot no longer holds the old tile, so the tab's must not either). Pastes from an empty slot
//! and copies and pastes that would land outside their surface are dropped.
//!
//! The decompression buffer gives back what a large message took once messages are small again
//! ([`KEEP_CAPACITY`]).
//!
//! # Fallback (§8.1)
//!
//! What Path A cannot hand to the tab (an AVC444 update, which V8.1 never allows; RemoteFX and
//! the Alpha codec, which need the surface's pixels; a scaled output; a confirmed capability set
//! Path A did not advertise, such as V10 or one without the small cache) ends the session with
//! [`GraphicsFailure::PathA`]: the tab connects again without WebCodecs, on Path B. So does a
//! message that does not decode or an H.264 update over the wire's bounds
//! ([`super::frames::MAX_AVC_BYTES`], [`super::frames::MAX_AVC_REGIONS`])
//! ([`GraphicsFailure::PathADecoder`]), an update to an unknown surface
//! ([`GraphicsFailure::PathAUnknownSurface`]), a queue to the tab that gave up keeping its
//! operations within bounds ([`GraphicsFailure::PathABacklog`], see
//! [`super::transport::FrameQueue`]), and a surface the tab never got an IDR for, even after the
//! queue asked twice ([`GraphicsFailure::PathAKeyFrame`], arrived as `Control::Stalled`).
//!
//! # A tab that falls behind (P1)
//!
//! The queue to the tab may turn a cache store into an eviction (its pixels may be stale, and an
//! eviction always names a slot the tab holds); after every PDU this processor forgets those
//! slots ([`FrameSink::take_evicted`]), so later pastes from them are dropped.
//!
//! Nothing here logs: the bitstream, pixels and addresses never reach the diagnostic log; a
//! failure is logged by its kind only ([`super::graphics::fail`]).

use std::collections::BTreeMap;
use std::sync::Arc;

use ironrdp_dvc::DvcMessage;
use ironrdp_egfx::cache::{SMALL_CACHE_BYTES, SMALL_CACHE_SLOTS};
use ironrdp_egfx::pdu::{
    Avc420BitmapStream, CacheToSurfacePdu, CapabilitiesAdvertisePdu, CapabilitiesV8Flags,
    CapabilitiesV81Flags, CapabilitySet, Codec1Type, GfxPdu, RawCapabilitySet, SolidFillPdu,
    SurfaceToCachePdu, SurfaceToSurfacePdu, WireToSurface1Pdu, WireToSurface2Pdu, avc_to_annex_b,
    is_avc_format,
};
use ironrdp_graphics::clearcodec::ClearCodecDecoder;
use ironrdp_graphics::progressive::{ProgressiveDecoder, TILE_DIM};
use ironrdp_graphics::rdp6::BitmapStreamDecoder;
use ironrdp_graphics::zgfx;
use ironrdp_pdu::geometry::ExclusiveRectangle;
use ironrdp_pdu::{Decode as _, ReadCursor};

use super::frames::{self, MAX_SIDE, PixelOrder, Point, Rect, RectsMessage};
use super::graphics::GraphicsFailure;
use super::stats::{Codec, Stats};
use super::transport::FrameSink;

/// All live surfaces together (PRD §9).
pub const MAX_SURFACE_BYTES: usize = 256 * 1024 * 1024;
/// The most pixels (as BGRA bytes) one update decoded in Rust may have: a 4K surface's whole
/// picture fits. Larger is dropped before decoding, so one update never allocates more than a
/// few times this (the decoder's output, a conversion, the message).
pub const MAX_DECODED_BYTES: usize = 64 * 1024 * 1024;
/// The decompression buffer's capacity kept between messages; above it, and above 4 times what
/// the last message used, the rest is given back.
pub const KEEP_CAPACITY: usize = 1024 * 1024;

/// What one graphics channel message produced besides the frame messages: the replies to write
/// on the channel (the capabilities, once) and the ids of the frames it ended, which the session
/// acknowledges when the tab closes them (P4, [`super::pacing`]). The output's new size after a
/// `ResetGraphics` comes with it.
#[derive(Default)]
pub struct Processed {
    pub replies: Vec<DvcMessage>,
    pub frames: Vec<u32>,
    pub resized: Option<(u16, u16)>,
}

/// Path A's EGFX processor (see the module docs).
pub struct PathA {
    decompressor: zgfx::Decompressor,
    decompressed: Vec<u8>,
    negotiated: Option<CapabilitySet>,
    /// What the status HUD shows of this session (R13).
    stats: Arc<Stats>,
    /// Each surface's (width, height).
    surfaces: BTreeMap<u16, (u16, u16)>,
    surface_bytes: usize,
    /// Each filled cache slot's tile (width, height).
    cache: BTreeMap<u16, (u16, u16)>,
    cache_bytes: usize,
    frames_decoded: u32,
    clearcodec: Option<ClearCodecDecoder>,
    planar: BitmapStreamDecoder,
    progressive: ProgressiveDecoder,
}

impl Default for PathA {
    fn default() -> Self {
        Self::new()
    }
}

/// The bytes of a `width` × `height` tile or surface (4 bytes per pixel).
fn bytes_of((width, height): (u16, u16)) -> usize {
    usize::from(width) * usize::from(height) * 4
}

/// A rectangle (exclusive right and bottom) clipped to a `width` × `height` surface; `None` when
/// it is inverted or nothing of it is inside.
fn clipped(rect: &ExclusiveRectangle, (width, height): (u16, u16)) -> Option<Rect> {
    Rect::from_exclusive(rect)?.clip(width, height)
}

/// Whether a `size` tile placed at `point` lies inside a `bounds` surface.
fn lands_inside(point: Point, size: (u16, u16), bounds: (u16, u16)) -> bool {
    u32::from(point.x) + u32::from(size.0) <= u32::from(bounds.0)
        && u32::from(point.y) + u32::from(size.1) <= u32::from(bounds.1)
}

/// Whether a confirmed set is one Path A advertised ([`PathA::capabilities`]): V8.1 or V8 with
/// the small cache and no flag beyond the advertised ones (MS-RDPEGFX 3.3.5.2: the server picks
/// one of the sets offered). Anything else (V10, no small cache, an unknown version) would let
/// the server use a larger cache or codecs the tab cannot take.
fn advertised(set: &CapabilitySet) -> bool {
    PathA::capabilities()
        .iter()
        .any(|offered| match (offered, set) {
            (CapabilitySet::V8_1 { flags: offered }, CapabilitySet::V8_1 { flags }) => {
                offered.contains(*flags) && flags.contains(CapabilitiesV81Flags::SMALL_CACHE)
            }
            (CapabilitySet::V8 { flags: offered }, CapabilitySet::V8 { flags }) => {
                offered.contains(*flags) && flags.contains(CapabilitiesV8Flags::SMALL_CACHE)
            }
            _ => false,
        })
}

fn reply(pdu: GfxPdu) -> DvcMessage {
    Box::new(pdu)
}

impl PathA {
    pub fn new() -> Self {
        Self::with_stats(Arc::new(Stats::new()))
    }

    /// A processor that reports what the status HUD shows to `stats` (R13).
    pub fn with_stats(stats: Arc<Stats>) -> Self {
        Self {
            decompressor: zgfx::Decompressor::new(),
            decompressed: Vec::new(),
            negotiated: None,
            stats,
            surfaces: BTreeMap::new(),
            surface_bytes: 0,
            cache: BTreeMap::new(),
            cache_bytes: 0,
            frames_decoded: 0,
            clearcodec: None,
            planar: BitmapStreamDecoder::default(),
            progressive: ProgressiveDecoder::new(),
        }
    }

    /// The capability sets Path A advertises (R7): V8.1 with AVC420, then V8 for a server
    /// without it; both with the small cache, which bounds what the tab holds.
    pub fn capabilities() -> Vec<CapabilitySet> {
        vec![
            CapabilitySet::V8_1 {
                flags: CapabilitiesV81Flags::AVC420_ENABLED | CapabilitiesV81Flags::SMALL_CACHE,
            },
            CapabilitySet::V8 {
                flags: CapabilitiesV8Flags::SMALL_CACHE,
            },
        ]
    }

    /// The channel opened: the capabilities to advertise.
    pub fn start(&mut self) -> Vec<DvcMessage> {
        let advertise = CapabilitiesAdvertisePdu::from_typed(&Self::capabilities());
        vec![reply(GfxPdu::CapabilitiesAdvertise(advertise))]
    }

    /// The decompression buffer's capacity (tests).
    #[cfg(test)]
    pub fn buffer_capacity(&self) -> usize {
        self.decompressed.capacity()
    }

    /// The capability set the server confirmed, once it did (tests).
    #[cfg(test)]
    pub fn negotiated(&self) -> Option<&CapabilitySet> {
        self.negotiated.as_ref()
    }

    /// Processes one graphics channel message: its frame messages go to `sink`, stamped `ts_ns`.
    pub fn process(
        &mut self,
        payload: &[u8],
        sink: &dyn FrameSink,
        ts_ns: u64,
    ) -> Result<Processed, GraphicsFailure> {
        let pdus = self.decode(payload);
        self.release_buffer();
        let mut processed = Processed::default();
        for pdu in pdus? {
            self.apply(pdu, sink, ts_ns, &mut processed)?;
            self.follow(sink)?;
        }
        Ok(processed)
    }

    /// Decompresses and decodes one message. Every PDU is decoded before any is applied: a
    /// message that does not decode sends nothing.
    fn decode(&mut self, payload: &[u8]) -> Result<Vec<GfxPdu>, GraphicsFailure> {
        self.decompressed.clear();
        self.decompressor
            .decompress(payload, &mut self.decompressed)
            .map_err(|_| GraphicsFailure::PathADecoder)?;
        let mut pdus = Vec::new();
        let mut cursor = ReadCursor::new(&self.decompressed);
        while !cursor.is_empty() {
            pdus.push(
                ironrdp_pdu::decode_cursor::<GfxPdu>(&mut cursor)
                    .map_err(|_| GraphicsFailure::PathADecoder)?,
            );
        }
        Ok(pdus)
    }

    /// Gives back the decompression buffer's capacity when it is far above what the last
    /// message used ([`KEEP_CAPACITY`]); a run of large messages keeps it.
    fn release_buffer(&mut self) {
        let used = self.decompressed.len();
        if self.decompressed.capacity() > KEEP_CAPACITY.max(used.saturating_mul(4)) {
            self.decompressed.clear();
            self.decompressed.shrink_to(KEEP_CAPACITY.max(used));
        }
    }

    /// Follows what the queue to the tab did to stay within its bounds: forgets the cache slots
    /// it emptied, and ends the session on Path A when it gave up (see the module docs).
    fn follow(&mut self, sink: &dyn FrameSink) -> Result<(), GraphicsFailure> {
        for slot in sink.take_evicted() {
            self.forget_slot(slot);
        }
        if sink.gave_up() {
            return Err(GraphicsFailure::PathABacklog);
        }
        Ok(())
    }

    /// Forgets cache slot `slot`; false when it was empty.
    fn forget_slot(&mut self, slot: u16) -> bool {
        match self.cache.remove(&slot) {
            Some(size) => {
                self.cache_bytes -= bytes_of(size);
                true
            }
            None => false,
        }
    }

    fn apply(
        &mut self,
        pdu: GfxPdu,
        sink: &dyn FrameSink,
        ts: u64,
        processed: &mut Processed,
    ) -> Result<(), GraphicsFailure> {
        match pdu {
            GfxPdu::CapabilitiesConfirm(confirm) => self.confirm(&confirm.0)?,
            GfxPdu::ResetGraphics(reset) => {
                let side = |side: u32| {
                    u16::try_from(side)
                        .ok()
                        .filter(|side| (1..=MAX_SIDE).contains(side))
                };
                let (Some(width), Some(height)) = (side(reset.width), side(reset.height)) else {
                    return Err(GraphicsFailure::Output);
                };
                // MS-RDPEGFX 3.3.5.14: the reset deletes every surface; the cache stays.
                for surface in std::mem::take(&mut self.surfaces).into_keys() {
                    self.progressive.delete_surface(surface);
                }
                self.surface_bytes = 0;
                sink.send(frames::reset_message(ts, width, height));
                processed.resized = Some((width, height));
            }
            GfxPdu::CreateSurface(create) => {
                if create.width == 0 || create.height == 0 {
                    return Ok(());
                }
                if create.width > MAX_SIDE || create.height > MAX_SIDE {
                    return Err(GraphicsFailure::Surface);
                }
                self.delete_surface(create.surface_id);
                let size = (create.width, create.height);
                let total = self
                    .surface_bytes
                    .checked_add(bytes_of(size))
                    .filter(|total| *total <= MAX_SURFACE_BYTES)
                    .ok_or(GraphicsFailure::Surface)?;
                self.surface_bytes = total;
                self.surfaces.insert(create.surface_id, size);
                sink.send(frames::create_message(
                    ts,
                    create.surface_id,
                    size.0,
                    size.1,
                ));
            }
            GfxPdu::DeleteSurface(delete) => {
                if self.delete_surface(delete.surface_id) {
                    sink.send(frames::delete_message(ts, delete.surface_id));
                }
            }
            GfxPdu::MapSurfaceToOutput(map) => {
                let origin = (
                    u16::try_from(map.output_origin_x),
                    u16::try_from(map.output_origin_y),
                );
                if let (true, (Ok(x), Ok(y))) =
                    (self.surfaces.contains_key(&map.surface_id), origin)
                    && x < MAX_SIDE
                    && y < MAX_SIDE
                {
                    sink.send(frames::map_message(ts, map.surface_id, Point { x, y }));
                }
            }
            GfxPdu::StartFrame(_) => self.progressive.begin_frame(),
            GfxPdu::EndFrame(end) => {
                self.progressive.end_frame();
                self.frames_decoded = self.frames_decoded.wrapping_add(1);
                sink.send(frames::end_frame_message(ts, end.frame_id));
                // P4: acknowledged when the tab closes it, not here.
                processed.frames.push(end.frame_id);
            }
            GfxPdu::WireToSurface1(wire) => self.wire_to_surface1(wire, sink, ts)?,
            GfxPdu::WireToSurface2(wire) => self.wire_to_surface2(&wire, sink, ts)?,
            GfxPdu::DeleteEncodingContext(delete) => self
                .progressive
                .delete_context(delete.surface_id, delete.codec_context_id),
            GfxPdu::SolidFill(fill) => self.solid_fill(&fill, sink, ts),
            GfxPdu::SurfaceToSurface(copy) => self.surface_to_surface(&copy, sink, ts),
            GfxPdu::SurfaceToCache(store) => self.surface_to_cache(&store, sink, ts),
            GfxPdu::CacheToSurface(paste) => self.cache_to_surface(&paste, sink, ts),
            GfxPdu::EvictCacheEntry(evict) => {
                if self.forget_slot(evict.cache_slot) {
                    sink.send(frames::evict_message(ts, evict.cache_slot));
                }
            }
            GfxPdu::MapSurfaceToScaledOutput(_) => return Err(GraphicsFailure::PathA),
            // No cache import is ever offered, and RemoteApp windows are not used: nothing to do.
            _ => {}
        }
        Ok(())
    }

    /// The server's confirmation: a set Path A did not advertise ends the session on Path A
    /// (see [`advertised`]).
    fn confirm(&mut self, raw: &RawCapabilitySet) -> Result<(), GraphicsFailure> {
        let set = raw
            .parsed()
            .ok()
            .flatten()
            .filter(advertised)
            .ok_or(GraphicsFailure::PathA)?;
        self.stats.capability(&set);
        self.negotiated = Some(set);
        Ok(())
    }

    /// Forgets surface `id`; false when there was none.
    fn delete_surface(&mut self, id: u16) -> bool {
        self.progressive.delete_surface(id);
        match self.surfaces.remove(&id) {
            Some(size) => {
                self.surface_bytes -= bytes_of(size);
                true
            }
            None => false,
        }
    }

    fn surface(&self, id: u16) -> Result<(u16, u16), GraphicsFailure> {
        self.surfaces
            .get(&id)
            .copied()
            .ok_or(GraphicsFailure::PathAUnknownSurface)
    }

    fn wire_to_surface1(
        &mut self,
        wire: WireToSurface1Pdu,
        sink: &dyn FrameSink,
        ts: u64,
    ) -> Result<(), GraphicsFailure> {
        let bounds = self.surface(wire.surface_id)?;
        let dest = &wire.destination_rectangle;
        if dest.left > dest.right || dest.top > dest.bottom {
            return Err(GraphicsFailure::PathADecoder);
        }
        match wire.codec_id {
            Codec1Type::Avc420 => self.avc420(&wire, bounds, sink, ts),
            Codec1Type::Avc444
            | Codec1Type::Avc444v2
            | Codec1Type::RemoteFx
            | Codec1Type::Alpha => Err(GraphicsFailure::PathA),
            Codec1Type::ClearCodec | Codec1Type::Planar | Codec1Type::Uncompressed => {
                // Decoded only when the whole destination is inside the surface and within
                // MAX_DECODED_BYTES (§9): a hostile size never allocates.
                let Some(rect) = Rect::from_exclusive(dest).filter(|rect| {
                    rect.within(bounds.0, bounds.1)
                        && bytes_of((rect.width, rect.height)) <= MAX_DECODED_BYTES
                }) else {
                    return Ok(());
                };
                let mut message = RectsMessage::for_surface(
                    ts,
                    wire.surface_id,
                    bounds,
                    bytes_of((rect.width, rect.height)),
                    1,
                );
                let row = usize::from(rect.width) * 4;
                let added = match wire.codec_id {
                    Codec1Type::ClearCodec => self
                        .clearcodec
                        .get_or_insert_with(ClearCodecDecoder::new)
                        .decode(&wire.bitmap_data, rect.width, rect.height)
                        .is_ok_and(|bgra| message.push_tight(rect, &bgra, PixelOrder::Bgra)),
                    Codec1Type::Planar => {
                        let mut rgb = Vec::new();
                        self.planar
                            .decode_bitmap_stream_to_rgb24(
                                &wire.bitmap_data,
                                &mut rgb,
                                usize::from(rect.width),
                                usize::from(rect.height),
                            )
                            .is_ok()
                            && {
                                let (pixels, _) = rgb.as_chunks::<3>();
                                let rgba: Vec<u8> = pixels
                                    .iter()
                                    .flat_map(|[r, g, b]| [*r, *g, *b, 0xFF])
                                    .collect();
                                message.push_tight(rect, &rgba, PixelOrder::Rgba)
                            }
                    }
                    _ => {
                        wire.bitmap_data.len() == row * usize::from(rect.height)
                            && message.push_tight(rect, &wire.bitmap_data, PixelOrder::Bgrx)
                    }
                };
                // An update that does not decode is dropped, as Path B does; the session goes on.
                if added && let Some(message) = message.finish() {
                    self.stats.codec(Codec::of(wire.codec_id));
                    sink.send(message);
                }
                Ok(())
            }
        }
    }

    /// Forwards an AVC420 update without decoding it (see the module docs).
    fn avc420(
        &mut self,
        wire: &WireToSurface1Pdu,
        bounds: (u16, u16),
        sink: &dyn FrameSink,
        ts: u64,
    ) -> Result<(), GraphicsFailure> {
        let mut cursor = ReadCursor::new(&wire.bitmap_data);
        let stream =
            Avc420BitmapStream::decode(&mut cursor).map_err(|_| GraphicsFailure::PathADecoder)?;
        if stream.rectangles.len() > frames::MAX_AVC_REGIONS
            || stream.data.len() > frames::MAX_AVC_BYTES
        {
            return Err(GraphicsFailure::PathADecoder);
        }
        if stream.data.is_empty() {
            return Ok(());
        }
        let regions: Vec<Rect> = if stream.rectangles.is_empty() {
            clipped(&wire.destination_rectangle, bounds)
                .into_iter()
                .collect()
        } else {
            stream
                .rectangles
                .iter()
                .filter_map(|region| clipped(region, bounds))
                .collect()
        };
        // An empty destination still carries a picture the decoder needs (P3).
        let destination = clipped(&wire.destination_rectangle, bounds).unwrap_or(Rect {
            x: 0,
            y: 0,
            width: bounds.0,
            height: bounds.1,
        });
        let annex_b = if is_avc_format(stream.data) {
            std::borrow::Cow::Owned(avc_to_annex_b(stream.data))
        } else {
            std::borrow::Cow::Borrowed(stream.data)
        };
        let message = frames::avc420_message(ts, wire.surface_id, destination, &regions, &annex_b)
            .ok_or(GraphicsFailure::PathADecoder)?;
        self.stats.codec(Codec::Avc420);
        sink.send(message);
        Ok(())
    }

    /// RemoteFX Progressive: decoded here, as Path B does, and sent as the tiles' visible parts.
    fn wire_to_surface2(
        &mut self,
        wire: &WireToSurface2Pdu,
        sink: &dyn FrameSink,
        ts: u64,
    ) -> Result<(), GraphicsFailure> {
        let bounds = self.surface(wire.surface_id)?;
        let Ok(tiles) = self.progressive.decode_bitmap(
            wire.surface_id,
            wire.codec_context_id,
            bounds.0,
            bounds.1,
            &wire.bitmap_data,
        ) else {
            // Dropped, as Path B does: the session goes on.
            return Ok(());
        };
        let parts: Vec<(Rect, (u16, u16), &[u8])> = tiles
            .iter()
            .flat_map(|tile| {
                let left = tile.x_idx.saturating_mul(TILE_DIM);
                let top = tile.y_idx.saturating_mul(TILE_DIM);
                tile.update_rectangles.iter().filter_map(move |region| {
                    let rect = clipped(region, bounds)?;
                    // The decoder clips each rectangle to its tile; one that is not is skipped.
                    let source = (rect.x.checked_sub(left)?, rect.y.checked_sub(top)?);
                    (u32::from(source.0) + u32::from(rect.width) <= u32::from(TILE_DIM)
                        && u32::from(source.1) + u32::from(rect.height) <= u32::from(TILE_DIM))
                    .then_some((rect, source, tile.pixels.as_slice()))
                })
            })
            .collect();
        let capacity = parts
            .iter()
            .map(|(rect, _, _)| bytes_of((rect.width, rect.height)))
            .sum();
        let mut message =
            RectsMessage::for_surface(ts, wire.surface_id, bounds, capacity, parts.len());
        let stride = usize::from(TILE_DIM) * 4;
        for (rect, source, pixels) in parts {
            message.push_region(rect, pixels, stride, source, PixelOrder::Rgba);
        }
        if let Some(message) = message.finish() {
            sink.send(message);
        }
        Ok(())
    }

    fn solid_fill(&self, fill: &SolidFillPdu, sink: &dyn FrameSink, ts: u64) {
        let Some(&bounds) = self.surfaces.get(&fill.surface_id) else {
            return;
        };
        let rects: Vec<Rect> = fill
            .rectangles
            .iter()
            .filter_map(|rect| clipped(rect, bounds))
            .collect();
        let color = &fill.fill_pixel;
        if let Some(message) =
            frames::fill_message(ts, fill.surface_id, [color.b, color.g, color.r], &rects)
        {
            sink.send(message);
        }
    }

    fn surface_to_surface(&self, copy: &SurfaceToSurfacePdu, sink: &dyn FrameSink, ts: u64) {
        let (Some(&source), Some(&destination)) = (
            self.surfaces.get(&copy.source_surface_id),
            self.surfaces.get(&copy.destination_surface_id),
        ) else {
            return;
        };
        let Some(rect) = clipped(&copy.source_rectangle, source) else {
            return;
        };
        let points: Vec<Point> = copy
            .destination_points
            .iter()
            .map(|point| Point {
                x: point.x,
                y: point.y,
            })
            .filter(|point| lands_inside(*point, (rect.width, rect.height), destination))
            .collect();
        if let Some(message) = frames::copy_message(
            ts,
            copy.destination_surface_id,
            copy.source_surface_id,
            rect,
            &points,
        ) {
            sink.send(message);
        }
    }

    /// A cache store. One that cannot be kept (an unknown surface, a rectangle outside it, past
    /// the cache's bytes) still replaces the slot on the server: the old tile is evicted.
    fn surface_to_cache(&mut self, store: &SurfaceToCachePdu, sink: &dyn FrameSink, ts: u64) {
        let slot = store.cache_slot;
        if slot == 0 || slot > SMALL_CACHE_SLOTS {
            return;
        }
        let stored = self
            .surfaces
            .get(&store.surface_id)
            .and_then(|bounds| clipped(&store.source_rectangle, *bounds))
            .and_then(|rect| {
                let size = (rect.width, rect.height);
                let replaced = self.cache.get(&slot).map_or(0, |old| bytes_of(*old));
                // The replaced tile's bytes are given back: `replaced` is part of `cache_bytes`.
                let total = (self.cache_bytes - replaced).checked_add(bytes_of(size))?;
                let message = frames::to_cache_message(ts, store.surface_id, slot, rect)?;
                (total <= SMALL_CACHE_BYTES).then_some((size, total, message))
            });
        match stored {
            Some((size, total, message)) => {
                self.cache.insert(slot, size);
                self.cache_bytes = total;
                sink.send(message);
            }
            None => {
                if self.forget_slot(slot) {
                    sink.send(frames::evict_message(ts, slot));
                }
            }
        }
    }

    fn cache_to_surface(&self, paste: &CacheToSurfacePdu, sink: &dyn FrameSink, ts: u64) {
        let (Some(&tile), Some(&bounds)) = (
            self.cache.get(&paste.cache_slot),
            self.surfaces.get(&paste.surface_id),
        ) else {
            return;
        };
        let points: Vec<Point> = paste
            .destination_points
            .iter()
            .map(|point| Point {
                x: point.x,
                y: point.y,
            })
            .filter(|point| lands_inside(*point, tile, bounds))
            .collect();
        if let Some(message) =
            frames::from_cache_message(ts, paste.surface_id, paste.cache_slot, &points)
        {
            sink.send(message);
        }
    }
}
