/**
 * The tab's end of Path A (PRD P2, slice 11): a dedicated Worker owns the pane's
 * `OffscreenCanvas` and the compositor, so H.264 decoding and compositing never touch the main
 * thread, which only forwards the session's messages.
 *
 * A window without `OffscreenCanvas`/`Worker` (or whose canvas was already transferred) runs the
 * same compositor on the main thread, so Path A still works where the browser only lacks the
 * offscreen canvas.
 */
import { PathACompositor, type CompositorError, type CompositorOptions, type FrameAck } from "./pathACompositor";
import type { DecoderFactory } from "./h264Decoder";
import type { GL, RequestFrame } from "./surfaceUploader";

/** The messages the tab and its Worker exchange (no frame content ever leaves them). */
export const WORKER_MESSAGE = {
  /** tab → Worker: the transferred canvas and the codec to decode with. */
  INIT: "init",
  /** tab → Worker: one desktop message (`frames.rs`). */
  FRAME: "frame",
  /** tab → Worker: the pane is hidden, or shown again (P6). */
  VISIBILITY: "visibility",
  /** Worker → tab: the desktop's size, for the pointer. */
  SIZE: "size",
  /** Worker → tab: a desktop frame is on the canvas. */
  PRESENTED: "presented",
  /** Worker → tab: how long a decoded chunk took (R13's decode time, in milliseconds). */
  DECODED: "decoded",
  /** Worker → tab: a frame was closed, shown or not (P4). */
  ACK: "ack",
  /** Worker → tab: why the Worker cannot draw (the session or the pane acts on it). */
  ERROR: "error",
} as const;

/** The part of a `Worker` the renderer uses; a test supplies its own. */
export interface PathAWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  /** A Worker that could not load or threw while running: nothing will ever be drawn. */
  onerror?: ((event: unknown) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
}

/** What the pane needs of a renderer: the desktop's size, its messages, and its end. */
export interface DesktopRenderer {
  readonly size: { width: number; height: number };
  /**
   * Hands one message over. False when it could not be handed over (the renderer is disposed, or
   * the Worker is gone); a message the compositor refuses is reported through `onError`.
   */
  handle(message: ArrayBuffer): boolean;
  /** The pane is hidden, or shown again: painting stops and restarts, acknowledgements go on. */
  setHidden(hidden: boolean): void;
  dispose(): void;
}

export interface RendererEvents {
  onSize?(width: number, height: number): void;
  onPresent?(): void;
  onError?(error: CompositorError): void;
  /** A frame was closed: presented, or replaced before it was shown (P4). */
  onAck?(ack: FrameAck): void;
  /** How long a decoded chunk took (R13's decode time), in milliseconds. */
  onDecoded?(milliseconds: number): void;
}

export interface PathARendererOptions {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  /** The AVC codec the capability probe accepted (§8.1). */
  codec: string;
  events?: RendererEvents;
  /** Builds the Worker; a test supplies a stand-in. */
  createWorker?: (canvas: OffscreenCanvas) => PathAWorkerLike | null;
  /** The main-thread fallback's decoder and paint scheduling. */
  decoder?: DecoderFactory;
  requestFrame?: RequestFrame;
}

/** A canvas that can hand out an `OffscreenCanvas`. */
interface TransferableCanvas {
  transferControlToOffscreen(): OffscreenCanvas;
}

function isTransferable(canvas: HTMLCanvasElement | OffscreenCanvas): canvas is OffscreenCanvas & TransferableCanvas {
  return typeof (canvas as Partial<TransferableCanvas>).transferControlToOffscreen === "function";
}

/** The Worker of this app, bundled by Vite next to this module. */
function defaultWorker(): PathAWorkerLike | null {
  if (typeof Worker === "undefined") return null;
  try {
    const worker = new Worker(new URL("./rdpWorker.ts", import.meta.url), { type: "module" });
    return worker as unknown as PathAWorkerLike;
  } catch {
    return null;
  }
}

/** Reads a reply of the Worker; null when it is not one this version sends. */
function readReply(
  data: unknown,
): {
  type: string;
  width?: number;
  height?: number;
  kind?: string;
  frame?: number;
  presented?: boolean;
  ts?: bigint;
  milliseconds?: number;
} | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as Record<string, unknown>;
  if (typeof message.type !== "string") return null;
  return {
    type: message.type,
    ...(typeof message.width === "number" ? { width: message.width } : {}),
    ...(typeof message.height === "number" ? { height: message.height } : {}),
    ...(typeof message.kind === "string" ? { kind: message.kind } : {}),
    ...(typeof message.frame === "number" ? { frame: message.frame } : {}),
    ...(typeof message.presented === "boolean" ? { presented: message.presented } : {}),
    ...(typeof message.ts === "bigint" ? { ts: message.ts } : {}),
    ...(typeof message.milliseconds === "number" ? { milliseconds: message.milliseconds } : {}),
  };
}

/** A WebGL context of the pane's own canvas, for the window that cannot use a Worker. */
function mainThreadGl(canvas: HTMLCanvasElement | OffscreenCanvas): GL | null {
  try {
    const context = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    return (context as GL | null) ?? null;
  } catch {
    return null;
  }
}

/**
 * The renderer of one Path A session: a Worker when this window has one and the canvas can be
 * transferred, the same compositor on the main thread otherwise. Null when nothing can draw at
 * all (no Worker and no WebGL): the pane says so (R3-003).
 */
export function createPathARenderer(options: PathARendererOptions): DesktopRenderer | null {
  const events = options.events ?? {};
  const createWorker = options.createWorker ?? defaultWorker;
  let canvas = options.canvas;
  if (isTransferable(canvas)) {
    try {
      const offscreen = canvas.transferControlToOffscreen();
      const worker = createWorker(offscreen);
      if (worker) {
        return workerRenderer(worker, offscreen, options.codec, events);
      }
    } catch {
      // The canvas was transferred already, or the Worker could not be made: draw here instead.
    }
  }
  const gl = mainThreadGl(canvas);
  if (!gl) {
    events.onError?.({ kind: "noProgram" });
    return null;
  }
  return compositorRenderer(gl, options, events);
}

/** The renderer that forwards every message to the session's Worker. */
function workerRenderer(
  worker: PathAWorkerLike,
  canvas: OffscreenCanvas,
  codec: string,
  events: RendererEvents,
): DesktopRenderer {
  let size = { width: 0, height: 0 };
  let disposed = false;
  try {
    worker.postMessage({ type: WORKER_MESSAGE.INIT, canvas, codec }, [canvas]);
  } catch {
    // An init that cannot be sent leaves a Worker that will never draw: the pane falls back.
    events.onError?.({ kind: "noProgram" });
  }
  if ("onerror" in worker) {
    // A Worker that fails to load (no module workers, a refused script) never answers: the pane
    // says it cannot draw here instead of showing an empty desktop (R3-003).
    worker.onerror = () => events.onError?.({ kind: "noProgram" });
  }
  worker.onmessage = ({ data }) => {
    const reply = readReply(data);
    if (!reply || disposed) return;
    if (reply.type === WORKER_MESSAGE.SIZE) {
      const width = reply.width ?? 0;
      const height = reply.height ?? 0;
      if (width < 1 || height < 1) return;
      size = { width, height };
      events.onSize?.(width, height);
      return;
    }
    if (reply.type === WORKER_MESSAGE.PRESENTED) {
      events.onPresent?.();
      return;
    }
    if (reply.type === WORKER_MESSAGE.DECODED && typeof reply.milliseconds === "number") {
      events.onDecoded?.(reply.milliseconds);
      return;
    }
    if (reply.type === WORKER_MESSAGE.ACK && typeof reply.frame === "number") {
      events.onAck?.({
        frame: reply.frame,
        ts: reply.ts ?? 0n,
        presented: reply.presented === true,
      });
      return;
    }
    if (reply.type === WORKER_MESSAGE.ERROR) {
      events.onError?.({ kind: reply.kind ?? "protocol" });
    }
  };
  return {
    get size() {
      return size;
    },
    handle(message: ArrayBuffer): boolean {
      if (disposed) return false;
      try {
        worker.postMessage({ type: WORKER_MESSAGE.FRAME, message }, [message]);
        return true;
      } catch {
        // A detached buffer or a Worker that is gone: the session ends with an error (§9).
        events.onError?.({ kind: "protocol" });
        return false;
      }
    },
    setHidden(hidden: boolean): void {
      if (disposed) return;
      try {
        worker.postMessage({ type: WORKER_MESSAGE.VISIBILITY, hidden });
      } catch {
        // A Worker that is gone draws nothing; the session ends with the socket.
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      worker.onmessage = null;
      if ("onerror" in worker) worker.onerror = null;
      try {
        worker.terminate();
      } catch {
        // Already gone.
      }
    },
  };
}

/** The renderer that composites on this thread, with the same compositor the Worker uses. */
function compositorRenderer(gl: GL, options: PathARendererOptions, events: RendererEvents): DesktopRenderer {
  const compositorOptions: CompositorOptions = {
    codec: options.codec,
    ...(options.decoder ? { decoder: options.decoder } : {}),
    ...(options.requestFrame ? { requestFrame: options.requestFrame } : {}),
    ...(events.onError ? { onError: events.onError } : {}),
    ...(events.onPresent ? { onPresent: events.onPresent } : {}),
    ...(events.onSize ? { onSize: events.onSize } : {}),
    ...(events.onAck ? { onAck: events.onAck } : {}),
  };
  const compositor = new PathACompositor(gl, compositorOptions);
  return {
    get size() {
      return compositor.size;
    },
    handle: (message) => compositor.handle(message),
    setHidden: (hidden) => compositor.setHidden(hidden),
    dispose: () => compositor.dispose(),
  };
}
