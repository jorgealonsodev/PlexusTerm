//! Hextile (encoding 5, `docs/vnc-prd.md` V5): 16 × 16 tiles of a background with RRE subrectangles,
//! decoded straight from the socket into the shadow framebuffer ([`super::fb`]).
//!
//! # The format (RFC 6143 §7.7.4)
//!
//! The rectangle is split into 16 × 16 tiles, left to right and top to bottom; the last tile of a row
//! or column is smaller. Each tile starts with a subencoding mask byte:
//!
//! - **Raw** (`1`): `width * height` pixels in the session's pixel format (BGRX,
//!   [`super::rfb::bgra32_pixel_format`]) follow, and the tile's colours are not kept.
//! - **BackgroundSpecified** (`2`): a background pixel follows. The first non-raw tile of a
//!   rectangle must set it; later tiles may carry the previous one over, but not across a raw tile.
//! - **ForegroundSpecified** (`4`): a foreground pixel follows, for every subrectangle of the tile.
//!   It may not be set together with **SubrectsColoured**.
//! - **AnySubrects** (`8`): a count byte and that many subrectangles follow. Without it the tile is
//!   its whole background.
//! - **SubrectsColoured** (`16`): each subrectangle carries its own pixel. A tile that sets it may not
//!   pass its foreground on.
//!
//! A subrectangle is two bytes: the high nibble of the first is its x and the low nibble its y; the
//! high nibble of the second is its width minus one, the low nibble its height minus one. Without
//! **SubrectsColoured** all of them use the tile's foreground. **SubrectsColoured** without
//! **AnySubrects** names no subrectangle at all, so the bit means nothing and the tile is its
//! background.
//!
//! # Bound checks (§9)
//!
//! - A rectangle that is empty or reaches outside the framebuffer is refused before a byte of it is
//!   read, and no pixel outside it is ever written: every tile is inside the rectangle by
//!   construction.
//! - A subrectangle whose x and width or y and height leave its tile is refused before a pixel of it
//!   is written, as is a tile that would need a background or foreground that no earlier tile left
//!   valid (RFC 6143 §7.7.4's carry-over rules).
//! - A raw tile reads at most 16 × 16 pixels, so no tile allocates anything.
//!
//! Every violation is a [`VncError::Protocol`] with the stage `hextile` (the mask and the carry-over
//! rules) or `hextileSubrect` (a subrectangle's position or size).

use tokio::io::{AsyncRead, AsyncReadExt};

use crate::rdp::frames::Rect;

use super::VncError;
use super::fb::Framebuffer;
use super::rfb::io_error;

/// The side of one Hextile tile (§7.7.4).
pub const TILE_SIDE: u16 = 16;
/// Subencoding bit: the tile's pixels are sent as they are.
pub const RAW: u8 = 1;
/// Subencoding bit: a background pixel follows.
pub const BACKGROUND_SPECIFIED: u8 = 2;
/// Subencoding bit: a foreground pixel follows.
pub const FOREGROUND_SPECIFIED: u8 = 4;
/// Subencoding bit: a count byte and subrectangles follow.
pub const ANY_SUBRECTS: u8 = 8;
/// Subencoding bit: every subrectangle carries its own pixel.
pub const SUBRECTS_COLOURED: u8 = 16;
/// The bytes of one pixel in the session's format (BGRX).
const PIXEL: usize = 4;

fn error(stage: &str) -> VncError {
    VncError::Protocol {
        stage: stage.to_string(),
    }
}

/// Reads one Hextile rectangle and writes its pixels to `framebuffer`. `rect` must already be inside
/// the framebuffer; it is checked again here, so a caller cannot get it wrong. Damage is the
/// caller's to mark.
pub async fn read_rect<R: AsyncRead + Unpin>(
    reader: &mut R,
    framebuffer: &mut Framebuffer,
    rect: Rect,
) -> Result<(), VncError> {
    framebuffer.check(rect).map_err(|_| error("rect"))?;
    let mut carried = Carried::default();
    let mut top = 0u16;
    while top < rect.height {
        let height = (rect.height - top).min(TILE_SIDE);
        let mut left = 0u16;
        while left < rect.width {
            let width = (rect.width - left).min(TILE_SIDE);
            let tile = Rect {
                x: rect.x + left,
                y: rect.y + top,
                width,
                height,
            };
            read_tile(reader, framebuffer, tile, &mut carried).await?;
            left += width;
        }
        top += height;
    }
    Ok(())
}

/// The colours a tile may carry over to the next one (RFC 6143 §7.7.4). A raw tile carries nothing;
/// a tile with coloured subrectangles keeps its background but not its foreground.
#[derive(Default)]
struct Carried {
    background: Option<[u8; 4]>,
    foreground: Option<[u8; 4]>,
}

async fn read_tile<R: AsyncRead + Unpin>(
    reader: &mut R,
    framebuffer: &mut Framebuffer,
    tile: Rect,
    carried: &mut Carried,
) -> Result<(), VncError> {
    let mask = read_u8(reader).await?;
    if mask & RAW != 0 {
        read_raw(reader, framebuffer, tile).await?;
        *carried = Carried::default();
        return Ok(());
    }
    let any = mask & ANY_SUBRECTS != 0;
    let coloured = any && mask & SUBRECTS_COLOURED != 0;
    let background = match mask & BACKGROUND_SPECIFIED != 0 {
        true => read_pixel(reader).await?,
        false => carried.background.ok_or_else(|| error("hextile"))?,
    };
    let foreground = if mask & FOREGROUND_SPECIFIED != 0 {
        if coloured {
            // RFC 6143 §7.7.4: the two bits contradict each other.
            return Err(error("hextile"));
        }
        Some(read_pixel(reader).await?)
    } else {
        carried.foreground
    };
    fill(framebuffer, tile, background)?;
    if any {
        let count = read_u8(reader).await?;
        // Every subrectangle needs a colour: its own, or the foreground this tile carries. A count
        // of zero needs none, which is why the carry-over is only checked when there is one.
        if count > 0 && !coloured && foreground.is_none() {
            return Err(error("hextile"));
        }
        for _ in 0..count {
            let colour = match (coloured, foreground) {
                (true, _) => read_pixel(reader).await?,
                (false, Some(colour)) => colour,
                (false, None) => return Err(error("hextile")),
            };
            let position = read_u8(reader).await?;
            let size = read_u8(reader).await?;
            let (x, y) = (position >> 4, position & 0x0F);
            let (width, height) = ((size >> 4) + 1, (size & 0x0F) + 1);
            // §9: a subrectangle may not leave its tile, whatever its position or size.
            if u16::from(x) + u16::from(width) > tile.width
                || u16::from(y) + u16::from(height) > tile.height
            {
                return Err(error("hextileSubrect"));
            }
            fill_subrect(framebuffer, tile, (x, y), (width, height), colour)?;
        }
    }
    carried.background = Some(background);
    carried.foreground = match coloured {
        true => None,
        false => foreground,
    };
    Ok(())
}

async fn read_u8<R: AsyncRead + Unpin>(reader: &mut R) -> Result<u8, VncError> {
    let mut byte = [0u8; 1];
    reader.read_exact(&mut byte).await.map_err(io_error)?;
    Ok(byte[0])
}

/// One `PIXEL` of the session's format (BGRX): its fourth byte is padding, and the shadow
/// framebuffer sends every pixel opaque.
async fn read_pixel<R: AsyncRead + Unpin>(reader: &mut R) -> Result<[u8; 4], VncError> {
    let mut pixel = [0u8; PIXEL];
    reader.read_exact(&mut pixel).await.map_err(io_error)?;
    Ok([pixel[0], pixel[1], pixel[2], 0xFF])
}

/// Raw (1): the tile's pixels, row by row.
async fn read_raw<R: AsyncRead + Unpin>(
    reader: &mut R,
    framebuffer: &mut Framebuffer,
    tile: Rect,
) -> Result<(), VncError> {
    let width = usize::from(tile.width);
    let mut row = vec![0u8; width * PIXEL];
    for offset in 0..tile.height {
        reader.read_exact(&mut row).await.map_err(io_error)?;
        let out = framebuffer
            .row_mut(tile.y + offset, tile.x, tile.width)
            .map_err(|_| error("rect"))?;
        for (pixel, source) in out
            .as_chunks_mut::<PIXEL>()
            .0
            .iter_mut()
            .zip(row.as_chunks::<PIXEL>().0)
        {
            pixel.copy_from_slice(&[source[0], source[1], source[2], 0xFF]);
        }
    }
    Ok(())
}

/// Fills the whole tile with its background.
fn fill(framebuffer: &mut Framebuffer, tile: Rect, colour: [u8; 4]) -> Result<(), VncError> {
    for offset in 0..tile.height {
        let out = framebuffer
            .row_mut(tile.y + offset, tile.x, tile.width)
            .map_err(|_| error("rect"))?;
        for pixel in out.as_chunks_mut::<PIXEL>().0 {
            pixel.copy_from_slice(&colour);
        }
    }
    Ok(())
}

/// Fills `width` × `height` pixels at (`x`, `y`) of `tile`; the caller bounds them to the tile.
fn fill_subrect(
    framebuffer: &mut Framebuffer,
    tile: Rect,
    position: (u8, u8),
    size: (u8, u8),
    colour: [u8; 4],
) -> Result<(), VncError> {
    let (x, y) = position;
    let (width, height) = size;
    for row in 0..u16::from(height) {
        let out = framebuffer
            .row_mut(
                tile.y + u16::from(y) + row,
                tile.x + u16::from(x),
                u16::from(width),
            )
            .map_err(|_| error("hextileSubrect"))?;
        for pixel in out.as_chunks_mut::<PIXEL>().0 {
            pixel.copy_from_slice(&colour);
        }
    }
    Ok(())
}
