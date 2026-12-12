/**
 * V11b (R9a): the VNC shadow framebuffer reaches the Path A compositor as `KIND_RECTS` (and
 * `KIND_SURFACE_RECTS` over an H.264 context), whose pixels are BGRA with a padding byte that is
 * not an alpha (`frames.rs`). The compositor uploads them as opaque RGBA, as the 2D path draws them.
 */
import { describe, expect, it, vi } from "vitest";
import { PathACompositor } from "../rdp/pathACompositor";
import type { GL } from "../rdp/surfaceUploader";

/** A WebGL stand-in: every call is recorded, and the program builds. */
function fakeGl() {
  const calls: Record<string, ReturnType<typeof vi.fn>> = {};
  const fixed: Record<string, unknown> = {
    canvas: { width: 0, height: 0 },
    getParameter: vi.fn(() => 8192),
    getShaderParameter: vi.fn(() => true),
    getProgramParameter: vi.fn(() => true),
    getAttribLocation: vi.fn(() => 0),
  };
  const gl = new Proxy(fixed, {
    get(target, name: string) {
      if (name in target) return target[name];
      calls[name] ??= vi.fn(() => ({ [name]: true }));
      return calls[name];
    },
  });
  return { gl: gl as unknown as GL, calls };
}

function header(kind: number, surface: number, length: number): { buffer: ArrayBuffer; view: DataView } {
  const buffer = new ArrayBuffer(13 + length);
  const view = new DataView(buffer);
  view.setUint8(0, kind);
  view.setUint32(1, surface, true);
  return { buffer, view };
}

function sizeMessage(width: number, height: number): ArrayBuffer {
  const { buffer, view } = header(1, 0, 4);
  view.setUint16(13, width, true);
  view.setUint16(15, height, true);
  return buffer;
}

/** One 1×1 rectangle of `pixel` (BGRX), on the output (kind 2) or a surface (kind 4). */
function pixelMessage(kind: 2 | 4, surface: number, pixel: number[]): ArrayBuffer {
  const { buffer, view } = header(kind, surface, 4 + 8 + 4);
  view.setUint32(13, 1, true);
  view.setUint16(21, 1, true);
  view.setUint16(23, 1, true);
  pixel.forEach((byte, i) => view.setUint8(25 + i, byte));
  return buffer;
}

function createMessage(surface: number, width: number, height: number): ArrayBuffer {
  const { buffer, view } = header(5, surface, 5);
  view.setUint8(13, 2);
  view.setUint16(14, width, true);
  view.setUint16(16, height, true);
  return buffer;
}

const uploaded = (calls: Record<string, ReturnType<typeof vi.fn>>) =>
  [...(calls.texSubImage2D.mock.calls[calls.texSubImage2D.mock.calls.length - 1]?.[8] as Uint8Array)];

describe("the shadow framebuffer on Path A (V11b)", () => {
  it("uploads the output's BGRX rectangles as opaque RGBA", () => {
    const { gl, calls } = fakeGl();
    const errors: unknown[] = [];
    const compositor = new PathACompositor(gl, { requestFrame: () => 0, onError: (error) => errors.push(error) });
    expect(compositor.handle(sizeMessage(4, 4))).toBe(true);
    expect(compositor.handle(pixelMessage(2, 0, [10, 20, 30, 0]))).toBe(true);
    expect(uploaded(calls)).toEqual([30, 20, 10, 255]);
    expect(errors).toEqual([]);
  });

  it("uploads the rectangles mirrored onto an H.264 context's surface as opaque RGBA", () => {
    const { gl, calls } = fakeGl();
    const compositor = new PathACompositor(gl, { requestFrame: () => 0 });
    compositor.handle(sizeMessage(4, 4));
    expect(compositor.handle(createMessage(1, 2, 2))).toBe(true);
    expect(compositor.handle(pixelMessage(4, 1, [1, 2, 3, 9]))).toBe(true);
    expect(uploaded(calls)).toEqual([3, 2, 1, 255]);
  });
});
