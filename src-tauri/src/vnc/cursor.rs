//! The local cursor (`docs/vnc-prd.md` R8): the server sends the pointer's shape, and the tab draws it
//! at the local pointer, so the pointer has no added latency.
//!
//! # Encodings
//!
//! `SetEncodings` asks for Cursor With Alpha (−314), then Cursor (−239), then XCursor (−240), R8's
//! order. Each arrives as a rectangle of a `FramebufferUpdate` whose position is the **hot spot** and
//! whose size is the shape's; none of them touches the framebuffer. All three become one
//! [`crate::rdp::frames::KIND_CURSOR`] message of straight (non-premultiplied) RGBA:
//!
//! - **Cursor With Alpha**: an `s32` encoding, then the shape's pixels in that encoding, as 32-bit
//!   RGBA (bytes R, G, B, A) with **pre-multiplied** alpha, which is divided out here. The PRD names
//!   no inner encoding; servers (TigerVNC, neatvnc) send `Raw`, which is the only one accepted: any
//!   other ends the session, because its length cannot be known without its decoder.
//! - **Cursor**: `width * height` pixels in the session's pixel format (BGRX, [`super::rfb`]), then a
//!   1-bit mask, most significant bit first, each row padded to a whole byte. A pixel whose mask bit
//!   is 0 is transparent.
//! - **XCursor**: the foreground and background colours (`RGB` each), then the image bitmap (1 =
//!   foreground) and the mask bitmap, laid out as Cursor's mask. A 0 × 0 shape carries neither the
//!   colours nor the bitmaps.
//!
//! # Bounds (§9)
//!
//! A shape up to 256 × 256 is accepted, 0 × 0 included (a hidden cursor). Anything larger is a
//! protocol error (`stage: "cursor"`) before a byte of it is read or allocated, so a shape costs at
//! most 256 KiB. A hot spot outside the shape is clamped into it.
//!
//! # What the tab does with it (V4)
//!
//! R8's choice between a CSS `cursor: url(…)` (shapes up to 128 × 128) and a layer moved on
//! `pointermove` (up to 256 × 256) belongs to the frontend, which lands with the embedded pane in
//! V4: this backend only sends the shape.

use tokio::io::{AsyncRead, AsyncReadExt};

use crate::rdp::frames::{self, Rect};

use super::VncError;
use super::rfb::{self, io_error};

/// The largest cursor side R8 accepts; larger shapes are refused (§9).
pub const MAX_CURSOR_SIDE: u16 = 256;

/// A cursor shape, ready for the tab.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CursorShape {
    pub width: u16,
    pub height: u16,
    pub hot_x: u16,
    pub hot_y: u16,
    /// `width * height` straight RGBA pixels, rows top to bottom.
    pub rgba: Vec<u8>,
}

impl CursorShape {
    /// The shape as one [`frames::KIND_CURSOR`] message.
    pub fn message(&self, ts_ns: u64) -> Vec<u8> {
        frames::cursor_message(
            self.width,
            self.height,
            self.hot_x,
            self.hot_y,
            &self.rgba,
            ts_ns,
        )
    }
}

/// Whether `encoding` is one of the cursor pseudo-encodings this module reads.
pub fn is_cursor_encoding(encoding: i32) -> bool {
    matches!(
        encoding,
        rfb::ENCODING_CURSOR_WITH_ALPHA | rfb::ENCODING_CURSOR | rfb::ENCODING_XCURSOR
    )
}

fn protocol() -> VncError {
    VncError::Protocol {
        stage: "cursor".to_string(),
    }
}

async fn read_exact<R: AsyncRead + Unpin>(reader: &mut R, buf: &mut [u8]) -> Result<(), VncError> {
    reader.read_exact(buf).await.map(|_| ()).map_err(io_error)
}

/// Reads the body of one cursor rectangle (`rect` is its header: the hot spot and the size) in
/// `encoding`, and answers the shape as straight RGBA. The size is checked before anything is read.
pub async fn read_cursor<R: AsyncRead + Unpin>(
    reader: &mut R,
    encoding: i32,
    rect: Rect,
) -> Result<CursorShape, VncError> {
    if rect.width > MAX_CURSOR_SIDE || rect.height > MAX_CURSOR_SIDE {
        return Err(protocol());
    }
    let pixels = usize::from(rect.width) * usize::from(rect.height);
    let rgba = match encoding {
        rfb::ENCODING_CURSOR_WITH_ALPHA => {
            let mut inner = [0u8; 4];
            read_exact(reader, &mut inner).await?;
            if i32::from_be_bytes(inner) != rfb::ENCODING_RAW {
                return Err(protocol());
            }
            let mut rgba = vec![0u8; pixels * 4];
            read_exact(reader, &mut rgba).await?;
            for pixel in rgba.chunks_exact_mut(4) {
                unpremultiply(pixel);
            }
            rgba
        }
        rfb::ENCODING_CURSOR => {
            let mut bgrx = vec![0u8; pixels * 4];
            read_exact(reader, &mut bgrx).await?;
            let mut mask = vec![0u8; mask_len(rect)];
            read_exact(reader, &mut mask).await?;
            let mut rgba = vec![0u8; pixels * 4];
            for (index, pixel) in rgba.chunks_exact_mut(4).enumerate() {
                if bit(&mask, rect.width, index) {
                    let source = &bgrx[index * 4..index * 4 + 4];
                    pixel.copy_from_slice(&[source[2], source[1], source[0], 0xFF]);
                }
            }
            rgba
        }
        rfb::ENCODING_XCURSOR => {
            if pixels == 0 {
                Vec::new()
            } else {
                let mut colours = [0u8; 6];
                read_exact(reader, &mut colours).await?;
                let mut bitmaps = vec![0u8; mask_len(rect) * 2];
                read_exact(reader, &mut bitmaps).await?;
                let (image, mask) = bitmaps.split_at(mask_len(rect));
                let mut rgba = vec![0u8; pixels * 4];
                for (index, pixel) in rgba.chunks_exact_mut(4).enumerate() {
                    if bit(mask, rect.width, index) {
                        let colour = if bit(image, rect.width, index) {
                            &colours[0..3]
                        } else {
                            &colours[3..6]
                        };
                        pixel.copy_from_slice(&[colour[0], colour[1], colour[2], 0xFF]);
                    }
                }
                rgba
            }
        }
        _ => return Err(protocol()),
    };
    Ok(CursorShape {
        width: rect.width,
        height: rect.height,
        hot_x: rect.x.min(rect.width.saturating_sub(1)),
        hot_y: rect.y.min(rect.height.saturating_sub(1)),
        rgba,
    })
}

/// The bytes of a 1-bit bitmap of `rect`'s size: each row padded to a whole byte.
fn mask_len(rect: Rect) -> usize {
    usize::from(rect.width).div_ceil(8) * usize::from(rect.height)
}

/// Bit `index` (row-major) of a 1-bit bitmap `width` pixels wide, most significant bit first.
fn bit(bitmap: &[u8], width: u16, index: usize) -> bool {
    let width = usize::from(width);
    let (row, column) = (index / width, index % width);
    let byte = bitmap[row * width.div_ceil(8) + column / 8];
    byte & (0x80 >> (column % 8)) != 0
}

/// One pre-multiplied RGBA pixel made straight, rounded to the nearest value. A transparent pixel
/// becomes all zero.
fn unpremultiply(pixel: &mut [u8]) {
    let alpha = u32::from(pixel[3]);
    if alpha == 0 {
        pixel.fill(0);
        return;
    }
    if alpha == 255 {
        return;
    }
    for channel in &mut pixel[0..3] {
        let straight = (u32::from(*channel) * 255 + alpha / 2) / alpha;
        *channel = u8::try_from(straight.min(255)).unwrap_or(u8::MAX);
    }
}
