//! The desktop frames a session sends to its tab (PRD P1, P7, Paths A and B): binary messages, never JSON
//! or base64, in the layout P1 fixes for every path:
//!
//! ```text
//! [u8 kind][u32 surface][u64 ts_ns][payload]        (little-endian)
//! ```
//!
//! - `kind` [`KIND_SIZE`]: the surface is (re)created at `[u16 width][u16 height]`. Sent when the
//!   session starts, after every EGFX `ResetGraphics` on Path B and after a reactivation; it
//!   clears the surface.
//! - `kind` [`KIND_RECTS`]: the damaged rectangles of one frame, `[u32 count]` then for each
//!   `[u16 x][u16 y][u16 width][u16 height]` and its `width * height * 4` bytes of **BGRA**, rows top
//!   to bottom with no padding. One EGFX frame (or one legacy update PDU) is one message (P7).
//! - `kind` [`KIND_CURSOR`] (VNC only, `docs/vnc-prd.md` R8): the local cursor's shape,
//!   `[u16 width][u16 height][u16 hot_x][u16 hot_y]` then `width * height * 4` bytes of straight
//!   (non-premultiplied) **RGBA**, rows top to bottom with no padding. `surface` is 0; a 0 × 0 shape
//!   hides the cursor. RDP never sends it.
//!
//! `surface` is [`OUTPUT_SURFACE`] on Path B: IronRDP's compositor maps every EGFX surface onto the
//! graphics output, so the tab keeps one texture. `ts_ns` is the session's monotonic clock when the
//! message was built (P1: the ack echoes it in slice 12).
//!
//! Rectangles are checked against the surface before they are written: one outside it, or whose
//! pixels do not match its size, is dropped (PRD §9), never sent.
//!
//! # Path A (PRD §8.1, slice 10)
//!
//! On Path A the tab composites the EGFX surfaces itself (its Worker decodes H.264 with
//! WebCodecs, slice 11), so the session sends the graphics pipeline's own operations, each on the
//! EGFX surface it touches (`surface` is the EGFX surface id, 0–65535; the kinds above keep
//! [`OUTPUT_SURFACE`] for the legacy picture). Every rectangle is `[u16 x][u16 y][u16 width]
//! [u16 height]`, non-empty and inside its surface (or cache tile); a point is `[u16 x][u16 y]`.
//!
//! - `kind` [`KIND_AVC420`]: one H.264 access unit for `surface`, never decoded in Rust:
//!   `[rect destination][u16 count]` then `count` region rectangles, then `[u32 length]` and
//!   `length` bytes of Annex B (an AVC-format stream is converted). The tab decodes **every**
//!   chunk, in order (P3), then paints each region from the same coordinates of the decoded
//!   picture (which starts at the surface's top-left, as IronRDP reads MS-RDPEGFX 2.2.4.4). The
//!   destination is the server's, clipped to the surface; a destination that is empty or wholly
//!   outside the surface is sent as the whole surface (the chunk is still decoded, P3). A
//!   chunk whose server gave no region has the (clipped) destination as its one region; a count
//!   of 0 (every region was outside the surface) paints nothing. At most [`MAX_AVC_REGIONS`]
//!   regions and 1..=[`MAX_AVC_BYTES`] bytes.
//! - `kind` [`KIND_SURFACE_RECTS`]: pixels decoded in Rust (ClearCodec, Planar, RemoteFX
//!   Progressive, uncompressed) for `surface`, laid out as [`KIND_RECTS`] (BGRA).
//! - `kind` [`KIND_SURFACE`]: one operation, `[u8 op]` then its fields ([`op`]):
//!   - [`op::RESET`] `[u16 width][u16 height]`: the output is (re)created at that size and every
//!     surface is deleted; cache slots are kept (`ResetGraphics`). `surface` is 0.
//!   - [`op::CREATE`] `[u16 width][u16 height]` (1..=8192 each): a CREATE for an id that already
//!     exists **replaces** that surface (no DELETE is sent first): its pixels, placement and
//!     size are gone. [`op::DELETE`]. [`op::MAP`] `[point]`: the surface's top-left on the
//!     output. The origin is below 8192 on both axes but is **not** clipped to the output: a
//!     surface may reach past the output's right or bottom edge, and the tab clips it there when
//!     it composites. A surface never mapped is not shown.
//!   - [`op::FILL`] `[u8 b][u8 g][u8 r][u8 a][u16 count][rect]…`: solid fill (opaque).
//!   - [`op::COPY`] `[u16 source][rect][u16 count][point]…`: copies the source surface's
//!     rectangle to each point of `surface` (read before written, as an overlapping scroll needs).
//!   - [`op::TO_CACHE`] `[u16 slot][rect]`: the rectangle of `surface` replaces slot `slot`.
//!   - [`op::FROM_CACHE`] `[u16 slot][u16 count][point]…`: pastes the slot at each point.
//!   - [`op::EVICT`] `[u16 slot]`: empties the slot. `surface` is 0. **An EVICT always names a
//!     slot the tab holds**, never one it never received or already emptied: the session drops
//!     an eviction of any other slot (and a store for a slot the tab never got becomes one only
//!     if the tab holds it, else it is dropped silently), so the tab never has to treat an
//!     unknown slot as anything (see [`super::transport::FrameQueue`]).
//!   - [`op::END_FRAME`] `[u32 frame id]`: everything since the previous one is one frame, to
//!     present at once. `surface` is 0.
//!
//! - `kind` [`KIND_DROPPED`]: `[u32 count]`, `surface` 0: the tab fell behind and `count` paint
//!   messages (H.264 chunks, decoded rectangles, fills, copies, pastes) were dropped before it
//!   got them (a count that would pass `u32::MAX` stays there). A chunk dropped only because its
//!   surface waits for an IDR counts too. What the tab shows may be stale until the session's
//!   refresh arrives; it needs to do nothing else: every cache slot whose pixels may be stale is
//!   emptied by an explicit [`op::EVICT`], and an H.264 surface whose chunks were dropped gets no
//!   chunk until one with an IDR (NAL type 5). Slice 11 shows it (or counts it in the HUD).
//!   Overflows before the tab read the message add into it.
//!
//! On Path A the kinds above still arrive: [`KIND_SIZE`] when the session starts and after a
//! reactivation (the desktop's size, before or instead of an [`op::RESET`]; the tab sizes its
//! output to it and a later RESET replaces it), and [`KIND_RECTS`] only when the server draws
//! with legacy bitmap updates (a server without the graphics pipeline, or a resync of such a
//! desktop): those rectangles paint the output itself, under every EGFX surface.
//!
//! Operations the session cannot keep within these rules (an unknown surface or slot, a
//! rectangle or point outside its surface) are dropped, never sent ([`super::path_a`]). When the
//! tab falls behind, the queue drops paint messages but keeps the state ones ([`keeps`]); on
//! Path A it then follows the rules of [`super::transport::FrameQueue`] (H.264 resumes at an
//! IDR, stale cache stores become evictions, frame ends collapse, [`KIND_DROPPED`] is sent).

use ironrdp_pdu::geometry::{ExclusiveRectangle, InclusiveRectangle};

/// A new surface size: the payload is `[u16 width][u16 height]`.
pub const KIND_SIZE: u8 = 1;
/// One frame's rectangles (BGRA).
pub const KIND_RECTS: u8 = 2;
/// Path A: one H.264 (AVC420) access unit for an EGFX surface.
pub const KIND_AVC420: u8 = 3;
/// Path A: decoded rectangles (BGRA) for an EGFX surface.
pub const KIND_SURFACE_RECTS: u8 = 4;
/// Path A: one surface, cache or frame operation ([`op`]).
pub const KIND_SURFACE: u8 = 5;
/// Path A: paint messages were dropped because the tab fell behind (see the module docs).
pub const KIND_DROPPED: u8 = 6;
/// VNC: the local cursor's shape and hot spot, straight RGBA ([`cursor_message`]).
pub const KIND_CURSOR: u8 = 7;
/// The most region rectangles one H.264 chunk may carry; a server sending more ends the session.
pub const MAX_AVC_REGIONS: usize = 4096;
/// The largest H.264 chunk; a server sending more ends the session (PRD §9: bytes per PDU are
/// bounded).
pub const MAX_AVC_BYTES: usize = 16 * 1024 * 1024;

/// The operations of [`KIND_SURFACE`] messages.
pub mod op {
    pub const RESET: u8 = 1;
    pub const CREATE: u8 = 2;
    pub const DELETE: u8 = 3;
    pub const MAP: u8 = 4;
    pub const FILL: u8 = 5;
    pub const COPY: u8 = 6;
    pub const TO_CACHE: u8 = 7;
    pub const FROM_CACHE: u8 = 8;
    pub const EVICT: u8 = 9;
    pub const END_FRAME: u8 = 10;
}
/// Path B's only surface: the graphics output.
pub const OUTPUT_SURFACE: u32 = 0;
/// `kind` + `surface` + `ts_ns`.
pub const HEADER_LEN: usize = 1 + 4 + 8;
/// A rectangle's header: x, y, width, height.
pub const RECT_HEADER_LEN: usize = 8;
/// The largest surface side (PRD §9): a server asking for more ends the session.
pub const MAX_SIDE: u16 = 8192;
/// Above this many rectangles in one legacy update, their bounding box is sent instead: one upload
/// of a little more than changed is cheaper than thousands of tiny ones.
pub const MAX_LEGACY_RECTS: usize = 64;
/// Above this many regions in one EGFX frame, covered ones are not looked for (the check is
/// quadratic); the regions are still all sent.
const MAX_COVER_CHECK: usize = 512;

/// A rectangle in surface pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: u16,
    pub y: u16,
    pub width: u16,
    pub height: u16,
}

impl Rect {
    /// One past the right edge.
    pub fn right(&self) -> u32 {
        u32::from(self.x) + u32::from(self.width)
    }

    /// One past the bottom edge.
    pub fn bottom(&self) -> u32 {
        u32::from(self.y) + u32::from(self.height)
    }

    pub fn area(&self) -> u64 {
        u64::from(self.width) * u64::from(self.height)
    }

    pub fn is_empty(&self) -> bool {
        self.width == 0 || self.height == 0
    }

    /// Whether the rectangle lies inside a `width` × `height` surface.
    pub fn within(&self, width: u16, height: u16) -> bool {
        self.right() <= u32::from(width) && self.bottom() <= u32::from(height)
    }

    /// The part of the rectangle inside a `width` × `height` surface; `None` when nothing is.
    pub fn clip(&self, width: u16, height: u16) -> Option<Rect> {
        if self.x >= width || self.y >= height {
            return None;
        }
        // Both edges are capped by the surface's, which is a u16.
        let right = self.right().min(u32::from(width));
        let bottom = self.bottom().min(u32::from(height));
        let rect = Rect {
            x: self.x,
            y: self.y,
            width: u16::try_from(right - u32::from(self.x)).ok()?,
            height: u16::try_from(bottom - u32::from(self.y)).ok()?,
        };
        (!rect.is_empty()).then_some(rect)
    }

    /// The pixel bytes of a `width` × `height` surface (4 bytes per pixel).
    pub fn surface_bytes(width: u16, height: u16) -> usize {
        usize::from(width) * usize::from(height) * 4
    }

    /// Whether `other` lies inside this rectangle.
    pub fn contains(&self, other: &Rect) -> bool {
        self.x <= other.x
            && self.y <= other.y
            && other.right() <= self.right()
            && other.bottom() <= self.bottom()
    }

    /// Whether the two rectangles share a pixel.
    pub fn intersects(&self, other: &Rect) -> bool {
        u32::from(self.x) < other.right()
            && u32::from(other.x) < self.right()
            && u32::from(self.y) < other.bottom()
            && u32::from(other.y) < self.bottom()
    }

    /// The smallest rectangle holding both.
    pub fn union(&self, other: &Rect) -> Rect {
        let x = self.x.min(other.x);
        let y = self.y.min(other.y);
        let right = self.right().max(other.right());
        let bottom = self.bottom().max(other.bottom());
        Rect {
            x,
            y,
            // Both edges come from rectangles of u16 sides starting at a u16, and the union starts
            // at the smaller start: the difference fits unless the sum overflowed u16, which
            // `within` rules out for every rectangle this module sends.
            width: u16::try_from(right - u32::from(x)).unwrap_or(u16::MAX),
            height: u16::try_from(bottom - u32::from(y)).unwrap_or(u16::MAX),
        }
    }

    /// An EGFX region (exclusive right and bottom); `None` when it is empty or inverted.
    pub fn from_exclusive(region: &ExclusiveRectangle) -> Option<Rect> {
        let width = region.right.checked_sub(region.left)?;
        let height = region.bottom.checked_sub(region.top)?;
        let rect = Rect {
            x: region.left,
            y: region.top,
            width,
            height,
        };
        (!rect.is_empty()).then_some(rect)
    }

    /// A legacy damage region (inclusive right and bottom); `None` when it is inverted.
    pub fn from_inclusive(region: &InclusiveRectangle) -> Option<Rect> {
        let width = region.right.checked_sub(region.left)?.checked_add(1)?;
        let height = region.bottom.checked_sub(region.top)?.checked_add(1)?;
        Some(Rect {
            x: region.left,
            y: region.top,
            width,
            height,
        })
    }
}

/// How the source pixels are ordered; the wire is always BGRA.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PixelOrder {
    Bgra,
    Rgba,
    /// BGRA whose fourth byte is not an alpha: sent opaque.
    Bgrx,
}

/// The header every message starts with.
fn header(kind: u8, surface: u32, ts_ns: u64, capacity: usize) -> Vec<u8> {
    let mut buf = Vec::with_capacity(HEADER_LEN + capacity);
    buf.push(kind);
    buf.extend_from_slice(&surface.to_le_bytes());
    buf.extend_from_slice(&ts_ns.to_le_bytes());
    buf
}

/// The message that (re)creates the surface at `width` × `height`.
pub fn size_message(ts_ns: u64, width: u16, height: u16) -> Vec<u8> {
    let mut buf = header(KIND_SIZE, OUTPUT_SURFACE, ts_ns, 4);
    buf.extend_from_slice(&width.to_le_bytes());
    buf.extend_from_slice(&height.to_le_bytes());
    buf
}

/// The local cursor's shape ([`KIND_CURSOR`]): `width` × `height` straight RGBA pixels in `rgba`
/// (`width * height * 4` bytes; the caller guarantees it) with the hot spot at (`hot_x`, `hot_y`).
pub fn cursor_message(
    width: u16,
    height: u16,
    hot_x: u16,
    hot_y: u16,
    rgba: &[u8],
    ts_ns: u64,
) -> Vec<u8> {
    let mut buf = header(KIND_CURSOR, OUTPUT_SURFACE, ts_ns, 8 + rgba.len());
    for value in [width, height, hot_x, hot_y] {
        put_u16(&mut buf, value);
    }
    buf.extend_from_slice(rgba);
    buf
}

fn put_u16(buf: &mut Vec<u8>, value: u16) {
    buf.extend_from_slice(&value.to_le_bytes());
}

fn put_rect(buf: &mut Vec<u8>, rect: &Rect) {
    for value in [rect.x, rect.y, rect.width, rect.height] {
        put_u16(buf, value);
    }
}

/// A point on a surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Point {
    pub x: u16,
    pub y: u16,
}

/// One H.264 chunk for `surface` (see the module docs): `None`, and nothing is sent, when it has
/// no bytes, more than [`MAX_AVC_BYTES`], more than [`MAX_AVC_REGIONS`] regions, or a rectangle
/// that is empty.
pub fn avc420_message(
    ts_ns: u64,
    surface: u16,
    destination: Rect,
    regions: &[Rect],
    annex_b: &[u8],
) -> Option<Vec<u8>> {
    if annex_b.is_empty()
        || annex_b.len() > MAX_AVC_BYTES
        || regions.len() > MAX_AVC_REGIONS
        || destination.is_empty()
        || regions.iter().any(Rect::is_empty)
    {
        return None;
    }
    let count = u16::try_from(regions.len()).ok()?;
    let length = u32::try_from(annex_b.len()).ok()?;
    let capacity = RECT_HEADER_LEN + 2 + regions.len() * RECT_HEADER_LEN + 4 + annex_b.len();
    let mut buf = header(KIND_AVC420, u32::from(surface), ts_ns, capacity);
    put_rect(&mut buf, &destination);
    put_u16(&mut buf, count);
    for region in regions {
        put_rect(&mut buf, region);
    }
    buf.extend_from_slice(&length.to_le_bytes());
    buf.extend_from_slice(annex_b);
    Some(buf)
}

/// A [`KIND_SURFACE`] message's start: the header and the operation.
fn command(op: u8, surface: u32, ts_ns: u64, capacity: usize) -> Vec<u8> {
    let mut buf = header(KIND_SURFACE, surface, ts_ns, 1 + capacity);
    buf.push(op);
    buf
}

/// The output is (re)created at `width` × `height`; every surface is deleted.
pub fn reset_message(ts_ns: u64, width: u16, height: u16) -> Vec<u8> {
    let mut buf = command(op::RESET, 0, ts_ns, 4);
    put_u16(&mut buf, width);
    put_u16(&mut buf, height);
    buf
}

/// Surface `surface` is created at `width` × `height`.
pub fn create_message(ts_ns: u64, surface: u16, width: u16, height: u16) -> Vec<u8> {
    let mut buf = command(op::CREATE, u32::from(surface), ts_ns, 4);
    put_u16(&mut buf, width);
    put_u16(&mut buf, height);
    buf
}

/// Surface `surface` is deleted.
pub fn delete_message(ts_ns: u64, surface: u16) -> Vec<u8> {
    command(op::DELETE, u32::from(surface), ts_ns, 0)
}

/// Surface `surface` is shown with its top-left at `origin` on the output.
pub fn map_message(ts_ns: u64, surface: u16, origin: Point) -> Vec<u8> {
    let mut buf = command(op::MAP, u32::from(surface), ts_ns, 4);
    put_u16(&mut buf, origin.x);
    put_u16(&mut buf, origin.y);
    buf
}

/// `rects` of `surface` filled with `[b, g, r]`, opaque. `None` without a rectangle, or with more
/// than a count can say.
pub fn fill_message(ts_ns: u64, surface: u16, bgr: [u8; 3], rects: &[Rect]) -> Option<Vec<u8>> {
    if rects.is_empty() || rects.iter().any(Rect::is_empty) {
        return None;
    }
    let count = u16::try_from(rects.len()).ok()?;
    let mut buf = command(
        op::FILL,
        u32::from(surface),
        ts_ns,
        6 + rects.len() * RECT_HEADER_LEN,
    );
    buf.extend_from_slice(&[bgr[0], bgr[1], bgr[2], 0xFF]);
    put_u16(&mut buf, count);
    for rect in rects {
        put_rect(&mut buf, rect);
    }
    Some(buf)
}

fn put_points(buf: &mut Vec<u8>, points: &[Point]) -> Option<()> {
    put_u16(buf, u16::try_from(points.len()).ok()?);
    for point in points {
        put_u16(buf, point.x);
        put_u16(buf, point.y);
    }
    Some(())
}

/// `rect` of surface `source` copied to each of `points` on `surface`. `None` without a point,
/// or with an empty rectangle.
pub fn copy_message(
    ts_ns: u64,
    surface: u16,
    source: u16,
    rect: Rect,
    points: &[Point],
) -> Option<Vec<u8>> {
    if points.is_empty() || rect.is_empty() {
        return None;
    }
    let mut buf = command(
        op::COPY,
        u32::from(surface),
        ts_ns,
        2 + RECT_HEADER_LEN + 2 + points.len() * 4,
    );
    put_u16(&mut buf, source);
    put_rect(&mut buf, &rect);
    put_points(&mut buf, points)?;
    Some(buf)
}

/// `rect` of `surface` stored in cache slot `slot`. `None` for an empty rectangle.
pub fn to_cache_message(ts_ns: u64, surface: u16, slot: u16, rect: Rect) -> Option<Vec<u8>> {
    if rect.is_empty() {
        return None;
    }
    let mut buf = command(op::TO_CACHE, u32::from(surface), ts_ns, 2 + RECT_HEADER_LEN);
    put_u16(&mut buf, slot);
    put_rect(&mut buf, &rect);
    Some(buf)
}

/// Cache slot `slot` pasted at each of `points` on `surface`. `None` without a point.
pub fn from_cache_message(
    ts_ns: u64,
    surface: u16,
    slot: u16,
    points: &[Point],
) -> Option<Vec<u8>> {
    if points.is_empty() {
        return None;
    }
    let mut buf = command(
        op::FROM_CACHE,
        u32::from(surface),
        ts_ns,
        4 + points.len() * 4,
    );
    put_u16(&mut buf, slot);
    put_points(&mut buf, points)?;
    Some(buf)
}

/// Cache slot `slot` emptied.
pub fn evict_message(ts_ns: u64, slot: u16) -> Vec<u8> {
    let mut buf = command(op::EVICT, 0, ts_ns, 2);
    put_u16(&mut buf, slot);
    buf
}

/// EGFX frame `frame_id` is complete.
pub fn end_frame_message(ts_ns: u64, frame_id: u32) -> Vec<u8> {
    let mut buf = command(op::END_FRAME, 0, ts_ns, 4);
    buf.extend_from_slice(&frame_id.to_le_bytes());
    buf
}

/// `count` paint messages were dropped before the tab got them ([`KIND_DROPPED`]).
pub fn dropped_message(ts_ns: u64, count: u32) -> Vec<u8> {
    let mut buf = header(KIND_DROPPED, 0, ts_ns, 4);
    buf.extend_from_slice(&count.to_le_bytes());
    buf
}

/// Rewrites the count of a [`dropped_message`] in place: `added` more were dropped (the count
/// stays at `u32::MAX` past it). Nothing happens to another message.
pub fn add_dropped(message: &mut [u8], added: u32) {
    if message.first() != Some(&KIND_DROPPED) {
        return;
    }
    if let Some(field) = message.get_mut(HEADER_LEN..HEADER_LEN + 4) {
        let mut count = [0u8; 4];
        count.copy_from_slice(field);
        let count = u32::from_le_bytes(count).saturating_add(added);
        field.copy_from_slice(&count.to_le_bytes());
    }
}

/// The [`op`] of a [`KIND_SURFACE`] message; `None` for any other.
pub fn op_of(message: &[u8]) -> Option<u8> {
    (message.first() == Some(&KIND_SURFACE))
        .then(|| message.get(HEADER_LEN).copied())
        .flatten()
}

/// The frame id of an [`op::END_FRAME`] message; `None` for any other.
pub fn end_frame_id(message: &[u8]) -> Option<u32> {
    if op_of(message) != Some(op::END_FRAME) {
        return None;
    }
    let bytes = message.get(HEADER_LEN + 1..HEADER_LEN + 5)?;
    Some(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

/// The `ts_ns` field of a message's header.
pub fn ts_of(message: &[u8]) -> Option<u64> {
    let bytes: [u8; 8] = message.get(5..HEADER_LEN)?.try_into().ok()?;
    Some(u64::from_le_bytes(bytes))
}

/// The `surface` field of a message's header.
pub fn surface_of(message: &[u8]) -> Option<u32> {
    let bytes = message.get(1..5)?;
    Some(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

/// The slot of an [`op::TO_CACHE`] message; `None` for any other.
pub fn to_cache_slot(message: &[u8]) -> Option<u16> {
    if op_of(message) != Some(op::TO_CACHE) {
        return None;
    }
    let bytes = message.get(HEADER_LEN + 1..HEADER_LEN + 3)?;
    Some(u16::from_le_bytes([bytes[0], bytes[1]]))
}

/// The slot an [`op::EVICT`] message empties; `None` for any other.
pub fn evict_slot(message: &[u8]) -> Option<u16> {
    if op_of(message) != Some(op::EVICT) {
        return None;
    }
    let bytes = message.get(HEADER_LEN + 1..HEADER_LEN + 3)?;
    Some(u16::from_le_bytes([bytes[0], bytes[1]]))
}

fn u16_at(message: &[u8], at: usize) -> Option<u16> {
    let bytes = message.get(at..at + 2)?;
    Some(u16::from_le_bytes([bytes[0], bytes[1]]))
}

fn rect_at(message: &[u8], at: usize) -> Option<Rect> {
    let [x, y, width, height] = [0, 2, 4, 6].map(|offset| u16_at(message, at + offset));
    Some(Rect {
        x: x?,
        y: y?,
        width: width?,
        height: height?,
    })
}

/// `count` rectangles from `at`, each followed by its BGRA pixels when `pixels`.
fn rects_at(message: &[u8], mut at: usize, count: usize, pixels: bool) -> Option<Vec<Rect>> {
    let mut rects = Vec::new();
    for _ in 0..count {
        let rect = rect_at(message, at)?;
        at += RECT_HEADER_LEN + if pixels { rect.area() as usize * 4 } else { 0 };
        rects.push(rect);
    }
    Some(rects)
}

/// The rectangles of `size` placed at the `[u16 count][point]…` from `at`.
fn placed_at(message: &[u8], at: usize, size: Option<Rect>) -> Option<Vec<Rect>> {
    let size = size?;
    (0..usize::from(u16_at(message, at)?))
        .map(|index| {
            let x = u16_at(message, at + 2 + index * 4)?;
            let y = u16_at(message, at + 4 + index * 4)?;
            Some(Rect { x, y, ..size })
        })
        .collect()
}

/// The slot of an [`op::TO_CACHE`] message and the rectangle of its surface it stores; `None`
/// for any other.
pub fn to_cache_rect(message: &[u8]) -> Option<(u16, Rect)> {
    Some((to_cache_slot(message)?, rect_at(message, HEADER_LEN + 3)?))
}

/// The source surface and rectangle of an [`op::COPY`] message; `None` for any other.
pub fn copy_source(message: &[u8]) -> Option<(u32, Rect)> {
    let source = u16_at(message, HEADER_LEN + 1).filter(|_| op_of(message) == Some(op::COPY))?;
    Some((source.into(), rect_at(message, HEADER_LEN + 3)?))
}

/// The rectangles a Path A paint message draws on its surface (an H.264 chunk's regions, decoded
/// rectangles, fills, copies, pastes); `None` for any other message. A paste's have its slot's
/// size, `slot_size`; one whose size is unknown, or a malformed message, draws everywhere.
pub fn painted(message: &[u8], slot_size: impl Fn(u16) -> Option<Rect>) -> Option<Vec<Rect>> {
    const EVERYWHERE: Rect = Rect {
        x: 0,
        y: 0,
        width: u16::MAX,
        height: u16::MAX,
    };
    let at = HEADER_LEN + 1;
    let rects = match (*message.first()?, op_of(message)) {
        (KIND_AVC420, _) => {
            let at = HEADER_LEN + RECT_HEADER_LEN;
            u16_at(message, at).and_then(|count| rects_at(message, at + 2, count.into(), false))
        }
        (KIND_SURFACE_RECTS, _) => message
            .get(HEADER_LEN..HEADER_LEN + 4)
            .and_then(|count| usize::try_from(u32::from_le_bytes(count.try_into().ok()?)).ok())
            .and_then(|count| rects_at(message, HEADER_LEN + 4, count, true)),
        (_, Some(op::FILL)) => {
            u16_at(message, at + 4).and_then(|count| rects_at(message, at + 6, count.into(), false))
        }
        (_, Some(op::COPY)) => placed_at(message, at + 10, rect_at(message, at + 2)),
        (_, Some(op::FROM_CACHE)) => placed_at(
            message,
            at + 2,
            u16_at(message, at).map(|slot| slot_size(slot).unwrap_or(EVERYWHERE)),
        ),
        _ => return None,
    };
    Some(rects.unwrap_or_else(|| vec![EVERYWHERE]))
}

/// The Annex B bytes of a [`KIND_AVC420`] message; `None` for any other, or a malformed one.
fn annex_b_of(message: &[u8]) -> Option<&[u8]> {
    if message.first() != Some(&KIND_AVC420) {
        return None;
    }
    let at = HEADER_LEN + RECT_HEADER_LEN;
    let count = message.get(at..at + 2)?;
    let count = usize::from(u16::from_le_bytes([count[0], count[1]]));
    let length_at = at + 2 + count * RECT_HEADER_LEN;
    let length = message.get(length_at..length_at + 4)?;
    let length = usize::try_from(u32::from_le_bytes([
        length[0], length[1], length[2], length[3],
    ]))
    .ok()?;
    message.get(length_at + 4..length_at + 4 + length)
}

/// Whether Annex B `bytes` hold an IDR slice (NAL unit type 5): a picture the decoder can start
/// from (P3). Reads each NAL unit's header after its start code; never the slice data.
pub fn annex_b_has_idr(bytes: &[u8]) -> bool {
    // A start code is 00 00 01 (a 4-byte one ends the same way); the NAL header follows it.
    bytes
        .windows(4)
        .any(|window| window[..3] == [0, 0, 1] && window[3] & 0x1F == 5)
}

/// Whether a [`KIND_AVC420`] message carries an IDR ([`annex_b_has_idr`]).
pub fn avc_has_idr(message: &[u8]) -> bool {
    annex_b_of(message).is_some_and(annex_b_has_idr)
}

/// Whether a queued message must reach the tab even when it falls behind: the surface sizes and,
/// on Path A, every operation that changes what later ones refer to (the output, surfaces, their
/// placement, cache slots) and frame ends. Paint messages (rectangles, H.264, fills, copies,
/// pastes) may be dropped: the session then asks for the whole desktop again.
pub fn keeps(message: &[u8]) -> bool {
    match message.first() {
        Some(&(KIND_SIZE | KIND_DROPPED)) => true,
        Some(&KIND_SURFACE) => matches!(
            message.get(HEADER_LEN),
            Some(
                &(op::RESET
                    | op::CREATE
                    | op::DELETE
                    | op::MAP
                    | op::TO_CACHE
                    | op::EVICT
                    | op::END_FRAME)
            )
        ),
        _ => false,
    }
}

/// One frame's rectangles, built into a single buffer: the pixels are copied once, from the
/// decoder's buffer into the message (P7's first copy), swapped to BGRA on the way.
pub struct RectsMessage {
    buf: Vec<u8>,
    count: u32,
    surface: (u16, u16),
}

impl RectsMessage {
    /// [`Self::new`] for EGFX surface `surface_id` on Path A ([`KIND_SURFACE_RECTS`]);
    /// `surface` is its (width, height).
    pub fn for_surface(
        ts_ns: u64,
        surface_id: u16,
        surface: (u16, u16),
        capacity: usize,
        rects: usize,
    ) -> Self {
        let mut message = Self::new(ts_ns, surface, capacity, rects);
        message.buf[0] = KIND_SURFACE_RECTS;
        message.buf[1..5].copy_from_slice(&u32::from(surface_id).to_le_bytes());
        message
    }

    /// A message for a `surface` = (width, height) surface; `capacity` is the pixel bytes expected
    /// and `rects` the rectangles. It reserves those pixels, capped at the surface's own (PRD §9),
    /// plus each rectangle's header, so a message that fits is written without growing (one
    /// rectangle over the whole surface is never reserved twice, A1). A larger message grows as
    /// rectangles are actually added.
    pub fn new(ts_ns: u64, surface: (u16, u16), capacity: usize, rects: usize) -> Self {
        let pixels = capacity.min(Rect::surface_bytes(surface.0, surface.1));
        // A rectangle covers at least one pixel: no more headers than the surface has pixels.
        let pixel_count = usize::from(surface.0) * usize::from(surface.1);
        let headers = rects.min(pixel_count).saturating_mul(RECT_HEADER_LEN);
        let mut buf = header(
            KIND_RECTS,
            OUTPUT_SURFACE,
            ts_ns,
            4 + pixels.saturating_add(headers),
        );
        buf.extend_from_slice(&0u32.to_le_bytes());
        Self {
            buf,
            count: 0,
            surface,
        }
    }

    /// Adds `rect` from tightly packed rows (`rect.width * 4` bytes each). False, and nothing is
    /// added, when the rectangle is empty, outside the surface or `pixels` has another size.
    pub fn push_tight(&mut self, rect: Rect, pixels: &[u8], order: PixelOrder) -> bool {
        let row = usize::from(rect.width) * 4;
        if !self.fits(&rect) || pixels.len() != row * usize::from(rect.height) {
            return false;
        }
        self.push_rows(rect, pixels.chunks_exact(row), order)
    }

    /// Adds `rect` from a full image of `stride` bytes per row (4 bytes per pixel). False, and
    /// nothing is added, when the rectangle is empty, outside the surface or outside `data`.
    pub fn push_from_image(
        &mut self,
        rect: Rect,
        data: &[u8],
        stride: usize,
        order: PixelOrder,
    ) -> bool {
        self.push_region(rect, data, stride, (rect.x, rect.y), order)
    }

    /// Adds `rect` from an image of `stride` bytes per row (4 bytes per pixel) whose pixels for it
    /// start at `source` = (x, y) in that image. False, and nothing is added, when the rectangle
    /// is empty, outside the surface or its source outside `data`.
    pub fn push_region(
        &mut self,
        rect: Rect,
        data: &[u8],
        stride: usize,
        source: (u16, u16),
        order: PixelOrder,
    ) -> bool {
        if !self.fits(&rect) {
            return false;
        }
        let row = usize::from(rect.width) * 4;
        let left = usize::from(source.0) * 4;
        let top = usize::from(source.1);
        let height = usize::from(rect.height);
        // The last byte read is at (bottom - 1) * stride + left + row; `fits` made height >= 1.
        let end = (top + height - 1)
            .checked_mul(stride)
            .and_then(|start| start.checked_add(left + row));
        if left + row > stride || end.is_none_or(|end| end > data.len()) {
            return false;
        }
        let rows = (top..top + height).map(|y| &data[y * stride + left..y * stride + left + row]);
        self.push_rows(rect, rows, order)
    }

    /// Whether `rect` can be added: not empty, inside the surface, and the count still fits.
    fn fits(&self, rect: &Rect) -> bool {
        !rect.is_empty() && rect.within(self.surface.0, self.surface.1) && self.count < u32::MAX
    }

    /// Writes the rectangle's header and its rows, as BGRA.
    fn push_rows<'a>(
        &mut self,
        rect: Rect,
        rows: impl Iterator<Item = &'a [u8]>,
        order: PixelOrder,
    ) -> bool {
        self.buf
            .reserve(RECT_HEADER_LEN + usize::from(rect.width) * usize::from(rect.height) * 4);
        for value in [rect.x, rect.y, rect.width, rect.height] {
            self.buf.extend_from_slice(&value.to_le_bytes());
        }
        for row in rows {
            match order {
                PixelOrder::Bgra => self.buf.extend_from_slice(row),
                PixelOrder::Rgba => {
                    // Rows hold whole pixels (checked by the callers), so nothing is left over.
                    let (pixels, _) = row.as_chunks::<4>();
                    for [r, g, b, a] in pixels {
                        self.buf.extend_from_slice(&[*b, *g, *r, *a]);
                    }
                }
                PixelOrder::Bgrx => {
                    let (pixels, _) = row.as_chunks::<4>();
                    for [b, g, r, _] in pixels {
                        self.buf.extend_from_slice(&[*b, *g, *r, 0xFF]);
                    }
                }
            }
        }
        self.count += 1;
        true
    }

    /// The rectangles added so far.
    #[cfg(test)]
    pub fn len(&self) -> u32 {
        self.count
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.count == 0
    }

    /// The finished message, or `None` when no rectangle was added (nothing to send).
    pub fn finish(mut self) -> Option<Vec<u8>> {
        if self.count == 0 {
            return None;
        }
        self.buf[HEADER_LEN..HEADER_LEN + 4].copy_from_slice(&self.count.to_le_bytes());
        Some(self.buf)
    }
}

/// The legacy path's damage, coalesced: rectangles inside another are dropped, two are merged when
/// their bounding box is no larger than both together (overlapping or side by side), and more than
/// [`MAX_LEGACY_RECTS`] become their bounding box. The pixels come from the full image, so a merged
/// rectangle is always correct. Callers clip the rectangles to the image first
/// ([`Rect::clip`]): a merge with one outside it would be dropped whole, or be huge.
pub fn coalesce(rects: &[Rect]) -> Vec<Rect> {
    let rects: Vec<Rect> = rects
        .iter()
        .copied()
        .filter(|rect| !rect.is_empty())
        .collect();
    if rects.len() > MAX_LEGACY_RECTS {
        return bounding_box(&rects).into_iter().collect();
    }
    let mut out: Vec<Rect> = Vec::with_capacity(rects.len());
    for rect in rects {
        let mut current = rect;
        // Each merge removes one rectangle from `out`, so this ends.
        while let Some(index) = out.iter().position(|other| worth_merging(other, &current)) {
            current = out.swap_remove(index).union(&current);
        }
        out.push(current);
    }
    out
}

/// Whether one upload of both rectangles' bounding box costs no more than the two.
fn worth_merging(a: &Rect, b: &Rect) -> bool {
    a.union(b).area() <= a.area() + b.area()
}

/// The smallest rectangle holding every one of `rects`.
pub fn bounding_box(rects: &[Rect]) -> Option<Rect> {
    let (first, rest) = rects.split_first()?;
    Some(rest.iter().fold(*first, |acc, rect| acc.union(rect)))
}

/// The regions drained from the compositor (one EGFX frame, or several drained together, in order)
/// without the ones a **later** region covers: the tab paints them in order, so a covered one would
/// be painted over anyway. A region covered only by an earlier one is kept: the earlier region may
/// come from an earlier frame and hold older pixels, so dropping the later one would lose newer
/// pixels (B2).
pub fn drop_covered<T>(regions: Vec<(Rect, T)>) -> Vec<(Rect, T)> {
    if regions.len() > MAX_COVER_CHECK {
        return regions;
    }
    let rects: Vec<Rect> = regions.iter().map(|(rect, _)| *rect).collect();
    regions
        .into_iter()
        .enumerate()
        .filter(|(index, (rect, _))| {
            !rects
                .iter()
                .enumerate()
                .any(|(other, cover)| other > *index && cover.contains(rect))
        })
        .map(|(_, region)| region)
        .collect()
}
