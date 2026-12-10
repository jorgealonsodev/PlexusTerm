/**
 * The tab's control messages of slice 12 (PRD P4, P6; `src-tauri/src/rdp/input.rs`): one frame
 * acknowledgement per closed frame, with the `END_FRAME` stamp echoed, and the pane's visibility.
 * Byte for byte, because `input.rs` reads exactly this layout.
 */
import { describe, expect, it } from "vitest";
import {
  CONTROL_MESSAGE,
  FOCUS_PANE,
  VISIBLE_PANE,
  VISIBLE_PAGE_HIDDEN,
  ackMessage,
  focusMessage,
  visibilityMessage,
} from "./sessionControl";

const bytes = (buffer: ArrayBuffer) => Array.from(new Uint8Array(buffer));

describe("frame acknowledgements (P4)", () => {
  it("writes kind 3, the frame id and the stamp, little-endian", () => {
    expect(bytes(ackMessage(7, 0x0102_0304_0506_0708n))).toEqual([
      CONTROL_MESSAGE.ACK,
      7, 0, 0, 0,
      0x08, 0x07, 0x06, 0x05, 0x04, 0x03, 0x02, 0x01,
    ]);
    expect(ackMessage(1, 0n).byteLength).toBe(13);
  });

  it("keeps the frame id inside its 32 bits and the stamp inside its 64", () => {
    const message = ackMessage(0xffff_ffff, 0xffff_ffff_ffff_ffffn);
    expect(bytes(message).slice(1, 5)).toEqual([0xff, 0xff, 0xff, 0xff]);
    expect(bytes(message).slice(5)).toEqual(new Array<number>(8).fill(0xff));
    expect(CONTROL_MESSAGE.ACK).toBe(3);
  });
});

describe("visibility (P6)", () => {
  it("writes kind 4 and the two bits", () => {
    expect(CONTROL_MESSAGE.VISIBLE).toBe(4);
    expect(bytes(visibilityMessage(true, false))).toEqual([CONTROL_MESSAGE.VISIBLE, VISIBLE_PANE]);
    expect(bytes(visibilityMessage(true, true))).toEqual([
      CONTROL_MESSAGE.VISIBLE,
      VISIBLE_PANE | VISIBLE_PAGE_HIDDEN,
    ]);
    expect(bytes(visibilityMessage(false, false))).toEqual([CONTROL_MESSAGE.VISIBLE, 0]);
    expect(bytes(visibilityMessage(false, true))).toEqual([CONTROL_MESSAGE.VISIBLE, VISIBLE_PAGE_HIDDEN]);
    expect(visibilityMessage(true, false).byteLength).toBe(2);
  });
});

describe("the pane's focus (R10)", () => {
  it("writes kind 5 and the bit", () => {
    expect(CONTROL_MESSAGE.FOCUS).toBe(5);
    expect(bytes(focusMessage(true))).toEqual([CONTROL_MESSAGE.FOCUS, FOCUS_PANE]);
    expect(bytes(focusMessage(false))).toEqual([CONTROL_MESSAGE.FOCUS, 0]);
    expect(focusMessage(true).byteLength).toBe(2);
  });
});
