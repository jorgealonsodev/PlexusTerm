// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { open as pickFile } from "@tauri-apps/plugin-dialog";
import App from "../../App";
import { DEFAULT_SETTINGS } from "../settings/settings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
/** Stands in for xterm: a terminal whose session starts at once. */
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

/** Starts with one tab: the saved RDP session "build box", restored from tabs.json. */
async function start() {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, restoreTabs: true });
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [desktop] });
    if (cmd === "tabs_state_load") return JSON.stringify({ version: 1, active: 0, tabs: [rdpTab] });
    if (cmd === "macros_load") return JSON.stringify(macros);
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
  await screen.findByText("Remote desktop connections are not available in this version yet.");
  await settle();
}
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
