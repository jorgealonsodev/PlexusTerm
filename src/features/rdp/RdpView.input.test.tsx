// @vitest-environment jsdom
/**
 * Slice 9 (R8, R9, P5): a connected pane opens the session's video socket, captures the keyboard
 * when focused (badge, then a lock), sends keys as scancodes and the pointer through the coalescing
 * queue, gives the keyboard back on Ctrl+Alt+Home or a click outside, sends Ctrl+Alt+Del from the
 * tab menu, and asks for the pane's size when the session fits its window.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { RdpTarget } from "../sessions/types";
import { RdpView } from "./RdpView";
import { MOVE_FLUSH_MS } from "./inputQueue";
import { sendRdpCtrlAltDel } from "./rdpControls";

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
vi.mock("./frameTransport", () => ({
  openVideo: (ticket: unknown, handlers: { onFrame: (message: ArrayBuffer) => void; onClose?: () => void }) => {
    // A ticket the transport refuses opens nothing.
    if ((ticket as { token?: unknown }).token === "rejected") return null;
    const socket = { ticket, onFrame: handlers.onFrame, onClose: handlers.onClose, sent: [] as ArrayBuffer[], closed: false };
    sockets.opened.push(socket);
    return {
      send: (message: ArrayBuffer) => {
        if (!socket.closed) socket.sent.push(message);
      },
      close: () => {
        socket.closed = true;
      },
    };
  },
}));

const TICKET = { port: 41234, token: "ab".repeat(32) };

const target: RdpTarget = {
  type: "rdp",
  host: "desk.example",
  port: 3389,
  adminSession: false,
  resolution: "fit",
  scale: 100,
  mode: "embedded",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: true,
};

/** A WebGL context that accepts everything. */
function fakeGl() {
  return new Proxy({ canvas: { width: 0, height: 0 }, getParameter: () => 16384 } as Record<string, unknown>, {
    get: (object, key: string) =>
      key in object ? object[key] : key.toUpperCase() === key ? 1 : () => (key.startsWith("get") ? true : {}),
  });
}

function sizeMessage(width: number, height: number): ArrayBuffer {
  const buffer = new ArrayBuffer(17);
  const view = new DataView(buffer);
  view.setUint8(0, 1);
  view.setUint16(13, width, true);
  view.setUint16(15, height, true);
  return buffer;
}

/** Every input event the pane sent, as `[kind, flags, a, b, c]`, across its batches. */
function events(sent: ArrayBuffer[]): number[][] {
  const out: number[][] = [];
  for (const message of sent) {
    const view = new DataView(message);
    if (view.getUint8(0) !== 1) continue;
    for (let i = 0; i < view.getUint16(1, true); i += 1) {
      const at = 3 + i * 8;
      out.push([
        view.getUint8(at),
        view.getUint8(at + 1),
        view.getUint16(at + 2, true),
        view.getUint16(at + 4, true),
        view.getInt16(at + 6, true),
      ]);
    }
  }
  return out;
}

/** The resize requests the pane sent, as `[width, height, scale]`. */
function resizes(sent: ArrayBuffer[]): number[][] {
  return sent
    .map((message) => new DataView(message))
    .filter((view) => view.getUint8(0) === 2)
    .map((view) => [view.getUint16(1, true), view.getUint16(3, true), view.getUint16(5, true)]);
}

/** The size `.rdp-pane` measures, in CSS pixels (jsdom lays nothing out). */
let paneSize = { width: 800, height: 600 };
/** The ResizeObservers the pane made. */
let observers: { callback: () => void }[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => fakeGl() as unknown as RenderingContext);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    // The canvas shows the 64×32 desktop at its own size; the pane is `paneSize`.
    if (this instanceof HTMLCanvasElement) return new DOMRect(0, 0, 64, 32);
    return new DOMRect(0, 0, paneSize.width, paneSize.height);
  });
  vi.stubGlobal("requestAnimationFrame", (paint: () => void) => setTimeout(paint, 0));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly entry: { callback: () => void };
      constructor(callback: () => void) {
        this.entry = { callback };
        observers.push(this.entry);
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("devicePixelRatio", 1.5);
  paneSize = { width: 800, height: 600 };
  vi.mocked(invoke).mockImplementation(async (cmd: string) =>
    cmd === "rdp_connect" ? { id: "rdp:pane-1", video: TICKET } : null,
  );
});

afterEach(() => {
  cleanup();
  sockets.opened.length = 0;
  listeners.handlers.length = 0;
  observers = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(invoke).mockReset();
});

const settle = () => act(() => vi.advanceTimersByTimeAsync(20));

/** Renders a connected pane showing a 64×32 desktop; returns its socket and keyboard. */
/** What the pane last reported about having the keyboard (the tab shows it as a lock). */
const capturedReports: boolean[] = [];
const isCaptured = () => capturedReports[capturedReports.length - 1] ?? false;

async function connected(view: Partial<RdpTarget> = {}) {
  capturedReports.length = 0;
  render(
    <RdpView
      target={{ ...target, ...view }}
      active
      tabKey="pane-1"
      onCapturedChange={(captured) => capturedReports.push(captured)}
    />,
  );
  await settle();
  const socket = sockets.opened[0];
  act(() => socket.onFrame(sizeMessage(64, 32)));
  await settle();
  const keyboard = screen.getByLabelText("Remote desktop keyboard") as HTMLTextAreaElement;
  return { socket, keyboard, desktop: screen.getByLabelText("Remote desktop") as HTMLCanvasElement };
}

describe("the remote desktop's input (slice 9)", () => {
  it("opens the session's video socket with the ticket rdp_connect returned", async () => {
    await connected();
    expect(sockets.opened).toHaveLength(1);
    expect(sockets.opened[0].ticket).toEqual(TICKET);
  });

  it("captures the keyboard on focus, telling the tab (never drawn over the desktop); keys go as scancodes", async () => {
    const { socket, keyboard } = await connected();
    expect(isCaptured()).toBe(false);
    act(() => keyboard.focus());
    expect(isCaptured()).toBe(true);
    expect(screen.queryByText(/Keyboard captured/)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(screen.queryByLabelText(/Keyboard captured/)).toBeNull();
    expect(isCaptured()).toBe(true);

    fireEvent.keyDown(keyboard, { code: "KeyA", key: "a" });
    fireEvent.keyUp(keyboard, { code: "KeyA", key: "a" });
    fireEvent.keyDown(keyboard, { code: "AltRight", key: "AltGraph" });
    expect(events(socket.sent)).toEqual([
      // The lock keys' states, with the first key.
      [6, 0, 0, 0, 0],
      [1, 0, 0x1e, 0, 0],
      [1, 1, 0x1e, 0, 0],
      [1, 2, 0x38, 0, 0],
    ]);
  });

  it("sends Ctrl+Shift+P to the remote while captured, and opens the palette after the release chord", async () => {
    const palette = vi.fn();
    const shortcuts = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.shiftKey && event.code === "KeyP") palette();
    };
    window.addEventListener("keydown", shortcuts);
    try {
      const { socket, keyboard } = await connected();
      act(() => keyboard.focus());
      const pressed = fireEvent.keyDown(keyboard, { code: "KeyP", key: "P", ctrlKey: true, shiftKey: true });
      expect(pressed).toBe(false);
      expect(palette).not.toHaveBeenCalled();
      expect(events(socket.sent)).toContainEqual([1, 0, 0x19, 0, 0]);

      fireEvent.keyDown(keyboard, { code: "Home", key: "Home", ctrlKey: true, altKey: true });
      expect(document.activeElement).not.toBe(keyboard);
      expect(isCaptured()).toBe(false);
      // The key still held is released on the remote, so it does not stick.
      expect(events(socket.sent)).toContainEqual([1, 1, 0x19, 0, 0]);
      expect(events(socket.sent)).not.toContainEqual([1, 0, 0x47, 0, 0]);

      fireEvent.keyDown(document.body, { code: "KeyP", key: "P", ctrlKey: true, shiftKey: true });
      expect(palette).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", shortcuts);
    }
  });

  it("gives the keyboard back when the pane loses focus, releasing held keys", async () => {
    const { socket, keyboard } = await connected();
    act(() => keyboard.focus());
    fireEvent.keyDown(keyboard, { code: "ShiftLeft", key: "Shift", shiftKey: true });
    act(() => keyboard.blur());
    expect(isCaptured()).toBe(false);
    expect(events(socket.sent).slice(-1)[0]).toEqual([1, 1, 0x2a, 0, 0]);
    // Keys typed elsewhere are not sent.
    const count = socket.sent.length;
    fireEvent.keyDown(keyboard, { code: "KeyA", key: "a" });
    expect(socket.sent).toHaveLength(count);
  });

  it("never captures Ctrl+Alt+Del: the tab menu sends it instead", async () => {
    const { socket, keyboard } = await connected();
    act(() => keyboard.focus());
    const pressed = fireEvent.keyDown(keyboard, { code: "Delete", key: "Delete", ctrlKey: true, altKey: true });
    expect(pressed).toBe(true);
    expect(events(socket.sent)).toEqual([]);

    expect(sendRdpCtrlAltDel("rdp:pane-1")).toBe(true);
    expect(events(socket.sent)).toEqual([
      [1, 0, 0x1d, 0, 0],
      [1, 0, 0x38, 0, 0],
      [1, 2, 0x53, 0, 0],
      [1, 3, 0x53, 0, 0],
      [1, 1, 0x38, 0, 0],
      [1, 1, 0x1d, 0, 0],
    ]);
  });

  it("types IME text as Unicode when the composition ends", async () => {
    const { socket, keyboard } = await connected();
    act(() => keyboard.focus());
    fireEvent.keyDown(keyboard, { code: "KeyN", key: "Process", keyCode: 229 });
    fireEvent.compositionEnd(keyboard, { data: "日" });
    expect(events(socket.sent)).toEqual([
      [2, 0, 0x65e5, 0, 0],
      [2, 1, 0x65e5, 0, 0],
    ]);
  });

  it("types text that arrives without a key (an emoji picker) as Unicode", async () => {
    const { socket, keyboard } = await connected();
    act(() => keyboard.focus());
    fireEvent.input(keyboard, { target: { value: "é" } });
    expect(events(socket.sent)).toEqual([
      [2, 0, 0xe9, 0, 0],
      [2, 1, 0xe9, 0, 0],
    ]);
    expect(keyboard.value).toBe("");
  });

  it("coalesces pointer moves and sends a click where the pointer is", async () => {
    const { socket, desktop } = await connected();
    fireEvent.pointerDown(desktop, { clientX: 1, clientY: 2, button: 0, pointerId: 1 });
    fireEvent.pointerMove(desktop, { clientX: 3, clientY: 4, pointerId: 1 });
    fireEvent.pointerMove(desktop, { clientX: 5, clientY: 6, pointerId: 1 });
    fireEvent.pointerMove(desktop, { clientX: 7, clientY: 8, pointerId: 1 });
    expect(events(socket.sent)).toEqual([[4, 0, 1, 2, 0]]);
    await act(() => vi.advanceTimersByTimeAsync(MOVE_FLUSH_MS));
    expect(events(socket.sent)).toEqual([
      [4, 0, 1, 2, 0],
      [3, 0, 7, 8, 0],
    ]);
    fireEvent.pointerUp(desktop, { clientX: 9, clientY: 10, button: 0, pointerId: 1 });
    expect(events(socket.sent).slice(-1)[0]).toEqual([4, 1, 9, 10, 0]);
    // The click captured the keyboard.
    expect(isCaptured()).toBe(true);
  });

  it("sends the wheel and the horizontal wheel in notches", async () => {
    const { socket, desktop, keyboard } = await connected();
    act(() => keyboard.focus());
    fireEvent.wheel(desktop, { clientX: 2, clientY: 3, deltaY: 100, deltaMode: 0 });
    fireEvent.wheel(desktop, { clientX: 2, clientY: 3, deltaX: 3, deltaMode: 1 });
    expect(events(socket.sent).filter(([kind]) => kind === 5)).toEqual([
      [5, 0, 2, 3, -120],
      [5, 1, 2, 3, 120],
    ]);
  });

  it("asks for the pane's size in device pixels when the session fits its window (R8)", async () => {
    const { socket } = await connected();
    const connect = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === "rdp_connect");
    expect((connect?.[1] as { request: Record<string, unknown> }).request.fit).toEqual({
      width: 1200,
      height: 900,
      scale: 150,
    });
    paneSize = { width: 1000, height: 700 };
    act(() => observers.forEach((observer) => observer.callback()));
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(resizes(socket.sent)).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(resizes(socket.sent)).toEqual([[1500, 1050, 150]]);
    // The same size again sends nothing.
    act(() => observers.forEach((observer) => observer.callback()));
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(resizes(socket.sent)).toHaveLength(1);
  });

  it("keeps a fixed resolution: no pane size, no resize", async () => {
    const { socket } = await connected({ resolution: { width: 1024, height: 768 } });
    const connect = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === "rdp_connect");
    expect((connect?.[1] as { request: Record<string, unknown> }).request.fit).toBeUndefined();
    paneSize = { width: 1000, height: 700 };
    act(() => observers.forEach((observer) => observer.callback()));
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(resizes(socket.sent)).toEqual([]);
  });

  it("closes the socket when the tab closes", async () => {
    const { socket } = await connected();
    cleanup();
    expect(socket.closed).toBe(true);
  });

  it("carries no Preview label: the embedded client shipped in slice 14 (S16)", async () => {
    render(<RdpView target={target} active={false} tabKey="pane-1" />);
    expect(screen.queryByText("Preview")).toBeNull();
    expect(document.querySelector(".rdp-pane__preview")).toBeNull();
  });

  it("keeps no Preview label while the desktop is drawn either (S16)", async () => {
    await connected();
    expect(screen.queryByText("Preview")).toBeNull();
    expect(document.querySelector(".rdp-pane__preview")).toBeNull();
  });
});

describe("the video socket's end (L55)", () => {
  it("passes onClose to the socket, and leaves Connected when it closes", async () => {
    const { socket, keyboard } = await connected();
    expect(typeof socket.onClose).toBe("function");
    act(() => keyboard.focus());
    fireEvent.keyDown(keyboard, { code: "ShiftLeft", key: "Shift", shiftKey: true });
    const sentBefore = socket.sent.length;
    vi.mocked(invoke).mockClear();
    socket.closed = true;
    act(() => socket.onClose?.());
    await settle();
    const pane = document.querySelector(".rdp-pane")!;
    expect(pane.getAttribute("data-rdp-state")).toBe("closed");
    expect(screen.getByText(/carries the remote desktop's picture closed/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
    // The keyboard is given back here; nothing more goes to a socket that is gone.
    expect(isCaptured()).toBe(false);
    expect(screen.queryByLabelText("Remote desktop keyboard")).toBeNull();
    expect(socket.sent).toHaveLength(sentBefore);
    expect(sendRdpCtrlAltDel("rdp:pane-1")).toBe(false);
    // The backend ends the session too; closing it here is harmless when it already did.
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("rdp_close", { id: "rdp:pane-1" });
  });

  it("reconnects after the socket closed, with a fresh socket and no held keys", async () => {
    const { socket, keyboard } = await connected();
    act(() => keyboard.focus());
    fireEvent.keyDown(keyboard, { code: "ShiftLeft", key: "Shift", shiftKey: true });
    socket.closed = true;
    act(() => socket.onClose?.());
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await settle();
    expect(sockets.opened).toHaveLength(2);
    const next = sockets.opened[1];
    act(() => next.onFrame(sizeMessage(64, 32)));
    await settle();
    const field = screen.getByLabelText("Remote desktop keyboard") as HTMLTextAreaElement;
    act(() => field.focus());
    act(() => field.blur());
    // No Shift release on the new session: it was never pressed there.
    expect(events(next.sent)).not.toContainEqual([1, 1, 0x2a, 0, 0]);
  });

  it("shows the backend's videoClosed end as the same disconnected state", async () => {
    await connected();
    act(() => listeners.handlers.forEach((handler) => handler({ payload: { id: "rdp:pane-1", kind: "videoClosed" } })));
    await settle();
    expect(document.querySelector(".rdp-pane")?.getAttribute("data-rdp-state")).toBe("closed");
    expect(screen.getByText(/carries the remote desktop's picture closed/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
  });

  it("treats a missing ticket as an error: no socket, and Ctrl+Alt+Del sends nothing", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => (cmd === "rdp_connect" ? { id: "rdp:pane-1" } : null));
    render(<RdpView target={target} active tabKey="pane-1" />);
    await settle();
    expect(sockets.opened).toEqual([]);
    expect(document.querySelector(".rdp-pane")?.getAttribute("data-rdp-state")).toBe("error");
    expect(screen.queryByText(/^Connected/)).toBeNull();
    expect(screen.getByText(/could not open the connection that carries the remote desktop/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
    expect(sendRdpCtrlAltDel("rdp:pane-1")).toBe(false);
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("rdp_close", { id: "rdp:pane-1" });
  });

  it("treats a ticket the transport refuses as the same error", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "rdp_connect" ? { id: "rdp:pane-1", video: { port: 1, token: "rejected" } } : null,
    );
    render(<RdpView target={target} active tabKey="pane-1" />);
    await settle();
    expect(sockets.opened).toEqual([]);
    expect(document.querySelector(".rdp-pane")?.getAttribute("data-rdp-state")).toBe("error");
    expect(sendRdpCtrlAltDel("rdp:pane-1")).toBe(false);
  });
});

/** Sends the pane a session event, as the backend does on `rdp-session`. */
function emit(payload: Record<string, unknown>) {
  act(() => listeners.handlers.forEach((handler) => handler({ payload })));
}

const connects = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "rdp_connect").length;
const VIDEO_CLOSED_TEXT = /carries the remote desktop's picture closed/;

describe("the session's end after its socket closed (R3-001, R4-001)", () => {
  const ENDS = [
    ["signedOut", /^Signed out\.$/],
    ["signOutRefused", /The server did not end the session/],
    ["disconnected", /^Disconnected\. The remote session is still signed in\.$/],
    ["closed", /^The remote session ended\.$/],
  ] as const;

  it.each(ENDS)("shows %s when its event arrives after the socket closed", async (kind, text) => {
    const { socket } = await connected();
    socket.closed = true;
    act(() => socket.onClose?.());
    await settle();
    expect(screen.getByText(VIDEO_CLOSED_TEXT)).toBeTruthy();
    emit({ id: "rdp:pane-1", kind });
    await settle();
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByText(VIDEO_CLOSED_TEXT)).toBeNull();
  });

  it("shows a failure that arrives after the socket closed, instead of hiding it", async () => {
    const { socket } = await connected();
    socket.closed = true;
    act(() => socket.onClose?.());
    await settle();
    emit({ id: "rdp:pane-1", kind: "failed", error: { kind: "protocol", stage: "graphics" } });
    await settle();
    expect(document.querySelector(".rdp-pane")?.getAttribute("data-rdp-state")).toBe("error");
    expect(screen.getByText(/sent a picture PlexusTerm cannot draw/)).toBeTruthy();
    expect(screen.queryByText(VIDEO_CLOSED_TEXT)).toBeNull();
  });

  it("keeps a specific end when a videoClosed event comes after it", async () => {
    await connected();
    emit({ id: "rdp:pane-1", kind: "signedOut" });
    await settle();
    emit({ id: "rdp:pane-1", kind: "videoClosed" });
    await settle();
    expect(screen.getByText(/^Signed out\.$/)).toBeTruthy();
    expect(screen.queryByText(VIDEO_CLOSED_TEXT)).toBeNull();
  });
});

describe("Reconnect waits for the ended session to close (R4-002)", () => {
  /** `rdp_close` answers only when the test says so. */
  function slowClose(ticket: unknown) {
    const pending: { settle?: (ok: boolean) => void; fail?: (err: unknown) => void } = {};
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "rdp_connect") return { id: "rdp:pane-1", ...(ticket ? { video: ticket } : {}) };
      if (cmd === "rdp_close")
        return new Promise((resolve, reject) => {
          pending.settle = resolve;
          pending.fail = reject;
        });
      return null;
    });
    return pending;
  }

  const reconnect = () => screen.getByRole("button", { name: "Reconnect" }) as HTMLButtonElement;

  it.each([
    ["missing", null],
    ["refused", { port: 1, token: "rejected" }],
  ])("disables Reconnect until rdp_close settles when the ticket is %s", async (_case, ticket) => {
    const close = slowClose(ticket);
    render(<RdpView target={target} active tabKey="pane-1" />);
    await settle();
    expect(document.querySelector(".rdp-pane")?.getAttribute("data-rdp-state")).toBe("error");
    expect(reconnect().disabled).toBe(true);
    fireEvent.click(reconnect());
    await settle();
    expect(connects()).toBe(1);
    await act(async () => close.settle?.(true));
    await settle();
    expect(reconnect().disabled).toBe(false);
    fireEvent.click(reconnect());
    await settle();
    expect(connects()).toBe(2);
  });

  it("enables Reconnect when rdp_close fails, too", async () => {
    const close = slowClose(null);
    render(<RdpView target={target} active tabKey="pane-1" />);
    await settle();
    expect(reconnect().disabled).toBe(true);
    await act(async () => close.fail?.(new Error("gone")));
    await settle();
    expect(reconnect().disabled).toBe(false);
  });

  it("disables Reconnect until rdp_close settles after the socket closed", async () => {
    const close = slowClose(TICKET);
    const { socket } = await connected();
    socket.closed = true;
    act(() => socket.onClose?.());
    await settle();
    expect(reconnect().disabled).toBe(true);
    await act(async () => close.settle?.(false));
    await settle();
    expect(reconnect().disabled).toBe(false);
  });
});

describe("T9 verifier probes (L55)", () => {
  it("blur releases a held Shift on the remote", async () => {
    const { socket, keyboard } = await connected();
    act(() => keyboard.focus());
    fireEvent.keyDown(keyboard, { code: "ShiftLeft", key: "Shift", shiftKey: true });
    act(() => keyboard.blur());
    expect(events(socket.sent).slice(-1)[0]).toEqual([1, 1, 0x2a, 0, 0]);
  });

  it("leaves Ctrl+Alt+F2 to the OS: not prevented, nothing sent", async () => {
    const { socket, keyboard } = await connected();
    act(() => keyboard.focus());
    const pressed = fireEvent.keyDown(keyboard, { code: "F2", key: "F2", ctrlKey: true, altKey: true });
    expect(pressed).toBe(true);
    expect(events(socket.sent)).toEqual([]);
  });

  it("sends Pause as E1 1D then 45, pressed and released", async () => {
    const { socket, keyboard } = await connected();
    act(() => keyboard.focus());
    fireEvent.keyDown(keyboard, { code: "Pause", key: "Pause" });
    fireEvent.keyUp(keyboard, { code: "Pause", key: "Pause" });
    expect(events(socket.sent).filter(([kind]) => kind === 1).map(([, flags, code]) => [flags, code])).toEqual([
      [4, 0x1d],
      [0, 0x45],
      [5, 0x1d],
      [1, 0x45],
    ]);
  });

  it("sends the wheel down as -120 and right as +120", async () => {
    const { socket, desktop, keyboard } = await connected();
    act(() => keyboard.focus());
    fireEvent.wheel(desktop, { clientX: 1, clientY: 1, deltaY: 100, deltaMode: 0 });
    fireEvent.wheel(desktop, { clientX: 1, clientY: 1, deltaX: 100, deltaMode: 0 });
    expect(events(socket.sent).filter(([kind]) => kind === 5).map(([, flags, , , delta]) => [flags, delta])).toEqual([
      [0, -120],
      [1, 120],
    ]);
  });

  it("types 日 as a Unicode press and release", async () => {
    const { socket, keyboard } = await connected();
    act(() => keyboard.focus());
    fireEvent.compositionEnd(keyboard, { data: "日" });
    expect(events(socket.sent)).toEqual([
      [2, 0, 0x65e5, 0, 0],
      [2, 1, 0x65e5, 0, 0],
    ]);
  });

  it("drops pointer moves while the pane does not have the keyboard", async () => {
    const { socket, desktop } = await connected();
    fireEvent.pointerMove(desktop, { clientX: 3, clientY: 4, pointerId: 1 });
    await act(() => vi.advanceTimersByTimeAsync(MOVE_FLUSH_MS * 2));
    expect(events(socket.sent)).toEqual([]);
  });
});
