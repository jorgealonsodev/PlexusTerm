// @vitest-environment jsdom
/**
 * V11b (R9a): the VNC pane decodes Open H.264 with RDP's WebCodecs Path A compositor.
 *
 * - `h264: true` is asked of `vnc_connect` only when this window can decode H.264 with WebCodecs
 *   and WebGL (`videoPath.ts`'s one decision) and this tab never fell back.
 * - With it, the whole stream goes to the Path A renderer (the shadow framebuffer's `KIND_RECTS`
 *   under the surfaces), the server's cursor stays the pane's; without it, the 2D canvas is
 *   unchanged.
 * - A decoder error, or a session that ends with stage `h264`, reconnects once without the flag,
 *   remembers it for the tab and says so; it never loops.
 * - Nothing but the messages VNC's socket understands is sent on it: no frame acknowledgements.
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { VncTarget } from "../sessions/types";
import type { PathARendererOptions } from "../rdp/pathARenderer";
import { VncView } from "./VncView";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
const listeners = vi.hoisted(() => ({ handlers: [] as ((event: { payload: unknown }) => void)[] }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.handlers.push(handler);
    return () => {};
  }),
}));
const sockets = vi.hoisted(() => ({
  opened: [] as {
    onFrame: (message: ArrayBuffer) => void;
    onClose?: () => void;
    sent: ArrayBuffer[];
    closed: boolean;
  }[],
}));
vi.mock("../rdp/frameTransport", () => ({
  openVideo: (_ticket: unknown, handlers: { onFrame: (message: ArrayBuffer) => void; onClose?: () => void }) => {
    const socket = { onFrame: handlers.onFrame, onClose: handlers.onClose, sent: [] as ArrayBuffer[], closed: false };
    sockets.opened.push(socket);
    return {
      send: (message: ArrayBuffer) => socket.sent.push(message),
      close: () => {
        socket.closed = true;
      },
    };
  },
}));
/** What this window can decode: Path A with a codec, or Path B. */
const capability = vi.hoisted(() => ({ value: { path: "pathB", codec: null } as { path: string; codec: string | null } }));
vi.mock("../rdp/videoPath", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../rdp/videoPath")>();
  return { ...actual, videoCapability: vi.fn(async () => capability.value) };
});
/** Every Path A renderer the pane made, with the messages it was handed. */
const renderers = vi.hoisted(() => ({
  made: [] as { options: unknown; handled: number[]; hidden: boolean[]; disposed: boolean }[],
}));
vi.mock("../rdp/pathARenderer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../rdp/pathARenderer")>();
  return {
    ...actual,
    createPathARenderer: vi.fn((options: unknown) => {
      const made = { options, handled: [] as number[], hidden: [] as boolean[], disposed: false };
      renderers.made.push(made);
      return {
        size: { width: 0, height: 0 },
        handle: (message: ArrayBuffer) => {
          made.handled.push(new DataView(message).getUint8(0));
          return true;
        },
        setHidden: (hidden: boolean) => made.hidden.push(hidden),
        dispose: () => {
          made.disposed = true;
        },
      };
    }),
  };
});

import { rememberPathAFallback, resetVideoPath } from "../rdp/videoPath";

const TICKET = { port: 41234, token: "ab".repeat(32) };
const PATH_A = { path: "pathA", codec: "avc1.42E01F" };
const PATH_B = { path: "pathB", codec: null };

const target: VncTarget = {
  type: "vnc",
  host: "10.0.0.5",
  port: 5901,
  mode: "embedded",
  security: "auto",
  quality: "auto",
  viewOnly: false,
  sharedSession: true,
  clipboard: true,
  scaling: "fit",
};

function fakeContext() {
  return {
    putImageData: vi.fn(),
    clearRect: vi.fn(),
    createImageData: vi.fn((width: number, height: number) => ({
      width,
      height,
      data: new Uint8ClampedArray(width * height * 4),
    })),
    drawImage: vi.fn(),
  };
}

function header(kind: number, length: number): { buffer: ArrayBuffer; view: DataView } {
  const buffer = new ArrayBuffer(13 + length);
  const view = new DataView(buffer);
  view.setUint8(0, kind);
  return { buffer, view };
}

function sizeMessage(width: number, height: number): ArrayBuffer {
  const { buffer, view } = header(1, 4);
  view.setUint16(13, width, true);
  view.setUint16(15, height, true);
  return buffer;
}

function rectMessage(x: number, y: number): ArrayBuffer {
  const { buffer, view } = header(2, 4 + 8 + 4);
  view.setUint32(13, 1, true);
  view.setUint16(17, x, true);
  view.setUint16(19, y, true);
  view.setUint16(21, 1, true);
  view.setUint16(23, 1, true);
  return buffer;
}

/** A surface's CREATE (op 2) at `width` × `height`. */
function createMessage(surface: number, width: number, height: number): ArrayBuffer {
  const { buffer, view } = header(5, 5);
  view.setUint32(1, surface, true);
  view.setUint8(13, 2);
  view.setUint16(14, width, true);
  view.setUint16(16, height, true);
  return buffer;
}

function cursorMessage(width: number, height: number): ArrayBuffer {
  const { buffer, view } = header(7, 8 + width * height * 4);
  view.setUint16(13, width, true);
  view.setUint16(15, height, true);
  return buffer;
}

let context: ReturnType<typeof fakeContext>;
beforeEach(() => {
  capability.value = PATH_B;
  context = fakeContext();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => context as unknown as RenderingContext,
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(() => "data:image/png;base64,CURSOR");
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "vnc_connect") return { id: "vnc:tab-1", video: TICKET };
    return null;
  });
});

afterEach(() => {
  cleanup();
  sockets.opened.length = 0;
  listeners.handlers.length = 0;
  renderers.made.length = 0;
  resetVideoPath();
  vi.restoreAllMocks();
  vi.mocked(invoke).mockReset();
});

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const connectRequests = () =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([cmd]) => cmd === "vnc_connect")
    .map(([, args]) => (args as { request: Record<string, unknown> }).request);
const closeCalls = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "vnc_close");
const rendererEvents = (index = 0) =>
  (renderers.made[index].options as PathARendererOptions).events as NonNullable<PathARendererOptions["events"]>;
const endSession = (error: unknown) =>
  act(() => {
    for (const handler of listeners.handlers) handler({ payload: { id: "vnc:tab-1", kind: "failed", error } });
  });

describe("the H.264 flag (R9a)", () => {
  it("asks for H.264 only when this window decodes it with WebCodecs and WebGL", async () => {
    capability.value = PATH_A;
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(connectRequests()).toEqual([{ id: "vnc:tab-1", target, h264: true }]);
  });

  it("does not send the flag at all when the window cannot decode H.264", async () => {
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(connectRequests()).toEqual([{ id: "vnc:tab-1", target }]);
    expect(renderers.made).toHaveLength(0);
  });

  it("never asks again in a tab that already fell back", async () => {
    capability.value = PATH_A;
    rememberPathAFallback("tab-1");
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(connectRequests()).toEqual([{ id: "vnc:tab-1", target }]);
    expect(renderers.made).toHaveLength(0);
  });
});

describe("rendering with the flag (Path A)", () => {
  it("hands the whole stream to the Path A renderer, never the 2D canvas", async () => {
    capability.value = PATH_A;
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(renderers.made).toHaveLength(1);
    expect((renderers.made[0].options as PathARendererOptions).codec).toBe("avc1.42E01F");
    act(() => {
      sockets.opened[0].onFrame(sizeMessage(100, 50));
      sockets.opened[0].onFrame(rectMessage(1, 2));
      sockets.opened[0].onFrame(createMessage(1, 16, 16));
    });
    expect(renderers.made[0].handled).toEqual([1, 2, 5]);
    expect(context.putImageData).not.toHaveBeenCalled();
    // The desktop is shown once its size arrived.
    expect((screen.getByLabelText("VNC remote desktop") as HTMLCanvasElement).hidden).toBe(false);
  });

  it("keeps drawing the server's cursor itself", async () => {
    capability.value = PATH_A;
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    act(() => {
      sockets.opened[0].onFrame(sizeMessage(100, 50));
      sockets.opened[0].onFrame(cursorMessage(2, 2));
    });
    expect(renderers.made[0].handled).toEqual([1]);
    const canvas = screen.getByLabelText("VNC remote desktop") as HTMLCanvasElement;
    expect(canvas.style.cursor).toContain("CURSOR");
  });

  it("sends no frame acknowledgement or other unknown control on the VNC socket", async () => {
    capability.value = PATH_A;
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    act(() => {
      sockets.opened[0].onFrame(sizeMessage(100, 50));
      rendererEvents().onAck?.({ frame: 1, ts: 5n, presented: true });
      rendererEvents().onPresent?.();
    });
    const kinds = sockets.opened[0].sent.map((message) => new DataView(message).getUint8(0));
    // Input, resize, visibility and focus are what `rdp/input.rs` reads for VNC; 3 is RDP's ack.
    expect(kinds.every((kind) => [1, 2, 4, 5].includes(kind))).toBe(true);
    expect(kinds).not.toContain(3);
  });

  it("keeps today's 2D canvas without the flag", async () => {
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    act(() => {
      sockets.opened[0].onFrame(sizeMessage(100, 50));
      sockets.opened[0].onFrame(rectMessage(1, 2));
    });
    expect(renderers.made).toHaveLength(0);
    expect(context.putImageData).toHaveBeenCalledTimes(1);
  });
});

describe("falling back without H.264 (R9a)", () => {
  it("reconnects once without the flag on a decoder error, says so, and remembers it", async () => {
    capability.value = PATH_A;
    const view = render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    act(() => rendererEvents().onError?.({ kind: "decoder" }));
    await settle();
    expect(closeCalls()).toEqual([["vnc_close", { id: "vnc:tab-1" }]]);
    expect(connectRequests()).toEqual([
      { id: "vnc:tab-1", target, h264: true },
      { id: "vnc:tab-1", target },
    ]);
    expect(screen.getByText(/reconnected without H\.264/)).toBeTruthy();
    // The new session paints on the 2D canvas.
    act(() => {
      sockets.opened[1].onFrame(sizeMessage(100, 50));
      sockets.opened[1].onFrame(rectMessage(0, 0));
    });
    expect(context.putImageData).toHaveBeenCalledTimes(1);
    // A second error of the old renderer does nothing: it never loops.
    act(() => rendererEvents().onError?.({ kind: "decoder" }));
    await settle();
    expect(connectRequests()).toHaveLength(2);
    // The tab never asks again, even for a new pane of the same tab.
    view.unmount();
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(connectRequests()[2]).toEqual({ id: "vnc:tab-1", target });
  });

  it("reconnects once without the flag when the session ends with stage h264, and never loops", async () => {
    capability.value = PATH_A;
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    await endSession({ kind: "protocol", stage: "h264" });
    await settle();
    expect(connectRequests()).toEqual([
      { id: "vnc:tab-1", target, h264: true },
      { id: "vnc:tab-1", target },
    ]);
    expect(screen.getByText(/reconnected without H\.264/)).toBeTruthy();
    // The same end again, without H.264 now, is an ordinary error: no third attempt.
    await endSession({ kind: "protocol", stage: "h264" });
    await settle();
    expect(connectRequests()).toHaveLength(2);
    expect(document.querySelector("[data-vnc-state]")?.getAttribute("data-vnc-state")).toBe("error");
  });

  it("does not fall back on another protocol failure", async () => {
    capability.value = PATH_A;
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    await endSession({ kind: "protocol", stage: "size" });
    await settle();
    expect(connectRequests()).toHaveLength(1);
    expect(screen.queryByText(/reconnected without H\.264/)).toBeNull();
  });
});
