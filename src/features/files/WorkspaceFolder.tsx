import { useEffect, useMemo, useRef, useState, type HTMLAttributes, type LiHTMLAttributes, type ReactNode } from "react";
import type { IconPack } from "./iconPacks";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useT } from "../../i18n/i18n";
import { InlineRename, useHoverF2 } from "../common/InlineRename";
import type { DirDrop } from "../drop/pathDrag";
import type { SftpEntry } from "../sftp/sftpClient";
import { FileTree, isInside, type FileTreeProps, type Reveal } from "./FileTree";
import { GitBadge, gitNameClass } from "./GitBadge";
import { indexGitStatus, rootDecoration, type Decoration, type GitStatusEntry } from "./gitStatus";
import { useGitStatus, type GitStatusOptions } from "./useGitStatus";

interface WorkspaceRootProps {
  name: string;
  path: string;
  open: boolean;
  onToggle: () => void;
  /** Coloured by what changed inside; null for nothing. */
  decoration: Decoration | null;
  /** The title's handlers, as a folder row's: its right-click menu and its drag onto a terminal. */
  titleProps?: HTMLAttributes<HTMLDivElement>;
  /** Renames this workspace root folder inline. */
  onRename?: (name: string) => void;
  /** Parent-controlled inline rename state for this root. */
  renaming?: boolean;
  /** Called when inline rename finishes (committed or cancelled). */
  onRenameDone?: () => void;
  children: ReactNode;
}

/**
 * A root of a DEV mode workspace with several folders, as in VS Code: a row with a chevron and the
 * folder's name that folds its tree, and a dot coloured by its git changes.
 */
export function WorkspaceRoot({
  name,
  path,
  open,
  onToggle,
  decoration,
  titleProps,
  onRename,
  renaming = false,
  onRenameDone,
  children,
}: WorkspaceRootProps) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [hovered, setHovered] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const isEditing = Boolean(onRename) && (editing || renaming);

  const finishRename = () => {
    setEditing(false);
    onRenameDone?.();
    toggleRef.current?.focus();
  };

  useHoverF2(
    hovered ? path : null,
    () => {
      if (onRename) setEditing(true);
    },
    Boolean(onRename) && !isEditing,
  );

  return (
    <section className="workspace-root" role="group" aria-label={name}>
      <div
        className="workspace-root__title"
        title={path}
        {...titleProps}
        onMouseEnter={(e) => {
          titleProps?.onMouseEnter?.(e);
          setHovered(true);
        }}
        onMouseLeave={(e) => {
          titleProps?.onMouseLeave?.(e);
          setHovered(false);
        }}
        onKeyDown={(e) => {
          titleProps?.onKeyDown?.(e);
          if (e.key === "F2" && onRename && !isEditing) {
            e.preventDefault();
            e.stopPropagation();
            setEditing(true);
          }
        }}
      >
        {isEditing ? (
          <div className="workspace-root__toggle">
            {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
            <InlineRename
              value={name}
              ariaLabel={t("sftp.dialog.renameTo", { name })}
              selectStem={false}
              className="sftp-row__rename"
              onCommit={(next) => {
                finishRename();
                onRename?.(next);
              }}
              onCancel={finishRename}
            />
          </div>
        ) : (
          <button ref={toggleRef} type="button" className="workspace-root__toggle" aria-expanded={open} onClick={onToggle}>
            {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
            <span className={`workspace-root__name${gitNameClass(decoration)}`}>{name}</span>
          </button>
        )}
        {decoration && <GitBadge decoration={decoration} />}
      </div>
      {open && children}
    </section>
  );
}

interface WorkspaceFolderProps {
  /** The folder added to the workspace. */
  path: string;
  /** Its name as the root's title. */
  name: string;
  list: (path: string) => Promise<SftpEntry[]>;
  readGit: (root: string) => Promise<GitStatusEntry[]>;
  describeError: (err: unknown) => string;
  /** The panel's git options; `loads` also lists this folder again (refresh, after a change). */
  git: GitStatusOptions;
  selected: string | null;
  onSelect: (entry: SftpEntry) => void;
  onOpen: (entry: SftpEntry) => void;
  /** Renames an entry in place (see FileTree). */
  onRename?: (entry: SftpEntry, name: string) => void;
  /** Parent-controlled path being renamed inline (root or tree entry). */
  renamingPath?: string | null;
  /** Called when inline rename finishes (committed or cancelled). */
  onRenameDone?: () => void;
  rowProps: (entry: SftpEntry) => LiHTMLAttributes<HTMLLIElement>;
  details: boolean;
  /** The icon pack of its tree (Settings → Files). */
  iconPack?: IconPack;
  /** The list's shortcuts on a row (see FileTree). */
  onRowKey?: FileTreeProps["onRowKey"];
  /** The root title's handlers (menu with Remove folder from workspace, drag). */
  titleProps: HTMLAttributes<HTMLDivElement>;
  /** Collapse Folders: changes when every open folder, this root included, should close. */
  collapse: number;
  /** Entries dropped on one of its folders (S2). */
  onDirDrop?: (drop: DirDrop) => void;
  /** A file to show: inside this folder, the root opens and its tree opens down to it. */
  reveal?: Reveal;
}

/** A folder added to the DEV mode workspace: a root with its own tree and its own git status. */
export function WorkspaceFolder(props: WorkspaceFolderProps) {
  const { path, name, list, readGit, describeError, git } = props;
  const [open, setOpen] = useState(true);
  const [entries, setEntries] = useState<SftpEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const describeRef = useRef(describeError);
  describeRef.current = describeError;

  // Collapse Folders closes the root itself too.
  const collapsedAt = useRef(props.collapse);
  useEffect(() => {
    if (props.collapse === collapsedAt.current) return;
    collapsedAt.current = props.collapse;
    setOpen(false);
  }, [props.collapse]);

  useEffect(() => {
    let live = true;
    list(path).then(
      (found) => {
        if (!live) return;
        setEntries(found ?? []);
        setError(null);
      },
      (err) => live && setError(describeRef.current(err)),
    );
    return () => {
      live = false;
    };
  }, [list, path, git.loads]);

  const revealId = props.reveal?.id;
  useEffect(() => {
    if (props.reveal && isInside(props.reveal.path, path)) setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealId]);

  const gitEntries = useGitStatus(readGit, path, git);
  const gitIndex = useMemo(() => indexGitStatus(gitEntries), [gitEntries]);

  const rootEntry: SftpEntry = {
    name,
    path,
    kind: "dir",
    size: 0,
    modified: null,
    permissions: null,
    uid: null,
    gid: null,
    user: null,
    group: null,
  };

  return (
    <WorkspaceRoot
      name={name}
      path={path}
      open={open}
      onToggle={() => setOpen((v) => !v)}
      decoration={rootDecoration(gitEntries)}
      titleProps={props.titleProps}
      renaming={props.renamingPath === path}
      onRename={props.onRename ? (next) => props.onRename?.(rootEntry, next) : undefined}
      onRenameDone={props.onRenameDone}
    >
      {error ? (
        <p className="sidebar__note form-error" role="alert">
          {error}
        </p>
      ) : (
        <FileTree
          entries={entries}
          list={list}
          describeError={describeError}
          loads={git.loads}
          selected={props.selected}
          onSelect={props.onSelect}
          onOpen={props.onOpen}
          onRename={props.onRename}
          renamingPath={props.renamingPath}
          onRenameDone={props.onRenameDone}
          details={props.details}
          iconPack={props.iconPack}
          onRowKey={props.onRowKey}
          gitIndex={gitIndex}
          rowProps={props.rowProps}
          collapse={props.collapse}
          dropDir={props.onDirDrop ? path : undefined}
          reveal={props.reveal}
          onDirDrop={props.onDirDrop}
        />
      )}
    </WorkspaceRoot>
  );
}
