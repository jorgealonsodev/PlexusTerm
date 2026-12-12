// @vitest-environment jsdom
/**
 * Path A (PRD §8.1, P2, P3; slice 11): a tab asks its session to send H.264 only when this window
 * decodes it with WebCodecs; the messages go to the Worker's compositor; and when Path A cannot
 * draw (a `pathA` end, a decoder error) the tab reconnects once on Path B, remembers it for this
 * tab and says so, never looping.
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { RdpTarget } from "../sessions/types";
import { RdpView } from "./RdpView";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
const listeners = vi.hoisted(() => ({ handlers: [] as ((event: { payload: unknown }) => void)[] }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.handlers.push(handler);
    return () => {};
  }),
}));
const channels = vi.hoisted(() => ({
  opened: [] as {
    ticket: unknown;
    onFrame: (message: ArrayBuffer) => void;
    sent: ArrayBuffer[];
    closed: boolean;
  }[],
}));
vi.mock("./frameTransport", () => ({
  openVideo: (ticket: unknown, handlers: { onFrame: (message: ArrayBuffer) => void }) => {
    const socket = { ticket, onFrame: handlers.onFrame, sent: [] as ArrayBuffer[], closed: false };
    channels.opened.push(socket);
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
/** What this window's probe answers, and the tabs that already fell back. */
const video = vi.hoisted(() => ({
  capability: { path: "pathB", codec: null } as { path: string; codec: string | null },
  fellBack: new Set<string>(),
  remembered: [] as string[],
}));
vi.mock("./videoPath", () => ({
  VIDEO_PATH: { A: "pathA", B: "pathB" },
  videoCapability: async () => video.capability,
  pathAFellBack: (tabKey: string) => video.fellBack.has(tabKey),
  rememberPathAFallback: (tabKey: string) => {
    video.fellBack.add(tabKey);
    video.remembered.push(tabKey);
  },
}));
/** The Path A renderers the pane made, with the events they report to it. */
const renderers = vi.hoisted(() => ({
  made: [] as {
    codec: string;
    frames: ArrayBuffer[];
    disposed: number;
    hidden: boolean[];
    events: {
      onPresent?: () => void;
      onError?: (error: { kind: string; width?: number; height?: number; max?: number }) => void;
      onAck?: (ack: { frame: number; ts: bigint; presented: boolean }) => void;
    };
  }[],
}));
vi.mock("./pathARenderer", () => ({
  createPathARenderer: (options: {
    codec: string;
    events: {
      onPresent?: () => void;
      onError?: (error: { kind: string }) => void;
      onAck?: (ack: { frame: number; ts: bigint; presented: boolean }) => void;
    };
  }) => {
    const renderer = {
      codec: options.codec,
      frames: [] as ArrayBuffer[],
      disposed: 0,
      hidden: [] as boolean[],
      size: { width: 0, height: 0 },
      events: options.events,
      handle(message: ArrayBuffer) {
        renderer.frames.push(message);
        return true;
      },
      setHidden(hidden: boolean) {
        renderer.hidden.push(hidden);
      },
      dispose() {
        renderer.disposed += 1;
      },
    };
    renderers.made.push(renderer);
    return renderer;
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

const CONNECTED = "Connected. Waiting for the desktop…";
const PATH_B_NOTICE =
  "H.264 video could not be used here, so PlexusTerm connected to the remote desktop without it. The picture uses more bandwidth.";

/** Records every `rdp_connect` request, and answers with a ticket. */
function backend() {
  const connects: Record<string, unknown>[] = [];
  const closes: string[] = [];
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === "rdp_connect") {
      connects.push((args as { request: Record<string, unknown> }).request);
      return { id: "rdp:pane-1", video: TICKET };
    }
    if (cmd === "rdp_close") {
      closes.push((args as { id: string }).id);
      return true;
    }
    if (cmd === "secret_exists") return true;
    return null;
  });
  return { connects, closes };
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

function renderPane() {
  return render(<RdpView target={target} active tabKey="pane-1" sessionId="r1" />);
}

/** The pane's `rdp-session` listener, through which a test sends the backend's events. */
function sessionEvent(payload: unknown) {
  const listener = listeners.handlers[0];
  expect(listener).toBeTruthy();
  act(() => listener({ payload }));
}

function frame(): ArrayBuffer {
  const buffer = new ArrayBuffer(17);
  const view = new DataView(buffer);
  view.setUint8(0, 1);
  view.setUint16(13, 64, true);
  view.setUint16(15, 32, true);
  return buffer;
}

beforeEach(() => {
  video.capability = { path: "pathA", codec: "avc1.42E01E" };
  video.fellBack.clear();
  video.remembered.length = 0;
  renderers.made.length = 0;
  channels.opened.length = 0;
  listeners.handlers.length = 0;
});

afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockReset();
});

describe("Path A in a tab (slice 11)", () => {
  it("asks the session for H.264 only when this window decodes it (§8.1)", async () => {
    const { connects } = backend();
    renderPane();
    await settle();
    expect(connects[0].webCodecsH264).toBe(true);
    cleanup();

    video.capability = { path: "pathB", codec: null };
    renderPane();
    await settle();
    // Path B is the absence of the flag, as before.
    expect(connects[1].webCodecsH264).toBeUndefined();
  });

  it("hands the session's messages to the Path A renderer of this window's codec", async () => {
    backend();
    renderPane();
    await settle();
    act(() => channels.opened[0].onFrame(frame()));
    expect(renderers.made).toHaveLength(1);
    expect(renderers.made[0].codec).toBe("avc1.42E01E");
    expect(renderers.made[0].frames).toHaveLength(1);
  });

  it("reconnects on Path B once when the session ends on pathA, and says so", async () => {
    const { connects } = backend();
    renderPane();
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    sessionEvent({ kind: "failed", id: "rdp:pane-1", error: { kind: "protocol", stage: "pathA" } });
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    expect(connects).toHaveLength(2);
    expect(connects[0].webCodecsH264).toBe(true);
    // The retry is Path B, and the tab remembers the fallback.
    expect(connects[1].webCodecsH264).toBeUndefined();
    expect(video.remembered).toEqual(["pane-1"]);
    expect(await screen.findByText(PATH_B_NOTICE)).toBeTruthy();
    expect(renderers.made[0].disposed).toBe(1);
  });

  it("reconnects on Path B once when the decoder fails, closing the session it leaves behind", async () => {
    const { connects, closes } = backend();
    renderPane();
    await settle();
    act(() => channels.opened[0].onFrame(frame()));
    act(() => renderers.made[0].events.onError?.({ kind: "decoder" }));
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    expect(connects).toHaveLength(2);
    expect(connects[1].webCodecsH264).toBeUndefined();
    // The backend session was still open: it is closed before the new one takes its id.
    expect(closes).toEqual(["rdp:pane-1"]);
    expect(await screen.findByText(PATH_B_NOTICE)).toBeTruthy();
  });

  it("never asks again after falling back, and never loops (§8.1)", async () => {
    const { connects } = backend();
    renderPane();
    await settle();
    sessionEvent({ kind: "failed", id: "rdp:pane-1", error: { kind: "protocol", stage: "pathA" } });
    await settle();
    expect(connects).toHaveLength(2);
    // Path B itself fails on a pathA end (a server that cannot be shown): no third attempt.
    sessionEvent({ kind: "failed", id: "rdp:pane-1", error: { kind: "protocol", stage: "pathA" } });
    expect(await screen.findByText("The RDP negotiation failed.")).toBeTruthy();
    expect(connects).toHaveLength(2);
    // A manual Reconnect also stays on Path B.
    act(() => (screen.getByRole("button", { name: "Reconnect" }) as HTMLButtonElement).click());
    await settle();
    expect(connects).toHaveLength(3);
    expect(connects[2].webCodecsH264).toBeUndefined();
  });

  it("closes the session with an error when Path A sends what cannot be read (§9)", async () => {
    const { connects, closes } = backend();
    renderPane();
    await settle();
    act(() => channels.opened[0].onFrame(frame()));
    act(() => renderers.made[0].events.onError?.({ kind: "protocol" }));
    expect(
      await screen.findByText("The remote desktop sent a picture PlexusTerm cannot draw, so the session was closed."),
    ).toBeTruthy();
    expect(closes).toEqual(["rdp:pane-1"]);
    expect(connects).toHaveLength(1);
  });

  it("shows why a desktop too large for the textures cannot be drawn, and stays connected", async () => {
    const { connects } = backend();
    renderPane();
    await settle();
    act(() => channels.opened[0].onFrame(frame()));
    act(() => renderers.made[0].events.onError?.({ kind: "tooLarge", width: 5000, height: 10, max: 4096 }));
    expect(screen.getByText(/cannot draw a 5000×10 desktop/)).toBeTruthy();
    // Nothing is drawn: the pane says so and the session keeps running. Path B is bound by the
    // same graphics card's textures, so a reconnection would not draw it either.
    expect((screen.getByLabelText("Remote desktop") as HTMLCanvasElement).hidden).toBe(true);
    expect(connects).toHaveLength(1);
    expect(video.remembered).toEqual([]);
  });

  it("reconnects on Path B once when Path A's renderer cannot draw with WebGL (a webview's Worker)", async () => {
    const { connects, closes } = backend();
    renderPane();
    await settle();
    act(() => channels.opened[0].onFrame(frame()));
    act(() => renderers.made[0].events.onError?.({ kind: "noProgram" }));
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    expect(connects).toHaveLength(2);
    expect(connects[0].webCodecsH264).toBe(true);
    expect(connects[1].webCodecsH264).toBeUndefined();
    expect(closes).toEqual(["rdp:pane-1"]);
    expect(video.remembered).toEqual(["pane-1"]);
    expect(await screen.findByText(PATH_B_NOTICE)).toBeTruthy();
    expect(screen.queryByText(/WebGL is not available/)).toBeNull();
    expect(renderers.made[0].disposed).toBe(1);
    // A late report of the renderer it left behind does not connect a third time.
    act(() => renderers.made[0].events.onError?.({ kind: "noProgram" }));
    await settle();
    expect(connects).toHaveLength(2);
    expect(video.remembered).toEqual(["pane-1"]);
  });

  it("still says WebGL is not available when Path B cannot draw either, without connecting again", async () => {
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const { connects } = backend();
      renderPane();
      await settle();
      act(() => renderers.made[0].events.onError?.({ kind: "noProgram" }));
      expect(await screen.findByText(CONNECTED)).toBeTruthy();
      await settle();
      expect(connects).toHaveLength(2);
      // Path B's own canvas has no WebGL context either: the notice, as before, and no third try.
      act(() => channels.opened[1].onFrame(frame()));
      expect(screen.getByText(/WebGL is not available/)).toBeTruthy();
      await settle();
      expect(connects).toHaveLength(2);
      expect(renderers.made).toHaveLength(1);
    } finally {
      getContext.mockRestore();
    }
  });

  it("connects on Path B when the tab already fell back before it was shown", async () => {
    video.fellBack.add("pane-1");
    const { connects } = backend();
    renderPane();
    await settle();
    expect(connects[0].webCodecsH264).toBeUndefined();
    expect(renderers.made).toHaveLength(0);
  });
});

describe("acknowledgements and hidden panes in a tab (P4, P6; slice 12)", () => {
  it("writes every acknowledgement of the renderer on the session's socket, with its stamp", async () => {
    backend();
    renderPane();
    await settle();
    act(() => channels.opened[0].onFrame(frame()));
    expect(renderers.made).toHaveLength(1);
    act(() => renderers.made[0].events.onAck?.({ frame: 12, ts: 34n, presented: true }));
    const acks = channels.opened[0].sent.filter((message) => new Uint8Array(message)[0] === 3);
    expect(acks).toHaveLength(1);
    expect(Array.from(new Uint8Array(acks[0]))).toEqual([3, 12, 0, 0, 0, 34, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("tells the session the pane is on screen, and that it went away and came back", async () => {
    backend();
    const { rerender } = renderPane();
    await settle();
    // The first report of a connected pane: on screen, the page as it is.
    expect(Array.from(new Uint8Array(channels.opened[0].sent[0]))).toEqual([4, 1]);
    // Another tab is shown: the pane is hidden, and so is the compositor's painting.
    rerender(<RdpView target={target} active={false} tabKey="pane-1" sessionId="r1" />);
    await settle();
    const hidden = channels.opened[0].sent[channels.opened[0].sent.length - 1]!;
    expect(Array.from(new Uint8Array(hidden))).toEqual([4, 0]);
    expect(renderers.made[0].hidden[renderers.made[0].hidden.length - 1]).toBe(true);
    // Back on screen: the session resumes, and the compositor paints again.
    rerender(<RdpView target={target} active tabKey="pane-1" sessionId="r1" />);
    await settle();
    const shown = channels.opened[0].sent[channels.opened[0].sent.length - 1]!;
    expect(Array.from(new Uint8Array(shown))).toEqual([4, 1]);
    expect(renderers.made[0].hidden[renderers.made[0].hidden.length - 1]).toBe(false);
  });

  it("says the whole page is hidden when the document is", async () => {
    backend();
    renderPane();
    await settle();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const sent = channels.opened[0].sent[channels.opened[0].sent.length - 1]!;
    expect(Array.from(new Uint8Array(sent))).toEqual([4, 3]);
    hidden.mockRestore();
  });
});
