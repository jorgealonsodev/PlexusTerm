import { t } from "../../i18n/i18n";
import { isProxyCommand, isTmuxSessionName } from "../ssh/quickConnect";
import { checkRdpFields, isRdpFields, rdpFields, windowRdpScale, type RdpFields } from "../rdp/rdpTarget";
import { checkVncFields, isVncFields, vncFields, type VncFields } from "../vnc/vncTarget";
import { MAX_COMMAND_LENGTH } from "./passwordCommand";
import type { LocalTarget, RdpTarget, SerialSettings, SerialTarget, SshTarget, TelnetTarget, VncTarget } from "./types";

/**
 * Saved auth never contains secrets: passwords are asked at connect time, or printed at connect
 * time by a password manager's command (the command is kept, not what it prints).
 */
export type SavedAuth =
  | { method: "password" }
  | { method: "key"; path: string; passphraseCommand?: string }
  | { method: "agent" }
  | { method: "passwordCommand"; command: string };

/**
 * A saved SSH session. `kind` is absent in files written before serial sessions existed;
 * parsing fills it in, so sessions loaded or saved through this module always carry it.
 */
export interface SavedSession {
  kind?: "ssh";
  id: string;
  name: string;
  /** Slash-separated folder path; "" is the root. */
  folder: string;
  host: string;
  port: number;
  username: string;
  auth: SavedAuth;
  /** Saved SSH sessions to go through first, outermost first (S14); absent when none. */
  jumpIds?: string[];
  /** Forwards the local SSH agent to this server; absent when off. */
  forwardAgent?: true;
  /** Keeps the shell in this tmux session; absent when off. */
  tmuxSession?: string;
  /** Connects through this local command instead of TCP (never with `jumpIds`); absent when none. */
  proxyCommand?: string;
}

/** Most jump hosts a connection may go through. */
export const MAX_JUMPS = 3;

/** A saved serial console; no secrets are involved. */
export interface SavedSerialSession extends SerialSettings {
  kind: "serial";
  id: string;
  name: string;
  /** Slash-separated folder path; "" is the root. */
  folder: string;
}

/** A saved Telnet connection (S17.1); no secrets are involved. */
export interface SavedTelnetSession {
  kind: "telnet";
  id: string;
  name: string;
  /** Slash-separated folder path; "" is the root. */
  folder: string;
  host: string;
  port: number;
}

/** A saved Mosh session (S17.2): it logs in with the saved SSH session `sshSessionId`. */
export interface SavedMoshSession {
  kind: "mosh";
  id: string;
  name: string;
  /** Slash-separated folder path; "" is the root. */
  folder: string;
  sshSessionId: string;
  /** Replaces the default `mosh-server` command; absent when not overridden. */
  serverCommand?: string;
}

/** A saved local terminal: its shell, arguments and starting directory; absent ones keep the defaults. */
export interface SavedLocalSession {
  kind: "local";
  id: string;
  name: string;
  /** Slash-separated folder path; "" is the root. */
  folder: string;
  program?: string;
  args?: string[];
  cwd?: string;
}

/**
 * A saved remote desktop (R1): its connection settings, never a password (a saved one is in the
 * keyring under the session's id). Absent `scale` follows the window's pixel ratio.
 */
export interface SavedRdpSession extends RdpFields {
  kind: "rdp";
  id: string;
  name: string;
  /** Slash-separated folder path; "" is the root. */
  folder: string;
}

/**
 * A saved VNC session (R1): its connection settings, never a password (a saved one is in the keyring
 * under the session's id).
 */
export interface SavedVncSession extends VncFields {
  kind: "vnc";
  id: string;
  name: string;
  /** Slash-separated folder path; "" is the root. */
  folder: string;
}

/** Any entry of the session library. */
export type LibrarySession =
  | SavedSession
  | SavedSerialSession
  | SavedTelnetSession
  | SavedMoshSession
  | SavedLocalSession
  | SavedRdpSession
  | SavedVncSession;

export const isSerialSession = (s: LibrarySession): s is SavedSerialSession => s.kind === "serial";
export const isTelnetSession = (s: LibrarySession): s is SavedTelnetSession => s.kind === "telnet";
export const isMoshSession = (s: LibrarySession): s is SavedMoshSession => s.kind === "mosh";
export const isLocalSession = (s: LibrarySession): s is SavedLocalSession => s.kind === "local";
export const isRdpSession = (s: LibrarySession): s is SavedRdpSession => s.kind === "rdp";
export const isVncSession = (s: LibrarySession): s is SavedVncSession => s.kind === "vnc";
/** Sessions without `kind` were written before other kinds existed and are SSH. */
export const isSshSession = (s: LibrarySession): s is SavedSession => s.kind === undefined || s.kind === "ssh";

/** The kinds this version knows; a session of any other kind was saved by a newer version. */
export const KNOWN_KINDS = ["ssh", "serial", "telnet", "mosh", "local", "rdp", "vnc"] as const;

/**
 * A session this version cannot use, saved by a newer version (R3a): one of a kind it does not know,
 * or an RDP session with a setting value it does not know (a new performance profile…). It is kept
 * exactly as read: written back on save, sync and export, but never shown, edited or opened.
 */
export interface OpaqueSession {
  kind: string;
  id: string;
  name: string;
  folder: string;
  [field: string]: unknown;
}

export interface SessionLibrary {
  version: 1;
  folders: string[];
  sessions: LibrarySession[];
  /** Sessions this version cannot use (see OpaqueSession), kept apart so nothing else sees them; absent when none. */
  opaqueSessions?: OpaqueSession[];
}

export type LibraryAction =
  | { type: "saveSession"; session: LibrarySession }
  /** Saves several sessions with a single write (e.g. an import). */
  | { type: "saveSessions"; sessions: LibrarySession[] }
  | { type: "renameSession"; id: string; name: string }
  | { type: "deleteSession"; id: string }
  /** Copies a session next to it, named "<name> (copy)"; saved passwords are not copied. */
  | { type: "duplicateSession"; id: string; newId: string }
  | { type: "addFolder"; path: string }
  | { type: "renameFolder"; oldPath: string; newNameOrPath: string }
  | { type: "deleteFolder"; path: string };

export type TreeNode =
  | { kind: "folder"; name: string; path: string; children: TreeNode[] }
  | { kind: "session"; name: string; session: LibrarySession };

export const emptyLibrary: SessionLibrary = { version: 1, folders: [], sessions: [] };

export function normalizeFolder(path: string): string {
  return path
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean)
    .join("/");
}

/** "A/B/C" -> ["A", "A/B", "A/B/C"] */
function withAncestors(path: string): string[] {
  const parts = path ? path.split("/") : [];
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

const isInside = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

function addFolders(folders: string[], path: string): string[] {
  const missing = withAncestors(path).filter((p) => !folders.includes(p));
  return missing.length ? [...folders, ...missing] : folders;
}

const rewriteFolderPath = (folder: string, from: string, to: string): string =>
  folder === from ? to : folder.startsWith(`${from}/`) ? `${to}${folder.slice(from.length)}` : folder;

/**
 * Renames a folder (and any nested subfolders + sessions inside it) from `oldPath` to
 * `newNameOrPath`. A plain name without `/` renames in place under the same parent; a path with `/`
 * moves it there. Blank names, no-ops, self-descendant moves, missing folders, and collisions with
 * an existing folder return `library` unchanged.
 */
export function renameFolder(library: SessionLibrary, oldPath: string, newNameOrPath: string): SessionLibrary {
  const from = normalizeFolder(oldPath);
  const cleaned = normalizeFolder(newNameOrPath);
  if (!from || !cleaned) return library;
  const slash = from.lastIndexOf("/");
  const parent = slash === -1 ? "" : from.slice(0, slash);
  const to = cleaned.includes("/") ? cleaned : parent ? `${parent}/${cleaned}` : cleaned;
  if (to === from || isInside(to, from)) return library;
  const exists =
    library.folders.some((f) => isInside(f, from)) ||
    library.sessions.some((s) => isInside(s.folder, from));
  if (!exists) return library;
  const collides =
    library.folders.some((f) => !isInside(f, from) && isInside(f, to)) ||
    library.sessions.some((s) => !isInside(s.folder, from) && isInside(s.folder, to));
  if (collides) return library;
  const renamedFolders = library.folders.map((f) => rewriteFolderPath(f, from, to));
  return {
    ...library,
    folders: addFolders(renamedFolders, to),
    sessions: library.sessions.map((s) =>
      isInside(s.folder, from) ? { ...s, folder: rewriteFolderPath(s.folder, from, to) } : s,
    ),
  };
}

/**
 * Renames a saved session in place by id. Blank names, unchanged names, and unknown ids return
 * `library` unchanged.
 */
export function renameSession(library: SessionLibrary, id: string, newName: string): SessionLibrary {
  const trimmed = newName.trim();
  if (!trimmed) return library;
  const target = library.sessions.find((s) => s.id === id);
  if (!target || target.name === trimmed) return library;
  return {
    ...library,
    sessions: library.sessions.map((s) => (s.id === id ? { ...s, name: trimmed } : s)),
  };
}

/** Drops anything that is not part of the saved shape (e.g. a password). */
function sanitizeAuth(auth: SavedAuth): SavedAuth {
  switch (auth.method) {
    case "key": {
      const passphraseCommand = auth.passphraseCommand?.trim();
      return { method: "key", path: auth.path, ...(passphraseCommand ? { passphraseCommand } : {}) };
    }
    case "passwordCommand":
      return { method: "passwordCommand", command: auth.command.trim() };
    case "password":
    case "agent":
      return { method: auth.method };
  }
}

/** Keeps only the saved shape of a session (no secrets, no stray fields), with its `kind`. */
export function sanitizeSession(s: LibrarySession): LibrarySession {
  const base = { id: s.id, name: s.name, folder: normalizeFolder(s.folder) };
  // Before the others: a remote desktop has a host too, and would otherwise be read as SSH.
  if (isRdpSession(s)) return { kind: "rdp", ...base, ...rdpFields(s) };
  if (isVncSession(s)) return { kind: "vnc", ...base, ...vncFields(s) };
  if (isSerialSession(s)) {
    const { path, baud, dataBits, parity, stopBits, flow } = s;
    return { kind: "serial", ...base, path, baud, dataBits, parity, stopBits, flow };
  }
  if (isTelnetSession(s)) return { kind: "telnet", ...base, host: s.host, port: s.port };
  if (isLocalSession(s)) {
    const program = s.program?.trim();
    const cwd = s.cwd?.trim();
    return {
      kind: "local",
      ...base,
      ...(program ? { program } : {}),
      ...(program && s.args?.length ? { args: [...s.args] } : {}),
      ...(cwd ? { cwd } : {}),
    };
  }
  if (isMoshSession(s)) {
    const serverCommand = s.serverCommand?.trim();
    return { kind: "mosh", ...base, sshSessionId: s.sshSessionId, ...(serverCommand ? { serverCommand } : {}) };
  }
  const ssh: SavedSession = {
    kind: "ssh",
    ...base,
    host: s.host,
    port: s.port,
    username: s.username,
    auth: sanitizeAuth(s.auth),
    ...(s.jumpIds?.length ? { jumpIds: [...s.jumpIds] } : {}),
    ...(s.forwardAgent === true ? { forwardAgent: true } : {}),
    ...(s.tmuxSession !== undefined && isTmuxSessionName(s.tmuxSession) ? { tmuxSession: s.tmuxSession } : {}),
    ...(typeof s.proxyCommand === "string" && isProxyCommand(s.proxyCommand) ? { proxyCommand: s.proxyCommand } : {}),
  };
  return ssh;
}

/** Drops `ids` from every chain of jump hosts (they are being deleted). */
function withoutJumps(sessions: LibrarySession[], ids: Set<string>): LibrarySession[] {
  return sessions.map((s) =>
    isSshSession(s) && s.jumpIds?.some((id) => ids.has(id))
      ? sanitizeSession({ ...s, jumpIds: s.jumpIds.filter((id) => !ids.has(id)) })
      : s,
  );
}

/** Removes the sessions `remove` matches, and removes them from every chain of jump hosts. */
function removeSessions(sessions: LibrarySession[], remove: (s: LibrarySession) => boolean): LibrarySession[] {
  const ids = new Set(sessions.filter(remove).map((s) => s.id));
  return withoutJumps(
    sessions.filter((s) => !ids.has(s.id)),
    ids,
  );
}

/** Saved SSH sessions, other than those in `ids`, that go through one of `ids` as a jump host. */
export function jumpUsers(library: SessionLibrary, ids: string[]): SavedSession[] {
  const deleted = new Set(ids);
  return library.sessions
    .filter(isSshSession)
    .filter((s) => !deleted.has(s.id) && s.jumpIds?.some((id) => deleted.has(id)));
}

export type ChainResult = { ok: true; jumps: SavedSession[] } | { ok: false; error: string };

/**
 * The saved SSH sessions `session` goes through, outermost first. A jump host's own
 * jump hosts come before it (like OpenSSH's ProxyJump). Missing or non-SSH jump
 * sessions, cycles, repeats and more than {@link MAX_JUMPS} hops are errors.
 */
export function resolveChain(library: Pick<SessionLibrary, "sessions">, session: SavedSession): ChainResult {
  const jumps: SavedSession[] = [];
  const visit = (current: SavedSession, path: string[]): string | null => {
    for (const id of current.jumpIds ?? []) {
      if (id === current.id) return t("sessions.chain.ownJump", { name: current.name });
      if (path.includes(id)) return t("sessions.chain.cycle", { name: session.name });
      const jump = library.sessions.find((s) => s.id === id);
      if (!jump) return t("sessions.chain.missing", { name: current.name });
      if (!isSshSession(jump)) return t("sessions.chain.notSsh", { jump: jump.name, name: current.name });
      const error = visit(jump, [...path, id]);
      if (error) return error;
      if (jumps.some((s) => s.id === id)) {
        return t("sessions.chain.repeated", { jump: jump.name, name: session.name });
      }
      jumps.push(jump);
    }
    return null;
  };
  const error = visit(session, [session.id]);
  if (error) return { ok: false, error };
  if (jumps.length > MAX_JUMPS) return { ok: false, error: t("sessions.chain.tooMany", { name: session.name, max: MAX_JUMPS }) };
  return { ok: true, jumps };
}

export function libraryReducer(lib: SessionLibrary, action: LibraryAction): SessionLibrary {
  switch (action.type) {
    case "saveSession": {
      const session = sanitizeSession(action.session);
      const exists = lib.sessions.some((s) => s.id === session.id);
      return {
        ...lib,
        folders: addFolders(lib.folders, session.folder),
        sessions: exists
          ? lib.sessions.map((s) => (s.id === session.id ? session : s))
          : [...lib.sessions, session],
      };
    }
    case "duplicateSession": {
      const index = lib.sessions.findIndex((s) => s.id === action.id);
      if (index === -1) return lib;
      const original = lib.sessions[index];
      const copy = { ...original, id: action.newId, name: t("sessions.library.copyName", { name: original.name }) };
      return { ...lib, sessions: [...lib.sessions.slice(0, index + 1), copy, ...lib.sessions.slice(index + 1)] };
    }
    case "saveSessions":
      return action.sessions.reduce(
        (acc, session) => libraryReducer(acc, { type: "saveSession", session }),
        lib,
      );
    case "renameSession":
      return renameSession(lib, action.id, action.name);
    case "deleteSession":
      return { ...lib, sessions: removeSessions(lib.sessions, (s) => s.id === action.id) };
    case "addFolder": {
      const path = normalizeFolder(action.path);
      return path ? { ...lib, folders: addFolders(lib.folders, path) } : lib;
    }
    case "renameFolder":
      return renameFolder(lib, action.oldPath, action.newNameOrPath);
    case "deleteFolder": {
      const path = normalizeFolder(action.path);
      if (!path) return lib;
      // Hidden sessions (kinds this version does not know, R3a) are never deleted, and the folders
      // holding them stay, so they never point to a missing folder.
      const held = new Set(
        (lib.opaqueSessions ?? [])
          .map((s) => normalizeFolder(s.folder))
          .filter((f) => isInside(f, path))
          .flatMap(withAncestors),
      );
      const kept = lib.folders.filter((f) => !isInside(f, path) || held.has(f));
      return {
        ...lib,
        folders: [...held].reduce(addFolders, kept),
        sessions: removeSessions(lib.sessions, (s) => isInside(s.folder, path)),
      };
    }
  }
}

const isString = (v: unknown): v is string => typeof v === "string";

/** A command line within the backend's limit; blank only where `blank` allows it (none set). */
const isCommand = (v: unknown, blank: boolean): v is string =>
  isString(v) && v.length <= MAX_COMMAND_LENGTH && (blank || v.trim() !== "");

function isSavedAuth(v: unknown): v is SavedAuth {
  if (typeof v !== "object" || v === null) return false;
  const auth = v as Record<string, unknown>;
  if (auth.method === "key") {
    return isString(auth.path) && (auth.passphraseCommand === undefined || isCommand(auth.passphraseCommand, true));
  }
  if (auth.method === "passwordCommand") return isCommand(auth.command, false);
  return auth.method === "password" || auth.method === "agent";
}

const oneOf = <T>(values: readonly T[], v: unknown): v is T => values.includes(v as T);

function isSavedSerialSession(s: Record<string, unknown>): boolean {
  return (
    isString(s.id) &&
    isString(s.name) &&
    isString(s.folder) &&
    isString(s.path) &&
    Number.isSafeInteger(s.baud) &&
    (s.baud as number) > 0 &&
    oneOf([5, 6, 7, 8], s.dataBits) &&
    oneOf(["none", "odd", "even"], s.parity) &&
    oneOf([1, 2], s.stopBits) &&
    oneOf(["none", "software", "hardware"], s.flow)
  );
}

const isPort = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;

function isSavedTelnetSession(s: Record<string, unknown>): boolean {
  return isString(s.id) && isString(s.name) && isString(s.folder) && isString(s.host) && isPort(s.port);
}

function isSavedMoshSession(s: Record<string, unknown>): boolean {
  return (
    isString(s.id) &&
    isString(s.name) &&
    isString(s.folder) &&
    isString(s.sshSessionId) &&
    (s.serverCommand === undefined || isString(s.serverCommand))
  );
}

function isSavedLocalSession(s: Record<string, unknown>): boolean {
  return (
    isString(s.id) &&
    isString(s.name) &&
    isString(s.folder) &&
    (s.program === undefined || isString(s.program)) &&
    (s.args === undefined || (Array.isArray(s.args) && s.args.every(isString))) &&
    (s.cwd === undefined || isString(s.cwd))
  );
}

/**
 * A session entry a newer version saved: any string kind other than the known ones, or an RDP session
 * whose fields are well formed except for a setting value this version does not know. A known kind
 * with a malformed field is not one: it still refuses the file.
 */
export function isOpaqueSession(v: unknown): v is OpaqueSession {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const s = v as Record<string, unknown>;
  if (!isString(s.kind) || !isString(s.id) || !isString(s.name) || !isString(s.folder)) return false;
  if (s.kind === "rdp") return checkRdpFields(s) === "newer";
  if (s.kind === "vnc") return checkVncFields(s) === "newer";
  return !(KNOWN_KINDS as readonly string[]).includes(s.kind);
}

/** A deep copy, so the kept entry never shares objects with what it was read from. */
const copyOpaque = (s: OpaqueSession): OpaqueSession => JSON.parse(JSON.stringify(s)) as OpaqueSession;

/** Sessions without `kind` come from files written before serial sessions and are SSH. */
function isLibrarySession(v: unknown): v is LibrarySession {
  if (typeof v !== "object" || v === null) return false;
  const s = v as Record<string, unknown>;
  if (s.kind === "serial") return isSavedSerialSession(s);
  if (s.kind === "telnet") return isSavedTelnetSession(s);
  if (s.kind === "mosh") return isSavedMoshSession(s);
  if (s.kind === "local") return isSavedLocalSession(s);
  if (s.kind === "rdp") return isString(s.id) && isString(s.name) && isString(s.folder) && isRdpFields(s);
  if (s.kind === "vnc") return isString(s.id) && isString(s.name) && isString(s.folder) && isVncFields(s);
  if (s.kind !== undefined && s.kind !== "ssh") return false;
  return (
    isString(s.id) &&
    isString(s.name) &&
    isString(s.folder) &&
    isString(s.host) &&
    isString(s.username) &&
    Number.isInteger(s.port) &&
    isSavedAuth(s.auth) &&
    (s.jumpIds === undefined || (Array.isArray(s.jumpIds) && s.jumpIds.every(isString))) &&
    (s.forwardAgent === undefined || typeof s.forwardAgent === "boolean") &&
    (s.tmuxSession === undefined || isString(s.tmuxSession)) &&
    (s.proxyCommand === undefined || isString(s.proxyCommand))
  );
}

export type ParseResult = { ok: true; library: SessionLibrary } | { ok: false; error: string };

/** A missing file is an empty library; anything unreadable is an error, never silently emptied. */
export function parseLibrary(json: string | null): ParseResult {
  if (json === null) return { ok: true, library: emptyLibrary };
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch (err) {
    return { ok: false, error: t("sessions.library.invalidJson", { error: String(err) }) };
  }
  const lib = data as Partial<SessionLibrary>;
  if (lib?.version !== 1) return { ok: false, error: t("sessions.library.unsupportedVersion") };
  if (!Array.isArray(lib.folders) || !lib.folders.every(isString)) {
    return { ok: false, error: t("sessions.library.invalidFolders") };
  }
  // A session saved by a newer version (an unknown kind, or an RDP setting value this version does
  // not know) is kept apart; any other invalid entry, including a known kind with a malformed field,
  // still refuses the file.
  const entries: unknown[] = Array.isArray(lib.sessions) ? lib.sessions : [];
  const opaque = entries.filter(isOpaqueSession);
  const known = entries.filter((s) => !isOpaqueSession(s));
  if (!Array.isArray(lib.sessions) || !known.every(isLibrarySession)) {
    return { ok: false, error: t("sessions.library.invalidSessions") };
  }
  const sessions = known.map(sanitizeSession);
  return {
    ok: true,
    library: { version: 1, folders: lib.folders, sessions, ...(opaque.length ? { opaqueSessions: opaque.map(copyOpaque) } : {}) },
  };
}

/** Known sessions sanitized, then the sessions of unknown kinds exactly as they were read. */
export function serializeLibrary(lib: SessionLibrary): string {
  const sessions = [...lib.sessions.map(sanitizeSession), ...(lib.opaqueSessions ?? [])];
  return JSON.stringify({ version: 1, folders: lib.folders, sessions }, null, 2);
}

const byName = (a: TreeNode, b: TreeNode) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

/** Folders first, then sessions, both sorted; a filter keeps matches and the folders leading to them. */
export function buildTree(lib: SessionLibrary, filter: string): TreeNode[] {
  const needle = filter.trim().toLowerCase();
  const address = (s: LibrarySession) =>
    isSerialSession(s) ? s.path : isMoshSession(s) ? "" : isLocalSession(s) ? (s.program ?? "") : s.host;
  const matches = (s: LibrarySession) =>
    !needle || s.name.toLowerCase().includes(needle) || address(s).toLowerCase().includes(needle);

  const build = (parent: string): TreeNode[] => {
    const folders: TreeNode[] = lib.folders
      .filter((f) => f.includes("/") ? f.slice(0, f.lastIndexOf("/")) === parent : parent === "")
      .map((path) => ({
        kind: "folder" as const,
        name: path.slice(path.lastIndexOf("/") + 1),
        path,
        children: build(path),
      }))
      .filter((node) => !needle || node.children.length > 0)
      .sort(byName);
    const sessions: TreeNode[] = lib.sessions
      .filter((s) => s.folder === parent && matches(s))
      .map((session) => ({ kind: "session" as const, name: session.name, session }))
      .sort(byName);
    return [...folders, ...sessions];
  };
  return build("");
}

/** Mosh sessions need their SSH login resolved first, so they have no direct target. */
type DirectSession =
  | SavedSession
  | SavedSerialSession
  | SavedTelnetSession
  | SavedLocalSession
  | SavedRdpSession
  | SavedVncSession;
type DirectTarget = SshTarget | SerialTarget | TelnetTarget | LocalTarget | RdpTarget | VncTarget;

export function toTarget(saved: SavedSession, password?: string): SshTarget;
export function toTarget(saved: SavedSerialSession): SerialTarget;
export function toTarget(saved: SavedTelnetSession): TelnetTarget;
export function toTarget(saved: SavedLocalSession): LocalTarget;
export function toTarget(saved: SavedRdpSession): RdpTarget;
export function toTarget(saved: SavedVncSession): VncTarget;
export function toTarget(saved: DirectSession, password?: string): DirectTarget;
export function toTarget(saved: DirectSession, password?: string): DirectTarget {
  // Before the others: a remote desktop has a host too, and would otherwise be read as SSH.
  if (isRdpSession(saved)) {
    const { kind: _kind, id: _id, name: _name, folder: _folder, scale, ...fields } = sanitizeSession(saved) as SavedRdpSession;
    return { type: "rdp", ...fields, scale: scale ?? windowRdpScale() };
  }
  if (isVncSession(saved)) {
    const { kind: _kind, id: _id, name: _name, folder: _folder, ...fields } = sanitizeSession(saved) as SavedVncSession;
    return { type: "vnc", ...fields };
  }
  if (isLocalSession(saved)) {
    const { program, args, cwd } = saved;
    return { type: "local", ...(program ? { program } : {}), ...(args?.length ? { args } : {}), ...(cwd ? { cwd } : {}) };
  }
  if (isTelnetSession(saved)) return { type: "telnet", host: saved.host, port: saved.port };
  if (isSerialSession(saved)) {
    const { path, baud, dataBits, parity, stopBits, flow } = saved;
    return { type: "serial", path, baud, dataBits, parity, stopBits, flow };
  }
  const auth =
    saved.auth.method === "password"
      ? { method: "password" as const, password: password ?? "" }
      : saved.auth;
  return {
    type: "ssh",
    host: saved.host,
    port: saved.port,
    username: saved.username,
    auth,
    ...(saved.forwardAgent ? { forwardAgent: true } : {}),
    ...(saved.tmuxSession ? { tmuxSession: saved.tmuxSession } : {}),
    ...(saved.proxyCommand ? { proxyCommand: saved.proxyCommand } : {}),
  };
}

/** A word for a POSIX shell: as is when it is plain, else single-quoted. */
const shellWord = (word: string) => (/^[\w@%+=:,./~-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`);

/**
 * The `ssh` command that opens a saved SSH session: its port, its own key if it has one, its proxy
 * command if it has one, user@host.
 */
export function sshCommandOf(session: SavedSession): string {
  const key = session.auth.method === "key" ? ` -i ${shellWord(session.auth.path)}` : "";
  const proxy = session.proxyCommand ? ` -o ${shellWord(`ProxyCommand=${session.proxyCommand}`)}` : "";
  return `ssh -p ${session.port}${key}${proxy} ${shellWord(`${session.username}@${session.host}`)}`;
}
