/**
 * The verifier's wire cross-check (PRD §8.1, §9; slice 12): every message of
 * `src-tauri/src/rdp/frames.rs` is encoded **byte for byte** here, independently of the
 * production writer, and read back through {@link parsePathAMessage}. Kinds 1–6, the ten
 * operations, and the limits that end a session. No frame content is ever logged.
 *
 * The encoders below are the ones measured, not the ones shipped: a change in the wire layout on
 * either side shows up as a failing expectation, not as a silent mismatch in a real session.
 */
import { describe, expect, it, vi } from "vitest";
import { WIRE_KIND, SURFACE_OP, PATH_A_LIMITS, parsePathAMessage } from "./pathAProtocol";
import { PathACompositor, COMPOSITOR_ERROR } from "./pathACompositor";
import type { DecoderEvents, DecodedFrame, DecoderHandle } from "./h264Decoder";
import type { GL } from "./surfaceUploader";

const HEADER_LEN = 13;
const RECT_LEN = 8;
const MAX_SIDE = 8192;
const MAX_AVC_REGIONS = 4096;
const MAX_AVC_BYTES = 16 * 1024 * 1024;

/** `[u16]…`, little-endian, as `frames.rs` writes every field. */
function u16(...values: number[]): number[] {
  return values.flatMap((value) => [value & 0xff, (value >> 8) & 0xff]);
}

function u32(...values: number[]): number[] {
  return values.flatMap((value) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff]);
}

/** `[u8 kind][u32 surface][u64 ts_ns][payload]`, the P1 header every message carries. */
function wire(kind: number, surface: number, ts: bigint, payload: number[]): ArrayBuffer {
  const buffer = new ArrayBuffer(HEADER_LEN + payload.length);
  const view = new DataView(buffer);
  view.setUint8(0, kind);
  view.setUint32(1, surface, true);
  view.setBigUint64(5, ts, true);
  new Uint8Array(buffer, HEADER_LEN).set(payload);
  return buffer;
}

interface R {
  x: number;
  y: number;
  width: number;
  height: number;
}

const rect = (r: R) => u16(r.x, r.y, r.width, r.height);

const TS = 0x0102_0304_0506_0708n;

// ---- kind 1 and 2: the same messages as Path B (frames.rs size_message/RectsMessage)

const sizeMessage = (width: number, height: number) => wire(WIRE_KIND.OUTPUT_SIZE, 0, TS, u16(width, height));

const legacyRectsMessage = (rects: R[]) =>
  wire(WIRE_KIND.OUTPUT_RECTS, 0, TS, [
    ...u32(rects.length),
    ...rects.flatMap((r) => [...rect(r), ...new Array<number>(r.width * r.height * 4).fill(0x33)]),
  ]);

// ---- kind 3: one AVC420 access unit, `avc420_message`

const h264Message = (surface: number, destination: R, regions: R[], annexB: number[]) =>
  wire(WIRE_KIND.H264, surface, TS, [
    ...rect(destination),
    ...u16(regions.length),
    ...regions.flatMap(rect),
    ...u32(annexB.length),
    ...annexB,
  ]);

// ---- kind 4: rectangles decoded in Rust, `RectsMessage::for_surface`

const surfaceRectsMessage = (surface: number, rects: R[]) =>
  wire(WIRE_KIND.SURFACE_RECTS, surface, TS, [
    ...u32(rects.length),
    ...rects.flatMap((r) => [...rect(r), ...new Array<number>(r.width * r.height * 4).fill(0x44)]),
  ]);

// ---- kind 5: the surface operations, `op` in frames.rs

const op = (code: number, surface: number, fields: number[]) => wire(WIRE_KIND.OPERATION, surface, TS, [code, ...fields]);

const resetMessage = (width: number, height: number) => op(SURFACE_OP.RESET, 0, u16(width, height));
const createMessage = (surface: number, width: number, height: number) => op(SURFACE_OP.CREATE, surface, u16(width, height));
const deleteMessage = (surface: number) => op(SURFACE_OP.DELETE, surface, []);
const mapMessage = (surface: number, x: number, y: number) => op(SURFACE_OP.MAP, surface, u16(x, y));
const fillMessage = (surface: number, bgra: number[], rects: R[]) =>
  op(SURFACE_OP.FILL, surface, [...bgra, ...u16(rects.length), ...rects.flatMap(rect)]);
const copyMessage = (surface: number, source: number, r: R, points: number[][]) =>
  op(SURFACE_OP.COPY, surface, [...u16(source), ...rect(r), ...u16(points.length), ...points.flatMap(([x, y]) => u16(x, y))]);
const toCacheMessage = (surface: number, slot: number, r: R) => op(SURFACE_OP.TO_CACHE, surface, [...u16(slot), ...rect(r)]);
const fromCacheMessage = (surface: number, slot: number, points: number[][]) =>
  op(SURFACE_OP.FROM_CACHE, surface, [...u16(slot), ...u16(points.length), ...points.flatMap(([x, y]) => u16(x, y))]);
const evictMessage = (slot: number) => op(SURFACE_OP.EVICT, 0, u16(slot));
const endFrameMessage = (frame: number) => op(SURFACE_OP.END_FRAME, 0, u32(frame));

// ---- kind 6: the dropped-frames message

const droppedMessage = (count: number) => wire(WIRE_KIND.DROPPED, 0, TS, u32(count));

/** Annex B with a start code and the given NAL unit header. An IDR is NAL type 5. */
const nal = (header: number) => [0, 0, 0, 1, header, 0x88, 0x84, 0x21];
const IDR = nal(0x65);
const P_FRAME = nal(0x41);

describe("the wire of frames.rs (kind by kind)", () => {
  it("reads kind 1 as the desktop's size", () => {
    expect(parsePathAMessage(sizeMessage(1920, 1080))).toEqual({ kind: "size", ts: TS, width: 1920, height: 1080 });
  });

  it("reads kind 2 as the desktop's own rectangles, pixels and all", () => {
    const message = parsePathAMessage(legacyRectsMessage([{ x: 1, y: 2, width: 2, height: 1 }]));
    expect(message?.kind).toBe("rects");
    if (message?.kind !== "rects") return;
    expect(message.surface).toBe(0);
    expect(message.ts).toBe(TS);
    expect(message.rects).toEqual([{ x: 1, y: 2, width: 2, height: 1, offset: HEADER_LEN + 4 + RECT_LEN }]);
  });

  it("reads kind 3 as one H.264 chunk with its destination, regions and bytes", () => {
    const message = parsePathAMessage(
      h264Message(7, { x: 0, y: 0, width: 64, height: 32 }, [{ x: 0, y: 0, width: 64, height: 32 }], IDR),
    );
    expect(message).toEqual({
      kind: "h264",
      surface: 7,
      ts: TS,
      destination: { x: 0, y: 0, width: 64, height: 32 },
      regions: [{ x: 0, y: 0, width: 64, height: 32 }],
      data: new Uint8Array(IDR),
    });
  });

  it("reads kind 4 as a surface's decoded rectangles", () => {
    const message = parsePathAMessage(surfaceRectsMessage(3, [{ x: 4, y: 5, width: 2, height: 3 }]));
    expect(message?.kind).toBe("surfaceRects");
    if (message?.kind !== "surfaceRects") return;
    expect(message.surface).toBe(3);
    expect(message.rects).toHaveLength(1);
    expect(message.rects[0]).toMatchObject({ x: 4, y: 5, width: 2, height: 3 });
    expect(message.rects[0].offset).toBe(HEADER_LEN + 4 + RECT_LEN);
  });

  it("reads kind 6 as the paints the session dropped", () => {
    expect(parsePathAMessage(droppedMessage(12))).toEqual({ kind: "dropped", ts: TS, count: 12 });
  });

  it("reads every operation of kind 5", () => {
    const operation = (buffer: ArrayBuffer) => {
      const message = parsePathAMessage(buffer);
      expect(message?.kind).toBe("operation");
      return message?.kind === "operation" ? message.operation : null;
    };
    expect(operation(resetMessage(800, 600))).toEqual({ op: "reset", width: 800, height: 600 });
    expect(operation(createMessage(1, 64, 32))).toEqual({ op: "create", surface: 1, width: 64, height: 32 });
    expect(operation(deleteMessage(1))).toEqual({ op: "delete", surface: 1 });
    expect(operation(mapMessage(1, 10, 20))).toEqual({ op: "map", surface: 1, x: 10, y: 20 });
    expect(operation(fillMessage(1, [1, 2, 3, 0xff], [{ x: 0, y: 0, width: 4, height: 4 }]))).toEqual({
      op: "fill",
      surface: 1,
      b: 1,
      g: 2,
      r: 3,
      a: 0xff,
      rects: [{ x: 0, y: 0, width: 4, height: 4 }],
    });
    expect(operation(copyMessage(2, 1, { x: 0, y: 0, width: 4, height: 4 }, [[8, 8]]))).toEqual({
      op: "copy",
      surface: 2,
      source: 1,
      rect: { x: 0, y: 0, width: 4, height: 4 },
      points: [{ x: 8, y: 8 }],
    });
    expect(operation(toCacheMessage(1, 4096, { x: 0, y: 0, width: 8, height: 8 }))).toEqual({
      op: "toCache",
      surface: 1,
      slot: 4096,
      rect: { x: 0, y: 0, width: 8, height: 8 },
    });
    expect(operation(fromCacheMessage(1, 1, [[0, 0]]))).toEqual({
      op: "fromCache",
      surface: 1,
      slot: 1,
      points: [{ x: 0, y: 0 }],
    });
    expect(operation(evictMessage(4096))).toEqual({ op: "evict", slot: 4096 });
    expect(operation(endFrameMessage(0xffff_ffff))).toEqual({ op: "endFrame", frame: 0xffff_ffff });
  });
});

describe("the limits of frames.rs (PRD §9)", () => {
  it("refuses a size of zero and one over the largest side", () => {
    expect(parsePathAMessage(sizeMessage(0, 10))).toBeNull();
    expect(parsePathAMessage(sizeMessage(10, 0))).toBeNull();
    expect(parsePathAMessage(sizeMessage(MAX_SIDE, MAX_SIDE))).not.toBeNull();
    expect(parsePathAMessage(sizeMessage(MAX_SIDE + 1, 10))).toBeNull();
    expect(PATH_A_LIMITS.MAX_SIDE).toBe(MAX_SIDE);
  });

  it("refuses a chunk without bytes, over 16 MiB or over its regions", () => {
    const destination = { x: 0, y: 0, width: 16, height: 16 };
    expect(parsePathAMessage(h264Message(1, destination, [], []))).toBeNull();
    const regions = new Array<number>(MAX_AVC_REGIONS + 1).fill(1);
    expect(parsePathAMessage(h264Message(1, destination, regions.map(() => destination), IDR))).toBeNull();
    // Not allocated here: the length field is checked before the bytes are read.
    const huge = wire(WIRE_KIND.H264, 1, TS, [...rect(destination), ...u16(0), ...u32(MAX_AVC_BYTES + 1)]);
    expect(parsePathAMessage(huge)).toBeNull();
    expect(PATH_A_LIMITS.MAX_AVC_BYTES).toBe(MAX_AVC_BYTES);
    expect(PATH_A_LIMITS.MAX_AVC_REGIONS).toBe(MAX_AVC_REGIONS);
  });

  it("refuses a rectangle with no pixels, a count over the message, and trailing bytes", () => {
    expect(parsePathAMessage(op(SURFACE_OP.CREATE, 1, u16(0, 0)))).toBeNull();
    expect(parsePathAMessage(op(SURFACE_OP.FILL, 1, [1, 2, 3, 0xff, ...u16(2), ...rect({ x: 0, y: 0, width: 1, height: 1 })]))).toBeNull();
    const padded = new Uint8Array(endFrameMessage(1));
    const longer = padded.buffer.slice(0) as ArrayBuffer;
    const bytes = new Uint8Array(longer);
    const extended = new Uint8Array(bytes.length + 1);
    extended.set(bytes);
    expect(parsePathAMessage(extended.buffer)).toBeNull();
    expect(parsePathAMessage(new ArrayBuffer(HEADER_LEN - 1))).toBeNull();
    expect(parsePathAMessage(wire(99, 0, TS, []))).toBeNull();
  });

  it("refuses a reset, an eviction and a frame end that are not the output's (surface 0)", () => {
    expect(parsePathAMessage(op(SURFACE_OP.RESET, 5, u16(10, 10)))).toBeNull();
    expect(parsePathAMessage(op(SURFACE_OP.EVICT, 5, u16(1)))).toBeNull();
    expect(parsePathAMessage(op(SURFACE_OP.END_FRAME, 5, u32(1)))).toBeNull();
  });
});

/** A WebGL context that draws nothing: the compositor only needs it to exist. */
function silentGl(): GL {
  return new Proxy({} as Record<string, unknown>, {
    get: (_target, name) => {
      if (name === "MAX_TEXTURE_SIZE") return 0x0d33;
      if (name === "canvas") return { width: 0, height: 0 };
      if (name === "getParameter") return () => 16384;
      if (name === "getShaderParameter" || name === "getProgramParameter") return () => true;
      if (name === "getAttribLocation") return () => 0;
      if (name === "getUniformLocation") return () => ({ location: true });
      return () => ({ ok: true });
    },
  }) as unknown as GL;
}

/** The decoder the compositor is given: records its chunks and closes every frame it is handed. */
function recordingDecoder() {
  const made: {
    events: DecoderEvents;
    chunks: { type: string; data: Uint8Array }[];
    closed: number;
  }[] = [];
  const factory = (_codec: string, events: DecoderEvents): DecoderHandle => {
    const fake = { events, chunks: [] as { type: string; data: Uint8Array }[], closed: 0 };
    made.push(fake);
    return {
      decode: (chunk) => fake.chunks.push({ type: chunk.type, data: chunk.data }),
      close: () => {
        fake.closed += 1;
      },
      decodeQueueSize: () => 0,
    };
  };
  return { made, factory };
}

describe("IDR gating and VideoFrame lifetime through the compositor (P3)", () => {
  const destination = { x: 0, y: 0, width: 16, height: 16 };
  const region = { x: 0, y: 0, width: 16, height: 16 };

  function setup() {
    const queued: (() => void)[] = [];
    const errors: { kind: string }[] = [];
    const decoder = recordingDecoder();
    const compositor = new PathACompositor(silentGl(), {
      requestFrame: (paint) => {
        queued.push(paint);
        return queued.length;
      },
      decoder: decoder.factory,
      codec: "avc1.42E01E",
      onError: (error) => errors.push(error),
    });
    return { compositor, decoder, errors, paints: () => queued.splice(0).forEach((paint) => paint()) };
  }

  it("drops every chunk of a new surface until one with an IDR arrives", () => {
    const { compositor, decoder } = setup();
    compositor.handle(sizeMessage(64, 64));
    compositor.handle(createMessage(1, 16, 16));
    compositor.handle(h264Message(1, destination, [region], P_FRAME));
    expect(decoder.made).toHaveLength(0);
    compositor.handle(h264Message(1, destination, [region], IDR));
    expect(decoder.made).toHaveLength(1);
    expect(decoder.made[0].chunks).toEqual([{ type: "key", data: new Uint8Array(IDR) }]);
    compositor.handle(h264Message(1, destination, [region], P_FRAME));
    expect(decoder.made[0].chunks).toHaveLength(2);
    expect(decoder.made[0].chunks[1].type).toBe("delta");
  });

  it("closes every picture it is handed, once, even when it has nowhere to draw it", () => {
    const { compositor, decoder, paints } = setup();
    compositor.handle(sizeMessage(64, 64));
    compositor.handle(h264Message(1, destination, [region], IDR));
    // No surface 1: the chunk is refused, nothing is decoded, and nothing is left open.
    expect(decoder.made).toHaveLength(0);
    expect(compositor.handle(deleteMessage(1))).toBe(true);
    compositor.handle(createMessage(1, 16, 16));
    compositor.handle(h264Message(1, destination, [region], IDR));
    const close = vi.fn();
    const picture: DecodedFrame = { displayWidth: 16, displayHeight: 16, close };
    decoder.made[0].events.onFrame(picture);
    paints();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("reports a picture for a surface that is gone as nothing, still closing it", () => {
    const { compositor, decoder, paints, errors } = setup();
    compositor.handle(sizeMessage(64, 64));
    compositor.handle(createMessage(1, 16, 16));
    compositor.handle(h264Message(1, destination, [region], IDR));
    compositor.handle(deleteMessage(1));
    const close = vi.fn();
    decoder.made[0].events.onFrame({ displayWidth: 16, displayHeight: 16, close });
    paints();
    expect(close).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
    expect(decoder.made[0].closed).toBe(1);
  });

  it("reports an over-limit surface before drawing it (PRD §9)", () => {
    const { compositor, errors } = setup();
    compositor.handle(sizeMessage(64, 64));
    expect(compositor.handle(createMessage(1, MAX_SIDE, MAX_SIDE))).toBe(true);
    expect(compositor.handle(createMessage(2, MAX_SIDE, MAX_SIDE))).toBe(false);
    expect(errors).toEqual([{ kind: COMPOSITOR_ERROR.PROTOCOL }]);
  });
});
