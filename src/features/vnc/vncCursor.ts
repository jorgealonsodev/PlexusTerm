/**
 * The local cursor of a VNC pane (`docs/vnc-prd.md` R8): the server sends the pointer's shape as a
 * `KIND_CURSOR` frame message (`src-tauri/src/rdp/frames.rs`, built by `src-tauri/src/vnc/cursor.rs`)
 * and the pane shows it at the local pointer, so the pointer has no added latency:
 *
 * ```text
 * [u8 7][u32 surface = 0][u64 ts_ns][u16 width][u16 height][u16 hot_x][u16 hot_y][width*height*4 RGBA]
 * ```
 *
 * The RGBA is straight (not pre-multiplied), rows top to bottom with no padding.
 *
 * - Up to 128×128: a CSS `cursor: url(<PNG data URL>) hotX hotY`, so the operating system draws it.
 * - Up to 256×256: a layer above the canvas, moved on `pointermove` (browsers refuse CSS cursors
 *   larger than 128 on a side).
 * - 0×0: the pointer is hidden.
 * - Larger shapes never arrive (the backend refuses them, §9); one that did is ignored.
 */
import { FRAME_HEADER_LEN } from "../rdp/surfaceUploader";

/** The message kind (`KIND_CURSOR` in frames.rs). */
export const KIND_CURSOR = 7;
/** The largest shape shown as a CSS cursor. */
export const CSS_CURSOR_MAX = 128;
/** The largest shape at all (`MAX_CURSOR_SIDE` in vnc/cursor.rs). */
export const CURSOR_MAX = 256;

const SHAPE_HEADER_LEN = 8;

/** A decoded cursor shape. */
export interface CursorShape {
  width: number;
  height: number;
  /** The hot spot, inside the shape. */
  hotX: number;
  hotY: number;
  /** `width * height` straight RGBA pixels (a view on the message, never copied). */
  rgba: Uint8ClampedArray;
}

/** Reads a cursor message; null when it is not one, or is malformed or too large. */
export function parseCursor(buffer: ArrayBuffer): CursorShape | null {
  if (buffer.byteLength < FRAME_HEADER_LEN + SHAPE_HEADER_LEN) return null;
  const view = new DataView(buffer);
  if (view.getUint8(0) !== KIND_CURSOR || view.getUint32(1, true) !== 0) return null;
  const at = FRAME_HEADER_LEN;
  const width = view.getUint16(at, true);
  const height = view.getUint16(at + 2, true);
  if (width > CURSOR_MAX || height > CURSOR_MAX) return null;
  const pixels = width * height * 4;
  const start = at + SHAPE_HEADER_LEN;
  if (buffer.byteLength !== start + pixels) return null;
  return {
    width,
    height,
    hotX: Math.min(view.getUint16(at + 4, true), Math.max(0, width - 1)),
    hotY: Math.min(view.getUint16(at + 6, true), Math.max(0, height - 1)),
    rgba: new Uint8ClampedArray(buffer, start, pixels),
  };
}

/** How the pane shows a shape. */
export const CURSOR_VIEW = {
  HIDDEN: "hidden",
  CSS: "css",
  LAYER: "layer",
  /** Larger than the backend ever sends: ignored. */
  REFUSED: "refused",
} as const;
export type CursorView = (typeof CURSOR_VIEW)[keyof typeof CURSOR_VIEW];

/** R8's choice for `shape`. */
export function cursorView(shape: Pick<CursorShape, "width" | "height">): CursorView {
  if (shape.width === 0 || shape.height === 0) return CURSOR_VIEW.HIDDEN;
  const side = Math.max(shape.width, shape.height);
  if (side <= CSS_CURSOR_MAX) return CURSOR_VIEW.CSS;
  if (side <= CURSOR_MAX) return CURSOR_VIEW.LAYER;
  return CURSOR_VIEW.REFUSED;
}

/** The CSS `cursor` value of an image at its hot spot, with the default cursor as fallback. */
export function cssCursor(url: string, hotX: number, hotY: number): string {
  return `url("${url}") ${hotX} ${hotY}, auto`;
}

/** Draws `shape` into `canvas` at its own size; false when the canvas has no 2D context. */
export function drawCursor(canvas: HTMLCanvasElement, shape: CursorShape): boolean {
  canvas.width = shape.width;
  canvas.height = shape.height;
  const context = canvas.getContext("2d");
  if (!context) return false;
  const image = context.createImageData(shape.width, shape.height);
  image.data.set(shape.rgba);
  context.putImageData(image, 0, 0);
  return true;
}

/** `shape` as a PNG data URL, or null when it cannot be drawn here. */
export function cursorDataUrl(shape: CursorShape, document: Document = globalThis.document): string | null {
  const canvas = document?.createElement?.("canvas");
  if (!canvas || !drawCursor(canvas, shape)) return null;
  try {
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

/** Where the layer's top-left goes so the shape's hot spot sits under the pointer, in pane pixels. */
export function layerOffset(
  clientX: number,
  clientY: number,
  pane: { left: number; top: number },
  shape: Pick<CursorShape, "hotX" | "hotY">,
): { x: number; y: number } {
  return { x: clientX - pane.left - shape.hotX, y: clientY - pane.top - shape.hotY };
}
