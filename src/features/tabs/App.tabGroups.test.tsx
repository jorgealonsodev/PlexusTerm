// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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

const localTab = (pane: string, cwd: string) => ({
  source: { target: { type: "local", program: "/usr/bin/fish" } },
  layout: { kind: "pane", id: pane },
  focused: pane,
  panes: { [pane]: { cwd } },
});

/** The app with two local tabs restored: one in the git repository "PlexusTerm", one outside any. */
async function start() {
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === "settings_load") return JSON.stringify(DEFAULT_SETTINGS);
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [] });
    if (cmd === "tabs_state_load")
      return JSON.stringify({ version: 1, active: 0, tabs: [localTab("pane-1", "/src/PlexusTerm/docs"), localTab("pane-2", "/tmp")] });
    if (cmd === "git_repo") {
      const path = (args as { path: string }).path;
      return path.startsWith("/src/PlexusTerm") ? { root: "/src/PlexusTerm", branch: "main", dirty: false } : null;
    }
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
  await settle();
  await settle();
}

const tabs = () => within(document.querySelector<HTMLElement>(".tabbar")!).getAllByRole("tab");
const groupFromMenu = async (tab: HTMLElement) => {
  fireEvent.contextMenu(tab, { clientX: 1, clientY: 1 });
  fireEvent.click(screen.getByRole("menuitem", { name: "Add to group…" }));
  return screen.findByRole("dialog", { name: "Group name" });
};
const answer = async (prompt: HTMLElement, value?: string) => {
  if (value !== undefined) fireEvent.change(within(prompt).getByRole("textbox"), { target: { value } });
  fireEvent.click(within(prompt).getByRole("button", { name: "OK" }));
  await settle();
};
const savedTabs = () => {
  const saves = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "tabs_state_save");
  return saves.length ? JSON.parse((saves[saves.length - 1][1] as { contents: string }).contents).tabs : [];
};

describe("tab groups in the app", () => {
  it("offers the tab's repository as the group name, and the group shows before its tabs", async () => {
    await start();
    const prompt = await groupFromMenu(tabs()[0]);
    expect(within(prompt).getByRole("textbox")).toHaveProperty("value", "PlexusTerm");
    await answer(prompt);
    expect(screen.getByTitle("Group: PlexusTerm")).toBeTruthy();
    expect(tabs()[0].classList.contains("tab--grouped")).toBe(true);
    // Saved with the tabs, so it comes back at the next start.
    await settle(600);
    expect(savedTabs()[0].group).toEqual({ name: "PlexusTerm", color: "#c0392b" });
  });

  it("takes another name typed instead, and a tab outside a repository starts with an empty name", async () => {
    await start();
    const prompt = await groupFromMenu(tabs()[1]);
    expect(within(prompt).getByRole("textbox")).toHaveProperty("value", "");
    await answer(prompt, "proyecto1");
    expect(screen.getByTitle("Group: proyecto1")).toBeTruthy();
  });

  it("adds a tab to an existing group by its name", async () => {
    await start();
    await answer(await groupFromMenu(tabs()[0]), "proyecto1");
    await answer(await groupFromMenu(tabs()[1]), "Proyecto1");
    expect(screen.getAllByTitle(/^Group:/)).toHaveLength(1);
    expect(tabs().every((tab) => tab.classList.contains("tab--grouped"))).toBe(true);
  });

  it("renames a group inline without a modal via right-click and hover+F2", async () => {
    await start();
    await answer(await groupFromMenu(tabs()[0]), "alpha");
    fireEvent.contextMenu(screen.getByTitle("Group: alpha"), { clientX: 1, clientY: 1 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename group…" }));
    expect(screen.queryByRole("dialog", { name: "Group name" })).toBeNull();
    const input = screen.getByRole("textbox", { name: "Rename group…" });
    fireEvent.change(input, { target: { value: "beta" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await settle();
    expect(screen.getByTitle("Group: beta")).toBeTruthy();

    fireEvent.mouseEnter(screen.getByTitle("Group: beta"));
    fireEvent.keyDown(window, { key: "F2" });
    expect(screen.queryByRole("dialog", { name: "Group name" })).toBeNull();
    const f2Input = screen.getByRole("textbox", { name: "Rename group…" });
    fireEvent.change(f2Input, { target: { value: "gamma" } });
    fireEvent.keyDown(f2Input, { key: "Enter" });
    await settle();
    expect(screen.getByTitle("Group: gamma")).toBeTruthy();
  });

  it("refuses to rename a group to the name of another group", async () => {
    await start();
    await answer(await groupFromMenu(tabs()[0]), "a");
    await answer(await groupFromMenu(tabs()[1]), "b");
    fireEvent.contextMenu(screen.getByTitle("Group: b"), { clientX: 1, clientY: 1 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename group…" }));
    expect(screen.queryByRole("dialog", { name: "Group name" })).toBeNull();
    const input = screen.getByRole("textbox", { name: "Rename group…" });
    fireEvent.change(input, { target: { value: "A" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await settle();
    expect(screen.getByTitle("Group: b")).toBeTruthy();
    expect(await screen.findByText("Another group is already called “a”.")).toBeTruthy();
  });
});
