/**
 * Regression tests for RDP sessions written by a newer version (R1, R3a, R5; L15, L17): which
 * values count as newer (kept hidden and unchanged) and which as malformed (the file is refused),
 * and how the library, sync and tab restore treat them.
 */
import { describe, expect, it } from "vitest";
import {
  emptyLibrary,
  libraryReducer,
  parseLibrary,
  serializeLibrary,
  type SavedRdpSession,
  type SessionLibrary,
} from "../sessions/library";
import { exportLibrary, planLibraryImport } from "../sessions/sessionsExport";
import { emptySyncState, mergeSync, noteLocal, parseSyncDoc, serializeSyncDoc, type SyncState } from "../sessions/sessionSync";
import type { RdpTarget, SshTarget } from "../sessions/types";
import { parseTabsDocument, planRestore } from "../tabs/tabsPersist";
import { leaf } from "../panes/paneLayout";
import { checkRdpFields } from "./rdpTarget";

/** An RDP session saved with only a host (R1 AC). */
const bare = { kind: "rdp", id: "r1", name: "win", folder: "", host: "win.example.com" };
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
const INVALID = { ok: false, error: "sessions file has invalid sessions" };
const file = (sessions: unknown[], folders: string[] = []) => JSON.stringify({ version: 1, folders, sessions });
const loaded = (sessions: unknown[], folders: string[] = []): SessionLibrary => {
  const parsed = parseLibrary(file(sessions, folders));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.library;
};

describe("P1 checkRdpFields: newer, malformed and valid values", () => {
  it.each([
    ["a newer performance profile", { performance: "wan" }],
    ["a newer kind of resolution", { resolution: "multimon" }],
    ["a newer mode", { mode: "remoteApp" }],
    ["two newer values together", { mode: "remote-app", performance: "wan" }],
  ])("reads %s as newer", (_name, fields) => {
    expect(checkRdpFields({ ...bare, ...fields })).toBe("newer");
  });

  const badEnums: [string, unknown][] = [
    ["a capitalized typo", "Embedded"],
    ["a trailing space", "embedded "],
    ["non-Latin text", "ウェブ🖥"],
    ["a right-to-left override", "\u202eweb"],
    ["__proto__", "__proto__"],
    ["blank text", "   "],
    ["empty text", ""],
    ["a control character", "wan\u0007"],
    ["a newline", "wan\n"],
    ["a line separator", "wan\u2028"],
    ["a number", 2],
    ["null", null],
    ["true", true],
    ["an object", {}],
    ["an array", ["wan"]],
  ];
  it.each(badEnums)("reads a mode or performance profile that is %s as invalid", (_name, value) => {
    expect(checkRdpFields({ ...bare, mode: value })).toBe("invalid");
    expect(checkRdpFields({ ...bare, performance: value })).toBe("invalid");
  });

  it.each([
    ["empty text", ""],
    ["blank text", " "],
    ["a capitalized typo", "Fit"],
    ["null", null],
    ["a number", 1024],
    ["an array", [800, 600]],
    ["a side below 200", { width: 199, height: 600 }],
    ["a decimal side", { width: 800.5, height: 600 }],
    ["an object of another kind", { kind: "multimon" }],
  ])("reads a resolution that is %s as invalid", (_name, resolution) => {
    expect(checkRdpFields({ ...bare, resolution })).toBe("invalid");
  });

  it.each([
    ["a bad port", { port: 0 }],
    ["a flag that is not a boolean", { clipboard: "yes" }],
    ["a scale off the steps", { scale: 133 }],
    ["a host with a control character", { host: "h\n" }],
    ["a blank host", { host: "  " }],
  ])("reads a newer value next to %s as invalid", (_name, fields) => {
    expect(checkRdpFields({ ...bare, performance: "wan", ...fields })).toBe("invalid");
  });

  it("reads a resolution with an extra dpi as valid, and saves it without the dpi", () => {
    const resolution = { width: 1920, height: 1080, dpi: 144 };
    expect(checkRdpFields({ ...bare, resolution })).toBe("valid");
    const saved = JSON.parse(serializeLibrary(loaded([{ ...bare, resolution }]))).sessions;
    expect(saved).toEqual([{ ...bare, ...defaults, resolution: { width: 1920, height: 1080 } }]);
  });
});

describe("P2 the library", () => {
  /** A newer performance profile and nested fields this version has never heard of. */
  const newer = { ...bare, id: "r9", folder: "Win/Lab", performance: "wan", future: { a: [1, { b: "x" }], c: null } };

  it("saves a hidden entry back byte for byte, nested extra fields included", () => {
    const library = loaded([newer], ["Win", "Win/Lab"]);
    expect(library.sessions).toEqual([]);
    const written = JSON.parse(serializeLibrary(library)).sessions;
    expect(written.map((s: unknown) => JSON.stringify(s))).toEqual([JSON.stringify(newer)]);
  });

  it.each([
    ["Embedded"],
    ["embedded "],
    ["__proto__"],
    ["\u202eweb"],
    [""],
    [null],
    [3],
  ])("refuses the file, with exactly the invalid-sessions error, for the mode %j", (mode) => {
    expect(parseLibrary(file([{ ...bare, mode }]))).toEqual(INVALID);
  });

  it("gives an entry of the older shape the R1 defaults", () => {
    expect(loaded([bare]).sessions).toEqual([{ ...bare, ...defaults }]);
  });

  it("keeps a hidden entry and its folders when its folder is deleted", () => {
    const library = loaded([newer], ["Win", "Win/Lab"]);
    const after = libraryReducer(library, { type: "deleteFolder", path: "Win" });
    expect(after.opaqueSessions).toEqual([newer]);
    expect(after.folders).toEqual(["Win", "Win/Lab"]);
  });

  it('skips a hidden entry on import, counted under "rdp", and imports a valid one without logins lacking NLA', () => {
    const valid = { ...bare, ...defaults, id: "r2", allowNonNla: true } as SavedRdpSession;
    const plan = planLibraryImport(emptyLibrary, exportLibrary(loaded([newer, valid])), () => "n1");
    expect(plan.skipped).toEqual({ '"rdp"': 1 });
    expect(plan.toAdd).toEqual([{ ...valid, id: "n1", folder: "Imported", allowNonNla: false }]);
  });
});

describe("P3 sync", () => {
  const newer = { ...bare, id: "r9", performance: "wan", future: { n: 1 } };
  const doc = (sessions: Record<string, unknown>) =>
    JSON.stringify({ format: "plexusterm-sessions", version: 1, sessions, folders: {} });
  /** This computer, holding `newer` hidden and already synced at 1000. */
  const synced = () => {
    const library = loaded([newer]);
    const state = noteLocal(library, emptySyncState, 1000);
    return mergeSync(library, state, null, 1000);
  };
  const pull = (local: { library: SessionLibrary; state: SyncState }, session: unknown, at = 2000) =>
    mergeSync(local.library, local.state, parseSyncDoc(doc({ r9: session === null ? { at } : { at, session } })), at);

  it("replaces a hidden entry with a newer edit of it", () => {
    const edited = { ...newer, name: "renamed", future: { n: 2 } };
    const merged = pull(synced(), edited);
    expect(merged.library.opaqueSessions).toEqual([edited]);
    expect(merged.library.sessions).toEqual([]);
  });

  it("shows it once a change sets a known value, and hides it again when changed back", () => {
    const known = pull(synced(), { ...newer, performance: "lan" });
    expect(known.library.opaqueSessions).toBeUndefined();
    expect(known.library.sessions).toEqual([{ ...bare, id: "r9", ...defaults, performance: "lan" }]);
    const back = pull(known, newer, 3000);
    expect(back.library.sessions).toEqual([]);
    expect(back.library.opaqueSessions).toEqual([newer]);
  });

  it("removes it when it is deleted on the other computer", () => {
    const merged = pull(synced(), null);
    expect(merged.library.opaqueSessions).toBeUndefined();
    expect(merged.library.sessions).toEqual([]);
  });

  it("stamps nothing new when the merged library is noted again", () => {
    const merged = pull(synced(), { ...newer, name: "renamed" });
    expect(noteLocal(merged.library, merged.state, 9000)).toEqual(merged.state);
  });

  it("sends a hidden local entry out unchanged", () => {
    const shared = JSON.parse(serializeSyncDoc(synced().state));
    expect(JSON.stringify(shared.sessions.r9.session)).toBe(JSON.stringify(newer));
  });

  it.each([
    ["a typo in a setting", { ...newer, performance: "Wan" }],
    ["a port out of range", { ...newer, port: 0 }],
  ])("refuses a sync file whose RDP entry has %s", (_name, session) => {
    expect(parseSyncDoc(doc({ r9: { at: 1000, session } }))).toBeNull();
  });
});

describe("P4 tab restore", () => {
  const rdp = { type: "rdp", host: "h", port: 3389, adminSession: false, resolution: "fit", scale: 100, mode: "embedded", performance: "auto", clipboard: true, audio: false, allowNonNla: false } as RdpTarget;
  const ssh: SshTarget = { type: "ssh", host: "srv", port: 22, username: "bob", auth: { method: "agent" } };
  const split = (a = "p1", b = "p2") => ({ kind: "split", id: "s", direction: "row", ratio: 0.5, a: { kind: "pane", id: a }, b: { kind: "pane", id: b } });
  const docOf = (source: unknown, layout: unknown = split(), focused = "p2") =>
    parseTabsDocument(JSON.stringify({ version: 1, active: 0, tabs: [{ source, layout, focused, panes: {} }] }))!;
  const screens = { p1: "first", p2: "second" };

  it.each([
    ["an inline RDP target", { target: rdp }],
    ["a session id that is an RDP session", { sessionId: "r1" }],
  ])("restores a split tab with %s as its focused pane only, without screens", (_name, source) => {
    for (const focused of ["p1", "p2"]) {
      const plan = planRestore(docOf(source, split(), focused), [rdp], { nextSeq: 1, nextPaneSeq: 1 }, screens);
      expect(plan.tabs).toHaveLength(1);
      expect(plan.tabs[0]).toMatchObject({ layout: leaf("pane-1"), focusedPane: "pane-1" });
      expect(plan.screens).toEqual({});
    }
    expect(docOf({ target: rdp }, split(), "p1").tabs[0].layout).toEqual(leaf("p1"));
  });

  it("restores an SSH tab's split unchanged, with each pane's screen", () => {
    const plan = planRestore(docOf({ sessionId: "s1" }), [ssh], { nextSeq: 1, nextPaneSeq: 1 }, screens);
    expect(plan.tabs[0].layout).toEqual({
      kind: "split",
      id: "split-pane-2",
      direction: "row",
      ratio: 0.5,
      a: leaf("pane-1"),
      b: leaf("pane-2"),
    });
    expect(plan.tabs[0].focusedPane).toBe("pane-2");
    expect(plan.screens).toEqual({ "pane-1": "first", "pane-2": "second" });
  });

  it("drops an RDP tab whose layout repeats a pane id", () => {
    expect(docOf({ target: rdp }, split("p1", "p1"), "p1").tabs).toEqual([]);
  });
});

describe("P5 today's values and the enum-token boundaries (T2 verifier L21)", () => {
  it("shows every combination of today's values, and saves each back unchanged", () => {
    const sessions: Record<string, unknown>[] = [];
    for (const mode of ["embedded", "native"])
      for (const performance of ["auto", "lan", "broadband", "low"])
        for (const resolution of ["fit", { width: 1920, height: 1080 }])
          for (const scale of [undefined, 100, 125, 150, 175, 200])
            for (const flags of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]) {
              sessions.push({
                ...bare,
                id: `r${sessions.length}`,
                port: 3389,
                adminSession: (flags & 1) !== 0,
                resolution,
                ...(scale === undefined ? {} : { scale }),
                mode,
                performance,
                clipboard: (flags & 2) !== 0,
                audio: (flags & 4) !== 0,
                allowNonNla: (flags & 8) !== 0,
              });
            }
    expect(sessions).toHaveLength(2 * 4 * 2 * 6 * 16);
    const library = loaded(sessions);
    expect(library.opaqueSessions).toBeUndefined();
    expect(library.sessions).toEqual(sessions);
    expect(JSON.parse(serializeLibrary(library)).sessions).toEqual(sessions);
  });

  const fields = ["mode", "performance", "resolution"] as const;

  it.each([["a"], ["z9"], ["a-"], ["remoteApp"], [`a${"b".repeat(31)}`]])(
    "reads %j as a newer value in every enumerated setting: the session is hidden, the file loads",
    (value) => {
      for (const field of fields) {
        const entry = { ...bare, [field]: value };
        const library = loaded([entry]);
        expect(library.sessions, field).toEqual([]);
        expect(library.opaqueSessions, field).toEqual([entry]);
      }
    },
  );

  it.each([
    [`a${"b".repeat(32)}`],
    ["1abc"],
    ["-abc"],
    ["a_b"],
    ["a.b"],
    ["a b"],
    ["é"],
    ["\uff41"],
    ["a\u200b"],
    ["a\u00ad"],
    [" embedded"],
    ["FIT"],
  ])("refuses the file for %j in any enumerated setting", (value) => {
    for (const field of fields) {
      expect(parseLibrary(file([{ ...bare, [field]: value }])), field).toEqual(INVALID);
    }
  });
});
