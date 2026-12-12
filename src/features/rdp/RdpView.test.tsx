// @vitest-environment jsdom
/**
 * The embedded RDP session of a tab (PRD slice 7): it connects with the saved password or asks for
 * one, asks before trusting an unknown certificate (R6a), refuses a changed key (R6b), reopens the
 * prompt for a rejected password (R6c), shows the waiting text (R14a) and disconnects when the tab
 * goes away.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { RdpTarget } from "../sessions/types";
import { RdpView } from "./RdpView";
import type { RdpTabStatus } from "./rdpSession";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
/** The session's video socket (slice 9): an open one, so a connected pane stays connected (L55). */
vi.mock("./frameTransport", () => ({ openVideo: () => ({ send: () => {}, close: () => {} }) }));
/** The event listeners the pane registers: a test sends an event through its handler. */
const listeners = vi.hoisted(() => ({
  registered: [] as { event: string; handler: (event: { payload: unknown }) => void; stop: () => void }[],
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    const stop = vi.fn();
    listeners.registered.push({ event, handler, stop });
    return stop;
  }),
}));

afterEach(() => {
  cleanup();
  listeners.registered.length = 0;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
  vi.useRealTimers();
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

const CONNECTED = "Connected. Waiting for the desktop…";
const FINGERPRINT = "C4:24:86:5A:D2:8F:1F:B8:41:EF:6C:1F:21:F5:D8:58:DA:1C:12:D7:3E:B0:E1:24:1E:43:22:17:82:AF:A6:55";
const CERTIFICATE = {
  subject: "CN=desk.example",
  issuer: "CN=desk.example",
  notBefore: "2026-01-01T00:00:00Z",
  notAfter: "2036-01-01T00:00:00Z",
  selfSigned: true,
};

interface Backend {
  /** Whether a password is saved for the session. */
  hasSecret?: boolean;
  /** What `rdp_connect` does: return the session, or throw a typed error. */
  connect?: (request: Record<string, unknown>) => unknown;
  /** What `rdp_known_hosts` answers. */
  hosts?: unknown;
}

/** Answers the pane's commands; `connects` records every `rdp_connect` request, in order. */
function backend({ hasSecret = false, connect = async () => ({ id: "rdp:pane-1", video: { port: 4000, token: "ab".repeat(32) } }), hosts = [] }: Backend = {}) {
  const connects: Record<string, unknown>[] = [];
  const closes: string[] = [];
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === "secret_exists") return hasSecret;
    if (cmd === "secret_available") return true;
    if (cmd === "rdp_connect") {
      const request = (args as { request: Record<string, unknown> }).request;
      connects.push(request);
      return connect(request);
    }
    if (cmd === "rdp_close") {
      closes.push((args as { id: string }).id);
      return true;
    }
    if (cmd === "rdp_known_hosts") return hosts;
    return null;
  });
  return { connects, closes };
}

const renderPane = (
  props: Partial<{
    active: boolean;
    onOpenSettings: () => void;
    onOpenNative: () => void;
    onStateChange: (status: RdpTabStatus) => void;
  }> = {},
) => {
  const onOpenSettings = props.onOpenSettings ?? vi.fn();
  const onOpenNative = props.onOpenNative ?? vi.fn();
  const result = render(
    <RdpView
      target={target}
      active={props.active ?? true}
      tabKey="pane-1"
      sessionId="r1"
      onOpenSettings={onOpenSettings}
      onOpenNative={onOpenNative}
      {...(props.onStateChange ? { onStateChange: props.onStateChange } : {})}
    />,
  );
  return { ...result, onOpenSettings, onOpenNative };
};
const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const passwordField = () => screen.getByLabelText("Password") as HTMLInputElement;

describe("an embedded RDP session (slice 7)", () => {
  it("connects with the password saved for the session, without asking", async () => {
    const { connects } = backend({ hasSecret: true });
    renderPane();
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    expect(connects).toEqual([{ id: "rdp:pane-1", target, sessionId: "r1" }]);
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("does not connect before the tab is shown (R4)", async () => {
    const { connects } = backend({ hasSecret: true });
    renderPane({ active: false });
    await settle();
    expect(connects).toEqual([]);
  });

  it("asks for the password when none is saved, and saves a ticked one (R18)", async () => {
    const { connects } = backend({
      connect: async (request) => {
        expect(request.password).toBe("s3cret");
        return { id: "rdp:pane-1", video: { port: 4000, token: "ab".repeat(32) } };
      },
    });
    renderPane();
    expect(await screen.findByRole("heading", { name: "Password for CORP\\alice@desk.example" })).toBeTruthy();
    fireEvent.change(passwordField(), { target: { value: "s3cret" } });
    // The box stays disabled until `secret_available` answers (secrets.ts): ticking it before that
    // is a no-op and the session would be asked again without saving anything.
    const save = screen.getByLabelText<HTMLInputElement>("Save password in the system keyring");
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    expect(connects).toHaveLength(1);
    expect(connects[0].password).toBe("s3cret");
    expect(connects[0].storage).toEqual({
      action: "remember",
      sessionId: "r1",
      label: "PlexusTerm: alice@desk.example:3389",
    });
  });

  it("asks before trusting an unknown certificate, and Connect once stores nothing (R6a)", async () => {
    let attempt = 0;
    const { connects } = backend({
      hasSecret: true,
      connect: async () => {
        attempt += 1;
        if (attempt === 1) throw { kind: "unknownHost", fingerprint: FINGERPRINT, certificate: CERTIFICATE };
        return { id: "rdp:pane-1", video: { port: 4000, token: "ab".repeat(32) } };
      },
    });
    renderPane();
    const prompt = await screen.findByRole("dialog", { name: "The certificate of desk.example:3389 is not known yet" });
    // Everything R6a asks for.
    // The subject and the issuer are the same in this self-signed certificate.
    expect(within(prompt).getAllByText(CERTIFICATE.subject)).toHaveLength(2);
    expect(within(prompt).getByText(/2026-01-01T00:00:00Z/)).toBeTruthy();
    expect(within(prompt).getByText(/2036-01-01T00:00:00Z/)).toBeTruthy();
    expect(within(prompt).getByText(FINGERPRINT)).toBeTruthy();
    expect(within(prompt).getByText(/self-signed/)).toBeTruthy();
    expect(connects).toHaveLength(1);
    expect(connects[0].trustedFingerprint).toBeUndefined();
    fireEvent.click(within(prompt).getByRole("button", { name: "Connect once" }));
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    expect(connects).toHaveLength(2);
    expect(connects[1].trustedFingerprint).toBe(FINGERPRINT);
    expect(connects[1].trust).toBe("once");
    expect(connects[1].storage).toBeUndefined();
  });

  it("stores the pin with Trust and connect (R6a)", async () => {
    let attempt = 0;
    const { connects } = backend({
      hasSecret: true,
      connect: async () => {
        attempt += 1;
        if (attempt === 1) throw { kind: "unknownHost", fingerprint: FINGERPRINT, certificate: CERTIFICATE };
        return { id: "rdp:pane-1", video: { port: 4000, token: "ab".repeat(32) } };
      },
    });
    renderPane();
    fireEvent.click(await screen.findByRole("button", { name: "Trust and connect" }));
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    expect(connects[1]).toMatchObject({ trustedFingerprint: FINGERPRINT, trust: "always" });
  });

  it("retries the certificate prompt with the password just typed (R6a)", async () => {
    let attempt = 0;
    const { connects } = backend({
      connect: async () => {
        attempt += 1;
        if (attempt === 1) throw { kind: "unknownHost", fingerprint: FINGERPRINT, certificate: CERTIFICATE };
        return { id: "rdp:pane-1", video: { port: 4000, token: "ab".repeat(32) } };
      },
    });
    renderPane();
    fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "typed" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    fireEvent.click(await screen.findByRole("button", { name: "Trust and connect" }));
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    expect(connects[1]).toMatchObject({ password: "typed", trustedFingerprint: FINGERPRINT });
  });

  it("cancels the trust prompt without connecting at all", async () => {
    const { connects, closes } = backend({
      hasSecret: true,
      connect: async () => {
        throw { kind: "unknownHost", fingerprint: FINGERPRINT, certificate: CERTIFICATE };
      },
    });
    renderPane();
    const prompt = await screen.findByRole("dialog");
    fireEvent.click(within(prompt).getByRole("button", { name: "Cancel" }));
    expect(connects).toHaveLength(1);
    expect(closes).toEqual(["rdp:pane-1"]);
  });

  it("shows both fingerprints of a changed key and never retries with the new one (R6b)", async () => {
    const onOpenSettings = vi.fn();
    const { connects } = backend({
      hasSecret: true,
      connect: async () => {
        throw { kind: "certificateChanged", old: "AA:BB:CC", new: FINGERPRINT };
      },
    });
    renderPane({ onOpenSettings });
    await waitFor(() => expect(screen.getByText(/AA:BB:CC/)).toBeTruthy());
    expect(screen.getByText(new RegExp(FINGERPRINT))).toBeTruthy();
    expect(connects).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Known RDP hosts" }));
    expect(onOpenSettings).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await settle();
    expect(connects).toHaveLength(2);
    for (const request of connects) expect(request.trustedFingerprint).toBeUndefined();
  });

  it("reopens the password prompt with R6c's sentence after a rejected password", async () => {
    let attempt = 0;
    const { connects } = backend({
      connect: async () => {
        attempt += 1;
        if (attempt === 1) throw { kind: "authFailed" };
        return { id: "rdp:pane-1", video: { port: 4000, token: "ab".repeat(32) } };
      },
    });
    renderPane();
    fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("The user name or password is incorrect.")).toBeTruthy();
    fireEvent.change(passwordField(), { target: { value: "right" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    expect(connects.map((request) => request.password)).toEqual(["wrong", "right"]);
    // Unticked "remember" and nothing saved before: nothing is stored.
    expect(connects[1].storage).toBeUndefined();
  });

  it("stops asking after three rejections (R6c)", async () => {
    const { connects } = backend({
      hasSecret: true,
      connect: async () => {
        throw { kind: "authFailed" };
      },
    });
    renderPane();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      fireEvent.change(await screen.findByLabelText("Password"), { target: { value: `pw-${attempt}` } });
      fireEvent.click(screen.getByRole("button", { name: "Connect" }));
      await settle();
    }
    expect(await screen.findByText("Login failed.")).toBeTruthy();
    expect(connects).toHaveLength(3);
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("starts a fresh count of three attempts after Reconnect (R6c)", async () => {
    const { connects } = backend({
      hasSecret: true,
      connect: async () => {
        throw { kind: "authFailed" };
      },
    });
    renderPane();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      fireEvent.change(await screen.findByLabelText("Password"), { target: { value: `pw-${attempt}` } });
      fireEvent.click(screen.getByRole("button", { name: "Connect" }));
      await settle();
    }
    expect(await screen.findByText("Login failed.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    // The new sequence asks again: its first rejection is not its third.
    expect(await screen.findByLabelText("Password")).toBeTruthy();
    expect(screen.queryByText("Login failed.")).toBeNull();
    expect(connects).toHaveLength(4);
  });

  it("offers the native client when the server refuses the account (R6c)", async () => {
    const onOpenNative = vi.fn();
    backend({
      hasSecret: true,
      connect: async () => {
        throw { kind: "accountUnavailable", status: "STATUS_PASSWORD_EXPIRED" };
      },
    });
    renderPane({ onOpenNative });
    expect(await screen.findByText(/STATUS_PASSWORD_EXPIRED/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open in native client" }));
    expect(onOpenNative).toHaveBeenCalled();
  });

  it("shows the waiting text after 3 s (R14a)", async () => {
    vi.useFakeTimers();
    backend({ hasSecret: true, connect: () => new Promise(() => {}) });
    renderPane();
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("Connecting…")).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(3500);
    });
    expect(screen.getByText(/Waiting for the host… \d+ s \(Esc cancels\)/)).toBeTruthy();
  });

  it("cancels a connection with Escape, closing the backend session (R14a)", async () => {
    const { closes } = backend({ hasSecret: true, connect: () => new Promise(() => {}) });
    renderPane();
    await settle();
    fireEvent.keyDown(window, { key: "Escape" });
    await settle();
    expect(closes).toEqual(["rdp:pane-1"]);
    expect(screen.getByText("The connection was cancelled.")).toBeTruthy();
  });

  it("ignores a connection that lands after Escape cancelled it (R14a)", async () => {
    let resolveConnect: ((value: unknown) => void) | undefined;
    backend({
      hasSecret: true,
      connect: () =>
        new Promise((resolve) => {
          resolveConnect = resolve;
        }),
    });
    renderPane();
    await settle();
    expect(screen.getByText("Connecting…")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await settle();
    expect(screen.getByText("The connection was cancelled.")).toBeTruthy();
    await act(async () => {
      resolveConnect?.({ id: "rdp:pane-1", video: { port: 4000, token: "ab".repeat(32) } });
      await Promise.resolve();
    });
    expect(screen.queryByText(CONNECTED)).toBeNull();
    expect(screen.getByText("The connection was cancelled.")).toBeTruthy();
  });

  it("shows the session end reported by the backend after connecting", async () => {
    backend({ hasSecret: true });
    renderPane();
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    const listener = listeners.registered.find((registered) => registered.event === "rdp-session");
    expect(listener).toBeTruthy();
    act(() => listener!.handler({ payload: { kind: "closed", id: "rdp:pane-1" } }));
    expect(await screen.findByText("The remote session ended.")).toBeTruthy();
  });

  it("closes the session when the tab goes away (R14a)", async () => {
    const { closes } = backend({ hasSecret: true });
    const { unmount } = renderPane();
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    unmount();
    expect(closes).toEqual(["rdp:pane-1"]);
  });

  /** The pane's `rdp-session` listener, through which a test sends the backend's events. */
  const sessionEvent = (payload: unknown) => {
    const listener = listeners.registered.find((registered) => registered.event === "rdp-session");
    expect(listener).toBeTruthy();
    act(() => listener!.handler({ payload }));
  };

  it("shows Sign out's end, and offers to connect again (R14a)", async () => {
    const { connects } = backend({ hasSecret: true });
    renderPane();
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    sessionEvent({ kind: "signedOut", id: "rdp:pane-1" });
    expect(await screen.findByText("Signed out.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    expect(connects).toHaveLength(2);
  });

  it("shows Disconnect's end: the remote session is still signed in (R14a)", async () => {
    backend({ hasSecret: true });
    renderPane();
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    sessionEvent({ kind: "disconnected", id: "rdp:pane-1" });
    expect(await screen.findByText("Disconnected. The remote session is still signed in.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
  });

  it("says when the server kept the session instead of signing out (R14a)", async () => {
    backend({ hasSecret: true });
    renderPane();
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    sessionEvent({ kind: "signOutRefused", id: "rdp:pane-1" });
    expect(
      await screen.findByText(
        "The server did not end the session, so PlexusTerm disconnected: the remote session may still be signed in. To end it, sign out from the remote desktop's Start menu.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
  });

  it("ignores another tab's session events", async () => {
    backend({ hasSecret: true });
    renderPane();
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    sessionEvent({ kind: "disconnected", id: "rdp:pane-2" });
    await settle();
    expect(screen.getByText(CONNECTED)).toBeTruthy();
  });

  it("tells the tab bar its state: connecting, connected, failed, not connected (R14a)", async () => {
    const states: RdpTabStatus[] = [];
    let fail = false;
    backend({
      hasSecret: true,
      connect: async () => {
        // A connection takes a moment, so the pane is seen connecting.
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (fail) throw { kind: "unreachable", reason: "refused" };
        return { id: "rdp:pane-1", video: { port: 4000, token: "ab".repeat(32) } };
      },
    });
    renderPane({ onStateChange: (status) => states.push(status) });
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    // The state is reported by an effect after the render that shows the text: wait for it.
    await waitFor(() =>
      expect(states).toEqual([{ state: "closed" }, { state: "connecting" }, { state: "connected" }]),
    );
    sessionEvent({ kind: "disconnected", id: "rdp:pane-1" });
    await screen.findByText("Disconnected. The remote session is still signed in.");
    fail = true;
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await screen.findByText(/The server could not be reached/);
    await waitFor(() =>
      expect(states.slice(3)).toEqual([{ state: "closed" }, { state: "connecting" }, { state: "failed" }]),
    );
  });

  it("is not connected before a restored tab is shown, and spins at the password prompt (R14a)", async () => {
    const states: RdpTabStatus[] = [];
    backend({ hasSecret: false });
    const { rerender } = renderPane({ active: false, onStateChange: (status) => states.push(status) });
    await settle();
    expect(states).toEqual([{ state: "closed" }]);
    rerender(
      <RdpView target={target} active tabKey="pane-1" sessionId="r1" onStateChange={(status) => states.push(status)} />,
    );
    await screen.findByLabelText("Password");
    expect(states).toEqual([{ state: "closed" }, { state: "connecting" }]);
  });
});
