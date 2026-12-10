/**
 * The §7 benchmark, as far as it runs without a real server (PRD slice 12, §11).
 *
 * It measures the tab's own work for a synthetic 1920×1080 Path A session: how long the compositor
 * takes per desktop message (fills, copies, cache stores and pastes, decoded rectangles and H.264
 * chunks), how many presentations that costs, and that every closed frame is acknowledged once.
 * The decoder is a stub that answers within `decode()`, and the canvas is a recording WebGL mock,
 * so these are the compositor's own numbers: no GPU rasterisation, no WebCodecs, no network.
 *
 * What this **cannot** measure, and needs a Windows Server 2022 or Windows 11 host with
 * `DWMFRAMEINTERVAL = 15` (a real EGFX server, `gst-libav` or hardware decode, and a screen):
 *
 * - presented fps, frame-interval jitter and presented/received ratios as the user sees them (§7
 *   rows 1–3): the host's frame pacing decides them;
 * - the input's `event.timeStamp` → socket write and the display's PDU read → rAF paint latencies
 *   (rows 4–5), which need a real clock at both ends: the `ts_ns` echo is implemented, so the
 *   session's own measurement is possible on such a host;
 * - main-thread time per frame in the webview with a real decode (row 6), CPU against the native
 *   client (row 7) and the time to first frame (row 8);
 * - that EGFX really stops when Windows is asked to suppress its output (PRD §13 Q6).
 *
 * It is not part of the suite: `RDP_BENCHMARK=1 pnpm vitest run src/features/rdp/pathABenchmark.test.ts`
 * runs it and prints its numbers.
 */
import { describe, expect, it } from "vitest";
import { PathACompositor, type FrameAck } from "./pathACompositor";
import type { DecoderEvents, DecodedFrame, DecoderHandle } from "./h264Decoder";
import type { GL } from "./surfaceUploader";

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
const RUN = env?.RDP_BENCHMARK === "1";

const HEADER = 13;
const WIDTH = 1920;
const HEIGHT = 1080;
const SURFACES = 4;
const FRAMES = 600;

function u16(...values: number[]): number[] {
  return values.flatMap((value) => [value & 0xff, (value >> 8) & 0xff]);
}

function u32(...values: number[]): number[] {
  return values.flatMap((value) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff]);
}

function wire(kind: number, surface: number, ts: bigint, payload: number[]): ArrayBuffer {
  const buffer = new ArrayBuffer(HEADER + payload.length);
  const view = new DataView(buffer);
  view.setUint8(0, kind);
  view.setUint32(1, surface, true);
  view.setBigUint64(5, ts, true);
  new Uint8Array(buffer, HEADER).set(payload);
  return buffer;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

const rect = (r: Box) => u16(r.x, r.y, r.width, r.height);
const create = (surface: number, width: number, height: number) => wire(5, surface, 0n, [2, ...u16(width, height)]);
const map = (surface: number, x: number, y: number) => wire(5, surface, 0n, [4, ...u16(x, y)]);
const fill = (surface: number, boxes: Box[]) =>
  wire(5, surface, 0n, [5, 0x30, 0x40, 0x50, 0xff, ...u16(boxes.length), ...boxes.flatMap(rect)]);
const copy = (surface: number, source: number, r: Box, points: number[][]) =>
  wire(5, surface, 0n, [6, ...u16(source), ...rect(r), ...u16(points.length), ...points.flatMap(([x, y]) => u16(x, y))]);
const toCache = (surface: number, slot: number, r: Box) => wire(5, surface, 0n, [7, ...u16(slot), ...rect(r)]);
const fromCache = (surface: number, slot: number, points: number[][]) =>
  wire(5, surface, 0n, [8, ...u16(slot), ...u16(points.length), ...points.flatMap(([x, y]) => u16(x, y))]);
const endFrame = (frame: number) => wire(5, 0, BigInt(frame), [10, ...u32(frame)]);
const surfaceRects = (surface: number, boxes: Box[]) =>
  wire(4, surface, 0n, [
    ...u32(boxes.length),
    ...boxes.flatMap((box) => [...rect(box), ...new Array<number>(box.width * box.height * 4).fill(0x5a)]),
  ]);
const h264 = (surface: number, destination: Box, regions: Box[], annexB: number[]) =>
  wire(3, surface, 0n, [
    ...rect(destination),
    ...u16(regions.length),
    ...regions.flatMap(rect),
    ...u32(annexB.length),
    ...annexB,
  ]);

/** Annex B: a start code and a NAL header (0x65 is an IDR slice, 0x41 a non-IDR one). */
const nal = (header: number, size: number) => [0, 0, 0, 1, header, ...new Array<number>(Math.max(0, size - 5)).fill(0x88)];

/** A WebGL context that only counts calls: the compositor's own work, without a GPU. */
function countingGl(): GL {
  let created = 0;
  return new Proxy({} as Record<string, unknown>, {
    get: (_target, name) => {
      if (name === "MAX_TEXTURE_SIZE") return 0x0d33;
      if (name === "canvas") return { width: 0, height: 0 };
      if (name === "getParameter") return () => 16384;
      if (name === "getShaderParameter" || name === "getProgramParameter") return () => true;
      if (name === "getAttribLocation") return () => 0;
      if (name === "getUniformLocation") return () => ({});
      if (typeof name === "string" && name.toUpperCase() === name) return 1;
      if (name === "createTexture" || name === "createFramebuffer") {
        return () => {
          created += 1;
          return { id: created };
        };
      }
      return () => ({ ok: true });
    },
  }) as unknown as GL;
}

/** A decoder that answers at once, as a GPU decode of a small picture roughly would. */
function instantDecoder() {
  const factory = (_codec: string, events: DecoderEvents): DecoderHandle => ({
    decode: (chunk) => {
      const picture: DecodedFrame = {
        displayWidth: 960,
        displayHeight: 540,
        close: () => undefined,
      };
      void chunk;
      events.onFrame(picture);
    },
    close: () => undefined,
    decodeQueueSize: () => 0,
  });
  return factory;
}

class Stats {
  private readonly samples: number[] = [];

  add(milliseconds: number): void {
    this.samples.push(milliseconds);
  }

  private at(fraction: number): number {
    if (this.samples.length === 0) return 0;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const index = Math.min(sorted.length - 1, Math.floor(fraction * sorted.length));
    return sorted[index] ?? 0;
  }

  get median(): number {
    return this.at(0.5);
  }

  get p95(): number {
    return this.at(0.95);
  }

  get count(): number {
    return this.samples.length;
  }
}

function setup() {
  const paints: (() => void)[] = [];
  const acks: FrameAck[] = [];
  const presented = { count: 0 };
  const compositor = new PathACompositor(countingGl(), {
    requestFrame: (paint) => {
      paints.push(paint);
      return paints.length;
    },
    decoder: instantDecoder(),
    codec: "avc1.42E01E",
    onPresent: () => {
      presented.count += 1;
    },
    onAck: (ack) => acks.push(ack),
  });
  const paint = () => paints.splice(0).forEach((frame) => frame());
  return { compositor, acks, presented, paint };
}

describe.skipIf(!RUN)("the tab's Path A work, headless (§7 rows the compositor owns)", () => {
  it("measures the compositor's per-message work for a synthetic 1080p session", () => {
    const { compositor, acks, presented, paint } = setup();
    const all = new Stats();
    const paints = [new Stats(), new Stats(), new Stats()];
    const started = performance.now();
    let messages = 0;
    let bytes = 0;
    const time = (bucket: number, message: ArrayBuffer) => {
      const at = performance.now();
      compositor.handle(message);
      const spent = performance.now() - at;
      all.add(spent);
      paints[bucket]!.add(spent);
      messages += 1;
      bytes += message.byteLength;
    };
    // 1920×1080 desktop, four 960×540 surfaces tiled over it.
    time(0, wire(1, 0, 0n, u16(WIDTH, HEIGHT)));
    for (let surface = 1; surface <= SURFACES; surface += 1) {
      const left = ((surface - 1) % 2) * 960;
      const top = Math.floor((surface - 1) / 2) * 540;
      time(0, create(surface, 960, 540));
      time(0, map(surface, left, top));
    }
    paint();
    const painted = presented.count;
    for (let frame = 1; frame <= FRAMES; frame += 1) {
      const key = frame % 60 === 1;
      for (let surface = 1; surface <= SURFACES; surface += 1) {
        // Each frame: a fill, a cached scroll, decoded rectangles and one H.264 chunk per surface.
        time(1, fill(surface, [{ x: 0, y: 0, width: 480, height: 540 }]));
        time(1, toCache(surface, surface, { x: 0, y: 0, width: 480, height: 540 }));
        time(1, fromCache(surface, surface, [[480, 0]]));
        time(1, copy(surface, surface, { x: 0, y: 16, width: 960, height: 524 }, [[0, 0]]));
        time(1, surfaceRects(surface, [{ x: 0, y: 0, width: 64, height: 64 }]));
        time(2, h264(surface, { x: 0, y: 0, width: 960, height: 540 }, [{ x: 0, y: 0, width: 960, height: 540 }], key ? nal(0x65, 6000) : nal(0x41, 500)));
      }
      time(0, endFrame(frame));
      // One presentation per animation frame, as the browser schedules it.
      paint();
    }
    const elapsed = performance.now() - started;
    const report = {
      frames: FRAMES,
      messages,
      "messages/s": Math.round((messages / elapsed) * 1000),
      "MiB/s": Number(((bytes / (1024 * 1024) / elapsed) * 1000).toFixed(1)),
      "handle p50 ms": Number(all.median.toFixed(4)),
      "handle p95 ms": Number(all.p95.toFixed(4)),
      "state op p95 ms": Number(paints[0]!.p95.toFixed(4)),
      "paint op p95 ms": Number(paints[1]!.p95.toFixed(4)),
      "H.264 chunk p95 ms": Number(paints[2]!.p95.toFixed(4)),
      "paints (presentations)": presented.count - painted,
      "presented/received": Number(((presented.count - painted) / FRAMES).toFixed(3)),
      "acks": acks.length,
      "acks presented": acks.filter((ack) => ack.presented).length,
    };
    console.log("Path A compositor, headless (§7 rows the tab owns):", report);
    // The properties the benchmark relies on, whatever the numbers are.
    expect(messages).toBeGreaterThan(FRAMES);
    expect(presented.count - painted).toBe(FRAMES);
    expect(acks).toHaveLength(FRAMES);
    expect(report["handle p95 ms"]).toBeGreaterThan(0);
  });

  it("measures a stalled tab: frames coalesce to one presentation and every frame is still acknowledged", () => {
    const { compositor, acks, presented, paint } = setup();
    compositor.handle(wire(1, 0, 0n, u16(WIDTH, HEIGHT)));
    compositor.handle(create(1, 960, 540));
    compositor.handle(map(1, 0, 0));
    // Ten seconds of frames arrive before one animation frame runs.
    for (let frame = 1; frame <= FRAMES; frame += 1) {
      compositor.handle(h264(1, { x: 0, y: 0, width: 960, height: 540 }, [{ x: 0, y: 0, width: 960, height: 540 }], nal(0x65, 600)));
      compositor.handle(endFrame(frame));
    }
    paint();
    const report = {
      frames: FRAMES,
      "paints (presentations)": presented.count,
      "acks": acks.length,
      "acks presented": acks.filter((ack) => ack.presented).length,
    };
    console.log("A tab that fell behind:", report);
    expect(presented.count).toBe(1);
    expect(acks).toHaveLength(FRAMES);
    expect(report["acks presented"]).toBe(1);
  });
});
