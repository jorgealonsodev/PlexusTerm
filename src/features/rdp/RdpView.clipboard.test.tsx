// @vitest-environment jsdom
/**
 * Slice 13 (R10): the pane tells the session when it holds the keyboard, which is when the
 * session shares the local clipboard with the remote desktop (`src-tauri/src/rdp/clipboard.rs`).
 * A pane that is not the active tab's, or is scrolled out of view, has no clipboard to share.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { RdpTarget } from "../sessions/types";
import { RdpView } from "./RdpView";
import { CONTROL_MESSAGE, FOCUS_PANE } from "./sessionControl";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
/** Every video socket the pane opened: what the pane sent on it. */
const sockets = vi.hoisted(() => ({
  opened: [] as { sent: ArrayBuffer[]; onFrame: (message: ArrayBuffer) => void; closed: boolean }[],
}));
vi.mock("./frameTransport", () => ({
  openVideo: (_ticket: unknown, handlers: { onFrame: (message: ArrayBuffer) => void }) => {
    const socket = { sent: [] as ArrayBuffer[], onFrame: handlers.onFrame, closed: false };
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

/** The focus reports the pane sent, oldest first. */
function focusReports(sent: ArrayBuffer[]): boolean[] {
  return sent
    .map((message) => new DataView(message))
    .filter((view) => view.getUint8(0) === CONTROL_MESSAGE.FOCUS)
    .map((view) => (view.getUint8(1) & FOCUS_PANE) !== 0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => fakeGl() as unknown as RenderingContext);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this instanceof HTMLCanvasElement) return new DOMRect(0, 0, 64, 32);
    return new DOMRect(0, 0, 800, 600);
  });
  vi.stubGlobal("requestAnimationFrame", (paint: () => void) => setTimeout(paint, 0));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(_callback: () => void) {}
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("devicePixelRatio", 1);
  vi.mocked(invoke).mockImplementation(async (cmd: string) =>
    cmd === "rdp_connect" ? { id: "rdp:pane-1", video: TICKET } : null,
  );
});

afterEach(() => {
  cleanup();
  sockets.opened.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(invoke).mockReset();
});

const settle = () => act(() => vi.advanceTimersByTimeAsync(20));

/** The `IntersectionObserver` callbacks of the rendered pane, so a test can take it out of view. */
const intersections = vi.hoisted(() => ({
  callbacks: [] as Array<(entries: Array<{ isIntersecting: boolean; intersectionRatio: number }>) => void>,
}));

/** Renders a connected pane showing a 64×32 desktop; returns its socket and keyboard. */
async function connected(active = true) {
  const view = render(<RdpView target={target} active={active} tabKey="pane-1" />);
  await settle();
  const socket = sockets.opened[0];
  act(() => socket.onFrame(sizeMessage(64, 32)));
  await settle();
  const keyboard = screen.getByLabelText("Remote desktop keyboard") as HTMLTextAreaElement;
  return { socket, keyboard, view };
}

describe("the clipboard's focus report (R10)", () => {
  it("says the pane has the keyboard when it is captured, and that it lost it when released", async () => {
    const { socket, keyboard } = await connected();
    expect(focusReports(socket.sent)).toEqual([]);
    act(() => keyboard.focus());
    expect(focusReports(socket.sent)).toEqual([true]);
    // The release chord gives the keyboard, and the clipboard, back.
    fireEvent.keyDown(keyboard, { code: "Home", key: "Home", ctrlKey: true, altKey: true });
    expect(focusReports(socket.sent)).toEqual([true, false]);
  });

  it("has no clipboard to share when the pane scrolls out of view, and reports the focus back", async () => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: (entries: Array<{ isIntersecting: boolean; intersectionRatio: number }>) => void) {
          intersections.callbacks.push(callback);
        }
        observe() {}
        disconnect() {}
      },
    );
    const { socket, keyboard } = await connected();
    act(() => keyboard.focus());
    expect(focusReports(socket.sent)).toEqual([true]);
    // The pane scrolled out of view (the observer's report): its clipboard is not shared.
    act(() => intersections.callbacks[0]?.([{ isIntersecting: false, intersectionRatio: 0 }]));
    expect(focusReports(socket.sent)).toEqual([true, false]);
    act(() => intersections.callbacks[0]?.([{ isIntersecting: true, intersectionRatio: 1 }]));
    expect(focusReports(socket.sent)).toEqual([true, false, true]);
    intersections.callbacks.length = 0;
  });

  it("has no clipboard to share while the whole page is hidden (L70 R3-focus-ignores-hidden-page)", async () => {
    const { socket, keyboard } = await connected();
    act(() => keyboard.focus());
    expect(focusReports(socket.sent)).toEqual([true]);
    // The window went to the background: the page is hidden but the tab is still the active one.
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(focusReports(socket.sent)).toEqual([true, false]);
    hidden.mockReturnValue(false);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(focusReports(socket.sent)).toEqual([true, false, true]);
    hidden.mockRestore();
  });

  it("has no clipboard to share while its tab is not the active one, and reports the focus back", async () => {
    const { socket, keyboard, view } = await connected();
    act(() => keyboard.focus());
    expect(focusReports(socket.sent)).toEqual([true]);
    // The tab goes to the background: the pane keeps its session, but not the clipboard.
    await act(async () => {
      view.rerender(<RdpView target={target} active={false} tabKey="pane-1" />);
    });
    expect(focusReports(socket.sent)).toEqual([true, false]);
    await act(async () => {
      view.rerender(<RdpView target={target} active tabKey="pane-1" />);
    });
    expect(focusReports(socket.sent)).toEqual([true, false, true]);
  });
});
