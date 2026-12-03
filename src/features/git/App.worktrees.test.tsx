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
/** Stands in for xterm: a local shell whose session starts at once. */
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

const worktree = (path: string, branch: string | null, main = false) => ({
  path,
  branch,
  main,
  bare: false,
  detached: branch === null,
  locked: false,
  prunable: false,
});
const list = [worktree("/home/me/repo", "main", true), worktree("/home/me/repo-worktrees/feat-x", "feat/x")];

/** Remove answers: what `git_worktree_remove` rejects with, by force. */
let removeError: Record<string, unknown> = {};

async function start() {
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    const a = (args ?? {}) as Record<string, unknown>;
    if (cmd === "settings_load") return JSON.stringify(DEFAULT_SETTINGS);
    if (cmd === "pty_cwd") return "/home/me/repo/src";
    if (cmd === "local_home") return "/home/me";
    if (cmd === "git_branch_status") return { branch: "main", tracking: null };
    if (cmd === "git_status") return [];
    if (cmd === "git_worktrees") return list;
    if (cmd === "git_worktree_default_path") return `/home/me/repo-worktrees/${String(a.branch).replace(/\//g, "-")}`;
    if (cmd === "git_worktree_add") return a.target;
    if (cmd === "git_worktree_remove") {
      const error = removeError[String(a.force)];
      if (error) throw error;
      return null;
    }
    if (cmd === "project_colors_get") return { tabColor: null, toolbarColor: null };
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
  await screen.findByTestId("terminal");
  await settle();
  // DEV mode shows the branch, and the worktrees button next to it.
  fireEvent.click(screen.getByRole("button", { name: /DEV mode/ }));
  await settle();
  await screen.findByTitle(/^Git branch: main\./);
}

const openMenu = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Git worktrees" }));
  await settle();
};
const answer = async (message: string, value?: string, button = "OK") => {
  // Questions about losing something are alert dialogs.
  const role = button === "OK" || button === "Create" ? "dialog" : "alertdialog";
  const dialog = await screen.findByRole(role, { name: message });
  if (value !== undefined) fireEvent.change(within(dialog).getByRole("textbox"), { target: { value } });
  fireEvent.click(within(dialog).getByRole("button", { name: button }));
  await settle();
};
const terminals = () => screen.getAllByTestId("terminal").map((el) => JSON.parse(el.dataset.target!));
const tabs = () => within(document.querySelector<HTMLElement>(".tabbar")!).getAllByRole("tab");
const calls = (name: string) => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === name).map(([, args]) => args);

describe("git worktrees (S4)", () => {
  it("creates a worktree for a new branch and opens it in a new tab, grouped under the repository", async () => {
    await start();
    await openMenu();
    expect(screen.getByRole("menuitem", { name: "Worktrees of repo" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "main (this terminal)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "New worktree…" }));
    await answer("Branch of the new worktree (an existing branch, or a new one from the current commit)", "feat/new");
    const folder = await screen.findByRole("dialog", { name: "Folder of the worktree" });
    expect(within(folder).getByRole("textbox")).toHaveProperty("value", "/home/me/repo-worktrees/feat-new");
    await answer("Folder of the worktree", undefined, "Create");
    expect(calls("git_worktree_add")).toEqual([
      { path: "/home/me/repo/src", branch: "feat/new", target: "/home/me/repo-worktrees/feat-new" },
    ]);
    await waitFor(() => expect(tabs()).toHaveLength(2));
    expect(terminals().some((target) => target.type === "local" && target.cwd === "/home/me/repo-worktrees/feat-new")).toBe(true);
    // Both tabs sit in the group named after the repository.
    expect(screen.getByTitle("Group: repo")).toBeTruthy();
    expect(tabs().every((tab) => tab.classList.contains("tab--grouped"))).toBe(true);
    expect(screen.getByText("Worktree feat/new created in /home/me/repo-worktrees/feat-new.")).toBeTruthy();
  });

  it("opens an existing worktree in a new tab in the repository's group", async () => {
    await start();
    await openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open feat/x" }));
    await settle();
    await waitFor(() => expect(tabs()).toHaveLength(2));
    expect(terminals().some((target) => target.cwd === "/home/me/repo-worktrees/feat-x")).toBe(true);
    expect(screen.getByTitle("Group: repo")).toBeTruthy();
    expect(tabs().every((tab) => tab.classList.contains("tab--grouped"))).toBe(true);
    expect(calls("git_worktree_add")).toEqual([]);
  });

  it("removes a worktree after asking, forcing only when its changes are confirmed lost; never offers the main one", async () => {
    removeError = { false: { kind: "dirty" } };
    await start();
    await openMenu();
    expect(screen.queryByRole("menuitem", { name: "Remove main…" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove feat/x…" }));
    await answer("Remove the worktree feat/x in /home/me/repo-worktrees/feat-x? Its branch is kept.", undefined, "Remove");
    await answer("The worktree feat/x has uncommitted changes, which will be lost. Remove it anyway?", undefined, "Remove anyway");
    expect(calls("git_worktree_remove")).toEqual([
      { path: "/home/me/repo/src", worktree: "/home/me/repo-worktrees/feat-x", force: false },
      { path: "/home/me/repo/src", worktree: "/home/me/repo-worktrees/feat-x", force: true },
    ]);
    expect(screen.getByText("Worktree feat/x removed.")).toBeTruthy();
    removeError = {};
  });

  it("keeps a worktree with changes when forcing is declined", async () => {
    removeError = { false: { kind: "dirty" } };
    await start();
    await openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove feat/x…" }));
    await answer("Remove the worktree feat/x in /home/me/repo-worktrees/feat-x? Its branch is kept.", undefined, "Remove");
    await answer("The worktree feat/x has uncommitted changes, which will be lost. Remove it anyway?", undefined, "Cancel");
    expect(calls("git_worktree_remove")).toEqual([
      { path: "/home/me/repo/src", worktree: "/home/me/repo-worktrees/feat-x", force: false },
    ]);
    removeError = {};
  });
});
