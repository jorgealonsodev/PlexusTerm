/**
 * Path A's wire (PRD §8.1, slice 11; `src-tauri/src/rdp/frames.rs`): the messages a session sends
 * when the tab itself decodes H.264 and composites the EGFX surfaces.
 *
 * Every message is `[u8 kind][u32 surface][u64 ts_ns][payload]`, little-endian (P1). On Path A the
 * kinds are:
 *
 * - {@link WIRE_KIND.OUTPUT_SIZE}: `[u16 width][u16 height]` of the desktop (the same message as
 *   Path B's); it comes before, or instead of, a reset.
 * - {@link WIRE_KIND.OUTPUT_RECTS}: legacy bitmap rectangles of the desktop itself, painted under
 *   every surface (Path B's).
 * - {@link WIRE_KIND.H264}: one access unit for an EGFX surface: `[rect destination][u16 count]`,
 *   `count` region rectangles, `[u32 length]` and `length` bytes of Annex B.
 * - {@link WIRE_KIND.SURFACE_RECTS}: rectangles decoded in Rust for an EGFX surface, laid out like
 *   the legacy ones (BGRA).
 * - {@link WIRE_KIND.OPERATION}: one surface, cache or frame operation ({@link SurfaceOperation}).
 * - {@link WIRE_KIND.DROPPED}: `[u32 count]` paints the session dropped; the tab resumes H.264 at
 *   the next IDR and needs to do nothing else.
 *
 * Everything is bounded before it is used (PRD §9): a side over {@link PATH_A_LIMITS.MAX_SIDE}, a
 * surface id over 16 bits, more than {@link PATH_A_LIMITS.MAX_AVC_REGIONS} regions, an H.264 chunk
 * over {@link PATH_A_LIMITS.MAX_AVC_BYTES}, a zero-sized rectangle or a truncated/padded message
 * makes {@link parsePathAMessage} return null. The compositor then closes the session with an
 * error: nothing here ever throws, and no pixel of a message is interpreted as anything but pixels.
 */
import { FRAME_HEADER_LEN, FRAME_KIND, parseFrame } from "./surfaceUploader";

/** Message kinds of `frames.rs` (`KIND_*`). */
export const WIRE_KIND = {
  OUTPUT_SIZE: 1,
  OUTPUT_RECTS: 2,
  H264: 3,
  SURFACE_RECTS: 4,
  OPERATION: 5,
  DROPPED: 6,
} as const;
export type WireKind = (typeof WIRE_KIND)[keyof typeof WIRE_KIND];

/** The operation codes of {@link WIRE_KIND.OPERATION} (`op` in frames.rs). */
export const SURFACE_OP = {
  RESET: 1,
  CREATE: 2,
  DELETE: 3,
  MAP: 4,
  FILL: 5,
  COPY: 6,
  TO_CACHE: 7,
  FROM_CACHE: 8,
  EVICT: 9,
  END_FRAME: 10,
} as const;
export type SurfaceOp = (typeof SURFACE_OP)[keyof typeof SURFACE_OP];

/** The bounds the backend enforces and the tab checks again (PRD §9). */
export const PATH_A_LIMITS = {
  /** The largest side of the desktop and of a surface. */
  MAX_SIDE: 8192,
  /** All live surfaces together (pixels of 4 bytes). */
  MAX_SURFACE_BYTES: 256 * 1024 * 1024,
  /**
   * Cache slots: the first and the last id `path_a.rs` keeps (`slot == 0 || slot > SMALL_CACHE_SLOTS`
   * is dropped there), so both sides take 1..=4096 and nothing else.
   */
  MIN_CACHE_SLOT: 1,
  MAX_CACHE_SLOTS: 4096,
  /** All cache slots together. */
  MAX_CACHE_BYTES: 16 * 1024 * 1024,
  /** Region rectangles of one H.264 chunk (`MAX_AVC_REGIONS`). */
  MAX_AVC_REGIONS: 4096,
  /** Bytes of one H.264 chunk (`MAX_AVC_BYTES`). */
  MAX_AVC_BYTES: 16 * 1024 * 1024,
  /** An EGFX surface id is a `u16`. */
  MAX_SURFACE_ID: 0xffff,
} as const;

export interface WirePoint {
  x: number;
  y: number;
}

export interface WireRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A rectangle of pixels inside its message, and where they start. */
export interface WirePixelRect extends WireRect {
  offset: number;
}

export interface WireSize {
  kind: "size";
  ts: bigint;
  width: number;
  height: number;
}

export interface WireRects {
  kind: "rects";
  surface: number;
  ts: bigint;
  rects: WirePixelRect[];
}

export interface WireSurfaceRects {
  kind: "surfaceRects";
  surface: number;
  ts: bigint;
  rects: WirePixelRect[];
}

export interface WireH264 {
  kind: "h264";
  surface: number;
  ts: bigint;
  destination: WireRect;
  regions: WireRect[];
  /** The Annex B bytes, a view on the message: never copied. */
  data: Uint8Array;
}

export interface WireReset {
  op: "reset";
  width: number;
  height: number;
}

export interface WireCreate {
  op: "create";
  surface: number;
  width: number;
  height: number;
}

export interface WireDelete {
  op: "delete";
  surface: number;
}

export interface WireMap {
  op: "map";
  surface: number;
  x: number;
  y: number;
}

export interface WireFill {
  op: "fill";
  surface: number;
  b: number;
  g: number;
  r: number;
  a: number;
  rects: WireRect[];
}

export interface WireCopy {
  op: "copy";
  surface: number;
  source: number;
  rect: WireRect;
  points: WirePoint[];
}

export interface WireToCache {
  op: "toCache";
  surface: number;
  slot: number;
  rect: WireRect;
}

export interface WireFromCache {
  op: "fromCache";
  surface: number;
  slot: number;
  points: WirePoint[];
}

export interface WireEvict {
  op: "evict";
  slot: number;
}

export interface WireEndFrame {
  op: "endFrame";
  frame: number;
}

export type SurfaceOperation =
  | WireReset
  | WireCreate
  | WireDelete
  | WireMap
  | WireFill
  | WireCopy
  | WireToCache
  | WireFromCache
  | WireEvict
  | WireEndFrame;

export interface WireOperation {
  kind: "operation";
  ts: bigint;
  operation: SurfaceOperation;
}

export interface WireDropped {
  kind: "dropped";
  ts: bigint;
  count: number;
}

export type WireMessage =
  | WireSize
  | WireRects
  | WireSurfaceRects
  | WireH264
  | WireOperation
  | WireDropped;

/** A message that ends before its fields do; never leaves {@link parsePathAMessage}. */
class Malformed extends Error {}

/** A reader over one message; every field it cannot read is malformed. */
class Reader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private at: number;

  constructor(buffer: ArrayBuffer, at: number) {
    this.bytes = new Uint8Array(buffer);
    this.view = new DataView(buffer);
    this.at = at;
  }

  u8(): number {
    this.need(1);
    const value = this.view.getUint8(this.at);
    this.at += 1;
    return value;
  }

  u16(): number {
    this.need(2);
    const value = this.view.getUint16(this.at, true);
    this.at += 2;
    return value;
  }

  u32(): number {
    this.need(4);
    const value = this.view.getUint32(this.at, true);
    this.at += 4;
    return value;
  }

  rect(): WireRect {
    const rect = { x: this.u16(), y: this.u16(), width: this.u16(), height: this.u16() };
    if (rect.width === 0 || rect.height === 0) throw new Malformed("empty rectangle");
    return rect;
  }

  point(): WirePoint {
    return { x: this.u16(), y: this.u16() };
  }

  /** A count field: never larger than the message can hold, whatever it says. */
  count(maximum: number): number {
    const count = this.u16();
    if (count > maximum) throw new Malformed("count over its limit");
    return count;
  }

  /** `length` bytes, as a view on the message (never copied). */
  bytesOf(length: number): Uint8Array {
    this.need(length);
    const view = this.bytes.subarray(this.at, this.at + length);
    this.at += length;
    return view;
  }

  /** The message must end here: a shorter or longer one is not what the backend writes. */
  end(): void {
    if (this.at !== this.bytes.byteLength) throw new Malformed("trailing bytes");
  }

  /** Where the next field starts, for a rectangle's pixels. */
  offsetOf(): number {
    return this.at;
  }

  /** The bytes left in the message. */
  remaining(): number {
    return this.bytes.byteLength - this.at;
  }

  private need(length: number): void {
    if (this.at + length > this.bytes.byteLength) throw new Malformed("truncated");
  }
}

/** A side of the desktop or of a surface: never zero, never over the limit. */
function side(value: number): number {
  if (value < 1 || value > PATH_A_LIMITS.MAX_SIDE) throw new Malformed("side out of range");
  return value;
}

/** Whether a cache slot is one the backend sends (`path_a.rs`: 1..=4,096). */
export function cacheSlotInRange(slot: number): boolean {
  return Number.isInteger(slot) && slot >= PATH_A_LIMITS.MIN_CACHE_SLOT && slot <= PATH_A_LIMITS.MAX_CACHE_SLOTS;
}

/** A surface id of the header: an EGFX surface id is 16 bits. */
function surfaceId(surface: number): number {
  if (!Number.isInteger(surface) || surface < 0 || surface > PATH_A_LIMITS.MAX_SURFACE_ID) {
    throw new Malformed("surface id out of range");
  }
  return surface;
}

/** The output's own surface: the legacy picture and the output operations. */
function outputSurface(surface: number): void {
  if (surface !== 0) throw new Malformed("not the output's surface");
}

/** One `[u16 width][u16 height]` size. */
function readSize(reader: Reader): { width: number; height: number } {
  const width = side(reader.u16());
  const height = side(reader.u16());
  return { width, height };
}

/** `[u16 count]` rectangles, at least one: the message itself bounds how many there can be. */
function readRects(reader: Reader): WireRect[] {
  const count = reader.u16();
  if (count === 0) throw new Malformed("no rectangle");
  if (count > Math.floor(reader.remaining() / 8)) throw new Malformed("count over the message");
  return Array.from({ length: count }, () => reader.rect());
}

/** `[u16 count]` points, at least one, bounded by the message. */
function readPoints(reader: Reader): WirePoint[] {
  const count = reader.u16();
  if (count === 0) throw new Malformed("no point");
  if (count > Math.floor(reader.remaining() / 4)) throw new Malformed("count over the message");
  return Array.from({ length: count }, () => reader.point());
}

/** One `[u8 op]` and its fields. */
function readOperation(reader: Reader, surface: number): SurfaceOperation {
  const code = reader.u8();
  switch (code) {
    case SURFACE_OP.RESET:
      outputSurface(surface);
      return { op: "reset", ...readSize(reader) };
    case SURFACE_OP.CREATE:
      return { op: "create", surface: surfaceId(surface), ...readSize(reader) };
    case SURFACE_OP.DELETE:
      return { op: "delete", surface: surfaceId(surface) };
    case SURFACE_OP.MAP: {
      const id = surfaceId(surface);
      return { op: "map", surface: id, x: reader.u16(), y: reader.u16() };
    }
    case SURFACE_OP.FILL: {
      const id = surfaceId(surface);
      const b = reader.u8();
      const g = reader.u8();
      const r = reader.u8();
      const a = reader.u8();
      return { op: "fill", surface: id, b, g, r, a, rects: readRects(reader) };
    }
    case SURFACE_OP.COPY: {
      const id = surfaceId(surface);
      const source = reader.u16();
      const rect = reader.rect();
      return { op: "copy", surface: id, source, rect, points: readPoints(reader) };
    }
    case SURFACE_OP.TO_CACHE: {
      const id = surfaceId(surface);
      const slot = reader.u16();
      return { op: "toCache", surface: id, slot, rect: reader.rect() };
    }
    case SURFACE_OP.FROM_CACHE: {
      const id = surfaceId(surface);
      const slot = reader.u16();
      return { op: "fromCache", surface: id, slot, points: readPoints(reader) };
    }
    case SURFACE_OP.EVICT:
      outputSurface(surface);
      return { op: "evict", slot: reader.u16() };
    case SURFACE_OP.END_FRAME:
      outputSurface(surface);
      return { op: "endFrame", frame: reader.u32() };
    default:
      throw new Malformed("unknown operation");
  }
}

/** Reads `count` rectangles whose pixels follow them, as `frames.rs` writes them. */
function readPixelRects(reader: Reader, count: number): WirePixelRect[] {
  // A rectangle costs its 8-byte header and at least one pixel: the message bounds the count, so
  // a hostile count never allocates.
  if (count > Math.floor(reader.remaining() / (8 + 4))) throw new Malformed("count over the message");
  return Array.from({ length: count }, () => {
    const rect = reader.rect();
    const offset = reader.offsetOf();
    reader.bytesOf(rect.width * rect.height * 4);
    return { ...rect, offset };
  });
}

/** One H.264 chunk: destination, regions and the Annex B bytes. */
function readH264(reader: Reader, surface: number): WireH264 {
  const id = surfaceId(surface);
  const destination = reader.rect();
  const regions = Array.from({ length: reader.count(PATH_A_LIMITS.MAX_AVC_REGIONS) }, () => reader.rect());
  const length = reader.u32();
  if (length === 0 || length > PATH_A_LIMITS.MAX_AVC_BYTES) throw new Malformed("chunk size out of range");
  return { kind: "h264", surface: id, ts: 0n, destination, regions, data: reader.bytesOf(length) };
}

/**
 * Reads one message of the session; null when it is malformed or outside the documented limits
 * (PRD §9). The `ts_ns` stamp is kept for the ack of slice 12 (P4).
 */
export function parsePathAMessage(buffer: ArrayBuffer): WireMessage | null {
  if (buffer.byteLength < FRAME_HEADER_LEN) return null;
  const kind = new DataView(buffer).getUint8(0);
  try {
    if (kind === WIRE_KIND.OUTPUT_SIZE || kind === WIRE_KIND.OUTPUT_RECTS) {
      // Path B's messages, read by the one function that already knows them.
      const frame = parseFrame(buffer);
      if (!frame || frame.kind !== kind) return null;
      if (frame.surface !== 0) return null;
      if (frame.kind === FRAME_KIND.SIZE) {
        return { kind: "size", ts: frame.ts, width: side(frame.width), height: side(frame.height) };
      }
      return { kind: "rects", surface: frame.surface, ts: frame.ts, rects: frame.rects };
    }
    const reader = new Reader(buffer, FRAME_HEADER_LEN);
    const view = new DataView(buffer);
    const ts = view.getBigUint64(5, true);
    const surface = view.getUint32(1, true);
    switch (kind) {
      case WIRE_KIND.H264: {
        const chunk = readH264(reader, surface);
        reader.end();
        return { ...chunk, ts };
      }
      case WIRE_KIND.SURFACE_RECTS: {
        const id = surfaceId(surface);
        const count = reader.u32();
        // Each rectangle costs its header and its pixels: the message bounds the count.
        const rects = readPixelRects(reader, count);
        reader.end();
        return { kind: "surfaceRects", surface: id, ts, rects };
      }
      case WIRE_KIND.OPERATION: {
        const operation = readOperation(reader, surface);
        reader.end();
        return { kind: "operation", ts, operation };
      }
      case WIRE_KIND.DROPPED: {
        outputSurface(surface);
        const count = reader.u32();
        reader.end();
        return { kind: "dropped", ts, count };
      }
      default:
        return null;
    }
  } catch {
    // Truncated, empty, over its limits: the session is closed, never the app (§9).
    return null;
  }
}
