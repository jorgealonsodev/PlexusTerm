/**
 * The local cursor (R8): a `KIND_CURSOR` message is decoded, and its size decides how the pane
 * shows it: a CSS cursor up to 128×128 (the OS draws it), a layer that follows the pointer up to
 * 256×256, nothing for a 0×0 shape; anything larger, or malformed, is refused.
 */
import { describe, expect, it } from "vitest";
import {
  CURSOR_VIEW,
  cssCursor,
  cursorView,
  KIND_CURSOR,
  layerOffset,
  parseCursor,
  type CursorShape,
} from "./vncCursor";

/** A cursor message as frames.rs writes it: header, then the shape, then straight RGBA. */
function cursorMessage(width: number, height: number, hotX: number, hotY: number, extra = 0): ArrayBuffer {
  const pixels = width * height * 4;
  const buffer = new ArrayBuffer(13 + 8 + pixels + extra);
  const view = new DataView(buffer);
  view.setUint8(0, KIND_CURSOR);
  view.setUint32(1, 0, true);
  view.setBigUint64(5, 42n, true);
  view.setUint16(13, width, true);
  view.setUint16(15, height, true);
  view.setUint16(17, hotX, true);
  view.setUint16(19, hotY, true);
  for (let i = 0; i < pixels; i += 1) view.setUint8(21 + i, i & 0xff);
  return buffer;
}

const shape = (width: number, height: number, hotX = 0, hotY = 0): CursorShape => ({
  width,
  height,
  hotX,
  hotY,
  rgba: new Uint8ClampedArray(width * height * 4),
});

describe("parseCursor", () => {
  it("is kind 7, as frames.rs sends it", () => {
    expect(KIND_CURSOR).toBe(7);
  });

  it("reads the size, the hot spot and the RGBA pixels", () => {
    const parsed = parseCursor(cursorMessage(2, 3, 1, 2));
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({ width: 2, height: 3, hotX: 1, hotY: 2 });
    expect(parsed!.rgba.length).toBe(2 * 3 * 4);
    expect(Array.from(parsed!.rgba.slice(0, 5))).toEqual([0, 1, 2, 3, 4]);
  });

  it("reads a 0×0 shape (a hidden cursor)", () => {
    expect(parseCursor(cursorMessage(0, 0, 0, 0))).toMatchObject({ width: 0, height: 0 });
  });

  it("refuses other kinds, other surfaces, a wrong length and a shape over 256 on a side", () => {
    const other = cursorMessage(1, 1, 0, 0);
    new DataView(other).setUint8(0, 2);
    expect(parseCursor(other)).toBeNull();
    const surface = cursorMessage(1, 1, 0, 0);
    new DataView(surface).setUint32(1, 3, true);
    expect(parseCursor(surface)).toBeNull();
    expect(parseCursor(cursorMessage(2, 2, 0, 0, 1))).toBeNull();
    expect(parseCursor(cursorMessage(2, 2, 0, 0).slice(0, 30))).toBeNull();
    expect(parseCursor(cursorMessage(257, 1, 0, 0))).toBeNull();
    expect(parseCursor(new ArrayBuffer(5))).toBeNull();
  });

  it("keeps a hot spot outside the shape inside it", () => {
    expect(parseCursor(cursorMessage(4, 4, 9, 9))).toMatchObject({ hotX: 3, hotY: 3 });
  });
});

describe("cursorView (R8)", () => {
  it("hides the pointer for a 0×0 shape", () => {
    expect(cursorView(shape(0, 0))).toBe(CURSOR_VIEW.HIDDEN);
  });

  it("uses a CSS cursor up to 128×128", () => {
    expect(cursorView(shape(16, 16))).toBe(CURSOR_VIEW.CSS);
    expect(cursorView(shape(128, 128))).toBe(CURSOR_VIEW.CSS);
  });

  it("uses a layer above that, up to 256×256", () => {
    expect(cursorView(shape(129, 10))).toBe(CURSOR_VIEW.LAYER);
    expect(cursorView(shape(10, 256))).toBe(CURSOR_VIEW.LAYER);
  });

  it("refuses anything larger (the backend never sends it)", () => {
    expect(cursorView(shape(257, 10))).toBe(CURSOR_VIEW.REFUSED);
  });
});

describe("cssCursor", () => {
  it("is the image at its hot spot, with the default cursor as fallback", () => {
    expect(cssCursor("data:image/png;base64,AAAA", 3, 7)).toBe('url("data:image/png;base64,AAAA") 3 7, auto');
  });
});

describe("layerOffset", () => {
  it("puts the shape's hot spot under the pointer, relative to the pane", () => {
    expect(layerOffset(150, 220, { left: 100, top: 200 }, shape(200, 200, 10, 5))).toEqual({ x: 40, y: 15 });
  });
});
