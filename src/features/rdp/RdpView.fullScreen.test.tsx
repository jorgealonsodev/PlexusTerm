// @vitest-environment jsdom
/**
 * T27 (L95): a connected RDP pane goes full screen from its tab's button, the tab menu, the palette
 * or Ctrl+Alt+Enter (captured or not, never sent to the remote); nothing of PlexusTerm's is drawn
 * over the desktop outside full screen: the window goes full screen and the pane covers it. The
 * connection bar slides down only when the pointer rests on the small handle at the top edge's
 * middle for a second (the rest of the top edge is the remote's: a remote browser's tabs stay
 * usable), takes the pointer away from the remote while it shows, and hides a moment after the
 * pointer leaves; it leaves full screen,
 * disconnects, or sends Ctrl+Alt+Del. Escape, the window manager, the tab going away and the
 * session ending all leave full screen too.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { RdpTarget } from "../sessions/types";
import { RdpView } from "./RdpView";
import { FULL_SCREEN_BAR_HIDE_MS, FULL_SCREEN_BAR_REVEAL_MS } from "./RemoteFullScreen";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
const listeners = vi.hoisted(() => ({ handlers: [] as ((event: { payload: unknown }) => void)[] }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.handlers.push(handler);
    return () => {};
  }),
}));
/** The Tauri window: what full screen asked of it, and its resize listeners. */
const win = vi.hoisted(() => ({
  setFullscreen: vi.fn(async (_on: boolean) => {}),
  full: true,
  resized: [] as (() => void)[],
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setFullscreen: win.setFullscreen,
    isFullscreen: async () => win.full,
    onResized: async (handler: () => void) => {
      win.resized.push(handler);
      return () => {
        win.resized = win.resized.filter((other) => other !== handler);
      };
    },
  }),
}));
const sockets = vi.hoisted(() => ({
  opened: [] as { onFrame: (message: ArrayBuffer) => void; sent: ArrayBuffer[] }[],
}));
vi.mock("./frameTransport", () => ({
  openVideo: (_ticket: unknown, handlers: { onFrame: (message: ArrayBuffer) => void }) => {
    const socket = { onFrame: handlers.onFrame, sent: [] as ArrayBuffer[] };
    sockets.opened.push(socket);
    return { send: (message: ArrayBuffer) => socket.sent.push(message), close: () => {} };
  },
}));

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

/** The input events the pane sent, as `[kind, flags, a, b, c]`. */
function events(sent: ArrayBuffer[]): number[][] {
  const out: number[][] = [];
  for (const message of sent) {
    const view = new DataView(message);
    if (view.getUint8(0) !== 1) continue;
    for (let i = 0; i < view.getUint16(1, true); i += 1) {
      const at = 3 + i * 8;
      out.push([view.getUint8(at), view.getUint8(at + 1), view.getUint16(at + 2, true), view.getUint16(at + 4, true)]);
    }
  }
  return out;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => fakeGl() as unknown as RenderingContext);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this instanceof HTMLCanvasElement) return new DOMRect(0, 0, 64, 32);
    return new DOMRect(0, 0, 800, 600);
  });
  vi.stubGlobal("requestAnimationFrame", (paint: () => void) => setTimeout(paint, 0));
  win.full = true;
  vi.mocked(invoke).mockImplementation(async (cmd: string) =>
    cmd === "rdp_connect" ? { id: "rdp:pane-1", video: { port: 41234, token: "ab".repeat(32) } } : null,
  );
});

afterEach(() => {
  cleanup();
  sockets.opened.length = 0;
  listeners.handlers.length = 0;
  win.resized = [];
  win.setFullscreen.mockClear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(invoke).mockReset();
});

const settle = () => act(() => vi.advanceTimersByTimeAsync(20));
const pane = () => document.querySelector(".rdp-pane") as HTMLElement;
const isFull = () => pane().classList.contains("rdp-pane--fullscreen");
const bar = () => screen.queryByRole("toolbar", { name: "Connection bar" });
const handle = () => document.querySelector(".remote-fullscreen__handle") as HTMLElement | null;
const shield = () => document.querySelector(".remote-fullscreen__shield");
const fullCalls = () => win.setFullscreen.mock.calls.map(([on]) => on);
const CHORD = { code: "Enter", key: "Enter", ctrlKey: true, altKey: true };

async function connected(props: { active?: boolean } = {}) {
  const view = render(<RdpView target={target} active={props.active ?? true} tabKey="pane-1" />);
  await settle();
  const socket = sockets.opened[0];
  act(() => socket.onFrame(sizeMessage(64, 32)));
  await settle();
  return {
    view,
    socket,
    keyboard: screen.getByLabelText("Remote desktop keyboard") as HTMLTextAreaElement,
    desktop: screen.getByLabelText("Remote desktop") as HTMLCanvasElement,
  };
}

/** Enters full screen with Ctrl+Alt+Enter (the pane has no button of its own: the tab has it). */
async function enter() {
  fireEvent.keyDown(window, CHORD);
  await settle();
}

/** Rests the pointer on the top edge's handle for `ms` (the reveal delay by default). */
async function hoverHandle(ms = FULL_SCREEN_BAR_REVEAL_MS) {
  const target = handle()!;
  fireEvent.mouseEnter(target);
  fireEvent.mouseMove(target, { clientX: 400, clientY: 0 });
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

describe("full screen of an RDP pane (T27)", () => {
  it("draws nothing over the desktop: no Full screen button, no keyboard badge or lock", async () => {
    const { keyboard } = await connected();
    expect(screen.queryByRole("button", { name: "Full screen" })).toBeNull();
    expect(document.querySelector(".remote-fullscreen-button")).toBeNull();
    act(() => keyboard.focus());
    expect(screen.queryByText(/Keyboard captured/)).toBeNull();
    expect(screen.queryByLabelText(/Keyboard captured/)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(4000));
    expect(screen.queryByLabelText(/Keyboard captured/)).toBeNull();
    expect(pane().querySelector(".rdp-pane__lock, .rdp-pane__badge")).toBeNull();
  });

  it("Ctrl+Alt+Enter puts the window in full screen and the pane over the whole window", async () => {
    await connected();
    expect(isFull()).toBe(false);
    await enter();
    expect(fullCalls()).toEqual([true]);
    expect(isFull()).toBe(true);
    // In full screen the button is gone: the connection bar leaves it.
    expect(screen.queryByRole("button", { name: "Full screen" })).toBeNull();
  });

  it("Ctrl+Alt+Enter while the keyboard is captured toggles full screen and never reaches the remote", async () => {
    const { socket, keyboard } = await connected();
    act(() => keyboard.focus());
    fireEvent.keyDown(keyboard, CHORD);
    await settle();
    expect(isFull()).toBe(true);
    expect(fullCalls()).toEqual([true]);
    fireEvent.keyUp(keyboard, CHORD);
    fireEvent.keyDown(keyboard, { ...CHORD, code: "NumpadEnter" });
    await settle();
    expect(isFull()).toBe(false);
    expect(fullCalls()).toEqual([true, false]);
    // Not one key event: neither Enter's scancode (0x1c) nor anything else was sent.
    expect(events(socket.sent)).toEqual([]);
  });

  it("Ctrl+Alt+Enter also works while the keyboard is not captured", async () => {
    await connected();
    fireEvent.keyDown(window, CHORD);
    await settle();
    expect(isFull()).toBe(true);
    expect(fullCalls()).toEqual([true]);
  });

  it("the top edge outside the handle never shows the bar, and the pointer there is the remote's", async () => {
    const { socket, keyboard, desktop } = await connected();
    act(() => keyboard.focus());
    await enter();
    expect(handle()).toBeTruthy();
    fireEvent.mouseMove(window, { clientX: 10, clientY: 0 });
    fireEvent.mouseMove(window, { clientX: 790, clientY: 0 });
    await act(() => vi.advanceTimersByTimeAsync(FULL_SCREEN_BAR_REVEAL_MS * 3));
    expect(bar()).toBeNull();
    expect(shield()).toBeNull();
    const before = events(socket.sent).length;
    fireEvent.pointerDown(desktop, { clientX: 10, clientY: 0, button: 0, pointerId: 1 });
    fireEvent.pointerMove(desktop, { clientX: 12, clientY: 0, pointerId: 1 });
    fireEvent.pointerUp(desktop, { clientX: 12, clientY: 0, button: 0, pointerId: 1 });
    await settle();
    expect(events(socket.sent).length).toBeGreaterThan(before);
  });

  it("clicking the handle shows the bar at once, and the click never reaches the remote", async () => {
    await connected();
    await enter();
    const socket = sockets.opened[0];
    const before = events(socket.sent).length;
    fireEvent.mouseEnter(handle()!);
    fireEvent.pointerDown(handle()!, { button: 0, clientX: 400, clientY: 2 });
    fireEvent.mouseDown(handle()!, { button: 0 });
    fireEvent.pointerUp(handle()!, { button: 0, clientX: 400, clientY: 2 });
    fireEvent.click(handle()!);
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(bar()).toBeTruthy();
    expect(events(socket.sent).length).toBe(before);
  });

  it("resting on the handle for less than a second does not show the bar", async () => {
    await connected();
    await enter();
    await hoverHandle(FULL_SCREEN_BAR_REVEAL_MS - 50);
    expect(bar()).toBeNull();
    fireEvent.mouseLeave(handle()!);
    await act(() => vi.advanceTimersByTimeAsync(FULL_SCREEN_BAR_REVEAL_MS * 2));
    expect(bar()).toBeNull();
    expect(shield()).toBeNull();
  });

  it("shows the connection bar after a second on the handle and hides it after the pointer leaves", async () => {
    await connected();
    await enter();
    expect(bar()).toBeNull();
    fireEvent.mouseMove(window, { clientX: 400, clientY: 300 });
    expect(bar()).toBeNull();
    await hoverHandle();
    const shown = bar()!;
    expect(shown).toBeTruthy();
    expect(shown.textContent).toContain("desk.example");
    expect(shield()).toBeTruthy();
    // Over the bar it stays.
    fireEvent.mouseLeave(handle()!);
    fireEvent.mouseEnter(shown);
    fireEvent.mouseMove(window, { clientX: 400, clientY: 20 });
    await act(() => vi.advanceTimersByTimeAsync(FULL_SCREEN_BAR_HIDE_MS * 2));
    expect(bar()).toBeTruthy();
    // Away from it, it hides a moment later.
    fireEvent.mouseLeave(shown);
    fireEvent.mouseMove(window, { clientX: 400, clientY: 300 });
    await act(() => vi.advanceTimersByTimeAsync(FULL_SCREEN_BAR_HIDE_MS - 50));
    expect(bar()).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(bar()).toBeNull();
    expect(shield()).toBeNull();
  });

  it("sends no pointer input to the remote while the bar shows", async () => {
    const { socket, keyboard, desktop } = await connected();
    act(() => keyboard.focus());
    await enter();
    await hoverHandle();
    expect(bar()).toBeTruthy();
    const before = events(socket.sent).length;
    fireEvent.pointerDown(desktop, { clientX: 10, clientY: 10, button: 0, pointerId: 1 });
    fireEvent.pointerMove(desktop, { clientX: 12, clientY: 12, pointerId: 1 });
    fireEvent.pointerUp(desktop, { clientX: 12, clientY: 12, button: 0, pointerId: 1 });
    await settle();
    expect(events(socket.sent).length).toBe(before);
  });

  it("Exit full screen restores the window and the pane", async () => {
    await connected();
    await enter();
    await hoverHandle();
    fireEvent.click(screen.getByRole("button", { name: "Exit full screen" }));
    await settle();
    expect(fullCalls()).toEqual([true, false]);
    expect(isFull()).toBe(false);
    expect(bar()).toBeNull();
  });

  it("Disconnect closes the connection as the tab menu's does, and leaves full screen", async () => {
    await connected();
    await enter();
    await hoverHandle();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await settle();
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "rdp_disconnect")).toEqual([
      ["rdp_disconnect", { id: "rdp:pane-1" }],
    ]);
    expect(fullCalls()).toEqual([true, false]);
    expect(isFull()).toBe(false);
  });

  it("Ctrl+Alt+Del in the bar is sent to the remote", async () => {
    const { socket } = await connected();
    await enter();
    await hoverHandle();
    fireEvent.click(screen.getByRole("button", { name: "Ctrl+Alt+Del" }));
    await settle();
    // Ctrl (0x1d), Alt (0x38), Delete (0x53 extended) down, then up.
    expect(events(socket.sent).map(([kind, flags, code]) => [kind, flags & 1, code])).toEqual([
      [1, 0, 0x1d],
      [1, 0, 0x38],
      [1, 0, 0x53],
      [1, 1, 0x53],
      [1, 1, 0x38],
      [1, 1, 0x1d],
    ]);
  });

  it("leaves full screen when the session ends", async () => {
    await connected();
    await enter();
    act(() => listeners.handlers.forEach((handler) => handler({ payload: { id: "rdp:pane-1", kind: "closed" } })));
    await settle();
    expect(fullCalls()).toEqual([true, false]);
    expect(isFull()).toBe(false);
  });

  it("Escape leaves full screen while the keyboard is not captured, and is the remote's while it is", async () => {
    const { keyboard } = await connected();
    await enter();
    act(() => keyboard.focus());
    fireEvent.keyDown(keyboard, { code: "Escape", key: "Escape" });
    await settle();
    expect(isFull()).toBe(true);
    act(() => keyboard.blur());
    fireEvent.keyDown(window, { code: "Escape", key: "Escape" });
    await settle();
    expect(isFull()).toBe(false);
    expect(fullCalls()).toEqual([true, false]);
  });

  it("leaves full screen when the window manager takes the window out of it", async () => {
    await connected();
    await enter();
    expect(win.resized).toHaveLength(1);
    win.full = false;
    act(() => win.resized.forEach((handler) => handler()));
    await settle();
    expect(isFull()).toBe(false);
  });

  it("leaves full screen when its tab is no longer the active one", async () => {
    const { view } = await connected();
    await enter();
    view.rerender(<RdpView target={target} active={false} tabKey="pane-1" />);
    await settle();
    expect(fullCalls()).toEqual([true, false]);
    view.rerender(<RdpView target={target} active tabKey="pane-1" />);
    await settle();
    expect(isFull()).toBe(false);
  });

  it("restores the window when the pane goes away in full screen", async () => {
    const { view } = await connected();
    await enter();
    view.unmount();
    await settle();
    expect(fullCalls()).toEqual([true, false]);
  });
});
