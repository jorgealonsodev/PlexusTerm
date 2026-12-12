// @vitest-environment jsdom
/**
 * What a VNC pane writes to the diagnostic log (S21, T19b): a failed connection with its codes, a
 * live session that ends in a failure, and a frame it had to drop. The typed password and the
 * server's own sentence for a rejected login are never in any of those lines.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { VncTarget } from "../sessions/types";
import { VncView } from "./VncView";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
const listeners = vi.hoisted(() => ({ handlers: [] as ((event: { payload: unknown }) => void)[] }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.handlers.push(handler);
    return () => {};
  }),
}));
/** The video socket the pane opens, so a test can feed it a frame. */
const sockets = vi.hoisted(() => ({
  opened: [] as { onFrame: (message: ArrayBuffer) => void; onClose?: () => void }[],
}));
vi.mock("../rdp/frameTransport", () => ({
  openVideo: (_ticket: unknown, handlers: { onFrame: (message: ArrayBuffer) => void; onClose?: () => void }) => {
    sockets.opened.push(handlers);
    return { send: () => {}, close: () => {} };
  },
}));

afterEach(() => {
  cleanup();
  listeners.handlers.length = 0;
  sockets.opened.length = 0;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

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

/** `vnc_connect` answers with `connect`; a saved password is reported by `hasSecret`. */
function backend(connect: (request: Record<string, unknown>) => unknown, hasSecret = false) {
  vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
    if (command === "secret_exists") return hasSecret;
    if (command === "secret_available") return true;
    if (command === "vnc_connect") return connect((args as { request: Record<string, unknown> }).request);
    if (command === "vnc_close") return true;
    return null;
  });
}

/** Every entry the pane wrote with `diag_log`, in order. */
const diagnostic = () =>
  vi.mocked(invoke).mock.calls
    .filter(([command]) => command === "diag_log")
    .map(([, args]) => args as { level: string; message: string });

const renderPane = () => render(<VncView target={target} active tabKey="pane-1" sessionId="r1" />);

/** One 1×1 rectangle at (0, 0): a valid `KIND_RECTS` message, sent before any `KIND_SIZE`. */
function rectFrame(): ArrayBuffer {
  const buffer = new ArrayBuffer(13 + 4 + 8 + 4);
  const view = new DataView(buffer);
  view.setUint8(0, 2);
  view.setUint32(13, 1, true);
  view.setUint16(17, 0, true);
  view.setUint16(19, 0, true);
  view.setUint16(21, 1, true);
  view.setUint16(23, 1, true);
  return buffer;
}

const settle = (ms = 30) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

describe("a VNC pane's diagnostic log", () => {
  it("logs a failed connection with its codes, never the typed password", async () => {
    let attempts = 0;
    backend(() => {
      attempts += 1;
      // The server asks for a password first, so the next attempt carries the one typed here.
      if (attempts === 1) throw { kind: "passwordRequired" };
      throw { kind: "unreachable", reason: "refused" };
    });
    renderPane();
    fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "hunter2-typed" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(diagnostic().length).toBeGreaterThan(0));

    const [entry] = diagnostic();
    expect(entry.level).toBe("error");
    expect(entry.message).toContain("vnc: ");
    expect(entry.message).toContain("10.0.0.5:5901");
    expect(entry.message).toContain("unreachable");
    expect(entry.message).toContain("reason=refused");
    expect(diagnostic().some(({ message }) => message.includes("hunter2-typed"))).toBe(false);
  });

  it("logs a live session that ends in a failure, without the server's own reason", async () => {
    backend(() => ({ id: "vnc:pane-1", video: TICKET }), true);
    renderPane();
    await settle();
    const handler = listeners.handlers[0];
    expect(handler).toBeTruthy();
    act(() =>
      handler?.({
        payload: {
          id: "vnc:pane-1",
          kind: "failed",
          error: { kind: "authFailed", reason: "the password hunter2-from-the-server is wrong" },
        },
      }),
    );
    await waitFor(() => expect(diagnostic().length).toBeGreaterThan(0));
    const [entry] = diagnostic();
    expect(entry.level).toBe("error");
    expect(entry.message).toContain("vnc: ");
    expect(entry.message).toContain("vnc:pane-1");
    expect(entry.message).toContain("kind=authFailed");
    // R6: the server's sentence is shown in the tab, and the log keeps only the code.
    expect(diagnostic().some(({ message }) => message.includes("hunter2-from-the-server"))).toBe(false);
  });

  it("logs a frame it had to drop, once per session", async () => {
    backend(() => ({ id: "vnc:pane-1", video: TICKET }), true);
    renderPane();
    await settle();
    const socket = sockets.opened[0];
    expect(socket).toBeTruthy();
    // A rectangle before the desktop's size says nothing about where it goes: it is dropped.
    act(() => {
      socket?.onFrame(rectFrame());
      socket?.onFrame(rectFrame());
    });
    const warned = diagnostic().filter(({ level }) => level === "warn");
    expect(warned).toHaveLength(1);
    expect(warned[0].message).toContain("vnc: ");
    expect(warned[0].message).toContain("frame");
  });

  it("logs a session that never got its video socket", async () => {
    backend(() => ({ id: "vnc:pane-1" }), true);
    renderPane();
    await waitFor(() => expect(diagnostic().length).toBeGreaterThan(0));
    const [entry] = diagnostic();
    expect(entry.level).toBe("error");
    expect(entry.message).toContain("vnc: ");
    expect(entry.message).toContain("video socket");
  });

  it("logs a changed certificate with its code, never its fingerprints", async () => {
    backend(() => {
      throw { kind: "certificateChanged", old: "AA:BB:CC", new: "DD:EE:FF" };
    });
    renderPane();
    await waitFor(() => expect(diagnostic().length).toBeGreaterThan(0));
    const [entry] = diagnostic();
    expect(entry.level).toBe("error");
    expect(entry.message).toContain("kind=certificateChanged");
    expect(diagnostic().some(({ message }) => message.includes("AA:BB:CC"))).toBe(false);
    expect(diagnostic().some(({ message }) => message.includes("DD:EE:FF"))).toBe(false);
  });

  it("logs a pin that could not be stored, code-only", async () => {
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === "secret_exists") return false;
      if (command === "vnc_connect") {
        throw {
          kind: "unknownHost",
          fingerprint: "AA:BB:CC",
          certificate: {
            subject: "CN=box.example",
            issuer: "CN=box.example",
            notBefore: "2026-01-01",
            notAfter: "2027-01-01",
            selfSigned: true,
          },
        };
      }
      if (command === "vnc_trust_host") throw { kind: "knownHosts", reason: "unwritable" };
      return null;
    });
    renderPane();
    fireEvent.click(await screen.findByText("Trust and connect"));
    await waitFor(() => expect(diagnostic().some(({ message }) => message.includes("kind=knownHosts"))).toBe(true));
    const entry = diagnostic().find(({ message }) => message.includes("kind=knownHosts"));
    expect(entry?.level).toBe("error");
    expect(entry?.message).toContain("vnc: ");
    expect(entry?.message).toContain("reason=unwritable");
    // The fingerprint and the certificate's own fields stay out of the log.
    expect(diagnostic().some(({ message }) => message.includes("AA:BB:CC"))).toBe(false);
    expect(diagnostic().some(({ message }) => message.includes("CN=box.example"))).toBe(false);
    expect(screen.getByText(/vnc_known_hosts\.json/)).toBeTruthy();
  });
});
