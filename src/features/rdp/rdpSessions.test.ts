import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildTree,
  emptyLibrary,
  isRdpSession,
  libraryReducer,
  parseLibrary,
  sanitizeSession,
  serializeLibrary,
  toTarget,
  type LibrarySession,
  type SavedRdpSession,
  type SessionLibrary,
} from "../sessions/library";
import { targetTitle, type RdpTarget } from "../sessions/types";
import { backendFor } from "../terminal/backend";
import { hostKeyOf } from "../history/history";
import { exportLibrary, planLibraryImport } from "../sessions/sessionsExport";
import { planImport } from "../sessions/iniImport";
import { emptySyncState, mergeSync, noteLocal, parseSyncDoc, serializeSyncDoc } from "../sessions/sessionSync";
import { parseTabsDocument, sanitizeTarget, snapshotTabs } from "../tabs/tabsPersist";
import { leaf } from "../panes/paneLayout";
import { rdpScaleFor } from "./rdpTarget";

/** An RDP session saved with only a host (R1 AC). */
const bare = { kind: "rdp", id: "r1", name: "win", folder: "", host: "win.example.com" };
/** Every default of R1; `scale` is absent: it follows the window's pixel ratio. */
const defaults = {
  port: 3389,
  adminSession: false,
  resolution: "fit",
  mode: "embedded",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: false,
};
const full: SavedRdpSession = {
  kind: "rdp",
  id: "r2",
  name: "build box",
  folder: "Windows",
  host: "10.0.0.7",
  port: 3390,
  username: "admin",
  domain: "CORP",
  adminSession: true,
  resolution: { width: 1920, height: 1080 },
  scale: 150,
  mode: "native",
  performance: "low",
  clipboard: false,
  audio: true,
  allowNonNla: true,
  gateway: "gw.example.com",
  gatewayUser: "CORP\\gwuser",
};
const file = (sessions: unknown[], folders: string[] = []) => JSON.stringify({ version: 1, folders, sessions });
const loaded = (sessions: unknown[], folders: string[] = []): SessionLibrary => {
  const parsed = parseLibrary(file(sessions, folders));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.library;
};

afterEach(() => vi.unstubAllGlobals());

describe("saved RDP sessions (R1, R2)", () => {
  it("round-trips a session saved with only a host with exactly the R1 defaults", () => {
    const library = loaded([bare]);
    expect(library.opaqueSessions).toBeUndefined();
    expect(library.sessions).toEqual([{ ...bare, ...defaults }]);
    expect(isRdpSession(library.sessions[0])).toBe(true);
    const saved = JSON.parse(serializeLibrary(library)).sessions;
    expect(saved).toEqual([{ ...bare, ...defaults }]);
    expect(loaded(saved).sessions).toEqual([{ ...bare, ...defaults }]);
  });

  it("keeps every RDP field it knows and drops anything else, a password included", () => {
    const stray = { ...full, password: "hunter2", extra: { y: 1 }, auth: { method: "password", password: "x" } };
    expect(sanitizeSession(stray as LibrarySession)).toEqual(full);
    expect(JSON.parse(serializeLibrary(loaded([stray]))).sessions).toEqual([full]);
    // Blank optional text is left out; the folder is normalized like other kinds'.
    expect(
      sanitizeSession({ ...full, username: " ", domain: "", gateway: "  ", gatewayUser: "", folder: " Windows / Lab " }),
    ).toEqual(
      (({ username: _u, domain: _d, gateway: _g, gatewayUser: _gu, ...rest }) => ({ ...rest, folder: "Windows/Lab" }))(full),
    );
  });

  it.each([
    ["no host", { ...bare, host: undefined }],
    ["a blank host", { ...bare, host: "  " }],
    ["a port out of range", { ...bare, port: 70000 }],
    ["a port that is not a number", { ...bare, port: "3389" }],
    ["an unknown mode", { ...bare, mode: "remoteapp" }],
    ["an unknown performance profile", { ...bare, performance: "wan" }],
    ["a resolution that is not fit or a size", { ...bare, resolution: "max" }],
    ["a resolution too small", { ...bare, resolution: { width: 100, height: 600 } }],
    ["a resolution too large", { ...bare, resolution: { width: 1920, height: 9000 } }],
    ["a scale that is not one of the steps", { ...bare, scale: 133 }],
    ["a flag that is not a boolean", { ...bare, clipboard: "yes" }],
    ["a user name with a control character", { ...bare, username: "admin\r\nfull address:s:evil" }],
    ["a gateway that is not text", { ...bare, gateway: 5 }],
  ])("refuses the library when an RDP session has %s, leaving nothing half-read", (_name, session) => {
    expect(parseLibrary(file([session]))).toEqual({ ok: false, error: "sessions file has invalid sessions" });
  });

  it("saves RDP sessions through the reducer and finds them by host", () => {
    const library = libraryReducer(emptyLibrary, { type: "saveSession", session: { ...full, folder: "Windows/Lab" } });
    expect(library.folders).toEqual(["Windows", "Windows/Lab"]);
    expect(library.sessions).toEqual([{ ...full, folder: "Windows/Lab" }]);
    const tree = buildTree(library, "10.0.0");
    expect(JSON.stringify(tree)).toContain('"name":"build box"');
    expect(buildTree(library, "nothing")).toEqual([]);
  });

  it("turns a saved session into an RDP target, its scale following the window when it has none", () => {
    vi.stubGlobal("devicePixelRatio", 1.5);
    const [session] = loaded([bare]).sessions as SavedRdpSession[];
    expect(toTarget(session)).toEqual<RdpTarget>({ type: "rdp", host: "win.example.com", ...defaults, scale: 150 } as RdpTarget);
    expect(toTarget(full)).toEqual<RdpTarget>({
      type: "rdp",
      host: "10.0.0.7",
      port: 3390,
      username: "admin",
      domain: "CORP",
      adminSession: true,
      resolution: { width: 1920, height: 1080 },
      scale: 150,
      mode: "native",
      performance: "low",
      clipboard: false,
      audio: true,
      allowNonNla: true,
      gateway: "gw.example.com",
      gatewayUser: "CORP\\gwuser",
    });
  });

  it("rounds the window's pixel ratio to the nearest scale step", () => {
    expect([1, 1.1, 1.2, 1.25, 1.5, 1.75, 2, 3, 0.5, Number.NaN].map(rdpScaleFor)).toEqual([
      100, 100, 125, 125, 150, 175, 200, 200, 100, 100,
    ]);
  });
});

describe("RDP in the places that branch on target type (R2)", () => {
  const target: RdpTarget = {
    type: "rdp",
    host: "10.0.0.7",
    port: 3390,
    username: "admin",
    domain: "CORP",
    adminSession: true,
    resolution: { width: 1920, height: 1080 },
    scale: 150,
    mode: "native",
    performance: "low",
    clipboard: false,
    audio: true,
    allowNonNla: true,
    gateway: "gw.example.com",
    gatewayUser: "CORP\\gwuser",
  };

  it("titles a tab with the login and host, and the port only when it is not 3389", () => {
    expect(targetTitle(target)).toBe("rdp CORP\\admin@10.0.0.7:3390");
    expect(targetTitle({ ...target, port: 3389, domain: undefined, username: undefined })).toBe("rdp 10.0.0.7");
  });

  it("has no terminal backend", () => {
    expect(() => backendFor(target)).toThrow("an RDP pane has no terminal backend");
  });

  it("keys the history as rdp:host:port", () => {
    expect(hostKeyOf(target)).toBe("rdp:10.0.0.7:3390");
  });

  it("restores an RDP tab's target with its allowed fields only", () => {
    expect(sanitizeTarget({ ...target, password: "hunter2", extra: 1 })).toEqual(target);
    const minimal = { type: "rdp", host: "h", port: 3389, adminSession: false, resolution: "fit", scale: 100, mode: "embedded", performance: "auto", clipboard: true, audio: false, allowNonNla: false };
    expect(sanitizeTarget(minimal)).toEqual(minimal);
    expect(sanitizeTarget({ ...minimal, host: "" })).toBeNull();
    expect(sanitizeTarget({ ...minimal, port: 0 })).toBeNull();
    expect(sanitizeTarget({ ...minimal, mode: "x" })).toBeNull();
    const doc = snapshotTabs({
      tabs: [{ key: "t1", title: "x", target, layout: leaf("p1"), focusedPane: "p1", chats: {} }],
      activeKey: "t1",
      cwdOf: () => null,
      devOf: () => undefined,
      workspaceOf: () => undefined,
    });
    expect(parseTabsDocument(JSON.stringify(doc))?.tabs[0].source).toEqual({ target });
  });

  it("exports and imports RDP sessions, never taking one for an SSH session with the same address, nor allowing a login without NLA", () => {
    const sshTwin: LibrarySession = { kind: "ssh", id: "s1", name: "build box", folder: "Imported/Windows", host: "10.0.0.7", port: 3390, username: "admin", auth: { method: "password" } };
    const library = libraryReducer(emptyLibrary, { type: "saveSession", session: sshTwin });
    let n = 0;
    const plan = planLibraryImport(library, exportLibrary(loaded([full])), () => `new-${++n}`);
    expect(plan).toEqual({ toAdd: [{ ...full, id: "new-1", folder: "Imported/Windows", allowNonNla: false }], duplicates: 0, skipped: {} });
    // Importing it again adds nothing.
    const after = libraryReducer(library, { type: "saveSessions", sessions: plan.toAdd });
    expect(planLibraryImport(after, exportLibrary(loaded([full])), () => "again")).toEqual({ toAdd: [], duplicates: 1, skipped: {} });
  });

  it("never takes a saved RDP session for a MobaXterm SSH session with the same address", () => {
    const library = libraryReducer(emptyLibrary, { type: "saveSession", session: { ...full, folder: "Imported", username: "admin" } });
    const parsed = {
      sessions: [{ kind: "ssh" as const, name: "build box", folder: "Imported", host: "10.0.0.7", port: 3390, username: "admin" }],
      skipped: {},
    };
    const plan = planImport(library, parsed, () => "n1");
    expect(plan.duplicates).toBe(0);
    expect(plan.toAdd).toEqual([expect.objectContaining({ kind: "ssh", id: "n1", host: "10.0.0.7" })]);
  });

  it("syncs RDP sessions as sessions of a known kind, sanitized", () => {
    const a = libraryReducer(emptyLibrary, { type: "saveSession", session: full });
    const stateA = noteLocal(a, emptySyncState, 1000);
    const shared = serializeSyncDoc(mergeSync(a, stateA, null, 1000).state);
    expect(JSON.parse(shared).sessions.r2.session).toEqual(full);
    const b = mergeSync(emptyLibrary, emptySyncState, parseSyncDoc(shared), 2000);
    expect(b.library.sessions).toEqual([full]);
    expect(b.library.opaqueSessions).toBeUndefined();
  });
});
