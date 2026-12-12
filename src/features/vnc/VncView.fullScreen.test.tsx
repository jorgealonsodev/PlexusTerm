// @vitest-environment jsdom
/**
 * T27 (L95): a connected VNC pane goes full screen as an RDP one does (`RemoteFullScreen.tsx`):
 * its tab's button or Ctrl+Alt+Enter (never sent to the remote; nothing drawn over the desktop), the window in full screen, the
 * connection bar shown only after the pointer rests on the top edge's handle for a second (the rest
 * of the top edge is the remote's), with Exit full screen and Disconnect, and the session's end
 * leaving full screen.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { VncTarget } from "../sessions/types";
import { VncView } from "./VncView";
import { FULL_SCREEN_BAR_REVEAL_MS } from "../rdp/RemoteFullScreen";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
const listeners = vi.hoisted(() => ({ handlers: [] as ((event: { payload: unknown }) => void)[] }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.handlers.push(handler);
    return () => {};
  }),
}));
const win = vi.hoisted(() => ({ setFullscreen: vi.fn(async (_on: boolean) => {}) }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setFullscreen: win.setFullscreen,
    isFullscreen: async () => true,
    onResized: async () => () => {},
  }),
}));
const sockets = vi.hoisted(() => ({
  opened: [] as { onFrame: (message: ArrayBuffer) => void; sent: ArrayBuffer[] }[],
}));
vi.mock("../rdp/frameTransport", () => ({
  openVideo: (_ticket: unknown, handlers: { onFrame: (message: ArrayBuffer) => void }) => {
    const socket = { onFrame: handlers.onFrame, sent: [] as ArrayBuffer[] };
    sockets.opened.push(socket);
    return { send: (message: ArrayBuffer) => socket.sent.push(message), close: () => {} };
  },
}));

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

function sizeMessage(width: number, height: number): ArrayBuffer {
  const buffer = new ArrayBuffer(17);
  const view = new DataView(buffer);
  view.setUint8(0, 1);
  view.setUint16(13, width, true);
  view.setUint16(15, height, true);
  return buffer;
}

/** The input events of every input batch the pane sent. */
function inputEvents(sent: ArrayBuffer[]): number[][] {
  const events: number[][] = [];
  for (const message of sent) {
    const view = new DataView(message);
    if (view.getUint8(0) !== 1) continue;
    for (let i = 0; i < view.getUint16(1, true); i += 1) {
      const at = 3 + i * 8;
      events.push([view.getUint8(at), view.getUint8(at + 1), view.getUint16(at + 2, true)]);
    }
  }
  return events;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () =>
      ({
        putImageData: vi.fn(),
        clearRect: vi.fn(),
        createImageData: vi.fn((width: number, height: number) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) })),
        drawImage: vi.fn(),
      }) as unknown as RenderingContext,
  );
  vi.mocked(invoke).mockImplementation(async (cmd: string) =>
    cmd === "vnc_connect" ? { id: "vnc:tab-1", video: { port: 41234, token: "ab".repeat(32) } } : null,
  );
});

afterEach(() => {
  cleanup();
  sockets.opened.length = 0;
  listeners.handlers.length = 0;
  win.setFullscreen.mockClear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(invoke).mockReset();
});

const settle = () => act(() => vi.advanceTimersByTimeAsync(20));
const handle = () => document.querySelector(".remote-fullscreen__handle") as HTMLElement | null;
const bar = () => screen.queryByRole("toolbar", { name: "Connection bar" });

/** Rests the pointer on the top edge's handle for `ms` (the reveal delay by default). */
async function hoverHandle(ms = FULL_SCREEN_BAR_REVEAL_MS) {
  const target = handle()!;
  fireEvent.mouseEnter(target);
  fireEvent.mouseMove(target, { clientX: 300, clientY: 0 });
  await act(() => vi.advanceTimersByTimeAsync(ms));
}
const isFull = () => (document.querySelector(".rdp-pane") as HTMLElement).classList.contains("rdp-pane--fullscreen");
const fullCalls = () => win.setFullscreen.mock.calls.map(([on]) => on);
const CHORD = { code: "Enter", key: "Enter", ctrlKey: true, altKey: true };

/** Enters full screen with Ctrl+Alt+Enter (the pane has no button of its own: the tab has it). */
async function enter() {
  fireEvent.keyDown(window, CHORD);
  await settle();
}

async function connected(overrides: Partial<VncTarget> = {}) {
  render(<VncView target={{ ...target, ...overrides }} active tabKey="tab-1" />);
  await settle();
  act(() => sockets.opened[0].onFrame(sizeMessage(100, 50)));
  await settle();
  return sockets.opened[0];
}

describe("full screen of a VNC pane (T27)", () => {
  it("draws nothing over the desktop: no Full screen button, no keyboard badge or lock", async () => {
    await connected();
    expect(screen.queryByRole("button", { name: "Full screen" })).toBeNull();
    expect(document.querySelector(".remote-fullscreen-button")).toBeNull();
    const keyboard = screen.getByLabelText("VNC desktop keyboard") as HTMLTextAreaElement;
    act(() => keyboard.focus());
    expect(screen.queryByText(/Keyboard captured/)).toBeNull();
    expect(screen.queryByLabelText(/Keyboard captured/)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(4000));
    expect(screen.queryByLabelText(/Keyboard captured/)).toBeNull();
    expect(document.querySelector(".rdp-pane__lock, .rdp-pane__badge")).toBeNull();
  });

  it("Ctrl+Alt+Enter puts the window in full screen; Exit full screen in the bar restores it", async () => {
    await connected();
    await enter();
    expect(isFull()).toBe(true);
    expect(fullCalls()).toEqual([true]);
    await hoverHandle();
    expect(bar()?.textContent).toContain("10.0.0.5");
    fireEvent.click(screen.getByRole("button", { name: "Exit full screen" }));
    await settle();
    expect(isFull()).toBe(false);
    expect(fullCalls()).toEqual([true, false]);
  });

  it("Ctrl+Alt+Enter toggles full screen while captured and sends nothing to the remote", async () => {
    const socket = await connected();
    const keyboard = screen.getByLabelText("VNC desktop keyboard") as HTMLTextAreaElement;
    act(() => keyboard.focus());
    fireEvent.keyDown(keyboard, CHORD);
    await settle();
    expect(isFull()).toBe(true);
    fireEvent.keyDown(keyboard, CHORD);
    await settle();
    expect(isFull()).toBe(false);
    expect(inputEvents(socket.sent)).toEqual([]);
  });

  it("Ctrl+Alt+Enter works in a view-only session, which has no keyboard field", async () => {
    await connected({ viewOnly: true });
    fireEvent.keyDown(window, CHORD);
    await settle();
    expect(isFull()).toBe(true);
    // A view-only session sends no keys: the bar offers no Ctrl+Alt+Del.
    await hoverHandle();
    expect(bar()).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ctrl+Alt+Del" })).toBeNull();
  });

  it("Disconnect in the bar closes the connection as the tab menu's does and leaves full screen", async () => {
    await connected();
    await enter();
    await hoverHandle();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await settle();
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "vnc_close")).toEqual([["vnc_close", { id: "vnc:tab-1" }]]);
    expect(document.querySelector("[data-vnc-state]")?.getAttribute("data-vnc-state")).toBe("disconnected");
    expect(isFull()).toBe(false);
    expect(fullCalls()).toEqual([true, false]);
  });

  it("the top edge outside the handle never shows the bar, and the pointer there is the remote's", async () => {
    const socket = await connected();
    const keyboard = screen.getByLabelText("VNC desktop keyboard") as HTMLTextAreaElement;
    const canvas = screen.getByLabelText("VNC remote desktop") as HTMLCanvasElement;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 50));
    act(() => keyboard.focus());
    await enter();
    expect(handle()).toBeTruthy();
    fireEvent.mouseMove(window, { clientX: 10, clientY: 0 });
    await act(() => vi.advanceTimersByTimeAsync(FULL_SCREEN_BAR_REVEAL_MS * 3));
    expect(bar()).toBeNull();
    expect(document.querySelector(".remote-fullscreen__shield")).toBeNull();
    const before = inputEvents(socket.sent).length;
    fireEvent.pointerDown(canvas, { button: 0, clientX: 10, clientY: 0 });
    fireEvent.pointerUp(canvas, { button: 0, clientX: 10, clientY: 0 });
    await settle();
    expect(inputEvents(socket.sent).length).toBeGreaterThan(before);
  });

  it("the bar shows only after a second on the handle", async () => {
    await connected();
    await enter();
    await hoverHandle(FULL_SCREEN_BAR_REVEAL_MS - 50);
    expect(bar()).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(bar()).toBeTruthy();
  });

  it("leaves full screen when the session ends", async () => {
    await connected();
    await enter();
    act(() => {
      for (const handler of listeners.handlers) handler({ payload: { id: "vnc:tab-1", kind: "closed" } });
    });
    await settle();
    expect(isFull()).toBe(false);
    expect(fullCalls()).toEqual([true, false]);
  });
});
