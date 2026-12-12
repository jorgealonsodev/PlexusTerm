//! Tight (encoding 7, `docs/vnc-prd.md` V3): fill, JPEG and zlib-compressed rectangles, decoded
//! into the shadow framebuffer ([`super::fb`]).
//!
//! # The format
//!
//! Every Tight rectangle starts with a compression-control byte. Its bits 0–3 reset zlib streams
//! 0–3 before the rectangle is read; its upper four bits say what follows:
//!
//! - `1000` **Fill**: one TPIXEL paints the whole rectangle.
//! - `1001` **JPEG**: a compact length and a JPEG blob, decoded with the pure-Rust `zune-jpeg` on
//!   the session's decode pool (P2, [`super::decode::DecodePool`]) — nothing of it depends on an
//!   earlier rectangle, so a worker may decode it while the reader goes on.
//! - `0xyz` **Basic**: bits 4–5 pick a zlib stream, bit 6 says a filter id follows (otherwise Copy):
//!   - Copy (0): one TPIXEL per pixel.
//!   - Palette (1): a colour count (1–256) and the colours as TPIXELs, then one bit per pixel for
//!     two colours (rows padded to a byte, most significant bit first) or one byte per pixel.
//!   - Gradient (2): one TPIXEL per pixel, each component the difference from the prediction
//!     `left + above − above-left` (clamped to 0..=255; outside the rectangle counts as 0).
//!
//!   Data shorter than 12 bytes is sent as is; longer data is a compact length and zlib bytes on
//!   the selected stream.
//! - Anything else (PNG, which only TightPNG servers send, and the reserved values) is refused.
//!
//! A TPIXEL is 3 bytes, red, green and blue, because the pixel format every session negotiates is
//! 32 bits per pixel, depth 24, with 8-bit channels ([`super::rfb::bgra32_pixel_format`]). It is
//! written to the shadow framebuffer as BGRX, like `Raw`.
//!
//! # The four zlib streams (P4)
//!
//! A server keeps four zlib streams for the whole session and flushes each rectangle's data with a
//! sync flush, so later rectangles continue a stream without a zlib header. [`TightState`] holds the
//! client side of those streams for the session; a stream starts on its first use and after each
//! reset bit. Those rectangles are decoded on the reader, never on the pool: their bytes only mean
//! something after every earlier rectangle of the same stream.
//!
//! # Bound checks (§9)
//!
//! - A compact length is at most 3 bytes (22 bits), and never more than [`length_cap`] of the size
//!   the rectangle needs, which is checked **before** its bytes are read or buffered.
//! - zlib output goes into a buffer of exactly the rectangle's size: a stream that inflates to less,
//!   or to more (a zlib bomb), is refused, and the excess is never kept.
//! - A palette index past the palette, and a JPEG whose size is not the rectangle's, are refused
//!   before a single pixel is written.
//!
//! Every violation is a [`VncError::Protocol`] with the stage `tight` (the format), `tightLength`
//! (a length cap), `tightZlib` (the zlib data) or `tightJpeg` (the JPEG data). The JPEG decoder runs
//! behind `catch_unwind`, so even a decoder defect ends the session instead of the backend, on the
//! reader or on a worker of the pool.

use flate2::{Decompress, FlushDecompress, Status};
use tokio::io::{AsyncRead, AsyncReadExt};
use zune_jpeg::JpegDecoder;
use zune_jpeg::zune_core::colorspace::ColorSpace;
use zune_jpeg::zune_core::options::DecoderOptions;

use crate::rdp::frames::Rect;

use super::VncError;
use super::fb::Framebuffer;
use super::rfb::io_error;

/// The largest compressed body a rectangle may announce, whatever its size (§9).
pub const MAX_COMPRESSED: usize = 16 * 1024 * 1024;
/// Data shorter than this is sent uncompressed (the Tight protocol's own constant).
const MIN_TO_COMPRESS: usize = 12;
/// The bytes of one TPIXEL: red, green, blue.
const TPIXEL: usize = 3;
/// The zlib streams a session keeps.
const STREAMS: usize = 4;
/// The fixed slack a compressed body may have over the size it decompresses to: a zlib header and
/// checksum, sync-flush markers and stored-block headers, or a JPEG's headers and tables.
const LENGTH_MARGIN: usize = 1024;

/// The most compressed bytes a rectangle needing `needed` bytes may announce: the size itself plus
/// a small margin (1/256 of it plus [`LENGTH_MARGIN`], which covers zlib's worst case and a JPEG's
/// headers), never more than [`MAX_COMPRESSED`].
pub fn length_cap(needed: usize) -> usize {
    needed
        .saturating_add(needed / 256)
        .saturating_add(LENGTH_MARGIN)
        .min(MAX_COMPRESSED)
}

/// The client side of a session's four Tight zlib streams (P4: they live for the whole session).
#[derive(Default)]
pub struct TightState {
    streams: [Option<Decompress>; STREAMS],
}

impl TightState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Drops the streams whose reset bit (bits 0–3 of the control byte) is set.
    fn reset(&mut self, control: u8) {
        for (index, stream) in self.streams.iter_mut().enumerate() {
            if control & (1 << index) != 0 {
                *stream = None;
            }
        }
    }

    /// Stream `index`, started (expecting a zlib header) when it is new or was reset.
    fn stream(&mut self, index: usize) -> &mut Decompress {
        self.streams[index].get_or_insert_with(|| Decompress::new(true))
    }
}

fn error(stage: &str) -> VncError {
    VncError::Protocol {
        stage: stage.to_string(),
    }
}

/// Reads a compact length: 1–3 bytes, 7 bits in each of the first two (whose top bit says another
/// byte follows) and 8 in the third. A length past `cap` is refused before the caller reads a byte
/// of the body.
pub async fn read_compact_length<R: AsyncRead + Unpin>(
    reader: &mut R,
    cap: usize,
) -> Result<usize, VncError> {
    let first = read_u8(reader).await?;
    let mut length = usize::from(first & 0x7F);
    if first & 0x80 != 0 {
        let second = read_u8(reader).await?;
        length |= usize::from(second & 0x7F) << 7;
        if second & 0x80 != 0 {
            let third = read_u8(reader).await?;
            length |= usize::from(third) << 14;
        }
    }
    if length > cap {
        return Err(error("tightLength"));
    }
    Ok(length)
}

async fn read_u8<R: AsyncRead + Unpin>(reader: &mut R) -> Result<u8, VncError> {
    let mut byte = [0u8; 1];
    reader.read_exact(&mut byte).await.map_err(io_error)?;
    Ok(byte[0])
}

async fn read_exact<R: AsyncRead + Unpin>(
    reader: &mut R,
    length: usize,
) -> Result<Vec<u8>, VncError> {
    let mut bytes = vec![0u8; length];
    reader.read_exact(&mut bytes).await.map_err(io_error)?;
    Ok(bytes)
}

/// The filter a Basic rectangle's data goes through.
enum Filter {
    Copy,
    /// The palette's colours, as TPIXELs.
    Palette(Vec<[u8; TPIXEL]>),
    Gradient,
}

/// Reads one Tight rectangle body (everything after the rectangle header) and writes its pixels to
/// `framebuffer`. `rect` must already be inside the framebuffer; it is checked again here, so a
/// caller cannot get it wrong. Damage is the caller's to mark, except for a JPEG, which the pool
/// marks when it applies it. Answers whether the rectangle was a JPEG: only a JPEG loses anything,
/// which is what R9's lossless refresh tracks.
///
/// A JPEG is queued on `pool` (P2) instead of being decoded here: the reader goes on with the next
/// rectangles while a worker decodes it, and every rectangle that writes pixels applies the queued
/// JPEGs first, so the server's order holds. A Tight zlib rectangle stays here: its bytes continue
/// one of the session's four streams (P4), so it cannot be decoded ahead of the reader.
pub async fn read_rect<R: AsyncRead + Unpin>(
    reader: &mut R,
    state: &mut TightState,
    framebuffer: &mut Framebuffer,
    rect: Rect,
    pool: &mut super::decode::DecodePool,
) -> Result<bool, VncError> {
    framebuffer.check(rect).map_err(|_| error("rect"))?;
    let control = read_u8(reader).await?;
    state.reset(control);
    let pixels = usize::from(rect.width) * usize::from(rect.height);
    // P2: a JPEG decoded while the reader went on is applied before this rectangle's pixels.
    if control >> 4 != 0x9 {
        pool.apply_pending(framebuffer).await?;
    }
    match control >> 4 {
        0x8 => {
            let mut rgb = [0u8; TPIXEL];
            reader.read_exact(&mut rgb).await.map_err(io_error)?;
            fill(framebuffer, rect, rgb);
            Ok(false)
        }
        0x9 => {
            let length = read_compact_length(reader, length_cap(pixels.saturating_mul(4))).await?;
            let jpeg = read_exact(reader, length).await?;
            pool.dispatch(rect, jpeg, framebuffer).await?;
            Ok(true)
        }
        basic if basic & 0x8 == 0 => {
            let stream = usize::from(basic & 0x3);
            let filter = if basic & 0x4 != 0 {
                read_filter(reader).await?
            } else {
                Filter::Copy
            };
            let needed = match &filter {
                Filter::Palette(colours) if colours.len() == 2 => {
                    usize::from(rect.width).div_ceil(8) * usize::from(rect.height)
                }
                Filter::Palette(_) => pixels,
                Filter::Copy | Filter::Gradient => pixels * TPIXEL,
            };
            let data = if needed < MIN_TO_COMPRESS {
                read_exact(reader, needed).await?
            } else {
                let length = read_compact_length(reader, length_cap(needed)).await?;
                let compressed = read_exact(reader, length).await?;
                let mut data = vec![0u8; needed];
                inflate(state.stream(stream), &compressed, &mut data)?;
                data
            };
            apply_filter(framebuffer, rect, &filter, &data)?;
            Ok(false)
        }
        _ => Err(error("tight")),
    }
}

/// The filter id after a Basic control byte with bit 6 set, and a palette's colours.
async fn read_filter<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Filter, VncError> {
    match read_u8(reader).await? {
        0 => Ok(Filter::Copy),
        1 => {
            let count = usize::from(read_u8(reader).await?) + 1;
            let bytes = read_exact(reader, count * TPIXEL).await?;
            Ok(Filter::Palette(
                bytes
                    .chunks_exact(TPIXEL)
                    .map(|rgb| [rgb[0], rgb[1], rgb[2]])
                    .collect(),
            ))
        }
        2 => Ok(Filter::Gradient),
        _ => Err(error("tight")),
    }
}

/// Inflates `input` on `stream` into exactly `out`: less output than `out` needs is refused, and so
/// is any output past it, which is decompressed into a small scratch buffer and never kept (zlib may
/// hold it back even after taking all the input, so it is asked once more). Input left over after
/// `out` is full may only be what produces nothing (a sync-flush marker), and all of it must be
/// taken, so the stream stays in step for the next rectangle.
fn inflate(stream: &mut Decompress, input: &[u8], out: &mut [u8]) -> Result<(), VncError> {
    let mut read = 0usize;
    let mut written = 0usize;
    while written < out.len() {
        let (consumed, produced, status) = step(stream, &input[read..], &mut out[written..])?;
        read += consumed;
        written += produced;
        let ended = matches!(status, Status::StreamEnd);
        if written < out.len() && (ended || (consumed == 0 && produced == 0)) {
            return Err(error("tightZlib"));
        }
    }
    let mut scratch = [0u8; 64];
    loop {
        let (consumed, produced, _) = step(stream, &input[read..], &mut scratch)?;
        if produced > 0 {
            return Err(error("tightZlib"));
        }
        read += consumed;
        if consumed == 0 {
            break;
        }
    }
    if read < input.len() {
        return Err(error("tightZlib"));
    }
    Ok(())
}

/// One call into zlib: (bytes consumed, bytes produced, status).
fn step(
    stream: &mut Decompress,
    input: &[u8],
    out: &mut [u8],
) -> Result<(usize, usize, Status), VncError> {
    let (before_in, before_out) = (stream.total_in(), stream.total_out());
    let status = stream
        .decompress(input, out, FlushDecompress::None)
        .map_err(|_| error("tightZlib"))?;
    let consumed = usize::try_from(stream.total_in() - before_in).map_err(|_| error("tightZlib"))?;
    let produced =
        usize::try_from(stream.total_out() - before_out).map_err(|_| error("tightZlib"))?;
    Ok((consumed, produced, status))
}

/// Decodes a JPEG blob to BGRA, refusing one whose size is not exactly `rect`'s before any pixel is
/// decoded: the decoder is also told the rectangle as its size limit. It is the decode the pool
/// ([`super::decode`]) runs off the reader (P2), so it takes nothing of the session but the blob.
pub(crate) fn decode_jpeg(jpeg: &[u8], rect: Rect) -> Result<Vec<u8>, VncError> {
    let (width, height) = (usize::from(rect.width), usize::from(rect.height));
    let decoded = std::panic::catch_unwind(|| {
        let options = DecoderOptions::default()
            .jpeg_set_out_colorspace(ColorSpace::BGRA)
            .set_max_width(width)
            .set_max_height(height);
        let mut decoder = JpegDecoder::new_with_options(std::io::Cursor::new(jpeg), options);
        decoder.decode_headers().ok()?;
        let info = decoder.info()?;
        if usize::from(info.width) != width || usize::from(info.height) != height {
            return None;
        }
        let mut bgra = vec![0u8; width * height * 4];
        if decoder.output_buffer_size() != Some(bgra.len()) {
            return None;
        }
        decoder.decode_into(&mut bgra).ok()?;
        Some(bgra)
    });
    decoded.ok().flatten().ok_or_else(|| error("tightJpeg"))
}

/// A TPIXEL (red, green, blue) as the shadow framebuffer holds it: BGRX, sent opaque.
fn bgrx(rgb: [u8; TPIXEL]) -> [u8; 4] {
    [rgb[2], rgb[1], rgb[0], 0xFF]
}

fn fill(framebuffer: &mut Framebuffer, rect: Rect, rgb: [u8; TPIXEL]) {
    let pixel = bgrx(rgb);
    for y in rect.y..rect.y + rect.height {
        if let Ok(row) = framebuffer.row_mut(y, rect.x, rect.width) {
            for out in row.chunks_exact_mut(4) {
                out.copy_from_slice(&pixel);
            }
        }
    }
}

/// Copies `bgra` (the rectangle's own pixels, `width * 4` bytes per row) into place, with the
/// fourth byte forced opaque.
pub(crate) fn blit(framebuffer: &mut Framebuffer, rect: Rect, bgra: &[u8]) {
    let stride = usize::from(rect.width) * 4;
    for (offset, source) in bgra.chunks_exact(stride).enumerate() {
        let Ok(offset) = u16::try_from(offset) else {
            return;
        };
        if let Ok(row) = framebuffer.row_mut(rect.y + offset, rect.x, rect.width) {
            row.copy_from_slice(source);
            for pixel in row.chunks_exact_mut(4) {
                pixel[3] = 0xFF;
            }
        }
    }
}

/// Writes a Basic rectangle's (decompressed) data through its filter. Every check happens before the
/// first pixel is written.
fn apply_filter(
    framebuffer: &mut Framebuffer,
    rect: Rect,
    filter: &Filter,
    data: &[u8],
) -> Result<(), VncError> {
    let width = usize::from(rect.width);
    match filter {
        Filter::Copy => {
            for (offset, source) in data.chunks_exact(width * TPIXEL).enumerate() {
                let row = row_at(framebuffer, rect, offset)?;
                for (out, rgb) in row.chunks_exact_mut(4).zip(source.chunks_exact(TPIXEL)) {
                    out.copy_from_slice(&bgrx([rgb[0], rgb[1], rgb[2]]));
                }
            }
        }
        Filter::Palette(colours) if colours.len() == 2 => {
            let colours = [bgrx(colours[0]), bgrx(colours[1])];
            for (offset, bits) in data.chunks_exact(width.div_ceil(8)).enumerate() {
                let row = row_at(framebuffer, rect, offset)?;
                for (x, out) in row.chunks_exact_mut(4).enumerate() {
                    let bit = (bits[x / 8] >> (7 - x % 8)) & 1;
                    out.copy_from_slice(&colours[usize::from(bit)]);
                }
            }
        }
        Filter::Palette(colours) => {
            if data.iter().any(|index| usize::from(*index) >= colours.len()) {
                return Err(error("tight"));
            }
            let colours: Vec<[u8; 4]> = colours.iter().copied().map(bgrx).collect();
            for (offset, indices) in data.chunks_exact(width).enumerate() {
                let row = row_at(framebuffer, rect, offset)?;
                for (out, index) in row.chunks_exact_mut(4).zip(indices) {
                    out.copy_from_slice(&colours[usize::from(*index)]);
                }
            }
        }
        Filter::Gradient => {
            // The previous row's decoded TPIXELs; the row above the rectangle counts as zeros.
            let mut above = vec![0u8; width * TPIXEL];
            let mut current = vec![0u8; width * TPIXEL];
            for (offset, source) in data.chunks_exact(width * TPIXEL).enumerate() {
                for x in 0..width {
                    for c in 0..TPIXEL {
                        let at = x * TPIXEL + c;
                        let up = i32::from(above[at]);
                        let (left, up_left) = if x == 0 {
                            (0, 0)
                        } else {
                            (i32::from(current[at - TPIXEL]), i32::from(above[at - TPIXEL]))
                        };
                        let predicted = (left + up - up_left).clamp(0, 255) as u8;
                        current[at] = predicted.wrapping_add(source[at]);
                    }
                }
                let row = row_at(framebuffer, rect, offset)?;
                for (out, rgb) in row.chunks_exact_mut(4).zip(current.chunks_exact(TPIXEL)) {
                    out.copy_from_slice(&bgrx([rgb[0], rgb[1], rgb[2]]));
                }
                std::mem::swap(&mut above, &mut current);
            }
        }
    }
    Ok(())
}

/// Row `offset` of `rect` in the framebuffer.
fn row_at(framebuffer: &mut Framebuffer, rect: Rect, offset: usize) -> Result<&mut [u8], VncError> {
    let offset = u16::try_from(offset).map_err(|_| error("rect"))?;
    framebuffer
        .row_mut(rect.y + offset, rect.x, rect.width)
        .map_err(|_| error("rect"))
}
