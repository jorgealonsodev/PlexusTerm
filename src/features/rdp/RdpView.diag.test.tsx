// @vitest-environment jsdom
/**
 * What an RDP pane writes to the diagnostic log (S21, T19b): a failed connection with its typed
 * codes, a live session that ends in a failure, and a session that never got its video socket. The
 * password the tab carried is never in any of those lines.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { RdpTarget } from "../sessions/types";
import { RdpView } from "./RdpView";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("./frameTransport", () => ({ openVideo: () => ({ send: () => {}, close: () => {} }) }));
const listeners = vi.hoisted(() => ({
  registered: [] as { event: string; handler: (event: { payload: unknown }) => void }[],
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.registered.push({ event, handler });
    return () => {};
  }),
}));

afterEach(() => {
  cleanup();
  listeners.registered.length = 0;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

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

const TICKET = { port: 4000, token: "ab".repeat(32) };

/** `rdp_connect` answers with `connect`; everything else the pane asks is quiet. */
function backend(connect: (request: Record<string, unknown>) => unknown, hasSecret = false) {
  vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
    if (command === "secret_exists") return hasSecret;
    if (command === "secret_available") return true;
    if (command === "rdp_connect") return connect((args as { request: Record<string, unknown> }).request);
    if (command === "rdp_close") return true;
    if (command === "rdp_known_hosts") return [];
    return null;
  });
}

/** Every entry the pane wrote with `diag_log`, in order. */
const diagnostic = () =>
  vi.mocked(invoke).mock.calls
    .filter(([command]) => command === "diag_log")
    .map(([, args]) => args as { level: string; message: string });

const renderPane = () => render(<RdpView target={target} active tabKey="pane-1" sessionId="r1" />);

const settle = (ms = 30) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

describe("an RDP pane's diagnostic log", () => {
  it("logs a failed connection with its codes, never the typed password", async () => {
    backend(() => {
      throw { kind: "unreachable", reason: "refused" };
    });
    renderPane();
    fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "hunter2-typed" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(diagnostic().length).toBeGreaterThan(0));

    const [entry] = diagnostic();
    expect(entry.level).toBe("error");
    expect(entry.message).toContain("rdp: ");
    expect(entry.message).toContain("desk.example:3389");
    expect(entry.message).toContain("unreachable");
    expect(entry.message).toContain("reason=refused");
    expect(diagnostic().some(({ message }) => message.includes("hunter2-typed"))).toBe(false);
  });

  it("logs a live session that ends in a failure, with the session id", async () => {
    backend(() => ({ id: "rdp:pane-1", video: TICKET }), true);
    renderPane();
    await settle();
    const session = listeners.registered.find(({ event }) => event === "rdp-session");
    expect(session).toBeTruthy();
    act(() =>
      session?.handler({ payload: { id: "rdp:pane-1", kind: "failed", error: { kind: "protocol", stage: "pathA" } } }),
    );
    await waitFor(() => expect(diagnostic().length).toBeGreaterThan(0));
    // The OpenH264 offer may warn first; the session's failure is the error entry.
    const entry = diagnostic().filter(({ level }) => level === "error").pop() ?? { level: "", message: "" };
    expect(entry.level).toBe("error");
    expect(entry.message).toContain("rdp: ");
    expect(entry.message).toContain("rdp:pane-1");
    expect(entry.message).toContain("kind=protocol");
    expect(entry.message).toContain("stage=pathA");
  });

  it("logs a session that never got its video socket", async () => {
    backend(() => ({ id: "rdp:pane-1" }), true);
    renderPane();
    await waitFor(() => expect(diagnostic().length).toBeGreaterThan(0));
    const [entry] = diagnostic();
    expect(entry.level).toBe("error");
    expect(entry.message).toContain("rdp: ");
    expect(entry.message).toContain("video socket");
  });

  it("says nothing about a connection the user cancelled", async () => {
    backend(() => {
      throw { kind: "cancelled" };
    });
    renderPane();
    fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "hunter2-typed" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await settle();
    expect(diagnostic()).toEqual([]);
  });
});
