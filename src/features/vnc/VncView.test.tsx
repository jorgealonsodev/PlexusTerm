// @vitest-environment jsdom
/**
 * The embedded VNC pane (V4b, S20d): it connects when the tab is first shown (R4), asks for a
 * password the server needs (R6), explains the clear-text refusal (§9, R5b), paints `KIND_SIZE` and
 * `KIND_RECTS` on a 2D canvas, shows the server's cursor (R8), sends pointer and keyboard input
 * through the shared input queue (R11) -- Unicode for characters the US table cannot type -- and
 * nothing in a view-only session (R13), carries V3's "Preview" label, sends the Send keys sequences
 * (R14b), and closes its session when the tab goes away.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { VncTarget } from "../sessions/types";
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
async function connected(overrides: Partial<VncTarget> = {}) {
  const view = render(<VncView target={{ ...target, ...overrides }} active tabKey="tab-1" />);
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

  it("carries the Preview label (V3)", async () => {
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(screen.getByText("Preview")).toBeTruthy();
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

  it("explains the clear-text refusal of a public peer, with Reconnect (§9, R5b)", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "vnc_connect") throw { kind: "insecurePeer" };
      return null;
    });
    render(<VncView target={target} active tabKey="tab-1" />);
    await settle();
    expect(screen.getByText(/would not be encrypted/)).toBeTruthy();
    expect(screen.getByText("Reconnect")).toBeTruthy();
    expect(sockets.opened).toHaveLength(0);
  });

  it("reports the tab's state: connecting, connected, then failed when the session fails", async () => {
    const states: string[] = [];
    render(<VncView target={target} active tabKey="tab-1" onStateChange={(status) => states.push(status.state)} />);
    await settle();
    expect(states).toEqual(["closed", "connecting", "connected"]);
    act(() => {
      for (const handler of listeners.handlers) {
        handler({ payload: { id: "vnc:tab-1", kind: "failed", error: { kind: "connection", reason: "closed" } } });
      }
    });
    expect(states[states.length - 1]).toBe("failed");
    expect(screen.getByText("The connection to the server was lost.")).toBeTruthy();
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
    await connected();
    const keys = screen.getByLabelText("VNC desktop keyboard");
    act(() => keys.focus());
    fireEvent.keyDown(keys, { code: "ShiftLeft", key: "Shift", shiftKey: true });
    fireEvent.keyDown(keys, { code: "Home", key: "Home", ctrlKey: true, altKey: true });
    const events = inputEvents(sockets.opened[0].sent).filter(([kind]) => kind !== 6);
    expect(events).toEqual([
      [1, 0, 0x2a, 0, 0],
      [1, 1, 0x2a, 0, 0],
    ]);
    expect(screen.queryByText(/Keyboard captured/)).toBeNull();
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
