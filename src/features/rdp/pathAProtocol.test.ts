/**
 * The Path A wire (PRD §8.1, slice 11; `src-tauri/src/rdp/frames.rs`): every message kind is read
 * back exactly, and malformed input -- truncated, padded, unknown, outside the documented limits --
 * is refused instead of reaching the compositor (PRD §9).
 */
import { describe, expect, it } from "vitest";
import { PATH_A_LIMITS, parsePathAMessage, type WireRect } from "./pathAProtocol";

const HEADER = 13;

function u16(...values: number[]): number[] {
  return values.flatMap((value) => [value & 0xff, (value >> 8) & 0xff]);
}

function u32(...values: number[]): number[] {
  return values.flatMap((value) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff]);
}

function rectBytes(rect: WireRect): number[] {
  return u16(rect.x, rect.y, rect.width, rect.height);
}

function pointBytes(x: number, y: number): number[] {
  return u16(x, y);
}

/** One message: the 13-byte header of P1 and `payload` after it. */
function message(kind: number, surface: number, payload: number[], ts = 42): ArrayBuffer {
  const buffer = new ArrayBuffer(HEADER + payload.length);
  const view = new DataView(buffer);
  view.setUint8(0, kind);
  view.setUint32(1, surface, true);
  view.setBigUint64(5, BigInt(ts), true);
  new Uint8Array(buffer, HEADER).set(payload);
  return buffer;
}

function sizeMessage(width: number, height: number, surface = 0): ArrayBuffer {
  return message(1, surface, u16(width, height));
}

function rectsMessage(kind: number, surface: number, rects: { rect: WireRect; pixels?: number[] }[]): ArrayBuffer {
  const payload = [...u32(rects.length)];
  for (const { rect, pixels } of rects) {
    payload.push(...rectBytes(rect));
    const area = rect.width * rect.height * 4;
    payload.push(...Array.from({ length: area }, () => pixels?.[0] ?? 7));
  }
  return message(kind, surface, payload);
}

function avcMessage(
  surface: number,
  destination: WireRect,
  regions: WireRect[],
  annexB: number[],
  { count = regions.length }: { count?: number } = {},
): ArrayBuffer {
  const payload = [
    ...rectBytes(destination),
    ...u16(count),
    ...regions.flatMap(rectBytes),
    ...u32(annexB.length),
    ...annexB,
  ];
  return message(3, surface, payload);
}

function operationMessage(op: number, surface: number, payload: number[]): ArrayBuffer {
  return message(5, surface, [op, ...payload]);
}

const RECT: WireRect = { x: 1, y: 2, width: 3, height: 4 };

describe("Path A messages (slice 11)", () => {
  it("reads the output's size and the legacy rectangles (kinds 1 and 2)", () => {
    expect(parsePathAMessage(sizeMessage(1920, 1080))).toEqual({
      kind: "size",
      ts: 42n,
      width: 1920,
      height: 1080,
    });
    expect(parsePathAMessage(rectsMessage(2, 0, [{ rect: RECT }]))).toEqual({
      kind: "rects",
      surface: 0,
      ts: 42n,
      rects: [{ ...RECT, offset: HEADER + 4 + 8 }],
    });
  });

  it("reads decoded rectangles for an EGFX surface (kind 4)", () => {
    const parsed = parsePathAMessage(
      rectsMessage(4, 7, [
        { rect: { x: 0, y: 0, width: 1, height: 1 }, pixels: [1, 2, 3, 4] },
        { rect: { x: 2, y: 2, width: 2, height: 1 } },
      ]),
    );
    expect(parsed).toEqual({
      kind: "surfaceRects",
      surface: 7,
      ts: 42n,
      rects: [
        { x: 0, y: 0, width: 1, height: 1, offset: HEADER + 4 + 8 },
        { x: 2, y: 2, width: 2, height: 1, offset: HEADER + 4 + 8 + 4 + 8 },
      ],
    });
  });

  it("reads an H.264 chunk: its destination, its regions and its Annex B bytes (kind 3)", () => {
    const annexB = [0, 0, 0, 1, 0x65, 0x88, 0x84, 0];
    const parsed = parsePathAMessage(
      avcMessage(2, { x: 0, y: 0, width: 64, height: 64 }, [{ x: 0, y: 0, width: 32, height: 32 }], annexB),
    );
    expect(parsed?.kind).toBe("h264");
    if (parsed?.kind !== "h264") return;
    expect(parsed.surface).toBe(2);
    expect(parsed.destination).toEqual({ x: 0, y: 0, width: 64, height: 64 });
    expect(parsed.regions).toEqual([{ x: 0, y: 0, width: 32, height: 32 }]);
    expect(Array.from(parsed.data)).toEqual(annexB);
    // A chunk whose regions were all outside its surface paints nothing but is still decoded.
    const none = parsePathAMessage(avcMessage(2, { x: 0, y: 0, width: 64, height: 64 }, [], annexB));
    expect(none?.kind === "h264" ? none.regions : null).toEqual([]);
  });

  it("reads every surface operation (kind 5)", () => {
    expect(parsePathAMessage(operationMessage(1, 0, u16(1280, 720)))).toEqual({
      kind: "operation",
      ts: 42n,
      operation: { op: "reset", width: 1280, height: 720 },
    });
    expect(parsePathAMessage(operationMessage(2, 3, u16(100, 50)))).toEqual({
      kind: "operation",
      ts: 42n,
      operation: { op: "create", surface: 3, width: 100, height: 50 },
    });
    expect(parsePathAMessage(operationMessage(3, 3, []))).toEqual({
      kind: "operation",
      ts: 42n,
      operation: { op: "delete", surface: 3 },
    });
    expect(parsePathAMessage(operationMessage(4, 3, pointBytes(40, 30)))).toEqual({
      kind: "operation",
      ts: 42n,
      operation: { op: "map", surface: 3, x: 40, y: 30 },
    });
    expect(
      parsePathAMessage(
        operationMessage(5, 3, [10, 20, 30, 0xff, ...u16(2), ...rectBytes(RECT), ...rectBytes({ x: 5, y: 6, width: 7, height: 8 })]),
      ),
    ).toEqual({
      kind: "operation",
      ts: 42n,
      operation: {
        op: "fill",
        surface: 3,
        b: 10,
        g: 20,
        r: 30,
        a: 0xff,
        rects: [RECT, { x: 5, y: 6, width: 7, height: 8 }],
      },
    });
    expect(
      parsePathAMessage(
        operationMessage(6, 3, [...u16(4), ...rectBytes(RECT), ...u16(2), ...pointBytes(10, 20), ...pointBytes(30, 40)]),
      ),
    ).toEqual({
      kind: "operation",
      ts: 42n,
      operation: {
        op: "copy",
        surface: 3,
        source: 4,
        rect: RECT,
        points: [
          { x: 10, y: 20 },
          { x: 30, y: 40 },
        ],
      },
    });
    expect(parsePathAMessage(operationMessage(7, 3, [...u16(9), ...rectBytes(RECT)]))).toEqual({
      kind: "operation",
      ts: 42n,
      operation: { op: "toCache", surface: 3, slot: 9, rect: RECT },
    });
    expect(parsePathAMessage(operationMessage(8, 3, [...u16(9), ...u16(1), ...pointBytes(7, 8)]))).toEqual({
      kind: "operation",
      ts: 42n,
      operation: { op: "fromCache", surface: 3, slot: 9, points: [{ x: 7, y: 8 }] },
    });
    expect(parsePathAMessage(operationMessage(9, 0, u16(9)))).toEqual({
      kind: "operation",
      ts: 42n,
      operation: { op: "evict", slot: 9 },
    });
    expect(parsePathAMessage(operationMessage(10, 0, u32(77)))).toEqual({
      kind: "operation",
      ts: 42n,
      operation: { op: "endFrame", frame: 77 },
    });
  });

  it("reads how many paints were dropped (kind 6)", () => {
    expect(parsePathAMessage(message(6, 0, u32(12)))).toEqual({ kind: "dropped", ts: 42n, count: 12 });
  });

  it("refuses an unknown kind, a short message and trailing bytes", () => {
    expect(parsePathAMessage(message(7, 0, []))).toBeNull();
    expect(parsePathAMessage(new ArrayBuffer(4))).toBeNull();
    expect(parsePathAMessage(sizeMessage(10, 10).slice(0, 16))).toBeNull();
    const padded = new Uint8Array(18).buffer;
    new Uint8Array(padded).set(new Uint8Array(sizeMessage(10, 10)));
    expect(parsePathAMessage(padded)).toBeNull();
    expect(parsePathAMessage(operationMessage(1, 0, u16(10, 10, 1)))).toBeNull();
  });

  it("refuses sizes, sequence numbers and surfaces outside the documented limits (PRD §9)", () => {
    for (const [width, height] of [
      [0, 10],
      [10, 0],
      [PATH_A_LIMITS.MAX_SIDE + 1, 10],
      [10, PATH_A_LIMITS.MAX_SIDE + 1],
    ] as const) {
      expect(parsePathAMessage(sizeMessage(width, height)), `${width}x${height}`).toBeNull();
      expect(parsePathAMessage(operationMessage(1, 0, u16(width, height))), `reset ${width}x${height}`).toBeNull();
      expect(parsePathAMessage(operationMessage(2, 1, u16(width, height))), `create ${width}x${height}`).toBeNull();
    }
    // The largest side the session may ask for is read.
    expect(parsePathAMessage(sizeMessage(PATH_A_LIMITS.MAX_SIDE, PATH_A_LIMITS.MAX_SIDE))?.kind).toBe("size");
    // An EGFX surface id is 16 bits: the header field is not.
    expect(parsePathAMessage(operationMessage(3, 0x1_0000, []))).toBeNull();
    expect(parsePathAMessage(rectsMessage(4, 0x1_0000, [{ rect: RECT }]))).toBeNull();
    // The legacy picture's surface is the output's own.
    expect(parsePathAMessage(sizeMessage(10, 10, 1))).toBeNull();
    expect(parsePathAMessage(rectsMessage(2, 1, [{ rect: RECT }]))).toBeNull();
  });

  it("refuses a chunk over its byte or region limits, without regions, or truncated (PRD §9)", () => {
    const destination = { x: 0, y: 0, width: 64, height: 64 };
    const region = { x: 0, y: 0, width: 8, height: 8 };
    expect(parsePathAMessage(avcMessage(1, destination, [region], []))).toBeNull();
    const big = new ArrayBuffer(HEADER + 8 + 2 + 8 + 4 + PATH_A_LIMITS.MAX_AVC_BYTES + 1);
    const view = new DataView(big);
    view.setUint8(0, 3);
    view.setUint32(1, 1, true);
    for (const [at, value] of [
      [13, 64],
      [15, 64],
    ] as const) {
      view.setUint16(at, value, true);
    }
    view.setUint16(21, 1, true);
    view.setUint16(29, 8, true);
    view.setUint16(31, 8, true);
    view.setUint32(37, PATH_A_LIMITS.MAX_AVC_BYTES + 1, true);
    expect(parsePathAMessage(big)).toBeNull();

    const regions = Array.from({ length: PATH_A_LIMITS.MAX_AVC_REGIONS + 1 }, () => region);
    expect(parsePathAMessage(avcMessage(1, destination, regions, [0, 0, 1, 0x65]))).toBeNull();
    // An empty rectangle is malformed: no region and no destination may be zero-sized.
    expect(parsePathAMessage(avcMessage(1, destination, [{ x: 0, y: 0, width: 0, height: 8 }], [0, 0, 1, 0x65]))).toBeNull();
    expect(parsePathAMessage(avcMessage(1, { ...destination, height: 0 }, [region], [0, 0, 1, 0x65]))).toBeNull();
    const whole = avcMessage(1, destination, [region], [0, 0, 1, 0x65]);
    expect(parsePathAMessage(whole.slice(0, whole.byteLength - 1))).toBeNull();
  });

  it("refuses operations with an unknown code, a zero count or a zero-sized rectangle", () => {
    expect(parsePathAMessage(operationMessage(0, 1, []))).toBeNull();
    expect(parsePathAMessage(operationMessage(11, 1, []))).toBeNull();
    expect(parsePathAMessage(operationMessage(5, 3, [1, 2, 3, 4, ...u16(0)]))).toBeNull();
    expect(parsePathAMessage(operationMessage(6, 3, [...u16(4), ...rectBytes(RECT), ...u16(0)]))).toBeNull();
    expect(parsePathAMessage(operationMessage(6, 3, [...u16(4), ...rectBytes({ ...RECT, width: 0 }), ...u16(1), ...pointBytes(0, 0)]))).toBeNull();
    expect(parsePathAMessage(operationMessage(8, 3, [...u16(9), ...u16(0)]))).toBeNull();
    // The output's own operations carry no surface.
    expect(parsePathAMessage(operationMessage(1, 2, u16(10, 10)))).toBeNull();
    expect(parsePathAMessage(operationMessage(9, 2, u16(9)))).toBeNull();
    expect(parsePathAMessage(operationMessage(10, 2, u32(1)))).toBeNull();
    // Points and rectangles past the end of the message.
    expect(parsePathAMessage(operationMessage(8, 3, [...u16(9), ...u16(2), ...pointBytes(1, 2)]))).toBeNull();
  });

  it("bounds a fill's or a paste's list by its own message, not by the H.264 region limit", () => {
    // A server may fill many rectangles in one operation: the message says how many it holds.
    const rects = Array.from({ length: PATH_A_LIMITS.MAX_AVC_REGIONS + 1 }, (_, index) => ({
      x: index % 100,
      y: index % 100,
      width: 1,
      height: 1,
    }));
    const fill = operationMessage(5, 3, [1, 2, 3, 0xff, ...u16(rects.length), ...rects.flatMap(rectBytes)]);
    const parsed = parsePathAMessage(fill);
    expect(parsed?.kind).toBe("operation");
    expect(parsed?.kind === "operation" && parsed.operation.op === "fill" && parsed.operation.rects).toHaveLength(
      PATH_A_LIMITS.MAX_AVC_REGIONS + 1,
    );
    // A count the message cannot hold is refused before anything is allocated.
    expect(parsePathAMessage(operationMessage(5, 3, [1, 2, 3, 0xff, ...u16(0xffff), ...rectBytes(RECT)]))).toBeNull();
    expect(parsePathAMessage(operationMessage(8, 3, [...u16(1), ...u16(0xffff), ...pointBytes(1, 2)]))).toBeNull();
  });
});
