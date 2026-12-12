// @vitest-environment jsdom
/**
 * The embedded VNC pane (V4b, S20d): it connects when the tab is first shown (R4), asks for a
 * password the server needs (R6), explains the clear-text refusal (§9, R5b), paints `KIND_SIZE` and
 * `KIND_RECTS` on a 2D canvas, shows the server's cursor (R8), sends pointer and keyboard input
 * through the shared input queue (R11) -- Unicode for characters the US table cannot type -- and
 * nothing in a view-only session (R13), no longer carries a "Preview" label (V10), sends the Send keys sequences
 * (R14b), and closes its session when the tab goes away.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { VncTarget } from "../sessions/types";
import type { ComponentProps } from "react";
import { VncView } from "./VncView";
import { SEND_KEYS, SEND_RESULT, sendVncKeys } from "./vncKeys";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
/** The event handlers the pane registers: a test ends a session through them. */
const listeners = vi.hoisted(() => ({ handlers: [] as ((event: { payload: unknown }) => void)[] }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.handlers.push(handler);
    return () => {};
  }),
}));
/** Every video socket the pane opened: its ticket, its handlers, what the pane sent. */
const sockets = vi.hoisted(() => ({
  opened: [] as {
    ticket: unknown;
    onFrame: (message: ArrayBuffer) => void;
    onClose?: () => void;
    sent: ArrayBuffer[];
    closed: boolean;
  }[],
}));
vi.mock("../rdp/frameTransport", () => ({
  openVideo: (ticket: unknown, handlers: { onFrame: (message: ArrayBuffer) => void; onClose?: () => void }) => {
    const socket = { ticket, onFrame: handlers.onFrame, onClose: handlers.onClose, sent: [] as ArrayBuffer[], closed: false };
    sockets.opened.push(socket);
    return {
      send: (message: ArrayBuffer) => socket.sent.push(message),
      close: () => {
        socket.closed = true;
      },
    };
  },
}));

const TICKET = { port: 41234, token: "ab".repeat(32) };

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

/** A 2D context recording what is drawn. */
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

/** One 1×1 rectangle at (x, y) of BGRA `pixel`. */
function rectMessage(x: number, y: number, pixel: [number, number, number, number]): ArrayBuffer {
  const { buffer, view } = header(2, 4 + 8 + 4);
  view.setUint32(13, 1, true);
  view.setUint16(17, x, true);
  view.setUint16(19, y, true);
  view.setUint16(21, 1, true);
  view.setUint16(23, 1, true);
  pixel.forEach((byte, i) => view.setUint8(25 + i, byte));
  return buffer;
}

function cursorMessage(width: number, height: number, hotX: number, hotY: number): ArrayBuffer {
  const { buffer, view } = header(7, 8 + width * height * 4);
  view.setUint16(13, width, true);
  view.setUint16(15, height, true);
  view.setUint16(17, hotX, true);
  view.setUint16(19, hotY, true);
  return buffer;
}

/** The input events of every input batch the pane sent: [kind, flags, a, b, c]. */
function inputEvents(sent: ArrayBuffer[]): number[][] {
  const events: number[][] = [];
  for (const message of sent) {
    const view = new DataView(message);
    if (view.getUint8(0) !== 1) continue;
    const count = view.getUint16(1, true);
    for (let i = 0; i < count; i += 1) {
      const at = 3 + i * 8;
      events.push([
        view.getUint8(at),
        view.getUint8(at + 1),
        view.getUint16(at + 2, true),
        view.getUint16(at + 4, true),
        view.getInt16(at + 6, true),
      ]);
    }
  }
  return events;
}

let context: ReturnType<typeof fakeContext>;
beforeEach(() => {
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
  vi.restoreAllMocks();
  vi.mocked(invoke).mockReset();
});

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const connectCalls = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "vnc_connect");

/** Renders a connected pane whose desktop is 100×50, with the canvas laid out at that size. */
async function connected(overrides: Partial<VncTarget> = {}, props: Pick<ComponentProps<typeof VncView>, "onCapturedChange"> = {}) {
  const view = render(<VncView target={{ ...target, ...overrides }} active tabKey="tab-1" {...props} />);
  await settle();
  act(() => sockets.opened[0].onFrame(sizeMessage(100, 50)));
  const canvas = screen.getByLabelText("VNC remote desktop") as HTMLCanvasElement;
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    width: 100,
    height: 50,
    right: 100,
    bottom: 50,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  return { view, canvas };
}

describe("connecting (R4, R6)", () => {
  it("connects when the tab is shown, with the tab's session id, and opens the video socket", async () => {
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(connectCalls()).toEqual([["vnc_connect", { request: { id: "vnc:tab-1", target } }]]);
    expect(sockets.opened).toHaveLength(1);
    expect(sockets.opened[0].ticket).toEqual(TICKET);
  });

  it("does not connect before the tab is shown", async () => {
    const view = render(<VncView target={target} active={false} tabKey="tab-1" />);
    await settle();
    expect(connectCalls()).toHaveLength(0);
    view.rerender(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(connectCalls()).toHaveLength(1);
  });

  it("uses the session's saved password when the keyring has one", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "secret_exists") return true;
      if (cmd === "vnc_connect") return { id: "vnc:tab-1", video: TICKET };
      return null;
    });
    render(<VncView target={target} active tabKey="tab-1" sessionId="saved-1" />);
    await settle();
    expect(connectCalls()).toEqual([["vnc_connect", { request: { id: "vnc:tab-1", target, sessionId: "saved-1" } }]]);
  });

  it("no longer carries the Preview label (V10)", async () => {
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(screen.queryByText("Preview")).toBeNull();
    expect(document.querySelector(".vnc-pane__preview")).toBeNull();
  });

  it("asks for the password the server needs, and connects with the typed one", async () => {
    let calls = 0;
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd !== "vnc_connect") return null;
      calls += 1;
      if (calls === 1) throw { kind: "passwordRequired" };
      return { id: "vnc:tab-1", video: TICKET };
    });
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    const field = screen.getByLabelText("Password") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "s3cret" } });
    fireEvent.click(screen.getByText("Connect"));
    await settle();
    expect(connectCalls()[1]).toEqual(["vnc_connect", { request: { id: "vnc:tab-1", target, password: "s3cret" } }]);
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(sockets.opened).toHaveLength(1);
  });

  it("reopens the prompt with the server's reason after a rejected password, and stops after three", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd !== "vnc_connect") return null;
      const request = (args as { request: { password?: string } }).request;
      if (!request.password) throw { kind: "passwordRequired" };
      throw { kind: "authFailed", reason: "Authentication failure" };
    });
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    for (let i = 0; i < 2; i += 1) {
      fireEvent.change(screen.getByLabelText("Password"), { target: { value: "wrong" } });
      fireEvent.click(screen.getByText("Connect"));
      await settle();
      expect(screen.getByRole("alert").textContent).toBe("The password is incorrect. The server said: Authentication failure");
    }
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByText("Connect"));
    await settle();
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.getByText(/Login failed/)).toBeTruthy();
  });

  it("offers the ways forward when a public peer's clear-text connection is refused (§9, R5b, R5)", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "vnc_connect") throw { kind: "insecurePeer" };
      return null;
    });
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(screen.getByText(/would not be encrypted/)).toBeTruthy();
    // R5: an SSH tunnel, no encryption after a confirmation, or Cancel — never a bare Reconnect.
    expect(screen.getByText("Connect without encryption")).toBeTruthy();
    expect(screen.getByText("Cancel")).toBeTruthy();
    expect(sockets.opened).toHaveLength(0);
  });

  it("reports the tab's state: connecting, connected, then failed when the session fails", async () => {
    const states: string[] = [];
    render(<VncView target={target} active tabKey="tab-1" onStateChange={(status) => states.push(status.state)} />);
    await settle();
    expect(states).toEqual(["closed", "connecting", "connected"]);
    act(() => {
      for (const handler of listeners.handlers) {
        handler({ payload: { id: "vnc:tab-1", kind: "failed", error: { kind: "protocol", stage: "size" } } });
      }
    });
    expect(states[states.length - 1]).toBe("failed");
    expect(screen.getByText("The server sent something PlexusTerm cannot read, so the session ended.")).toBeTruthy();
    expect(sockets.opened[0].closed).toBe(true);
  });

  it("says the session ended when the server closed it, and ignores other tabs' events", async () => {
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    act(() => {
      for (const handler of listeners.handlers) handler({ payload: { id: "vnc:other", kind: "closed" } });
    });
    expect(screen.queryByText("The VNC session ended.")).toBeNull();
    act(() => {
      for (const handler of listeners.handlers) handler({ payload: { id: "vnc:tab-1", kind: "closed" } });
    });
    expect(screen.getByText("The VNC session ended.")).toBeTruthy();
  });

  it("closes the session and its socket when the tab goes away", async () => {
    const view = render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    view.unmount();
    expect(vi.mocked(invoke).mock.calls).toContainEqual(["vnc_close", { id: "vnc:tab-1" }]);
    expect(sockets.opened[0].closed).toBe(true);
  });
});

describe("painting (Path B, 2D canvas)", () => {
  it("sizes the canvas to the desktop and draws each rectangle as RGBA", async () => {
    const { canvas } = await connected();
    expect(canvas.width).toBe(100);
    expect(canvas.height).toBe(50);
    expect(canvas.hidden).toBe(false);
    act(() => sockets.opened[0].onFrame(rectMessage(3, 4, [10, 20, 30, 255])));
    expect(context.putImageData).toHaveBeenCalledTimes(1);
    const [image, x, y] = context.putImageData.mock.calls[0] as [{ data: Uint8ClampedArray }, number, number];
    expect([x, y]).toEqual([3, 4]);
    // BGRA becomes RGBA.
    expect(Array.from(image.data)).toEqual([30, 20, 10, 255]);
  });

  it("ignores rectangles before a size and messages of another surface", async () => {
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    act(() => sockets.opened[0].onFrame(rectMessage(0, 0, [1, 2, 3, 4])));
    const other = sizeMessage(10, 10);
    new DataView(other).setUint32(1, 2, true);
    act(() => sockets.opened[0].onFrame(other));
    expect(context.putImageData).not.toHaveBeenCalled();
    expect((screen.getByLabelText("VNC remote desktop") as HTMLCanvasElement).hidden).toBe(true);
  });

  it("scales to the pane in fit and remote modes, and shows 1:1 pixels in none (R10)", async () => {
    const { canvas, view } = await connected({ scaling: "remote" });
    expect(canvas.className).toContain("vnc-pane__desktop--fit");
    view.unmount();
    sockets.opened.length = 0;
    const none = await connected({ scaling: "none" });
    expect(none.canvas.className).toContain("vnc-pane__desktop--none");
  });
});

describe("the local cursor (R8)", () => {
  it("shows a small shape as a CSS cursor at its hot spot", async () => {
    const { canvas } = await connected();
    act(() => sockets.opened[0].onFrame(cursorMessage(16, 16, 2, 3)));
    expect(canvas.style.cursor).toBe('url("data:image/png;base64,CURSOR") 2 3, auto');
  });

  it("hides the pointer for a 0×0 shape", async () => {
    const { canvas } = await connected();
    act(() => sockets.opened[0].onFrame(cursorMessage(0, 0, 0, 0)));
    expect(canvas.style.cursor).toBe("none");
  });

  it("draws a large shape as a layer that follows the pointer", async () => {
    const { canvas, view } = await connected();
    act(() => sockets.opened[0].onFrame(cursorMessage(200, 200, 10, 20)));
    expect(canvas.style.cursor).toBe("none");
    const layer = view.container.querySelector(".vnc-pane__cursor") as HTMLCanvasElement;
    expect(layer).not.toBeNull();
    expect(layer.hidden).toBe(false);
    expect(layer.width).toBe(200);
    // A small shape afterwards goes back to the CSS cursor.
    act(() => sockets.opened[0].onFrame(cursorMessage(8, 8, 0, 0)));
    expect(layer.hidden).toBe(true);
    expect(canvas.style.cursor).toContain("url(");
  });
});

describe("input (R11)", () => {
  it("sends keys as scancodes while the pane has the keyboard, and the pointer and wheel", async () => {
    const { canvas } = await connected();
    const keys = screen.getByLabelText("VNC desktop keyboard");
    act(() => keys.focus());
    fireEvent.keyDown(keys, { code: "KeyA", key: "a" });
    fireEvent.keyUp(keys, { code: "KeyA", key: "a" });
    fireEvent.pointerDown(canvas, { button: 0, clientX: 10, clientY: 20 });
    fireEvent.pointerUp(canvas, { button: 0, clientX: 10, clientY: 20 });
    fireEvent.wheel(canvas, { deltaY: -3, deltaMode: 1, clientX: 5, clientY: 6 });
    const events = inputEvents(sockets.opened[0].sent);
    // The lock states go with the first key of a capture.
    expect(events[0][0]).toBe(6);
    expect(events.slice(1)).toEqual([
      [1, 0, 0x1e, 0, 0],
      [1, 1, 0x1e, 0, 0],
      [4, 0, 10, 20, 0],
      [4, 1, 10, 20, 0],
      [5, 0, 5, 6, 120],
    ]);
  });

  it("sends a character the US table cannot type as Unicode, and no scancode for a dead key", async () => {
    await connected();
    const keys = screen.getByLabelText("VNC desktop keyboard");
    act(() => keys.focus());
    fireEvent.keyDown(keys, { code: "Semicolon", key: "ñ" });
    fireEvent.keyUp(keys, { code: "Semicolon", key: "ñ" });
    fireEvent.keyDown(keys, { code: "BracketLeft", key: "Dead" });
    fireEvent.keyDown(keys, { code: "KeyE", key: "ê" });
    const events = inputEvents(sockets.opened[0].sent).filter(([kind]) => kind !== 6);
    expect(events).toEqual([
      [2, 0, "ñ".charCodeAt(0), 0, 0],
      [2, 1, "ñ".charCodeAt(0), 0, 0],
      [2, 0, "ê".charCodeAt(0), 0, 0],
      [2, 1, "ê".charCodeAt(0), 0, 0],
    ]);
  });

  it("lifts AltGr's modifiers on the remote around an AltGr character, then holds them again", async () => {
    await connected();
    const keys = screen.getByLabelText("VNC desktop keyboard");
    act(() => keys.focus());
    fireEvent.keyDown(keys, { code: "AltRight", key: "AltGraph", altKey: true, ctrlKey: true });
    fireEvent.keyDown(keys, { code: "KeyE", key: "€", altKey: true, ctrlKey: true });
    const events = inputEvents(sockets.opened[0].sent).filter(([kind]) => kind !== 6);
    expect(events).toEqual([
      [1, 2, 0x38, 0, 0],
      [1, 3, 0x38, 0, 0],
      [2, 0, 0x20ac, 0, 0],
      [2, 1, 0x20ac, 0, 0],
      [1, 2, 0x38, 0, 0],
    ]);
  });

  it("gives the keyboard back with Ctrl+Alt+Home, releasing held keys", async () => {
    const captured = vi.fn();
    await connected({}, { onCapturedChange: captured });
    const keys = screen.getByLabelText("VNC desktop keyboard");
    act(() => keys.focus());
    // The tab shows the capture (a lock); nothing is drawn over the desktop.
    expect(captured).toHaveBeenLastCalledWith(true);
    expect(screen.queryByText(/Keyboard captured/)).toBeNull();
    fireEvent.keyDown(keys, { code: "ShiftLeft", key: "Shift", shiftKey: true });
    fireEvent.keyDown(keys, { code: "Home", key: "Home", ctrlKey: true, altKey: true });
    const events = inputEvents(sockets.opened[0].sent).filter(([kind]) => kind !== 6);
    expect(events).toEqual([
      [1, 0, 0x2a, 0, 0],
      [1, 1, 0x2a, 0, 0],
    ]);
    expect(captured).toHaveBeenLastCalledWith(false);
  });

  it("sends the Send keys sequences from the tab menu or the palette (R14b)", async () => {
    await connected();
    expect(sendVncKeys("vnc:tab-1", { kind: SEND_KEYS.CTRL_ALT_DEL })).toBe(SEND_RESULT.SENT);
    expect(inputEvents(sockets.opened[0].sent)).toEqual([
      [1, 0, 0x1d, 0, 0],
      [1, 0, 0x38, 0, 0],
      [1, 2, 0x53, 0, 0],
      [1, 3, 0x53, 0, 0],
      [1, 1, 0x38, 0, 0],
      [1, 1, 0x1d, 0, 0],
    ]);
  });

  it("reports the pane's visibility to the session", async () => {
    await connected();
    const visibility = sockets.opened[0].sent.map((m) => new Uint8Array(m)).filter((bytes) => bytes[0] === 4);
    expect(visibility.length).toBeGreaterThan(0);
    expect(Array.from(visibility[0])).toEqual([4, 1]);
  });

  it("sends nothing in a view-only session, and says so (R13)", async () => {
    const { canvas } = await connected({ viewOnly: true });
    expect(screen.getByText(/View only/)).toBeTruthy();
    expect(screen.queryByLabelText("VNC desktop keyboard")).toBeNull();
    fireEvent.pointerDown(canvas, { button: 0, clientX: 10, clientY: 20 });
    fireEvent.pointerMove(canvas, { clientX: 11, clientY: 21 });
    fireEvent.wheel(canvas, { deltaY: -3, deltaMode: 1 });
    expect(sendVncKeys("vnc:tab-1", { kind: SEND_KEYS.CTRL_ALT_DEL })).toBe(SEND_RESULT.VIEW_ONLY);
    await settle();
    expect(inputEvents(sockets.opened[0].sent)).toEqual([]);
  });

  it("sends no Send keys before the session is connected", async () => {
    vi.mocked(invoke).mockImplementation(async () => new Promise(() => {}));
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(sendVncKeys("vnc:tab-1", { kind: SEND_KEYS.CTRL_ALT_DEL })).toBe(SEND_RESULT.NOT_CONNECTED);
  });
});

/** The resize requests the pane sent: [width, height, scale], from kind 2 messages. */
function resizeMessages(sent: ArrayBuffer[]): number[][] {
  return sent
    .map((message) => new DataView(message))
    .filter((view) => view.getUint8(0) === 2)
    .map((view) => [view.getUint16(1, true), view.getUint16(3, true), view.getUint16(5, true)]);
}

/** The quality changes the pane asked the backend for. */
const qualityCalls = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "vnc_set_quality");

const qualityCount = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "vnc_stats").length;

/** A `ResizeObserver` a test fires by hand (jsdom has none). */
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  private readonly callback: () => void;
  constructor(callback: () => void) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }
  observe() {}
  disconnect() {}
  fire() {
    this.callback();
  }
}

/** Gives the pane a box of `width`×`height` CSS pixels, which the resize watcher measures. */
function layOutPane(width: number, height: number) {
  const pane = document.querySelector(".vnc-pane") as HTMLElement;
  vi.spyOn(pane, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    width,
    height,
    right: width,
    bottom: height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  return pane;
}

describe("the Quality menu's choice (R9)", () => {
  it("applies the level the tab picked to the live session, once per change", async () => {
    const view = render(<VncView target={target} active tabKey="tab-1" quality="low" />);
    await settle();
    expect(qualityCalls()).toEqual([["vnc_set_quality", { id: "vnc:tab-1", quality: "low" }]]);
    view.rerender(<VncView target={target} active tabKey="tab-1" quality="medium" />);
    await settle();
    expect(qualityCalls()).toHaveLength(2);
    expect(qualityCalls()[1]).toEqual(["vnc_set_quality", { id: "vnc:tab-1", quality: "medium" }]);
    // The same choice again is not sent again.
    view.rerender(<VncView target={target} active tabKey="tab-1" quality="medium" />);
    await settle();
    expect(qualityCalls()).toHaveLength(2);
  });

  it("sends nothing while the session starts with the choice the tab shows", async () => {
    render(<VncView target={target} active tabKey="tab-1" quality="auto" />);
    await settle();
    expect(qualityCalls()).toEqual([]);
  });
});

describe("the Scaling menu's Remote mode (R10)", () => {
  const withObserver = () => {
    FakeResizeObserver.instances = [];
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  };

  it("asks the server for the pane's size 300 ms after it stops changing", async () => {
    withObserver();
    const { view } = await connected({ scaling: "remote" });
    layOutPane(800, 600);
    // The watcher of the pane's size is the last one the pane made.
    act(() => FakeResizeObserver.instances[FakeResizeObserver.instances.length - 1].fire());
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(resizeMessages(sockets.opened[0].sent)).toEqual([]);
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(resizeMessages(sockets.opened[0].sent)).toEqual([[800, 600, 100]]);
    // The same size again is not requested twice.
    act(() => FakeResizeObserver.instances[FakeResizeObserver.instances.length - 1].fire());
    await act(() => new Promise((resolve) => setTimeout(resolve, 350)));
    expect(resizeMessages(sockets.opened[0].sent)).toHaveLength(1);
    view.unmount();
    vi.unstubAllGlobals();
  });

  it("never asks in the fit and 1:1 modes", async () => {
    withObserver();
    await connected({ scaling: "fit" });
    layOutPane(800, 600);
    act(() => FakeResizeObserver.instances[FakeResizeObserver.instances.length - 1]?.fire());
    await act(() => new Promise((resolve) => setTimeout(resolve, 350)));
    expect(resizeMessages(sockets.opened[0].sent)).toEqual([]);
    vi.unstubAllGlobals();
  });
});

describe("the status HUD (R14)", () => {
  it("shows what the session measured while it is open, and measures nothing when it is not", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "vnc_connect") return { id: "vnc:tab-1", video: TICKET };
      if (cmd === "vnc_stats")
        return {
          encoding: "tightJpeg",
          quality: "auto",
          level: "high",
          throughputBps: 1_572_864,
          roundTripMs: 12.3,
          decodeMs: 4.5,
          serverBound: false,
        };
      return null;
    });
    const view = render(<VncView target={target} active tabKey="tab-1" hud />);
    await settle();
    const hud = view.container.querySelector(".vnc-hud") as HTMLElement;
    expect(hud).not.toBeNull();
    const row = (name: string) =>
      [...hud.querySelectorAll("dt")].findIndex((dt) => dt.textContent === name);
    const value = (name: string) => hud.querySelectorAll("dd")[row(name)].textContent;
    expect([value("Encoding"), value("Quality"), value("Level"), value("Round trip"), value("Decode")]).toEqual([
      "Tight + JPEG",
      "Automatic",
      "High",
      "12.3 ms",
      "4.5 ms",
    ]);
    expect(value("Compositor")).toBe("Main thread (2D canvas)");
    // Closed, the chip goes away; the session is still asked what it measured, because R14's
    // "Server-bound" notice must raise while the HUD is hidden.
    view.rerender(<VncView target={target} active tabKey="tab-1" />);
    expect(view.container.querySelector(".vnc-hud")).toBeNull();
    expect(qualityCount()).toBeGreaterThan(0);
  });
});

describe("the Server-bound notice (R14)", () => {
  const boundSession = () =>
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "vnc_connect") return { id: "vnc:tab-1", video: TICKET };
      if (cmd === "vnc_stats") return { quality: "auto", level: "medium", serverBound: true };
      return null;
    });

  it("raises one dismissible notice per session while the HUD is hidden", async () => {
    boundSession();
    const view = render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(screen.getByText(/The server is slow to send updates/)).toBeTruthy();
    fireEvent.click(screen.getByText("Dismiss"));
    expect(screen.queryByText(/The server is slow to send updates/)).toBeNull();
    // A later poll does not raise it again: one notice per session.
    await settle();
    expect(screen.queryByText(/The server is slow to send updates/)).toBeNull();
    view.unmount();
  });

  it("says nothing while the HUD shows the same condition", async () => {
    boundSession();
    render(<VncView target={target} active tabKey="tab-1" hud />);
    await settle();
    expect(screen.queryByText(/The server is slow to send updates/)).toBeNull();
    expect(screen.getByText("Server-bound")).toBeTruthy();
  });
});

describe("certificates and refusals (R5, R6a, R6b)", () => {
  const certificate = {
    subject: "CN=box.example",
    issuer: "CN=box.example",
    notBefore: "2026-01-01",
    notAfter: "2027-01-01",
    selfSigned: true,
  };
  const unknownHost = (fingerprint: string, overrides: Record<string, string> = {}) => ({
    kind: "unknownHost",
    fingerprint,
    certificate: { ...certificate, ...overrides },
  });
  const pinCalls = () =>
    vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "vnc_trust_host" || cmd === "vnc_forget_host");

  it("shows the first-use prompt and, trusted, stores the pin and connects again (R6a)", async () => {
    let connects = 0;
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "vnc_trust_host") return true;
      if (cmd !== "vnc_connect") return null;
      connects += 1;
      if (connects === 1) throw unknownHost("AA:BB:CC:DD");
      return { id: "vnc:tab-1", video: TICKET };
    });
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(screen.getByText(/is not known yet/)).toBeTruthy();
    expect(screen.getByText("AA:BB:CC:DD")).toBeTruthy();
    expect(screen.getAllByText("CN=box.example")).toHaveLength(2);
    expect(screen.getByText("2026-01-01 to 2027-01-01")).toBeTruthy();
    expect(sockets.opened).toHaveLength(0);
    fireEvent.click(screen.getByText("Trust and connect"));
    await settle();
    expect(pinCalls()).toEqual([
      ["vnc_trust_host", { address: "10.0.0.5:5901", fingerprint: "AA:BB:CC:DD", subject: "CN=box.example" }],
    ]);
    expect(connects).toBe(2);
    expect(sockets.opened).toHaveLength(1);
  });

  it("stores nothing when the first-use prompt is cancelled", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "vnc_connect") throw unknownHost("AA:BB:CC:DD");
      return null;
    });
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    fireEvent.click(screen.getByText("Cancel"));
    await settle();
    expect(pinCalls()).toEqual([]);
    expect(screen.queryByText(/is not known yet/)).toBeNull();
    expect(connectCalls()).toHaveLength(1);
    expect(screen.getByText("Reconnect")).toBeTruthy();
  });

  it("warns before forgetting the old key, then forgets and pins the received one (R6b)", async () => {
    let connects = 0;
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "vnc_forget_host" || cmd === "vnc_trust_host") return true;
      if (cmd !== "vnc_connect") return null;
      connects += 1;
      if (connects === 1) throw { kind: "certificateChanged", old: "AA:BB", new: "CC:DD" };
      // The attempt that learns the new certificate's own fields, after the old pin is gone.
      if (connects === 2) throw unknownHost("CC:DD", { subject: "CN=new.example" });
      return { id: "vnc:tab-1", video: TICKET };
    });
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(screen.getByText(/has changed/)).toBeTruthy();
    expect(screen.getByText("AA:BB")).toBeTruthy();
    expect(screen.getByText("CC:DD")).toBeTruthy();
    // Nothing is forgotten or stored before the user chooses.
    expect(pinCalls()).toEqual([]);
    expect(sockets.opened).toHaveLength(0);
    fireEvent.click(screen.getByText("Forget old key and trust new"));
    await settle();
    expect(pinCalls()).toEqual([
      ["vnc_forget_host", { address: "10.0.0.5:5901" }],
      ["vnc_trust_host", { address: "10.0.0.5:5901", fingerprint: "CC:DD", subject: "CN=new.example" }],
    ]);
    expect(connects).toBe(3);
    expect(sockets.opened).toHaveLength(1);
  });

  it("pins nothing when the certificate changes again before the user's choice is applied", async () => {
    let connects = 0;
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "vnc_forget_host" || cmd === "vnc_trust_host") return true;
      if (cmd !== "vnc_connect") return null;
      connects += 1;
      if (connects === 1) throw { kind: "certificateChanged", old: "AA:BB", new: "CC:DD" };
      throw unknownHost("EE:FF", { subject: "CN=third.example" });
    });
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    fireEvent.click(screen.getByText("Forget old key and trust new"));
    await settle();
    expect(pinCalls()).toEqual([["vnc_forget_host", { address: "10.0.0.5:5901" }]]);
    // The certificate that arrived is shown in full instead of being trusted unseen.
    expect(screen.getByText("EE:FF")).toBeTruthy();
    expect(screen.getByText("CN=third.example")).toBeTruthy();
    expect(screen.getByText(/is not known yet/)).toBeTruthy();
    expect(connects).toBe(2);
  });

  it("warns about a downgrade and forgets the pin only when asked (R5)", async () => {
    let connects = 0;
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "vnc_forget_host") return true;
      if (cmd !== "vnc_connect") return null;
      connects += 1;
      if (connects === 1) throw { kind: "downgrade" };
      return { id: "vnc:tab-1", video: TICKET };
    });
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(screen.getByText(/no longer offers encryption/)).toBeTruthy();
    expect(screen.getByText(/intercepting/)).toBeTruthy();
    expect(pinCalls()).toEqual([]);
    fireEvent.click(screen.getByText("Forget pin"));
    await settle();
    expect(pinCalls()).toEqual([["vnc_forget_host", { address: "10.0.0.5:5901" }]]);
    expect(connects).toBe(2);
  });

  it("explains every refusal in the user's language, naming what the server asked for", async () => {
    const cases: [unknown, RegExp][] = [
      [{ kind: "unsupportedSecurity", requested: "RSA-AES 256" }, /RSA-AES 256/],
      [{ kind: "insecurePeer" }, /not be encrypted/],
      [{ kind: "tls", reason: "handshake" }, /secure connection/],
      [{ kind: "knownHosts", reason: "unwritable" }, /vnc_known_hosts\.json/],
      [{ kind: "certificateUnreadable" }, /cannot be read/],
    ];
    for (const [error, expected] of cases) {
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "vnc_connect") throw error;
        return null;
      });
      const view = render(<VncView target={target} active tabKey="tab-1" />);
      await settle();
      expect(screen.getByText(expected)).toBeTruthy();
      // R5: a refused clear-text connection offers its ways forward instead of a bare Reconnect.
      if ((error as { kind?: string }).kind === "insecurePeer") {
        expect(screen.getByText("Connect without encryption")).toBeTruthy();
        expect(screen.getByText("Cancel")).toBeTruthy();
      } else {
        expect(screen.getByText("Reconnect")).toBeTruthy();
      }
      expect(screen.queryByText(/is not known yet/)).toBeNull();
      view.unmount();
    }
  });
});

describe("reconnection on a lost network (R14)", () => {
  const loseConnection = (error: unknown = { kind: "connection", reason: "closed" }) => {
    act(() => {
      for (const handler of listeners.handlers) {
        handler({ payload: { id: "vnc:tab-1", kind: "failed", error } });
      }
    });
  };

  it("shows Connection lost with the countdown, and retries by itself after a second", async () => {
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    loseConnection();
    expect(screen.getByText("Connection lost")).toBeTruthy();
    expect(screen.getByText("Reconnecting in 1 s (attempt 1 of 10)")).toBeTruthy();
    const before = connectCalls().length;
    // The retry is made with the credentials the session was connected with, without asking.
    await act(() => new Promise((resolve) => setTimeout(resolve, 1200)));
    expect(connectCalls().length).toBe(before + 1);
  });

  it("counts the attempts, and Cancel stops them", async () => {
    let connects = 0;
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd !== "vnc_connect") return null;
      connects += 1;
      if (connects === 1) return { id: "vnc:tab-1", video: TICKET };
      throw { kind: "unreachable", reason: "timeout" };
    });
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    loseConnection();
    fireEvent.click(screen.getByText("Reconnect now"));
    await settle();
    expect(screen.getByText("Reconnecting in 2 s (attempt 2 of 10)")).toBeTruthy();
    fireEvent.click(screen.getByText("Cancel"));
    expect(screen.getByText(/Automatic reconnection stopped/)).toBeTruthy();
    const after = connectCalls().length;
    await act(() => new Promise((resolve) => setTimeout(resolve, 2200)));
    expect(connectCalls().length).toBe(after);
  });

  it("gives up after ten attempts, saying why the host cannot be reached", async () => {
    let connects = 0;
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd !== "vnc_connect") return null;
      connects += 1;
      if (connects === 1) return { id: "vnc:tab-1", video: TICKET };
      throw { kind: "unreachable", reason: "timeout" };
    });
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    loseConnection();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      fireEvent.click(screen.getByText("Reconnect now"));
      await settle();
    }
    expect(screen.getByText(/could not be reached: the server did not answer in time/)).toBeTruthy();
    expect(screen.getByText("Reconnect")).toBeTruthy();
    expect(connectCalls().length).toBe(11);
  });

  it("does not retry a rejected login or an end the user asked for", async () => {
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    loseConnection({ kind: "authFailed" });
    expect(screen.getByText("The password is incorrect.")).toBeTruthy();
    expect(screen.queryByText("Connection lost")).toBeNull();
    const before = connectCalls().length;
    await act(() => new Promise((resolve) => setTimeout(resolve, 1200)));
    expect(connectCalls().length).toBe(before);
  });
});
