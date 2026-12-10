// @vitest-environment jsdom
/**
 * R12 (PRD slice 14): a connection that loses the network is retried by the tab itself, waiting 1,
 * 2, 5, 10 and then every 30 s, up to 10 attempts. The pane says the connection was lost, counts
 * down and offers **Reconnect now** and **Cancel**. Credentials, certificates, a host that refuses
 * the connection and the ends the user asked for are never retried.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { RdpTarget } from "../sessions/types";
import { RdpView } from "./RdpView";
import { RDP_RECONNECT_MAX_ATTEMPTS, reconnectDelayMs } from "./rdpReconnect";
import type { RdpTabStatus } from "./rdpSession";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
/** Every video socket the pane opened: a test hands it frames, or closes it. */
const sockets = vi.hoisted(() => ({
  opened: [] as { onFrame: (message: ArrayBuffer) => void; onClose?: () => void; sent: ArrayBuffer[]; closed: boolean }[],
}));
vi.mock("./frameTransport", () => ({
  openVideo: (_ticket: unknown, handlers: { onFrame: (message: ArrayBuffer) => void; onClose?: () => void }) => {
    const socket = { onFrame: handlers.onFrame, onClose: handlers.onClose, sent: [] as ArrayBuffer[], closed: false };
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

/** The session's first frame message: the desktop's size (`frames.rs` kind 1). */
function sizeMessage(width: number, height: number): ArrayBuffer {
  const buffer = new ArrayBuffer(17);
  const view = new DataView(buffer);
  view.setUint8(0, 1);
  view.setUint16(13, width, true);
  view.setUint16(15, height, true);
  return buffer;
}
/** The event listeners the pane registers: a test ends the session through its handler. */
const listeners = vi.hoisted(() => ({
  registered: [] as { event: string; handler: (event: { payload: unknown }) => void }[],
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.registered.push({ event, handler });
    return () => {};
  }),
}));

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  listeners.registered.length = 0;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
  vi.useRealTimers();
});

const TICKET = { port: 41234, token: "ab".repeat(32) };

const target: RdpTarget = {
  type: "rdp",
  host: "desk.example",
  port: 3389,
  username: "alice",
  domain: "CORP",
  adminSession: false,
  resolution: "fit",
  scale: 100,
  mode: "embedded",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: false,
};

const CONNECTED = "Connected. Waiting for the desktop…";

interface Backend {
  /** What `rdp_connect` answers (or the error it throws). */
  connect?: () => unknown;
}

/** Answers the pane's commands; `connects` records every `rdp_connect` request, in order. */
function backend({ connect = async () => ({ id: "rdp:pane-1", video: TICKET }) }: Backend = {}) {
  const connects: Record<string, unknown>[] = [];
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === "secret_exists") return true;
    if (cmd === "secret_available") return true;
    if (cmd === "rdp_connect") {
      connects.push((args as { request: Record<string, unknown> }).request);
      return connect();
    }
    if (cmd === "rdp_close") return true;
    return null;
  });
  return { connects };
}

/** Reports a session end the way the backend does. */
const endSession = (payload: Record<string, unknown>) =>
  act(() => {
    for (const { handler } of listeners.registered) handler({ payload: { id: "rdp:pane-1", ...payload } });
  });

const networkLoss = () => endSession({ kind: "failed", error: { kind: "unreachable", reason: "timeout" } });

const renderPane = (onStateChange?: (status: RdpTabStatus) => void) => {
  const result = render(
    <RdpView
      target={target}
      active
      tabKey="pane-1"
      sessionId="r1"
      {...(onStateChange ? { onStateChange } : {})}
    />,
  );
  return result;
};

const settle = async (ms = 20) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("a lost connection (R12)", () => {
  it("says the connection was lost, counts down, and retries by itself", async () => {
    const statuses: RdpTabStatus[] = [];
    const { connects } = backend();
    renderPane((status) => statuses.push(status));
    await settle();
    expect(screen.getByText(CONNECTED)).toBeTruthy();

    await act(async () => networkLoss());
    expect(screen.getByText("Connection lost")).toBeTruthy();
    expect(screen.getByText(/Reconnecting in 1 s \(attempt 1 of 10\)/)).toBeTruthy();
    expect(statuses[statuses.length - 1]).toEqual({ state: "reconnecting", attempt: 1 });

    await act(() => vi.advanceTimersByTimeAsync(reconnectDelayMs(0)));
    expect(connects).toHaveLength(2);
    // The credentials the session was connected with are used again: nothing is asked.
    expect(connects[1]).toEqual(connects[0]);
    await settle();
    expect(screen.getByText(CONNECTED)).toBeTruthy();
    expect(screen.queryByText("Connection lost")).toBeNull();
  });

  it("waits longer after each failed attempt, and counts them", async () => {
    backend({ connect: async () => Promise.reject({ kind: "unreachable", reason: "timeout" }) });
    renderPane();
    await settle();
    await act(async () => networkLoss());
    // Attempt 1 runs one second after the loss and fails: the wait for attempt 2 is 2 s.
    await act(() => vi.advanceTimersByTimeAsync(1000));
    await settle();
    expect(screen.getByText(/Reconnecting in 2 s \(attempt 2 of 10\)/)).toBeTruthy();
    // Still waiting 1.5 s later, and then attempt 2 fails too: the wait for attempt 3 is 5 s.
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(screen.getByText(/attempt 2 of 10/)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    await settle();
    expect(screen.getByText(/Reconnecting in 5 s \(attempt 3 of 10\)/)).toBeTruthy();
  });

  it("starts from the first wait again once the desktop is reached", async () => {
    // One attempt fails, the next connects and draws the desktop: the outage is over, so the drop
    // that follows starts from the first wait with all ten attempts.
    let attempt = 0;
    backend({
      connect: async () => {
        attempt += 1;
        if (attempt === 2) throw { kind: "unreachable", reason: "timeout" };
        return { id: "rdp:pane-1", video: TICKET };
      },
    });
    renderPane();
    await settle();
    await act(async () => networkLoss());
    await act(() => vi.advanceTimersByTimeAsync(reconnectDelayMs(0)));
    await settle();
    await act(() => vi.advanceTimersByTimeAsync(reconnectDelayMs(1)));
    await settle();
    expect(screen.getByText(CONNECTED)).toBeTruthy();
    await act(async () => {
      sockets.opened[sockets.opened.length - 1]?.onFrame(sizeMessage(64, 32));
    });
    await settle();
    await act(async () => networkLoss());
    expect(screen.getByText(/Reconnecting in 1 s \(attempt 1 of 10\)/)).toBeTruthy();
  });

  it("keeps counting when a reconnection never reaches the desktop", async () => {
    // The tab connects, loses the network, the first automatic attempt fails and the second
    // connects but the desktop never arrives; the session drops again: the outage continues at
    // attempt 3, it does not start over.
    let attempt = 0;
    backend({
      connect: async () => {
        attempt += 1;
        if (attempt === 2) throw { kind: "unreachable", reason: "timeout" };
        return { id: "rdp:pane-1", video: TICKET };
      },
    });
    renderPane();
    await settle();
    await act(async () => networkLoss());
    await act(() => vi.advanceTimersByTimeAsync(reconnectDelayMs(0)));
    await settle();
    await act(() => vi.advanceTimersByTimeAsync(reconnectDelayMs(1)));
    await settle();
    expect(screen.getByText(CONNECTED)).toBeTruthy();
    // No frame was ever drawn, and the connection goes away again.
    await act(async () => networkLoss());
    // One attempt was made and failed; the one that connected never drew, so it does not count as
    // reaching the desktop: the outage goes on at attempt 2, with the second wait, not the first.
    expect(screen.getByText(/Reconnecting in 2 s \(attempt 2 of 10\)/)).toBeTruthy();
  });

  it("starts over once a reconnection does reach the desktop", async () => {
    backend();
    renderPane();
    await settle();
    await act(async () => networkLoss());
    await act(() => vi.advanceTimersByTimeAsync(reconnectDelayMs(0)));
    await settle();
    await act(async () => {
      sockets.opened[sockets.opened.length - 1]?.onFrame(sizeMessage(64, 32));
    });
    await settle();
    await act(async () => networkLoss());
    expect(screen.getByText(/Reconnecting in 1 s \(attempt 1 of 10\)/)).toBeTruthy();
  });

  it("gives up after ten attempts, saying why the host cannot be reached", async () => {
    backend({ connect: async () => Promise.reject({ kind: "unreachable", reason: "timeout" }) });
    renderPane();
    await settle();
    await act(async () => networkLoss());
    for (let attempt = 0; attempt < RDP_RECONNECT_MAX_ATTEMPTS; attempt += 1) {
      await act(() => vi.advanceTimersByTimeAsync(reconnectDelayMs(attempt)));
      await settle();
    }
    expect(screen.queryByText("Connection lost")).toBeNull();
    expect(screen.getByText(/could not be reached/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
    const connects = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "rdp_connect");
    expect(connects).toHaveLength(1 + RDP_RECONNECT_MAX_ATTEMPTS);
  });

  it("retries at once at Reconnect now", async () => {
    const { connects } = backend();
    renderPane();
    await settle();
    await act(async () => networkLoss());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Reconnect now" }));
    });
    await settle();
    expect(connects).toHaveLength(2);
    await settle();
    expect(screen.getByText(CONNECTED)).toBeTruthy();
  });

  it("stops for good at Cancel (R12)", async () => {
    const { connects } = backend();
    renderPane();
    await settle();
    await act(async () => networkLoss());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    expect(screen.getByText(/Automatic reconnection stopped/)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(60000));
    await settle();
    expect(connects).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
  });

  it("never retries a rejected password, a changed certificate or a refusing host", async () => {
    for (const error of [
      { kind: "authFailed" },
      { kind: "certificateChanged", old: "aa", new: "bb" },
      { kind: "unreachable", reason: "refused" },
      { kind: "unknownHost", fingerprint: "aa", certificate: {} },
    ]) {
      listeners.registered.length = 0;
      cleanup();
      const { connects } = backend();
      renderPane();
      await settle();
      await act(async () => endSession({ kind: "failed", error }));
      expect(screen.queryByText("Connection lost"), error.kind).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(60000));
      expect(connects, error.kind).toHaveLength(1);
    }
  });

  it("never retries an end the user asked for", async () => {
    for (const kind of ["disconnected", "signedOut", "closed", "videoClosed"]) {
      listeners.registered.length = 0;
      cleanup();
      const { connects } = backend();
      renderPane();
      await settle();
      await act(async () => endSession({ kind }));
      expect(screen.queryByText("Connection lost"), kind).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(60000));
      expect(connects, kind).toHaveLength(1);
    }
  });
});
