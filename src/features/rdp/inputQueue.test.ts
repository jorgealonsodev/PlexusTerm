/**
 * P5: the tab's input goes through a queue that coalesces mouse moves and sends batches on the
 * video socket, never one message (or `invoke`) per event. The wire format is `input.rs`'s.
 */
import { describe, expect, it, vi } from "vitest";
import { InputQueue, MOUSE_BUTTON, MOVE_FLUSH_MS, type Schedule } from "./inputQueue";

/** The events of a batch, as `[kind, flags, a, b, c]`. */
function decode(message: ArrayBuffer): number[][] {
  const view = new DataView(message);
  expect(view.getUint8(0)).toBe(1);
  const count = view.getUint16(1, true);
  expect(message.byteLength).toBe(3 + count * 8);
  const events: number[][] = [];
  for (let i = 0; i < count; i += 1) {
    const at = 3 + i * 8;
    events.push([
      view.getUint8(at),
      view.getUint8(at + 1),
      view.getUint16(at + 2, true),
      view.getUint16(at + 4, true),
      view.getInt16(at + 6, true),
    ]);
  }
  return events;
}

function setup() {
  const sent: ArrayBuffer[] = [];
  const timers: { flush: () => void; ms: number; cancelled: boolean }[] = [];
  const schedule: Schedule = (flush, ms) => {
    const timer = { flush, ms, cancelled: false };
    timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };
  const queue = new InputQueue((message) => sent.push(message), schedule);
  const runTimers = () => {
    for (const timer of timers.splice(0)) if (!timer.cancelled) timer.flush();
  };
  return { queue, sent, timers, runTimers };
}

describe("the input queue", () => {
  it("coalesces moves and sends them once per flush interval", () => {
    const { queue, sent, timers, runTimers } = setup();
    queue.move(1, 1);
    queue.move(2, 2);
    queue.move(3, 3);
    expect(sent).toHaveLength(0);
    expect(timers.map((timer) => timer.ms)).toEqual([MOVE_FLUSH_MS]);
    runTimers();
    expect(sent.map(decode)).toEqual([[[3, 0, 3, 3, 0]]]);
  });

  it("sends a key at once, with the move before it in the same batch", () => {
    const { queue, sent, timers } = setup();
    queue.move(5, 6);
    queue.press(0x1e, false, false);
    expect(sent.map(decode)).toEqual([
      [
        [3, 0, 5, 6, 0],
        [1, 0, 0x1e, 0, 0],
      ],
    ]);
    expect(timers.every((timer) => timer.cancelled)).toBe(true);
  });

  it("encodes keys, buttons, the wheels and the lock keys", () => {
    const { queue, sent } = setup();
    queue.press(0x38, true, true);
    queue.press(0x1d, false, false, true);
    queue.button(MOUSE_BUTTON.RIGHT, 7, 8, false);
    queue.button(MOUSE_BUTTON.FORWARD, 7, 8, true);
    queue.wheel(9, 10, -240, false);
    queue.wheel(9, 10, 120, true);
    queue.locks(0b0110);
    expect(sent.map(decode)).toEqual([
      [[1, 3, 0x38, 0, 0]],
      [[1, 4, 0x1d, 0, 0]],
      [[4, 0, 7, 8, 1]],
      [[4, 1, 7, 8, 4]],
      [[5, 0, 9, 10, -240]],
      [[5, 1, 9, 10, 120]],
      [[6, 0b0110, 0, 0, 0]],
    ]);
  });

  it("types text as Unicode key presses, surrogate pairs included", () => {
    const { queue, sent } = setup();
    queue.text("é😀");
    expect(sent.map(decode)).toEqual([
      [
        [2, 0, 0xe9, 0, 0],
        [2, 1, 0xe9, 0, 0],
        [2, 0, 0xd83d, 0, 0],
        [2, 0, 0xde00, 0, 0],
        [2, 1, 0xd83d, 0, 0],
        [2, 1, 0xde00, 0, 0],
      ],
    ]);
  });

  it("keeps positions and wheel turns inside the wire's ranges", () => {
    const { queue, sent } = setup();
    queue.button(MOUSE_BUTTON.LEFT, -5, 70000, false);
    queue.wheel(0, 0, 100000, false);
    expect(sent.map(decode)).toEqual([[[4, 0, 0, 65535, 0]], [[5, 0, 0, 0, 32767]]]);
  });

  it("sends resize requests as their own message", () => {
    const { queue, sent } = setup();
    queue.resize(1280, 720, 150);
    const view = new DataView(sent[0]);
    expect(sent[0].byteLength).toBe(7);
    expect([view.getUint8(0), view.getUint16(1, true), view.getUint16(3, true), view.getUint16(5, true)]).toEqual([
      2, 1280, 720, 150,
    ]);
  });

  it("sends nothing once disposed", () => {
    const send = vi.fn();
    const queue = new InputQueue(send, () => () => {});
    queue.move(1, 1);
    queue.dispose();
    queue.press(0x1e, false, false);
    queue.flush();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("T9 verifier probes (L55)", () => {
  it("coalesces moves for 8 ms", () => {
    expect(MOVE_FLUSH_MS).toBe(8);
    const { queue, sent, timers, runTimers } = setup();
    queue.move(1, 2);
    queue.move(3, 4);
    expect(timers.map((timer) => timer.ms)).toEqual([8]);
    expect(sent).toEqual([]);
    runTimers();
    expect(sent.map(decode)).toEqual([[[3, 0, 3, 4, 0]]]);
  });
});
