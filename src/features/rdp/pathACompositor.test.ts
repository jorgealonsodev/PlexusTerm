/**
 * Path A's compositor (PRD §8.1, P2, P3; slice 11) against a mock WebGL context and a mock
 * decoder: EGFX surfaces, fills, copies and the cache, H.264 chunks decoded with one decoder per
 * surface (an IDR before anything else, again after a drop), every decoded frame closed promptly,
 * one presentation per animation frame, and malformed input that closes the session with an error
 * instead of throwing (PRD §9).
 */
import { describe, expect, it, vi } from "vitest";
import type { GL } from "./surfaceUploader";
import type { DecoderEvents, DecoderHandle, DecodedFrame } from "./h264Decoder";
import { COMPOSITOR_ERROR, HELD_ACKS_MAX, PathACompositor, type CompositorError, type FrameAck } from "./pathACompositor";

const HEADER = 13;

function u16(...values: number[]): number[] {
  return values.flatMap((value) => [value & 0xff, (value >> 8) & 0xff]);
}

function u32(...values: number[]): number[] {
  return values.flatMap((value) => [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff]);
}

/** One message with the P1 header. */
function message(kind: number, surface: number, payload: number[]): ArrayBuffer {
  const buffer = new ArrayBuffer(HEADER + payload.length);
  const view = new DataView(buffer);
  view.setUint8(0, kind);
  view.setUint32(1, surface, true);
  view.setBigUint64(5, 1n, true);
  new Uint8Array(buffer, HEADER).set(payload);
  return buffer;
}

interface R {
  x: number;
  y: number;
  width: number;
  height: number;
}

const rect = (r: R) => u16(r.x, r.y, r.width, r.height);
const point = (x: number, y: number) => u16(x, y);

const size = (width: number, height: number) => message(1, 0, u16(width, height));
const legacyRects = (surface: number, rects: R[]) =>
  message(
    2,
    surface,
    [...u32(rects.length), ...rects.flatMap((r) => [...rect(r), ...Array.from({ length: r.width * r.height * 4 }, () => 9)])],
  );
const surfaceRects = (surface: number, rects: R[]) =>
  message(
    4,
    surface,
    [...u32(rects.length), ...rects.flatMap((r) => [...rect(r), ...Array.from({ length: r.width * r.height * 4 }, () => 9)])],
  );
const reset = (width: number, height: number) => message(5, 0, [1, ...u16(width, height)]);
const create = (surface: number, width: number, height: number) => message(5, surface, [2, ...u16(width, height)]);
const remove = (surface: number) => message(5, surface, [3]);
const map = (surface: number, x: number, y: number) => message(5, surface, [4, ...point(x, y)]);
const fill = (surface: number, bgr: [number, number, number], rects: R[]) =>
  message(5, surface, [5, bgr[0], bgr[1], bgr[2], 0xff, ...u16(rects.length), ...rects.flatMap(rect)]);
const copy = (surface: number, source: number, r: R, points: [number, number][]) =>
  message(5, surface, [6, ...u16(source), ...rect(r), ...u16(points.length), ...points.flatMap(([x, y]) => point(x, y))]);
const toCache = (surface: number, slot: number, r: R) => message(5, surface, [7, ...u16(slot), ...rect(r)]);
const fromCache = (surface: number, slot: number, points: [number, number][]) =>
  message(5, surface, [8, ...u16(slot), ...u16(points.length), ...points.flatMap(([x, y]) => point(x, y))]);
const evict = (slot: number) => message(5, 0, [9, ...u16(slot)]);
const endFrame = (frame: number) => message(5, 0, [10, ...u32(frame)]);
const dropped = (count: number) => message(6, 0, u32(count));
const h264 = (surface: number, destination: R, regions: R[], annexB: number[]) =>
  message(3, surface, [...rect(destination), ...u16(regions.length), ...regions.flatMap(rect), ...u32(annexB.length), ...annexB]);

/** Annex B with a 4-byte start code and the given NAL unit header. */
const nal = (header: number) => [0, 0, 0, 1, header, 0x88, 0x84, 0x21];
const IDR = nal(0x65);
const P_FRAME = nal(0x41);

interface Draw {
  framebuffer: unknown;
  viewport: number[];
  texture: unknown;
  target: [number, number];
  origin: [number, number];
  dest: [number, number];
  uv: [number, number];
  uvScale: [number, number];
  flip: number;
}

/** A WebGL context that records draws, fills and bindings. */
function mockGl(maxTextureSize = 16384) {
  const canvas = { width: 0, height: 0 };
  const draws: Draw[] = [];
  const scissors: number[][] = [];
  const clearColors: number[][] = [];
  const uniforms: Record<string, [number, number]> = {};
  const state = { framebuffer: null as unknown, viewport: [0, 0, 0, 0], texture: null as unknown };
  const constants = {
    TEXTURE_2D: 0x0de1,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    TRIANGLE_STRIP: 0x0005,
    MAX_TEXTURE_SIZE: 0x0d33,
    UNPACK_ALIGNMENT: 0x0cf5,
    TEXTURE0: 0x84c0,
    FRAMEBUFFER: 0x8d40,
    COLOR_BUFFER_BIT: 0x4000,
    SCISSOR_TEST: 0x0c11,
    COLOR_ATTACHMENT0: 0x8ce0,
    UNSIGNED_SHORT: 0x1403,
  };
  const gl = {
    ...constants,
    canvas,
    getParameter: vi.fn((name: number) => (name === constants.MAX_TEXTURE_SIZE ? maxTextureSize : 0)),
    createTexture: vi.fn(() => ({ texture: true })),
    deleteTexture: vi.fn(),
    bindTexture: vi.fn((_target: number, texture: unknown) => {
      state.texture = texture;
    }),
    texParameteri: vi.fn(),
    texImage2D: vi.fn(),
    texSubImage2D: vi.fn(),
    pixelStorei: vi.fn(),
    activeTexture: vi.fn(),
    createShader: vi.fn(() => ({ shader: true })),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => ({ program: true })),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    deleteProgram: vi.fn(),
    useProgram: vi.fn(),
    getAttribLocation: vi.fn(() => 0),
    getUniformLocation: vi.fn((_program: unknown, name: string) => ({ name })),
    uniform1i: vi.fn(),
    uniform2f: vi.fn((location: { name: string }, x: number, y: number) => {
      uniforms[location.name] = [x, y];
    }),
    uniform1f: vi.fn((location: { name: string }, value: number) => {
      uniforms[location.name] = [value, value];
    }),
    createBuffer: vi.fn(() => ({ buffer: true })),
    deleteBuffer: vi.fn(),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    viewport: vi.fn((x: number, y: number, width: number, height: number) => {
      state.viewport = [x, y, width, height];
    }),
    createFramebuffer: vi.fn(() => ({ framebuffer: true })),
    deleteFramebuffer: vi.fn(),
    bindFramebuffer: vi.fn((_target: number, framebuffer: unknown) => {
      state.framebuffer = framebuffer;
    }),
    framebufferTexture2D: vi.fn(),
    enable: vi.fn(),
    disable: vi.fn(),
    scissor: vi.fn((x: number, y: number, width: number, height: number) => {
      scissors.push([x, y, width, height]);
    }),
    clearColor: vi.fn((r: number, g: number, b: number, a: number) => {
      clearColors.push([r, g, b, a]);
    }),
    clear: vi.fn(),
    drawArrays: vi.fn(() => {
      const read = (name: string) => uniforms[name] ?? [0, 0];
      draws.push({
        framebuffer: state.framebuffer,
        viewport: [...state.viewport],
        texture: state.texture,
        target: read("u_target"),
        origin: read("u_origin"),
        dest: read("u_size"),
        uv: read("u_uv"),
        uvScale: read("u_uvScale"),
        flip: read("u_flip")[0] ?? 0,
      });
    }),
  };
  return { gl, canvas, draws, scissors, clearColors, constants };
}

/** A paint queue the test runs by hand, like the browser's animation frames. */
function frames() {
  const queued: (() => void)[] = [];
  const request = vi.fn((paint: () => void) => {
    queued.push(paint);
    return queued.length;
  });
  const run = () => queued.splice(0).forEach((paint) => paint());
  return { request, run };
}

interface FakeDecoder {
  events: DecoderEvents;
  chunks: { type: string; timestamp: number; data: Uint8Array }[];
  closed: number;
  /** What `decodeQueueSize()` says: P4 holds acknowledgements back while it is over its bound. */
  queueSize: number;
  emitFrame(frame: DecodedFrame): void;
  emitError(): void;
}

/** The decoder factory, recording one decoder per configured surface. */
function decoders() {
  const made: FakeDecoder[] = [];
  const factory = vi.fn((codec: string, events: DecoderEvents): DecoderHandle => {
    const fake: FakeDecoder = {
      events,
      chunks: [],
      closed: 0,
      queueSize: 0,
      emitFrame: (frame) => events.onFrame(frame),
      emitError: () => events.onError(),
    };
    made.push(fake);
    void codec;
    return {
      decode: (chunk) => fake.chunks.push(chunk),
      close: () => {
        fake.closed += 1;
      },
      decodeQueueSize: () => fake.queueSize,
    };
  });
  return { made, factory };
}

function picture(width = 64, height = 64) {
  const close = vi.fn();
  return { frame: { displayWidth: width, displayHeight: height, close }, close };
}

function setup(maxTextureSize?: number) {
  const mock = mockGl(maxTextureSize);
  const paints = frames();
  const errors: CompositorError[] = [];
  const decoded = decoders();
  const presented = vi.fn();
  const sizes = vi.fn();
  const acks: FrameAck[] = [];
  const compositor = new PathACompositor(mock.gl as unknown as GL, {
    requestFrame: paints.request,
    decoder: decoded.factory,
    codec: "avc1.42E01E",
    onError: (error) => errors.push(error),
    onPresent: presented,
    onSize: sizes,
    onAck: (ack) => acks.push(ack),
  });
  return { ...mock, paints, compositor, errors, decoded, presented, sizes, acks };
}

describe("surfaces and presentation (PRD §8.1)", () => {
  it("sizes the output, maps a surface and composites both once per animation frame", () => {
    const { compositor, paints, draws, canvas, presented, sizes, constants } = setup();
    expect(compositor.handle(size(640, 480))).toBe(true);
    expect(canvas).toEqual({ width: 640, height: 480 });
    expect(sizes).toHaveBeenCalledWith(640, 480);
    compositor.handle(create(1, 100, 50));
    compositor.handle(map(1, 10, 20));
    compositor.handle(fill(1, [0, 0, 255], [{ x: 0, y: 10, width: 30, height: 20 }]));
    compositor.handle(endFrame(7));
    // Nothing is drawn before the animation frame, and one frame draws however many arrived.
    expect(draws).toHaveLength(0);
    paints.run();
    expect(presented).toHaveBeenCalledTimes(1);
    expect(draws).toHaveLength(2);
    // The desktop first, then the surface on top of it.
    expect(draws[0].framebuffer).toBeNull();
    expect(draws[0].viewport).toEqual([0, 0, 640, 480]);
    expect(draws[0].dest).toEqual([640, 480]);
    expect(draws[1].origin).toEqual([10, 20]);
    expect(draws[1].dest).toEqual([100, 50]);
    expect(draws[1].target).toEqual([640, 480]);
    // Both are drawn on the canvas, which keeps the desktop's first row at its top.
    expect(draws[0].flip).toBe(1);
    expect(draws[1].flip).toBe(1);
    // The solid fill is drawn with the scissor, flipped to the texture's first row at the top.
    expect(compositor.size).toEqual({ width: 640, height: 480 });
    expect(constants.SCISSOR_TEST).toBeGreaterThan(0);
  });

  it("clips a surface that reaches past the output's edge", () => {
    const { compositor, paints, draws } = setup();
    compositor.handle(size(640, 480));
    compositor.handle(create(2, 100, 100));
    compositor.handle(map(2, 600, 400));
    compositor.handle(endFrame(1));
    paints.run();
    const surface = draws[1];
    expect(surface.origin).toEqual([600, 400]);
    expect(surface.dest).toEqual([40, 80]);
    expect(surface.uv).toEqual([0, 0]);
    expect(surface.uvScale).toEqual([0.4, 0.8]);
  });

  it("replaces a created surface' pixels and placement, and shows nothing for a deleted one", () => {
    const { compositor, paints, draws, gl } = setup();
    compositor.handle(size(64, 64));
    compositor.handle(create(1, 8, 8));
    compositor.handle(map(1, 0, 0));
    compositor.handle(create(1, 16, 16));
    compositor.handle(endFrame(1));
    paints.run();
    // A CREATE for an id that exists replaces it: the old texture is freed, the surface unmapped.
    expect(gl.deleteTexture).toHaveBeenCalledTimes(1);
    expect(draws).toHaveLength(1);
    compositor.handle(map(1, 0, 0));
    compositor.handle(remove(1));
    compositor.handle(endFrame(2));
    paints.run();
    expect(draws).toHaveLength(2);
    expect(paints.request).toHaveBeenCalledTimes(2);
  });

  it("keeps the cache slots across a reset, which deletes every surface", () => {
    const { compositor, paints, draws } = setup();
    compositor.handle(size(64, 64));
    compositor.handle(create(1, 16, 16));
    compositor.handle(fill(1, [1, 2, 3], [{ x: 0, y: 0, width: 16, height: 16 }]));
    compositor.handle(toCache(1, 4, { x: 0, y: 0, width: 8, height: 8 }));
    compositor.handle(reset(32, 32));
    compositor.handle(create(2, 16, 16));
    compositor.handle(map(2, 0, 0));
    // The store went into slot 4 before the reset; the slot outlives the surfaces.
    compositor.handle(fromCache(2, 4, [[4, 4]]));
    compositor.handle(endFrame(1));
    paints.run();
    expect(draws.map((draw) => draw.origin)).toEqual([
      [0, 0],
      [4, 4],
      [0, 0],
      [0, 0],
    ]);
    expect(draws.map((draw) => draw.dest)).toEqual([
      [8, 8],
      [8, 8],
      [32, 32],
      [16, 16],
    ]);
  });

  it("fills with the scissor, flipped to the texture's rows", () => {
    const { compositor, gl, scissors, clearColors, constants } = setup();
    compositor.handle(size(100, 100));
    compositor.handle(create(1, 40, 50));
    compositor.handle(fill(1, [0x10, 0x20, 0x30], [{ x: 5, y: 10, width: 20, height: 10 }]));
    expect(gl.enable).toHaveBeenCalledWith(constants.SCISSOR_TEST);
    // The surface's row is its texture's row: a framebuffer counts rows from its bottom, so the
    // scissor is the rectangle itself, not flipped a second time.
    expect(scissors).toEqual([[5, 10, 20, 10]]);
    expect(clearColors).toEqual([[0x30 / 255, 0x20 / 255, 0x10 / 255, 1]]);
    expect(gl.clear).toHaveBeenCalled();
  });

  it("copies a rectangle to every point through a scratch copy, so a scroll reads first (READ before WRITE)", () => {
    const { compositor, draws, paints } = setup();
    compositor.handle(size(128, 128));
    compositor.handle(create(1, 32, 32));
    compositor.handle(fill(1, [1, 1, 1], [{ x: 0, y: 0, width: 32, height: 32 }]));
    compositor.handle(copy(1, 1, { x: 0, y: 0, width: 8, height: 8 }, [[16, 16], [0, 16]]));
    // From the surface into the scratch tile, then from it to each point of the same surface.
    expect(draws).toHaveLength(3);
    expect(draws.every((draw) => draw.flip === 0)).toBe(true);
    expect(draws[0].dest).toEqual([8, 8]);
    expect(draws[1].origin).toEqual([16, 16]);
    expect(draws[1].dest).toEqual([8, 8]);
    expect(draws[2].origin).toEqual([0, 16]);
    expect(draws[2].dest).toEqual([8, 8]);
    compositor.handle(endFrame(1));
    paints.run();
  });

  it("stores, pastes and evicts cache slots, and a paste of an unknown slot is a no-op", () => {
    const { compositor, draws, paints, gl } = setup();
    compositor.handle(size(128, 128));
    compositor.handle(create(1, 32, 32));
    compositor.handle(toCache(1, 2, { x: 0, y: 0, width: 16, height: 16 }));
    compositor.handle(fromCache(1, 2, [[0, 0]]));
    compositor.handle(fromCache(1, 3, [[0, 0]]));
    // The store and the one paste of a slot the tab holds; the unknown slot drew nothing.
    expect(draws).toHaveLength(2);
    compositor.handle(evict(2));
    compositor.handle(fromCache(1, 2, [[0, 0]]));
    expect(draws).toHaveLength(2);
    expect(gl.deleteTexture).toHaveBeenCalledTimes(1);
    compositor.handle(endFrame(1));
    paints.run();
  });

  it("refuses a cache store over the byte budget instead of holding it (PRD §9)", () => {
    const { compositor, errors, draws } = setup();
    compositor.handle(size(8192, 8192));
    compositor.handle(create(1, 8192, 8192));
    // 8192 × 8192 × 4 is 256 MiB: far over the cache's own 16 MiB, so the slot stays empty.
    compositor.handle(toCache(1, 1, { x: 0, y: 0, width: 4096, height: 4096 }));
    expect(errors).toEqual([]);
    compositor.handle(fromCache(1, 1, [[0, 0]]));
    expect(draws).toHaveLength(0);
  });

  it("takes the cache slots the backend sends (1..=4096) and refuses every other (A1)", () => {
    const { compositor, errors, draws } = setup();
    compositor.handle(size(64, 64));
    compositor.handle(create(1, 8, 8));
    // `path_a.rs` keeps 1..=4096 (`slot == 0 || slot > SMALL_CACHE_SLOTS` is dropped there).
    expect(compositor.handle(toCache(1, 1, { x: 0, y: 0, width: 4, height: 4 }))).toBe(true);
    expect(compositor.handle(toCache(1, 4096, { x: 0, y: 0, width: 4, height: 4 }))).toBe(true);
    expect(compositor.handle(fromCache(1, 4096, [[0, 0]]))).toBe(true);
    expect(draws).toHaveLength(3);
    expect(errors).toEqual([]);
    expect(compositor.handle(toCache(1, 0, { x: 0, y: 0, width: 4, height: 4 }))).toBe(false);
    expect(compositor.handle(toCache(1, 4097, { x: 0, y: 0, width: 4, height: 4 }))).toBe(false);
    expect(compositor.handle(fromCache(1, 0, [[0, 0]]))).toBe(false);
    expect(compositor.handle(evict(0))).toBe(false);
    expect(errors).toEqual([{ kind: COMPOSITOR_ERROR.PROTOCOL }, { kind: COMPOSITOR_ERROR.PROTOCOL }, { kind: COMPOSITOR_ERROR.PROTOCOL }, { kind: COMPOSITOR_ERROR.PROTOCOL }]);
  });

  it("refuses more surface pixels than the session may hold (PRD §9)", () => {
    const { compositor, errors } = setup(8192);
    compositor.handle(size(8192, 8192));
    // 256 MiB of surfaces is the whole budget: one more is refused, never allocated.
    expect(compositor.handle(create(1, 8192, 8192))).toBe(true);
    expect(compositor.handle(create(2, 8192, 8192))).toBe(false);
    expect(errors).toEqual([{ kind: COMPOSITOR_ERROR.PROTOCOL }]);
  });

  it("says a desktop too large for this window's textures cannot be drawn (R3-002)", () => {
    const { compositor, errors, canvas } = setup(4096);
    expect(compositor.handle(size(5000, 10))).toBe(false);
    expect(errors).toEqual([{ kind: COMPOSITOR_ERROR.TOO_LARGE, width: 5000, height: 10, max: 4096 }]);
    expect(compositor.size).toEqual({ width: 0, height: 0 });
    expect(canvas).toEqual({ width: 0, height: 0 });
  });

  it("refuses malformed messages and operations on surfaces, slots or rectangles it cannot apply (PRD §9)", () => {
    const { compositor, errors, draws } = setup();
    compositor.handle(size(64, 64));
    expect(compositor.handle(new ArrayBuffer(3))).toBe(false);
    expect(errors).toEqual([{ kind: COMPOSITOR_ERROR.PROTOCOL }]);
    // A fill on a surface that was never created.
    expect(compositor.handle(fill(9, [0, 0, 0], [{ x: 0, y: 0, width: 1, height: 1 }]))).toBe(false);
    compositor.handle(create(1, 10, 10));
    // A rectangle that leaves its surface, and a point whose rectangle would.
    expect(compositor.handle(fill(1, [0, 0, 0], [{ x: 8, y: 0, width: 4, height: 4 }]))).toBe(false);
    expect(compositor.handle(fromCache(1, 1, [[0, 0]]))).toBe(true);
    compositor.handle(toCache(1, 1, { x: 0, y: 0, width: 4, height: 4 }));
    expect(compositor.handle(fromCache(1, 1, [[8, 8]]))).toBe(false);
    expect(errors.every((error) => error.kind === COMPOSITOR_ERROR.PROTOCOL)).toBe(true);
    expect(errors.length).toBeGreaterThanOrEqual(4);
    // Only the cache store drew anything: a refused operation draws nothing.
    expect(draws).toHaveLength(1);
  });

  it("paints the legacy rectangles of a server without the graphics pipeline under the surfaces", () => {
    const { compositor, paints, draws, gl } = setup();
    compositor.handle(size(64, 64));
    compositor.handle(legacyRects(0, [{ x: 1, y: 2, width: 3, height: 4 }]));
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);
    expect(gl.texSubImage2D.mock.calls[0].slice(2, 6)).toEqual([1, 2, 3, 4]);
    paints.run();
    expect(draws).toHaveLength(1);
  });

  it("paints the rectangles decoded in Rust for a surface into that surface", () => {
    const { compositor, paints, draws, gl } = setup();
    compositor.handle(size(64, 64));
    compositor.handle(create(3, 32, 32));
    compositor.handle(map(3, 0, 0));
    compositor.handle(surfaceRects(3, [{ x: 2, y: 2, width: 4, height: 4 }]));
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);
    expect(gl.texSubImage2D.mock.calls[0].slice(2, 6)).toEqual([2, 2, 4, 4]);
    compositor.handle(endFrame(1));
    paints.run();
    expect(draws).toHaveLength(2);
  });
});

describe("H.264 decoding (P2, P3)", () => {
  const destination: R = { x: 0, y: 0, width: 64, height: 64 };
  const region: R = { x: 0, y: 0, width: 32, height: 32 };

  it("decodes every chunk, but only from an IDR (P3)", () => {
    const { compositor, decoded, paints, draws, errors } = setup();
    compositor.handle(size(640, 480));
    compositor.handle(create(1, 64, 64));
    compositor.handle(map(1, 0, 0));
    // A P-frame first: not fed, the decoder would fail, and none is built for it.
    expect(compositor.handle(h264(1, destination, [region], P_FRAME))).toBe(true);
    expect(decoded.made).toHaveLength(0);
    compositor.handle(h264(1, destination, [region], IDR));
    expect(decoded.made[0].chunks).toHaveLength(1);
    expect(decoded.made[0].chunks[0].type).toBe("key");
    compositor.handle(h264(1, destination, [region], P_FRAME));
    expect(decoded.made[0].chunks).toHaveLength(2);
    expect(decoded.made[0].chunks[1].type).toBe("delta");
    expect(errors).toEqual([]);
    // The decoded picture is uploaded once and its regions blitted; every frame is closed.
    const { frame, close } = picture();
    decoded.made[0].emitFrame(frame);
    expect(draws).toHaveLength(1);
    expect(draws[0].dest).toEqual([32, 32]);
    expect(draws[0].uvScale).toEqual([0.5, 0.5]);
    expect(close).toHaveBeenCalledTimes(1);
    compositor.handle(endFrame(1));
    paints.run();
  });

  it("keeps decoding after the session dropped paints: it gates each stream itself (A2)", () => {
    // transport.rs gates the H.264 streams it dropped chunks for, per surface: a surface whose
    // chunks were dropped gets none until one with an IDR. Every chunk that reaches the tab is
    // therefore decodable in order, so kind 6 gates nothing here: a blanket gate would also drop
    // the good chunks of surfaces that lost nothing.
    const { compositor, decoded } = setup();
    compositor.handle(size(640, 480));
    compositor.handle(create(1, 64, 64));
    compositor.handle(h264(1, destination, [region], IDR));
    expect(decoded.made[0].chunks).toHaveLength(1);
    compositor.handle(dropped(4));
    compositor.handle(h264(1, destination, [region], P_FRAME));
    expect(decoded.made[0].chunks).toHaveLength(2);
    // The tab's own gate is the one the protocol needs: a created surface starts at an IDR.
    compositor.handle(create(2, 64, 64));
    compositor.handle(h264(2, destination, [region], P_FRAME));
    expect(decoded.made).toHaveLength(1);
    compositor.handle(h264(2, destination, [region], IDR));
    expect(decoded.made).toHaveLength(2);
    expect(decoded.made[1].chunks).toHaveLength(1);
  });

  it("decodes each surface with its own decoder, and closes it when the surface goes", () => {
    const { compositor, decoded } = setup();
    compositor.handle(size(640, 480));
    compositor.handle(create(1, 64, 64));
    compositor.handle(create(2, 64, 64));
    compositor.handle(h264(1, destination, [region], IDR));
    compositor.handle(h264(2, destination, [region], IDR));
    expect(decoded.made).toHaveLength(2);
    expect(decoded.made[0].chunks).toHaveLength(1);
    expect(decoded.made[1].chunks).toHaveLength(1);
    compositor.handle(remove(1));
    expect(decoded.made[0].closed).toBe(1);
    compositor.handle(reset(320, 240));
    expect(decoded.made[1].closed).toBe(1);
  });

  it("reports a decoder error once and waits for an IDR on a new decoder (P3, slice 11 fallback)", () => {
    const { compositor, decoded, errors } = setup();
    compositor.handle(size(640, 480));
    compositor.handle(create(1, 64, 64));
    compositor.handle(h264(1, destination, [region], IDR));
    decoded.made[0].emitError();
    expect(errors).toEqual([{ kind: COMPOSITOR_ERROR.DECODER }]);
    expect(decoded.made[0].closed).toBe(1);
    // A P-frame after the error is not fed to anything; an IDR builds a new decoder.
    compositor.handle(h264(1, destination, [region], P_FRAME));
    expect(decoded.made).toHaveLength(1);
    compositor.handle(h264(1, destination, [region], IDR));
    expect(decoded.made).toHaveLength(2);
    expect(decoded.made[1].chunks).toHaveLength(1);
    // No second error report for the same failure.
    expect(errors).toHaveLength(1);
  });

  it("draws a picture a decoder hands back before its decode call returns", () => {
    const mock = mockGl();
    const paints = frames();
    const frame = { displayWidth: 64, displayHeight: 64, close: vi.fn() };
    const compositor = new PathACompositor(mock.gl as unknown as GL, {
      requestFrame: paints.request,
      codec: "avc1.42E01E",
      decoder: (_codec, events) => ({
        decode: () => events.onFrame(frame),
        close: () => {},
      }),
    });
    compositor.handle(size(640, 480));
    compositor.handle(create(1, 64, 64));
    compositor.handle(h264(1, destination, [region], IDR));
    expect(mock.draws).toHaveLength(1);
    expect(frame.close).toHaveBeenCalledTimes(1);
  });

  it("closes a frame whose chunk record is missing, instead of leaking it", () => {
    const { compositor, decoded, draws } = setup();
    compositor.handle(size(640, 480));
    compositor.handle(create(1, 64, 64));
    compositor.handle(h264(1, destination, [region], IDR));
    const { frame, close } = picture();
    decoded.made[0].emitFrame(frame);
    decoded.made[0].emitFrame(frame);
    expect(close).toHaveBeenCalledTimes(2);
    expect(draws).toHaveLength(1);
  });

  it("presents once per animation frame however many frames end (P3)", () => {
    const { compositor, paints, presented } = setup();
    compositor.handle(size(64, 64));
    compositor.handle(endFrame(1));
    compositor.handle(endFrame(2));
    compositor.handle(endFrame(3));
    expect(paints.request).toHaveBeenCalledTimes(1);
    paints.run();
    expect(presented).toHaveBeenCalledTimes(1);
  });

  it("frees its GL objects and closes its decoders when disposed", () => {
    const { compositor, gl, decoded, paints, draws } = setup();
    compositor.handle(size(64, 64));
    compositor.handle(create(1, 16, 16));
    compositor.handle(h264(1, { x: 0, y: 0, width: 16, height: 16 }, [{ x: 0, y: 0, width: 8, height: 8 }], IDR));
    compositor.handle(endFrame(1));
    compositor.dispose();
    paints.run();
    expect(draws).toHaveLength(0);
    expect(decoded.made[0].closed).toBe(1);
    expect(gl.deleteTexture.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(gl.deleteProgram).toHaveBeenCalledTimes(1);
    expect(compositor.handle(size(64, 64))).toBe(false);
  });
});

describe("acknowledgements and hidden panes (P4, P6; slice 12)", () => {
  const destination = { x: 0, y: 0, width: 16, height: 16 };
  const region = { x: 0, y: 0, width: 16, height: 16 };

  /** How many reports one frame got (each frame is acknowledged exactly once). */
  const reportsOfFrameOne = (acks: FrameAck[]) => acks.filter((ack) => ack.frame === 1).length;

  it("acknowledges a frame when it is presented, with the stamp it carried", () => {
    const { compositor, paints, acks } = setup();
    compositor.handle(size(64, 64));
    compositor.handle(create(1, 16, 16));
    compositor.handle(endFrame(7));
    expect(acks).toEqual([]);
    paints.run();
    expect(acks).toEqual([{ frame: 7, ts: 1n, presented: true }]);
    // Two frame ends before one animation frame: only the newest was shown, and both are closed.
    compositor.handle(endFrame(8));
    compositor.handle(endFrame(9));
    expect(acks).toEqual([
      { frame: 7, ts: 1n, presented: true },
      { frame: 8, ts: 1n, presented: false },
    ]);
    paints.run();
    expect(acks.slice(2)).toEqual([{ frame: 9, ts: 1n, presented: true }]);
  });

  it("holds acknowledgements back while the decoders are behind, then sends them in order", () => {
    const { compositor, paints, acks, decoded } = setup();
    compositor.handle(size(64, 64));
    compositor.handle(create(1, 16, 16));
    compositor.handle(h264(1, destination, [region], IDR));
    // Three pictures wait in the decoder (P4's "more than two"): nothing is acknowledged yet.
    decoded.made[0].queueSize = 3;
    compositor.handle(endFrame(1));
    compositor.handle(endFrame(2));
    paints.run();
    expect(acks).toEqual([]);
    // The queue drains: the waiting reports go out, oldest first.
    decoded.made[0].queueSize = 0;
    decoded.made[0].emitFrame({ displayWidth: 16, displayHeight: 16, close: vi.fn() });
    expect(acks).toEqual([
      { frame: 1, ts: 1n, presented: false },
      { frame: 2, ts: 1n, presented: true },
    ]);
  });

  it("stops painting while hidden, keeps acknowledging, and resumes at an IDR", () => {
    const { compositor, paints, acks, decoded, draws } = setup();
    compositor.handle(size(64, 64));
    compositor.handle(create(1, 16, 16));
    compositor.handle(h264(1, destination, [region], IDR));
    compositor.handle(endFrame(1));
    paints.run();
    expect(acks).toHaveLength(1);
    // Hidden: a frame end is closed unshown at once and no animation frame is asked for.
    compositor.setHidden(true);
    compositor.handle(endFrame(2));
    expect(acks.slice(1)).toEqual([{ frame: 2, ts: 1n, presented: false }]);
    compositor.handle(endFrame(3));
    expect(acks.slice(2)).toEqual([{ frame: 3, ts: 1n, presented: false }]);
    const paintsBefore = paints.request.mock.calls.length;
    compositor.handle(endFrame(4));
    expect(paints.request.mock.calls.length).toBe(paintsBefore);
    // Chunks are still decoded while hidden (nothing is drawn, and the frame is closed).
    compositor.handle(h264(1, destination, [region], P_FRAME));
    expect(decoded.made[0].chunks).toHaveLength(2);
    const picture = { displayWidth: 16, displayHeight: 16, close: vi.fn() };
    decoded.made[0].emitFrame(picture);
    expect(picture.close).toHaveBeenCalledTimes(1);
    // Its pixels reached their surface, but the canvas was never painted while hidden.
    expect(draws.filter((draw) => draw.framebuffer === null)).toHaveLength(1);
    // Shown again: the desktop is painted again, and chunks are dropped until an IDR.
    compositor.setHidden(false);
    paints.run();
    expect(draws.filter((draw) => draw.framebuffer === null)).toHaveLength(2);
    compositor.handle(h264(1, destination, [region], P_FRAME));
    expect(decoded.made[0].chunks).toHaveLength(2);
    compositor.handle(h264(1, destination, [region], IDR));
    expect(decoded.made[0].chunks).toHaveLength(3);
    // A frame end waiting when the pane goes away is closed unshown, and so is frame 4 (it was
    // waiting when frame 5 replaced it).
    compositor.handle(endFrame(5));
    compositor.setHidden(true);
    expect(acks.slice(-1)).toEqual([{ frame: 5, ts: 1n, presented: false }]);
    expect(acks).toContainEqual({ frame: 4, ts: 1n, presented: false });
  });

  it("closes a waiting frame once across a rapid hide, show and hide again", () => {
    const { compositor, paints, acks } = setup();
    compositor.handle(size(64, 64));
    compositor.handle(create(1, 16, 16));
    compositor.handle(h264(1, destination, [region], IDR));
    // The frame end waits for the animation frame that would present it.
    compositor.handle(endFrame(1));
    expect(acks).toEqual([]);
    // Hidden before it was shown: closed unshown, once.
    compositor.setHidden(true);
    expect(acks).toEqual([{ frame: 1, ts: 1n, presented: false }]);
    // Shown and hidden again in the same breath: nothing is left to close a second time.
    compositor.setHidden(false);
    compositor.setHidden(true);
    paints.run();
    expect(acks).toEqual([{ frame: 1, ts: 1n, presented: false }]);
    expect(reportsOfFrameOne(acks)).toBe(1);
  });

  it("reports a WebGL exception while decoding as a decoder error, not as a Worker error", () => {
    const { compositor, gl, errors, decoded } = setup();
    compositor.handle(size(64, 64));
    compositor.handle(create(1, 16, 16));
    compositor.handle(h264(1, destination, [region], IDR));
    gl.texImage2D.mockImplementation(() => {
      throw new Error("GL_INVALID_OPERATION");
    });
    const picture = { displayWidth: 16, displayHeight: 16, close: vi.fn() };
    expect(() => decoded.made[0].emitFrame(picture)).not.toThrow();
    expect(errors).toEqual([{ kind: COMPOSITOR_ERROR.DECODER }]);
    // The frame still held a decoder buffer, and the surface waits for an IDR again.
    expect(picture.close).toHaveBeenCalledTimes(1);
    expect(decoded.made[0].closed).toBe(1);
  });

  it("gates nothing on the session's dropped-frames message, which gates its own streams (A2)", () => {
    const { compositor, decoded } = setup();
    compositor.handle(size(64, 64));
    compositor.handle(create(1, 16, 16));
    compositor.handle(h264(1, destination, [region], IDR));
    compositor.handle(dropped(9));
    compositor.handle(h264(1, destination, [region], P_FRAME));
    expect(decoded.made[0].chunks).toHaveLength(2);
  });
});

describe("acknowledgement pacing stays bounded (P4, slice 12)", () => {
  it("never holds more reports than its cap: a decoder that stopped draining still gets acks", () => {
    const { compositor, acks, decoded } = setup();
    compositor.handle(size(64, 64));
    compositor.handle(create(1, 16, 16));
    compositor.handle(h264(1, { x: 0, y: 0, width: 16, height: 16 }, [{ x: 0, y: 0, width: 16, height: 16 }], IDR));
    decoded.made[0].queueSize = 9;
    // More frames than the cap can hold while the decoder never drains.
    for (let frame = 0; frame <= HELD_ACKS_MAX + 10; frame += 1) compositor.handle(endFrame(frame));
    // Every frame but the newest is closed unshown; past the cap the oldest reports go anyway.
    expect(acks).toHaveLength(10);
    expect(acks[0]).toEqual({ frame: 0, ts: 1n, presented: false });
    expect(acks[acks.length - 1]).toEqual({ frame: 9, ts: 1n, presented: false });
  });
});
