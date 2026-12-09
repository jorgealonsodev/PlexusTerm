// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";
import { DEFAULT_SETTINGS } from "../settings/settings";
import type { SessionTarget } from "../sessions/types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
/** Stands in for xterm: a terminal whose session starts at once. */
vi.mock("../terminal/TerminalView", () => ({
  TerminalView: function StubTerminal({ target, onSession }: { target: SessionTarget; onSession?: (id: number | null) => void }) {
    useEffect(() => {
      onSession?.(5);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="terminal" data-target={JSON.stringify(target)} />;
  },
}));

afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

const prod = { id: "s1", name: "Prod", folder: "", host: "prod.example", port: 22, username: "ops", auth: { method: "agent" } };
const prodTab = { source: { sessionId: "s1" }, layout: { kind: "pane", id: "pane-3" }, focused: "pane-3", panes: {}, group: { name: "Servers", color: "#ef4444" } };
const fishTab = {
  source: { target: { type: "local", program: "/usr/bin/fish" } },
  layout: { kind: "pane", id: "pane-1" },
  focused: "pane-1",
  panes: { "pane-1": { cwd: "/home/me/repo" } },
};
// The newest snapshot is a minute old, younger than LAYOUT_SNAPSHOT_INTERVAL_MS: saving tabs.json at
// startup then takes no snapshot of its own, so the history holds only what each test loads.
const NEW = Date.now() - 60_000;
const OLD = NEW - 33 * 60 * 60_000;
const snapshot = (at: number, tabs: object[]) => ({ at, tabs: { version: 1, active: 0, tabs } });
const historyFile = (...snapshots: object[]) => JSON.stringify({ version: 1, snapshots });
const when = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });

function renderApp(history: string | null | Error) {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "settings_load") return JSON.stringify(DEFAULT_SETTINGS);
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [prod] });
    if (cmd === "layout_history_load") {
      if (history instanceof Error) throw history;
      return history;
    }
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
}
const start = async (history: string | null | Error = null) => {
  renderApp(history);
  await settle();
  // Under load the history may be read after the first renders: wait for it before going on.
  await waitFor(() => expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === "layout_history_load")).toBe(true));
  // And for the startup save of tabs.json, so it cannot land in the middle of a test (after Clear history, say).
  await waitFor(() => expect(written("tabs_state_save")).toHaveLength(1), { timeout: 3000 });
  await settle();
};

const tabs = () => within(document.querySelector<HTMLElement>(".tabbar")!).getAllByRole("tab");
const targets = () => screen.queryAllByTestId("terminal").map((t) => JSON.parse(t.dataset.target!));
const written = (cmd: string) =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([c]) => c === cmd)
    .map(([, args]) => (args as { contents: string }).contents);
const lastHistory = () => JSON.parse(written("layout_history_save").slice(-1)[0]).snapshots;

const openHistory = async () => {
  fireEvent.click(screen.getByRole("button", { name: "More" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Layout history…" }));
  return screen.findByRole("dialog", { name: "Layout history" });
};
const confirm = async (button: string) => {
  fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: button }));
  await settle();
};

describe("Recording the layout history", () => {
  it("takes a snapshot when tabs.json is saved, holding what tabs.json holds and each tab's title", async () => {
    await start();
    await settle(700);
    const [tabsJson] = written("tabs_state_save");
    expect(JSON.parse(tabsJson).tabs).toHaveLength(1);
    // tabs.json never holds titles: they change too often.
    expect(JSON.parse(tabsJson).tabs[0].title).toBeUndefined();
    expect(lastHistory()).toHaveLength(1);
    const { tabs: snapshotTabs, ...rest } = lastHistory()[0].tabs;
    const { tabs: savedTabs, ...savedRest } = JSON.parse(tabsJson);
    expect(rest).toEqual(savedRest);
    expect(snapshotTabs).toEqual(savedTabs.map((tab: object) => ({ ...tab, title: "Local shell" })));
  });

  it("writes nothing over a history file that could not be read", async () => {
    await start(new Error("denied"));
    await settle(700);
    expect(written("tabs_state_save")).toHaveLength(1);
    expect(written("layout_history_save")).toEqual([]);
  });
});

describe("Layout history dialog", () => {
  it("lists the snapshots newest first, with their time, tab count, groups and titles", async () => {
    await start(historyFile(snapshot(OLD, [fishTab]), snapshot(NEW, [fishTab, prodTab])));
    const items = within(await openHistory()).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain(when(NEW));
    expect(items[0].textContent).toContain("2 tabs");
    expect(items[0].textContent).toContain("Servers");
    expect(items[0].textContent).toContain("fish");
    expect(items[0].textContent).toContain("Prod");
    expect(items[1].textContent).toContain(when(OLD));
    expect(items[1].textContent).toContain("1 tab");
  });

  it("shows a snapshot's tabs with their titles before opening it, and hides them again", async () => {
    const titled = { ...fishTab, title: "✳ Fix the build", dev: { pane: "pane-1", cli: "claude" } };
    // A shell's title usually holds its folder already: it is not repeated below it.
    const shell = { ...fishTab, title: "me@host: /home/me/repo" };
    await start(historyFile(snapshot(NEW, [titled, prodTab, shell])));
    const dialog = await openHistory();
    const view = within(dialog).getByRole("button", { name: `Show the tabs of the layout from ${when(NEW)}` });
    expect(view.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(view);
    expect(view.getAttribute("aria-expanded")).toBe("true");
    const tabs = within(within(dialog).getByRole("list", { name: `Tabs of the layout from ${when(NEW)}` })).getAllByRole("listitem");
    // Each tab on its own line: its title, then what else it had.
    const lines = tabs.map((t) => Array.from(t.children, (part) => part.textContent));
    expect(lines).toEqual([["✳ Fix the build", "/home/me/repo · claude"], ["Prod", "Servers"], ["me@host: /home/me/repo"]]);
    fireEvent.click(view);
    expect(within(dialog).queryByRole("list", { name: `Tabs of the layout from ${when(NEW)}` })).toBeNull();
    // Nothing was opened.
    expect(screen.getAllByTestId("terminal")).toHaveLength(1);
  });

  it("opens a snapshot by adding its tabs, closing none", async () => {
    await start(historyFile(snapshot(NEW, [fishTab, prodTab])));
    const dialog = await openHistory();
    fireEvent.click(within(dialog).getByRole("button", { name: `Open the layout from ${when(NEW)}` }));
    await settle();
    await settle();
    expect(tabs()).toHaveLength(3);
    expect(tabs()[1].getAttribute("aria-selected")).toBe("true");
    expect(targets()).toEqual([
      { type: "local" },
      { type: "local", program: "/usr/bin/fish", cwd: "/home/me/repo" },
      { type: "ssh", host: "prod.example", port: 22, username: "ops", auth: { method: "agent" } },
    ]);
  });

  it("opens only one of a snapshot's tabs by double-clicking it (or Enter) in its list", async () => {
    await start(historyFile(snapshot(NEW, [fishTab, prodTab])));
    const dialog = await openHistory();
    fireEvent.click(within(dialog).getByRole("button", { name: `Show the tabs of the layout from ${when(NEW)}` }));
    const items = within(within(dialog).getByRole("list", { name: `Tabs of the layout from ${when(NEW)}` })).getAllByRole("listitem");
    expect(items[1].getAttribute("title")).toBe("Double-click to open only this tab");
    fireEvent.doubleClick(items[1]);
    await settle();
    await settle();
    expect(screen.queryByRole("dialog", { name: "Layout history" })).toBeNull();
    expect(targets()).toEqual([{ type: "local" }, { type: "ssh", host: "prod.example", port: 22, username: "ops", auth: { method: "agent" } }]);
    expect(tabs()[1].getAttribute("aria-selected")).toBe("true");
    // The keyboard does the same.
    const again = await openHistory();
    fireEvent.click(within(again).getByRole("button", { name: `Show the tabs of the layout from ${when(NEW)}` }));
    const first = within(within(again).getByRole("list", { name: `Tabs of the layout from ${when(NEW)}` })).getAllByRole("listitem")[0];
    fireEvent.keyDown(first, { key: "Enter" });
    await settle();
    await settle();
    expect(targets()).toHaveLength(3);
    expect(targets()[2]).toEqual({ type: "local", program: "/usr/bin/fish", cwd: "/home/me/repo" });
  });

  it("is offered by the command palette", async () => {
    await start(historyFile(snapshot(NEW, [fishTab])));
    act(() => void fireEvent.keyDown(window, { key: "P", ctrlKey: true, shiftKey: true }));
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "layout history" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByRole("dialog", { name: "Layout history" })).toBeTruthy();
  });

  it("deletes one snapshot once confirmed", async () => {
    await start(historyFile(snapshot(OLD, [fishTab]), snapshot(NEW, [prodTab])));
    await settle(700);
    const dialog = await openHistory();
    const before = written("layout_history_save").length;
    fireEvent.click(within(dialog).getByRole("button", { name: `Delete the layout from ${when(OLD)}` }));
    await confirm("Cancel");
    expect(written("layout_history_save")).toHaveLength(before);
    fireEvent.click(within(dialog).getByRole("button", { name: `Delete the layout from ${when(OLD)}` }));
    await confirm("Delete");
    expect(lastHistory().map((s: { at: number }) => s.at)).not.toContain(OLD);
    expect(lastHistory().map((s: { at: number }) => s.at)).toContain(NEW);
    expect(within(dialog).getAllByRole("listitem").length).toBe(lastHistory().length);
  });

  it("clears the history once confirmed", async () => {
    await start(historyFile(snapshot(OLD, [fishTab]), snapshot(NEW, [prodTab])));
    const dialog = await openHistory();
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear history…" }));
    await confirm("Clear");
    expect(lastHistory()).toEqual([]);
    expect(within(dialog).getByText("No layout snapshots yet.")).toBeTruthy();
    expect(tabs()).toHaveLength(1);
  });

  it("leaves Tab sets… in the More menu, opening its own dialog", async () => {
    await start();
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Tab sets…" }));
    expect(await screen.findByRole("dialog", { name: "Tab sets" })).toBeTruthy();
  });
});
