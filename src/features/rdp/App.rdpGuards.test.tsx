// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { open as pickFile } from "@tauri-apps/plugin-dialog";
import App from "../../App";
import { DEFAULT_SETTINGS } from "../settings/settings";
import { zoomTargetOf } from "../settings/wheelZoom";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
/** The session's video socket (slice 9): an open one, so a connected pane stays connected (L55). */
vi.mock("./frameTransport", () => ({ openVideo: () => ({ send: () => {}, close: () => {} }) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
/** What multi-execution wrote into each stub terminal, as "<target type>:<data>". */
const written: string[] = [];
/** Stands in for xterm: a terminal whose session starts at once; a click types "ls". */
vi.mock("../terminal/TerminalView", () => ({
  TerminalView: function StubTerminal({
    target,
    onSession,
    onInput,
    registerWriter,
  }: {
    target: { type: string };
    onSession?: (id: number | null) => void;
    onInput?: (data: string) => void;
    registerWriter?: (write: (data: string) => void) => () => void;
  }) {
    useEffect(() => {
      onSession?.(5);
      return registerWriter?.((data) => void written.push(`${target.type}:${data}`));
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <button type="button" data-testid="terminal" onClick={() => onInput?.("ls\r")} />;
  },
}));

afterEach(() => {
  cleanup();
  written.length = 0;
  localStorage.clear();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
  vi.mocked(pickFile).mockReset();
});

const desktop = { kind: "rdp", id: "r1", name: "build box", folder: "", host: "10.0.0.7", username: "admin", domain: "CORP" };
const rdpTab = { source: { sessionId: "r1" }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };
const macros = { version: 1, macros: [{ id: "m1", name: "Login", hotkey: 2, steps: [{ kind: "send", text: "whoami\\r" }] }] };

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const calls = (cmd: string) => vi.mocked(invoke).mock.calls.filter(([c]) => c === cmd);
const NOT_FOR_DESKTOPS = "Not available for remote desktops";

const localTab = { source: { target: { type: "local" } }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };
// Slice 7 connects the tab: with a saved password the backend is asked for the session, so
// the pane reports the connection instead of the old "not available yet" placeholder.
const CONNECTED = "Connected. Waiting for the desktop…";

/** Starts with the saved RDP session "build box" and these tabs restored from tabs.json (none: no tab). */
async function start(tabs: unknown[] = [rdpTab], active = 0, client: unknown = null) {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "secret_exists") return true;
    if (cmd === "rdp_connect") return { id: "rdp:test", video: { port: 4000, token: "ab".repeat(32) } };
    if (cmd === "rdp_native_client") return client;
    if (cmd === "rdp_launch_native") return { client, credentials: "passed" };
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, restoreTabs: true });
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [desktop] });
    if (cmd === "tabs_state_load") return tabs.length ? JSON.stringify({ version: 1, active, tabs }) : null;
    if (cmd === "macros_load") return JSON.stringify(macros);
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
  // The tab connects only when it is shown (R4): the pane is there either way.
  if (tabs[active] === rdpTab) await screen.findByRole("status", { name: /^Remote desktop / });
  await settle();
}
/** The backend calls made so far that open a terminal, an SSH connection or a file browser (tests expect none). */
const terminalCalls = () =>
  vi
    .mocked(invoke)
    .mock.calls.map(([cmd]) => cmd)
    .filter((cmd) => cmd === "pty_spawn" || cmd.startsWith("ssh_") || cmd.startsWith("sftp_"));
const keys = (init: KeyboardEventInit) => act(() => void fireEvent.keyDown(window, init));
const choose = async (query: string) => {
  await keys({ key: "P", ctrlKey: true, shiftKey: true });
  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: query } });
  fireEvent.keyDown(input, { key: "Enter" });
  await settle();
};

describe("an RDP tab in the app (R5a)", () => {
  it("shows a remote desktop pane and never a terminal: no shell, connection probe, log or ZMODEM", async () => {
    await start();
    expect(screen.getByRole("status", { name: "Remote desktop CORP\\admin@10.0.0.7" })).toBeTruthy();
    expect(document.querySelector(".tabbar [role=tab]")?.textContent).toContain("rdp CORP\\admin@10.0.0.7");
    expect(screen.queryByTestId("terminal")).toBeNull();
    for (const cmd of ["pty_spawn", "ssh_connect", "ssh_probe", "telnet_connect", "serial_open", "mosh_connect"]) {
      expect(calls(cmd), cmd).toEqual([]);
    }
  });

  it("renders its pane with its own classes, never a terminal's, so Ctrl+wheel zooms no terminal over it", async () => {
    await start();
    const pane = document.querySelector(".rdp-pane")!;
    expect(pane.classList.contains("terminal-pane")).toBe(false);
    expect(pane.closest(".pane-stack__terminal")).toBeNull();
    expect(pane.closest(".pane-stack__desktop")).not.toBeNull();
    expect(zoomTargetOf(pane.querySelector("p"))).toBeNull();
  });

  it("shows no SFTP browser when the SFTP view is chosen, and lists no remote folder", async () => {
    await start();
    const sftpTab = screen.getByRole("tab", { name: "SFTP" }) as HTMLButtonElement;
    fireEvent.click(sftpTab);
    await settle();
    expect(document.querySelector(".sidebar__panel.sftp")).toBeNull();
    expect(terminalCalls()).toEqual([]);
  });

  it("is left out of multi-execution: typing in a local tab writes to no other pane", async () => {
    await start([localTab, rdpTab], 0);
    await choose("Multi-exec");
    expect((await screen.findByText(/Multi-execution ON/)).textContent).toContain("input goes to 1 terminal");
    fireEvent.click(screen.getByTestId("terminal"));
    await settle();
    expect(written).toEqual([]);
    expect(document.querySelectorAll(".rdp-pane")).toHaveLength(1);
  });

  it("is never split: the split keys leave it one pane", async () => {
    await start();
    await keys({ key: "D", ctrlKey: true, shiftKey: true });
    await settle();
    expect(document.querySelectorAll(".rdp-pane")).toHaveLength(1);
    expect(screen.queryByTestId("terminal")).toBeNull();
  });

  it("plays no macro into it", async () => {
    await start();
    await keys({ key: "2", ctrlKey: true, altKey: true });
    await choose("Login");
    expect(await screen.findByText(NOT_FOR_DESKTOPS)).toBeTruthy();
    expect(screen.queryByText(/Playing/)).toBeNull();
  });

  it("records no macro from it", async () => {
    await start();
    await keys({ key: "R", ctrlKey: true, shiftKey: true });
    expect(await screen.findByText(NOT_FOR_DESKTOPS)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Stop recording/ })).toBeNull();
  });

  it("opens no AI chat on it", async () => {
    await start();
    await keys({ key: " ", code: "Space", ctrlKey: true, shiftKey: true });
    expect(await screen.findByText(NOT_FOR_DESKTOPS)).toBeTruthy();
    expect(document.querySelector(".chat-pane, [data-chat-pane]")).toBeNull();
  });

  it("turns no DEV mode on in it", async () => {
    await start();
    await choose("DEV mode on or off");
    expect(await screen.findByText(NOT_FOR_DESKTOPS)).toBeTruthy();
    expect(document.querySelector(".tabbar [role=tab]")?.textContent).not.toContain("DEV");
  });

  it("plays no recording next to it, without even asking for a file", async () => {
    await start();
    await choose("Play recording");
    expect(await screen.findByText(NOT_FOR_DESKTOPS)).toBeTruthy();
    expect(pickFile).not.toHaveBeenCalled();
  });

  it("is never shared nor moved to another window from its tab menu", async () => {
    await start();
    fireEvent.contextMenu(document.querySelector(".tabbar [role=tab]")!, { clientX: 5, clientY: 5 });
    const share = (await screen.findByRole("menuitem", { name: "Share…" })) as HTMLButtonElement;
    const move = screen.getByRole("menuitem", { name: "Open in new window" }) as HTMLButtonElement;
    expect([share.disabled, share.title, move.disabled, move.title]).toEqual([true, NOT_FOR_DESKTOPS, true, NOT_FOR_DESKTOPS]);
    fireEvent.click(share);
    fireEvent.click(move);
    await settle();
    expect(screen.queryByRole("dialog", { name: /Share/ })).toBeNull();
    expect(calls("window_open_tab")).toEqual([]);
    expect(calls("share_start")).toEqual([]);
  });
});

describe("a saved RDP session opened from the app (R2, R5)", () => {
  const address = "rdp CORP\\admin@10.0.0.7:3389";
  /** The app starts with a local terminal tab; the sessions panel is chosen to show the saved session. */
  const showSessions = async () => {
    fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));
    return screen.findByTitle(address);
  };
  /** The titles of the tab bar's tabs, in order. */
  const tabTitles = () => [...document.querySelectorAll(".tabbar [role=tab]")].map((tab) => tab.textContent);

  it("opens a remote desktop tab from the sessions panel, with no terminal, SSH connection or password prompt", async () => {
    await start([]);
    fireEvent.doubleClick(await showSessions());
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    expect(tabTitles()[tabTitles().length - 1]).toContain("rdp CORP\\admin@10.0.0.7");
    expect(document.querySelectorAll(".rdp-pane")).toHaveLength(1);
    // Only the startup local terminal: none was started for the desktop.
    expect(screen.getAllByTestId("terminal")).toHaveLength(1);
    expect(terminalCalls()).toEqual([]);
    expect(screen.queryByLabelText(/password/i)).toBeNull();
  });

  it("opens a remote desktop tab from the palette, with no terminal, SSH connection or password prompt", async () => {
    await start([]);
    await choose("build box");
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    expect(tabTitles()[tabTitles().length - 1]).toContain("rdp CORP\\admin@10.0.0.7");
    expect(screen.getAllByTestId("terminal")).toHaveLength(1);
    expect(terminalCalls()).toEqual([]);
    expect(screen.queryByLabelText(/password/i)).toBeNull();
  });

  it("duplicates it from the sessions panel as a second RDP session", async () => {
    await start([]);
    fireEvent.contextMenu(await showSessions(), { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Duplicate" }));
    await settle();
    const saves = calls("sessions_save");
    expect(saves.length).toBeGreaterThan(0);
    const saved = JSON.parse((saves[saves.length - 1][1] as { contents: string }).contents).sessions;
    expect(saved.map((s: { kind: string; name: string }) => [s.kind, s.name])).toEqual([
      ["rdp", "build box"],
      ["rdp", "build box (copy)"],
    ]);
    expect(screen.getByText("build box (copy)")).toBeTruthy();
  });

  it("edits it from the sessions panel in the RDP form and saves it as an RDP session", async () => {
    await start([]);
    fireEvent.contextMenu(await showSessions(), { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit…" }));
    const dialog = await screen.findByRole("heading", { name: "Edit session" });
    expect(dialog).toBeTruthy();
    expect(screen.getByLabelText<HTMLSelectElement>("Session type").value).toBe("rdp");
    fireEvent.change(screen.getByLabelText("Remote host"), { target: { value: "10.0.0.8" } });
    fireEvent.click(screen.getByText("Save"));
    await settle();
    const saves = calls("sessions_save");
    const saved = JSON.parse((saves[saves.length - 1][1] as { contents: string }).contents).sessions;
    expect(saved).toEqual([
      {
        kind: "rdp",
        id: "r1",
        name: "build box",
        folder: "",
        host: "10.0.0.8",
        port: 3389,
        username: "admin",
        domain: "CORP",
        adminSession: false,
        resolution: "fit",
        mode: "embedded",
        performance: "auto",
        clipboard: true,
        audio: false,
        allowNonNla: false,
      },
    ]);
    expect(await screen.findByTitle("rdp CORP\\admin@10.0.0.8:3389")).toBeTruthy();
  });
});

describe("quick connect and the palette for RDP (R3b)", () => {
  it("opens quick connect on RDP from the palette's New RDP connection, then a remote desktop tab", async () => {
    await start([]);
    await choose("New RDP connection");
    const protocol = await screen.findByLabelText<HTMLSelectElement>("Protocol");
    expect(protocol.value).toBe("rdp");
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "LAB\\ops@win7:3390" } });
    fireEvent.click(screen.getByText("Connect"));
    // An unsaved RDP session has no saved password: the tab asks for one (R6/R6c).
    const label = await screen.findByLabelText("Password");
    fireEvent.change(label, { target: { value: "pw" } });
    fireEvent.click(screen.getByText("Connect", { selector: "button[type=submit]" }));
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    expect(screen.getByRole("status", { name: "Remote desktop LAB\\ops@win7:3390" })).toBeTruthy();
    const titles = [...document.querySelectorAll(".tabbar [role=tab]")].map((tab) => tab.textContent);
    expect(titles[titles.length - 1]).toContain("rdp LAB\\ops@win7:3390");
    expect(terminalCalls()).toEqual([]);
  });

  // Send Ctrl+Alt+Del and Release keyboard arrived with slice 9 (App.rdpKeyboard.test.tsx); the HUD
  // comes with slice 14.
  it("offers the RDP tab command of a later version nowhere yet, not even on an RDP tab", async () => {
    await start();
    await keys({ key: "P", ctrlKey: true, shiftKey: true });
    const input = screen.getByRole("combobox");
    for (const name of ["Toggle RDP HUD"]) {
      fireEvent.change(input, { target: { value: name } });
      expect(screen.queryAllByRole("option").map((o) => o.textContent), name).not.toContainEqual(
        expect.stringContaining(name),
      );
    }
  });
});

describe("Open in native client in the palette (R3b, R15, R16)", () => {
  const FREERDP = { label: "FreeRDP", path: "/usr/bin/xfreerdp3" };
  const NO_CLIENT = "No RDP client found. Install FreeRDP 3 (xfreerdp3) or set a client in Settings → Connections.";
  const options = async (query: string) => {
    await keys({ key: "P", ctrlKey: true, shiftKey: true });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: query } });
    return screen.queryAllByRole("option").filter((o) => o.textContent?.includes(query));
  };

  it("opens the active RDP tab's saved session in the native client, keeping the tab", async () => {
    await start([rdpTab], 0, FREERDP);
    const [item, ...more] = await options("Open in native client");
    expect(more).toEqual([]);
    expect(item.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(item);
    await settle();
    const launched = calls("rdp_launch_native").map(([, args]) => args as { request: { sessionId?: string; target: { host: string } } });
    expect(launched.map(({ request }) => [request.sessionId, request.target.host])).toEqual([["r1", "10.0.0.7"]]);
    expect(document.querySelectorAll(".rdp-pane")).toHaveLength(1);
  });

  it("is not offered when the active tab is not a remote desktop", async () => {
    await start([localTab, rdpTab], 0, FREERDP);
    expect(await options("Open in native client")).toEqual([]);
  });

  it("is greyed out with the R16 message when no client is found, and launches nothing", async () => {
    await start([rdpTab], 0, null);
    const [item] = await options("Open in native client");
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.textContent).toContain(NO_CLIENT);
    fireEvent.click(item);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    await settle();
    expect(calls("rdp_launch_native")).toEqual([]);
    // The palette stays open: nothing was run.
    expect(screen.getByRole("combobox")).toBeTruthy();
  });
});
