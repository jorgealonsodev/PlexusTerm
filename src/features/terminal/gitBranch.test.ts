// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { BRANCH_WATCH_MS, branchSourceOf, useGitBranch, type BranchSource, type BranchStatus } from "./gitBranch";

/** What the backend answers for a branch without an upstream. */
const at = (branch: string | null): BranchStatus | null => (branch === null ? null : { branch, tracking: null });

afterEach(() => invoke.mockReset());

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const answer = (answers: Record<string, unknown>) =>
  invoke.mockImplementation(async (cmd: string) => (cmd in answers ? answers[cmd] : null));

const local: BranchSource = { kind: "local", sessionId: 3 };
const ssh: BranchSource = { kind: "ssh", sessionId: 8 };

describe("branchSourceOf", () => {
  it("reads local and SSH terminals only, once they are connected", () => {
    expect(branchSourceOf({ type: "local" }, 3)).toEqual(local);
    expect(branchSourceOf({ type: "ssh" } as never, 8)).toEqual(ssh);
    expect(branchSourceOf({ type: "local" }, null)).toBeNull();
    for (const type of ["mosh", "telnet", "serial"]) expect(branchSourceOf({ type } as never, 4)).toBeNull();
  });
});

describe("useGitBranch", () => {
  it("reads the branch of a local folder from the backend", async () => {
    answer({ git_branch_status: at("main") });
    const { result } = renderHook(() => useGitBranch(local, "/home/me/project", 0, true));
    await settle();
    expect(result.current?.branch).toBe("main");
    expect(invoke).toHaveBeenCalledWith("git_branch_status", { path: "/home/me/project" });
  });

  it("carries how many commits the branch is ahead and behind its upstream, and keeps the same answer while it does not change", async () => {
    const status = { branch: "main", tracking: { ahead: 2, behind: 1 } };
    answer({ git_branch_status: status });
    const { result, rerender } = renderHook(({ prompt }) => useGitBranch(local, "/ahead", prompt, true), {
      initialProps: { prompt: 0 },
    });
    await settle();
    expect(result.current).toEqual(status);
    const first = result.current;
    // Read again with the same counts (a fresh object from the backend): the same value is kept.
    answer({ git_branch_status: { branch: "main", tracking: { ahead: 2, behind: 1 } } });
    rerender({ prompt: 1 });
    await settle();
    expect(result.current).toBe(first);
    answer({ git_branch_status: { branch: "main", tracking: { ahead: 0, behind: 1 } } });
    rerender({ prompt: 2 });
    await settle();
    expect(result.current?.tracking).toEqual({ ahead: 0, behind: 1 });
  });

  it("reads it again when the folder changes and when the prompt comes back, not otherwise", async () => {
    answer({ git_branch_status: at("main") });
    const { result, rerender } = renderHook(({ cwd, prompt }) => useGitBranch(local, cwd, prompt, true), {
      initialProps: { cwd: "/a", prompt: 0 },
    });
    await settle();
    rerender({ cwd: "/a", prompt: 0 });
    await settle();
    expect(invoke).toHaveBeenCalledTimes(1);
    answer({ git_branch_status: at("feature") });
    rerender({ cwd: "/a", prompt: 1 });
    await settle();
    expect(result.current?.branch).toBe("feature");
    answer({ git_branch_status: null });
    rerender({ cwd: "/b", prompt: 1 });
    await settle();
    expect(result.current).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("reads it again when the window comes back (a branch switched in another app), not while hidden", async () => {
    // Hooks of earlier tests are still mounted and read too: count this folder's reads only.
    const reads = () => invoke.mock.calls.filter(([, args]) => (args as { path?: string })?.path === "/back").length;
    answer({ git_branch_status: at("main") });
    const { result } = renderHook(() => useGitBranch(local, "/back", 0, true));
    await settle();
    expect(result.current?.branch).toBe("main");
    answer({ git_branch_status: at("master") });
    act(() => window.dispatchEvent(new Event("focus")));
    await settle();
    expect(result.current?.branch).toBe("master");
    expect(reads()).toBe(2);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await settle();
    expect(reads()).toBe(2);
    hidden.mockReturnValue(false);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await settle();
    expect(reads()).toBe(3);
    hidden.mockRestore();
  });

  it("asks the shell for its folder when it does not report one (OSC 7)", async () => {
    answer({ pty_cwd: "/srv/app", git_branch_status: at("release") });
    const { result } = renderHook(() => useGitBranch(local, null, 0, true));
    await settle();
    expect(invoke).toHaveBeenCalledWith("pty_cwd", { id: 3 });
    expect(invoke).toHaveBeenCalledWith("git_branch_status", { path: "/srv/app" });
    expect(result.current?.branch).toBe("release");
  });

  it("runs git over the SSH session for remote folders, asking the server for the folder when needed", async () => {
    answer({ ssh_shell_cwd: "/var/www", ssh_git_branch_status: at("prod") });
    const { result } = renderHook(() => useGitBranch(ssh, null, 0, true));
    await settle();
    expect(invoke).toHaveBeenCalledWith("ssh_shell_cwd", { id: 8 });
    expect(invoke).toHaveBeenCalledWith("ssh_git_branch_status", { id: 8, path: "/var/www" });
    expect(result.current?.branch).toBe("prod");
  });

  it("shows nothing when turned off, without a source, or when reading fails", async () => {
    answer({ git_branch_status: at("main") });
    const off = renderHook(() => useGitBranch(local, "/a", 0, false));
    const none = renderHook(() => useGitBranch(null, "/a", 0, true));
    await settle();
    expect(off.result.current).toBeNull();
    expect(none.result.current).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    invoke.mockRejectedValue(new Error("gone"));
    const failing = renderHook(() => useGitBranch(local, "/a", 0, true));
    await settle();
    expect(failing.result.current).toBeNull();
  });

  it("ignores an answer for a folder the terminal has already left", async () => {
    let finish: (status: BranchStatus | null) => void = () => {};
    invoke.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const { result, rerender } = renderHook(({ cwd }) => useGitBranch(local, cwd, 0, true), {
      initialProps: { cwd: "/old" },
    });
    invoke.mockResolvedValueOnce(null);
    rerender({ cwd: "/new" });
    await settle();
    await act(async () => finish(at("stale")));
    expect(result.current).toBeNull();
  });

  it("follows a running CLI's folder and branch while watching: a worktree or a switched branch shows at once", async () => {
    vi.useFakeTimers();
    try {
      const branches: Record<string, string> = { "/repo": "main", "/repo-wt": "feature" };
      let program = "/repo";
      invoke.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd === "pty_program_cwd") return program;
        if (cmd === "git_branch_status") return at(branches[(args as { path: string }).path] ?? null);
        return null;
      });
      const { result, rerender } = renderHook(({ watch }) => useGitBranch(local, "/repo", 0, true, watch), {
        initialProps: { watch: false },
      });
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(result.current?.branch).toBe("main");
      // Not watching: nothing is read again.
      program = "/repo-wt";
      await act(() => vi.advanceTimersByTimeAsync(BRANCH_WATCH_MS.local * 3));
      expect(result.current?.branch).toBe("main");
      rerender({ watch: true });
      await act(() => vi.advanceTimersByTimeAsync(BRANCH_WATCH_MS.local));
      expect(result.current?.branch).toBe("feature");
      branches["/repo-wt"] = "other";
      await act(() => vi.advanceTimersByTimeAsync(BRANCH_WATCH_MS.local));
      expect(result.current?.branch).toBe("other");
    } finally {
      vi.useRealTimers();
    }
  });

  it("watches an SSH terminal less often, through its session", async () => {
    vi.useFakeTimers();
    try {
      invoke.mockImplementation(async (cmd: string) => (cmd === "ssh_shell_cwd" ? "/srv/wt" : cmd === "ssh_git_branch_status" ? at("hotfix") : null));
      const { result } = renderHook(() => useGitBranch(ssh, "/srv/app", 0, true, true));
      await act(() => vi.advanceTimersByTimeAsync(0));
      await act(() => vi.advanceTimersByTimeAsync(BRANCH_WATCH_MS.ssh));
      expect(result.current?.branch).toBe("hotfix");
      expect(invoke).toHaveBeenCalledWith("ssh_git_branch_status", { id: 8, path: "/srv/wt" });
      expect(BRANCH_WATCH_MS.ssh).toBeGreaterThan(BRANCH_WATCH_MS.local);
    } finally {
      vi.useRealTimers();
    }
  });
});
