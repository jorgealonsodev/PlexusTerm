import { invoke } from "@tauri-apps/api/core";
import type { OpenWith, SftpEntry } from "../sftp/sftpClient";
import type { GitStatusEntry } from "../files/gitStatus";
import type { Tracking } from "../terminal/gitBranch";

/** The git repository of a local file or folder (`git_repo`). */
export interface RepoInfo {
  root: string;
  branch: string;
  dirty: boolean;
  /** How far the branch is from its upstream; null or missing without one. */
  tracking?: Tracking | null;
}

/** Wrappers around the `local_*` commands; entries have the SFTP browser's shape. */
export const local = {
  home: () => invoke<string>("local_home"),
  list: (path: string) => invoke<SftpEntry[]>("local_list", { path }),
  stat: (path: string) => invoke<SftpEntry>("local_stat", { path }),
  mkdir: (path: string) => invoke<void>("local_mkdir", { path }),
  /** Creates an empty file; fails if it already exists. */
  createFile: (path: string) => invoke<void>("local_create_file", { path }),
  /** Never replaces an existing `to`. */
  rename: (from: string, to: string) => invoke<void>("local_rename", { from, to }),
  /** Moves a file or folder into the folder `dir`; never replaces an entry. Resolves to its new path. */
  move: (from: string, dir: string) => invoke<string>("local_move", { from, dir }),
  copy: (from: string, dir: string) => invoke<string>("local_copy", { from, dir }),
  /** A folder is removed with everything inside it. */
  remove: (path: string, isDir: boolean) => invoke<void>("local_remove", { path, isDir }),
  chmod: (path: string, mode: number) => invoke<void>("local_chmod", { path, mode }),
  open: (path: string, openWith: OpenWith) => invoke<void>("local_open", { path, with: openWith }),
  /** Working folder of a local terminal's shell (pty id), or null when the system cannot tell. */
  shellCwd: (ptyId: number) => invoke<string | null>("pty_cwd", { id: ptyId }),
  /** The folder of the program in the terminal's foreground (its shell when none runs). */
  programCwd: (ptyId: number) => invoke<string | null>("pty_program_cwd", { id: ptyId }),
  /**
   * The file of image `n` pasted into the AI CLI in the terminal's foreground (`[Image #n]`), or null;
   * `cwd`, the folder its shell last reported, stands in where the CLI's cannot be read (Windows).
   */
  pastedImage: (ptyId: number, n: number, cwd: string | null) =>
    invoke<string | null>("pty_pasted_image", { id: ptyId, n, cwd }),
  /** The program in the terminal's foreground when it is not the shell (an AI CLI), by name. */
  foregroundProgram: (ptyId: number) => invoke<string | null>("pty_foreground_program", { id: ptyId }),
  /** Git status of the files under a folder (paths relative to it); empty outside a repository. */
  gitStatus: (path: string) => invoke<GitStatusEntry[]>("git_status", { path }),
  /** A text file's content (the first part of a long file). */
  readText: (path: string) => invoke<{ content: string }>("local_read_text", { path }).then((file) => file.content),
  /** The git repository of a file or folder: its folder, branch, whether it has changes and how far it is from its upstream; null outside one. */
  repoInfo: (path: string) => invoke<RepoInfo | null>("git_repo", { path }),
  /** A file's text in its repository's last commit, for the viewer's changed lines; null when it has none. */
  committedText: (path: string) => invoke<string | null>("git_head_text", { path }),
  /** An image a Markdown file shows (up to 20 MiB), as raw bytes; only image files are read. */
  readImage: (path: string) => invoke<ArrayBuffer>("local_read_image", { path }),
  /** A text file for the file viewer (the first 4 MiB), read with `encoding` or the one it shows. */
  viewText: (path: string, encoding?: string) =>
    invoke<{ path: string; content: string; truncated: boolean; encoding: string }>("local_view_text", { path, encoding }),
  /**
   * Saves the viewer's text in `encoding` over a file that still holds `expected` (the text the edits
   * started from), read with `expectedEncoding` (the same as `encoding` when omitted).
   */
  writeText: (path: string, expected: string, content: string, encoding?: string, expectedEncoding?: string) =>
    invoke<void>("local_write_text", { path, expected, content, encoding, expectedEncoding }),
  /** Writes a text file, replacing it. */
  saveText: (path: string, contents: string) => invoke<void>("save_text_file", { path, contents }),
};

/** The commands reject with `cannot <action> <path>: <cause>`. */
export function describeLocalError(err: unknown): string {
  return typeof err === "string" ? err : err instanceof Error ? err.message : String(err);
}
