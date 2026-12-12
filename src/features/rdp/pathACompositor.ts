/**
 * Path A's compositor (PRD §8.1, P2, P3; slice 11): what the tab does with a Path A session's
 * messages — it decodes H.264 itself and draws the EGFX surfaces.
 *
 * State it keeps, all of it checked again before it is used (PRD §9):
 * - **the output**: the desktop's texture, resized by a size or a reset message, painted first and
 *   under every surface (a server without the graphics pipeline draws only there);
 * - **surfaces**: one texture and framebuffer per EGFX surface, each with its placement on the
 *   output, its own H.264 decoder and its own IDR gate; at most 8192 a side and 256 MiB together;
 * - **cache slots**: one texture per stored tile, at most 4096 slots (1..=4096, as the backend
 *   keeps them) and 16 MiB, kept across a reset, as the protocol says.
 *
 * P3's rules: every chunk is decoded, in order, and a chunk is dropped only before an IDR (at the
 * start, after a reset or a surface's creation, and after a decoder error). Nothing calls `flush()`
 * or `reset()`. A decoded picture is blitted into its surface's texture as soon as it arrives (the
 * frame is closed in the same call) and the desktop is composited once per animation frame, so a
 * burst of EGFX frames costs one presentation.
 *
 * # Presentation-paced acknowledgements (P4, slice 12)
 *
 * Every frame end is reported through `onAck` when the frame is **closed**: presented, or replaced
 * by a newer frame before the animation frame that would have shown it. While more than
 * {@link ACK_DECODE_QUEUE} pictures wait in the decoders, the reports are held back, which is what
 * slows the server down; they go out as the queue drains, so a slow tab never stalls it either.
 * Frames the session dropped itself are acknowledged by the session, so nothing here counts them.
 * Past {@link HELD_ACKS_MAX} waiting reports the oldest are sent anyway: a decoder that never
 * drains must not turn pacing into a stalled server.
 *
 * # Hidden panes (P6)
 *
 * While hidden, painting stops at once (no animation frame is asked for) but chunks are still
 * decoded and closed, and every frame end is acknowledged straight away: the server never waits
 * for a picture nobody sees. Shown again, the compositor paints what it has and waits for an IDR
 * before decoding more (`setHidden`), because the session suppressed the desktop meanwhile.
 *
 * A malformed or over-limit message, an operation on a surface, slot or rectangle that does not
 * exist, a broken decoder and a WebGL exception while blitting are reported through `onError`,
 * never thrown: the caller closes the session (or reconnects on Path B), and the app stays up.
 */
import { annexBHasIdr, createH264Decoder, type DecoderEvents, type DecoderFactory, type DecodedFrame, type DecoderHandle } from "./h264Decoder";
import {
  cacheSlotInRange,
  PATH_A_LIMITS,
  parsePathAMessage,
  type WirePixelRect,
  type WireRect,
  type SurfaceOperation,
  type WireH264,
} from "./pathAProtocol";
import type { GL, RequestFrame } from "./surfaceUploader";

/** Why the compositor cannot draw (the pane or the session acts on it). */
export const COMPOSITOR_ERROR = {
  /** A message that is malformed, or an operation the tab cannot apply: the session ends (§9). */
  PROTOCOL: "protocol",
  /** A decoder failed: the session reconnects on Path B (P3, §8.1). */
  DECODER: "decoder",
  /** The desktop or a surface is larger than this window's textures (R3-002's notice). */
  TOO_LARGE: "tooLarge",
  /** The window cannot build the program that draws: nothing can be shown (R3-003's notice). */
  NO_PROGRAM: "noProgram",
} as const;

export interface CompositorError {
  kind: string;
  width?: number;
  height?: number;
  max?: number;
}

/** A frame the tab closed (P4): its id, the session's stamp, and whether it was shown. */
export interface FrameAck {
  frame: number;
  ts: bigint;
  presented: boolean;
}

/** Above this many pictures waiting in the decoders, acknowledgements are held back (P4). */
export const ACK_DECODE_QUEUE = 2;

/** The reports that may wait for the decoders: past it the oldest are sent, never dropped (P4). */
export const HELD_ACKS_MAX = 256;

export interface CompositorOptions {
  /** Schedules the next presentation; `requestAnimationFrame` by default. */
  requestFrame?: RequestFrame;
  /** Builds a surface's decoder; the default is WebCodecs (`h264Decoder.ts`). */
  decoder?: DecoderFactory;
  /** The AVC codec the capability probe accepted (PRD §8.1). */
  codec?: string;
  onError?: (error: CompositorError) => void;
  /** A frame the tab can show is on the canvas. */
  onPresent?: () => void;
  /** The desktop's size changed: the pane maps its pointer with it. */
  onSize?: (width: number, height: number) => void;
  /** A frame was closed: presented, or replaced before it was shown (P4). */
  onAck?: (ack: FrameAck) => void;
  /** How long a chunk took from the decoder to its picture (R13's decode time), in ms. */
  onDecodeTime?: (milliseconds: number) => void;
  /** The clock the decode time is measured with; `performance.now` by default. */
  now?: () => number;
}

/** A texture with the framebuffer that draws into it. */
interface Tile {
  texture: WebGLTexture;
  framebuffer: WebGLFramebuffer;
  width: number;
  height: number;
}

interface Surface extends Tile {
  id: number;
  origin: { x: number; y: number } | null;
  decoder: DecoderHandle | null;
  /** Chunks are dropped until one with an IDR arrives (P3). */
  awaitingIdr: boolean;
  nextTimestamp: number;
  /** The regions of the chunks the decoder was given, in its output order. */
  pending: WireRect[][];
  /** When each chunk of `pending` was handed to the decoder, for the HUD's decode time (R13). */
  decodedAt: number[];
}

/** Where a draw lands: a tile, or the canvas itself (`framebuffer` null). */
interface DrawTarget {
  framebuffer: WebGLFramebuffer | null;
  width: number;
  height: number;
}

const QUAD = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);

const VERTEX_SHADER = `
attribute vec2 a_position;
uniform vec2 u_target;
uniform vec2 u_origin;
uniform vec2 u_size;
uniform vec2 u_uv;
uniform vec2 u_uvScale;
uniform float u_flip;
varying vec2 v_uv;
void main() {
  // Positions are pixels of the target with its first row at the top; the quad's (0,0) is the
  // source's top-left pixel, so a rectangle is placed by its origin and its size.
  v_uv = u_uv + a_position * u_uvScale;
  vec2 pixel = u_origin + a_position * u_size;
  // A texture drawn into a framebuffer keeps its first row at the framebuffer's bottom, while a
  // surface's first row is its top: a tile is drawn upside down, the canvas is not.
  float y = u_flip > 0.5 ? pixel.y : u_target.y - pixel.y;
  gl_Position = vec4(pixel.x / u_target.x * 2.0 - 1.0, 1.0 - y / u_target.y * 2.0, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `
precision mediump float;
uniform sampler2D u_source;
varying vec2 v_uv;
void main() {
  gl_FragColor = texture2D(u_source, v_uv);
}`;

/** One rectangle of pixels in the source texture: where it starts and how much of it is used. */
interface SourceRegion {
  u: number;
  v: number;
  su: number;
  sv: number;
}

const FULL: SourceRegion = { u: 0, v: 0, su: 1, sv: 1 };

/** Whether `rect` lies inside a `width` × `height` surface. */
function within(rect: WireRect, width: number, height: number): boolean {
  return rect.x + rect.width <= width && rect.y + rect.height <= height;
}

/** The painter of one Path A session. */
export class PathACompositor {
  private readonly gl: GL;
  /** The largest side a texture of this window may have: the protocol's limit, never more. */
  private readonly maxTextureSize: number;
  private readonly requestFrame: RequestFrame;
  private readonly factory: DecoderFactory;
  private readonly codec: string;
  private readonly onError: (error: CompositorError) => void;
  private readonly onPresent: () => void;
  private readonly onSize: (width: number, height: number) => void;
  private readonly onAck: (ack: FrameAck) => void;
  private readonly onDecodeTime: (milliseconds: number) => void;
  private readonly now: () => number;
  private readonly program: WebGLProgram | null;
  private readonly quad: WebGLBuffer | null;
  private readonly uniforms: Record<string, WebGLUniformLocation | null> = {};
  private readonly position: number;
  /** The decoded picture is uploaded here before its regions are blitted (never a copy in JS). */
  private readonly frameTexture: WebGLTexture | null;
  /** A copy reads into this tile first, so an overlapping scroll reads before it writes. */
  private copyScratch: Tile | null = null;
  private output: Tile | null = null;
  private canvasSize = { width: 0, height: 0 };
  private readonly surfaces = new Map<number, Surface>();
  private readonly cache = new Map<number, Tile>();
  private surfaceBytes = 0;
  private cacheBytes = 0;
  private paintQueued = false;
  private disposed = false;
  private decoderErrorReported = false;
  /** The pane is hidden (another tab, out of view): painting stops, acknowledgements go on (P6). */
  private hidden = false;
  /** The newest frame end waiting for the animation frame that shows it (P4). */
  private pendingFrame: { frame: number; ts: bigint } | null = null;
  /** Acknowledgements held back while the decoders are behind (P4). */
  private readonly heldAcks: FrameAck[] = [];

  constructor(gl: GL, options: CompositorOptions = {}) {
    this.gl = gl;
    this.requestFrame = options.requestFrame ?? ((paint) => requestAnimationFrame(paint));
    this.factory = options.decoder ?? ((codec, events) => createH264Decoder(codec, events));
    this.codec = options.codec ?? "";
    this.onError = options.onError ?? (() => {});
    this.onPresent = options.onPresent ?? (() => {});
    this.onSize = options.onSize ?? (() => {});
    this.onAck = options.onAck ?? (() => {});
    this.onDecodeTime = options.onDecodeTime ?? (() => {});
    this.now = options.now ?? (() => globalThis.performance?.now?.() ?? Date.now());
    const max = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0;
    this.maxTextureSize = Math.min(max, PATH_A_LIMITS.MAX_SIDE);
    this.program = this.createProgram();
    this.position = this.program ? gl.getAttribLocation(this.program, "a_position") : -1;
    for (const name of ["u_target", "u_origin", "u_size", "u_uv", "u_uvScale", "u_flip", "u_source"]) {
      this.uniforms[name] = this.program ? gl.getUniformLocation(this.program, name) : null;
    }
    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, QUAD, gl.STATIC_DRAW);
    this.frameTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  }

  /** The desktop's size; 0×0 before the first size or reset. */
  get size(): { width: number; height: number } {
    return { width: this.canvasSize.width, height: this.canvasSize.height };
  }

  /**
   * Applies one message; false when it is malformed or an operation cannot be applied (the reason
   * went to `onError`). A message that only changes state of an older output is still read.
   */
  handle(buffer: ArrayBuffer): boolean {
    if (this.disposed) return false;
    if (!this.program) {
      this.fail(COMPOSITOR_ERROR.NO_PROGRAM);
      return false;
    }
    const message = parsePathAMessage(buffer);
    if (!message) return this.refuse();
    switch (message.kind) {
      case "size":
        return this.setOutput(message.width, message.height);
      case "rects":
        return this.paintOutputRects(buffer, message.rects);
      case "surfaceRects":
        return this.paintSurfaceRects(buffer, message.surface, message.rects);
      case "h264":
        return this.decode(message);
      case "operation":
        return this.operate(message.operation, message.ts);
      case "dropped":
        // The session dropped paints and asked the server for the picture again (P1). It gates
        // the H.264 streams itself, per surface: a surface whose chunks it dropped gets none
        // until one with an IDR (transport.rs), so every chunk that arrives here is decodable in
        // order. A surface is gated only where Rust says it must be, and nothing here needs to
        // know which ones were: a blanket gate would drop good chunks of surfaces that lost
        // nothing.
        return true;
      default:
        return this.refuse();
    }
  }

  /**
   * The pane is hidden or shown again (P6). Hidden: painting stops at once, and the frames that
   * were waiting to be shown are acknowledged unshown. Shown: the desktop is painted again, and
   * chunks are dropped until an IDR arrives, because the session stopped drawing meanwhile.
   */
  setHidden(hidden: boolean): void {
    if (this.disposed || this.hidden === hidden) return;
    this.hidden = hidden;
    if (hidden) {
      this.closePendingFrame(false);
      return;
    }
    for (const surface of this.surfaces.values()) surface.awaitingIdr = true;
    this.queuePaint();
  }

  /** Frees every texture, buffer and decoder; nothing is painted afterwards. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.heldAcks.length = 0;
    this.pendingFrame = null;
    for (const id of [...this.surfaces.keys()]) this.deleteSurface(id);
    for (const slot of [...this.cache.keys()]) this.deleteSlot(slot);
    this.dropTile(this.output);
    this.output = null;
    this.dropTile(this.copyScratch);
    this.copyScratch = null;
    this.gl.deleteTexture(this.frameTexture);
    this.gl.deleteProgram(this.program);
    this.gl.deleteBuffer(this.quad);
  }

  // --- messages ---------------------------------------------------------------------------

  /** A new output size: the texture is (re)allocated and cleared. */
  private setOutput(width: number, height: number): boolean {
    if (width > this.maxTextureSize || height > this.maxTextureSize) {
      this.onError({
        kind: COMPOSITOR_ERROR.TOO_LARGE,
        width,
        height,
        max: this.maxTextureSize,
      });
      // The old desktop is not this one: nothing is presented until a size that fits arrives.
      this.dropTile(this.output);
      this.output = null;
      this.canvasSize = { width: 0, height: 0 };
      return false;
    }
    const previous = this.output;
    const output = this.createTile(width, height);
    if (!output) return this.refuse(COMPOSITOR_ERROR.NO_PROGRAM);
    this.output = output;
    this.dropTile(previous);
    this.canvasSize = { width, height };
    this.gl.canvas.width = width;
    this.gl.canvas.height = height;
    this.onSize(width, height);
    this.queuePaint();
    return true;
  }

  /** Legacy bitmap rectangles drawn on the desktop itself, under every EGFX surface. */
  private paintOutputRects(buffer: ArrayBuffer, rects: WirePixelRect[]): boolean {
    const output = this.output;
    if (!output) return false;
    if (!rects.every((rect) => within(rect, output.width, output.height))) return this.refuse();
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, output.texture);
    for (const rect of rects) {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        rect.x,
        rect.y,
        rect.width,
        rect.height,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        opaqueRgba(buffer, rect),
      );
    }
    this.queuePaint();
    return true;
  }

  /** Rectangles the session decoded in Rust for one EGFX surface. */
  private paintSurfaceRects(buffer: ArrayBuffer, id: number, rects: WirePixelRect[]): boolean {
    const surface = this.surfaces.get(id);
    if (!surface || !rects.every((rect) => within(rect, surface.width, surface.height))) {
      return this.refuse();
    }
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, surface.texture);
    for (const rect of rects) {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        rect.x,
        rect.y,
        rect.width,
        rect.height,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        opaqueRgba(buffer, rect),
      );
    }
    return true;
  }

  /** One H.264 chunk: decoded (P3), then its regions blitted when the picture comes back. */
  private decode(message: WireH264): boolean {
    const surface = this.surfaces.get(message.surface);
    if (!surface) return this.refuse();
    if (!message.regions.every((region) => within(region, surface.width, surface.height))) {
      return this.refuse();
    }
    const hasIdr = hasAnIdr(message.data);
    if (surface.awaitingIdr && !hasIdr) return true;
    const decoder = surface.decoder ?? this.buildDecoder(surface);
    if (!decoder) return true;
    surface.decoder = decoder;
    surface.awaitingIdr = false;
    // Every chunk is decoded, in the order it arrived (P3); only presentation may be skipped. The
    // regions are queued first, so a decoder that answers within `decode()` finds them.
    surface.pending.push(message.regions);
    surface.decodedAt.push(this.now());
    surface.nextTimestamp += 1;
    decoder.decode({
      type: hasIdr ? "key" : "delta",
      timestamp: surface.nextTimestamp - 1,
      data: message.data,
    });
    return true;
  }

  /** One surface, cache or frame operation. */
  private operate(operation: SurfaceOperation, ts: bigint): boolean {
    switch (operation.op) {
      case "reset": {
        for (const id of [...this.surfaces.keys()]) this.deleteSurface(id);
        return this.setOutput(operation.width, operation.height);
      }
      case "create":
        return this.createSurface(operation.surface, operation.width, operation.height);
      case "delete": {
        this.deleteSurface(operation.surface);
        return true;
      }
      case "map": {
        const surface = this.surfaces.get(operation.surface);
        if (!surface) return this.refuse();
        surface.origin = { x: operation.x, y: operation.y };
        this.queuePaint();
        return true;
      }
      case "fill":
        return this.fill(operation.surface, operation);
      case "copy":
        return this.copy(operation.surface, operation);
      case "toCache":
        return this.store(operation.surface, operation.slot, operation.rect);
      case "fromCache":
        return this.paste(operation.surface, operation.slot, operation.points);
      case "evict": {
        if (!cacheSlotInRange(operation.slot)) return this.refuse();
        this.deleteSlot(operation.slot);
        return true;
      }
      case "endFrame":
        // P4: the frame is acknowledged when it is shown, or when a newer one replaces it first.
        if (this.hidden) {
          // Nothing is painted while hidden, so the frame is closed unshown straight away and the
          // server keeps sending: acknowledgements never stop (P6).
          this.emitAck({ frame: operation.frame, ts, presented: false });
          return true;
        }
        this.closePendingFrame(false);
        this.pendingFrame = { frame: operation.frame, ts };
        this.queuePaint();
        return true;
      default:
        return this.refuse();
    }
  }

  // --- surfaces, cache and drawing ---------------------------------------------------------

  private createSurface(id: number, width: number, height: number): boolean {
    const bytes = width * height * 4;
    if (this.surfaceBytes + bytes > PATH_A_LIMITS.MAX_SURFACE_BYTES) return this.refuse();
    // A CREATE for an id that exists replaces it: its pixels, placement and decoder are gone.
    this.deleteSurface(id);
    const tile = this.createTile(width, height);
    if (!tile) return this.refuse(COMPOSITOR_ERROR.NO_PROGRAM);
    this.surfaces.set(id, {
      ...tile,
      id,
      origin: null,
      decoder: null,
      awaitingIdr: true,
      nextTimestamp: 0,
      pending: [],
      decodedAt: [],
    });
    this.surfaceBytes += bytes;
    return true;
  }

  private deleteSurface(id: number): void {
    const surface = this.surfaces.get(id);
    if (!surface) return;
    this.surfaces.delete(id);
    this.surfaceBytes -= surface.width * surface.height * 4;
    surface.decoder?.close();
    surface.pending.length = 0;
    this.dropTile(surface);
  }

  private buildDecoder(surface: Surface): DecoderHandle | null {
    const events: DecoderEvents = {
      onFrame: (frame) => this.onDecoded(surface, frame),
      onError: () => this.onDecoderError(surface),
    };
    let decoder: DecoderHandle | null = null;
    try {
      decoder = this.factory(this.codec, events);
    } catch {
      decoder = null;
    }
    if (!decoder) {
      // No decoder can be built here: Path B is the only path left (PRD §8.1).
      this.reportDecoderError();
      return null;
    }
    return decoder;
  }

  /** A decoded picture lands: its regions are blitted into its surface, then it is closed (P3). */
  private onDecoded(surface: Surface, frame: DecodedFrame): void {
    try {
      if (this.disposed || this.surfaces.get(surface.id) !== surface) return;
      const regions = surface.pending.shift();
      // R13: how long this chunk took to come back as a picture (one step of the HUD's decode
      // time). A chunk without a region was never queued, so it measures nothing.
      const startedAt = surface.decodedAt.shift();
      if (regions && startedAt !== undefined) this.onDecodeTime(Math.max(0, this.now() - startedAt));
      if (!regions) return;
      const frameWidth = Math.max(1, frame.displayWidth);
      const frameHeight = Math.max(1, frame.displayHeight);
      const gl = this.gl;
      // One upload per picture; every region is then blitted from it (§8.1).
      gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);
      // A `VideoFrame` is a `TexImageSource`; the compositor only needs its size and lifetime.
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame as unknown as TexImageSource);
      for (const region of regions) {
        this.draw(
          this.frameTexture,
          surface,
          { x: region.x, y: region.y, width: region.width, height: region.height },
          {
            u: region.x / frameWidth,
            v: region.y / frameHeight,
            su: Math.min(1, region.width / frameWidth),
            sv: Math.min(1, region.height / frameHeight),
          },
        );
      }
      if (!this.hidden) this.queuePaint();
      // A picture leaving the decoder frees the queue it was pacing (P4).
      this.flushAcks();
    } catch {
      // A window that throws while blitting cannot show this stream: it is a decoder failure for
      // the session, which reconnects on Path B (§8.1, P3), never a Worker error that would look
      // like a window without WebGL.
      this.onDecoderError(surface);
    } finally {
      // A frame holds a decoder buffer: it is closed as soon as it is drawn (P3).
      frame.close();
    }
  }

  private onDecoderError(surface: Surface): void {
    surface.decoder?.close();
    surface.decoder = null;
    surface.pending.length = 0;
    // P3: after an error, chunks are dropped until an IDR arrives.
    surface.awaitingIdr = true;
    this.reportDecoderError();
  }

  private reportDecoderError(): void {
    if (this.decoderErrorReported) return;
    this.decoderErrorReported = true;
    this.fail(COMPOSITOR_ERROR.DECODER);
  }

  private fill(surfaceId: number, operation: { b: number; g: number; r: number; a: number; rects: WireRect[] }): boolean {
    const surface = this.surfaces.get(surfaceId);
    if (!surface || !operation.rects.every((rect) => within(rect, surface.width, surface.height))) {
      return this.refuse();
    }
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, surface.framebuffer);
    gl.viewport(0, 0, surface.width, surface.height);
    gl.enable(gl.SCISSOR_TEST);
    gl.clearColor(operation.r / 255, operation.g / 255, operation.b / 255, operation.a / 255);
    for (const rect of operation.rects) {
      // A surface's row is its texture's row, which a framebuffer counts from its bottom: the
      // scissor's own y is the surface's y, without flipping again.
      gl.scissor(rect.x, rect.y, rect.width, rect.height);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.disable(gl.SCISSOR_TEST);
    return true;
  }

  private copy(
    surfaceId: number,
    operation: { source: number; rect: WireRect; points: { x: number; y: number }[] },
  ): boolean {
    const target = this.surfaces.get(surfaceId);
    const source = this.surfaces.get(operation.source);
    if (!target || !source) return this.refuse();
    if (!within(operation.rect, source.width, source.height)) return this.refuse();
    if (!operation.points.every((point) => this.placed(point, operation.rect, target))) return this.refuse();
    // Read the whole rectangle first: an overlapping scroll copies pixels it would overwrite.
    if (!this.copyScratch) this.copyScratch = this.createTile(operation.rect.width, operation.rect.height);
    const scratch = this.copyScratch ? this.resizeTile(this.copyScratch, operation.rect.width, operation.rect.height) : null;
    if (scratch) {
      const region = this.source(operation.rect, source);
      this.draw(source.texture, scratch, operation.rect, region);
      for (const point of operation.points) {
        this.draw(scratch.texture, target, { ...operation.rect, x: point.x, y: point.y }, FULL);
      }
      return true;
    }
    return this.refuse(COMPOSITOR_ERROR.NO_PROGRAM);
  }

  private store(surfaceId: number, slot: number, rect: WireRect): boolean {
    if (!cacheSlotInRange(slot)) return this.refuse();
    const surface = this.surfaces.get(surfaceId);
    if (!surface) return this.refuse();
    if (!within(rect, surface.width, surface.height)) return this.refuse();
    const bytes = rect.width * rect.height * 4;
    const previous = this.cache.get(slot);
    const held = this.cacheBytes - (previous ? previous.width * previous.height * 4 : 0);
    if (held + bytes > PATH_A_LIMITS.MAX_CACHE_BYTES) {
      // Over the budget: the slot is emptied, never filled with tiles the session cannot afford.
      this.deleteSlot(slot);
      return true;
    }
    if (previous && previous.width === rect.width && previous.height === rect.height) {
      this.draw(
        surface.texture,
        previous,
        { x: 0, y: 0, width: rect.width, height: rect.height },
        this.source(rect, surface),
      );
      return true;
    }
    const tile = this.createTile(rect.width, rect.height);
    if (!tile) return this.refuse(COMPOSITOR_ERROR.NO_PROGRAM);
    this.deleteSlot(slot);
    this.cache.set(slot, tile);
    this.cacheBytes += bytes;
    this.draw(surface.texture, tile, { x: 0, y: 0, width: rect.width, height: rect.height }, this.source(rect, surface));
    return true;
  }

  private paste(surfaceId: number, slot: number, points: { x: number; y: number }[]): boolean {
    if (!cacheSlotInRange(slot)) return this.refuse();
    const surface = this.surfaces.get(surfaceId);
    const tile = this.cache.get(slot);
    if (!surface) return this.refuse();
    // A slot the tab never held (an EVICT of it is a no-op too): nothing to paste.
    if (!tile) return true;
    const size = { x: 0, y: 0, width: tile.width, height: tile.height };
    if (!points.every((point) => this.placed(point, size, surface))) return this.refuse();
    for (const point of points) {
      this.draw(tile.texture, surface, { ...size, x: point.x, y: point.y }, FULL);
    }
    return true;
  }

  private deleteSlot(slot: number): void {
    const tile = this.cache.get(slot);
    if (!tile) return;
    this.cache.delete(slot);
    this.cacheBytes -= tile.width * tile.height * 4;
    this.dropTile(tile);
  }

  /** Whether `rect` placed at `point` stays inside `target`. */
  private placed(point: { x: number; y: number }, rect: WireRect, target: Surface): boolean {
    return point.x + rect.width <= target.width && point.y + rect.height <= target.height;
  }

  /** The area of `rect` inside the tile, as texture coordinates. */
  private source(rect: WireRect, tile: Tile): SourceRegion {
    return {
      u: rect.x / tile.width,
      v: rect.y / tile.height,
      su: rect.width / tile.width,
      sv: rect.height / tile.height,
    };
  }

  /** Draws `texture`'s `region` into `rect` of `target`. */
  private draw(texture: WebGLTexture | null, target: DrawTarget, rect: WireRect, region: SourceRegion): void {
    if (!texture || !this.program) return;
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, target.width, target.height);
    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(this.uniforms.u_source ?? null, 0);
    gl.uniform2f(this.uniforms.u_target ?? null, target.width, target.height);
    gl.uniform2f(this.uniforms.u_origin ?? null, rect.x, rect.y);
    gl.uniform2f(this.uniforms.u_size ?? null, rect.width, rect.height);
    gl.uniform2f(this.uniforms.u_uv ?? null, region.u, region.v);
    gl.uniform2f(this.uniforms.u_uvScale ?? null, region.su, region.sv);
    // A framebuffer's first row is its bottom one; the canvas shows its first row at the top.
    gl.uniform1f(this.uniforms.u_flip ?? null, target.framebuffer === null ? 1 : 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(this.position);
    gl.vertexAttribPointer(this.position, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** One presentation per animation frame: the desktop, then every mapped surface over it. */
  private queuePaint(): void {
    if (this.paintQueued || this.disposed || this.hidden) return;
    this.paintQueued = true;
    this.requestFrame(() => {
      this.paintQueued = false;
      this.present();
    });
  }

  /** The frames closed but not shown yet, reported as unshown: a newer frame replaced them. */
  private closePendingFrame(presented: boolean): void {
    const pending = this.pendingFrame;
    if (!pending) return;
    this.pendingFrame = null;
    this.emitAck({ ...pending, presented });
  }

  /**
   * P4: a frame closed, shown or not. While the decoders hold more than {@link ACK_DECODE_QUEUE}
   * pictures, the report waits here, which is what slows the server down; the frames are reported
   * in the order they were closed as the queue drains.
   */
  private emitAck(ack: FrameAck): void {
    this.heldAcks.push(ack);
    while (this.heldAcks.length > HELD_ACKS_MAX) {
      const oldest = this.heldAcks.shift();
      if (!oldest) break;
      this.onAck(oldest);
    }
    this.flushAcks();
  }

  private flushAcks(): void {
    while (this.heldAcks.length > 0 && this.decodeQueueSize() <= ACK_DECODE_QUEUE) {
      const ack = this.heldAcks.shift();
      if (ack) this.onAck(ack);
    }
  }

  /** The pictures waiting in every surface's decoder (P4: `decodeQueueSize`). */
  private decodeQueueSize(): number {
    let waiting = 0;
    for (const surface of this.surfaces.values()) {
      waiting += surface.decoder?.decodeQueueSize?.() ?? 0;
    }
    return waiting;
  }

  private present(): void {
    if (this.disposed || this.hidden || !this.program) return;
    const output = this.output;
    if (!output) return;
    const gl = this.gl;
    const canvas: DrawTarget = { framebuffer: null, width: output.width, height: output.height };
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, output.width, output.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.draw(output.texture, canvas, { x: 0, y: 0, width: output.width, height: output.height }, FULL);
    for (const surface of this.surfaces.values()) {
      const origin = surface.origin;
      if (!origin) continue;
      // A surface may reach past the output's right or bottom edge: it is clipped there.
      const width = Math.min(surface.width, output.width - origin.x);
      const height = Math.min(surface.height, output.height - origin.y);
      if (width <= 0 || height <= 0) continue;
      this.draw(surface.texture, canvas, { x: origin.x, y: origin.y, width, height }, {
        u: 0,
        v: 0,
        su: width / surface.width,
        sv: height / surface.height,
      });
    }
    this.onPresent();
    // The frames this presentation shows are closed, so the server is told (P4).
    this.closePendingFrame(true);
  }

  // --- resources ----------------------------------------------------------------------------

  /** A texture with a framebuffer of its own; null when the window cannot make one. */
  private createTile(width: number, height: number): Tile | null {
    const gl = this.gl;
    const texture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    if (!texture || !framebuffer) return null;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    return { texture, framebuffer, width, height };
  }

  /** Gives `tile` a new size, keeping its texture and framebuffer: a copy's scratch, reused. */
  private resizeTile(tile: Tile, width: number, height: number): Tile {
    if (tile.width === width && tile.height === height) return tile;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tile.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    tile.width = width;
    tile.height = height;
    return tile;
  }

  private dropTile(tile: Tile | null): void {
    if (!tile) return;
    this.gl.deleteFramebuffer(tile.framebuffer);
    this.gl.deleteTexture(tile.texture);
  }

  private createProgram(): WebGLProgram | null {
    const gl = this.gl;
    const vertex = this.compile(gl.VERTEX_SHADER, VERTEX_SHADER);
    const fragment = this.compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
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

  private compile(type: number, source: string): WebGLShader | null {
    const gl = this.gl;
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

  /** Reports a message the compositor cannot apply and refuses it (§9). */
  private refuse(kind: string = COMPOSITOR_ERROR.PROTOCOL): false {
    this.fail(kind);
    return false;
  }

  private fail(kind: string): void {
    this.onError({ kind });
  }
}

/**
 * A rectangle's pixels as WebGL takes them. The wire is BGRA whose fourth byte may be padding
 * (`frames.rs`; VNC's shadow framebuffer is BGRX) and WebGL has no BGRA upload format: red and blue
 * are swapped and the pixel made opaque in place, since the message is this compositor's alone once
 * it is handed over (V11b). The surfaces' decoded pictures are RGBA already and never come here.
 */
function opaqueRgba(buffer: ArrayBuffer, rect: WirePixelRect): Uint8Array {
  const pixels = new Uint8Array(buffer, rect.offset, rect.width * rect.height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    const blue = pixels[i];
    pixels[i] = pixels[i + 2];
    pixels[i + 2] = blue;
    pixels[i + 3] = 255;
  }
  return pixels;
}

/** Whether `data` carries an IDR slice (P3): the decoder may start, or resume, there. */
function hasAnIdr(data: Uint8Array): boolean {
  return annexBHasIdr(data);
}
