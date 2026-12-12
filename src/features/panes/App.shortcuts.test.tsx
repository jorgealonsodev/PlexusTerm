// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../../App";

/** What settings.json holds for the next render. */
const stored = vi.hoisted(() => ({ json: null as string | null }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string) => (cmd === "settings_load" ? stored.json : null)),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("../terminal/TerminalView", () => ({ TerminalView: () => <div data-testid="terminal" /> }));

afterEach(() => {
  cleanup();
  stored.json = null;
});

const renderWith = async (shortcuts: Record<string, string>) => {
  stored.json = JSON.stringify({ shortcuts });
  render(<App />);
  await screen.findByTestId("terminal");
};
const terminals = () => screen.queryAllByTestId("terminal").length;
const key = (init: KeyboardEventInit) => act(() => void fireEvent.keyDown(window, init));

describe("customised shortcuts in the app", () => {
  it("opens a terminal on the user's combination, and no longer on the default one", async () => {
    await renderWith({ newTerminal: "Ctrl+Alt+N" });
    expect(terminals()).toBe(1);
    key({ key: "T", ctrlKey: true, shiftKey: true });
    expect(terminals()).toBe(1);
    key({ key: "n", ctrlKey: true, altKey: true });
    expect(terminals()).toBe(2);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("menuitem", { name: /Terminal/ }).textContent).toContain("Ctrl+Alt+N");
  });

  it("an action without a default works once bound", async () => {
    await renderWith({ wakeOnLan: "Alt+W" });
    key({ key: "w", altKey: true });
    expect(screen.getByRole("dialog", { name: "Wake On LAN" })).toBeTruthy();
  });

  it("an unbound action does nothing", async () => {
    await renderWith({});
    key({ key: "w", altKey: true });
    expect(screen.queryByRole("dialog", { name: "Wake On LAN" })).toBeNull();
  });

  it("a cleared default stops triggering and leaves the title without a shortcut", async () => {
    await renderWith({ toggleMultiExec: "" });
    key({ key: "M", ctrlKey: true, shiftKey: true });
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const item = screen.getByRole("menuitemcheckbox", { name: "Multi-exec" });
    expect(item.getAttribute("aria-checked")).toBe("false");
    expect(item.textContent).toBe("Multi-exec");
  });

  it("moves between tabs and closes the tab with bound shortcuts", async () => {
    await renderWith({ nextTab: "Ctrl+PageDown", previousTab: "Ctrl+PageUp", closeTab: "Alt+Q" });
    key({ key: "T", ctrlKey: true, shiftKey: true });
    const selected = () => screen.getAllByRole("tab").filter((t) => t.getAttribute("aria-selected") === "true");
    const before = selected();
    key({ key: "PageDown", ctrlKey: true });
    expect(selected()).not.toEqual(before);
    key({ key: "PageUp", ctrlKey: true });
    expect(selected()).toEqual(before);
    key({ key: "q", altKey: true });
    expect(terminals()).toBe(1);
  });

  it("Alt+number goes to that tab, and does nothing past the last one", async () => {
    await renderWith({});
    key({ key: "T", ctrlKey: true, shiftKey: true });
    key({ key: "T", ctrlKey: true, shiftKey: true });
    const tabs = () => within(document.querySelector<HTMLElement>(".tabbar")!).getAllByRole("tab");
    const selectedIndex = () => tabs().findIndex((t) => t.getAttribute("aria-selected") === "true");
    expect(tabs()).toHaveLength(3);
    key({ key: "1", altKey: true });
    expect(selectedIndex()).toBe(0);
    key({ key: "2", altKey: true });
    expect(selectedIndex()).toBe(1);
    key({ key: "9", altKey: true });
    expect(selectedIndex()).toBe(1);
  });

  it("shows the effective shortcut in the pane close button and the toolbar", async () => {
    await renderWith({ closePane: "Alt+X", toggleSidebar: "Alt+B" });
    key({ key: "D", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(document.querySelector(".pane__corner")).not.toBeNull());
    fireEvent.mouseEnter(document.querySelector(".pane__corner")!);
    expect(screen.getAllByRole("button", { name: "Close pane" })[0].title).toBe("Close pane (Alt+X closes the focused one)");
    expect(screen.getByRole("button", { name: "Hide sidebar" }).title).toBe("Hide sidebar (Alt+B)");
  });

  it("zooms the focused pane with Ctrl+Shift+O and shows every pane again", async () => {
    await renderWith({});
    key({ key: "D", ctrlKey: true, shiftKey: true });
    expect(terminals()).toBe(2);
    const shown = () => document.querySelectorAll(".pane:not([hidden])").length;
    expect(shown()).toBe(2);
    key({ key: "O", ctrlKey: true, shiftKey: true });
    expect(shown()).toBe(1);
    // The hidden pane keeps its terminal.
    expect(terminals()).toBe(2);
    expect(screen.getByRole("button", { name: /Zoomed/ })).toBeTruthy();
    key({ key: "O", ctrlKey: true, shiftKey: true });
    expect(shown()).toBe(2);
  });

  it("swaps the focused pane with Alt+Shift+Arrow, keeping its terminal", async () => {
    await renderWith({});
    key({ key: "D", ctrlKey: true, shiftKey: true });
    // Left to right as shown (the panes keep their place in the page).
    const order = () =>
      [...document.querySelectorAll<HTMLElement>(".pane")]
        .map((p) => [p.dataset.paneId, p.style.left] as const)
        .sort((a, b) => parseFloat(a[1] || "0") - parseFloat(b[1] || "0"));
    const before = order();
    key({ key: "ArrowLeft", altKey: true, shiftKey: true });
    const after = order();
    expect(after.map(([id]) => id)).toEqual(before.map(([id]) => id).reverse());
    expect(terminals()).toBe(2);
  });
});
