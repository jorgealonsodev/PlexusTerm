// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

/** Whether the stub runs Claude Code (DEV mode) once its shell started. */
const shell = vi.hoisted(() => ({ runsCli: false }));
/** How far the stub's branch is from its upstream (null: no upstream). */
const backend = { tracking: null as { ahead: number; behind: number } | null };

/** Stands in for xterm: a local shell in /home/me/repo that reports its folder (OSC 7). */
vi.mock("./TerminalView", () => ({
  TerminalView: function StubTerminal({
    onSession,
    onCwd,
    onCommand,
  }: {
    onSession?: (id: number | null) => void;
    onCwd?: (path: string) => void;
    onCommand?: (command: string, prompt: string) => void;
  }) {
    useEffect(() => {
      onSession?.(1);
      onCwd?.("/home/me/repo");
      if (shell.runsCli) onCommand?.("claude", "$ ");
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="terminal" />;
  },
}));

afterEach(() => {
  cleanup();
  shell.runsCli = false;
  backend.tracking = null;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

const withBackend = (settings: object) =>
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === "settings_load") return JSON.stringify(settings);
    if (cmd === "git_branch_status")
      return (args as { path: string }).path === "/home/me/repo" ? { branch: "main", tracking: backend.tracking } : null;
    return null;
  });

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 10)));

describe("git branch under the terminal", () => {
  it("shows the branch of the terminal's folder in a bar under it in DEV mode, not in the tab", async () => {
    shell.runsCli = true;
    withBackend({});
    render(<App />);
    await screen.findByTestId("terminal");
    await settle();
    const branch = screen.getByTitle("Git branch: main. Click to switch to another branch");
    expect(branch.closest(".pane-footer")).not.toBeNull();
    expect(branch.closest(".tabbar")).toBeNull();
    expect(document.querySelector(".tabbar .tab__branch")).toBeNull();
  });

  it("shows how many commits the branch is ahead and behind its upstream next to it, only when not level", async () => {
    shell.runsCli = true;
    backend.tracking = { ahead: 2, behind: 1 };
    withBackend({});
    render(<App />);
    await screen.findByTestId("terminal");
    await settle();
    const counts = screen.getByText("↑2 ↓1");
    expect(counts.closest(".pane-footer")).not.toBeNull();
    expect(counts.title).toMatch(/^Commits ahead of the upstream branch \(not pushed yet\): 2\. Commits behind it \(not pulled yet\): 1\./);
    // Next to the branch, which still shows as before.
    expect(screen.getByTitle("Git branch: main. Click to switch to another branch")).toBeTruthy();
  });

  it("shows no counts level with the upstream", async () => {
    shell.runsCli = true;
    backend.tracking = { ahead: 0, behind: 0 };
    withBackend({});
    render(<App />);
    await screen.findByTestId("terminal");
    await settle();
    expect(screen.getByTitle("Git branch: main. Click to switch to another branch")).toBeTruthy();
    expect(document.querySelector(".branch-tracking")).toBeNull();
  });

  it("shows nothing and reads nothing outside DEV mode (L5)", async () => {
    withBackend({});
    render(<App />);
    await screen.findByTestId("terminal");
    await settle();
    expect(screen.queryByTitle(/^Git branch: main/)).toBeNull();
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === "git_branch_status")).toBe(false);
  });
});
