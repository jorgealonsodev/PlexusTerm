//! X11 keysyms for the keys the tab sends (R11): a PC scancode (set 1, the code RDP uses) mapped to
//! the keysym it produces on a **US layout**, and Unicode code points mapped to their keysyms.
//!
//! A `KeyEvent` (client message 4) names a keysym, not a key, so the server needs the symbol the
//! user meant. The tab sends scancodes (`crate::rdp::input`), and a scancode only becomes a symbol
//! through a layout; this table assumes US. **Non-US layouts** therefore need one of the other
//! paths: QEMU Extended Key Event, where the server maps the scancode with its own layout
//! ([`super::input`]), or the tab's Unicode events (IME results, characters with no scancode, and
//! in V4b the characters a non-US layout produces), which [`unicode`] maps to keysyms whatever the
//! layout.
//!
//! Shift is applied by [`scancode`] (the printable keys' shifted symbols), Num Lock to the keypad;
//! Caps Lock is left to the server, which applies its own lock state to the letters.

/// `XK_Shift_L`, `XK_Shift_R`: the keys whose state [`scancode`] reads.
pub const SHIFT_L: u8 = 0x2a;
pub const SHIFT_R: u8 = 0x36;

/// The printable keys of the main block: (scancode, unshifted, shifted), US layout.
const PRINTABLE: &[(u8, u8, u8)] = &[
    (0x02, b'1', b'!'),
    (0x03, b'2', b'@'),
    (0x04, b'3', b'#'),
    (0x05, b'4', b'$'),
    (0x06, b'5', b'%'),
    (0x07, b'6', b'^'),
    (0x08, b'7', b'&'),
    (0x09, b'8', b'*'),
    (0x0a, b'9', b'('),
    (0x0b, b'0', b')'),
    (0x0c, b'-', b'_'),
    (0x0d, b'=', b'+'),
    (0x10, b'q', b'Q'),
    (0x11, b'w', b'W'),
    (0x12, b'e', b'E'),
    (0x13, b'r', b'R'),
    (0x14, b't', b'T'),
    (0x15, b'y', b'Y'),
    (0x16, b'u', b'U'),
    (0x17, b'i', b'I'),
    (0x18, b'o', b'O'),
    (0x19, b'p', b'P'),
    (0x1a, b'[', b'{'),
    (0x1b, b']', b'}'),
    (0x1e, b'a', b'A'),
    (0x1f, b's', b'S'),
    (0x20, b'd', b'D'),
    (0x21, b'f', b'F'),
    (0x22, b'g', b'G'),
    (0x23, b'h', b'H'),
    (0x24, b'j', b'J'),
    (0x25, b'k', b'K'),
    (0x26, b'l', b'L'),
    (0x27, b';', b':'),
    (0x28, b'\'', b'"'),
    (0x29, b'`', b'~'),
    (0x2b, b'\\', b'|'),
    (0x2c, b'z', b'Z'),
    (0x2d, b'x', b'X'),
    (0x2e, b'c', b'C'),
    (0x2f, b'v', b'V'),
    (0x30, b'b', b'B'),
    (0x31, b'n', b'N'),
    (0x32, b'm', b'M'),
    (0x33, b',', b'<'),
    (0x34, b'.', b'>'),
    (0x35, b'/', b'?'),
];

/// Keys without the E0 prefix that are not printable (or are the space bar).
const PLAIN: &[(u8, u32)] = &[
    (0x01, 0xff1b), // Escape
    (0x0e, 0xff08), // BackSpace
    (0x0f, 0xff09), // Tab
    (0x1c, 0xff0d), // Return
    (0x1d, 0xffe3), // Control_L
    (SHIFT_L, 0xffe1),
    (SHIFT_R, 0xffe2),
    (0x37, 0xffaa), // KP_Multiply
    (0x38, 0xffe9), // Alt_L
    (0x39, 0x0020), // space
    (0x3a, 0xffe5), // Caps_Lock
    (0x3b, 0xffbe), // F1
    (0x3c, 0xffbf),
    (0x3d, 0xffc0),
    (0x3e, 0xffc1),
    (0x3f, 0xffc2),
    (0x40, 0xffc3),
    (0x41, 0xffc4),
    (0x42, 0xffc5),
    (0x43, 0xffc6),
    (0x44, 0xffc7), // F10
    (0x45, 0xff7f), // Num_Lock
    (0x46, 0xff14), // Scroll_Lock
    (0x4a, 0xffad), // KP_Subtract
    (0x4e, 0xffab), // KP_Add
    (0x57, 0xffc8), // F11
];

/// The keypad: (scancode, with Num Lock on, with it off).
const KEYPAD: &[(u8, u32, u32)] = &[
    (0x47, 0xffb7, 0xff95), // KP_7 / KP_Home
    (0x48, 0xffb8, 0xff97), // KP_8 / KP_Up
    (0x49, 0xffb9, 0xff9a), // KP_9 / KP_Prior
    (0x4b, 0xffb4, 0xff96), // KP_4 / KP_Left
    (0x4c, 0xffb5, 0xff9d), // KP_5 / KP_Begin
    (0x4d, 0xffb6, 0xff98), // KP_6 / KP_Right
    (0x4f, 0xffb1, 0xff9c), // KP_1 / KP_End
    (0x50, 0xffb2, 0xff99), // KP_2 / KP_Down
    (0x51, 0xffb3, 0xff9b), // KP_3 / KP_Next
    (0x52, 0xffb0, 0xff9e), // KP_0 / KP_Insert
    (0x53, 0xffae, 0xff9f), // KP_Decimal / KP_Delete
];

/// Keys with the E0 prefix.
const EXTENDED: &[(u8, u32)] = &[
    (0x1c, 0xff8d), // KP_Enter
    (0x1d, 0xffe4), // Control_R
    (0x35, 0xffaf), // KP_Divide
    (0x37, 0xff61), // Print
    (0x38, 0xffea), // Alt_R (US: no AltGr)
    (0x47, 0xff50), // Home
    (0x48, 0xff52), // Up
    (0x49, 0xff55), // Prior
    (0x4b, 0xff51), // Left
    (0x4d, 0xff53), // Right
    (0x4f, 0xff57), // End
    (0x50, 0xff54), // Down
    (0x51, 0xff56), // Next
    (0x52, 0xff63), // Insert
    (0x53, 0xffff), // Delete
    (0x5b, 0xffeb), // Super_L
    (0x5c, 0xffec), // Super_R
    (0x5d, 0xff67), // Menu
    (0x46, 0xff6b), // Break (Ctrl+Pause)
];

/// `XK_Pause`: the E1-prefixed key.
pub const PAUSE: u32 = 0xff13;
/// `XK_F12`.
const F12: u32 = 0xffc9;
/// The 102nd key of ISO keyboards (`IntlBackslash`); US keyboards have none, so it is `<`/`>`.
const ISO_102: u8 = 0x56;

/// The keysym the scancode `code` (with the E0 prefix when `extended`, E1 when `extended1`)
/// produces on a US layout, given whether Shift and Num Lock are on. `None` for codes this table
/// does not know: the key is then not sent on the keysym path.
pub fn scancode(
    code: u8,
    extended: bool,
    extended1: bool,
    shift: bool,
    num_lock: bool,
) -> Option<u32> {
    if extended1 {
        return (code == 0x1d).then_some(PAUSE);
    }
    if extended {
        return EXTENDED
            .iter()
            .find(|(c, _)| *c == code)
            .map(|(_, keysym)| *keysym);
    }
    if let Some((_, plain, shifted)) = PRINTABLE.iter().find(|(c, _, _)| *c == code) {
        return Some(u32::from(if shift { *shifted } else { *plain }));
    }
    if let Some((_, on, off)) = KEYPAD.iter().find(|(c, _, _)| *c == code) {
        return Some(if num_lock { *on } else { *off });
    }
    match code {
        ISO_102 => Some(u32::from(if shift { b'>' } else { b'<' })),
        0x58 => Some(F12),
        _ => PLAIN
            .iter()
            .find(|(c, _)| *c == code)
            .map(|(_, keysym)| *keysym),
    }
}

/// The keysym of a Unicode character: Latin-1 printable characters are their own keysyms, any
/// other character is `0x01000000 + code point` (X11's Unicode keysyms). Control characters have
/// none: they are not typed text.
pub fn unicode(character: char) -> Option<u32> {
    let point = u32::from(character);
    if character.is_control() {
        return None;
    }
    if (0x20..=0x7e).contains(&point) || (0xa0..=0xff).contains(&point) {
        return Some(point);
    }
    Some(0x0100_0000 + point)
}
