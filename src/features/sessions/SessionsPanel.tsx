import { Download, Folder, FolderOpen, FolderPlus, Globe, KeyRound, Monitor, Plus, SquareTerminal, Upload, Usb, Waypoints } from "lucide-react";
import { ToolButton } from "../files/ToolButton";
import { startPointerDrag } from "../drop/pathDrag";
import { loadFoldedSessionFolders, saveFoldedSessionFolders } from "../sidebar/uiMemory";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { useEffect, useId, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { usePlatform } from "../platform/usePlatform";
import type { SessionKind } from "./sessionForm";
import { InlineRename, useHoverF2 } from "../common/InlineRename";
import {
  buildTree,
  isLocalSession,
  isMoshSession,
  isRdpSession,
  isSerialSession,
  isSshSession,
  isVncSession,
  normalizeFolder,
  renameFolder,
  sshCommandOf,
  isTelnetSession,
  type LibrarySession,
  type SavedRdpSession,
  type SavedVncSession,
  type SessionLibrary,
  type TreeNode,
} from "./library";
import { IniImportDialog, type ImportResult } from "./IniImportDialog";
import { ContextMenu, type ContextMenuItem } from "../menu/ContextMenu";
import { decodeIni, parseSessionsIni, planImport, type ParsedImport } from "./iniImport";
import { parseSshConfig } from "./sshConfigImport";
import { vncAddress } from "./types";
import { EXPORT_FILE_NAME, exportLibrary, planLibraryImport } from "./sessionsExport";
import type { LibraryStatus } from "./useSessionLibrary";
import { t, useT } from "../../i18n/i18n";
import { HelpTip } from "../sidebar/HelpTip";
import { writeText } from "../terminal/clipboard";
import { rdpAddress } from "./types";
import "./sessionsPanel.css";

interface SessionsPanelProps {
  library: SessionLibrary;
  status: LibraryStatus;
  saveError: string | null;
  onOpen: (session: LibrarySession) => void;
  /** Opens the New session form for a session of `kind` in `folder` ("" is the root). */
  onNewSession: (folder: string, kind: SessionKind) => void;
  onEdit: (session: LibrarySession) => void;
  onDelete: (session: LibrarySession) => void;
  /**
   * Asks for a folder's name and creates it inside `parent`; resolves to the folder's path once
   * created (null when cancelled), so the panel can remember which section it was made for.
   */
  onNewFolder: (parent: string) => Promise<string | null> | void;
  /** Renames a folder in place (or moves it when `nextName` contains `/`). */
  onRenameFolder?: (oldPath: string, nextName: string) => void;
  /** Renames a saved session in place. */
  onRenameSession?: (session: LibrarySession, nextName: string) => void;
  onDeleteFolder: (path: string) => void;
  /** Saves the sessions confirmed in the import preview. */
  onImport: (sessions: LibrarySession[]) => void;
  /** Saves a copy of the session next to it. */
  onDuplicate: (session: LibrarySession) => void;
  /** Moves a session to another folder ("" is the root), dragged onto it. */
  onMove: (session: LibrarySession, folder: string) => void;
  /** Opens an RDP session in the system's RDP client (R15); without it the menu has no such item. */
  onOpenNative?: (session: SavedRdpSession) => void;
  /** No RDP client was found (R16): "Open in native client" is greyed out, saying why. */
  nativeClientMissing?: boolean;
  /** Opens a VNC session in the system's VNC viewer (V10, R15); without it the menu has no such item. */
  onOpenVncNative?: (session: SavedVncSession) => void;
  /** No VNC viewer was found (R15): a VNC session's "Open in native client" is greyed out, saying why. */
  vncNativeClientMissing?: boolean;
}

/** The folder (`data-session-folder`, "" for the root) under a point while a session is dragged. */
export function sessionFolderAt(x: number, y: number): Element | null {
  const hit = typeof document.elementFromPoint === "function" ? document.elementFromPoint(x, y) : null;
  return hit?.closest("[data-session-folder]") ?? null;
}

/** The panel's two lists: terminal sessions (SSH, serial, Telnet, Mosh, local) and remote desktops (RDP, VNC). */
const SECTION = { TERMINAL: "terminal", REMOTE: "remote" } as const;
type Section = (typeof SECTION)[keyof typeof SECTION];

const sectionOf = (s: LibrarySession): Section =>
  isRdpSession(s) || isVncSession(s) ? SECTION.REMOTE : SECTION.TERMINAL;

/**
 * Keys of the folded set, remembered across restarts with the folded folders: a terminal folder keeps
 * its bare path (as before the sections existed); NUL never appears in a folder path.
 */
const foldKey = (section: Section, path: string) => (section === SECTION.TERMINAL ? path : `\u0000${section}/${path}`);
const sectionFoldKey = (section: Section) => `\u0000section/${section}`;
/**
 * Kept with the folded keys too: a folder made for remote desktops, so it shows there while it is
 * empty. Folders made for terminals keep no key, as before the choice existed.
 */
const REMOTE_FOLDER_PREFIX = "\u0000folderSection/remote/";
const remoteFolderKey = (path: string) => `${REMOTE_FOLDER_PREFIX}${path}`;

/**
 * The folder tree of one section: its sessions, and the folders holding them. A folder with no session
 * of any kind shows in the section it was made for (`madeForRemote`), the terminal one by default.
 */
function sectionTree(
  library: SessionLibrary,
  filter: string,
  section: Section,
  madeForRemote: (path: string) => boolean,
): TreeNode[] {
  const own = buildTree({ ...library, sessions: library.sessions.filter((s) => sectionOf(s) === section) }, filter);
  const holdsSessions = (path: string) =>
    library.sessions.some((s) => s.folder === path || s.folder.startsWith(`${path}/`));
  const emptyShowsHere = (path: string) => (madeForRemote(path) ? SECTION.REMOTE : SECTION.TERMINAL) === section;
  const prune = (nodes: TreeNode[]): TreeNode[] =>
    nodes.flatMap((node): TreeNode[] => {
      if (node.kind === "session") return [node];
      const children = prune(node.children);
      const keep = children.length > 0 || (!holdsSessions(node.path) && emptyShowsHere(node.path));
      return keep ? [{ ...node, children }] : [];
    });
  return prune(own);
}

type Menu =
  | { kind: "session"; session: LibrarySession; x: number; y: number }
  | { kind: "folder"; section: Section; path: string; x: number; y: number }
  /** A section heading's: a new folder for that section. */
  | { kind: "section"; section: Section; x: number; y: number }
  /** The session types, for a new session in `folder`. */
  | { kind: "newSession"; folder: string; x: number; y: number }
  /** Which section a new folder at the root is for. */
  | { kind: "newFolder"; x: number; y: number };

/** Every session inside a folder, subfolders included, in tree order. */
function sessionsUnder(node: TreeNode): LibrarySession[] {
  return node.kind === "session" ? [node.session] : node.children.flatMap(sessionsUnder);
}

/** Tooltip of a session row: where it connects. */
function sessionTooltip(session: LibrarySession, library: SessionLibrary): string {
  // Before SSH, which every session with a host would otherwise be taken for.
  if (isRdpSession(session)) return `rdp ${rdpAddress(session, true)}`;
  if (isVncSession(session)) return `vnc ${vncAddress(session, true)}`;
  if (isSerialSession(session)) return `${session.path} @ ${session.baud}`;
  if (isTelnetSession(session)) return `telnet ${session.host}:${session.port}`;
  if (isLocalSession(session)) {
    const shell = session.program ?? t("sessions.panel.localDefaultShell");
    return session.cwd ? t("sessions.panel.localTooltip", { shell, dir: session.cwd }) : shell;
  }
  if (isMoshSession(session)) {
    const ssh = library.sessions.find((s) => s.id === session.sshSessionId);
    return ssh ? t("sessions.panel.moshTooltip", { name: ssh.name }) : t("sessions.panel.moshOrphanTooltip");
  }
  return `${session.username}@${session.host}:${session.port}`;
}

const KIND_ICONS = {
  ssh: KeyRound,
  serial: Usb,
  telnet: Globe,
  mosh: Waypoints,
  local: SquareTerminal,
  rdp: Monitor,
  vnc: Monitor,
} as const;

/** The New session menu: the terminal types, then the remote desktops, as the sections list them. */
const TERMINAL_KINDS = ["ssh", "serial", "telnet", "mosh", "local"] as const;
const REMOTE_KINDS = ["rdp", "vnc"] as const;

const kindLabel = (kind: SessionKind): string =>
  ({
    ssh: "SSH",
    serial: t("sessions.edit.serial"),
    telnet: "Telnet",
    mosh: "Mosh",
    local: t("sessions.edit.local"),
    rdp: "RDP",
    vnc: "VNC",
  })[kind];

function KindIcon({ kind }: { kind: SessionKind }) {
  const Icon = KIND_ICONS[kind];
  return <Icon size={15} className={`tree-row__icon tree-row__icon--${kind}`} data-kind={kind} />;
}

/** The session's type as an icon coloured by type (SSH, serial, Telnet, Mosh, local or remote desktop). */
function SessionIcon({ session }: { session: LibrarySession }) {
  return <KindIcon kind={session.kind ?? "ssh"} />;
}

/** The folder node at `path`, searching the whole tree. */
function findFolder(nodes: TreeNode[], path: string): TreeNode | null {
  for (const node of nodes) {
    if (node.kind !== "folder") continue;
    if (node.path === path) return node;
    const inner = findFolder(node.children, path);
    if (inner) return inner;
  }
  return null;
}

export function SessionsPanel(props: SessionsPanelProps) {
  const { library, status, saveError } = props;
  const t = useT();
  const [filter, setFilter] = useState("");
  // Folders stay folded as they were left, across restarts.
  // Folders made for remote desktops are remembered with them (see REMOTE_FOLDER_PREFIX).
  const [collapsed, setCollapsed] = useState<Set<string>>(loadFoldedSessionFolders);
  const trees = useMemo(() => {
    const madeForRemote = (path: string) => collapsed.has(remoteFolderKey(path));
    return {
      [SECTION.TERMINAL]: sectionTree(library, filter, SECTION.TERMINAL, madeForRemote),
      [SECTION.REMOTE]: sectionTree(library, filter, SECTION.REMOTE, madeForRemote),
    };
  }, [library, filter, collapsed]);
  const offerMosh = usePlatform() !== "windows";
  /** Changes the remembered keys (folds, sections of new folders) and saves them. */
  const remember = (change: (keys: Set<string>) => void) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      change(next);
      saveFoldedSessionFolders(next);
      return next;
    });
  // A deleted folder's section is forgotten, once the library is read (never while it loads).
  const folders = library.folders;
  const ready = status.state === "ready";
  useEffect(() => {
    if (!ready) return;
    setCollapsed((prev) => {
      const stale = [...prev].filter(
        (key) => key.startsWith(REMOTE_FOLDER_PREFIX) && !folders.includes(key.slice(REMOTE_FOLDER_PREFIX.length)),
      );
      if (stale.length === 0) return prev;
      const next = new Set(prev);
      stale.forEach((key) => next.delete(key));
      saveFoldedSessionFolders(next);
      return next;
    });
  }, [folders, ready]);
  const sectionIds = useId();
  const editable = status.state === "ready";
  const [importResult, setImportResult] = useState<ImportResult | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [importMenu, setImportMenu] = useState<{ x: number; y: number } | null>(null);
  /** The result of the last export, shown under the search box. */
  const [exportNote, setExportNote] = useState<{ error: boolean; text: string } | null>(null);
  type RenameTarget =
    | { kind: "folder"; section: Section; path: string }
    | { kind: "session"; id: string };
  const [renaming, setRenaming] = useState<RenameTarget | null>(null);
  const [hovered, setHovered] = useState<RenameTarget | null>(null);
  useHoverF2(hovered, (target) => setRenaming(target), editable && renaming === null);
  const openMenu = (
    e: ReactMouseEvent,
    target:
      | { kind: "session"; session: LibrarySession }
      | { kind: "folder"; section: Section; path: string }
      | { kind: "section"; section: Section },
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ ...target, x: e.clientX, y: e.clientY });
  };
  /** Opens a menu under the button clicked. */
  const openBelow = (
    e: ReactMouseEvent<HTMLElement>,
    target: { kind: "newSession"; folder: string } | { kind: "newFolder" },
  ) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setMenu({ ...target, x: rect.left, y: rect.bottom });
  };

  /** Creates a folder inside `parent` and remembers the section it is for while it stays empty. */
  const createFolder = async (parent: string, section: Section) => {
    const path = await props.onNewFolder(parent);
    if (!path) return;
    remember((keys) => {
      if (section === SECTION.REMOTE) keys.add(remoteFolderKey(path));
      else keys.delete(remoteFolderKey(path));
    });
  };

  /** Renames `oldPath` to `nextName` and carries over its folded and section keys. */
  const commitFolderRename = (oldPath: string, nextName: string) => {
    setRenaming(null);
    const cleaned = normalizeFolder(nextName);
    if (!cleaned) return;
    const slash = oldPath.lastIndexOf("/");
    const parent = slash === -1 ? "" : oldPath.slice(0, slash);
    const newPath = cleaned.includes("/") ? cleaned : parent ? `${parent}/${cleaned}` : cleaned;
    if (newPath === oldPath) return;
    if (renameFolder(library, oldPath, nextName) === library) return;
    props.onRenameFolder?.(oldPath, nextName);
    const rewrite = (path: string) =>
      path === oldPath ? newPath : path.startsWith(`${oldPath}/`) ? `${newPath}${path.slice(oldPath.length)}` : path;
    const remoteFoldPrefix = `\u0000${SECTION.REMOTE}/`;
    remember((keys) => {
      const next = [...keys].map((key) => {
        if (key.startsWith(REMOTE_FOLDER_PREFIX)) {
          return `${REMOTE_FOLDER_PREFIX}${rewrite(key.slice(REMOTE_FOLDER_PREFIX.length))}`;
        }
        if (key.startsWith(remoteFoldPrefix)) {
          return `${remoteFoldPrefix}${rewrite(key.slice(remoteFoldPrefix.length))}`;
        }
        if (!key.startsWith("\u0000")) {
          return rewrite(key);
        }
        return key;
      });
      keys.clear();
      next.forEach((k) => keys.add(k));
    });
  };

  const kindItem = (folder: string, kind: SessionKind): ContextMenuItem => ({
    label: kindLabel(kind),
    icon: <KindIcon kind={kind} />,
    onSelect: () => props.onNewSession(folder, kind),
  });

  const newSessionItems = (folder: string): ContextMenuItem[] => {
    const terminals = TERMINAL_KINDS.filter((kind) => offerMosh || kind !== "mosh");
    return [
      ...terminals.map((kind) => kindItem(folder, kind)),
      { separator: true },
      ...REMOTE_KINDS.map((kind) => kindItem(folder, kind)),
    ];
  };

  const menuItems = (m: Menu): ContextMenuItem[] => {
    if (m.kind === "newSession") {
      return newSessionItems(m.folder);
    }
    if (m.kind === "newFolder") {
      return [
        { label: t("sessions.menu.terminalsFolder"), onSelect: () => void createFolder("", SECTION.TERMINAL) },
        { label: t("sessions.menu.remoteFolder"), onSelect: () => void createFolder("", SECTION.REMOTE) },
      ];
    }
    if (m.kind === "section") {
      return [{ label: t("sessions.menu.newFolder"), onSelect: () => void createFolder("", m.section) }];
    }
    if (m.kind === "session") {
      const { session } = m;
      // Enter connects the selected session too.
      const connect = { label: t("common.connect"), shortcut: "Enter", onSelect: () => props.onOpen(session) };
      const copy = isSshSession(session)
        ? [{ label: t("sessions.menu.copySshCommand"), onSelect: () => void writeText(sshCommandOf(session)).catch(() => {}) }]
        : [];
      const onOpenNative = props.onOpenNative;
      const onOpenVncNative = props.onOpenVncNative;
      const native: ContextMenuItem[] =
        onOpenNative && isRdpSession(session)
          ? [
              {
                label: t("rdp.native.open"),
                onSelect: () => onOpenNative(session),
                ...(props.nativeClientMissing ? { disabled: true, title: t("rdp.native.error.noClient") } : {}),
              },
            ]
          : onOpenVncNative && isVncSession(session)
            ? [
                {
                  label: t("rdp.native.open"),
                  onSelect: () => onOpenVncNative(session),
                  ...(props.vncNativeClientMissing ? { disabled: true, title: t("vnc.native.error.noClient") } : {}),
                },
              ]
            : [];
      if (!editable) return [connect, ...native, ...copy];
      return [
        connect,
        ...native,
        ...copy,
        { label: t("common.rename"), onSelect: () => setRenaming({ kind: "session", id: session.id }) },
        { label: t("sessions.menu.edit"), onSelect: () => props.onEdit(session) },
        { label: t("sessions.menu.duplicate"), onSelect: () => props.onDuplicate(session) },
        { separator: true },
        { label: t("common.delete"), onSelect: () => props.onDelete(session), danger: true },
      ];
    }
    // "Connect all" opens what the folder shows in the section its menu was opened from.
    const folder = findFolder(trees[m.section], m.path);
    const inside = folder ? sessionsUnder(folder) : [];
    const connectAll = {
      label: t("sessions.menu.connectAll", { count: inside.length }),
      onSelect: () => inside.forEach((session) => props.onOpen(session)),
      disabled: inside.length === 0,
    };
    if (!editable) return [connectAll];
    return [
      {
        label: t("sessions.menu.newSessionHere"),
        submenu: newSessionItems(m.path),
      },
      { label: t("sessions.menu.newFolderHere"), onSelect: () => void createFolder(m.path, m.section) },
      connectAll,
      { separator: true },
      { label: t("sessions.menu.renameFolder"), onSelect: () => setRenaming({ kind: "folder", section: m.section, path: m.path }) },
      { label: t("sessions.menu.deleteFolder"), onSelect: () => props.onDeleteFolder(m.path), danger: true },
    ];
  };

  const previewImport = async (read: () => Promise<ParsedImport | null>) => {
    try {
      const parsed = await read();
      if (parsed) setImportResult({ ok: true, plan: planImport(library, parsed, () => crypto.randomUUID()) });
    } catch (err) {
      setImportResult({ ok: false, error: String(err) });
    }
  };

  const readBytes = async (path: string) => new Uint8Array(await invoke<number[]>("import_read_file", { path }));

  // Native dialog + bounded backend read: the same path as SFTP uploads, which works in WebKitGTK.
  const importIniFile = () =>
    previewImport(async () => {
      const path = await open({
        title: t("sessions.panel.importTitle"),
        multiple: false,
        directory: false,
        filters: [{ name: t("sessions.panel.importFilter"), extensions: ["ini"] }],
      });
      if (typeof path !== "string") return null;
      return parseSessionsIni(decodeIni(await readBytes(path)));
    });

  /** A file written by Export: its sessions are previewed like any other import. */
  const importExport = async () => {
    const path = await open({
      title: t("sessions.panel.importJsonTitle"),
      multiple: false,
      directory: false,
      filters: [{ name: t("sessions.panel.exportFilter"), extensions: ["json"] }],
    }).catch(() => null);
    if (typeof path !== "string") return;
    try {
      const json = new TextDecoder().decode(await readBytes(path));
      setImportResult({ ok: true, plan: planLibraryImport(library, json, () => crypto.randomUUID()) });
    } catch (err) {
      setImportResult({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };

  /** Saves every session and folder to a file the user picks; no passwords are in it. */
  const exportSessions = async () => {
    setExportNote(null);
    const path = await save({
      title: t("sessions.panel.exportTitle"),
      defaultPath: EXPORT_FILE_NAME,
      filters: [{ name: t("sessions.panel.exportFilter"), extensions: ["json"] }],
    }).catch(() => null);
    if (!path) return;
    try {
      await invoke("save_text_file", { path, contents: exportLibrary(library) });
      setExportNote({ error: false, text: t("sessions.panel.exported", { count: library.sessions.length, file: path }) });
    } catch (err) {
      setExportNote({ error: true, text: t("sessions.panel.exportError", { error: String(err) }) });
    }
  };

  const importSshConfig = () =>
    previewImport(async () => {
      const home = await invoke<string>("local_home");
      const bytes = await readBytes(`${home}/.ssh/config`);
      return parseSshConfig(new TextDecoder().decode(bytes));
    });

  const toggle = (path: string) =>
    remember((keys) => {
      if (keys.has(path)) keys.delete(path);
      else keys.add(path);
    });

  const renderNode = (node: TreeNode, depth: number, section: Section) => {
    const indent = { paddingLeft: 8 + depth * 14 };
    if (node.kind === "folder") {
      const key = foldKey(section, node.path);
      // While filtering, every matching folder is shown expanded.
      const open = filter.trim() !== "" || !collapsed.has(key);
      const isRenamingFolder = renaming?.kind === "folder" && renaming.section === section && renaming.path === node.path;
      return (
        // Dropping a session anywhere on a folder (its row or the sessions in it) moves it there.
        <li key={`f:${node.path}`} data-session-folder={node.path}>
          <div
            className="tree-row tree-row--folder"
            style={indent}
            tabIndex={0}
            onClick={() => toggle(key)}
            onMouseEnter={() => setHovered({ kind: "folder", section, path: node.path })}
            onMouseLeave={() =>
              setHovered((prev) =>
                prev?.kind === "folder" && prev.section === section && prev.path === node.path ? null : prev,
              )
            }
            onKeyDown={(e) => {
              if (editable && e.key === "F2" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
                e.preventDefault();
                e.stopPropagation();
                setRenaming({ kind: "folder", section, path: node.path });
              }
            }}
            onContextMenu={(e) => openMenu(e, { kind: "folder", section, path: node.path })}
          >
            <span className="tree-row__chevron">{open ? "▾" : "▸"}</span>
            {open ? (
              <FolderOpen size={15} className="tree-row__icon" data-kind="folder" />
            ) : (
              <Folder size={15} className="tree-row__icon" data-kind="folder" />
            )}
            {isRenamingFolder ? (
              <InlineRename
                value={node.name}
                ariaLabel={t("sessions.menu.renameFolder")}
                onCommit={(next) => commitFolderRename(node.path, next)}
                onCancel={() => setRenaming(null)}
              />
            ) : (
              <span className="tree-row__label" dir="auto">{node.name}</span>
            )}
            {editable && (
              <span className="tree-row__actions" onClick={(e) => e.stopPropagation()}>
                <button title={t("sessions.panel.newSessionHere")} onClick={(e) => openBelow(e, { kind: "newSession", folder: node.path })}>
                  +
                </button>
                <button title={t("sessions.panel.newSubfolder")} onClick={() => void createFolder(node.path, section)}>⊞</button>
                <button title={t("sessions.panel.deleteFolder")} onClick={() => props.onDeleteFolder(node.path)}>🗑</button>
              </span>
            )}
          </div>
          {open && <ul>{node.children.map((child) => renderNode(child, depth + 1, section))}</ul>}
        </li>
      );
    }
    const { session } = node;
    const isRenamingSession = renaming?.kind === "session" && renaming.id === session.id;
    return (
      <li key={`s:${session.id}`}>
        <div
          className="tree-row"
          style={indent}
          tabIndex={0}
          title={sessionTooltip(session, props.library)}
          onDoubleClick={() => props.onOpen(session)}
          onMouseEnter={() => setHovered({ kind: "session", id: session.id })}
          onMouseLeave={() =>
            setHovered((prev) => (prev?.kind === "session" && prev.id === session.id ? null : prev))
          }
          onPointerDown={(e) => {
            if (!editable || (e.target as Element).closest(".tree-row__actions")) return;
            startPointerDrag(e, session.name, sessionFolderAt, (target) => {
              const folder = target?.getAttribute("data-session-folder");
              if (folder != null && folder !== session.folder) props.onMove(session, folder);
            });
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              props.onOpen(session);
            } else if (editable && e.key === "F2" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
              e.preventDefault();
              e.stopPropagation();
              setRenaming({ kind: "session", id: session.id });
            }
          }}
          onContextMenu={(e) => openMenu(e, { kind: "session", session })}
        >
          <SessionIcon session={session} />
          {isRenamingSession ? (
            <InlineRename
              value={session.name}
              ariaLabel={t("common.rename")}
              onCommit={(next) => {
                setRenaming(null);
                props.onRenameSession?.(session, next);
              }}
              onCancel={() => setRenaming(null)}
            />
          ) : (
            <span className="tree-row__label" dir="auto">{session.name}</span>
          )}
          {editable && (
            <span className="tree-row__actions">
              <button title={t("common.edit")} onClick={() => props.onEdit(session)}>✎</button>
              <button title={t("common.delete")} onClick={() => props.onDelete(session)}>🗑</button>
            </span>
          )}
        </div>
      </li>
    );
  };

  return (
    <div className="sidebar__panel">
      <div className="sidebar__header">
        <span>{t("sessions.panel.title")}</span>
        {editable && (
          <span className="sidebar__actions">
            <ToolButton icon={Plus} label={t("sessions.edit.newTitle")} onClick={(e) => openBelow(e, { kind: "newSession", folder: "" })} />
            <ToolButton icon={FolderPlus} label={t("sftp.panel.newFolder")} onClick={(e) => openBelow(e, { kind: "newFolder" })} />
            <ToolButton
              icon={Download}
              label={t("sessions.import.title")}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                setImportMenu({ x: rect.left, y: rect.bottom });
              }}
            />
            <ToolButton
              icon={Upload}
              label={t("sessions.panel.exportTitle")}
              disabled={status.state !== "ready" || library.sessions.length === 0}
              onClick={() => void exportSessions()}
            />
          </span>
        )}
      </div>
      <input
        className="sidebar__search"
        placeholder={t("sessions.panel.search")}
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      {status.state === "loading" && <p className="sidebar__note">{t("common.loading")}</p>}
      {status.state === "error" && (
        <p className="sidebar__note form-error">
          {t("sessions.panel.readError", { error: status.message })}
        </p>
      )}
      {saveError && <p className="sidebar__note form-error">{t("sessions.panel.saveError", { error: saveError })}</p>}
      {exportNote && (
        <p className={`sidebar__note${exportNote.error ? " form-error" : ""}`} role="status">
          {exportNote.text}
        </p>
      )}
      {status.state === "ready" && trees.terminal.length === 0 && trees.remote.length === 0 && (
        <p className="sidebar__note">{filter ? t("sessions.panel.noMatches") : t("sessions.panel.empty")}</p>
      )}
      {/* A session dropped outside every folder, headings included, goes to the root. */}
      <div className="sessions-sections" data-session-folder="">
        {([SECTION.TERMINAL, SECTION.REMOTE] as const).map((section) => {
          const nodes = trees[section];
          if (nodes.length === 0) return null;
          const open = !collapsed.has(sectionFoldKey(section));
          const labelId = `${sectionIds}-${section}`;
          return (
            <section key={section} className="sessions-section" aria-labelledby={labelId}>
              <button
                type="button"
                className="sessions-section__heading"
                aria-expanded={open}
                onClick={() => toggle(sectionFoldKey(section))}
                onContextMenu={editable ? (e) => openMenu(e, { kind: "section", section }) : undefined}
              >
                <span className="tree-row__chevron" aria-hidden="true">{open ? "▾" : "▸"}</span>
                <span id={labelId} className="sessions-section__label">
                  {section === SECTION.TERMINAL ? t("sessions.panel.sectionTerminals") : t("sessions.panel.sectionRemote")}
                </span>
                <span className="sessions-section__count">{nodes.flatMap(sessionsUnder).length}</span>
              </button>
              {open && (
                <ul className="tree tree--sessions" data-session-folder="">
                  {nodes.map((node) => renderNode(node, 0, section))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
      {menu && (
        // A new key per menu: one opened from another (New session here…) focuses its first item again.
        <ContextMenu
          key={`${menu.kind}:${menu.x}:${menu.y}`}
          x={menu.x}
          y={menu.y}
          items={menuItems(menu)}
          onClose={() => setMenu(null)}
        />
      )}
      {importMenu && (
        <ContextMenu
          x={importMenu.x}
          y={importMenu.y}
          items={[
            { label: t("sessions.panel.importIni"), onSelect: () => void importIniFile() },
            { label: t("sessions.panel.importSshConfig"), onSelect: () => void importSshConfig() },
            { label: t("sessions.panel.importJson"), onSelect: () => void importExport() },
          ]}
          onClose={() => setImportMenu(null)}
        />
      )}
      {importResult && (
        <IniImportDialog
          result={importResult}
          onConfirm={(sessions) => {
            props.onImport(sessions);
            setImportResult(null);
          }}
          onClose={() => setImportResult(null)}
        />
      )}
      <div className="sidebar__help">
        <HelpTip text={t("sessions.panel.hint")} />
      </div>
    </div>
  );
}
