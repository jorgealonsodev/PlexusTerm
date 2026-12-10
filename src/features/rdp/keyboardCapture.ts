/**
 * The keyboard and pointer rules of an RDP pane (R8, R9), kept apart from the component so they
 * are tested on their own.
 *
 * While the pane has the keyboard, every key the window receives goes to the remote as a
 * scancode, PlexusTerm's own shortcuts (palette, tabs, panes) included. Never captured: the
 * release chord, Ctrl+Alt+Home, and the chords the OS reserves (Ctrl+Alt+Del, and Linux's
 * Ctrl+Alt+F1–F12 console switch). Keys the OS takes before the window sees them (Alt+Tab, the
 * Windows key on Windows) cannot be captured by a web view at all.
 */
import { scancodeOf } from "./scancodes";

export const KEY_ACTION = {
  /** The release chord: the pane gives the keyboard back. */
  RELEASE: "release",
  /** A chord the OS reserves: left alone, never sent. */
  OS: "os",
  /** Sent as its scancode. */
  FORWARD: "forward",
  /** No key of a PC keyboard, but one character: sent as Unicode. */
  UNICODE: "unicode",
  /** Nothing to send (IME composition, unknown keys). */
  IGNORE: "ignore",
} as const;
export type KeyAction = (typeof KEY_ACTION)[keyof typeof KEY_ACTION];

/** The parts of a `KeyboardEvent` the rules read. */
export interface KeyLike {
  code: string;
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/** The release chord's key, with Ctrl and Alt (R9). */
export const RELEASE_CODE = "Home";

/** What a key event does while the pane has the keyboard. */
export function keyAction(event: KeyLike): KeyAction {
  // An input method is composing: its result arrives as text (compositionend).
  if (event.isComposing || event.keyCode === 229) return KEY_ACTION.IGNORE;
  const chord = event.ctrlKey && event.altKey;
  if (chord && event.code === RELEASE_CODE) return KEY_ACTION.RELEASE;
  if (chord && (event.code === "Delete" || /^F([1-9]|1[0-2])$/.test(event.code))) return KEY_ACTION.OS;
  if (scancodeOf(event.code)) return KEY_ACTION.FORWARD;
  if ([...event.key].length === 1) return KEY_ACTION.UNICODE;
  return KEY_ACTION.IGNORE;
}

/** The lock keys' states as the wire takes them: 1 Scroll Lock, 2 Num Lock, 4 Caps Lock. */
export function lockStates(event: { getModifierState(key: string): boolean }): number {
  return (
    (event.getModifierState("ScrollLock") ? 1 : 0) |
    (event.getModifierState("NumLock") ? 2 : 0) |
    (event.getModifierState("CapsLock") ? 4 : 0)
  );
}

/** A rectangle on screen, in CSS pixels. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * The desktop pixel under a point of the canvas `box`, which shows the `surface` scaled with its
 * aspect kept (bars around it). Null outside the picture, or before the desktop has a size.
 */
export function toDesktop(
  clientX: number,
  clientY: number,
  box: Box,
  surface: { width: number; height: number },
): { x: number; y: number } | null {
  if (surface.width < 1 || surface.height < 1 || box.width <= 0 || box.height <= 0) return null;
  const scale = Math.min(box.width / surface.width, box.height / surface.height);
  const left = box.left + (box.width - surface.width * scale) / 2;
  const top = box.top + (box.height - surface.height * scale) / 2;
  const x = Math.floor((clientX - left) / scale);
  const y = Math.floor((clientY - top) / scale);
  if (x < 0 || y < 0 || x >= surface.width || y >= surface.height) return null;
  return { x, y };
}

/**
 * A desktop size to ask for: device pixels, and the scale in percent. The one shape for both the
 * first size (`rdp_connect`'s `fit`, `rdpSession.ts`) and later resize requests.
 */
export interface FitSize {
  width: number;
  height: number;
  scale: number;
}

/** The smallest and largest remote desktop side (R8). */
const MIN_SIDE = 200;
const MAX_SIDE = 8192;

/**
 * The desktop that fits a pane of `cssWidth` × `cssHeight` at `dpr` (R8): its size in device
 * pixels, each side within 200–8192 and the width even, and `DesktopScaleFactor` = round(DPR × 100).
 */
export function fitSize(cssWidth: number, cssHeight: number, dpr: number): FitSize {
  const side = (css: number) => Math.min(MAX_SIDE, Math.max(MIN_SIDE, Math.floor(css * dpr)));
  return { width: side(cssWidth) & ~1, height: side(cssHeight), scale: Math.round(dpr * 100) };
}

/** `WheelEvent.deltaMode`: what one unit of `delta` is, and how many 120ths of a notch it makes. */
const WHEEL_UNITS = [
  // Pixels: a notch scrolls about 100 of them.
  1.2,
  // Lines: three to a notch.
  40,
  // Pages.
  120,
];

/**
 * Turns `WheelEvent` deltas into wheel rotation (120 a notch; the browser's down or right is
 * negative). Fractions of a unit are kept for the next event, so a touchpad's small deltas still
 * add up.
 */
export class WheelAccumulator {
  private rest = 0;

  take(delta: number, mode: number): number {
    this.rest -= delta * (WHEEL_UNITS[mode] ?? WHEEL_UNITS[0]);
    const whole = Math.trunc(this.rest);
    this.rest -= whole;
    // No negative zero.
    return whole + 0;
  }
}
