// @vitest-environment jsdom
/**
 * A connected tab paints its desktop (PRD slice 8, Path B): the frames arrive on the session's video
 * socket (slice 9: opened with the ticket `rdp_connect` returns), are uploaded into the canvas's
 * WebGL texture, the desktop replaces the pane's text once it paints, and a reconnect ignores the
 * old session's frames.
 */
import { Profiler } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { RdpTarget } from "../sessions/types";
import { RdpView } from "./RdpView";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
/** The event handlers the pane registers: a test ends a session through them. */
const listeners = vi.hoisted(() => ({ handlers: [] as ((event: { payload: unknown }) => void)[] }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.handlers.push(handler);
    return () => {};
  }),
}));
/** Every video socket the pane opened, in order, with the handler the backend would feed. */
const channels = vi.hoisted(() => ({
  opened: [] as { ticket: unknown; onFrame: (message: ArrayBuffer) => void; closed: boolean }[],
}));
vi.mock("./frameTransport", () => ({
  openVideo: (ticket: unknown, handlers: { onFrame: (message: ArrayBuffer) => void }) => {
    const socket = { ticket, onFrame: handlers.onFrame, closed: false };
    channels.opened.push(socket);
    return {
      send: () => {},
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
  username: "alice",
  adminSession: false,
  resolution: "fit",
  scale: 100,
  mode: "embedded",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: true,
};

/** A WebGL context recording uploads and draws; every other call is a no-op. */
function fakeGl(overrides: Record<string, unknown> = {}) {
  const texImage2D = vi.fn();
  const texSubImage2D = vi.fn();
  const gl = new Proxy(
    {
      canvas: { width: 0, height: 0 },
      texImage2D,
      texSubImage2D,
      getParameter: () => 16384,
      ...overrides,
    } as Record<string, unknown>,
    {
      get: (object, key: string) =>
        key in object ? object[key] : key.toUpperCase() === key ? 1 : () => (key.startsWith("get") ? true : {}),
    },
  );
  return { gl, texImage2D, texSubImage2D };
}

function sizeMessage(width: number, height: number): ArrayBuffer {
  const buffer = new ArrayBuffer(17);
  const view = new DataView(buffer);
  view.setUint8(0, 1);
  view.setUint16(13, width, true);
  view.setUint16(15, height, true);
  return buffer;
}

function oneRect(): ArrayBuffer {
  const buffer = new ArrayBuffer(13 + 4 + 8 + 4);
  const view = new DataView(buffer);
  view.setUint8(0, 2);
  view.setUint32(13, 1, true);
  view.setUint16(21, 1, true);
  view.setUint16(23, 1, true);
  return buffer;
}

let gl: ReturnType<typeof fakeGl>;
beforeEach(() => {
  gl = fakeGl();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => gl.gl as unknown as RenderingContext,
  );
  vi.stubGlobal("requestAnimationFrame", (paint: () => void) => setTimeout(paint, 0));
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "rdp_connect") return { id: "rdp:pane-1", video: TICKET };
    return null;
  });
});

afterEach(() => {
  cleanup();
  channels.opened.length = 0;
  listeners.handlers.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(invoke).mockReset();
});

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

describe("painting the remote desktop (slice 8)", () => {
  it("opens the session's video socket with its ticket and paints its frames into the canvas", async () => {
    // No user name and TLS allowed: it connects at once, without a prompt.
    render(<RdpView target={{ ...target, username: undefined }} active tabKey="pane-1" />);
    await settle();
    expect(channels.opened).toHaveLength(1);
    expect(channels.opened[0].ticket).toEqual(TICKET);
    expect(screen.getByText("Connected. Waiting for the desktop…")).toBeTruthy();
    const desktop = screen.getByLabelText("Remote desktop") as HTMLCanvasElement;
    expect(desktop.hidden).toBe(true);

    act(() => {
      channels.opened[0].onFrame(sizeMessage(64, 32));
      channels.opened[0].onFrame(oneRect());
    });
    expect(gl.texImage2D).toHaveBeenCalledTimes(1);
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);
    expect(desktop.hidden).toBe(false);
    expect(screen.queryByText("Connected. Waiting for the desktop…")).toBeNull();
  });

  it("ignores the frames of an earlier session after reconnecting, and closes its socket", async () => {
    render(<RdpView target={{ ...target, username: undefined }} active tabKey="pane-1" />);
    await settle();
    // The server ends the session; the tab reconnects.
    act(() => listeners.handlers.forEach((handler) => handler({ payload: { id: "rdp:pane-1", kind: "closed" } })));
    expect(channels.opened[0].closed).toBe(true);
    act(() => screen.getByText("Reconnect").click());
    await settle();
    expect(channels.opened).toHaveLength(2);
    act(() => channels.opened[0].onFrame(sizeMessage(64, 32)));
    expect(gl.texImage2D).not.toHaveBeenCalled();
    act(() => channels.opened[1].onFrame(sizeMessage(64, 32)));
    expect(gl.texImage2D).toHaveBeenCalledTimes(1);
  });

  it("says so when the desktop is larger than the graphics card's textures (R3-002)", async () => {
    gl = fakeGl({ getParameter: () => 4096 });
    render(<RdpView target={{ ...target, username: undefined }} active tabKey="pane-1" />);
    await settle();
    act(() => channels.opened[0].onFrame(sizeMessage(5000, 10)));
    expect(
      screen.getByText(
        "This window cannot draw a 5000×10 desktop: the graphics card allows at most 4096 pixels on a side. The session stays connected; use Open in native client to see it.",
      ),
    ).toBeTruthy();
    expect((screen.getByLabelText("Remote desktop") as HTMLCanvasElement).hidden).toBe(true);
  });

  it("shows the no-WebGL notice when the painter's shaders do not build (R3-003)", async () => {
    gl = fakeGl({ getShaderParameter: () => false });
    render(<RdpView target={{ ...target, username: undefined }} active tabKey="pane-1" />);
    await settle();
    act(() => {
      channels.opened[0].onFrame(sizeMessage(64, 32));
      channels.opened[0].onFrame(oneRect());
    });
    expect(screen.getByText(/WebGL is not available/)).toBeTruthy();
    expect(gl.texImage2D).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Remote desktop") as HTMLCanvasElement).hidden).toBe(true);
  });

  it("drops the painter when the WebGL context is lost and rebuilds it when restored (R4-002)", async () => {
    render(<RdpView target={{ ...target, username: undefined }} active tabKey="pane-1" />);
    await settle();
    const desktop = screen.getByLabelText("Remote desktop") as HTMLCanvasElement;
    act(() => {
      channels.opened[0].onFrame(sizeMessage(64, 32));
      channels.opened[0].onFrame(oneRect());
    });
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);

    const lost = new Event("webglcontextlost", { cancelable: true });
    act(() => {
      desktop.dispatchEvent(lost);
    });
    expect(lost.defaultPrevented).toBe(true);
    const notice =
      "The graphics card was reset, so parts of the remote desktop may be missing: they come back as they change on the remote computer.";
    expect(screen.getByText(notice)).toBeTruthy();
    act(() => channels.opened[0].onFrame(oneRect()));
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1);

    act(() => {
      desktop.dispatchEvent(new Event("webglcontextrestored"));
    });
    // A new painter at the session's size, so the next change is drawn.
    expect(gl.texImage2D).toHaveBeenCalledTimes(2);
    expect(gl.texImage2D.mock.calls[1].slice(3, 5)).toEqual([64, 32]);
    act(() => channels.opened[0].onFrame(oneRect()));
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(2);
    expect(desktop.hidden).toBe(false);
    expect(screen.getByText(notice)).toBeTruthy();
  });

  it("says so when the window cannot draw, and stays connected", async () => {
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(() => null);
    render(<RdpView target={{ ...target, username: undefined }} active tabKey="pane-1" />);
    await settle();
    act(() => channels.opened[0].onFrame(sizeMessage(64, 32)));
    expect(screen.getByText(/WebGL is not available/)).toBeTruthy();
    expect(screen.getByText("Connected. Waiting for the desktop…")).toBeTruthy();
  });

  it("does not render the pane again for frames that change nothing it shows (A2)", async () => {
    let commits = 0;
    gl = fakeGl({ getParameter: () => 4096 });
    render(
      <Profiler id="pane" onRender={() => (commits += 1)}>
        <RdpView target={{ ...target, username: undefined }} active tabKey="pane-1" />
      </Profiler>,
    );
    await settle();
    act(() => channels.opened[0].onFrame(sizeMessage(5000, 10)));
    await settle();
    const refused = commits;
    act(() => {
      for (let i = 0; i < 5; i += 1) channels.opened[0].onFrame(sizeMessage(5000, 10));
      for (let i = 0; i < 5; i += 1) channels.opened[0].onFrame(oneRect());
    });
    await settle();
    expect(commits).toBe(refused);

    act(() => {
      channels.opened[0].onFrame(sizeMessage(64, 32));
      channels.opened[0].onFrame(oneRect());
    });
    await settle();
    const drawing = commits;
    act(() => {
      for (let i = 0; i < 5; i += 1) channels.opened[0].onFrame(oneRect());
    });
    await settle();
    expect(commits).toBe(drawing);
  });

  it("clears the too-large notice when a later size fits (R3-001)", async () => {
    gl = fakeGl({ getParameter: () => 4096 });
    render(<RdpView target={{ ...target, username: undefined }} active tabKey="pane-1" />);
    await settle();
    act(() => channels.opened[0].onFrame(sizeMessage(5000, 10)));
    expect(screen.getByText(/cannot draw a 5000×10 desktop/)).toBeTruthy();
    act(() => {
      channels.opened[0].onFrame(sizeMessage(64, 32));
      channels.opened[0].onFrame(oneRect());
    });
    expect(screen.queryByText(/cannot draw a 5000×10 desktop/)).toBeNull();
    expect((screen.getByLabelText("Remote desktop") as HTMLCanvasElement).hidden).toBe(false);
  });

  it("keeps the too-large explanation when the WebGL context is lost and restored (R3-003)", async () => {
    gl = fakeGl({ getParameter: () => 4096 });
    render(<RdpView target={{ ...target, username: undefined }} active tabKey="pane-1" />);
    await settle();
    act(() => channels.opened[0].onFrame(sizeMessage(5000, 10)));
    const desktop = screen.getByLabelText("Remote desktop") as HTMLCanvasElement;
    act(() => {
      desktop.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
    });
    expect(screen.getByText(/cannot draw a 5000×10 desktop/)).toBeTruthy();
    act(() => {
      desktop.dispatchEvent(new Event("webglcontextrestored"));
    });
    expect(screen.getByText(/cannot draw a 5000×10 desktop/)).toBeTruthy();
    expect(screen.queryByText(/graphics card was reset/)).toBeNull();
  });
});
