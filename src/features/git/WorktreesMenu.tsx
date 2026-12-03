import { useState, type MouseEvent } from "react";
import { FolderGit2 } from "lucide-react";
import { useT } from "../../i18n/i18n";
import { useDialogs } from "../dialogs/DialogProvider";
import { local } from "../local/localClient";
import { ContextMenu, type ContextMenuItem } from "../menu/ContextMenu";
import {
  isDirtyError,
  repositoryName,
  worktreeClient,
  worktreeErrorText,
  worktreeName,
  worktreeOf,
  type Worktree,
} from "./worktrees";

/** The folder a local terminal works in, read as the branch switcher reads it: its program's, else its shell's. */
async function folderOf(ptyId: number, cwd: string | null): Promise<string | null> {
  return (await local.programCwd(ptyId).catch(() => null)) ?? cwd ?? (await local.shellCwd(ptyId).catch(() => null));
}

/**
 * The worktrees button in the bar under a local DEV mode terminal, next to its branch: lists the
 * repository's git worktrees to open one in a new tab, creates one for a branch (opened at once),
 * and removes one after asking (never the main one; its branch stays).
 */
export function WorktreesMenu({
  ptyId,
  cwd,
  onOpen,
  onNotice,
}: {
  ptyId: number;
  cwd: string | null;
  /** Opens a new tab in the worktree `path`, grouped under the repository `repo`. */
  onOpen: (path: string, repo: string) => void;
  onNotice: (text: string) => void;
}) {
  const t = useT();
  const dialogs = useDialogs();
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);

  const create = async (folder: string, repo: string) => {
    const branch = (
      await dialogs.prompt({ message: t("app.worktrees.branchPrompt"), defaultValue: "", confirmLabel: t("common.ok") })
    )?.trim();
    if (!branch) return;
    const suggested = await worktreeClient.defaultPath(folder, branch).catch(() => null);
    const target = await dialogs.prompt({
      message: t("app.worktrees.folderPrompt"),
      defaultValue: suggested ?? "",
      confirmLabel: t("app.worktrees.createLabel"),
    });
    if (target === null) return;
    try {
      const path = await worktreeClient.add(folder, branch, target.trim() || null);
      onNotice(t("app.worktrees.created", { name: branch, path }));
      onOpen(path, repo);
    } catch (error) {
      onNotice(t("app.worktrees.createFailed", { error: worktreeErrorText(error) }));
    }
  };

  const remove = async (folder: string, worktree: Worktree) => {
    const name = worktreeName(worktree);
    const sure = await dialogs.confirm({
      message: t("app.worktrees.removeConfirm", { name, path: worktree.path }),
      confirmLabel: t("app.worktrees.removeLabel"),
      danger: true,
    });
    if (!sure) return;
    const attempt = (force: boolean) => worktreeClient.remove(folder, worktree.path, force);
    try {
      try {
        await attempt(false);
      } catch (error) {
        if (!isDirtyError(error)) throw error;
        const force = await dialogs.confirm({
          message: t("app.worktrees.dirtyConfirm", { name }),
          confirmLabel: t("app.worktrees.removeAnyway"),
          danger: true,
        });
        if (!force) return;
        await attempt(true);
      }
      onNotice(t("app.worktrees.removed", { name }));
    } catch (error) {
      onNotice(t("app.worktrees.removeFailed", { name, error: worktreeErrorText(error) }));
    }
  };

  const open = async (e: MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const folder = await folderOf(ptyId, cwd);
    const list = folder ? await worktreeClient.list(folder).catch(() => [] as Worktree[]) : [];
    if (!folder || list.length === 0) return;
    const repo = repositoryName(list);
    const here = worktreeOf(list, folder);
    const usable = list.filter((w) => !w.bare);
    const others = usable.filter((w) => w !== here);
    const removable = others.filter((w) => !w.main);
    const items: ContextMenuItem[] = [
      { label: t("app.worktrees.title", { repo }), onSelect: () => {}, disabled: true },
      { separator: true },
      ...(here && !here.bare ? [{ label: t("app.worktrees.current", { name: worktreeName(here) }), onSelect: () => {}, disabled: true }] : []),
      ...others.map((w) => ({ label: t("app.worktrees.open", { name: worktreeName(w) }), onSelect: () => onOpen(w.path, repo) })),
      ...(others.length === 0 ? [{ label: t("app.worktrees.none"), onSelect: () => {}, disabled: true }] : []),
      { separator: true },
      { label: t("app.worktrees.create"), onSelect: () => void create(folder, repo) },
      ...(removable.length > 0 ? [{ separator: true as const }] : []),
      ...removable.map((w) => ({
        label: t("app.worktrees.remove", { name: worktreeName(w) }),
        onSelect: () => void remove(folder, w),
        danger: true,
      })),
    ];
    setMenu({ x: rect.left, y: rect.top, items });
  };

  return (
    <>
      <button
        type="button"
        className="pane-footer__worktrees"
        title={t("app.worktrees.button")}
        aria-label={t("app.worktrees.button")}
        aria-haspopup="menu"
        // Keep the keyboard focus in the terminal.
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => void open(e)}
      >
        <FolderGit2 size={13} aria-hidden="true" />
      </button>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </>
  );
}
