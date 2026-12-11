/**
 * The keyboard of a VNC pane (`docs/vnc-prd.md` R11, R14b), kept apart from the component so it is
 * tested on its own.
 *
 * **Keys.** A VNC pane captures the keyboard exactly as an RDP pane does (`../rdp/keyboardCapture.ts`:
 * the same release chord, Ctrl+Alt+Home, and the same OS chords left alone) and sends keys as
 * scancodes on the shared input framing (`../rdp/inputQueue.ts`). The backend sends a scancode as a
 * QEMU Extended Key Event when the server has it (the server's own layout decides the character), and
 * otherwise as the keysym of the **US** layout (`src-tauri/src/vnc/keysym.rs`). The wire carries no
 * `KeyboardEvent.key`, so a character the US table cannot type on that key -- `ñ`, `€` with AltGr,
 * `ê` after a dead key, `@` on a Spanish AltGr+2 -- is sent as Unicode instead, which the backend
 * turns into its keysym on both paths. The dead key itself sends nothing: its character arrives with
 * the next key.
 *
 * **Send keys** (R14b): the key sequences of `SendKeys` in `src-tauri/src/vnc/input.rs`, every key
 * pressed in order then released in reverse, sent as an ordinary input batch (so a view-only session
 * drops them, R13). The tab menu and the palette reach a pane through {@link registerVncPane}.
 *
 * Nothing here is logged: keystrokes never leave the input queue except to the session.
 */
import { KEY_ACTION, keyAction, type KeyAction, type KeyLike } from "../rdp/keyboardCapture";
import { scancodeOf, type Scancode } from "../rdp/scancodes";

/** The Send keys actions (`SendKeys` in vnc/input.rs). */
export const SEND_KEYS = {
  CTRL_ALT_DEL: "ctrlAltDel",
  CTRL_ESC: "ctrlEsc",
  ALT_F4: "altF4",
  ALT_TAB: "altTab",
  /** The Windows key alone. */
  WIN: "win",
  /** Ctrl+Alt+F1–F12 (a Linux console switch). */
  CTRL_ALT_F: "ctrlAltF",
} as const;

export type SendKeysAction =
  | { kind: Exclude<(typeof SEND_KEYS)[keyof typeof SEND_KEYS], typeof SEND_KEYS.CTRL_ALT_F> }
  | { kind: typeof SEND_KEYS.CTRL_ALT_F; number: number };

/** Every action the menu offers, in its order. */
export const SEND_KEYS_ACTIONS: readonly SendKeysAction[] = [
  { kind: SEND_KEYS.CTRL_ALT_DEL },
  { kind: SEND_KEYS.CTRL_ESC },
  { kind: SEND_KEYS.ALT_F4 },
  { kind: SEND_KEYS.ALT_TAB },
  { kind: SEND_KEYS.WIN },
  ...Array.from({ length: 12 }, (_, i) => ({ kind: SEND_KEYS.CTRL_ALT_F, number: i + 1 }) as const),
];

const CTRL: Scancode = { code: 0x1d, extended: false };
const ALT: Scancode = { code: 0x38, extended: false };

/** The keys of `action`, in the order they are pressed (`SendKeys::keys`). */
function sendKeysKeys(action: SendKeysAction): Scancode[] {
  switch (action.kind) {
    case SEND_KEYS.CTRL_ALT_DEL:
      return [CTRL, ALT, { code: 0x53, extended: true }];
    case SEND_KEYS.CTRL_ESC:
      return [CTRL, { code: 0x01, extended: false }];
    case SEND_KEYS.ALT_F4:
      return [ALT, { code: 0x3e, extended: false }];
    case SEND_KEYS.ALT_TAB:
      return [ALT, { code: 0x0f, extended: false }];
    case SEND_KEYS.WIN:
      return [{ code: 0x5b, extended: true }];
    case SEND_KEYS.CTRL_ALT_F: {
      const n = action.number;
      if (Number.isInteger(n) && n >= 1 && n <= 10) return [CTRL, ALT, { code: 0x3a + n, extended: false }];
      if (n === 11) return [CTRL, ALT, { code: 0x57, extended: false }];
      if (n === 12) return [CTRL, ALT, { code: 0x58, extended: false }];
      return [];
    }
  }
}

/** One key event of a Send keys sequence. */
export interface SendKeysEvent {
  code: number;
  extended: boolean;
  released: boolean;
}

/** The events of `action`: every key pressed in order, then released in reverse (`SendKeys::events`). */
export function sendKeysEvents(action: SendKeysAction): SendKeysEvent[] {
  const keys = sendKeysKeys(action);
  return [
    ...keys.map(({ code, extended }) => ({ code, extended, released: false })),
    ...[...keys].reverse().map(({ code, extended }) => ({ code, extended, released: true })),
  ];
}

/** The keys of `action` as a menu names them (key names are the same in every language). */
export function sendKeysName(action: SendKeysAction): string {
  switch (action.kind) {
    case SEND_KEYS.CTRL_ALT_DEL:
      return "Ctrl+Alt+Del";
    case SEND_KEYS.CTRL_ESC:
      return "Ctrl+Esc";
    case SEND_KEYS.ALT_F4:
      return "Alt+F4";
    case SEND_KEYS.ALT_TAB:
      return "Alt+Tab";
    case SEND_KEYS.WIN:
      return "Win";
    case SEND_KEYS.CTRL_ALT_F:
      return `Ctrl+Alt+F${action.number}`;
  }
}

/** What sending keys to a pane did. */
export const SEND_RESULT = {
  SENT: "sent",
  /** No pane, or its session has no open socket. */
  NOT_CONNECTED: "notConnected",
  /** The session is view only (R13): nothing is sent. */
  VIEW_ONLY: "viewOnly",
} as const;
export type SendResult = (typeof SEND_RESULT)[keyof typeof SEND_RESULT];

/** How the tab menu and the palette reach a live VNC pane, by its session id (`vncSessionId`). */
export interface VncPaneControls {
  sendKeys(action: SendKeysAction): SendResult;
  /** The tab menu's Disconnect (R14): closes the connection; false when it was not connected. */
  disconnect?(): boolean;
}

const panes = new Map<string, VncPaneControls>();

/** Registers a pane's controls; the returned function removes them (only if still its own). */
export function registerVncPane(id: string, controls: VncPaneControls): () => void {
  panes.set(id, controls);
  return () => {
    if (panes.get(id) === controls) panes.delete(id);
  };
}

/** Sends `action` to the pane of `id`. */
export function sendVncKeys(id: string, action: SendKeysAction): SendResult {
  return panes.get(id)?.sendKeys(action) ?? SEND_RESULT.NOT_CONNECTED;
}

/** Disconnects the pane of `id` (R14); false when there is none, or it was not connected. */
export function disconnectVnc(id: string): boolean {
  return panes.get(id)?.disconnect?.() ?? false;
}

/**
 * What the US layout types on each key, unshifted and shifted (`PRINTABLE` and `ISO_102` in
 * vnc/keysym.rs): the characters the backend's keysym fallback can produce from a scancode.
 */
const US_LAYOUT: Record<string, readonly [string, string]> = {
  Digit1: ["1", "!"],
  Digit2: ["2", "@"],
  Digit3: ["3", "#"],
  Digit4: ["4", "$"],
  Digit5: ["5", "%"],
  Digit6: ["6", "^"],
  Digit7: ["7", "&"],
  Digit8: ["8", "*"],
  Digit9: ["9", "("],
  Digit0: ["0", ")"],
  Minus: ["-", "_"],
  Equal: ["=", "+"],
  BracketLeft: ["[", "{"],
  BracketRight: ["]", "}"],
  Semicolon: [";", ":"],
  Quote: ["'", '"'],
  Backquote: ["`", "~"],
  Backslash: ["\\", "|"],
  Comma: [",", "<"],
  Period: [".", ">"],
  Slash: ["/", "?"],
  IntlBackslash: ["<", ">"],
  Space: [" ", " "],
  ...Object.fromEntries(
    "abcdefghijklmnopqrstuvwxyz".split("").map((letter) => [`Key${letter.toUpperCase()}`, [letter, letter.toUpperCase()]]),
  ),
};

/** Whether the US layout types `character` on `code` with Shift as given (letters in either case: Caps Lock). */
function usTypes(code: string, character: string, shift: boolean): boolean {
  const pair = US_LAYOUT[code];
  if (!pair) return true;
  if (/^Key[A-Z]$/.test(code)) return character.toLowerCase() === pair[0];
  return character === (shift ? pair[1] : pair[0]);
}

/**
 * What a key event does in a VNC pane: RDP's rules (`keyAction`), except that a dead key sends
 * nothing and a key whose character the US keysym table cannot type on it is sent as Unicode.
 */
export function vncKeyAction(event: KeyLike): KeyAction {
  const base = keyAction(event);
  if (base !== KEY_ACTION.FORWARD) return base;
  if (event.key === "Dead") return KEY_ACTION.IGNORE;
  const single = [...event.key].length === 1;
  if (single && scancodeOf(event.code) && !usTypes(event.code, event.key, event.shiftKey)) return KEY_ACTION.UNICODE;
  return KEY_ACTION.FORWARD;
}

/**
 * The modifier keys AltGr holds on the remote (AltGr is the right Alt, and Windows adds a left
 * Ctrl): they are lifted around a Unicode character typed with them, or the remote would read
 * Ctrl+Alt+€.
 */
export const ALTGR_MODIFIERS: readonly string[] = ["ControlLeft", "ControlRight", "AltLeft", "AltRight"];
