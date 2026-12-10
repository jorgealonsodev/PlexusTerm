// @vitest-environment jsdom
/**
 * A connected tab paints its desktop (PRD slice 8, Path B): the frame channel goes to
 * `rdp_connect` as `onFrame`, its messages are uploaded into the canvas's WebGL texture, the desktop
 * replaces the pane's text once it paints, and a reconnect ignores the old session's frames.
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { RdpTarget } from "../sessions/types";
import { RdpView } from "./RdpView";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
/** Every frame channel the pane opened, in order, with the handler the backend would feed. */
const channels = vi.hoisted(() => ({ opened: [] as { token: object; onFrame: (message: ArrayBuffer) => void }[] }));
vi.mock("./frameTransport", () => ({
  openFrameChannel: (onFrame: (message: ArrayBuffer) => void) => {
    const token = { channel: channels.opened.length };
    channels.opened.push({ token, onFrame });
    return token;
  },
}));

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
function fakeGl() {
  const texImage2D = vi.fn();
  const texSubImage2D = vi.fn();
  const gl = new Proxy(
    { canvas: { width: 0, height: 0 }, texImage2D, texSubImage2D, getParameter: () => 16384 } as Record<string, unknown>,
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
    if (cmd === "rdp_connect") return { id: "rdp:pane-1" };
    return null;
  });
});

afterEach(() => {
  cleanup();
  channels.opened.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(invoke).mockReset();
});

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

describe("painting the remote desktop (slice 8)", () => {
  it("passes the frame channel to rdp_connect and paints its frames into the canvas", async () => {
    // No user name and TLS allowed: it connects at once, without a prompt.
    render(<RdpView target={{ ...target, username: undefined }} active tabKey="pane-1" />);
    await settle();
    const connect = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === "rdp_connect");
    expect(connect?.[1]).toMatchObject({ onFrame: channels.opened[0].token });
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

  it("ignores the frames of an earlier attempt after reconnecting", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "rdp_connect") throw { kind: "unreachable", reason: "refused" };
      return null;
    });
    render(<RdpView target={{ ...target, username: undefined }} active tabKey="pane-1" />);
    await settle();
    vi.mocked(invoke).mockImplementation(async (cmd: string) => (cmd === "rdp_connect" ? { id: "rdp:pane-1" } : null));
    act(() => screen.getByText("Reconnect").click());
    await settle();
    expect(channels.opened).toHaveLength(2);
    act(() => channels.opened[0].onFrame(sizeMessage(64, 32)));
    expect(gl.texImage2D).not.toHaveBeenCalled();
    act(() => channels.opened[1].onFrame(sizeMessage(64, 32)));
    expect(gl.texImage2D).toHaveBeenCalledTimes(1);
  });

  it("says so when the window cannot draw, and stays connected", async () => {
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(() => null);
    render(<RdpView target={{ ...target, username: undefined }} active tabKey="pane-1" />);
    await settle();
    act(() => channels.opened[0].onFrame(sizeMessage(64, 32)));
    expect(screen.getByText(/WebGL is not available/)).toBeTruthy();
    expect(screen.getByText("Connected. Waiting for the desktop…")).toBeTruthy();
  });
});
