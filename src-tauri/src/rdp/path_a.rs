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
//! - **Acknowledgements (P4, this slice):** every frame is acknowledged at its `EndFrame`, as on
//!   Path B, so the server never stalls. Acknowledging when the tab presents the frame (and
//!   holding acknowledgements back to slow the server) is slice 12; the frame end message
//!   carries the id it will acknowledge.
//!
//! # Limits (PRD §9)
//!
//! A surface or output over [`MAX_SIDE`] on a side, or surfaces over [`MAX_SURFACE_BYTES`]
//! together, end the session with the graphics error, as does a message that does not decode, an
//! update to an unknown surface and an H.264 update over the wire's bounds
//! ([`super::frames::MAX_AVC_BYTES`], [`super::frames::MAX_AVC_REGIONS`]). Rectangles are clipped
//! to their surface; a decoded update outside it is dropped before it is decoded, so a hostile
//! size never allocates. Cache operations on a slot outside the negotiated cache
//! (1..=4096 slots with the small cache, 1..=25600 otherwise), on an empty slot, or past the
//! cache's bytes (16 MiB or 100 MiB) are dropped, as are copies and pastes that would land
//! outside their surface.
//!
//! # Fallback (§8.1)
//!
//! What Path A cannot hand to the tab (an AVC444 update, which V8.1 never allows; RemoteFX and
//! the Alpha codec, which need the surface's pixels; a scaled output) ends the session with
//! [`GraphicsFailure::PathA`]: the tab connects again without WebCodecs, on Path B.
//!
//! Nothing here logs: the bitstream, pixels and addresses never reach the diagnostic log; a
//! failure is logged by its kind only ([`super::graphics::fail`]).

use std::collections::BTreeMap;

use ironrdp_dvc::DvcMessage;
use ironrdp_egfx::cache::{CACHE_BYTES, CACHE_SLOTS, SMALL_CACHE_BYTES, SMALL_CACHE_SLOTS};
use ironrdp_egfx::pdu::{
    Avc420BitmapStream, CacheToSurfacePdu, CapabilitiesAdvertisePdu, CapabilitiesV8Flags,
    CapabilitiesV10Flags, CapabilitiesV81Flags, CapabilitiesV104Flags, CapabilitiesV107Flags,
    CapabilitySet, Codec1Type, FrameAcknowledgePdu, GfxPdu, QueueDepth, RawCapabilitySet,
    SolidFillPdu, SurfaceToCachePdu, SurfaceToSurfacePdu, WireToSurface1Pdu, WireToSurface2Pdu,
    avc_to_annex_b, is_avc_format,
};
use ironrdp_graphics::clearcodec::ClearCodecDecoder;
use ironrdp_graphics::progressive::{ProgressiveDecoder, TILE_DIM};
use ironrdp_graphics::rdp6::BitmapStreamDecoder;
use ironrdp_graphics::zgfx;
use ironrdp_pdu::geometry::ExclusiveRectangle;
use ironrdp_pdu::{Decode as _, ReadCursor};

use super::frames::{self, MAX_SIDE, PixelOrder, Point, Rect, RectsMessage};
use super::graphics::GraphicsFailure;
use super::transport::FrameSink;

/// All live surfaces together (PRD §9).
pub const MAX_SURFACE_BYTES: usize = 256 * 1024 * 1024;

/// What one graphics channel message produced besides the frame messages: the replies to write
/// on the channel (frame acknowledgements) and the output's new size after a `ResetGraphics`.
#[derive(Default)]
pub struct Processed {
    pub replies: Vec<DvcMessage>,
    pub resized: Option<(u16, u16)>,
}

/// Path A's EGFX processor (see the module docs).
pub struct PathA {
    decompressor: zgfx::Decompressor,
    decompressed: Vec<u8>,
    negotiated: Option<CapabilitySet>,
    small_cache: bool,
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

/// Whether the negotiated set limits the cache to 16 MiB and 4,096 slots (MS-RDPEGFX 3.3.1.4).
/// An unknown or unreadable confirmation keeps the small cache, the stricter bound.
fn small_cache(set: Option<&CapabilitySet>) -> bool {
    match set {
        Some(CapabilitySet::V8 { flags }) => {
            flags.intersects(CapabilitiesV8Flags::SMALL_CACHE | CapabilitiesV8Flags::THIN_CLIENT)
        }
        Some(CapabilitySet::V8_1 { flags }) => {
            flags.intersects(CapabilitiesV81Flags::SMALL_CACHE | CapabilitiesV81Flags::THIN_CLIENT)
        }
        Some(CapabilitySet::V10 { flags } | CapabilitySet::V10_2 { flags }) => {
            flags.contains(CapabilitiesV10Flags::SMALL_CACHE)
        }
        Some(CapabilitySet::V10_1) => false,
        Some(CapabilitySet::V10_3 { .. }) | None => true,
        Some(
            CapabilitySet::V10_4 { flags }
            | CapabilitySet::V10_5 { flags }
            | CapabilitySet::V10_6 { flags }
            | CapabilitySet::V10_6Err { flags },
        ) => flags.contains(CapabilitiesV104Flags::SMALL_CACHE),
        Some(CapabilitySet::V10_7 { flags }) => flags.contains(CapabilitiesV107Flags::SMALL_CACHE),
    }
}

fn reply(pdu: GfxPdu) -> DvcMessage {
    Box::new(pdu)
}

impl PathA {
    pub fn new() -> Self {
        Self {
            decompressor: zgfx::Decompressor::new(),
            decompressed: Vec::new(),
            negotiated: None,
            small_cache: true,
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
        self.decompressed.clear();
        self.decompressor
            .decompress(payload, &mut self.decompressed)
            .map_err(|_| GraphicsFailure::Decoder)?;
        // Every PDU is decoded before any is applied: a message that does not decode sends
        // nothing.
        let mut pdus = Vec::new();
        let mut cursor = ReadCursor::new(&self.decompressed);
        while !cursor.is_empty() {
            pdus.push(
                ironrdp_pdu::decode_cursor::<GfxPdu>(&mut cursor)
                    .map_err(|_| GraphicsFailure::Decoder)?,
            );
        }
        let mut processed = Processed::default();
        for pdu in pdus {
            self.apply(pdu, sink, ts_ns, &mut processed)?;
        }
        Ok(processed)
    }

    fn apply(
        &mut self,
        pdu: GfxPdu,
        sink: &dyn FrameSink,
        ts: u64,
        processed: &mut Processed,
    ) -> Result<(), GraphicsFailure> {
        match pdu {
            GfxPdu::CapabilitiesConfirm(confirm) => self.confirm(&confirm.0),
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
                processed
                    .replies
                    .push(reply(GfxPdu::FrameAcknowledge(FrameAcknowledgePdu {
                        queue_depth: QueueDepth::Unavailable,
                        frame_id: end.frame_id,
                        total_frames_decoded: self.frames_decoded,
                    })));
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
                if let Some(size) = self.cache.remove(&evict.cache_slot) {
                    self.cache_bytes -= bytes_of(size);
                    sink.send(frames::evict_message(ts, evict.cache_slot));
                }
            }
            GfxPdu::MapSurfaceToScaledOutput(_) => return Err(GraphicsFailure::PathA),
            // No cache import is ever offered, and RemoteApp windows are not used: nothing to do.
            _ => {}
        }
        Ok(())
    }

    fn confirm(&mut self, raw: &RawCapabilitySet) {
        self.negotiated = raw.parsed().ok().flatten();
        self.small_cache = small_cache(self.negotiated.as_ref());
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
            .ok_or(GraphicsFailure::Decoder)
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
            return Err(GraphicsFailure::Decoder);
        }
        match wire.codec_id {
            Codec1Type::Avc420 => self.avc420(&wire, bounds, sink, ts),
            Codec1Type::Avc444
            | Codec1Type::Avc444v2
            | Codec1Type::RemoteFx
            | Codec1Type::Alpha => Err(GraphicsFailure::PathA),
            Codec1Type::ClearCodec | Codec1Type::Planar | Codec1Type::Uncompressed => {
                // Decoded only when the whole destination is inside the surface (§9): a hostile
                // size never allocates.
                let Some(rect) =
                    Rect::from_exclusive(dest).filter(|rect| rect.within(bounds.0, bounds.1))
                else {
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
            Avc420BitmapStream::decode(&mut cursor).map_err(|_| GraphicsFailure::Decoder)?;
        if stream.rectangles.len() > frames::MAX_AVC_REGIONS
            || stream.data.len() > frames::MAX_AVC_BYTES
        {
            return Err(GraphicsFailure::Decoder);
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
            .ok_or(GraphicsFailure::Decoder)?;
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

    fn slots(&self) -> (u16, usize) {
        if self.small_cache {
            (SMALL_CACHE_SLOTS, SMALL_CACHE_BYTES)
        } else {
            (CACHE_SLOTS, CACHE_BYTES)
        }
    }

    fn surface_to_cache(&mut self, store: &SurfaceToCachePdu, sink: &dyn FrameSink, ts: u64) {
        let (slots, budget) = self.slots();
        let Some(&bounds) = self.surfaces.get(&store.surface_id) else {
            return;
        };
        let Some(rect) = clipped(&store.source_rectangle, bounds) else {
            return;
        };
        if store.cache_slot == 0 || store.cache_slot > slots {
            return;
        }
        let size = (rect.width, rect.height);
        let replaced = self
            .cache
            .get(&store.cache_slot)
            .map_or(0, |old| bytes_of(*old));
        // The replaced tile's bytes are given back: `replaced` is part of `cache_bytes`.
        let total = (self.cache_bytes - replaced).checked_add(bytes_of(size));
        let Some(total) = total.filter(|total| *total <= budget) else {
            return;
        };
        let Some(message) = frames::to_cache_message(ts, store.surface_id, store.cache_slot, rect)
        else {
            return;
        };
        self.cache.insert(store.cache_slot, size);
        self.cache_bytes = total;
        sink.send(message);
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
