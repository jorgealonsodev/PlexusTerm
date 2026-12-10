/**
 * Path B's painter (PRD slice 8, P7): the desktop frames the backend sends
 * (`src-tauri/src/rdp/frames.rs`) are uploaded into one persistent WebGL texture and drawn once per
 * animation frame.
 *
 * A message is `[u8 kind][u32 surface][u64 ts_ns][payload]`, little-endian (P1):
 * - {@link FRAME_KIND}.SIZE: `[u16 width][u16 height]`; the texture is (re)allocated, cleared.
 * - {@link FRAME_KIND}.RECTS: `[u32 count]`, then per rectangle `[u16 x][u16 y][u16 w][u16 h]` and
 *   `w * h * 4` bytes of BGRA.
 *
 * Rectangles are uploaded with `texSubImage2D` from a view on the received `ArrayBuffer`: no
 * `ImageData` and no copy in JavaScript, so the pixels are copied at most three times from Rust to
 * the GPU (into the message, across the IPC, and the upload). WebGL has no BGRA upload format, so
 * the bytes go in as RGBA and the fragment shader swaps red and blue back.
 */

/** Message kinds (`KIND_*` in frames.rs). */
export const FRAME_KIND = { SIZE: 1, RECTS: 2 } as const;
export type FrameKind = (typeof FRAME_KIND)[keyof typeof FRAME_KIND];

export const FRAME_HEADER_LEN = 13;
const RECT_HEADER_LEN = 8;
/** The largest surface side (PRD §9). */
export const MAX_SURFACE_SIDE = 8192;

/** Why the painter cannot draw (`SurfaceUploader.failure`); the pane says so instead of a blank. */
export const SURFACE_FAILURE = {
  /** The surface is larger than the graphics card's `MAX_TEXTURE_SIZE` (R3-002). */
  TOO_LARGE: "tooLarge",
  /** The shaders did not compile or link: nothing can be drawn (R3-003). */
  NO_PROGRAM: "noProgram",
} as const;

export interface TooLargeFailure {
  kind: typeof SURFACE_FAILURE.TOO_LARGE;
  width: number;
  height: number;
  /** The largest side this window can draw. */
  max: number;
}

export interface NoProgramFailure {
  kind: typeof SURFACE_FAILURE.NO_PROGRAM;
}

export type SurfaceFailure = TooLargeFailure | NoProgramFailure;

/** One rectangle of a frame: where it goes and where its pixels start in the message. */
export interface FrameRect {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Byte offset of the rectangle's BGRA pixels in the message. */
  offset: number;
}

export interface SizeFrame {
  kind: typeof FRAME_KIND.SIZE;
  surface: number;
  ts: bigint;
  width: number;
  height: number;
}

export interface RectsFrame {
  kind: typeof FRAME_KIND.RECTS;
  surface: number;
  ts: bigint;
  rects: FrameRect[];
}

export type Frame = SizeFrame | RectsFrame;

/** Reads a message; null when it is malformed (truncated, trailing bytes, unknown kind). */
export function parseFrame(buffer: ArrayBuffer): Frame | null {
  if (buffer.byteLength < FRAME_HEADER_LEN) return null;
  const view = new DataView(buffer);
  const kind = view.getUint8(0);
  const surface = view.getUint32(1, true);
  const ts = view.getBigUint64(5, true);
  if (kind === FRAME_KIND.SIZE) {
    if (buffer.byteLength !== FRAME_HEADER_LEN + 4) return null;
    return {
      kind,
      surface,
      ts,
      width: view.getUint16(FRAME_HEADER_LEN, true),
      height: view.getUint16(FRAME_HEADER_LEN + 2, true),
    };
  }
  if (kind !== FRAME_KIND.RECTS || buffer.byteLength < FRAME_HEADER_LEN + 4) return null;
  const count = view.getUint32(FRAME_HEADER_LEN, true);
  const rects: FrameRect[] = [];
  let at = FRAME_HEADER_LEN + 4;
  for (let i = 0; i < count; i += 1) {
    if (at + RECT_HEADER_LEN > buffer.byteLength) return null;
    const x = view.getUint16(at, true);
    const y = view.getUint16(at + 2, true);
    const width = view.getUint16(at + 4, true);
    const height = view.getUint16(at + 6, true);
    const offset = at + RECT_HEADER_LEN;
    at = offset + width * height * 4;
    if (at > buffer.byteLength) return null;
    rects.push({ x, y, width, height, offset });
  }
  return at === buffer.byteLength ? { kind, surface, ts, rects } : null;
}

export type GL = WebGLRenderingContext | WebGL2RenderingContext;

/** Schedules the next paint; `requestAnimationFrame` by default. */
export type RequestFrame = (paint: () => void) => number;

const VERTEX_SHADER = `
attribute vec2 a_position;
varying vec2 v_uv;
void main() {
  // The texture's first row is the desktop's top row.
  v_uv = vec2((a_position.x + 1.0) * 0.5, (1.0 - a_position.y) * 0.5);
  gl_Position = vec4(a_position, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `
precision mediump float;
uniform sampler2D u_surface;
varying vec2 v_uv;
void main() {
  // The bytes are BGRA: swap red and blue back; the desktop is opaque.
  gl_FragColor = vec4(texture2D(u_surface, v_uv).bgr, 1.0);
}`;

/** A full-canvas quad, as a triangle strip. */
const QUAD = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);

/** The painter of one tab's remote desktop. */
export class SurfaceUploader {
  private readonly gl: GL;
  private readonly requestFrame: RequestFrame;
  private readonly texture: WebGLTexture | null;
  private readonly program: WebGLProgram | null;
  private readonly quad: WebGLBuffer | null;
  private width = 0;
  private height = 0;
  private paintQueued = false;
  private disposed = false;
  private lastFailure: SurfaceFailure | null = null;
  /** The pane is hidden (P6): the desktop is still uploaded, but never drawn until it is shown. */
  private hidden = false;

  constructor(gl: GL, requestFrame: RequestFrame = (paint) => requestAnimationFrame(paint)) {
    this.gl = gl;
    this.requestFrame = requestFrame;
    this.program = createProgram(gl);
    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, QUAD, gl.STATIC_DRAW);
    // One texture for the whole session: only its damaged rectangles are ever uploaded again.
    this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // Rows are whole pixels of 4 bytes, so the default alignment holds; set it anyway.
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  }

  /** The surface's size, 0×0 before the first size message. */
  get size(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  /** Why the last messages could not be drawn, or null: a size too large, or no shaders. */
  get failure(): SurfaceFailure | null {
    return this.lastFailure;
  }

  /**
   * Applies one message. False when it is malformed or cannot be applied (rectangles before any
   * size, a size over the limits, no shaders); a rectangle outside the surface is skipped on its
   * own. A size too large for this window, or shaders that did not build, also set `failure`.
   */
  handle(buffer: ArrayBuffer): boolean {
    if (this.disposed) return false;
    if (!this.program) {
      this.lastFailure = { kind: SURFACE_FAILURE.NO_PROGRAM };
      return false;
    }
    const frame = parseFrame(buffer);
    if (!frame) return false;
    const gl = this.gl;
    if (frame.kind === FRAME_KIND.SIZE) {
      if (frame.width < 1 || frame.height < 1) return false;
      const limit = Math.min(MAX_SURFACE_SIDE, Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0);
      if (frame.width > limit || frame.height > limit) {
        this.lastFailure = { kind: SURFACE_FAILURE.TOO_LARGE, width: frame.width, height: frame.height, max: limit };
        // The old texture is not this surface: its rectangles are refused until a size fits.
        this.width = 0;
        this.height = 0;
        return false;
      }
      this.lastFailure = null;
      this.width = frame.width;
      this.height = frame.height;
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, frame.width, frame.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.canvas.width = frame.width;
      gl.canvas.height = frame.height;
      this.queuePaint();
      return true;
    }
    if (this.width === 0) return false;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    for (const rect of frame.rects) {
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.x + rect.width > this.width || rect.y + rect.height > this.height) continue;
      const pixels = new Uint8Array(buffer, rect.offset, rect.width * rect.height * 4);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, rect.x, rect.y, rect.width, rect.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    }
    this.queuePaint();
    return true;
  }

  /** Frees the texture, the program and the vertex buffer. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.gl.deleteTexture(this.texture);
    this.gl.deleteProgram(this.program);
    this.gl.deleteBuffer(this.quad);
  }

  /**
   * The pane is hidden or shown again (P6). Hidden, the desktop is still uploaded into its texture
   * (so nothing is lost) but no animation frame draws it; shown, it is drawn again at once.
   */
  setHidden(hidden: boolean): void {
    if (this.disposed || this.hidden === hidden) return;
    this.hidden = hidden;
    if (!hidden) this.queuePaint();
  }

  /** One paint per animation frame, whatever arrived meanwhile. */
  private queuePaint(): void {
    if (this.paintQueued) return;
    this.paintQueued = true;
    this.requestFrame(() => {
      this.paintQueued = false;
      this.paint();
    });
  }

  private paint(): void {
    if (this.disposed || this.hidden || !this.program) return;
    const gl = this.gl;
    gl.viewport(0, 0, this.width, this.height);
    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.uniform1i(gl.getUniformLocation(this.program, "u_surface"), 0);
    const position = gl.getAttribLocation(this.program, "a_position");
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}

function compile(gl: GL, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

/** The program that draws the surface texture; null when the context cannot build it. */
function createProgram(gl: GL): WebGLProgram | null {
  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  const program = vertex && fragment ? gl.createProgram() : null;
  if (program && vertex && fragment) {
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
  }
  if (vertex) gl.deleteShader(vertex);
  if (fragment) gl.deleteShader(fragment);
  if (program && !gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}
