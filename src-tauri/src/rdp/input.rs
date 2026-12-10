//! What the tab sends the session (R8, R9, P5, P4, P6): input batches, resize requests, frame
//! acknowledgements and the pane's visibility, as binary messages on the video transport
//! ([`super::transport`]), never one `invoke` per event.
//!
//! # Messages (little-endian)
//!
//! ```text
//! input:      [u8 1][u16 count] then count events of 8 bytes: [u8 kind][u8 flags][u16 a][u16 b][u16 c]
//! resize:     [u8 2][u16 width][u16 height][u16 scale %]
//! ack:        [u8 3][u32 frame id][u64 ts_ns]      (the END_FRAME stamp, echoed back: P4)
//! visibility: [u8 4][u8 flags]                     (1 the pane is visible, 2 the page is hidden)
//! focus:      [u8 5][u8 flags]                     (1 the pane has the keyboard focus: R10)
//! ```
//!
//! The tab acknowledges every EGFX frame it **closed**, presented or not (P4): a frame it painted
//! is presented, and one a newer frame replaced is closed without being shown. Frames the
//! transport itself dropped are acknowledged by the transport ([`super::transport::Next::Ack`]),
//! so the server's window never stalls. `ts_ns` is the `END_FRAME` message's own stamp, sent back
//! so one clock measures both ends (§7). A tab that decodes slower than it is fed holds its
//! acknowledgements back (P4) and sends them once its decoder queue drained.
//!
//! The visibility message says the pane is hidden (its tab is not the active one, or it scrolled
//! out of view) and whether the whole page is hidden: with the page hidden, the session suppresses
//! its output at once, and after a delay when only the pane is (P6).
//!
//! The focus message says whether the pane has the keyboard: only then is the local clipboard
//! announced to the remote desktop and watched for changes (R10, [`super::clipboard`]).
//!
//! | kind | event | flags | a, b, c |
//! |---|---|---|---|
//! | 1 | key (scancode) | 1 release, 2 extended (E0), 4 extended1 (E1) | scancode 1–255 |
//! | 2 | Unicode (IME, text without a key) | 1 release | UTF-16 code unit (not 0) |
//! | 3 | mouse move | — | x, y |
//! | 4 | mouse button | 1 release | x, y, button: 0 left, 1 right, 2 middle, 3 back (X1), 4 forward (X2) |
//! | 5 | wheel | 1 horizontal | x, y, rotation as `i16` (120 a notch; positive up / right) |
//! | 6 | lock keys | 1 scroll, 2 num, 4 caps, 8 kana | — |
//!
//! Anything else refuses the whole message (PRD §9: only scancodes and mouse events are
//! accepted), so a malformed message never reaches the server in part. Positions are kept inside
//! the desktop when the events are encoded, since the desktop may have been resized since the tab
//! measured them. Events the server did not announce (Unicode, the side buttons, the horizontal
//! wheel) are dropped. Nothing here is ever logged: keystrokes never reach the diagnostic log.

use ironrdp_pdu::input::fast_path::{FastPathInputEvent, KeyboardFlags, SynchronizeFlags};
use ironrdp_pdu::input::mouse::PointerFlags;
use ironrdp_pdu::input::mouse_x::PointerXFlags;
use ironrdp_pdu::input::scan_code::KeyboardFlags as ScanCodeFlags;
use ironrdp_pdu::input::sync::SyncToggleFlags;
use ironrdp_pdu::input::unicode::KeyboardFlags as UnicodeFlags;
use ironrdp_pdu::input::{MousePdu, MouseXPdu, ScanCodePdu, SyncPdu, UnicodePdu};
use ironrdp_pdu::rdp::capability_sets::InputFlags;

/// An input batch.
pub const MSG_INPUT: u8 = 1;
/// A resize request (R8).
pub const MSG_RESIZE: u8 = 2;
/// One EGFX frame was closed (P4): `[u32 frame id][u64 ts_ns]`.
pub const MSG_ACK: u8 = 3;
/// The pane is hidden, and whether the page is too (P6): `[u8 flags]`.
pub const MSG_VISIBLE: u8 = 4;
/// [`MSG_VISIBLE`]: the pane is on screen.
pub const VISIBLE_PANE: u8 = 1;
/// [`MSG_VISIBLE`]: the whole page is hidden (`document.hidden`).
pub const VISIBLE_PAGE_HIDDEN: u8 = 2;
/// The pane has (or lost) the keyboard focus (R10): `[u8 flags]`.
pub const MSG_FOCUS: u8 = 5;
/// [`MSG_FOCUS`]: the pane holds the keyboard focus.
pub const FOCUS_PANE: u8 = 1;
/// The bytes of one event.
pub const EVENT_LEN: usize = 8;
/// The most events one message may carry: the tab flushes far more often than this fills.
pub const MAX_EVENTS: usize = 512;
/// The smallest and largest remote desktop side (R8, MS-RDPEDISP 2.2.2.2.1).
pub const MIN_SIDE: u32 = 200;
pub const MAX_SIDE: u32 = 8192;
/// The scale factors Display Control accepts, in percent.
pub const MIN_SCALE: u32 = 100;
pub const MAX_SCALE: u32 = 500;

const KIND_KEY: u8 = 1;
const KIND_UNICODE: u8 = 2;
const KIND_MOVE: u8 = 3;
const KIND_BUTTON: u8 = 4;
const KIND_WHEEL: u8 = 5;
const KIND_SYNC: u8 = 6;

const FLAG_RELEASE: u8 = 1;
const FLAG_EXTENDED: u8 = 2;
const FLAG_EXTENDED1: u8 = 4;
const FLAG_HORIZONTAL: u8 = 1;

/// A mouse button.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Button {
    Left,
    Right,
    Middle,
    /// Back (`XBUTTON1`).
    X1,
    /// Forward (`XBUTTON2`).
    X2,
}

/// One validated input event, in desktop pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputEvent {
    Key {
        code: u8,
        extended: bool,
        extended1: bool,
        released: bool,
    },
    Unicode {
        unit: u16,
        released: bool,
    },
    Move {
        x: u16,
        y: u16,
    },
    Button {
        button: Button,
        x: u16,
        y: u16,
        released: bool,
    },
    Wheel {
        x: u16,
        y: u16,
        delta: i16,
        horizontal: bool,
    },
    /// The lock keys' states (MS-RDPBCGR synchronize flags: 1 scroll, 2 num, 4 caps, 8 kana).
    Sync {
        locks: u8,
    },
}

/// A desktop size to ask for (R8), already inside the limits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DesktopRequest {
    pub width: u32,
    pub height: u32,
    /// `DesktopScaleFactor`, percent.
    pub scale: u32,
}

/// What reaches the session loop from the tab, or from the transport itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Control {
    Input(Vec<InputEvent>),
    Resize(DesktopRequest),
    /// EGFX frame `frame_id` was closed by the tab (P4), `ts_ns` its `END_FRAME` stamp (0 when the
    /// transport dropped it and the session acknowledges it itself).
    Ack {
        frame_id: u32,
        ts_ns: u64,
    },
    /// The pane is hidden, and whether the whole page is (P6).
    Visibility {
        visible: bool,
        document_hidden: bool,
    },
    /// The pane has, or lost, the keyboard focus (R10): the local clipboard is announced and
    /// watched for changes only while it has it.
    ClipboardFocus {
        focused: bool,
    },
    /// The transport dropped frames the tab was too slow to take: the whole desktop must be
    /// sent again (see [`super::transport::FrameQueue`]).
    Resync,
    /// Path A: an H.264 surface never got the IDR it needs, even after a second refresh request
    /// (see [`super::transport::IDR_TIMEOUT`]), so the tab can never resume that stream: the
    /// session ends on `pathA` and the tab connects again on Path B.
    Stalled,
}

/// Why a message was refused. Never carries the message's content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ControlError {
    Empty,
    UnknownMessage,
    /// Truncated, or bytes after the last event.
    Malformed,
    TooManyEvents,
    UnknownEvent,
    InvalidKey,
    InvalidButton,
}

/// Reads one message from the tab.
pub fn parse_message(bytes: &[u8]) -> Result<Control, ControlError> {
    let (&kind, body) = bytes.split_first().ok_or(ControlError::Empty)?;
    match kind {
        MSG_INPUT => parse_input(body).map(Control::Input),
        MSG_RESIZE => {
            let [w0, w1, h0, h1, s0, s1] =
                <[u8; 6]>::try_from(body).map_err(|_| ControlError::Malformed)?;
            Ok(Control::Resize(desktop_request(
                u32::from(u16::from_le_bytes([w0, w1])),
                u32::from(u16::from_le_bytes([h0, h1])),
                u32::from(u16::from_le_bytes([s0, s1])),
            )))
        }
        MSG_ACK => {
            let [f0, f1, f2, f3, t0, t1, t2, t3, t4, t5, t6, t7] =
                <[u8; 12]>::try_from(body).map_err(|_| ControlError::Malformed)?;
            Ok(Control::Ack {
                frame_id: u32::from_le_bytes([f0, f1, f2, f3]),
                ts_ns: u64::from_le_bytes([t0, t1, t2, t3, t4, t5, t6, t7]),
            })
        }
        MSG_FOCUS => {
            let [flags] = <[u8; 1]>::try_from(body).map_err(|_| ControlError::Malformed)?;
            if flags & !FOCUS_PANE != 0 {
                return Err(ControlError::Malformed);
            }
            Ok(Control::ClipboardFocus {
                focused: flags & FOCUS_PANE != 0,
            })
        }
        MSG_VISIBLE => {
            let [flags] = <[u8; 1]>::try_from(body).map_err(|_| ControlError::Malformed)?;
            if flags & !(VISIBLE_PANE | VISIBLE_PAGE_HIDDEN) != 0 {
                return Err(ControlError::Malformed);
            }
            Ok(Control::Visibility {
                visible: flags & VISIBLE_PANE != 0,
                document_hidden: flags & VISIBLE_PAGE_HIDDEN != 0,
            })
        }
        _ => Err(ControlError::UnknownMessage),
    }
}

fn parse_input(body: &[u8]) -> Result<Vec<InputEvent>, ControlError> {
    let Some((count, events)) = body.split_first_chunk::<2>() else {
        return Err(ControlError::Malformed);
    };
    let count = usize::from(u16::from_le_bytes(*count));
    if count > MAX_EVENTS {
        return Err(ControlError::TooManyEvents);
    }
    if events.len() != count * EVENT_LEN {
        return Err(ControlError::Malformed);
    }
    let (chunks, _) = events.as_chunks::<EVENT_LEN>();
    chunks.iter().map(parse_event).collect()
}

fn parse_event(bytes: &[u8; EVENT_LEN]) -> Result<InputEvent, ControlError> {
    let [kind, flags, a0, a1, b0, b1, c0, c1] = *bytes;
    let a = u16::from_le_bytes([a0, a1]);
    let b = u16::from_le_bytes([b0, b1]);
    let c = u16::from_le_bytes([c0, c1]);
    let released = flags & FLAG_RELEASE != 0;
    match kind {
        KIND_KEY => {
            let code = u8::try_from(a).map_err(|_| ControlError::InvalidKey)?;
            let extended = flags & FLAG_EXTENDED != 0;
            let extended1 = flags & FLAG_EXTENDED1 != 0;
            if code == 0 || (extended && extended1) {
                return Err(ControlError::InvalidKey);
            }
            Ok(InputEvent::Key {
                code,
                extended,
                extended1,
                released,
            })
        }
        KIND_UNICODE if a == 0 => Err(ControlError::InvalidKey),
        KIND_UNICODE => Ok(InputEvent::Unicode { unit: a, released }),
        KIND_MOVE => Ok(InputEvent::Move { x: a, y: b }),
        KIND_BUTTON => {
            let button = match c {
                0 => Button::Left,
                1 => Button::Right,
                2 => Button::Middle,
                3 => Button::X1,
                4 => Button::X2,
                _ => return Err(ControlError::InvalidButton),
            };
            Ok(InputEvent::Button {
                button,
                x: a,
                y: b,
                released,
            })
        }
        KIND_WHEEL => Ok(InputEvent::Wheel {
            x: a,
            y: b,
            delta: c.cast_signed(),
            horizontal: flags & FLAG_HORIZONTAL != 0,
        }),
        KIND_SYNC => Ok(InputEvent::Sync {
            locks: flags & 0x0f,
        }),
        _ => Err(ControlError::UnknownEvent),
    }
}

/// A size inside R8's limits: each side 200–8192, the width even (rounded down), the scale
/// 100–500 %.
pub fn desktop_request(width: u32, height: u32, scale: u32) -> DesktopRequest {
    DesktopRequest {
        width: width.clamp(MIN_SIDE, MAX_SIDE) & !1,
        height: height.clamp(MIN_SIDE, MAX_SIDE),
        scale: scale.clamp(MIN_SCALE, MAX_SCALE),
    }
}

/// P5: each run of consecutive moves becomes its last move. Moves next to other events are kept,
/// so every button and wheel event still arrives after the pointer reached it.
pub fn coalesce_moves(events: &[InputEvent]) -> Vec<InputEvent> {
    let mut out: Vec<InputEvent> = Vec::with_capacity(events.len());
    for event in events {
        if let (InputEvent::Move { .. }, Some(InputEvent::Move { .. })) = (event, out.last()) {
            out.pop();
        }
        out.push(*event);
    }
    out
}

/// One protocol-neutral event, before it is written in the fast-path or slow-path shape.
enum Encoded {
    Key(u8, bool, bool, bool),
    Unicode(u16, bool),
    Mouse(MousePdu),
    MouseX(MouseXPdu),
    Sync(u8),
}

/// The events the server announced, with positions inside the desktop and wheel turns split
/// into steps the 9-bit rotation field holds.
fn encode(events: &[InputEvent], desktop: (u16, u16), server: InputFlags) -> Vec<Encoded> {
    let max_x = desktop.0.saturating_sub(1);
    let max_y = desktop.1.saturating_sub(1);
    let mut out = Vec::with_capacity(events.len());
    for event in events {
        match *event {
            InputEvent::Key {
                code,
                extended,
                extended1,
                released,
            } => out.push(Encoded::Key(code, extended, extended1, released)),
            InputEvent::Unicode { unit, released } => {
                if server.contains(InputFlags::UNICODE) {
                    out.push(Encoded::Unicode(unit, released));
                }
            }
            InputEvent::Move { x, y } => out.push(Encoded::Mouse(MousePdu {
                flags: PointerFlags::MOVE,
                number_of_wheel_rotation_units: 0,
                x_position: x.min(max_x),
                y_position: y.min(max_y),
            })),
            InputEvent::Button {
                button,
                x,
                y,
                released,
            } => {
                let (x, y) = (x.min(max_x), y.min(max_y));
                let primary = match button {
                    Button::Left => Some(PointerFlags::LEFT_BUTTON),
                    Button::Right => Some(PointerFlags::RIGHT_BUTTON),
                    Button::Middle => Some(PointerFlags::MIDDLE_BUTTON_OR_WHEEL),
                    Button::X1 | Button::X2 => None,
                };
                if let Some(flags) = primary {
                    let down = if released {
                        PointerFlags::empty()
                    } else {
                        PointerFlags::DOWN
                    };
                    out.push(Encoded::Mouse(MousePdu {
                        flags: flags | down,
                        number_of_wheel_rotation_units: 0,
                        x_position: x,
                        y_position: y,
                    }));
                } else if server.contains(InputFlags::MOUSEX) {
                    let which = if button == Button::X1 {
                        PointerXFlags::BUTTON1
                    } else {
                        PointerXFlags::BUTTON2
                    };
                    let down = if released {
                        PointerXFlags::empty()
                    } else {
                        PointerXFlags::DOWN
                    };
                    out.push(Encoded::MouseX(MouseXPdu {
                        flags: which | down,
                        x_position: x,
                        y_position: y,
                    }));
                }
            }
            InputEvent::Wheel {
                x,
                y,
                delta,
                horizontal,
            } => {
                if horizontal && !server.contains(InputFlags::TS_MOUSE_HWHEEL) {
                    continue;
                }
                let flags = if horizontal {
                    PointerFlags::HORIZONTAL_WHEEL
                } else {
                    PointerFlags::VERTICAL_WHEEL
                };
                let (min, max) = (
                    *MousePdu::WHEEL_ROTATION_RANGE.start(),
                    *MousePdu::WHEEL_ROTATION_RANGE.end(),
                );
                let mut left = i32::from(delta);
                while left != 0 {
                    let step = left.clamp(i32::from(min), i32::from(max));
                    left -= step;
                    out.push(Encoded::Mouse(MousePdu {
                        flags,
                        // Clamped to the 9-bit range just above, which fits an i16.
                        number_of_wheel_rotation_units: i16::try_from(step).unwrap_or(0),
                        x_position: x.min(max_x),
                        y_position: y.min(max_y),
                    }));
                }
            }
            InputEvent::Sync { locks } => out.push(Encoded::Sync(locks)),
        }
    }
    out
}

/// The events as fast-path input (servers announcing `FASTPATH_INPUT` or `FASTPATH_INPUT_2`).
pub fn to_fast_path(
    events: &[InputEvent],
    desktop: (u16, u16),
    server: InputFlags,
) -> Vec<FastPathInputEvent> {
    encode(events, desktop, server)
        .into_iter()
        .map(|event| match event {
            Encoded::Key(code, extended, extended1, released) => {
                let mut flags = KeyboardFlags::empty();
                flags.set(KeyboardFlags::RELEASE, released);
                flags.set(KeyboardFlags::EXTENDED, extended);
                flags.set(KeyboardFlags::EXTENDED1, extended1);
                FastPathInputEvent::KeyboardEvent(flags, code)
            }
            Encoded::Unicode(unit, released) => {
                let flags = if released {
                    KeyboardFlags::RELEASE
                } else {
                    KeyboardFlags::empty()
                };
                FastPathInputEvent::UnicodeKeyboardEvent(flags, unit)
            }
            Encoded::Mouse(pdu) => FastPathInputEvent::MouseEvent(pdu),
            Encoded::MouseX(pdu) => FastPathInputEvent::MouseEventEx(pdu),
            Encoded::Sync(locks) => {
                FastPathInputEvent::SyncEvent(SynchronizeFlags::from_bits_truncate(locks))
            }
        })
        .collect()
}

/// The events as slow-path input events (servers without fast-path input).
pub fn to_slow_path(
    events: &[InputEvent],
    desktop: (u16, u16),
    server: InputFlags,
) -> Vec<ironrdp_pdu::input::InputEvent> {
    use ironrdp_pdu::input::InputEvent as Pdu;
    encode(events, desktop, server)
        .into_iter()
        .map(|event| match event {
            Encoded::Key(code, extended, extended1, released) => {
                let mut flags = ScanCodeFlags::empty();
                flags.set(ScanCodeFlags::RELEASE, released);
                flags.set(ScanCodeFlags::EXTENDED, extended);
                flags.set(ScanCodeFlags::EXTENDED_1, extended1);
                Pdu::ScanCode(ScanCodePdu {
                    flags,
                    key_code: u16::from(code),
                })
            }
            Encoded::Unicode(unit, released) => Pdu::Unicode(UnicodePdu {
                flags: if released {
                    UnicodeFlags::RELEASE
                } else {
                    UnicodeFlags::empty()
                },
                unicode_code: unit,
            }),
            Encoded::Mouse(pdu) => Pdu::Mouse(pdu),
            Encoded::MouseX(pdu) => Pdu::MouseX(pdu),
            Encoded::Sync(locks) => Pdu::Sync(SyncPdu {
                flags: SyncToggleFlags::from_bits_truncate(u32::from(locks)),
            }),
        })
        .collect()
}

/// Whether the server takes fast-path input (MS-RDPBCGR 2.2.8.1.2); otherwise slow-path input
/// events are sent (some servers close the connection on fast-path input they did not announce).
pub fn takes_fast_path(server: InputFlags) -> bool {
    server.intersects(InputFlags::FASTPATH_INPUT | InputFlags::FASTPATH_INPUT_2)
}
