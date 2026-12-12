// @vitest-environment jsdom
/**
 * V10 (R15, R16): opening VNC sessions in the system's VNC viewer from the app. A native-mode
 * session opens no tab and says where it opened (an embedded tab when no viewer is found); "Open in
 * native client" in the palette, the tab menu and the session menu of a VNC session uses the VNC
 * launcher and the VNC client of Settings → Connections; a tunnelled session's SSH host key and
 * password are asked with the prompts the embedded pane uses, and a typed password never reaches
 * the diagnostic log; a viewer that closes right away is reported.
 */
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";
import { DEFAULT_SETTINGS } from "../settings/settings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("../rdp/frameTransport", () => ({ openVideo: () => ({ send: () => {}, close: () => {} }) }));
const listeners = vi.hoisted(() => ({
  registered: [] as { event: string; handler: (event: { payload: unknown }) => void }[],
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.registered.push({ event, handler });
    return () => {};
  }),
}));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("../terminal/TerminalView", () => ({
  TerminalView: function StubTerminal({ onSession }: { onSession?: (id: number | null) => void }) {
    useEffect(() => {
      onSession?.(5);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="terminal" />;
  },
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  listeners.registered.length = 0;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

const TIGER = { kind: "tigerVnc", label: "TigerVNC", path: "/usr/bin/vncviewer", takesPassword: true };
const PIN_NOTE = "PlexusTerm's certificate pinning does not apply to it.";
const NO_CLIENT = "No VNC client found. Install TigerVNC (vncviewer) or set a client in Settings → Connections.";

const fields = (mode: "embedded" | "native", over: Record<string, unknown> = {}) => ({
  host: "10.0.0.5",
  port: 5901,
  mode,
  security: "auto",
  quality: "auto",
  viewOnly: false,
  sharedSession: true,
  clipboard: true,
  scaling: "remote",
  ...over,
});
const saved = (mode: "embedded" | "native", over: Record<string, unknown> = {}) => ({
  kind: "vnc",
  id: "v1",
  name: "lab vm",
  folder: "",
  ...fields(mode, over),
});
const target = (mode: "embedded" | "native", over: Record<string, unknown> = {}) => ({ type: "vnc", ...fields(mode, over) });
const bastion = {
  kind: "ssh",
  id: "s1",
  name: "bastion",
  folder: "",
  host: "ssh.example",
  port: 22,
  username: "ops",
  auth: { method: "password" },
};
const vncTab = { source: { sessionId: "v1" }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };

type Launch = (request: Record<string, unknown>) => unknown;

async function start(
  launch: Launch,
  options: { client?: unknown; vncClientPath?: string; tabs?: unknown[]; sessions?: unknown[] } = {},
) {
  const { client = TIGER, vncClientPath = "", tabs = [], sessions = [saved("native")] } = options;
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, restoreTabs: true, vncClientPath });
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions });
    if (cmd === "tabs_state_load") return tabs.length ? JSON.stringify({ version: 1, active: 0, tabs }) : null;
    if (cmd === "secret_exists") return true;
    if (cmd === "vnc_connect") return { id: "vnc:tab-1", video: { port: 4000, token: "ab".repeat(32) } };
    if (cmd === "vnc_stats") return { quality: "auto", level: "medium", serverBound: false };
    if (cmd === "vnc_native_client") return client;
    if (cmd === "rdp_native_client") return { label: "FreeRDP", path: "/usr/bin/xfreerdp3" };
    if (cmd === "vnc_launch_native") return launch((args as { request: Record<string, unknown> }).request);
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
  await settle();
}

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const calls = (cmd: string) => vi.mocked(invoke).mock.calls.filter(([c]) => c === cmd);
const launches = () => calls("vnc_launch_native").map(([, args]) => (args as { request: Record<string, unknown> }).request);
const vncPanes = () => document.querySelectorAll(".vnc-pane").length;
const notice = () => document.querySelector(".notice-toast__text")?.textContent ?? null;
const diagText = () => calls("diag_log").map(([, args]) => JSON.stringify(args)).join("\n");
const passed = async () => ({ client: TIGER, credentials: "passed" });
const showSessions = async () => {
  fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));
  return screen.findByTitle("vnc 10.0.0.5:5901");
};
const paletteOption = async (query: string) => {
  await act(() => void fireEvent.keyDown(window, { key: "P", ctrlKey: true, shiftKey: true }));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: query } });
  return screen.queryAllByRole("option").find((option) => option.textContent?.includes(query)) ?? null;
};

describe("a native-mode VNC session (R15)", () => {
  it("opens in the native VNC client with no tab and says where it opened", async () => {
    await start(passed);
    fireEvent.doubleClick(await showSessions());
    await settle();
    expect(launches()).toEqual([{ target: target("native"), sessionId: "v1" }]);
    expect(calls("rdp_launch_native")).toEqual([]);
    expect(vncPanes()).toBe(0);
    expect(notice()).toBe(`Opened in TigerVNC. ${PIN_NOTE}`);
  });

  it("opens in a PlexusTerm tab when no VNC client is found, saying why", async () => {
    await start(async () => {
      throw { kind: "unavailable", feature: "nativeClient" };
    });
    fireEvent.doubleClick(await showSessions());
    await settle();
    expect(vncPanes()).toBe(1);
    expect(notice()).toBe(`lab vm opened in a PlexusTerm tab. ${NO_CLIENT}`);
    expect(diagText()).toContain("vnc: the native client could not open 10.0.0.5:5901 (kind=unavailable feature=nativeClient)");
  });

  it("passes the VNC client set in Settings → Connections", async () => {
    await start(passed, { vncClientPath: "/opt/TurboVNC/bin/vncviewer" });
    fireEvent.doubleClick(await showSessions());
    await settle();
    expect(launches()).toEqual([{ target: target("native"), sessionId: "v1", clientPath: "/opt/TurboVNC/bin/vncviewer" }]);
  });
});

describe("Open in native client on a VNC tab (R14b, R15)", () => {
  it("opens the tab's saved session in the VNC client from the palette", async () => {
    await start(passed, { tabs: [vncTab], sessions: [saved("embedded")] });
    const option = await paletteOption("Open in native client");
    expect(option?.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    await settle();
    expect(launches()).toEqual([{ target: target("embedded"), sessionId: "v1" }]);
    expect(calls("rdp_launch_native")).toEqual([]);
    expect(notice()).toBe(`Opened in TigerVNC. ${PIN_NOTE}`);
  });

  it("is greyed out in the palette when no VNC client is found", async () => {
    await start(passed, { tabs: [vncTab], sessions: [saved("embedded")], client: null });
    const option = await paletteOption("Open in native client");
    expect(option?.textContent).toContain(NO_CLIENT);
    expect(option?.getAttribute("aria-disabled")).toBe("true");
  });

  it("is offered in the VNC tab's menu", async () => {
    await start(passed, { tabs: [vncTab], sessions: [saved("embedded")] });
    fireEvent.contextMenu(screen.getByRole("tab", { name: /vnc 10\.0\.0\.5:5901/ }), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in native client" }));
    await settle();
    expect(launches()).toEqual([{ target: target("embedded"), sessionId: "v1" }]);
  });

  it("is offered in a VNC session's menu in the Sessions panel", async () => {
    await start(passed, { sessions: [saved("embedded")] });
    fireEvent.contextMenu(await showSessions(), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in native client" }));
    await settle();
    expect(launches()).toEqual([{ target: target("embedded"), sessionId: "v1" }]);
  });
});

describe("a tunnelled VNC session in the native client (R5a, R15)", () => {
  const tunnelled = () => [saved("native", { security: "ssh-tunnel", tunnelVia: "s1" }), bastion];

  it("asks for the SSH password with the password prompt and retries with it, never logging it", async () => {
    let attempt = 0;
    await start(
      async () => {
        attempt += 1;
        if (attempt === 1) throw { kind: "sshTunnel", reason: "secretMissing" };
        return { client: TIGER, credentials: "prompt" };
      },
      { sessions: tunnelled() },
    );
    fireEvent.doubleClick(await showSessions());
    await settle();
    expect(screen.getByRole("heading", { name: /ops@ssh\.example/ })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "hunter2" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await settle();
    const [first, second] = launches();
    expect(first.tunnel).toEqual(
      expect.objectContaining({ host: "ssh.example", port: 22, username: "ops", auth: { method: "storedPassword", sessionId: "s1" } }),
    );
    expect(second.tunnel).toEqual(expect.objectContaining({ auth: { method: "password", password: "hunter2" } }));
    expect(second.target).toEqual(target("native", { security: "ssh-tunnel", tunnelVia: "s1" }));
    expect(notice()).toBe(`Opened in TigerVNC. It asks for the password itself. ${PIN_NOTE}`);
    expect(diagText()).not.toContain("hunter2");
  });

  it("asks to trust an unknown SSH host key and retries with the fingerprint", async () => {
    let attempt = 0;
    await start(
      async () => {
        attempt += 1;
        if (attempt === 1) throw { kind: "sshHostKey", host: "ssh.example", fingerprint: "SHA256:abc" };
        return { client: TIGER, credentials: "passed" };
      },
      { sessions: tunnelled() },
    );
    fireEvent.doubleClick(await showSessions());
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Trust and connect" }));
    await settle();
    expect(launches()[1].tunnel).toEqual(expect.objectContaining({ trustedFingerprint: "SHA256:abc" }));
    expect(diagText()).not.toContain("SHA256:abc");
  });

  it("says the tunnel's SSH session is gone and launches nothing", async () => {
    await start(passed, { sessions: [saved("native", { security: "ssh-tunnel", tunnelVia: "gone" })] });
    fireEvent.doubleClick(await showSessions());
    await settle();
    expect(launches()).toEqual([]);
    expect(notice()).toBe("The SSH session used for this tunnel no longer exists");
  });
});

describe("a VNC viewer that closes right away (R15)", () => {
  it("is reported with its exit code", async () => {
    await start(passed);
    const entry = listeners.registered.filter((listener) => listener.event === "vnc-native-exited").slice(-1)[0];
    expect(entry).toBeTruthy();
    await act(async () => entry.handler({ payload: { client: "TigerVNC", code: 1, signal: null, seconds: 0.5, sessionId: "v1" } }));
    await settle();
    expect(document.body.textContent).toContain("TigerVNC closed right away (exit 1).");
  });
});
