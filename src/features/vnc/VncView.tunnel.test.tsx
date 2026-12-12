// @vitest-environment jsdom
/**
 * V8 (R5a, R5): a VNC session whose stream runs in an SSH tunnel. The pane resolves the saved SSH
 * session `tunnelVia` names — its jump hosts, proxy and login — into the tunnel `vnc_connect` takes,
 * asks for the SSH host key and password **before any RFB byte**, and shows R5's refusal with its
 * three ways forward when a clear-text connection to a public peer is refused.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { LibrarySession, SavedSession } from "../sessions/library";
import type { VncTarget } from "../sessions/types";
import { VncView } from "./VncView";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.handlers.push(handler);
    return () => {};
  }),
}));
const listeners = vi.hoisted(() => ({ handlers: [] as ((event: { payload: unknown }) => void)[] }));
vi.mock("../rdp/frameTransport", () => ({
  openVideo: (_ticket: unknown, handlers: { onFrame: (message: ArrayBuffer) => void; onClose?: () => void }) => {
    sockets.opened.push(handlers);
    return { send: () => {}, close: () => {} };
  },
}));
const sockets = vi.hoisted(() => ({ opened: [] as unknown[] }));

const TICKET = { port: 41234, token: "ab".repeat(32) };

const target: VncTarget = {
  type: "vnc",
  host: "desk",
  port: 5901,
  mode: "embedded",
  security: "ssh-tunnel",
  tunnelVia: "s1",
  quality: "auto",
  viewOnly: false,
  sharedSession: true,
  clipboard: true,
  scaling: "fit",
};

const ssh = (over: Partial<SavedSession> = {}): SavedSession => ({
  kind: "ssh",
  id: "s1",
  name: "bastion",
  folder: "",
  host: "ssh.example",
  port: 22,
  username: "me",
  auth: { method: "password" },
  ...over,
});

/** The library a tunnelled pane resolves against: the VNC session itself and its SSH gateway. */
const library = (sessions: LibrarySession[] = [ssh()]): LibrarySession[] => [
  { kind: "vnc", id: "v1", name: "desk", folder: "", ...target },
  ...sessions,
];

/** `vnc_connect` answers with `connect`; the other commands answer as a quiet backend would. */
function backend(connect: (request: Record<string, unknown>) => unknown) {
  vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
    if (command === "vnc_connect") return connect((args as { request: Record<string, unknown> }).request);
    if (command === "vnc_close") return true;
    if (command === "secret_exists") return false;
    if (command === "secret_available") return true;
    return null;
  });
}

const connectCalls = () => vi.mocked(invoke).mock.calls.filter(([command]) => command === "vnc_connect");
const lastRequest = () => (connectCalls()[connectCalls().length - 1]?.[1] as { request: Record<string, unknown> }).request;
const diagnostic = () =>
  vi.mocked(invoke).mock.calls
    .filter(([command]) => command === "diag_log")
    .map(([, args]) => (args as { message: string }).message);

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

/** Renders a tunnelled pane whose library holds `sessions`. */
function renderPane(options: { target?: VncTarget; sessions?: LibrarySession[]; edit?: () => void; change?: () => void } = {}) {
  return render(
    <VncView
      target={options.target ?? target}
      sessions={options.sessions ?? library()}
      active
      tabKey="tab-1"
      sessionId="v1"
      onEditSession={options.edit}
      onSecurityChange={options.change}
    />,
  );
}

beforeEach(() => {
  backend(() => ({ id: "vnc:tab-1", video: TICKET }));
});

afterEach(() => {
  cleanup();
  listeners.handlers.length = 0;
  sockets.opened.length = 0;
  vi.restoreAllMocks();
  vi.mocked(invoke).mockReset();
});

describe("the tunnel request (R5a)", () => {
  it("sends the resolved SSH session with the request: its target, login and host-key trust", async () => {
    renderPane({ sessions: library([ssh({ proxyCommand: "ssh -W %h:%p proxy.example" })]) });
    await settle();
    expect(lastRequest()).toEqual({
      id: "vnc:tab-1",
      target,
      tunnel: {
        host: "ssh.example",
        port: 22,
        username: "me",
        auth: { method: "storedPassword", sessionId: "s1" },
        proxyCommand: "ssh -W %h:%p proxy.example",
      },
    });
    expect(sockets.opened).toHaveLength(1);
  });

  it("sends no tunnel when the session did not choose one", async () => {
    const plain = { ...target, security: "auto" as const };
    delete plain.tunnelVia;
    renderPane({ target: plain, sessions: [] });
    await settle();
    expect(lastRequest()).toEqual({ id: "vnc:tab-1", target: plain });
  });

  it("says the SSH session is gone, opens the edit dialog, and never connects (R5a)", async () => {
    const edit = vi.fn();
    renderPane({ sessions: library([]), edit });
    await settle();
    expect(screen.getByText("The SSH session used for this tunnel no longer exists")).toBeTruthy();
    expect(screen.getByText("Edit session")).toBeTruthy();
    expect(edit).toHaveBeenCalledTimes(1);
    expect(connectCalls()).toHaveLength(0);
    expect(sockets.opened).toHaveLength(0);
  });
});

describe("the SSH host key (R5a)", () => {
  it("asks for an unknown host key before RFB, and retries with the trusted fingerprint", async () => {
    let calls = 0;
    backend(() => {
      calls += 1;
      if (calls === 1) throw { kind: "sshHostKey", host: "ssh.example", fingerprint: "SHA256:abc" };
      return { id: "vnc:tab-1", video: TICKET };
    });
    renderPane();
    await settle();
    expect(screen.getByText("ssh.example")).toBeTruthy();
    expect(screen.getByText("SHA256:abc")).toBeTruthy();
    expect(sockets.opened).toHaveLength(0);
    fireEvent.click(screen.getByText("Trust and connect"));
    await settle();
    expect((lastRequest().tunnel as Record<string, unknown>).trustedFingerprint).toBe("SHA256:abc");
    expect(sockets.opened).toHaveLength(1);
  });

  it("patches the jump host the key belongs to, not the SSH target", async () => {
    const jump = ssh({ id: "j1", name: "edge", host: "edge.example", username: "ops" });
    const host = ssh({ id: "s1", jumpIds: ["j1"] });
    let calls = 0;
    backend(() => {
      calls += 1;
      if (calls === 1) throw { kind: "sshHostKey", host: "edge.example", fingerprint: "SHA256:jump", hop: 1 };
      return { id: "vnc:tab-1", video: TICKET };
    });
    renderPane({ sessions: library([jump, host]) });
    await settle();
    fireEvent.click(screen.getByText("Trust and connect"));
    await settle();
    const tunnel = lastRequest().tunnel as { trustedFingerprint?: string; jumps?: { trustedFingerprint?: string }[] };
    expect(tunnel.trustedFingerprint).toBeUndefined();
    expect(tunnel.jumps?.[0].trustedFingerprint).toBe("SHA256:jump");
  });

  it("reports a changed host key and never retries it by itself", async () => {
    backend(() => {
      throw { kind: "sshHostKeyChanged", host: "ssh.example", fingerprint: "SHA256:new" };
    });
    renderPane();
    await settle();
    expect(screen.getByText(/SSH host key of ssh.example has changed/)).toBeTruthy();
    expect(connectCalls()).toHaveLength(1);
    // Nothing asked for a trust that a changed key never allows.
    expect(screen.queryByText("Trust and connect")).toBeNull();
    expect(screen.getByText("Reconnect")).toBeTruthy();
  });
});

describe("the SSH login (R5a)", () => {
  it("asks for the password the SSH session needs, and retries with it — never logging it", async () => {
    let calls = 0;
    backend(() => {
      calls += 1;
      if (calls === 1) throw { kind: "sshTunnel", reason: "secretMissing" };
      return { id: "vnc:tab-1", video: TICKET };
    });
    renderPane();
    await settle();
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "ssh-pass" } });
    fireEvent.click(screen.getByText("Connect"));
    await settle();
    expect((lastRequest().tunnel as Record<string, unknown>).auth).toEqual({ method: "password", password: "ssh-pass" });
    expect(sockets.opened).toHaveLength(1);
    expect(diagnostic().join("\n")).not.toContain("ssh-pass");
  });

  it("keeps a typed password for the next attempt when the box is ticked", async () => {
    let calls = 0;
    backend(() => {
      calls += 1;
      if (calls === 1) throw { kind: "sshAuthFailed" };
      return { id: "vnc:tab-1", video: TICKET };
    });
    renderPane();
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("refused the login");
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "ssh-pass" } });
    const save = screen.getByLabelText<HTMLInputElement>("Save password in the system keyring");
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    fireEvent.click(screen.getByText("Connect"));
    await settle();
    const tunnel = lastRequest().tunnel as Record<string, unknown>;
    expect(tunnel.auth).toEqual({ method: "password", password: "ssh-pass" });
    expect(tunnel.storage).toMatchObject({ action: "remember", sessionId: "s1" });
  });
  it("never prompts for an SSH login during an automatic reconnection (R14, R5a)", async () => {
    let calls = 0;
    backend(() => {
      calls += 1;
      if (calls === 1) return { id: "vnc:tab-1", video: TICKET };
      throw { kind: "sshAuthFailed" };
    });
    renderPane();
    await settle();
    act(() => {
      for (const handler of listeners.handlers) {
        handler({ payload: { id: "vnc:tab-1", kind: "failed", error: { kind: "connection", reason: "closed" } } });
      }
    });
    fireEvent.click(screen.getByText("Reconnect now"));
    await settle();
    // A reconnection cannot ask for anything: the refusal ends the attempt and the pane says why.
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.getByText("The SSH session used for this tunnel refused the login.")).toBeTruthy();
    expect(screen.getByText("Reconnect")).toBeTruthy();
  });
});
describe("R5's refusal of a clear-text public peer", () => {
  const refused = () => {
    let calls = 0;
    backend(() => {
      calls += 1;
      if (calls === 1) throw { kind: "insecurePeer" };
      return { id: "vnc:tab-1", video: TICKET };
    });
  };

  it("offers an SSH tunnel, no encryption and Cancel", async () => {
    refused();
    renderPane({ target: { ...target, security: "auto", tunnelVia: undefined }, sessions: [ssh()] });
    await settle();
    expect(screen.getByText("Connect through SSH")).toBeTruthy();
    expect(screen.getByText("Connect without encryption")).toBeTruthy();
    expect(screen.getByText("Cancel")).toBeTruthy();
  });

  it("connects through the chosen saved SSH session and saves the choice (R5, R5a)", async () => {
    refused();
    const change = vi.fn();
    renderPane({ target: { ...target, security: "auto", tunnelVia: undefined }, sessions: [ssh()], change });
    await settle();
    fireEvent.change(screen.getByLabelText("SSH session"), { target: { value: "s1" } });
    fireEvent.click(screen.getByText("Connect through SSH"));
    await settle();
    expect(change).toHaveBeenCalledWith({ security: "ssh-tunnel", tunnelVia: "s1" });
    expect(lastRequest().target).toMatchObject({ security: "ssh-tunnel", tunnelVia: "s1" });
    expect(lastRequest().tunnel).toMatchObject({ host: "ssh.example", username: "me" });
    expect(sockets.opened).toHaveLength(1);
  });

  it("offers the session editor when no SSH session is saved yet", async () => {
    refused();
    const edit = vi.fn();
    renderPane({ target: { ...target, security: "auto", tunnelVia: undefined }, sessions: [], edit });
    await settle();
    fireEvent.click(screen.getByText("Edit session"));
    expect(edit).toHaveBeenCalledTimes(1);
    expect(connectCalls()).toHaveLength(1);
  });

  it("connects without encryption only after a confirmation (R5)", async () => {
    refused();
    const change = vi.fn();
    renderPane({ target: { ...target, security: "auto", tunnelVia: undefined }, sessions: [ssh()], change });
    await settle();
    fireEvent.click(screen.getByText("Connect without encryption"));
    // The first click asks; nothing has connected yet.
    expect(connectCalls()).toHaveLength(1);
    expect(screen.getByText(/Anyone on the network can see the screen/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Connect without encryption" }));
    await settle();
    expect(change).toHaveBeenCalledWith({ security: "none" });
    expect(lastRequest().target).toMatchObject({ security: "none" });
    expect(lastRequest()).not.toHaveProperty("tunnel");
    expect(sockets.opened).toHaveLength(1);
  });

  it("connects to nothing when the refusal is cancelled", async () => {
    refused();
    const change = vi.fn();
    renderPane({ target: { ...target, security: "auto", tunnelVia: undefined }, sessions: [ssh()], change });
    await settle();
    fireEvent.click(screen.getByText("Cancel"));
    await settle();
    expect(connectCalls()).toHaveLength(1);
    expect(change).not.toHaveBeenCalled();
    expect(sockets.opened).toHaveLength(0);
  });
});
