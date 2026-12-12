//! ZRLE (encoding 16, `docs/vnc-prd.md` V5): zlib-compressed tiles with palettes and run-length
//! encoding, decoded into the shadow framebuffer ([`super::fb`]).
//!
//! # The format (RFC 6143 §7.7.6)
//!
//! A rectangle is a 4-byte big-endian length and that many bytes of one **persistent zlib stream**
//! (P4: the stream lives for the whole session, so rectangles are decoded strictly in order and a
//! later rectangle continues the stream without a zlib header). The decompressed bytes are tiles of
//! up to 64 × 64 pixels, left to right and top to bottom; the last tile of a row or column is
//! smaller.
//!
//! Each tile starts with a subencoding byte:
//!
//! - `0` **Raw**: `width * height` CPIXELs.
//! - `1` **Solid**: one CPIXEL for the whole tile.
//! - `2..=16` **Packed palette**: `n` CPIXELs, then indices packed 1 bit (n = 2), 2 bits (n = 3 or 4)
//!   or 4 bits (n = 5..=16) each, most significant bit first, every row padded to a whole byte.
//! - `128` **Plain RLE**: runs until the tile is full; each run is a CPIXEL and its length as one or
//!   more bytes, the length being one more than the sum of those bytes (a `255` byte means "another
//!   length byte follows"). Runs continue across rows.
//! - `130..=255` **Palette RLE**: a palette of `subencoding - 128` CPIXELs, then runs. A run is one
//!   index byte (a run of one), or an index with the top bit set followed by the length bytes.
//! - `17..=127` and `129` are unused, and refused.
//!
//! # CPIXEL (RFC 6143 §7.7.6)
//!
//! A CPIXEL is the whole pixel, except in a true-colour 32-bit format with a depth of 24 or less
//! whose colour bits fit in the three least or three most significant bytes: then it is those three
//! bytes. Every session negotiates [`super::rfb::bgra32_pixel_format`] (32 bits, depth 24,
//! little-endian, shifts 16/8/0), whose CPIXEL is its three least significant bytes, so the wire
//! order is blue, green, red ([`cpixel_bytes`] answers the rule for any format, [`CPIXEL`] is the
//! answer for the one this client asks for).
//!
//! # Bound checks (§9)
//!
//! - The announced length is capped by [`length_cap`] of the rectangle's raw size before a byte of
//!   it is read, and by [`MAX_COMPRESSED`] whatever the size.
//! - Decompression is streamed into an 8 KiB staging buffer, so a zlib bomb costs no memory; the
//!   total output of one rectangle is capped by [`decompressed_cap`] (plain RLE's worst case, one
//!   length byte per pixel on top of the CPIXEL, plus a palette allowance per tile: §9's w × h × 4
//!   for the three-byte CPIXEL every session negotiates), output past what the tiles need is
//!   refused, and so is a stream that ends before them.
//! - A rectangle that is empty or outside the framebuffer is refused before it is read, every tile
//!   stays inside it by construction, a palette index past its palette is refused, and so is a run
//!   longer than the pixels the tile has left.
//!
//! Every violation is a [`VncError::Protocol`] with the stage `zrle` (the format), `rect` (the
//! rectangle), `zrleLength` (the length cap), `zrleZlib` (the zlib data), `zrleData` (decompressed
//! bytes the tiles do not use), `zrlePalette` (an index) or `zrleRun` (a run length).

use tokio::io::{AsyncRead, AsyncReadExt};
use zlib_rs::{Inflate, InflateFlush};

use crate::rdp::frames::Rect;

use super::VncError;
use super::fb::Framebuffer;
use super::rfb::io_error;

/// The side of one ZRLE tile (§7.7.6).
pub const TILE_SIDE: u16 = 64;
/// The largest compressed body a rectangle may announce, whatever its size (§9).
pub const MAX_COMPRESSED: usize = 16 * 1024 * 1024;
/// The fixed slack a compressed body may have over the size it decompresses to: a zlib header and
/// checksum, sync-flush markers and stored-block headers.
const LENGTH_MARGIN: usize = 1024;
/// The bytes staged per inflate call: one call's output never has to fit a whole tile.
const STAGING: usize = 8 * 1024;
/// The window bits of a zlib stream (§7.7.6 sends zlib, header included).
const WINDOW_BITS: u8 = 15;
/// The CPIXEL of every session this client runs: see [`cpixel_bytes`].
pub const CPIXEL: usize = 3;
/// The largest palette a ZRLE tile may name (§7.7.6: 127 entries).
const MAX_PALETTE: usize = 127;

/// The most compressed bytes a rectangle needing `needed` raw bytes may announce: the size itself
/// plus a small margin (1/256 of it plus [`LENGTH_MARGIN`], which covers zlib's worst case), never
/// more than [`MAX_COMPRESSED`].
pub fn length_cap(needed: usize) -> usize {
    needed
        .saturating_add(needed / 256)
        .saturating_add(LENGTH_MARGIN)
        .min(MAX_COMPRESSED)
}

/// The most decompressed bytes one ZRLE rectangle may produce: one length byte per pixel on top of
/// the CPIXEL (plain RLE's worst case, every run one pixel long), plus a palette of up to
/// [`MAX_PALETTE`] CPIXELs and a subencoding byte for every tile. With the three-byte CPIXEL every
/// session negotiates ([`CPIXEL`]) that is §9's w × h × 4, plus the palettes.
pub fn decompressed_cap(rect: Rect, cpixel: usize) -> usize {
    let area = usize::try_from(rect.area()).unwrap_or(usize::MAX);
    area.saturating_mul(cpixel.saturating_add(1))
        .saturating_add(tiles(rect).saturating_mul(MAX_PALETTE * cpixel + 2))
}

/// How many tiles a rectangle has.
fn tiles(rect: Rect) -> usize {
    let side = usize::from(TILE_SIDE);
    let columns = usize::from(rect.width).div_ceil(side);
    let rows = usize::from(rect.height).div_ceil(side);
    columns * rows
}

/// The bytes of a CPIXEL for `format` (RFC 6143 §7.7.6): three when the format is true colour with
/// 32 bits per pixel, a depth of at most 24 and every colour bit inside the three least or three
/// most significant bytes; the whole pixel otherwise.
pub fn cpixel_bytes(format: &[u8; 16]) -> usize {
    let bits = usize::from(format[0]);
    let depth = usize::from(format[1]);
    let true_colour = format[3] != 0;
    if bits != 32 || !true_colour || depth > 24 {
        return bits / 8;
    }
    let maximum = |at: usize| u16::from_be_bytes([format[at], format[at + 1]]);
    let channels = [
        (maximum(4), usize::from(format[10])), // red
        (maximum(6), usize::from(format[11])), // green
        (maximum(8), usize::from(format[12])), // blue
    ];
    // The bits a channel's intensity uses, above its shift.
    let high = |maximum: u16, shift: usize| {
        let used = usize::try_from(u16::BITS - maximum.leading_zeros()).unwrap_or(0);
        shift.saturating_add(used)
    };
    let unused = channels.iter().any(|(maximum, _)| *maximum == 0);
    let low = channels
        .iter()
        .all(|(maximum, shift)| high(*maximum, *shift) <= 24);
    let high_three = channels
        .iter()
        .all(|(maximum, shift)| *shift >= 8 && high(*maximum, *shift) <= 32);
    if !unused && (low || high_three) {
        CPIXEL
    } else {
        bits / 8
    }
}

fn error(stage: &str) -> VncError {
    VncError::Protocol {
        stage: stage.to_string(),
    }
}

/// The client side of a session's ZRLE zlib stream (P4: one stream for the whole session).
pub struct ZrleState {
    inflate: Inflate,
    /// The bytes of a CPIXEL, from [`cpixel_bytes`] of the negotiated format.
    cpixel: usize,
}

impl Default for ZrleState {
    fn default() -> Self {
        Self::new()
    }
}

impl ZrleState {
    /// The state of a session that negotiated [`super::rfb::bgra32_pixel_format`] ([`CPIXEL`]).
    pub fn new() -> Self {
        // The format every session negotiates answers [`CPIXEL`]: the CPIXEL rule (§7.7.6) is
        // checked against the format itself instead of assumed.
        Self::with_cpixel(cpixel_bytes(&super::rfb::bgra32_pixel_format()))
    }

    /// The state for a negotiated format whose CPIXEL is `cpixel` bytes. Every session negotiates
    /// [`super::rfb::bgra32_pixel_format`], whose CPIXEL is [`CPIXEL`]; any other size this client
    /// could negotiate is the whole four-byte pixel, which [`cpixel_bytes`] answers as 4.
    pub fn with_cpixel(cpixel: usize) -> Self {
        let cpixel = if cpixel == CPIXEL { CPIXEL } else { 4 };
        Self {
            // The window and header are the literals zlib documents as valid, so this cannot panic.
            inflate: Inflate::new(true, WINDOW_BITS),
            cpixel,
        }
    }
}

/// Reads one ZRLE rectangle body and writes its pixels to `framebuffer`. `rect` must already be
/// inside the framebuffer; it is checked again here, so a caller cannot get it wrong. Damage is the
/// caller's to mark.
pub async fn read_rect<R: AsyncRead + Unpin>(
    reader: &mut R,
    state: &mut ZrleState,
    framebuffer: &mut Framebuffer,
    rect: Rect,
) -> Result<(), VncError> {
    framebuffer.check(rect).map_err(|_| error("rect"))?;
    let cpixel = state.cpixel;
    let area = usize::try_from(rect.area()).map_err(|_| error("rect"))?;
    // §9: the length is checked before a byte of the body is read or buffered.
    let mut head = [0u8; 4];
    reader.read_exact(&mut head).await.map_err(io_error)?;
    let announced = u32::from_be_bytes(head);
    let announced = usize::try_from(announced).map_err(|_| error("zrleLength"))?;
    if announced > length_cap(area.saturating_mul(cpixel)) {
        return Err(error("zrleLength"));
    }
    let mut compressed = vec![0u8; announced];
    reader.read_exact(&mut compressed).await.map_err(io_error)?;
    decode(state, &compressed, framebuffer, rect)
}

/// Decodes the decompressed bytes `compressed` inflates to, tile by tile, and checks that they are
/// exactly what the rectangle needs.
fn decode(
    state: &mut ZrleState,
    compressed: &[u8],
    framebuffer: &mut Framebuffer,
    rect: Rect,
) -> Result<(), VncError> {
    let cpixel = state.cpixel;
    let cap = decompressed_cap(rect, cpixel);
    let mut source = Inflated::new(&mut state.inflate, compressed, cap);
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
            read_tile(&mut source, framebuffer, tile, cpixel)?;
            left += width;
        }
        top += height;
    }
    source.finish()
}

fn read_tile(
    source: &mut Inflated<'_>,
    framebuffer: &mut Framebuffer,
    tile: Rect,
    cpixel: usize,
) -> Result<(), VncError> {
    let subencoding = source.u8()?;
    match subencoding {
        0 => read_raw(source, framebuffer, tile, cpixel),
        1 => {
            let mut bytes = [0u8; 4];
            source.read_exact(&mut bytes[..cpixel])?;
            fill(framebuffer, tile, pixel_of(&bytes[..cpixel]))
        }
        2..=16 => read_packed_palette(source, framebuffer, tile, cpixel, subencoding),
        128 => read_plain_rle(source, framebuffer, tile, cpixel),
        130..=255 => read_palette_rle(source, framebuffer, tile, cpixel, subencoding),
        _ => Err(error("zrle")),
    }
}

/// Raw (0): one CPIXEL per pixel, row by row.
fn read_raw(
    source: &mut Inflated<'_>,
    framebuffer: &mut Framebuffer,
    tile: Rect,
    cpixel: usize,
) -> Result<(), VncError> {
    let width = usize::from(tile.width);
    let mut pixels = vec![0u8; width * usize::from(tile.height) * cpixel];
    source.read_exact(&mut pixels)?;
    for (offset, row) in pixels.chunks_exact(width * cpixel).enumerate() {
        let y = row_of(tile, offset)?;
        let out = framebuffer
            .row_mut(y, tile.x, tile.width)
            .map_err(|_| error("rect"))?;
        for (pixel, bytes) in out
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(row.chunks_exact(cpixel))
        {
            pixel.copy_from_slice(&pixel_of(bytes));
        }
    }
    Ok(())
}

/// Packed palette (2..=16): the colours, then every pixel's index packed into 1, 2 or 4 bits, each
/// row padded to a whole byte. A row's indices are all checked before any of them is written.
fn read_packed_palette(
    source: &mut Inflated<'_>,
    framebuffer: &mut Framebuffer,
    tile: Rect,
    cpixel: usize,
    subencoding: u8,
) -> Result<(), VncError> {
    let count = usize::from(subencoding);
    let bits = match count {
        2 => 1,
        3..=4 => 2,
        _ => 4,
    };
    let mut palette = vec![0u8; count * cpixel];
    source.read_exact(&mut palette)?;
    let colours: Vec<[u8; 4]> = palette.chunks_exact(cpixel).map(pixel_of).collect();
    let width = usize::from(tile.width);
    let mask = (1usize << bits) - 1;
    let mut packed = vec![0u8; (width * bits).div_ceil(8)];
    let mut indices = Vec::with_capacity(width);
    for offset in 0..usize::from(tile.height) {
        source.read_exact(&mut packed)?;
        indices.clear();
        for column in 0..width {
            let bit = column * bits;
            let shift = 8 - bits - (bit % 8);
            let index = (usize::from(packed[bit / 8]) >> shift) & mask;
            if index >= count {
                return Err(error("zrlePalette"));
            }
            indices.push(index);
        }
        let y = row_of(tile, offset)?;
        let out = framebuffer
            .row_mut(y, tile.x, tile.width)
            .map_err(|_| error("rect"))?;
        for (pixel, index) in out.as_chunks_mut::<4>().0.iter_mut().zip(&indices) {
            pixel.copy_from_slice(&colours[*index]);
        }
    }
    Ok(())
}

/// Plain RLE (128): runs of one CPIXEL until the tile is full; runs continue across rows.
fn read_plain_rle(
    source: &mut Inflated<'_>,
    framebuffer: &mut Framebuffer,
    tile: Rect,
    cpixel: usize,
) -> Result<(), VncError> {
    let area = usize::from(tile.width) * usize::from(tile.height);
    let mut index = 0usize;
    let mut bytes = [0u8; 4];
    while index < area {
        source.read_exact(&mut bytes[..cpixel])?;
        let colour = pixel_of(&bytes[..cpixel]);
        let length = read_run(source, area - index)?;
        fill_run(framebuffer, tile, index, length, colour)?;
        index += length;
    }
    Ok(())
}

/// Palette RLE (130..=255): a palette of `subencoding - 128` colours, then runs of one index.
fn read_palette_rle(
    source: &mut Inflated<'_>,
    framebuffer: &mut Framebuffer,
    tile: Rect,
    cpixel: usize,
    subencoding: u8,
) -> Result<(), VncError> {
    let count = usize::from(subencoding) - 128;
    let mut palette = vec![0u8; count * cpixel];
    source.read_exact(&mut palette)?;
    let colours: Vec<[u8; 4]> = palette.chunks_exact(cpixel).map(pixel_of).collect();
    let area = usize::from(tile.width) * usize::from(tile.height);
    let mut index = 0usize;
    while index < area {
        let byte = source.u8()?;
        let (selected, length) = if byte & 0x80 != 0 {
            (usize::from(byte & 0x7F), read_run(source, area - index)?)
        } else {
            (usize::from(byte), 1)
        };
        if selected >= count {
            return Err(error("zrlePalette"));
        }
        if length > area - index {
            return Err(error("zrleRun"));
        }
        fill_run(framebuffer, tile, index, length, colours[selected])?;
        index += length;
    }
    Ok(())
}

/// A run length: one more than the sum of its bytes, the last of which is below 255. Every byte is
/// counted against `max`, so a stream of 255s stops as soon as the run can no longer fit.
fn read_run(source: &mut Inflated<'_>, max: usize) -> Result<usize, VncError> {
    let mut sum = 0usize;
    loop {
        let byte = source.u8()?;
        sum = sum.saturating_add(usize::from(byte));
        if byte != 255 {
            break;
        }
        if sum > max {
            return Err(error("zrleRun"));
        }
    }
    let length = sum.saturating_add(1);
    if length > max {
        return Err(error("zrleRun"));
    }
    Ok(length)
}

/// Row `offset` of `tile`, as an absolute y.
fn row_of(tile: Rect, offset: usize) -> Result<u16, VncError> {
    let offset = u16::try_from(offset).map_err(|_| error("rect"))?;
    Ok(tile.y.saturating_add(offset))
}

/// A CPIXEL as the shadow framebuffer holds a pixel: the three colour bytes it carries (blue, green,
/// red in the negotiated format) and an opaque fourth byte.
fn pixel_of(cpixel: &[u8]) -> [u8; 4] {
    let channel = |at: usize| cpixel.get(at).copied().unwrap_or(0);
    [channel(0), channel(1), channel(2), 0xFF]
}

/// A solid tile, or the background of a run.
fn fill(framebuffer: &mut Framebuffer, tile: Rect, colour: [u8; 4]) -> Result<(), VncError> {
    for offset in 0..usize::from(tile.height) {
        let y = row_of(tile, offset)?;
        let out = framebuffer
            .row_mut(y, tile.x, tile.width)
            .map_err(|_| error("rect"))?;
        for pixel in out.as_chunks_mut::<4>().0 {
            pixel.copy_from_slice(&colour);
        }
    }
    Ok(())
}

/// `length` pixels of `colour` starting at pixel `index` of the tile, across rows.
fn fill_run(
    framebuffer: &mut Framebuffer,
    tile: Rect,
    mut index: usize,
    mut length: usize,
    colour: [u8; 4],
) -> Result<(), VncError> {
    let width = usize::from(tile.width);
    while length > 0 {
        let row = u16::try_from(index / width).map_err(|_| error("zrleRun"))?;
        let column = u16::try_from(index % width).map_err(|_| error("zrleRun"))?;
        let take = (width - usize::from(column)).min(length);
        let take = u16::try_from(take).map_err(|_| error("zrleRun"))?;
        let out = framebuffer
            .row_mut(row_of(tile, usize::from(row))?, tile.x + column, take)
            .map_err(|_| error("zrleRun"))?;
        for pixel in out.as_chunks_mut::<4>().0 {
            pixel.copy_from_slice(&colour);
        }
        index += usize::from(take);
        length -= usize::from(take);
    }
    Ok(())
}

/// The decompressed bytes of one ZRLE rectangle, read through zlib a staging buffer at a time so no
/// bomb ever costs the memory its output claims: [`Inflated::new`] caps the output of the rectangle,
/// and no caller can get past the staging buffer.
struct Inflated<'a> {
    inflate: &'a mut Inflate,
    input: &'a [u8],
    /// The bytes of `input` zlib has taken.
    consumed: usize,
    buffer: Vec<u8>,
    /// The bytes of `buffer` the last zlib call produced, and how many of them were read.
    filled: usize,
    position: usize,
    cap: usize,
    /// The zlib stream's output before this rectangle: the stream lives for the session (P4).
    base_out: u64,
}

impl<'a> Inflated<'a> {
    fn new(inflate: &'a mut Inflate, input: &'a [u8], cap: usize) -> Self {
        Self {
            base_out: inflate.total_out(),
            inflate,
            input,
            consumed: 0,
            buffer: vec![0u8; STAGING],
            filled: 0,
            position: 0,
            cap,
        }
    }

    fn read_exact(&mut self, out: &mut [u8]) -> Result<(), VncError> {
        let mut filled = 0usize;
        while filled < out.len() {
            if self.position == self.filled && self.pump()? == 0 {
                // zlib had the input and the room but produced nothing: the stream stops here.
                return Err(error("zrleZlib"));
            }
            let take = (self.filled - self.position).min(out.len() - filled);
            out[filled..filled + take]
                .copy_from_slice(&self.buffer[self.position..self.position + take]);
            self.position += take;
            filled += take;
        }
        Ok(())
    }

    fn u8(&mut self) -> Result<u8, VncError> {
        let mut byte = [0u8; 1];
        self.read_exact(&mut byte)?;
        Ok(byte[0])
    }

    /// One zlib call into the staging buffer; answers the bytes it produced.
    fn pump(&mut self) -> Result<usize, VncError> {
        let before_in = self.inflate.total_in();
        let before_out = self.inflate.total_out();
        self.inflate
            .decompress(
                &self.input[self.consumed.min(self.input.len())..],
                &mut self.buffer,
                InflateFlush::NoFlush,
            )
            .map_err(|_| error("zrleZlib"))?;
        let used = usize::try_from(self.inflate.total_in().saturating_sub(before_in))
            .map_err(|_| error("zrleZlib"))?;
        let produced = usize::try_from(self.inflate.total_out().saturating_sub(before_out))
            .map_err(|_| error("zrleZlib"))?;
        self.consumed = self.consumed.saturating_add(used);
        self.position = 0;
        self.filled = produced;
        // §9: the output of one rectangle is capped, whatever the tiles ask for.
        if self.inflate.total_out().saturating_sub(self.base_out) > self.cap as u64 {
            return Err(error("zrleZlib"));
        }
        Ok(produced)
    }

    /// The tiles used the rectangle up: nothing decompressed may be left over, and what remains of
    /// the body may only be the sync-flush marker, which zlib takes without producing anything.
    fn finish(mut self) -> Result<(), VncError> {
        if self.position < self.filled {
            return Err(error("zrleData"));
        }
        while self.consumed < self.input.len() {
            let before = self.consumed;
            if self.pump()? > 0 {
                return Err(error("zrleData"));
            }
            if self.consumed == before {
                return Err(error("zrleZlib"));
            }
        }
        Ok(())
    }
}
