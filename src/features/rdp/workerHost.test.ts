/**
 * The Worker's side of Path A (PRD P2, slice 11): it owns the `OffscreenCanvas`, builds the WebGL
 * compositor on it and applies every desktop message the tab forwards, answering with the
 * desktop's size, presentations and errors.
 */
import { describe, expect, it, vi } from "vitest";
import { createVideoWorker } from "./workerHost";
import { WORKER_MESSAGE } from "./pathARenderer";
import type { CompositorOptions } from "./pathACompositor";
import type { GL } from "./surfaceUploader";

/** A compositor stand-in: records the messages it got and the events it reports. */
function fakeCompositor() {
  const handled: ArrayBuffer[] = [];
  const hidden: boolean[] = [];
  let disposed = 0;
  let options: CompositorOptions = {};
  return {
    get handled() {
      return handled;
    },
    get hidden() {
      return hidden;
    },
    get disposed() {
      return disposed;
    },
    get options() {
      return options;
    },
    create: (_gl: GL, given: CompositorOptions) => {
      options = given;
      return {
        handle: (buffer: ArrayBuffer) => {
          handled.push(buffer);
          return true;
        },
        setHidden: (value: boolean) => {
          hidden.push(value);
        },
        dispose: () => {
          disposed += 1;
        },
      };
    },
  };
}

function canvasWith(gl: unknown) {
  return { width: 0, height: 0, getContext: vi.fn(() => gl) } as unknown as OffscreenCanvas;
}

function setup({ withGl = true } = {}) {
  const posted: unknown[] = [];
  const compositor = fakeCompositor();
  const host = createVideoWorker((message) => posted.push(message), {
    getContext: () => (withGl ? ({ gl: true } as unknown as GL) : null),
    createCompositor: compositor.create,
  });
  const init = (codec = "avc1.42E01E") =>
    host.onMessage({ type: WORKER_MESSAGE.INIT, canvas: canvasWith({ gl: true }), codec });
  return { posted, compositor, host, init };
}

describe("the Path A Worker (P2, slice 11)", () => {
  it("builds the compositor on the canvas it was given and applies every frame", () => {
    const { compositor, host, init, posted } = setup();
    init();
    const message = new ArrayBuffer(17);
    host.onMessage({ type: WORKER_MESSAGE.FRAME, message });
    expect(compositor.handled).toEqual([message]);
    expect(compositor.options.codec).toBe("avc1.42E01E");
    // The compositor's events reach the tab: the size, a presentation and an error.
    compositor.options.onSize?.(1280, 720);
    compositor.options.onPresent?.();
    compositor.options.onError?.({ kind: "decoder" });
    expect(posted).toEqual([
      { type: WORKER_MESSAGE.SIZE, width: 1280, height: 720 },
      { type: WORKER_MESSAGE.PRESENTED },
      { type: WORKER_MESSAGE.ERROR, kind: "decoder" },
    ]);
  });

  it("says so when the canvas has no WebGL, and ignores the frames that follow", () => {
    const { host, posted, compositor } = setup({ withGl: false });
    host.onMessage({ type: WORKER_MESSAGE.INIT, canvas: canvasWith(null), codec: "avc1.42E01E" });
    expect(posted).toEqual([{ type: WORKER_MESSAGE.ERROR, kind: "noProgram" }]);
    expect(() => host.onMessage({ type: WORKER_MESSAGE.FRAME, message: new ArrayBuffer(4) })).not.toThrow();
    expect(compositor.handled).toEqual([]);
  });

  it("ignores anything it does not understand, and refuses a frame that is not binary", () => {
    const { host, posted, compositor } = setup();
    host.onMessage({ type: WORKER_MESSAGE.FRAME, message: new ArrayBuffer(4) });
    expect(compositor.handled).toEqual([]);
    for (const data of [null, "frame", 4, { type: "unknown" }, { type: WORKER_MESSAGE.INIT }]) {
      expect(() => host.onMessage(data)).not.toThrow();
    }
    expect(posted).toEqual([]);
    host.onMessage({ type: WORKER_MESSAGE.INIT, canvas: canvasWith({ gl: true }), codec: "avc1.4D401E" });
    host.onMessage({ type: WORKER_MESSAGE.FRAME, message: "not binary" });
    expect(compositor.handled).toEqual([]);
    expect(posted).toEqual([{ type: WORKER_MESSAGE.ERROR, kind: "protocol" }]);
  });

  it("replaces a compositor on a second init and frees it when disposed", () => {
    const { compositor, host, init } = setup();
    init();
    init("avc1.640028");
    expect(compositor.disposed).toBe(1);
    expect(compositor.options.codec).toBe("avc1.640028");
    host.dispose();
    expect(compositor.disposed).toBe(2);
    host.onMessage({ type: WORKER_MESSAGE.FRAME, message: new ArrayBuffer(4) });
    expect(compositor.handled).toEqual([]);
  });
});

describe("the Worker's slice 12 controls (P4, P6)", () => {
  it("forwards the pane's visibility to the compositor and its acknowledgements to the tab", () => {
    const { compositor, host, init, posted } = setup();
    init();
    host.onMessage({ type: WORKER_MESSAGE.VISIBILITY, hidden: true });
    host.onMessage({ type: WORKER_MESSAGE.VISIBILITY, hidden: false });
    // Anything else is not a visibility message: nothing is told to the compositor.
    host.onMessage({ type: WORKER_MESSAGE.VISIBILITY, hidden: "yes" });
    host.onMessage({ type: WORKER_MESSAGE.VISIBILITY });
    expect(compositor.hidden).toEqual([true, false]);
    compositor.options.onAck?.({ frame: 9, ts: 42n, presented: true });
    expect(posted).toEqual([{ type: WORKER_MESSAGE.ACK, frame: 9, presented: true, ts: 42n }]);
  });

  it("ignores a visibility message before the compositor exists", () => {
    const { host, compositor } = setup();
    host.onMessage({ type: WORKER_MESSAGE.VISIBILITY, hidden: true });
    expect(compositor.hidden).toEqual([]);
  });
});
