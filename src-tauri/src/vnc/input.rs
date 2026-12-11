//! The pointer and keyboard path from the tab to the VNC server (`docs/vnc-prd.md` V4: R11, R13,
//! R14b).
//!
//! # Framing
//!
//! The tab speaks exactly what it speaks to an RDP session: the binary messages of
//! [`crate::rdp::input`] (`MSG_INPUT` batches of [`InputEvent`]s, `MSG_RESIZE`, …), parsed and
//! validated by [`crate::rdp::input::parse_message`], so both panes share `inputQueue.ts`. This
//! module turns each validated event into RFB client messages ([`VncInput::encode`]).
//!
//! # Pointer (R11)
//!
//! - `PointerEvent` (client message 5): bits 0, 1 and 2 of the mask are the left, middle and right
//!   buttons, and the position is clamped into the framebuffer.
//! - **Moves go out as soon as they arrive** on the session's `TCP_NODELAY` socket: every event is
//!   written with a non-blocking write the moment it is encoded. They are coalesced only under
//!   back-pressure ([`Outbox`]): while an earlier input write is still pending (the socket's send
//!   buffer is full), a newer move replaces the move still queued behind it. Button and wheel
//!   messages are never coalesced, and they queue behind the pending move, so a click or the end
//!   of a drag always lands where the pointer was.
//! - The wheel is buttons 4/5 (up/down, mask bits 3 and 4) and the horizontal wheel buttons 6/7
//!   (left/right, bits 5 and 6), each notch a press then a release. The tab sends 120ths of a notch;
//!   smaller deltas (a touchpad) add up here until they make a whole notch.
//! - **ExtendedMouseButtons** (−316): once the server confirmed it with its pseudo-rectangle, back
//!   and forward are buttons 8 and 9 (mask bits 7 and 8), sent in the extended `PointerEvent` (bit
//!   7 of the first mask byte set, the high bits in a fifth byte). Without the confirmation the
//!   side buttons are dropped, as RDP drops what its server did not announce.
//! - **QEMU Pointer Motion Change** (−257): a rectangle with x = 0 switches the pointer to relative
//!   movement (a VM without a tablet device), x = 1 back to absolute. In relative mode every
//!   `PointerEvent` carries the movement since the previous one, offset by 0x7FFF, computed here
//!   from the tab's absolute positions; relative moves are never coalesced, because replacing one
//!   would lose its movement. Locking the local pointer (R11's "with pointer lock") belongs to the
//!   pane (V4b), which does not learn the mode yet: until then relative mode moves the remote
//!   pointer by as much as the local one moved, exactly what QEMU does itself for clients that do
//!   not announce the extension.
//!
//! # Keyboard (R11)
//!
//! - **QEMU Extended Key Event** (−258): once the server confirmed it, every key goes as client
//!   message 255, submessage 0, with the XT scancode the tab sent (an E0 key with the high bit set,
//!   `0x80 | code`; Pause, which the tab sends as E1 1D followed by Num Lock's code, as 0xC6) and the
//!   US keysym of [`super::keysym`]. The server maps the scancode with its own layout, so this is
//!   the path for every layout.
//! - Otherwise **`KeyEvent`** (client message 4) with the keysym of the US layout
//!   ([`super::keysym::scancode`], Shift applied); a release carries the keysym its press sent.
//!   Non-US layouts need the QEMU path or the tab's Unicode events.
//! - **Unicode** events (IME results, characters without a key) become `KeyEvent`s of their
//!   keysym ([`super::keysym::unicode`]) on both paths; a surrogate pair is joined first.
//! - **QEMU LED State** (−261): with scancodes, the tab's lock states (`Sync`) keep the remote Caps
//!   Lock and Num Lock in step: each one that differs from the server's last report is pressed and
//!   released once. Without both extensions lock states send nothing (the keysym path has no lock
//!   synchronisation; the server applies its own Caps Lock to the letters).
//! - Keyboard capture and the release chord (Ctrl+Alt+Home) are the pane's (rdp-prd R9): the tab
//!   never sends the chord, so nothing here handles it.
//!
//! # Send keys (R14b)
//!
//! [`SendKeys::events`] is the key sequence of each menu action (Ctrl+Alt+Del, Ctrl+Esc, Alt+F4,
//! Alt+Tab, Win, Ctrl+Alt+F1–F12): every key pressed in order, then released in reverse. The tab
//! sends it as an ordinary `MSG_INPUT` batch, so it takes the same path (and the same view-only
//! rule) as typed keys.
//!
//! # View only and resize
//!
//! A view-only session (R13, `VncTarget.viewOnly`) drops every event in the session before it is
//! encoded, so a compromised tab cannot type into the remote. `MSG_RESIZE` is accepted and ignored:
//! VNC resizes the remote desktop only with ExtendedDesktopSize (R10, V6).
//!
//! Nothing here is ever logged: keystrokes never reach the diagnostic log.

use std::collections::{HashMap, VecDeque};
use std::io;

use crate::rdp::input::{Button, InputEvent};

use super::keysym;

/// Client message 4: a key, by keysym.
pub const MESSAGE_KEY_EVENT: u8 = 4;
/// Client message 5: the pointer's position and buttons.
pub const MESSAGE_POINTER_EVENT: u8 = 5;
/// Client message 255: QEMU's client messages.
pub const MESSAGE_QEMU: u8 = 255;
/// QEMU submessage 0: Extended Key Event.
pub const QEMU_EXTENDED_KEY_EVENT: u8 = 0;
/// The input messages that may wait for a socket that stopped taking them; past it the session
/// ends, rather than holding keystrokes for a server that no longer reads.
pub const MAX_QUEUED_INPUT: usize = 4096;

/// One wheel notch, in the tab's units.
const WHEEL_NOTCH: i32 = 120;
/// The "no movement" position of a relative `PointerEvent` (QEMU).
const RELATIVE_ORIGIN: i32 = 0x7fff;
/// The XT keycode QEMU gives Pause (E1 1D 45 has no single-byte code).
const XT_PAUSE: u32 = 0xc6;

const BUTTON_LEFT: u16 = 1 << 0;
const BUTTON_MIDDLE: u16 = 1 << 1;
const BUTTON_RIGHT: u16 = 1 << 2;
const WHEEL_UP: u16 = 1 << 3;
const WHEEL_DOWN: u16 = 1 << 4;
const WHEEL_LEFT: u16 = 1 << 5;
const WHEEL_RIGHT: u16 = 1 << 6;
const BUTTON_BACK: u16 = 1 << 7;
const BUTTON_FORWARD: u16 = 1 << 8;

/// The lock bits the tab sends and QEMU LED State reports, which happen to agree: 1 Scroll Lock,
/// 2 Num Lock, 4 Caps Lock.
const LOCK_NUM: u8 = 2;
const LOCK_CAPS: u8 = 4;
/// The lock keys R11 keeps in step, in the order they are pressed: (lock bit, scancode).
const SYNCED_LOCKS: [(u8, u8); 2] = [(LOCK_CAPS, 0x3a), (LOCK_NUM, 0x45)];

/// One encoded client message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Out {
    /// A pointer move without a button change: a newer move may replace it while it waits.
    Move(Vec<u8>),
    /// Any other message: always sent, in order.
    Message(Vec<u8>),
}

impl Out {
    pub fn bytes(&self) -> &[u8] {
        match self {
            Self::Move(bytes) | Self::Message(bytes) => bytes,
        }
    }
}

/// What a `FramebufferUpdate` confirmed about the server's input extensions (its pseudo-rectangles).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ServerInput {
    /// QEMU Extended Key Event (−258).
    pub qemu_keys: bool,
    /// ExtendedMouseButtons (−316).
    pub extended_buttons: bool,
    /// QEMU Pointer Motion Change (−257): `Some(true)` absolute, `Some(false)` relative.
    pub pointer_absolute: Option<bool>,
    /// QEMU LED State (−261): the server's lock states (1 Scroll, 2 Num, 4 Caps Lock).
    pub leds: Option<u8>,
}

/// The input state of one session: what the server confirmed, the buttons held, the pointer's last
/// position, the keys pressed and the lock states.
#[derive(Debug, Default)]
pub struct VncInput {
    qemu_keys: bool,
    extended_buttons: bool,
    relative: bool,
    leds: Option<u8>,
    buttons: u16,
    last: Option<(u16, u16)>,
    /// Wheel rotation not yet a whole notch: vertical, horizontal.
    wheel: [i32; 2],
    /// Shift keys held: bit 0 left, bit 1 right.
    shift: u8,
    /// The tab's last lock states (Num Lock picks the keypad's keysyms).
    locks: u8,
    /// The keysym each held key's press sent, so its release sends the same one.
    pressed: HashMap<u16, u32>,
    /// Pause was just pressed (`false`) or released (`true`): the Num Lock code that follows is
    /// part of it.
    after_pause: Option<bool>,
    /// A high surrogate waiting for its low half: press, release.
    surrogate: [Option<u16>; 2],
}

impl VncInput {
    pub fn new() -> Self {
        Self::default()
    }

    /// Applies what an update confirmed. Extensions, once confirmed, stay for the session.
    pub fn confirm(&mut self, server: ServerInput) {
        self.qemu_keys |= server.qemu_keys;
        self.extended_buttons |= server.extended_buttons;
        if let Some(absolute) = server.pointer_absolute {
            self.relative = !absolute;
        }
        if let Some(leds) = server.leds {
            self.leds = Some(leds & 0x07);
        }
    }

    /// Appends the client messages of `event` to `out`; `desktop` is the framebuffer's size.
    pub fn encode(&mut self, event: InputEvent, desktop: (u16, u16), out: &mut Vec<Out>) {
        match event {
            InputEvent::Move { x, y } => {
                let message = self.pointer(x, y, desktop);
                out.push(if self.relative {
                    Out::Message(message)
                } else {
                    Out::Move(message)
                });
            }
            InputEvent::Button {
                button,
                x,
                y,
                released,
            } => {
                let Some(bit) = self.button_bit(button) else {
                    return;
                };
                if released {
                    self.buttons &= !bit;
                } else {
                    self.buttons |= bit;
                }
                out.push(Out::Message(self.pointer(x, y, desktop)));
            }
            InputEvent::Wheel {
                x,
                y,
                delta,
                horizontal,
            } => self.wheel(x, y, delta, horizontal, desktop, out),
            InputEvent::Key {
                code,
                extended,
                extended1,
                released,
            } => self.key(code, extended, extended1, released, out),
            InputEvent::Unicode { unit, released } => self.unicode(unit, released, out),
            InputEvent::Sync { locks } => self.sync(locks, out),
        }
    }

    fn button_bit(&self, button: Button) -> Option<u16> {
        match button {
            Button::Left => Some(BUTTON_LEFT),
            Button::Middle => Some(BUTTON_MIDDLE),
            Button::Right => Some(BUTTON_RIGHT),
            Button::X1 => self.extended_buttons.then_some(BUTTON_BACK),
            Button::X2 => self.extended_buttons.then_some(BUTTON_FORWARD),
        }
    }

    /// A `PointerEvent` at (`x`, `y`) with the buttons held now.
    fn pointer(&mut self, x: u16, y: u16, desktop: (u16, u16)) -> Vec<u8> {
        let x = x.min(desktop.0.saturating_sub(1));
        let y = y.min(desktop.1.saturating_sub(1));
        let (px, py) = if self.relative {
            let (last_x, last_y) = self.last.unwrap_or((x, y));
            let offset = |now: u16, before: u16| {
                let moved = RELATIVE_ORIGIN + i32::from(now) - i32::from(before);
                u16::try_from(moved.clamp(0, 0xffff)).unwrap_or(0)
            };
            (offset(x, last_x), offset(y, last_y))
        } else {
            (x, y)
        };
        self.last = Some((x, y));
        pointer_event(self.buttons, px, py, self.extended_buttons)
    }

    fn wheel(
        &mut self,
        x: u16,
        y: u16,
        delta: i16,
        horizontal: bool,
        desktop: (u16, u16),
        out: &mut Vec<Out>,
    ) {
        let axis = usize::from(horizontal);
        self.wheel[axis] += i32::from(delta);
        let notches = self.wheel[axis] / WHEEL_NOTCH;
        self.wheel[axis] -= notches * WHEEL_NOTCH;
        let bit = match (horizontal, notches > 0) {
            (false, true) => WHEEL_UP,
            (false, false) => WHEEL_DOWN,
            (true, true) => WHEEL_RIGHT,
            (true, false) => WHEEL_LEFT,
        };
        let held = self.buttons;
        for _ in 0..notches.unsigned_abs() {
            self.buttons = held | bit;
            out.push(Out::Message(self.pointer(x, y, desktop)));
            self.buttons = held;
            out.push(Out::Message(self.pointer(x, y, desktop)));
        }
    }

    fn key(&mut self, code: u8, extended: bool, extended1: bool, released: bool, out: &mut Vec<Out>) {
        // The tab sends Pause as E1 1D, then Num Lock's code, as a PC keyboard does; the second
        // half is not a key of its own.
        if let Some(pause_released) = self.after_pause.take()
            && code == 0x45
            && !extended
            && !extended1
            && pause_released == released
        {
            return;
        }
        if extended1 {
            if code != 0x1d {
                return;
            }
            self.after_pause = Some(released);
        }
        // Set 1 make codes are below 0x80: anything else is not a key.
        if code >= 0x80 {
            return;
        }
        if !extended && !extended1 {
            let side = match code {
                keysym::SHIFT_L => 1,
                keysym::SHIFT_R => 2,
                _ => 0,
            };
            if released {
                self.shift &= !side;
            } else {
                self.shift |= side;
            }
        }
        let id = u16::from(code) | (u16::from(extended) << 8) | (u16::from(extended1) << 9);
        let lookup = keysym::scancode(
            code,
            extended,
            extended1,
            self.shift != 0,
            self.locks & LOCK_NUM != 0,
        );
        let keysym = if released {
            self.pressed.remove(&id).or(lookup)
        } else {
            if let Some(keysym) = lookup {
                self.pressed.insert(id, keysym);
            }
            lookup
        };
        if self.qemu_keys {
            out.push(Out::Message(qemu_key_event(
                !released,
                keysym.unwrap_or(0),
                xt_keycode(code, extended, extended1),
            )));
        } else if let Some(keysym) = keysym {
            out.push(Out::Message(key_event(!released, keysym)));
        }
    }

    fn unicode(&mut self, unit: u16, released: bool, out: &mut Vec<Out>) {
        let side = usize::from(released);
        if (0xd800..0xdc00).contains(&unit) {
            self.surrogate[side] = Some(unit);
            return;
        }
        let high = self.surrogate[side].take();
        let character = if (0xdc00..0xe000).contains(&unit) {
            let Some(high) = high else {
                return;
            };
            char::decode_utf16([high, unit]).next().and_then(Result::ok)
        } else {
            char::from_u32(u32::from(unit))
        };
        if let Some(keysym) = character.and_then(keysym::unicode) {
            out.push(Out::Message(key_event(!released, keysym)));
        }
    }

    fn sync(&mut self, locks: u8, out: &mut Vec<Out>) {
        self.locks = locks;
        let (true, Some(mut leds)) = (self.qemu_keys, self.leds) else {
            return;
        };
        for (bit, code) in SYNCED_LOCKS {
            if (locks ^ leds) & bit == 0 {
                continue;
            }
            let keysym = keysym::scancode(code, false, false, false, false).unwrap_or(0);
            for down in [true, false] {
                out.push(Out::Message(qemu_key_event(down, keysym, u32::from(code))));
            }
            leds ^= bit;
        }
        // What the server will report once it applied the toggles: a second report of the same
        // states toggles nothing.
        self.leds = Some(leds);
    }
}

/// The XT keycode of a scancode, as QEMU Extended Key Event spells it: one byte, the high bit set
/// for the E0 prefix; Pause (E1 1D) is 0xC6.
pub fn xt_keycode(code: u8, extended: bool, extended1: bool) -> u32 {
    if extended1 {
        XT_PAUSE
    } else if extended {
        0x80 | u32::from(code & 0x7f)
    } else {
        u32::from(code)
    }
}

/// A `PointerEvent`: the standard format, or the extended one (ExtendedMouseButtons) when the mask
/// holds button 8 or 9 and the server confirmed it.
pub fn pointer_event(mask: u16, x: u16, y: u16, extended: bool) -> Vec<u8> {
    let low = u8::try_from(mask & 0x7f).unwrap_or(0);
    let mut message = Vec::with_capacity(7);
    message.push(MESSAGE_POINTER_EVENT);
    let high = mask >> 7;
    message.push(if extended && high != 0 { 0x80 | low } else { low });
    message.extend_from_slice(&x.to_be_bytes());
    message.extend_from_slice(&y.to_be_bytes());
    if extended && high != 0 {
        message.push(u8::try_from(high).unwrap_or(0));
    }
    message
}

/// A `KeyEvent`: `[4][down][0][0][u32 keysym]`.
pub fn key_event(down: bool, keysym: u32) -> Vec<u8> {
    let mut message = vec![MESSAGE_KEY_EVENT, u8::from(down), 0, 0];
    message.extend_from_slice(&keysym.to_be_bytes());
    message
}

/// A QEMU Extended Key Event: `[255][0][u16 down][u32 keysym][u32 keycode]`.
pub fn qemu_key_event(down: bool, keysym: u32, keycode: u32) -> Vec<u8> {
    let mut message = vec![MESSAGE_QEMU, QEMU_EXTENDED_KEY_EVENT];
    message.extend_from_slice(&u16::from(down).to_be_bytes());
    message.extend_from_slice(&keysym.to_be_bytes());
    message.extend_from_slice(&keycode.to_be_bytes());
    message
}

/// The input waiting for the socket (R11's back-pressure).
///
/// Messages are written as soon as they are queued, without waiting: what the socket takes is
/// gone, and what it does not stays here until it is writable again. Bytes already handed to a
/// write are committed; behind them, a queued move is replaced by a newer one, while every other
/// message keeps its place.
#[derive(Debug, Default)]
pub struct Outbox {
    /// The committed bytes, and how many of them were written.
    sending: Vec<u8>,
    sent: usize,
    queue: VecDeque<Out>,
}

/// The input backlog reached [`MAX_QUEUED_INPUT`] messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Backlog;

impl Outbox {
    /// Queues `out`: a move replaces the move queued last, if that one was not written yet.
    pub fn push(&mut self, out: Out) -> Result<(), Backlog> {
        if let (Out::Move(_), Some(last @ Out::Move(_))) = (&out, self.queue.back_mut()) {
            *last = out;
            return Ok(());
        }
        if self.queue.len() >= MAX_QUEUED_INPUT {
            return Err(Backlog);
        }
        self.queue.push_back(out);
        Ok(())
    }

    /// Nothing waits to be written.
    pub fn is_empty(&self) -> bool {
        self.sent == self.sending.len() && self.queue.is_empty()
    }

    /// Writes what waits with `write`, a non-blocking write, until it is all written or `write`
    /// would block (the rest waits for the next call).
    pub fn flush(&mut self, mut write: impl FnMut(&[u8]) -> io::Result<usize>) -> io::Result<()> {
        loop {
            if self.sent == self.sending.len() {
                self.sending.clear();
                self.sent = 0;
                if self.queue.is_empty() {
                    return Ok(());
                }
                for out in self.queue.drain(..) {
                    self.sending.extend_from_slice(out.bytes());
                }
            }
            match write(&self.sending[self.sent..]) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(written) => self.sent += written,
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => return Ok(()),
                Err(err) => return Err(err),
            }
        }
    }
}

/// The key sequences of R14b's Send keys actions.
#[cfg_attr(
    not(test),
    allow(dead_code, reason = "the pane's Send keys menu (V4b) sends these sequences")
)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendKeys {
    CtrlAltDel,
    CtrlEsc,
    AltF4,
    AltTab,
    /// The Windows key alone.
    Win,
    /// Ctrl+Alt+F1–F12 (a Linux console switch); another number is no key.
    CtrlAltF(u8),
}

const CTRL: (u8, bool) = (0x1d, false);
const ALT: (u8, bool) = (0x38, false);

#[cfg_attr(
    not(test),
    allow(dead_code, reason = "the pane's Send keys menu (V4b) sends these sequences")
)]
impl SendKeys {
    /// The keys, as (scancode, E0 prefix), in the order they are pressed.
    pub fn keys(self) -> Vec<(u8, bool)> {
        match self {
            Self::CtrlAltDel => vec![CTRL, ALT, (0x53, true)],
            Self::CtrlEsc => vec![CTRL, (0x01, false)],
            Self::AltF4 => vec![ALT, (0x3e, false)],
            Self::AltTab => vec![ALT, (0x0f, false)],
            Self::Win => vec![(0x5b, true)],
            Self::CtrlAltF(number) => match number {
                1..=10 => vec![CTRL, ALT, (0x3a + number, false)],
                11 => vec![CTRL, ALT, (0x57, false)],
                12 => vec![CTRL, ALT, (0x58, false)],
                _ => Vec::new(),
            },
        }
    }

    /// The events the tab sends: every key pressed in order, then released in reverse.
    pub fn events(self) -> Vec<InputEvent> {
        let keys = self.keys();
        let event = |(code, extended): (u8, bool), released| InputEvent::Key {
            code,
            extended,
            extended1: false,
            released,
        };
        let presses = keys.iter().map(|key| event(*key, false));
        let releases = keys.iter().rev().map(|key| event(*key, true));
        presses.chain(releases).collect()
    }
}
