// @vitest-environment jsdom
import { DEFAULT_FONT_FAMILY } from "./settings";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

/** Stands in for xterm: shows the font size it was given. */
vi.mock("../terminal/TerminalView", () => ({
  TerminalView: ({ settings }: { settings?: { fontSize: number } }) => (
    <div data-testid="terminal">font {settings?.fontSize}</div>
  ),
}));

afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockClear();
});

const saved = () =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([cmd]) => cmd === "settings_save")
    .map(([, args]) => JSON.parse((args as { contents: string }).contents));

describe("App settings (S15.2, S15.6)", () => {
  it("changes the font size of every terminal with Ctrl+= / Ctrl+- / Ctrl+0 and saves it", async () => {
    render(<App />);
    await act(() => Promise.resolve());
    expect(screen.getByTestId("terminal").textContent).toBe("font 14");
    const ctrl = (key: string) => act(() => void fireEvent.keyDown(window, { key, ctrlKey: true }));
    ctrl("=");
    ctrl("=");
    expect(screen.getByTestId("terminal").textContent).toBe("font 16");
    ctrl("-");
    expect(screen.getByTestId("terminal").textContent).toBe("font 15");
    ctrl("0");
    expect(screen.getByTestId("terminal").textContent).toBe("font 14");
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(saved().map((s) => s.fontSize)).toEqual([15, 16, 15, 14]);
  });

  it("changes only the AI chat text with Ctrl+= / Ctrl+- / Ctrl+0 while the chat has the focus", async () => {
    render(<App />);
    await act(() => Promise.resolve());
    const chat = document.createElement("section");
    chat.className = "chat";
    const input = document.createElement("textarea");
    chat.appendChild(input);
    document.body.appendChild(chat);
    try {
      input.focus();
      const ctrl = (key: string) => act(() => void fireEvent.keyDown(input, { key, ctrlKey: true }));
      ctrl("=");
      ctrl("=");
      expect(document.documentElement.style.getPropertyValue("--chat-scale")).toBe(String(15 / 13));
      expect(screen.getByTestId("terminal").textContent).toBe("font 14");
      ctrl("0");
      expect(document.documentElement.style.getPropertyValue("--chat-scale")).toBe("1");
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(saved().map((s) => s.chatFontSize)).toEqual([14, 15, 13]);
      expect(saved().every((s) => s.fontSize === 14)).toBe(true);
    } finally {
      chat.remove();
    }
  });

  it("sizes the Explorer, the file viewer or DEV mode's tab column with Ctrl+= / Ctrl+-, as Ctrl+wheel does", async () => {
    render(<App />);
    await act(() => Promise.resolve());
    const area = (className: string) => {
      const box = document.createElement("div");
      box.className = className;
      const button = document.createElement("button");
      box.appendChild(button);
      document.body.appendChild(box);
      return { box, button };
    };
    const places = [area("sidebar__panel sftp"), area("viewer__code"), area("tabbar tabbar--column")];
    try {
      for (const { button } of places) {
        button.focus();
        act(() => void fireEvent.keyDown(button, { key: "=", ctrlKey: true }));
        act(() => void fireEvent.keyDown(button, { key: "-", ctrlKey: true }));
        act(() => void fireEvent.keyDown(button, { key: "=", ctrlKey: true }));
      }
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      const last = saved().slice(-1)[0];
      expect(last).toMatchObject({ explorerFontSize: 14, viewerFontSize: 14, tabColumnFontSize: 14, fontSize: 14 });
    } finally {
      for (const { box } of places) box.remove();
    }
  });

  it("draws the interface in Segoe UI by default, or in the font chosen in Settings", async () => {
    render(<App />);
    await act(() => Promise.resolve());
    expect(document.documentElement.style.getPropertyValue("--ui-font")).toBe('"Segoe UI"');
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const font = screen.getByLabelText("Interface font") as HTMLSelectElement;
    expect(font.value).toBe("Segoe UI");
    fireEvent.change(font, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(document.documentElement.style.getPropertyValue("--ui-font")).toBe("system-ui");
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(saved().slice(-1)[0]).toMatchObject({ uiFont: "" });
  });

  it("draws the file viewer in the terminal's font unless Settings choose an editor font", async () => {
    render(<App />);
    await act(() => Promise.resolve());
    expect(document.documentElement.style.getPropertyValue("--viewer-font")).toBe(DEFAULT_FONT_FAMILY);
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const font = screen.getByLabelText("Editor font") as HTMLSelectElement;
    expect(font.value).toBe("");
    fireEvent.change(font, { target: { value: '"Fira Code Variable", monospace' } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(document.documentElement.style.getPropertyValue("--viewer-font")).toBe('"Fira Code Variable", monospace');
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(saved().slice(-1)[0]).toMatchObject({ editorFont: '"Fira Code Variable", monospace' });
  });

  it("sets the interface and the chat text sizes from Settings, apart from the terminal's", async () => {
    render(<App />);
    await act(() => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.change(screen.getByLabelText("Interface text size"), { target: { value: "16" } });
    fireEvent.change(screen.getByLabelText("AI chat text size"), { target: { value: "18" } });
    fireEvent.change(screen.getByLabelText("File viewer text size"), { target: { value: "20" } });
    fireEvent.change(screen.getByLabelText("Explorer text size"), { target: { value: "15" } });
    fireEvent.change(screen.getByLabelText("DEV tab column text size"), { target: { value: "17" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(document.documentElement.style.getPropertyValue("--ui-scale")).toBe(String(16 / 13));
    expect(document.documentElement.style.getPropertyValue("--chat-scale")).toBe(String(18 / 13));
    expect(document.documentElement.style.getPropertyValue("--viewer-scale")).toBe(String(20 / 13));
    expect(document.documentElement.style.getPropertyValue("--explorer-scale")).toBe(String(15 / 13));
    expect(document.documentElement.style.getPropertyValue("--tab-column-scale")).toBe(String(17 / 13));
    expect(screen.getByTestId("terminal").textContent).toBe("font 14");
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(saved().slice(-1)[0]).toMatchObject({ uiFontSize: 16, chatFontSize: 18, viewerFontSize: 20, explorerFontSize: 15, tabColumnFontSize: 17, fontSize: 14 });
  });

  it("edits the settings from the toolbar gear", async () => {
    render(<App />);
    await act(() => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.change(screen.getByLabelText("Terminal font size"), { target: { value: "20" } });
    fireEvent.click(screen.getByLabelText("Right click pastes"));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByTestId("terminal").textContent).toBe("font 20");
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(saved().slice(-1)[0]).toMatchObject({ fontSize: 20, rightClickPastes: false });
  });

  it("colours the whole interface with the chosen scheme and swaps the logo for light schemes", async () => {
    render(<App />);
    await act(() => Promise.resolve());
    const root = document.documentElement;
    expect(root.style.getPropertyValue("--bg")).toBe("#1e1e2e");
    expect((screen.getByAltText("PlexusTerm") as HTMLImageElement).src).not.toContain("light");
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.change(screen.getByLabelText("Colour scheme"), { target: { value: "solarized-light" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(root.style.getPropertyValue("--bg")).toBe("#fdf6e3");
    expect(root.style.getPropertyValue("color-scheme")).toBe("light");
    expect(root.dataset.theme).toBe("light");
    expect((screen.getByAltText("PlexusTerm") as HTMLImageElement).src).toContain("light");
  });

  it("shows an icon next to every toolbar action and sidebar tab", async () => {
    render(<App />);
    await act(() => Promise.resolve());
    for (const name of ["Terminal", "SSH", "Serial", "More", "Tools", "Split right", "Split down", "Multi-exec", "Record macro", "Settings"]) {
      expect(screen.getByRole("button", { name }).querySelector("svg"), name).not.toBeNull();
    }
    // Labels can shrink or hide on narrow windows; the tooltip still names the action.
    for (const name of ["Terminal", "SSH", "Serial", "Split right", "Split down", "Multi-exec", "Record macro"]) {
      const button = screen.getByRole("button", { name });
      expect(button.querySelector(".btn__label")?.textContent).toBe(name);
      expect(button.title).toContain(name);
    }
    expect(document.querySelector(".toolbar")?.classList.contains("toolbar--compact")).toBe(false);
    const sidebarTabs = [...document.querySelectorAll(".sidebar__tabs [role=tab]")];
    expect(sidebarTabs.map((t) => t.textContent)).toEqual(["Explorer", "Sessions", "SFTP", "Tunnels", "Macros"]);
    for (const tab of sidebarTabs) expect(tab.querySelector("svg"), tab.textContent!).not.toBeNull();
  });

  it("saves the icon-only toolbar preference and restores labels when disabled", async () => {
    render(<App />);
    await act(() => Promise.resolve());
    const toolbar = document.querySelector(".toolbar")!;
    expect(toolbar.classList.contains("toolbar--icons-only")).toBe(false);
    for (const enabled of [true, false]) {
      fireEvent.click(screen.getByRole("button", { name: "Settings" }));
      fireEvent.click(screen.getByLabelText("Show only icons in the toolbar"));
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(toolbar.classList.contains("toolbar--icons-only")).toBe(enabled);
      for (const name of ["Terminal", "SSH", "Serial", "More", "Tools", "Split right", "Split down", "Multi-exec", "Record macro"]) {
        const button = screen.getByRole("button", { name });
        expect(button.querySelector("svg")).not.toBeNull();
        expect(button.title).toContain(name);
      }
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(saved().slice(-1)[0]).toMatchObject({ toolbarIconsOnly: enabled });
    }
  });

  it("arranges the toolbar from Settings → Toolbar and saves the layout", async () => {
    render(<App />);
    await act(() => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("tab", { name: "Toolbar" }));
    fireEvent.click(screen.getByRole("button", { name: "SSH: options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Hide" }));
    fireEvent.click(screen.getByRole("button", { name: "Port scanner…: options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to the toolbar" }));
    fireEvent.click(screen.getByRole("button", { name: "Record macro: options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to “More”" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("button", { name: "SSH" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Record macro" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Port scanner…" }));
    expect(screen.getByRole("dialog", { name: "Port scanner" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(screen.getByRole("menuitemcheckbox", { name: "Record macro" }).getAttribute("aria-checked")).toBe("false");
    // Settings stays, or there would be no way back.
    expect(screen.getByRole("button", { name: "Settings" })).toBeTruthy();
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    const layout = saved().slice(-1)[0].toolbarLayout;
    expect(layout.hidden).toEqual(["ssh"]);
    expect(layout.bar.slice(-1)[0]).toEqual({ kind: "action", id: "portScan" });
  });

  it("keeps the default toolbar until the layout is changed", async () => {
    render(<App />);
    await act(() => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Tools" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "SSH key generator…",
      "Port scanner…",
      "Network scanner…",
      "Wake On LAN…",
      "Hide remote monitor",
    ]);
  });

  it("opens Wake On LAN from the Tools menu", async () => {
    render(<App />);
    await act(() => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Tools" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Wake On LAN…" }));
    expect(screen.getByRole("dialog", { name: "Wake On LAN" })).toBeTruthy();
  });
});
