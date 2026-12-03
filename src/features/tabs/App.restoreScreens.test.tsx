// @vitest-environment jsdom
import { useEffect, useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";
import { SCREENS_SAVE_INTERVAL_MS } from "./screensPersist";
import { DEFAULT_SETTINGS, type TerminalSettings } from "../settings/settings";
import type { AssistTarget } from "../terminal/TerminalView";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
/** What each stub terminal shows, by the order the panes were created in. */
const shown = vi.hoisted(() => ({ texts: [] as string[], made: 0 }));
/** Stands in for xterm: shows what it was given from the last session and reports its screen. */
vi.mock("../terminal/TerminalView", () => ({
  TerminalView: function StubTerminal({
    onSession,
    restoredScreen,
    registerAssistTarget,
  }: {
    onSession?: (id: number | null) => void;
    restoredScreen?: string;
    registerAssistTarget?: (target: AssistTarget) => () => void;
  }) {
    // Read once, as the real terminal does.
    const [printed] = useState(restoredScreen ?? "");
    useEffect(() => {
      const index = shown.made++;
      const unregister = registerAssistTarget?.({
        selection: () => "",
        focus: () => {},
        insert: () => {},
        run: () => false,
        // Read when asked: what a terminal shows changes while it runs.
        screen: () => shown.texts[index] ?? "",
      });
      onSession?.(5);
      return unregister;
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="terminal" data-restored={printed} />;
  },
}));

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  shown.texts = [];
  shown.made = 0;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
/** Longer than the debounce of tabs.json saves. */
const SAVE_WAIT = 700;

const fishTab = {
  source: { target: { type: "local", program: "/usr/bin/fish" } },
  layout: { kind: "split", id: "split-pane-2", direction: "row", ratio: 0.5, a: { kind: "pane", id: "pane-1" }, b: { kind: "pane", id: "pane-2" } },
  focused: "pane-1",
  panes: {},
};
const savedTabs = JSON.stringify({ version: 1, active: 0, tabs: [fishTab] });
const savedScreens = (tabs = savedTabs) => JSON.stringify({ version: 1, tabs, panes: { "pane-1": "$ make\nbuilt", "pane-2": "$ ls\nREADME" } });

interface Backend {
  settings?: Partial<TerminalSettings>;
  screens?: string | null;
  tabSets?: string | null;
}

function renderApp({ settings = {}, screens = savedScreens(), tabSets = null }: Backend) {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, ...settings });
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [] });
    if (cmd === "tabs_state_load") return savedTabs;
    if (cmd === "screens_state_load") return screens;
    if (cmd === "tab_sets_load") return tabSets;
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
}
const start = async (backend: Backend) => {
  renderApp(backend);
  await settle();
  await settle();
};

const restored = () => screen.queryAllByTestId("terminal").map((t) => t.dataset.restored);
const calls = (name: string) => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === name);
const screenSaves = () => calls("screens_state_save").map(([, args]) => JSON.parse((args as { contents: string }).contents));
const tabsSaves = () => calls("tabs_state_save").map(([, args]) => (args as { contents: string }).contents);
const last = <T,>(list: T[]) => list[list.length - 1];
const close = () => act(() => void window.dispatchEvent(new Event("beforeunload")));

describe("Restoring what terminals showed", () => {
  it("is off by default: nothing is read, shown or saved, and a saved file is deleted", async () => {
    await start({});
    expect(restored()).toEqual(["", ""]);
    expect(calls("screens_state_load")).toEqual([]);
    expect(calls("screens_state_delete").length).toBeGreaterThan(0);
    await settle(SAVE_WAIT);
    close();
    expect(screenSaves()).toEqual([]);
  });

  it("deletes the saved file when tabs are not restored either", async () => {
    await start({ settings: { restoreTabs: false, restoreScreens: true } });
    expect(calls("screens_state_load")).toEqual([]);
    expect(calls("screens_state_delete").length).toBeGreaterThan(0);
  });

  it("shows each restored pane what it showed, when on", async () => {
    await start({ settings: { restoreScreens: true } });
    expect(restored()).toEqual(["$ make\nbuilt", "$ ls\nREADME"]);
    expect(calls("screens_state_delete")).toEqual([]);
  });

  it("shows nothing when the screens were saved with other tabs", async () => {
    await start({ settings: { restoreScreens: true }, screens: savedScreens(`${savedTabs} `) });
    expect(restored()).toEqual(["", ""]);
  });

  it("saves each pane's screen with tabs.json, and again when the window closes", async () => {
    shown.texts = ["first pane", "second\x1b]52;c;eA==\x07 pane"];
    await start({ settings: { restoreScreens: true } });
    await settle(SAVE_WAIT);
    const tabs = last(tabsSaves());
    expect(last(screenSaves())).toEqual({ version: 1, tabs, panes: { "pane-1": "first pane", "pane-2": "second pane" } });
    const before = screenSaves().length;
    shown.texts = ["first pane\n$ make", "second pane"];
    close();
    expect(screenSaves()).toHaveLength(before + 1);
    expect(last(screenSaves()).panes["pane-1"]).toBe("first pane\n$ make");
    expect(last(screenSaves()).tabs).toBe(last(tabsSaves()));
  });

  it("holds the closing window until the screens and tabs are written, then quits", async () => {
    let onCloseRequested: (() => void) | null = null;
    const { listen } = await import("@tauri-apps/api/event");
    vi.mocked(listen).mockImplementation(async (event: string, handler: unknown) => {
      if (event === "main-window-close-requested") onCloseRequested = handler as () => void;
      return () => {};
    });
    shown.texts = ["first pane", "second pane"];
    await start({ settings: { restoreScreens: true } });
    await settle(SAVE_WAIT);
    // The write of the screen typed just before closing takes a while.
    let finishWrite = () => {};
    const backend = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "screens_state_save") return new Promise<null>((resolve) => (finishWrite = () => resolve(null)));
      return backend(cmd, args as never);
    });
    shown.texts = ["first pane\n$ ls\nREADME", "second pane"];
    expect(onCloseRequested).not.toBeNull();
    await act(async () => onCloseRequested!());
    expect(last(screenSaves()).panes["pane-1"]).toBe("first pane\n$ ls\nREADME");
    expect(calls("app_quit_saved")).toEqual([]);
    await act(async () => finishWrite());
    await settle();
    expect(calls("app_quit_saved")).toHaveLength(1);
  });

  it("saves what the terminals show while they run, without waiting for the window to close", async () => {
    shown.texts = ["$ ls", "$"];
    // Timers run as usual and can also be moved ahead.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await start({ settings: { restoreScreens: true } });
    await settle(SAVE_WAIT);
    shown.texts = ["$ ls\nREADME.md  src", "$"];
    const before = screenSaves().length;
    await act(() => vi.advanceTimersByTimeAsync(SCREENS_SAVE_INTERVAL_MS + 100));
    expect(screenSaves()).toHaveLength(before + 1);
    expect(last(screenSaves()).panes["pane-1"]).toBe("$ ls\nREADME.md  src");
    // Nothing changed since: nothing is written again.
    await act(() => vi.advanceTimersByTimeAsync(SCREENS_SAVE_INTERVAL_MS * 2));
    expect(screenSaves()).toHaveLength(before + 1);
  });

  it("keeps restoring tabs as before when on (regression)", async () => {
    await start({ settings: { restoreScreens: true } });
    expect(screen.queryAllByTestId("terminal")).toHaveLength(2);
    await settle(SAVE_WAIT);
    expect(JSON.parse(last(tabsSaves())).tabs).toHaveLength(1);
  });

  it("never gives a tab set's panes a screen, nor saves one in the set", async () => {
    const set = { name: "Work", tabs: { version: 1, active: 0, tabs: [fishTab] } };
    shown.texts = ["a", "b", "secret output", "more"];
    await start({ settings: { restoreScreens: true }, tabSets: JSON.stringify({ version: 1, sets: [set] }) });
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Tab sets…" }));
    const manager = await screen.findByRole("dialog", { name: "Tab sets" });
    fireEvent.click(within(manager).getByRole("button", { name: "Open the tab set “Work”" }));
    await settle();
    await settle();
    expect(restored()).toEqual(["$ make\nbuilt", "$ ls\nREADME", "", ""]);
    for (const [, args] of calls("tab_sets_save")) expect(JSON.stringify(args)).not.toContain("secret output");
  });
});
