/**
 * Path B's painter (PRD slice 8, P7) against a mock WebGL context: one persistent texture, the
 * rectangles uploaded with texSubImage2D straight from the received buffer, one draw per animation
 * frame, and malformed or out-of-surface data never uploaded (PRD §9).
 */
import { describe, expect, it, vi } from "vitest";
import {
  FRAME_KIND,
  MAX_SURFACE_SIDE,
  parseFrame,
  SURFACE_FAILURE,
  SurfaceUploader,
  type GL,
} from "./surfaceUploader";

/** A WebGL context that records what it is asked to do. */
function mockGl(maxTextureSize = 16384) {
  const canvas = { width: 0, height: 0 };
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
  };
  const shaderSources: string[] = [];
  const gl = {
    ...constants,
    canvas,
    getParameter: vi.fn((name: number) => (name === constants.MAX_TEXTURE_SIZE ? maxTextureSize : 0)),
    createTexture: vi.fn(() => ({ texture: true })),
    deleteTexture: vi.fn(),
    bindTexture: vi.fn(),
    texParameteri: vi.fn(),
    texImage2D: vi.fn(),
    texSubImage2D: vi.fn(),
    pixelStorei: vi.fn(),
    activeTexture: vi.fn(),
    createShader: vi.fn(() => ({ shader: true })),
    shaderSource: vi.fn((_shader: unknown, source: string) => shaderSources.push(source)),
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
    getUniformLocation: vi.fn(() => ({ uniform: true })),
    uniform1i: vi.fn(),
    createBuffer: vi.fn(() => ({ buffer: true })),
    deleteBuffer: vi.fn(),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    viewport: vi.fn(),
    drawArrays: vi.fn(),
  };
  return { gl, canvas, shaderSources };
}

/** A paint queue the test runs by hand, like the browser's animation frames. */
function frames() {
  const queued: (() => void)[] = [];
  const request = vi.fn((paint: () => void) => queued.push(paint));
  const run = () => queued.splice(0).forEach((paint) => paint());
  return { request, run, queued };
}

function header(kind: number, extra: number): { buffer: ArrayBuffer; view: DataView } {
  const buffer = new ArrayBuffer(13 + extra);
  const view = new DataView(buffer);
  view.setUint8(0, kind);
  view.setUint32(1, 0, true);
  view.setBigUint64(5, 123n, true);
  return { buffer, view };
}

function sizeMessage(width: number, height: number): ArrayBuffer {
  const { buffer, view } = header(FRAME_KIND.SIZE, 4);
  view.setUint16(13, width, true);
  view.setUint16(15, height, true);
  return buffer;
}

interface TestRect {
  x: number;
  y: number;
  width: number;
  height: number;
  fill?: number;
}

function rectsMessage(rects: TestRect[], count = rects.length): ArrayBuffer {
  const bytes = rects.reduce((sum, r) => sum + 8 + r.width * r.height * 4, 0);
  const { buffer, view } = header(FRAME_KIND.RECTS, 4 + bytes);
  view.setUint32(13, count, true);
  let at = 17;
  for (const r of rects) {
    view.setUint16(at, r.x, true);
    view.setUint16(at + 2, r.y, true);
    view.setUint16(at + 4, r.width, true);
    view.setUint16(at + 6, r.height, true);
    at += 8;
    new Uint8Array(buffer, at, r.width * r.height * 4).fill(r.fill ?? 7);
    at += r.width * r.height * 4;
  }
  return buffer;
}

function uploader(maxTextureSize?: number) {
  const mock = mockGl(maxTextureSize);
  const paints = frames();
  const painter = new SurfaceUploader(mock.gl as unknown as GL, paints.request);
  return { ...mock, paints, painter };
}

describe("frame messages (P1)", () => {
  it("parses a size message and a rectangles message", () => {
    expect(parseFrame(sizeMessage(1920, 1080))).toEqual({
      kind: FRAME_KIND.SIZE,
      surface: 0,
      ts: 123n,
      width: 1920,
      height: 1080,
    });
    const parsed = parseFrame(rectsMessage([{ x: 1, y: 2, width: 3, height: 4 }, { x: 5, y: 6, width: 1, height: 1 }]));
    expect(parsed).toEqual({
      kind: FRAME_KIND.RECTS,
      surface: 0,
      ts: 123n,
      rects: [
        { x: 1, y: 2, width: 3, height: 4, offset: 25 },
        { x: 5, y: 6, width: 1, height: 1, offset: 25 + 48 + 8 },
      ],
    });
  });

  it("refuses truncated, padded and unknown messages", () => {
    const whole = rectsMessage([{ x: 0, y: 0, width: 2, height: 2 }]);
    expect(parseFrame(whole.slice(0, whole.byteLength - 1))).toBeNull();
    const padded = new Uint8Array(whole.byteLength + 1);
    padded.set(new Uint8Array(whole));
    expect(parseFrame(padded.buffer)).toBeNull();
    expect(parseFrame(rectsMessage([{ x: 0, y: 0, width: 1, height: 1 }], 2))).toBeNull();
    expect(parseFrame(header(9, 0).buffer)).toBeNull();
    expect(parseFrame(new ArrayBuffer(5))).toBeNull();
    expect(parseFrame(sizeMessage(1, 1).slice(0, 15))).toBeNull();
  });
});

describe("the surface uploader (P7)", () => {
  it("allocates one persistent texture and resizes it on each size message", () => {
    const { gl, canvas, painter } = uploader();
    expect(painter.handle(sizeMessage(640, 480))).toBe(true);
    expect(painter.handle(sizeMessage(800, 600))).toBe(true);
    expect(gl.createTexture).toHaveBeenCalledTimes(1);
    expect(gl.texImage2D).toHaveBeenLastCalledWith(gl.TEXTURE_2D, 0, gl.RGBA, 800, 600, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    expect(canvas).toEqual({ width: 800, height: 600 });
    expect(painter.size).toEqual({ width: 800, height: 600 });
  });

  it("uploads each rectangle with texSubImage2D from a view on the received buffer", () => {
    const { gl, painter } = uploader();
    painter.handle(sizeMessage(100, 50));
    const message = rectsMessage([
      { x: 10, y: 20, width: 3, height: 2, fill: 1 },
      { x: 0, y: 0, width: 1, height: 1, fill: 2 },
    ]);
    expect(painter.handle(message)).toBe(true);
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(2);
    const [first, second] = gl.texSubImage2D.mock.calls;
    expect(first.slice(0, 8)).toEqual([gl.TEXTURE_2D, 0, 10, 20, 3, 2, gl.RGBA, gl.UNSIGNED_BYTE]);
    const pixels = first[8] as Uint8Array;
    expect(pixels.buffer).toBe(message);
    expect(pixels.byteOffset).toBe(25);
    expect(pixels.byteLength).toBe(24);
    expect(second.slice(2, 6)).toEqual([0, 0, 1, 1]);
    expect((second[8] as Uint8Array).buffer).toBe(message);
    expect(Array.from(second[8] as Uint8Array)).toEqual([2, 2, 2, 2]);
  });

  it("draws once per animation frame however many messages arrived", () => {
    const { gl, painter, paints } = uploader();
    painter.handle(sizeMessage(100, 50));
    painter.handle(rectsMessage([{ x: 0, y: 0, width: 1, height: 1 }]));
    painter.handle(rectsMessage([{ x: 1, y: 1, width: 1, height: 1 }]));
    expect(paints.request).toHaveBeenCalledTimes(1);
    expect(gl.drawArrays).not.toHaveBeenCalled();
    paints.run();
    expect(gl.drawArrays).toHaveBeenCalledTimes(1);
    expect(gl.drawArrays).toHaveBeenCalledWith(gl.TRIANGLE_STRIP, 0, 4);
    expect(gl.viewport).toHaveBeenLastCalledWith(0, 0, 100, 50);
    painter.handle(rectsMessage([{ x: 2, y: 2, width: 1, height: 1 }]));
    paints.run();
    expect(gl.drawArrays).toHaveBeenCalledTimes(2);
  });

  it("swaps red and blue back in the shader: the texture holds BGRA bytes", () => {
    const { shaderSources } = uploader();
    expect(shaderSources.some((source) => /\.bgr\b/.test(source))).toBe(true);
  });

  it("skips a rectangle outside the surface and uploads the others (PRD §9)", () => {
    const { gl, painter } = uploader();
    painter.handle(sizeMessage(10, 10));
    expect(
      painter.handle(
        rectsMessage([
          { x: 8, y: 8, width: 3, height: 1 },
          { x: 0, y: 9, width: 1, height: 2 },
          { x: 2, y: 2, width: 2, height: 2 },
        ]),
      ),
    ).toBe(true);
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);
    expect(gl.texSubImage2D.mock.calls[0].slice(2, 6)).toEqual([2, 2, 2, 2]);
  });

  it("uploads nothing from malformed messages, rectangles before a size, or sizes over the limits", () => {
    const { gl, painter, paints } = uploader(4096);
    expect(painter.handle(rectsMessage([{ x: 0, y: 0, width: 1, height: 1 }]))).toBe(false);
    expect(painter.handle(sizeMessage(0, 10))).toBe(false);
    expect(painter.handle(sizeMessage(MAX_SURFACE_SIDE + 1, 10))).toBe(false);
    expect(painter.handle(sizeMessage(5000, 10))).toBe(false);
    expect(gl.texImage2D).not.toHaveBeenCalled();
    painter.handle(sizeMessage(10, 10));
    const whole = rectsMessage([{ x: 0, y: 0, width: 2, height: 2 }]);
    expect(painter.handle(whole.slice(0, whole.byteLength - 4))).toBe(false);
    expect(gl.texSubImage2D).not.toHaveBeenCalled();
    expect(paints.request).toHaveBeenCalledTimes(1);
  });

  it("reports a size the graphics card cannot hold instead of swallowing it (R3-002)", () => {
    const { gl, painter } = uploader(4096);
    expect(painter.failure).toBeNull();
    expect(painter.handle(sizeMessage(5000, 10))).toBe(false);
    expect(painter.failure).toEqual({ kind: SURFACE_FAILURE.TOO_LARGE, width: 5000, height: 10, max: 4096 });
    expect(gl.texImage2D).not.toHaveBeenCalled();
    // A size that fits clears it.
    expect(painter.handle(sizeMessage(4096, 10))).toBe(true);
    expect(painter.failure).toBeNull();
    // An empty size is malformed, not too large.
    expect(painter.handle(sizeMessage(0, 10))).toBe(false);
    expect(painter.failure).toBeNull();
  });

  it("refuses every message when its shaders do not build (R3-003)", () => {
    for (const broken of ["compile", "link"] as const) {
      const mock = mockGl();
      if (broken === "compile") mock.gl.getShaderParameter.mockReturnValue(false);
      else mock.gl.getProgramParameter.mockReturnValue(false);
      const paints = frames();
      const painter = new SurfaceUploader(mock.gl as unknown as GL, paints.request);
      expect(painter.handle(sizeMessage(10, 10)), broken).toBe(false);
      expect(painter.failure, broken).toEqual({ kind: SURFACE_FAILURE.NO_PROGRAM });
      expect(mock.gl.texImage2D, broken).not.toHaveBeenCalled();
      expect(paints.request, broken).not.toHaveBeenCalled();
    }
  });

  it("frees its GL objects and stops painting when disposed", () => {
    const { gl, painter, paints } = uploader();
    painter.handle(sizeMessage(10, 10));
    painter.dispose();
    paints.run();
    expect(gl.drawArrays).not.toHaveBeenCalled();
    expect(gl.deleteTexture).toHaveBeenCalledTimes(1);
    expect(gl.deleteProgram).toHaveBeenCalledTimes(1);
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(1);
    expect(painter.handle(rectsMessage([{ x: 0, y: 0, width: 1, height: 1 }]))).toBe(false);
  });
});

describe("hidden panes (P6, slice 12)", () => {
  it("keeps the pixels while hidden but draws nothing until it is shown", () => {
    const { painter, paints, gl } = uploader();
    painter.handle(sizeMessage(64, 64));
    painter.handle(rectsMessage([{ x: 0, y: 0, width: 8, height: 8 }]));
    paints.run();
    expect(gl.drawArrays).toHaveBeenCalledTimes(1);
    painter.setHidden(true);
    painter.handle(rectsMessage([{ x: 8, y: 8, width: 8, height: 8 }]));
    paints.run();
    // The pixels reached the texture, and no animation frame drew the desktop.
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(2);
    expect(gl.drawArrays).toHaveBeenCalledTimes(1);
    // Shown again: it is drawn at once from the texture it kept.
    painter.setHidden(false);
    paints.run();
    expect(gl.drawArrays).toHaveBeenCalledTimes(2);
    // Setting the same state again draws nothing more.
    painter.setHidden(false);
    painter.setHidden(false);
    expect(paints.request).toHaveBeenCalledTimes(3);
  });

  it("draws nothing more once disposed, shown or not", () => {
    const { painter, paints, gl } = uploader();
    painter.handle(sizeMessage(64, 64));
    painter.dispose();
    painter.setHidden(false);
    paints.run();
    expect(gl.drawArrays).not.toHaveBeenCalled();
  });
});
