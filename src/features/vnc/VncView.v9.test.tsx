// @vitest-environment jsdom
/**
 * V9 (R12, R13, R14b, §9) and carried L90 advisory #1 in `VncView.tsx`:
 * - Focus gating (`[5, 1]` / `[5, 0]`) for clipboard privacy, excluding hidden pages and inactive tabs.
 * - One-time dismissible Latin-1 replacement notice.
 * - Live view-only toggling without reconnecting (badge, input queue, Send keys gating).
 * - Live clipboard toggling and `clipboardAvailable` reporting.
 * - DesktopName reporting (initial `vnc_connect` and live `vnc-session` `desktopName` event).
 * - L90 advisory #1: clearing cached tunnel trust/logins when `tunnelVia` changes in-place.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { LibrarySession } from "../sessions/library";
import type { VncTarget } from "../sessions/types";
import { VncView } from "./VncView";
import { SEND_KEYS, SEND_RESULT, sendVncKeys } from "./vncKeys";
import { CONTROL_MESSAGE, FOCUS_PANE } from "../rdp/sessionControl";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
const listeners = vi.hoisted(() => ({ handlers: [] as ((event: { payload: unknown }) => void)[] }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.handlers.push(handler);
    return () => {};
  }),
}));
const sockets = vi.hoisted(() => ({
  opened: [] as {
    sent: ArrayBuffer[];
    closed: boolean;
  }[],
}));
vi.mock("../rdp/frameTransport", () => ({
  openVideo: () => {
    const socket = { sent: [] as ArrayBuffer[], closed: false };
    sockets.opened.push(socket);
    return {
      send: (message: ArrayBuffer) => socket.sent.push(message),
      close: () => {
        socket.closed = true;
      },
    };
  },
}));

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

const settle = () => act(async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
});

const focusMessages = (sent: ArrayBuffer[]) =>
  sent
    .map((buf) => new Uint8Array(buf))
    .filter((bytes) => bytes.length === 2 && bytes[0] === CONTROL_MESSAGE.FOCUS)
    .map((bytes) => bytes[1]);

const lastFocus = (sent: ArrayBuffer[]) => {
  const list = focusMessages(sent);
  return list[list.length - 1];
};

beforeEach(() => {
  listeners.handlers.length = 0;
  sockets.opened.length = 0;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "vnc_connect") return { id: "vnc:t1", desktopName: "Workstation", video: TICKET };
    if (cmd === "vnc_stats") {
      return {
        quality: "auto",
        level: "high",
        serverBound: false,
        clipboardEnabled: true,
        clipboardExtended: true,
        clipboardAvailable: true,
        clipboardLatin1Replaced: false,
      };
    }
    return true;
  });
});

afterEach(() => {
  cleanup();
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
});

describe("VNC V9 pane behaviour (R12, R13, §9)", () => {
  it("reports focus [5, 1] on capture and [5, 0] on release, hidden page, or inactive tab", async () => {
    const { rerender } = render(<VncView target={target} active tabKey="t1" />);
    await settle();
    const socket = sockets.opened[0];
    expect(socket).toBeTruthy();

    // Focus the keyboard textarea -> sends [5, 1].
    const textarea = screen.getByLabelText("VNC desktop keyboard");
    fireEvent.focus(textarea);
    expect(lastFocus(socket.sent)).toBe(FOCUS_PANE);

    // Document becomes hidden -> sends [5, 0].
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(lastFocus(socket.sent)).toBe(0);

    // Document becomes visible again while captured -> sends [5, 1].
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(lastFocus(socket.sent)).toBe(FOCUS_PANE);

    // Tab becomes inactive -> sends [5, 0].
    rerender(<VncView target={target} active={false} tabKey="t1" />);
    expect(lastFocus(socket.sent)).toBe(0);

    // Tab becomes active again -> sends [5, 1], then blur -> sends [5, 0].
    rerender(<VncView target={target} active tabKey="t1" />);
    expect(lastFocus(socket.sent)).toBe(FOCUS_PANE);
    fireEvent.blur(textarea);
    expect(lastFocus(socket.sent)).toBe(0);
  });

  it("shows a one-time dismissible notice when classic Latin-1 replaces clipboard characters (R12)", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "vnc_connect") return { id: "vnc:t1", desktopName: "", video: TICKET };
      if (cmd === "vnc_stats") {
        return {
          quality: "auto",
          level: "high",
          serverBound: false,
          clipboardEnabled: true,
          clipboardExtended: false,
          clipboardAvailable: true,
          clipboardLatin1Replaced: true,
        };
      }
      return true;
    });
    render(<VncView target={target} active tabKey="t1" />);
    await settle();
    expect(screen.getByText(/Latin-1/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/Latin-1/i)).toBeNull();
  });

  it("toggles view-only live without reconnecting, updating badge and Send keys gating (R13)", async () => {
    const { rerender } = render(<VncView target={target} active tabKey="t1" viewOnly={false} />);
    await settle();
    expect(screen.queryByText(/View only/i)).toBeNull();
    expect(sendVncKeys("vnc:t1", { kind: SEND_KEYS.CTRL_ALT_DEL })).toBe(SEND_RESULT.SENT);

    // Toggle to view-only live.
    rerender(<VncView target={target} active tabKey="t1" viewOnly />);
    await settle();
    expect(invoke).toHaveBeenCalledWith("vnc_set_view_only", { id: "vnc:t1", viewOnly: true });
    expect(screen.getByText(/View only/i)).toBeTruthy();
    expect(sendVncKeys("vnc:t1", { kind: SEND_KEYS.CTRL_ALT_DEL })).toBe(SEND_RESULT.VIEW_ONLY);
    expect(sockets.opened).toHaveLength(1);

    // Toggle back to interactive live.
    rerender(<VncView target={target} active tabKey="t1" viewOnly={false} />);
    await settle();
    expect(invoke).toHaveBeenCalledWith("vnc_set_view_only", { id: "vnc:t1", viewOnly: false });
    expect(screen.queryByText(/View only/i)).toBeNull();
    expect(sendVncKeys("vnc:t1", { kind: SEND_KEYS.CTRL_ALT_DEL })).toBe(SEND_RESULT.SENT);
    expect(sockets.opened).toHaveLength(1);
  });

  it("toggles clipboard live and reports clipboardAvailable upward (R12)", async () => {
    const onClipboardAvailability = vi.fn();
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "vnc_connect") return { id: "vnc:t1", desktopName: "", video: TICKET };
      if (cmd === "vnc_stats") {
        return {
          quality: "auto",
          level: "high",
          serverBound: false,
          clipboardEnabled: true,
          clipboardExtended: true,
          clipboardAvailable: false,
          clipboardLatin1Replaced: false,
        };
      }
      return true;
    });
    const { rerender } = render(
      <VncView target={target} active tabKey="t1" clipboard onClipboardAvailability={onClipboardAvailability} />,
    );
    await settle();
    expect(onClipboardAvailability).toHaveBeenCalledWith(false);

    rerender(
      <VncView target={target} active tabKey="t1" clipboard={false} onClipboardAvailability={onClipboardAvailability} />,
    );
    await settle();
    expect(invoke).toHaveBeenCalledWith("vnc_set_clipboard", { id: "vnc:t1", enabled: false });
  });

  it("reports initial and live desktopName without disconnecting (R13)", async () => {
    const onDesktopName = vi.fn();
    render(<VncView target={target} active tabKey="t1" onDesktopName={onDesktopName} />);
    await settle();
    expect(onDesktopName).toHaveBeenCalledWith("Workstation");

    act(() => {
      for (const handler of listeners.handlers) {
        handler({ payload: { id: "vnc:t1", kind: "desktopName", name: "Build Box" } });
      }
    });
    expect(onDesktopName).toHaveBeenLastCalledWith("Build Box");
    // Session must remain connected (not closed by the event).
    expect(document.querySelector('[data-vnc-state="connected"]')).not.toBeNull();
  });

  it("clears cached SSH tunnel trust and login when tunnelVia changes in-place (L90 #1)", async () => {
    const sshA: LibrarySession = {
      kind: "ssh",
      id: "ssh-a",
      name: "Host A",
      folder: "",
      host: "a.example",
      port: 22,
      username: "alice",
      auth: { method: "password" },
    };
    const sshB: LibrarySession = {
      kind: "ssh",
      id: "ssh-b",
      name: "Host B",
      folder: "",
      host: "b.example",
      port: 22,
      username: "bob",
      auth: { method: "password" },
    };
    const vncA: LibrarySession = {
      kind: "vnc",
      id: "vnc-1",
      name: "Tunnelled",
      folder: "",
      host: "127.0.0.1",
      port: 5901,
      mode: "embedded",
      security: "ssh-tunnel",
      tunnelVia: "ssh-a",
      quality: "auto",
      viewOnly: false,
      sharedSession: true,
      clipboard: true,
      scaling: "fit",
    };

    let attempt = 0;
    const connectRequests: unknown[] = [];
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "secret_exists") return false;
      if (cmd === "vnc_connect") {
        attempt += 1;
        connectRequests.push((args as { request: unknown }).request);
        if (attempt === 1) throw { kind: "sshHostKey", host: "a.example", fingerprint: "SHA256:aaa" };
        if (attempt === 2) throw { kind: "sshTunnel", reason: "secretMissing" };
        if (attempt === 3) throw { kind: "connection", reason: "closed" };
        return { id: "vnc:t1", desktopName: "OK", video: TICKET };
      }
      return null;
    });

    const tunnelTarget: VncTarget = { ...target, host: "127.0.0.1", security: "ssh-tunnel", tunnelVia: "ssh-a" };
    const { rerender } = render(
      <VncView target={tunnelTarget} active tabKey="t1" sessionId="vnc-1" sessions={[sshA, sshB, vncA]} />,
    );
    await settle();

    // Trust Host A's SSH key.
    fireEvent.click(screen.getByRole("button", { name: "Trust and connect" }));
    await settle();

    // Enter Host A's SSH password.
    const pwInput = screen.getByLabelText("Password");
    fireEvent.change(pwInput, { target: { value: "secret-for-a" } });
    fireEvent.submit(pwInput.closest("form")!);
    await settle();

    // Now edit the saved VNC session's tunnelVia to ssh-b in-place and click Reconnect.
    const vncB: LibrarySession = { ...vncA, tunnelVia: "ssh-b" };
    rerender(
      <VncView target={tunnelTarget} active tabKey="t1" sessionId="vnc-1" sessions={[sshA, sshB, vncB]} />,
    );
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await settle();

    const lastRequest = connectRequests[connectRequests.length - 1] as {
      tunnel?: { host: string; trustedFingerprint?: string; auth?: { method: string; password?: string } };
    };
    expect(lastRequest.tunnel?.host).toBe("b.example");
    // Host A's trustedFingerprint and password MUST NOT leak to Host B.
    expect(lastRequest.tunnel?.trustedFingerprint).toBeUndefined();
    expect(lastRequest.tunnel?.auth?.password).toBeUndefined();
  });
});
