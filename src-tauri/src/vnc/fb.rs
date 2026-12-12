//! The CPU shadow framebuffer (PRD P6): the client's own copy of the server's picture, the damage
//! that has not reached the tab yet, and the messages that carry both.
//!
//! Rectangle decoders write here instead of straight into a frame message, for three reasons:
//!
//! - **`CopyRect` reads what earlier rectangles wrote.** The server's rectangles are applied in
//!   exactly the order it sent them, each `CopyRect` copying pixels that are already in the shadow
//!   buffer, so a scroll that overlaps itself is correct.
//! - **Back-pressure costs no memory.** While the tab is behind, the transport drops frames
//!   ([`crate::rdp::transport::FrameQueue`]) and asks for a resync; the shadow buffer holds every
//!   pixel, so the session answers from it in one message instead of asking the server again, and a
//!   slow tab can never grow a queue: the memory is one framebuffer, whatever the server sends.
//! - **Damage is coalesced.** Rectangles that changed since the last message are merged the way the
//!   legacy RDP path merges them ([`crate::rdp::frames::coalesce`]): never more than
//!   [`crate::rdp::frames::MAX_LEGACY_RECTS`] of them, and their bounding box past it.
//!
//! Pixels are BGRA (4 bytes) and the messages are the RDP ones (`frames::RectsMessage`,
//! `surface = 0` on P1), so the tab draws a VNC desktop with the RDP compositor unchanged. The
//! fourth byte is the pixel format's padding, not an alpha: it is sent opaque (`BGRX`).
//!
//! Sizes are bounded (1..=[`crate::rdp::frames::MAX_SIDE`] on both sides, §9): a server that
//! announces more, or a rectangle that reaches outside the framebuffer, is refused by the caller
//! before a single pixel is buffered.

use crate::rdp::frames::{self, PixelOrder, Rect};

/// The largest side of a framebuffer, and the largest rectangle, in pixels (§9).
pub const MAX_SIDE: u16 = frames::MAX_SIDE;
/// The damage rectangles kept before they collapse into their bounding box: the memory a slow tab
/// can cost depends on the framebuffer, never on how many rectangles a server sends.
pub const MAX_DAMAGE_RECTS: usize = frames::MAX_LEGACY_RECTS;
/// The bytes of one BGRA pixel.
const PIXEL_BYTES: usize = 4;

/// Why a rectangle cannot be applied.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FbError {
    /// A side is 0 or past [`MAX_SIDE`].
    TooLarge,
    /// The rectangle is empty, or reaches outside the framebuffer.
    OutOfBounds,
}

/// The picture received so far, with the damage still to be sent.
pub struct Framebuffer {
    width: u16,
    height: u16,
    pixels: Vec<u8>,
    damage: Vec<Rect>,
}

impl Framebuffer {
    /// An empty framebuffer of `width` × `height` pixels; `TooLarge` when either side is 0 or past
    /// [`MAX_SIDE`], before anything is allocated.
    pub fn new(width: u16, height: u16) -> Result<Self, FbError> {
        let sides_ok = |side: u16| side != 0 && side <= MAX_SIDE;
        if !sides_ok(width) || !sides_ok(height) {
            return Err(FbError::TooLarge);
        }
        Ok(Self {
            width,
            height,
            pixels: vec![0u8; Rect::surface_bytes(width, height)],
            damage: Vec::new(),
        })
    }

    pub fn width(&self) -> u16 {
        self.width
    }

    pub fn height(&self) -> u16 {
        self.height
    }

    /// The BGRA pixels, `width * 4` bytes per row (tests; the session sends them as damage).
    #[cfg(test)]
    pub fn pixels(&self) -> &[u8] {
        &self.pixels
    }

    /// The BGRA pixels for writing: used to read a `Raw` rectangle's full-width rows straight into
    /// their place, without an intermediate buffer.
    pub fn pixels_mut(&mut self) -> &mut [u8] {
        &mut self.pixels
    }

    /// The bytes of one row.
    pub fn stride(&self) -> usize {
        usize::from(self.width) * PIXEL_BYTES
    }

    /// Whether `rect` can be applied: not empty, and inside the framebuffer.
    pub fn check(&self, rect: Rect) -> Result<(), FbError> {
        if rect.is_empty() || !rect.within(self.width, self.height) {
            return Err(FbError::OutOfBounds);
        }
        Ok(())
    }

    /// The bytes of `width` pixels starting at (`x`, `y`) of row `y`: exactly what one `Raw`
    /// rectangle's row occupies on the wire, written in place.
    pub fn row_mut(&mut self, y: u16, x: u16, width: u16) -> Result<&mut [u8], FbError> {
        self.check(Rect {
            x,
            y,
            width,
            height: 1,
        })?;
        let stride = self.stride();
        let start = usize::from(y) * stride + usize::from(x) * PIXEL_BYTES;
        Ok(&mut self.pixels[start..start + usize::from(width) * PIXEL_BYTES])
    }

    /// Copies `source` from the current picture to (`dest_x`, `dest_y`) (`CopyRect`). The pixels are
    /// read before any of them is written, so the two rectangles may overlap in any direction: rows
    /// are walked away from each other vertically, and each row is moved as a block.
    pub fn copy_rect(&mut self, source: Rect, dest_x: u16, dest_y: u16) -> Result<(), FbError> {
        self.check(source)?;
        let dest = Rect {
            x: dest_x,
            y: dest_y,
            ..source
        };
        self.check(dest)?;
        let stride = self.stride();
        let row = usize::from(source.width) * PIXEL_BYTES;
        let from = usize::from(source.x) * PIXEL_BYTES;
        let to = usize::from(dest_x) * PIXEL_BYTES;
        // Moving down: the bottom row goes first, so it never reads a row already overwritten.
        let rows: Box<dyn Iterator<Item = u16>> = if dest_y > source.y {
            Box::new((0..source.height).rev())
        } else {
            Box::new(0..source.height)
        };
        for offset in rows {
            let read = (usize::from(source.y) + usize::from(offset)) * stride + from;
            let write = (usize::from(dest_y) + usize::from(offset)) * stride + to;
            self.pixels.copy_within(read..read + row, write);
        }
        Ok(())
    }

    /// Replaces the picture with an empty `width` × `height` one (the server's `DesktopSize`): every
    /// pixel is damaged, because the tab has nothing of the new size yet.
    pub fn resize(&mut self, width: u16, height: u16) -> Result<(), FbError> {
        if width == self.width && height == self.height {
            return Ok(());
        }
        *self = Self::new(width, height)?;
        self.damage_all();
        Ok(())
    }

    /// Marks `rect` as changed, merging it with what is already marked when that costs no more
    /// memory (the rectangle count is bounded by [`MAX_DAMAGE_RECTS`]).
    pub fn damage(&mut self, rect: Rect) {
        if rect.is_empty() || !rect.within(self.width, self.height) {
            return;
        }
        if self.damage.iter().any(|marked| marked.contains(&rect)) {
            return;
        }
        self.damage.push(rect);
        if self.damage.len() > MAX_DAMAGE_RECTS {
            self.damage = frames::coalesce(&self.damage);
        }
    }

    /// Marks the whole picture as changed (the first frame of a session, a resize, a resync).
    pub fn damage_all(&mut self) {
        self.damage.clear();
        if let Some(whole) = self.whole() {
            self.damage.push(whole);
        }
    }

    /// The whole picture as one rectangle.
    pub fn whole(&self) -> Option<Rect> {
        Some(Rect {
            x: 0,
            y: 0,
            width: self.width,
            height: self.height,
        })
        .filter(|rect| !rect.is_empty())
    }

    /// The damage as one [`frames::KIND_RECTS`] message (`surface = 0`), and nothing left to send
    /// afterwards. `None` when nothing changed.
    pub fn damage_message(&mut self, ts_ns: u64) -> Option<Vec<u8>> {
        if self.damage.is_empty() {
            return None;
        }
        let rects = frames::coalesce(&self.damage);
        self.damage.clear();
        let pixels: usize = rects
            .iter()
            .map(|rect| rect.area() as usize * PIXEL_BYTES)
            .sum();
        let mut message =
            frames::RectsMessage::new(ts_ns, (self.width, self.height), pixels, rects.len());
        for rect in rects {
            message.push_from_image(rect, &self.pixels, self.stride(), PixelOrder::Bgrx);
        }
        message.finish()
    }

    /// R9a: `area` of the picture (inside `context`, both in framebuffer coordinates) as one
    /// [`frames::KIND_SURFACE_RECTS`] message for the H.264 context's surface `surface`, in the
    /// surface's own coordinates ([`super::h264`]'s mirror). `None` when the area is not inside both.
    pub fn surface_message(
        &self,
        ts_ns: u64,
        surface: u16,
        context: Rect,
        area: Rect,
    ) -> Option<Vec<u8>> {
        if !context.contains(&area) || self.check(area).is_err() {
            return None;
        }
        let local = Rect {
            x: area.x.checked_sub(context.x)?,
            y: area.y.checked_sub(context.y)?,
            ..area
        };
        let mut message = frames::RectsMessage::for_surface(
            ts_ns,
            surface,
            (context.width, context.height),
            area.area() as usize * PIXEL_BYTES,
            1,
        );
        message.push_region(
            local,
            &self.pixels,
            self.stride(),
            (area.x, area.y),
            PixelOrder::Bgrx,
        );
        message.finish()
    }

    /// The message that (re)creates the tab's surface at this size.
    pub fn size_message(&self, ts_ns: u64) -> Vec<u8> {
        frames::size_message(ts_ns, self.width, self.height)
    }
}
