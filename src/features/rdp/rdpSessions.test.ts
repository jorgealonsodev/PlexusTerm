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
import { parseTabsDocument, planRestore, sanitizeTarget, snapshotTabs } from "../tabs/tabsPersist";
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
    ["a mode that is not text", { ...bare, mode: 2 }],
    ["a performance profile with a control character", { ...bare, performance: "wan\n" }],
    ["an unknown performance profile next to a port out of range", { ...bare, performance: "wan", port: 0 }],
    ["a resolution too small", { ...bare, resolution: { width: 100, height: 600 } }],
    ["a resolution too large", { ...bare, resolution: { width: 1920, height: 9000 } }],
    ["a scale that is not one of the steps", { ...bare, scale: 133 }],
    ["a flag that is not a boolean", { ...bare, clipboard: "yes" }],
    ["a user name with a control character", { ...bare, username: "admin\r\nfull address:s:evil" }],
    ["a gateway that is not text", { ...bare, gateway: 5 }],
  ])("refuses the library when an RDP session has %s, leaving nothing half-read", (_name, session) => {
    expect(parseLibrary(file([session]))).toEqual({ ok: false, error: "sessions file has invalid sessions" });
  });

  it.each([{ port: 1 }, { port: 65535 }, { resolution: { width: 200, height: 200 } }, { resolution: { width: 8192, height: 8192 } }, { scale: 125 }])(
    "accepts the boundary value %j",
    (fields) => {
      const library = loaded([{ ...bare, ...fields }]);
      expect(library.sessions).toEqual([{ ...bare, ...defaults, ...fields }]);
    },
  );

  it.each([
    { port: 0 },
    { port: 3389.5 },
    { resolution: { width: 199, height: 600 } },
    { resolution: { width: 8193, height: 600 } },
    { resolution: [800, 600] },
    { scale: 1.25 },
    { host: "a\tb" },
    { domain: "C\nD" },
    { gatewayUser: "a\u0085" },
    { allowNonNla: null },
  ])("refuses the boundary value %j", (fields) => {
    expect(parseLibrary(file([{ ...bare, ...fields }]))).toEqual({ ok: false, error: "sessions file has invalid sessions" });
  });

  it("saves a host with spaces around it trimmed, and follows a 1.125 pixel ratio at 100 %", () => {
    vi.stubGlobal("devicePixelRatio", 1.125);
    const [session] = loaded([{ ...bare, host: "  h  " }]).sessions as SavedRdpSession[];
    expect(session.host).toBe("h");
    expect(JSON.parse(serializeLibrary(loaded([{ ...bare, host: "  h  " }]))).sessions[0].host).toBe("h");
    expect(toTarget(session).scale).toBe(100);
  });

  it("duplicates an RDP session as an RDP session, which saves and loads back as one (A3)", () => {
    const library = libraryReducer(emptyLibrary, { type: "saveSession", session: full });
    const next = libraryReducer(library, { type: "duplicateSession", id: "r2", newId: "r3" });
    expect(next.sessions).toEqual([full, { ...full, id: "r3", name: "build box (copy)" }]);
    expect(loaded(JSON.parse(serializeLibrary(next)).sessions).sessions).toEqual(next.sessions);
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

describe("an RDP session with a setting value a newer version added (R3a, L15)", () => {
  const ssh = { kind: "ssh", id: "s1", name: "srv", folder: "", host: "srv", port: 22, username: "bob", auth: { method: "agent" } };
  /** A newer version's performance profile, and a field this version has never heard of. */
  const newer = { ...bare, id: "r9", performance: "wan", future: { a: [1, "x"] } };

  it.each([
    ["an unknown mode", { ...bare, mode: "remoteapp" }],
    ["an unknown performance profile", { ...bare, performance: "wan" }],
    ["an unknown kind of resolution", { ...bare, resolution: "max" }],
  ])("keeps one with %s hidden and unchanged instead of refusing the library", (_name, session) => {
    const library = loaded([ssh, session]);
    expect(library.sessions.map((s) => s.id)).toEqual(["s1"]);
    expect(library.opaqueSessions).toEqual([session]);
    expect(JSON.stringify(buildTree(library, ""))).not.toContain("win.example.com");
  });

  it("writes it back byte for byte through parseLibrary and serializeLibrary", () => {
    const library = loaded([ssh, newer]);
    const written = JSON.parse(serializeLibrary(library)).sessions;
    expect(written).toHaveLength(2);
    expect(JSON.stringify(written[1])).toBe(JSON.stringify(newer));
    const again = loaded(written);
    expect(again.sessions).toEqual(library.sessions);
    expect(again.opaqueSessions).toEqual([newer]);
  });

  it("reads a sync file holding it next to an SSH session, and merges both", () => {
    const doc = JSON.stringify({
      format: "plexusterm-sessions",
      version: 1,
      sessions: { s1: { at: 1000, session: ssh }, r9: { at: 1000, session: newer } },
      folders: {},
    });
    const remote = parseSyncDoc(doc);
    expect(remote).not.toBeNull();
    const merged = mergeSync(emptyLibrary, emptySyncState, remote, 2000);
    expect(merged.library.sessions).toEqual([ssh]);
    expect(merged.library.opaqueSessions).toEqual([newer]);
    expect(JSON.parse(serializeSyncDoc(merged.state)).sessions.r9.session).toEqual(newer);
  });

  it("skips it on import, counted under its kind", () => {
    const plan = planLibraryImport(emptyLibrary, file([newer, full]), () => "n1");
    expect(plan.toAdd.map((s) => s.kind)).toEqual(["rdp"]);
    expect(plan.skipped).toEqual({ '"rdp"': 1 });
  });
});

describe("a restored RDP tab has exactly one pane (R5, A2)", () => {
  const target = { type: "rdp", host: "h", port: 3389, adminSession: false, resolution: "fit", scale: 100, mode: "embedded", performance: "auto", clipboard: true, audio: false, allowNonNla: false } as RdpTarget;
  const split = { kind: "split", id: "s", direction: "row", ratio: 0.5, a: { kind: "pane", id: "p1" }, b: { kind: "pane", id: "p2" } };
  const tab = (source: unknown) => ({ source, layout: split, focused: "p2", panes: { p1: { cwd: "/x" } }, dev: { pane: "p1" } });
  const doc = (source: unknown) => parseTabsDocument(JSON.stringify({ version: 1, active: 0, tabs: [tab(source)] }))!;

  it("reads a split layout saved with its target as one pane, without DEV mode or folders", () => {
    const saved = doc({ target }).tabs[0];
    expect(saved).toEqual({ source: { target }, layout: leaf("p2"), focused: "p2", panes: {} });
    const plan = planRestore(doc({ target }), [target], { nextSeq: 1, nextPaneSeq: 1 });
    expect(plan.tabs[0]).toMatchObject({ layout: leaf("pane-1"), focusedPane: "pane-1" });
    expect(plan.dev).toEqual([]);
  });

  it("restores a split layout saved with a session id that is now an RDP session as one pane", () => {
    const plan = planRestore(doc({ sessionId: "r1" }), [target], { nextSeq: 1, nextPaneSeq: 1 }, { p1: "a", p2: "b" });
    expect(plan.tabs).toHaveLength(1);
    expect(plan.tabs[0]).toMatchObject({ layout: leaf("pane-1"), focusedPane: "pane-1", savedId: "r1" });
    expect(plan.dev).toEqual([]);
    expect(plan.screens).toEqual({});
    expect(plan.cwds).toEqual({});
  });

  it("still restores a terminal tab's split", () => {
    const plan = planRestore(doc({ sessionId: "l1" }), [{ type: "local" }], { nextSeq: 1, nextPaneSeq: 1 });
    expect(plan.tabs[0].layout.kind).toBe("split");
    expect(plan.dev).toHaveLength(1);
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
