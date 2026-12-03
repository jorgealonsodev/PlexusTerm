// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";
import { DEFAULT_SETTINGS, type TerminalSettings } from "../settings/settings";
import type { SessionTarget } from "../sessions/types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("../terminal/TerminalView", () => ({
  TerminalView: (props: {
    target: SessionTarget;
    active: boolean;
    onExit: (code: number | null) => void;
    onCwd?: (path: string) => void;
  }) => (
    <div data-testid="terminal" data-target={JSON.stringify(props.target)} data-active={String(props.active)}>
      <button onClick={() => props.onCwd?.("/src/app")}>report folder</button>
      <button onClick={() => props.onExit(0)}>exit 0</button>
      <button onClick={() => props.onExit(127)}>exit 127</button>
    </div>
  ),
}));

afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

async function renderApp(settings: Partial<TerminalSettings>) {
  vi.mocked(invoke).mockImplementation(async (cmd: string) =>
    cmd === "settings_load" ? JSON.stringify({ ...DEFAULT_SETTINGS, ...settings }) : null,
  );
  render(<App />);
  await settle();
  await settle();
  // The pane's shell reports its folder (OSC 7).
  fireEvent.click(screen.getByText("report folder"));
}

const popup = () => document.querySelector<HTMLElement>(".popup-terminal");
const popupTerminal = () => within(popup()!).getByTestId("terminal");
const paneTerminals = () => screen.queryAllByTestId("terminal").filter((t) => !popup()?.contains(t));
const press = async (init: KeyboardEventInit) => {
  act(() => void fireEvent.keyDown(window, init));
  await settle();
};
const popupShellKey = { key: "O", ctrlKey: true, shiftKey: true };

describe("popup terminal (S7)", () => {
  it("opens a shell over the tab in the pane's folder, hides and shows it with its key, and closes when it exits", async () => {
    await renderApp({ localShell: "/usr/bin/fish", localShellArgs: "-l" });
    expect(popup()).toBeNull();

    await press(popupShellKey);
    expect(JSON.parse(popupTerminal().dataset.target!)).toEqual({
      type: "local",
      program: "/usr/bin/fish",
      args: ["-l"],
      cwd: "/src/app",
    });
    expect(popupTerminal().dataset.active).toBe("true");
    // The layout is left as it was: still one pane.
    expect(paneTerminals()).toHaveLength(1);

    // Hidden, the process keeps running (the terminal stays mounted).
    await press(popupShellKey);
    expect(popup()!.hidden).toBe(true);
    expect(popupTerminal().dataset.active).toBe("false");
    await press(popupShellKey);
    expect(popup()!.hidden).toBe(false);

    fireEvent.click(within(popup()!).getByText("exit 0"));
    expect(popup()).toBeNull();
    expect(paneTerminals()).toHaveLength(1);
  });

  it("runs a popup command from its shortcut and from the palette, and keeps a failed one open until closed", async () => {
    await renderApp({
      localShell: "/bin/bash",
      popupCommands: [{ name: "lazygit", command: "lazygit", shortcut: "Ctrl+Alt+G" }],
    });
    await press({ key: "g", ctrlKey: true, altKey: true });
    expect(JSON.parse(popupTerminal().dataset.target!)).toEqual({
      type: "local",
      program: "/bin/bash",
      args: ["-c", "lazygit"],
      cwd: "/src/app",
    });
    expect(within(popup()!).getByText("lazygit")).toBeTruthy();

    // Not installed: the shell's error stays on screen with the exit status.
    fireEvent.click(within(popup()!).getByText("exit 127"));
    expect(popup()).toBeTruthy();
    expect(popup()!.textContent).toContain("127");
    fireEvent.click(within(popup()!).getByRole("button", { name: "Close the popup terminal" }));
    expect(popup()).toBeNull();

    await press({ key: "P", ctrlKey: true, shiftKey: true });
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "Popup: lazygit" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await settle();
    await settle();
    expect(JSON.parse(popupTerminal().dataset.target!).args).toEqual(["-c", "lazygit"]);
  });

  it("closes the shown popup and opens another command in its place", async () => {
    await renderApp({ popupCommands: [{ name: "htop", command: "htop", shortcut: "Ctrl+Alt+H" }] });
    await press(popupShellKey);
    expect(JSON.parse(popupTerminal().dataset.target!).args).toBeUndefined();
    await press({ key: "h", ctrlKey: true, altKey: true });
    expect(JSON.parse(popupTerminal().dataset.target!).args).toEqual(["-c", "htop"]);
    expect(document.querySelectorAll(".popup-terminal")).toHaveLength(1);
  });
});
