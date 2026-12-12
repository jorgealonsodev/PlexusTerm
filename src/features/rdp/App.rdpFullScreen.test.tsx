// @vitest-environment jsdom
/**
 * T27 (L95): a connected remote desktop tab goes full screen from the command palette and from its
 * tab menu and its tab's own button; the window goes full screen and the pane covers it, and
 * switching tabs leaves it. The tab's lock follows the pane's keyboard.
 */
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";
import { DEFAULT_SETTINGS } from "../settings/settings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("./frameTransport", () => ({ openVideo: () => ({ send: () => {}, close: () => {} }) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
const win = vi.hoisted(() => ({ setFullscreen: vi.fn(async (_on: boolean) => {}) }));
vi.mock("@tauri-apps/api/window", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/window")>()),
  getCurrentWindow: () => ({
    setTitle: async () => {},
    setFullscreen: win.setFullscreen,
    isFullscreen: async () => true,
    onResized: async () => () => {},
  }),
}));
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
  win.setFullscreen.mockClear();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

const desktop = { kind: "rdp", id: "r1", name: "build box", folder: "", host: "10.0.0.7", username: "admin", domain: "CORP" };
const rdpTab = { source: { sessionId: "r1" }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };
const localTab = { source: { target: { type: "local" } }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const fullCalls = () => win.setFullscreen.mock.calls.map(([on]) => on);
const isFull = () => document.querySelector(".rdp-pane")?.classList.contains("rdp-pane--fullscreen") ?? false;

async function start(tabs: unknown[], active = 0) {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "secret_exists") return true;
    if (cmd === "rdp_connect") return { id: "rdp:test", video: { port: 4000, token: "ab".repeat(32) } };
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, restoreTabs: true });
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [desktop] });
    if (cmd === "tabs_state_load") return JSON.stringify({ version: 1, active, tabs });
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
  await screen.findByRole("status", { name: /^Remote desktop / });
  await settle();
}

const options = async (query: string) => {
  await act(() => void fireEvent.keyDown(window, { key: "P", ctrlKey: true, shiftKey: true }));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: query } });
  return screen.queryAllByRole("option").filter((option) => option.textContent?.includes(query));
};

describe("full screen of a remote desktop tab (T27)", () => {
  it("the palette's item puts the window in full screen and the pane over it", async () => {
    await start([rdpTab]);
    const [item, ...more] = await options("Show the remote desktop in full screen");
    expect(item).toBeTruthy();
    expect(more).toEqual([]);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    await settle();
    expect(fullCalls()).toEqual([true]);
    expect(isFull()).toBe(true);
  });

  it("is not offered in the palette on a terminal tab", async () => {
    await start([localTab, rdpTab], 1);
    act(() => void fireEvent.mouseDown(document.querySelectorAll(".tabbar [role=tab]")[0], { button: 0 }));
    await settle();
    expect(await options("Show the remote desktop in full screen")).toEqual([]);
  });

  it("the tab menu's Full screen activates the tab and enters full screen; another tab leaves it", async () => {
    await start([localTab, rdpTab], 1);
    const tabs = () => [...document.querySelectorAll(".tabbar [role=tab]")] as HTMLElement[];
    // From the terminal tab: the remote desktop's menu brings its tab forward in full screen.
    fireEvent.mouseDown(tabs()[0], { button: 0 });
    await settle();
    fireEvent.contextMenu(tabs()[1], { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Full screen" }));
    await settle();
    await waitFor(() => expect(isFull()).toBe(true));
    expect(tabs()[1].getAttribute("aria-selected")).toBe("true");
    expect(fullCalls()).toEqual([true]);
    fireEvent.mouseDown(tabs()[0], { button: 0 });
    await settle();
    expect(isFull()).toBe(false);
    expect(fullCalls()).toEqual([true, false]);
  });

  it("the tab's own Full screen button enters full screen, and its lock follows the pane's keyboard", async () => {
    await start([rdpTab]);
    const tab = document.querySelector(".tabbar [role=tab]") as HTMLElement;
    const lock = () => within(tab).queryByRole("img", { name: "Keyboard captured — Ctrl+Alt+Home to release" });
    expect(lock()).toBeNull();
    const keyboard = screen.getByLabelText("Remote desktop keyboard") as HTMLTextAreaElement;
    act(() => keyboard.focus());
    expect(lock()).toBeTruthy();
    act(() => keyboard.blur());
    expect(lock()).toBeNull();
    // Nothing of PlexusTerm's is drawn over the desktop: the button is the tab's.
    expect(document.querySelector(".rdp-pane")!.querySelector("button[aria-label='Full screen']")).toBeNull();
    fireEvent.click(within(tab).getByRole("button", { name: "Full screen" }));
    await settle();
    await waitFor(() => expect(isFull()).toBe(true));
    expect(fullCalls()).toEqual([true]);
  });
});
