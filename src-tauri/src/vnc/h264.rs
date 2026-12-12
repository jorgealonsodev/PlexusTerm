//! Open H.264 (`docs/vnc-prd.md` R9a, V11): the server's H.264 rectangles, forwarded to the tab's
//! WebCodecs decoder as RDP Path A chunks ([`crate::rdp::frames::KIND_AVC420`]) and **never decoded
//! here**.
//!
//! # The encoding (rfbproto "Open H.264", encoding 50)
//!
//! A rectangle's body is `[u32 length][u32 flags]` (big-endian) then `length` bytes of Annex B. Each
//! rectangle belongs to a decoder **context** keyed by its position and size; [`RESET_CONTEXT`]
//! resets that rectangle's context before its data is decoded and [`RESET_ALL_CONTEXTS`] resets every
//! one. A body with no data only applies its flags. Any other flag bit, data past [`MAX_DATA`]
//! (16 MiB, checked before anything is allocated), and a rectangle that is empty or reaches outside
//! the framebuffer (which is at most 8192 a side) end the session with the `h264` protocol stage
//! ([`failure`]); none of them reads the data first (§9).
//!
//! # On the tab's transport (P1, rdp-prd Path A)
//!
//! Every context is one EGFX-style surface, so the tab runs one decoder per context (R9a) with the
//! code RDP's Path A already has: a new context is [`frames::op::CREATE`]d at the rectangle's size
//! and [`frames::op::MAP`]ped at its position, and each data is one `KIND_AVC420` chunk on that
//! surface whose destination and only region are the whole surface (the decoded picture *is* the
//! rectangle). A reset deletes the context's surface ([`frames::op::DELETE`]) and a later data
//! creates it again; ids are 1..=[`MAX_CONTEXTS`] (0 is the output's), and past that many contexts
//! the one used least recently is deleted first, so a server cannot make the tab hold unbounded
//! decoders. A desktop resize deletes every context ([`Contexts::clear`]).
//!
//! # Ordering with the other encodings
//!
//! The other encodings keep painting the CPU shadow framebuffer, which reaches the tab as
//! `KIND_RECTS` on the output, *under* every surface. An H.264 region is therefore authoritative
//! until a non-H.264 rectangle paints over it: then the part it covers is also painted on the
//! context's surface (a `KIND_SURFACE_RECTS` "mirror" from the shadow framebuffer, [`Op::Mirror`]),
//! so the last writer normally wins pixel by pixel (see vnc-prd §10a V11 for the tab-side limit), until the context's next chunk paints over it again. The
//! context itself (and its decoder's reference pictures) is untouched. One update's H.264 messages
//! follow its `KIND_SIZE` and `KIND_RECTS`, in the server's order among themselves. A `CopyRect`
//! whose source lies under an H.264 region copies the shadow framebuffer's pixels there, which the
//! H.264 data never reached: H.264 servers (wayvnc) do not mix it with `CopyRect`.
//!
//! # Drops and recovery
//!
//! The transport's Path A rules apply unchanged ([`crate::rdp::transport::FrameQueue`]): a context
//! whose chunk was dropped gets no chunk until one with an IDR, dropped chunks are counted in
//! `KIND_DROPPED`, the picture is asked for once (`Control::Resync`: the session asks the server for a
//! non-incremental update, which makes an Open H.264 server send key frames), and a wait that outlives
//! its second timeout is `Control::Stalled`, on which the session ends with [`failure`] so the tab
//! connects again without the `h264` flag.

use tokio::io::{AsyncRead, AsyncReadExt};

use crate::rdp::frames::{self, Point, Rect};

use super::VncError;
use super::fb::Framebuffer;

/// Encoding 50: Open H.264 (rfbproto; TigerVNC, QEMU and noVNC use the same number).
pub const ENCODING_OPEN_H264: i32 = 50;
/// Flag: reset this rectangle's context before decoding its data.
pub const RESET_CONTEXT: u32 = 1;
/// Flag: reset every context before decoding this rectangle's data.
pub const RESET_ALL_CONTEXTS: u32 = 2;
/// The largest data one rectangle may carry (§9), the same bound as RDP's H.264 chunks.
pub const MAX_DATA: usize = frames::MAX_AVC_BYTES;
/// The most contexts (surfaces, so decoders on the tab) at once.
pub const MAX_CONTEXTS: usize = 64;
/// `length` and `flags`.
pub const HEADER_LEN: usize = 8;
/// The protocol stage every Open H.264 failure carries: the tab connects again without `h264`.
pub const STAGE: &str = "h264";

/// A rectangle's header.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Header {
    pub length: usize,
    pub flags: u32,
}

/// Reads `[u32 length][u32 flags]`: the length bounded by [`MAX_DATA`] and only the flags rfbproto
/// defines accepted.
pub fn parse_header(bytes: [u8; HEADER_LEN]) -> Result<Header, VncError> {
    let length = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let flags = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    let length = usize::try_from(length).map_err(|_| failure())?;
    if length > MAX_DATA || flags & !(RESET_CONTEXT | RESET_ALL_CONTEXTS) != 0 {
        return Err(failure());
    }
    Ok(Header { length, flags })
}

/// The error every Open H.264 failure ends the session with (`protocol`, stage `h264`).
pub fn failure() -> VncError {
    VncError::Protocol {
        stage: STAGE.to_string(),
    }
}

/// What one update asks of the tab's surfaces, in the server's order ([`messages`]).
#[derive(PartialEq, Eq)]
pub enum Op {
    /// A context's surface is created at `rect`'s size and placed at its position.
    Create { surface: u16, rect: Rect },
    /// A context's surface is deleted (a reset, an eviction or a resize).
    Delete { surface: u16 },
    /// One access unit for a context's surface (`width` × `height`), never decoded here.
    Chunk {
        surface: u16,
        width: u16,
        height: u16,
        data: Vec<u8>,
    },
    /// `area` (framebuffer coordinates, inside `context`) was painted by another encoding: its
    /// pixels are copied from the shadow framebuffer onto the context's surface.
    Mirror {
        surface: u16,
        context: Rect,
        area: Rect,
    },
}

/// §9: never prints the bitstream, only its length.
impl std::fmt::Debug for Op {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Create { surface, rect } => write!(f, "Create({surface}, {rect:?})"),
            Self::Delete { surface } => write!(f, "Delete({surface})"),
            Self::Chunk {
                surface,
                width,
                height,
                data,
            } => write!(
                f,
                "Chunk({surface}, {width}x{height}, {} bytes)",
                data.len()
            ),
            Self::Mirror {
                surface,
                context,
                area,
            } => write!(f, "Mirror({surface}, {context:?}, {area:?})"),
        }
    }
}

/// One live context.
#[derive(Debug)]
struct Context {
    rect: Rect,
    surface: u16,
    /// When it was last used ([`Contexts::uses`]), for the eviction past [`MAX_CONTEXTS`].
    used: u64,
}

/// A session's Open H.264 contexts, and whether the tab asked for the encoding at all.
#[derive(Debug, Default)]
pub struct Contexts {
    enabled: bool,
    live: Vec<Context>,
    uses: u64,
}

impl Contexts {
    /// `enabled`: the tab decodes H.264, so encoding 50 is offered and accepted.
    pub fn new(enabled: bool) -> Self {
        Self {
            enabled,
            live: Vec::new(),
            uses: 0,
        }
    }

    pub fn enabled(&self) -> bool {
        self.enabled
    }

    /// Whether a context is live (the tab has H.264 surfaces).
    pub fn has_contexts(&self) -> bool {
        !self.live.is_empty()
    }

    /// One rectangle (already checked): its flags, then its data on its context, created if new.
    pub fn rect(&mut self, rect: Rect, flags: u32, data: Vec<u8>, ops: &mut Vec<Op>) {
        if flags & RESET_ALL_CONTEXTS != 0 {
            self.clear(ops);
        } else if flags & RESET_CONTEXT != 0
            && let Some(index) = self.find(rect)
        {
            let context = self.live.remove(index);
            ops.push(Op::Delete {
                surface: context.surface,
            });
        }
        if data.is_empty() {
            return;
        }
        self.uses = self.uses.wrapping_add(1);
        let surface = match self.find(rect) {
            Some(index) => {
                self.live[index].used = self.uses;
                self.live[index].surface
            }
            None => self.create(rect, ops),
        };
        ops.push(Op::Chunk {
            surface,
            width: rect.width,
            height: rect.height,
            data,
        });
    }

    /// Another encoding painted `rect`: the part of every context it covers is mirrored.
    pub fn painted(&self, rect: Rect, ops: &mut Vec<Op>) {
        for context in &self.live {
            if let Some(area) = intersection(&context.rect, &rect) {
                ops.push(Op::Mirror {
                    surface: context.surface,
                    context: context.rect,
                    area,
                });
            }
        }
    }

    /// Every context ends (`ResetAllContexts`, a desktop resize): their surfaces are deleted.
    /// They are deleted in surface order.
    pub fn clear(&mut self, ops: &mut Vec<Op>) {
        self.live.sort_by_key(|context| context.surface);
        for context in self.live.drain(..) {
            ops.push(Op::Delete {
                surface: context.surface,
            });
        }
    }

    fn find(&self, rect: Rect) -> Option<usize> {
        self.live.iter().position(|context| context.rect == rect)
    }

    /// A new context for `rect`, past the least recently used one when [`MAX_CONTEXTS`] are live.
    fn create(&mut self, rect: Rect, ops: &mut Vec<Op>) -> u16 {
        if self.live.len() >= MAX_CONTEXTS
            && let Some(oldest) = self
                .live
                .iter()
                .enumerate()
                .min_by_key(|(_, context)| context.used)
                .map(|(index, _)| index)
        {
            let context = self.live.remove(oldest);
            ops.push(Op::Delete {
                surface: context.surface,
            });
        }
        // Fewer than MAX_CONTEXTS are live now, so one of the ids is free.
        let surface = (1..=MAX_CONTEXTS as u16)
            .find(|id| self.live.iter().all(|context| context.surface != *id))
            .unwrap_or(1);
        self.live.push(Context {
            rect,
            surface,
            used: self.uses,
        });
        ops.push(Op::Create { surface, rect });
        surface
    }
}

/// The pixels both rectangles cover; `None` when they share none.
fn intersection(a: &Rect, b: &Rect) -> Option<Rect> {
    if !a.intersects(b) {
        return None;
    }
    let x = a.x.max(b.x);
    let y = a.y.max(b.y);
    // Both rectangles lie inside a u16 framebuffer, so both edges fit a u16.
    let right = u16::try_from(a.right().min(b.right())).ok()?;
    let bottom = u16::try_from(a.bottom().min(b.bottom())).ok()?;
    Some(Rect {
        x,
        y,
        width: right.checked_sub(x)?,
        height: bottom.checked_sub(y)?,
    })
}

/// Reads one Open H.264 rectangle's body from `reader` onto `contexts`, recording what the tab must
/// do in `ops`. `rect` is checked against `bounds` (the framebuffer's size) before a byte is read,
/// and the length before the data is allocated (§9).
pub async fn read_rect<R: AsyncRead + Unpin>(
    reader: &mut R,
    contexts: &mut Contexts,
    rect: Rect,
    bounds: (u16, u16),
    ops: &mut Vec<Op>,
) -> Result<(), VncError> {
    if rect.is_empty()
        || rect.width > frames::MAX_SIDE
        || rect.height > frames::MAX_SIDE
        || !rect.within(bounds.0, bounds.1)
    {
        return Err(failure());
    }
    let mut header = [0u8; HEADER_LEN];
    reader
        .read_exact(&mut header)
        .await
        .map_err(super::rfb::io_error)?;
    let header = parse_header(header)?;
    let mut data = vec![0u8; header.length];
    reader
        .read_exact(&mut data)
        .await
        .map_err(super::rfb::io_error)?;
    contexts.rect(rect, header.flags, data, ops);
    Ok(())
}

/// The tab's messages for `ops`, in order (see the module docs). A mirror reads the shadow
/// framebuffer as it is now, after the whole update was applied.
pub fn messages(ops: Vec<Op>, framebuffer: &Framebuffer, ts_ns: u64) -> Vec<Vec<u8>> {
    let mut messages = Vec::with_capacity(ops.len());
    for op in ops {
        match op {
            Op::Create { surface, rect } => {
                messages.push(frames::create_message(
                    ts_ns,
                    surface,
                    rect.width,
                    rect.height,
                ));
                messages.push(frames::map_message(
                    ts_ns,
                    surface,
                    Point {
                        x: rect.x,
                        y: rect.y,
                    },
                ));
            }
            Op::Delete { surface } => messages.push(frames::delete_message(ts_ns, surface)),
            Op::Chunk {
                surface,
                width,
                height,
                data,
            } => {
                let whole = Rect {
                    x: 0,
                    y: 0,
                    width,
                    height,
                };
                // Checked when read: the data is 1..=MAX_DATA bytes and the rectangle not empty.
                if let Some(message) =
                    frames::avc420_message(ts_ns, surface, whole, &[whole], &data)
                {
                    messages.push(message);
                }
            }
            Op::Mirror {
                surface,
                context,
                area,
            } => {
                if let Some(message) = framebuffer.surface_message(ts_ns, surface, context, area) {
                    messages.push(message);
                }
            }
        }
    }
    messages
}
