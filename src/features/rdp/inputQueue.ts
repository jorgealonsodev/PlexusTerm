/**
 * The tab's input queue (P5, R9): events are encoded into the binary batches `input.rs` reads and
 * sent on the session's video socket (`frameTransport.ts`), never one message per event.
 *
 * Mouse moves are coalesced: a run of moves keeps only its last one, and is sent at most every
 * {@link MOVE_FLUSH_MS}. Every other event (a key, a button, the wheel) is sent at once, after the
 * move waiting before it in the same batch, so a click always lands where the pointer is.
 *
 * ```text
 * input:  [u8 1][u16 count], then per event [u8 kind][u8 flags][u16 a][u16 b][u16 c]
 * resize: [u8 2][u16 width][u16 height][u16 scale %]
 * ```
 *
 * Nothing here is logged: keystrokes never leave this queue except to the session.
 */

/** Mouse buttons as the wire numbers them. */
export const MOUSE_BUTTON = { LEFT: 0, RIGHT: 1, MIDDLE: 2, BACK: 3, FORWARD: 4 } as const;
export type MouseButton = (typeof MOUSE_BUTTON)[keyof typeof MOUSE_BUTTON];

/** How long moves may wait to be coalesced: about two per frame at 60 Hz. */
export const MOVE_FLUSH_MS = 8;

/** The most events one message carries (`MAX_EVENTS` in input.rs). */
const MAX_EVENTS = 512;

const MESSAGE = { INPUT: 1, RESIZE: 2 } as const;
const KIND = { KEY: 1, UNICODE: 2, MOVE: 3, BUTTON: 4, WHEEL: 5, SYNC: 6 } as const;
/**
 * An event's flag bits. Their meaning depends on the event's kind, so values repeat: RELEASE,
 * EXTENDED and EXTENDED1 are a key's (RELEASE also a button's and a Unicode unit's), HORIZONTAL is
 * the wheel's.
 */
const FLAG = { RELEASE: 1, EXTENDED: 2, EXTENDED1: 4, HORIZONTAL: 1 } as const;

/** Runs `flush` after `ms`; the returned function cancels it. */
export type Schedule = (flush: () => void, ms: number) => () => void;

const timeout: Schedule = (flush, ms) => {
  const id = setTimeout(flush, ms);
  return () => clearTimeout(id);
};

/** One event: kind, flags and its three 16-bit values (`c` signed for the wheel). */
type Event = [kind: number, flags: number, a: number, b: number, c: number];

const u16 = (value: number) => Math.min(0xffff, Math.max(0, Math.round(value)));
const i16 = (value: number) => Math.min(0x7fff, Math.max(-0x8000, Math.round(value)));

export class InputQueue {
  private readonly send: (message: ArrayBuffer) => void;
  private readonly schedule: Schedule;
  private events: Event[] = [];
  private cancelFlush: (() => void) | null = null;
  private disposed = false;

  constructor(send: (message: ArrayBuffer) => void, schedule: Schedule = timeout) {
    this.send = send;
    this.schedule = schedule;
  }

  /** A key press or release, by scancode. */
  press(code: number, extended: boolean, released: boolean, extended1 = false): void {
    const flags = (released ? FLAG.RELEASE : 0) | (extended ? FLAG.EXTENDED : 0) | (extended1 ? FLAG.EXTENDED1 : 0);
    this.now([KIND.KEY, flags, code, 0, 0]);
  }

  /**
   * Types `text` (an IME result, an emoji picker, a key with no scancode) as Unicode presses:
   * each character's UTF-16 units pressed, then released, all in one batch.
   */
  text(text: string): void {
    if (this.disposed) return;
    for (const character of text) {
      const units = Array.from({ length: character.length }, (_, i) => character.charCodeAt(i));
      for (const unit of units) this.events.push([KIND.UNICODE, 0, unit, 0, 0]);
      for (const unit of units) this.events.push([KIND.UNICODE, FLAG.RELEASE, unit, 0, 0]);
    }
    this.flush();
  }

  /** The pointer moved: coalesced with the moves before it, sent within {@link MOVE_FLUSH_MS}. */
  move(x: number, y: number): void {
    if (this.disposed) return;
    const event: Event = [KIND.MOVE, 0, u16(x), u16(y), 0];
    const last = this.events[this.events.length - 1];
    if (last && last[0] === KIND.MOVE) this.events[this.events.length - 1] = event;
    else this.events.push(event);
    this.cancelFlush ??= this.schedule(() => {
      this.cancelFlush = null;
      this.flush();
    }, MOVE_FLUSH_MS);
  }

  button(button: MouseButton, x: number, y: number, released: boolean): void {
    this.now([KIND.BUTTON, released ? FLAG.RELEASE : 0, u16(x), u16(y), button]);
  }

  /** A wheel turn in 120ths of a notch: up (or right, `horizontal`) is positive. */
  wheel(x: number, y: number, delta: number, horizontal: boolean): void {
    this.now([KIND.WHEEL, horizontal ? FLAG.HORIZONTAL : 0, u16(x), u16(y), i16(delta)]);
  }

  /** The lock keys' states: 1 Scroll Lock, 2 Num Lock, 4 Caps Lock, 8 Kana. */
  locks(locks: number): void {
    this.now([KIND.SYNC, locks & 0x0f, 0, 0, 0]);
  }

  /** Asks for a new desktop size (R8), after the input waiting before it. */
  resize(width: number, height: number, scale: number): void {
    if (this.disposed) return;
    this.flush();
    const message = new ArrayBuffer(7);
    const view = new DataView(message);
    view.setUint8(0, MESSAGE.RESIZE);
    view.setUint16(1, u16(width), true);
    view.setUint16(3, u16(height), true);
    view.setUint16(5, u16(scale), true);
    this.send(message);
  }

  /** Sends what is waiting, in batches of at most 512 events. */
  flush(): void {
    this.cancelFlush?.();
    this.cancelFlush = null;
    if (this.disposed) return;
    while (this.events.length > 0) {
      const batch = this.events.splice(0, MAX_EVENTS);
      const message = new ArrayBuffer(3 + batch.length * 8);
      const view = new DataView(message);
      view.setUint8(0, MESSAGE.INPUT);
      view.setUint16(1, batch.length, true);
      batch.forEach(([kind, flags, a, b, c], i) => {
        const at = 3 + i * 8;
        view.setUint8(at, kind);
        view.setUint8(at + 1, flags);
        view.setUint16(at + 2, a, true);
        view.setUint16(at + 4, b, true);
        view.setInt16(at + 6, c, true);
      });
      this.send(message);
    }
  }

  /** Drops what is waiting and sends nothing more (the session ended). */
  dispose(): void {
    this.disposed = true;
    this.cancelFlush?.();
    this.cancelFlush = null;
    this.events = [];
  }

  /** An event that is sent at once, with whatever waits before it. */
  private now(event: Event): void {
    if (this.disposed) return;
    this.events.push(event);
    this.flush();
  }
}
