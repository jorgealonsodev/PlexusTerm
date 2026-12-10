/**
 * The Path A renderer (PRD P2, slice 11): the tab's side of the transport to its Worker. The
 * Worker gets one `init` with the pane's `OffscreenCanvas` and the codec, then one `frame` message
 * per desktop message; the Worker answers with the desktop's size, presentations and errors. A
 * window without a Worker or an `OffscreenCanvas` runs the same compositor on the main thread.
 */
import { describe, expect, it, vi } from "vitest";
import { createPathARenderer, WORKER_MESSAGE, type PathAWorkerLike } from "./pathARenderer";

/** A canvas that can be transferred to a Worker, and one that cannot. */
function transferableCanvas(offscreen: object | null = { offscreen: true }) {
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => null),
    transferControlToOffscreen: vi.fn(() => {
      if (!offscreen) throw new Error("InvalidStateError");
      return offscreen;
    }),
  };
  return canvas;
}

/** A main-thread canvas with a loose WebGL context. */
function glCanvas() {
  const canvas: { width: number; height: number; getContext: unknown } = { width: 0, height: 0, getContext: null };
  canvas.getContext = vi.fn((kind: string) => {
    if (kind !== "webgl" && kind !== "webgl2") return null;
    const gl: Record<string, unknown> = { canvas, getParameter: () => 8192 };
    return new Proxy(gl, {
      get: (object, key: string | symbol) => {
        if (typeof key !== "string") return undefined;
        if (key in object) return object[key];
        if (key.toUpperCase() === key) return 1;
        return () => (key.startsWith("get") ? true : {});
      },
    });
  });
  return canvas;
}

/** A Worker stand-in that records what the tab sends it. */
function fakeWorker() {
  const posted: { message: unknown; transfer?: Transferable[] }[] = [];
  let terminated = 0;
  const worker: PathAWorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage: (message, transfer) => posted.push({ message, transfer }),
    terminate: () => {
      terminated += 1;
    },
  };
  return {
    worker,
    posted,
    get terminated() {
      return terminated;
    },
    reply: (data: unknown) => worker.onmessage?.({ data }),
  };
}

const MESSAGE = (): ArrayBuffer => new ArrayBuffer(17);

describe("the Path A renderer (P2, slice 11)", () => {
  it("hands the Worker its OffscreenCanvas and the codec, then one message per frame", () => {
    const canvas = transferableCanvas();
    const fake = fakeWorker();
    const createWorker = vi.fn(() => fake.worker);
    const events = { onSize: vi.fn(), onPresent: vi.fn(), onError: vi.fn() };
    const renderer = createPathARenderer({
      canvas: canvas as unknown as HTMLCanvasElement,
      codec: "avc1.42E01E",
      events,
      createWorker,
    })!;
    expect(renderer).not.toBeNull();
    expect(createWorker).toHaveBeenCalledWith({ offscreen: true });
    expect(fake.posted[0]).toEqual({
      message: { type: WORKER_MESSAGE.INIT, canvas: { offscreen: true }, codec: "avc1.42E01E" },
      transfer: [{ offscreen: true }],
    });

    const message = MESSAGE();
    expect(renderer.handle(message)).toBe(true);
    expect(fake.posted[1]).toEqual({ message: { type: WORKER_MESSAGE.FRAME, message }, transfer: [message] });

    // What the Worker answers: the desktop's size, that it painted, and why it could not.
    fake.reply({ type: WORKER_MESSAGE.SIZE, width: 1920, height: 1080 });
    expect(renderer.size).toEqual({ width: 1920, height: 1080 });
    expect(events.onSize).toHaveBeenCalledWith(1920, 1080);
    fake.reply({ type: WORKER_MESSAGE.PRESENTED });
    expect(events.onPresent).toHaveBeenCalledTimes(1);
    fake.reply({ type: WORKER_MESSAGE.ERROR, kind: "decoder" });
    expect(events.onError).toHaveBeenCalledWith({ kind: "decoder" });
  });

  it("says so when the Worker fails to load or throws, instead of showing an empty desktop", () => {
    const fake = fakeWorker();
    const events = { onError: vi.fn() };
    createPathARenderer({
      canvas: transferableCanvas() as unknown as HTMLCanvasElement,
      codec: "avc1.42E01E",
      events,
      createWorker: () => fake.worker,
    });
    expect(fake.worker.onerror).toBeTypeOf("function");
    fake.worker.onerror?.(new Event("error"));
    expect(events.onError).toHaveBeenCalledWith({ kind: "noProgram" });
  });

  it("never throws on a reply it does not understand", () => {
    const fake = fakeWorker();
    const events = { onError: vi.fn(), onSize: vi.fn() };
    createPathARenderer({
      canvas: transferableCanvas() as unknown as HTMLCanvasElement,
      codec: "avc1.42E01E",
      events,
      createWorker: () => fake.worker,
    });
    for (const reply of [null, 7, "size", { type: "size", width: "640", height: 480 }, { type: "size", width: 0, height: 4 }]) {
      expect(() => fake.reply(reply)).not.toThrow();
    }
    expect(events.onSize).not.toHaveBeenCalled();
  });

  it("reports a message it cannot hand over instead of throwing, and stops once disposed", () => {
    const fake = fakeWorker();
    const events = { onError: vi.fn() };
    const renderer = createPathARenderer({
      canvas: transferableCanvas() as unknown as HTMLCanvasElement,
      codec: "avc1.42E01E",
      events,
      createWorker: () => fake.worker,
    })!;
    const message = MESSAGE();
    // A buffer already detached, or a worker that is gone: the post throws.
    const post = vi.spyOn(fake.worker, "postMessage").mockImplementation(() => {
      throw new Error("DataCloneError");
    });
    expect(renderer.handle(message)).toBe(false);
    expect(events.onError).toHaveBeenCalledWith({ kind: "protocol" });
    post.mockRestore();
    renderer.dispose();
    expect(fake.terminated).toBe(1);
    expect(renderer.handle(MESSAGE())).toBe(false);
  });

  it("runs the same compositor on the main thread when the canvas cannot be transferred", () => {
    const canvas = glCanvas();
    const createWorker = vi.fn(() => {
      throw new Error("a canvas without transferControlToOffscreen never gets a Worker");
    });
    const renderer = createPathARenderer({
      canvas: canvas as unknown as HTMLCanvasElement,
      codec: "avc1.42E01E",
      createWorker,
      // No animation frames outside a browser: the paint runs at once.
      requestFrame: (paint) => {
        paint();
        return 1;
      },
    });
    expect(renderer).not.toBeNull();
    expect(createWorker).not.toHaveBeenCalled();
    // A size message sizes the pane's own canvas: the compositor drew a desktop.
    const size = new ArrayBuffer(17);
    const view = new DataView(size);
    view.setUint8(0, 1);
    view.setUint16(13, 1280, true);
    view.setUint16(15, 720, true);
    expect(renderer!.handle(size)).toBe(true);
    expect(canvas.width).toBe(1280);
    expect(canvas.height).toBe(720);
    expect(renderer!.size).toEqual({ width: 1280, height: 720 });
    renderer!.dispose();
    expect(renderer!.handle(size)).toBe(false);
  });

  it("falls back to the main thread when the canvas was already transferred, and gives up without WebGL", () => {
    const canvas = transferableCanvas(null);
    const events = { onError: vi.fn() };
    const renderer = createPathARenderer({
      canvas: canvas as unknown as HTMLCanvasElement,
      codec: "avc1.42E01E",
      events,
      createWorker: () => fakeWorker().worker,
    });
    // The canvas cannot be transferred and has no WebGL: nothing can draw on either path here.
    expect(renderer).toBeNull();
    expect(events.onError).toHaveBeenCalledWith({ kind: "noProgram" });
  });

  it("draws on the main thread when no Worker can be made", () => {
    const canvas = glCanvas();
    const renderer = createPathARenderer({
      canvas: canvas as unknown as HTMLCanvasElement,
      codec: "avc1.42E01E",
      createWorker: () => null,
    });
    // The main-thread compositor is used instead: a window with WebGL still shows its desktop.
    expect(renderer).not.toBeNull();
  });

  it("is a compositor of its own when the window has no Worker at all", () => {
    vi.stubGlobal("Worker", undefined);
    try {
      const canvas = glCanvas();
      const renderer = createPathARenderer({ canvas: canvas as unknown as HTMLCanvasElement, codec: "avc1.42E01E" });
      expect(renderer).not.toBeNull();
      renderer!.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the Worker message names (slice 11)", () => {
  it("are stable", () => {
    expect(WORKER_MESSAGE).toEqual({
      INIT: "init",
      FRAME: "frame",
      VISIBILITY: "visibility",
      SIZE: "size",
      PRESENTED: "presented",
      DECODED: "decoded",
      ACK: "ack",
      ERROR: "error",
    });
  });
});

describe("the renderer's slice 12 controls (P4, P6)", () => {
  it("sends the pane's visibility to the Worker and its acknowledgements to the pane", () => {
    const fake = fakeWorker();
    const events = { onAck: vi.fn() };
    const renderer = createPathARenderer({
      canvas: transferableCanvas() as unknown as HTMLCanvasElement,
      codec: "avc1.42E01E",
      events,
      createWorker: () => fake.worker,
    })!;
    renderer.setHidden(true);
    renderer.setHidden(false);
    expect(fake.posted.slice(1)).toEqual([
      { message: { type: WORKER_MESSAGE.VISIBILITY, hidden: true }, transfer: undefined },
      { message: { type: WORKER_MESSAGE.VISIBILITY, hidden: false }, transfer: undefined },
    ]);
    fake.reply({ type: WORKER_MESSAGE.ACK, frame: 4, presented: false, ts: 9n });
    expect(events.onAck).toHaveBeenCalledWith({ frame: 4, ts: 9n, presented: false });
    // A reply without a frame id is not an acknowledgement (an older Worker's message).
    fake.reply({ type: WORKER_MESSAGE.ACK });
    expect(events.onAck).toHaveBeenCalledTimes(1);
    renderer.dispose();
    renderer.setHidden(true);
    renderer.handle(MESSAGE());
    expect(fake.posted).toHaveLength(3);
  });
});
