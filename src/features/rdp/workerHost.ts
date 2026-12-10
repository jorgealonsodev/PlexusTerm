/**
 * The Path A Worker's logic (PRD P2, slice 11), kept out of `rdpWorker.ts` so it can be tested:
 * the tab sends one `init` with its `OffscreenCanvas` and the codec, then one `frame` per desktop
 * message; this applies them with the compositor and answers with the desktop's size, its
 * presentations and any error.
 */
import { PathACompositor, type CompositorOptions } from "./pathACompositor";
import { WORKER_MESSAGE } from "./pathARenderer";
import type { GL } from "./surfaceUploader";

/** What the Worker builds; a test supplies a stand-in. */
export interface WorkerCompositor {
  handle(buffer: ArrayBuffer): boolean;
  setHidden(hidden: boolean): void;
  dispose(): void;
}

export interface WorkerEnvironment {
  /** Reads a WebGL context off the transferred canvas. */
  getContext?: (canvas: OffscreenCanvas) => GL | null;
  createCompositor?: (gl: GL, options: CompositorOptions) => WorkerCompositor;
}

export interface VideoWorkerHost {
  /** Handles one message the tab posted. */
  onMessage(data: unknown): void;
  /** Frees the compositor; the Worker is being closed. */
  dispose(): void;
}

/** The canvas of an `init` message, or null when it is not one. */
function readInit(data: unknown): { canvas: OffscreenCanvas; codec: string } | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as Record<string, unknown>;
  if (message.type !== WORKER_MESSAGE.INIT) return null;
  const canvas = message.canvas;
  const codec = message.codec;
  if (typeof canvas !== "object" || canvas === null || typeof codec !== "string") return null;
  return { canvas: canvas as OffscreenCanvas, codec };
}

/** The WebGL context of the transferred canvas. */
function defaultContext(canvas: OffscreenCanvas): GL | null {
  const offscreen = canvas as unknown as {
    getContext(kind: string): unknown;
  };
  const context = offscreen.getContext("webgl2") ?? offscreen.getContext("webgl");
  return (context as GL | null) ?? null;
}

/**
 * The Worker's message loop. Everything it is given is checked: an `init` that is not one, a
 * frame that is not binary, or a canvas without WebGL ends in an `error` message the tab can act
 * on, never in a throw (PRD §9).
 */
export function createVideoWorker(
  post: (message: unknown) => void,
  environment: WorkerEnvironment = {},
): VideoWorkerHost {
  const getContext = environment.getContext ?? defaultContext;
  const createCompositor =
    environment.createCompositor ??
    ((gl: GL, options: CompositorOptions): WorkerCompositor => new PathACompositor(gl, options));
  let compositor: WorkerCompositor | null = null;

  const fail = (kind: string) => post({ type: WORKER_MESSAGE.ERROR, kind });

  return {
    onMessage(data: unknown): void {
      if (typeof data !== "object" || data === null) return;
      const type = (data as { type?: unknown }).type;
      if (type === WORKER_MESSAGE.INIT) {
        const init = readInit(data);
        if (!init) return;
        compositor?.dispose();
        compositor = null;
        const gl = getContext(init.canvas);
        if (!gl) {
          fail("noProgram");
          return;
        }
        compositor = createCompositor(gl, {
          codec: init.codec,
          onSize: (width, height) => post({ type: WORKER_MESSAGE.SIZE, width, height }),
          onPresent: () => post({ type: WORKER_MESSAGE.PRESENTED }),
          onDecodeTime: (milliseconds) => post({ type: WORKER_MESSAGE.DECODED, milliseconds }),
          onError: (error) => post({ type: WORKER_MESSAGE.ERROR, ...error }),
          onAck: (ack) =>
            post({
              type: WORKER_MESSAGE.ACK,
              frame: ack.frame,
              presented: ack.presented,
              ts: ack.ts,
            }),
        });
        return;
      }
      if (type === WORKER_MESSAGE.VISIBILITY) {
        const hidden = (data as { hidden?: unknown }).hidden;
        if (typeof hidden !== "boolean") return;
        compositor?.setHidden(hidden);
        return;
      }
      if (type !== WORKER_MESSAGE.FRAME) return;
      const message = (data as { message?: unknown }).message;
      if (!compositor) return;
      if (!(message instanceof ArrayBuffer)) {
        fail("protocol");
        return;
      }
      compositor.handle(message);
    },
    dispose(): void {
      compositor?.dispose();
      compositor = null;
    },
  };
}
