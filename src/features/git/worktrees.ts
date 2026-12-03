import { invoke } from "@tauri-apps/api/core";

/** One worktree of a repository, as the backend lists it (the main one first). */
export interface Worktree {
  path: string;
  /** The branch checked out; null when `HEAD` is detached or the repository is bare. */
  branch: string | null;
  main: boolean;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
}

/** Why the backend refused to create or remove a worktree. */
export type WorktreeError = { kind: "dirty" } | { kind: "refused" | "failed"; message: string };

const lastPart = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

/** The name a worktree is shown by: its branch, else its folder's name. */
export const worktreeName = (worktree: Worktree) => worktree.branch ?? lastPart(worktree.path);

/** The repository's name: the folder of its main worktree. */
export const repositoryName = (list: readonly Worktree[]) => (list[0] ? lastPart(list[0].path).replace(/\.git$/, "") : "");

/** The worktree holding `folder`: the deepest one whose folder contains it. */
export function worktreeOf(list: readonly Worktree[], folder: string): Worktree | undefined {
  const inside = (root: string) => {
    const base = root.replace(/[\\/]+$/, "");
    return folder === base || folder.startsWith(`${base}/`) || folder.startsWith(`${base}\\`);
  };
  return list.filter((w) => inside(w.path)).sort((a, b) => b.path.length - a.path.length)[0];
}

/** A backend error as text. */
export function worktreeErrorText(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) return String((error as { message: unknown }).message);
  return String(error);
}

export const isDirtyError = (error: unknown) =>
  !!error && typeof error === "object" && (error as { kind?: unknown }).kind === "dirty";

export const worktreeClient = {
  list: (path: string) => invoke<Worktree[]>("git_worktrees", { path }),
  defaultPath: (path: string, branch: string) => invoke<string | null>("git_worktree_default_path", { path, branch }),
  add: (path: string, branch: string, target: string | null) => invoke<string>("git_worktree_add", { path, branch, target }),
  remove: (path: string, worktree: string, force: boolean) => invoke<null>("git_worktree_remove", { path, worktree, force }),
};
