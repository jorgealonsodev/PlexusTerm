import { describe, expect, it } from "vitest";
import {
  buildTree,
  emptyLibrary,
  libraryReducer,
  normalizeFolder,
  parseLibrary,
  renameFolder,
  renameSession,
  serializeLibrary,
  toTarget,
  isSshSession,
  resolveChain,
  sshCommandOf,
  isVncSession,
  type LibrarySession,
  type SavedVncSession,
  type SavedLocalSession,
  type SavedMoshSession,
  type SavedSerialSession,
  type SavedSession,
  type SavedTelnetSession,
  type SessionLibrary,
} from "./library";

const session = (overrides: Partial<SavedSession> = {}): SavedSession => ({
  id: "s1",
  name: "web",
  folder: "",
  host: "web.example.com",
  port: 22,
  username: "deploy",
  auth: { method: "agent" },
  ...overrides,
});

const serial = (overrides: Partial<SavedSerialSession> = {}): SavedSerialSession => ({
  kind: "serial",
  id: "c1",
  name: "switch console",
  folder: "Lab",
  path: "/dev/ttyUSB0",
  baud: 9600,
  dataBits: 8,
  parity: "none",
  stopBits: 1,
  flow: "none",
  ...overrides,
});

const telnet = (overrides: Partial<SavedTelnetSession> = {}): SavedTelnetSession => ({
  kind: "telnet",
  id: "t1",
  name: "old switch",
  folder: "Lab",
  host: "switch.lan",
  port: 23,
  ...overrides,
});

const mosh = (overrides: Partial<SavedMoshSession> = {}): SavedMoshSession => ({
  kind: "mosh",
  id: "m1",
  name: "web (mosh)",
  folder: "",
  sshSessionId: "s1",
  ...overrides,
});

const save = (lib: SessionLibrary, s: SavedSession | SavedSerialSession | SavedTelnetSession | SavedMoshSession | SavedLocalSession) =>
  libraryReducer(lib, { type: "saveSession", session: s });

describe("normalizeFolder", () => {
  it("trims segments and drops empty ones", () => {
    expect(normalizeFolder(" Prod / / DB/ ")).toBe("Prod/DB");
    expect(normalizeFolder("   ")).toBe("");
  });
});

describe("libraryReducer", () => {
  it("adds a session and registers its folder and ancestors", () => {
    const lib = save(emptyLibrary, session({ folder: "Prod/DB" }));
    expect(lib.sessions).toHaveLength(1);
    expect(lib.folders).toEqual(["Prod", "Prod/DB"]);
  });

  it("duplicates a session next to it with a new id and a (copy) name", () => {
    const lib = save(save(emptyLibrary, session({ id: "1", name: "web" })), session({ id: "2", name: "db" }));
    const next = libraryReducer(lib, { type: "duplicateSession", id: "1", newId: "9" });
    expect(next.sessions.map((s) => [s.id, s.name])).toEqual([
      ["1", "web"],
      ["9", "web (copy)"],
      ["2", "db"],
    ]);
    expect({ ...next.sessions[1], id: "1", name: "web" }).toEqual(next.sessions[0]);
    expect(libraryReducer(lib, { type: "duplicateSession", id: "nope", newId: "9" })).toBe(lib);
  });

  it("updates an existing session in place by id", () => {
    let lib = save(emptyLibrary, session());
    lib = save(lib, session({ name: "web-1" }));
    expect(lib.sessions.map((s) => s.name)).toEqual(["web-1"]);
  });

  it("saves several sessions in one action, like saving them one by one", () => {
    const batch = [session({ id: "1", folder: "M/A" }), session({ id: "2", folder: "M" })];
    const lib = libraryReducer(save(emptyLibrary, session({ id: "0" })), { type: "saveSessions", sessions: batch });
    expect(lib).toEqual(batch.reduce(save, save(emptyLibrary, session({ id: "0" }))));
    expect(lib.folders).toEqual(["M", "M/A"]);
  });

  it("deletes a session", () => {
    const lib = libraryReducer(save(emptyLibrary, session()), { type: "deleteSession", id: "s1" });
    expect(lib.sessions).toEqual([]);
  });

  it("adds folders without duplicates", () => {
    let lib = libraryReducer(emptyLibrary, { type: "addFolder", path: "A/B" });
    lib = libraryReducer(lib, { type: "addFolder", path: " A " });
    expect(lib.folders).toEqual(["A", "A/B"]);
  });

  it("deleting a folder removes its subfolders and sessions only", () => {
    let lib = save(emptyLibrary, session({ id: "1", folder: "A/B" }));
    lib = save(lib, session({ id: "2", folder: "AB" }));
    lib = save(lib, session({ id: "3", folder: "A" }));
    lib = libraryReducer(lib, { type: "deleteFolder", path: "A" });
    expect(lib.folders).toEqual(["AB"]);
    expect(lib.sessions.map((s) => s.id)).toEqual(["2"]);
  });

  it("renames a folder, its nested subfolders, and every session inside it without touching prefix-similar folders", () => {
    let lib = save(emptyLibrary, session({ id: "1", folder: "Etic" }));
    lib = save(lib, session({ id: "2", folder: "Etic/Sub" }));
    lib = save(lib, session({ id: "3", folder: "EticExtra" }));
    lib = libraryReducer(lib, { type: "addFolder", path: "Etic/Empty" });
    const renamed = renameFolder(lib, "Etic", "Clients");
    expect(renamed.folders).toEqual(["Clients", "Clients/Sub", "EticExtra", "Clients/Empty"]);
    expect(renamed.sessions.map((s) => [s.id, s.folder])).toEqual([
      ["1", "Clients"],
      ["2", "Clients/Sub"],
      ["3", "EticExtra"],
    ]);
    expect(libraryReducer(lib, { type: "renameFolder", oldPath: "Etic", newNameOrPath: "Clients" })).toEqual(renamed);
  });

  it("renames a nested folder in place when given a leaf name, or moves it when given a path", () => {
    let lib = save(emptyLibrary, session({ id: "1", folder: "Prod/Etic/API" }));
    const inPlace = renameFolder(lib, "Prod/Etic", "  Core  ");
    expect(inPlace.folders).toEqual(["Prod", "Prod/Core", "Prod/Core/API"]);
    expect(inPlace.sessions[0].folder).toBe("Prod/Core/API");

    const moved = renameFolder(lib, "Prod/Etic", "Archive/Etic");
    expect(moved.folders).toEqual(["Prod", "Archive/Etic", "Archive/Etic/API", "Archive"]);
    expect(moved.sessions[0].folder).toBe("Archive/Etic/API");
  });

  it("rejects empty names, no-ops, self-descendant moves, missing folders, and duplicate collisions", () => {
    let lib = save(emptyLibrary, session({ id: "1", folder: "Etic" }));
    lib = libraryReducer(lib, { type: "addFolder", path: "Other" });
    expect(renameFolder(lib, "Etic", "")).toBe(lib);
    expect(renameFolder(lib, "Etic", "   /  ")).toBe(lib);
    expect(renameFolder(lib, "Etic", "Etic")).toBe(lib);
    expect(renameFolder(lib, "Etic", "Etic/Child")).toBe(lib);
    expect(renameFolder(lib, "Missing", "Renamed")).toBe(lib);
    expect(renameFolder(lib, "Etic", "Other")).toBe(lib);
  });

  it("renames a saved session by id, trimming whitespace and ignoring blank, unchanged, or missing ids", () => {
    const lib = save(save(emptyLibrary, session({ id: "1", name: "web" })), session({ id: "2", name: "db" }));
    const renamed = renameSession(lib, "1", "  web-prod  ");
    expect(renamed.sessions.map((s) => [s.id, s.name])).toEqual([
      ["1", "web-prod"],
      ["2", "db"],
    ]);
    expect(libraryReducer(lib, { type: "renameSession", id: "1", name: "  web-prod  " })).toEqual(renamed);
    expect(renameSession(lib, "1", "   ")).toBe(lib);
    expect(renameSession(lib, "1", "web")).toBe(lib);
    expect(renameSession(lib, "missing", "new")).toBe(lib);
  });
});

describe("parseLibrary / serializeLibrary", () => {
  it("treats a missing file as an empty library", () => {
    expect(parseLibrary(null)).toEqual({ ok: true, library: emptyLibrary });
  });

  it("round-trips through JSON", () => {
    const lib = save(emptyLibrary, session({ folder: "X", auth: { method: "key", path: "~/.ssh/id" } }));
    expect(parseLibrary(serializeLibrary(lib))).toEqual({ ok: true, library: lib });
  });

  it("reports corrupt or unsupported files instead of returning an empty library", () => {
    expect(parseLibrary("{oops")).toMatchObject({ ok: false });
    expect(parseLibrary('{"version":2,"folders":[],"sessions":[]}')).toMatchObject({ ok: false });
    expect(parseLibrary('{"version":1,"folders":[],"sessions":[{"id":"x"}]}')).toMatchObject({ ok: false });
  });

  it("loads files written before serial sessions existed (no kind) as SSH sessions", () => {
    const legacy = JSON.stringify({
      version: 1,
      folders: ["Prod"],
      sessions: [
        {
          id: "old",
          name: "web",
          folder: "Prod",
          host: "web.example.com",
          port: 22,
          username: "deploy",
          auth: { method: "key", path: "~/.ssh/id" },
        },
      ],
    });
    const result = parseLibrary(legacy);
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect(result.library.sessions).toEqual([
      {
        kind: "ssh",
        id: "old",
        name: "web",
        folder: "Prod",
        host: "web.example.com",
        port: 22,
        username: "deploy",
        auth: { method: "key", path: "~/.ssh/id" },
      },
    ]);
    expect(JSON.parse(serializeLibrary(result.library)).sessions[0].kind).toBe("ssh");
  });

  it("round-trips serial sessions and writes their kind", () => {
    const lib = save(save(emptyLibrary, session()), serial({ parity: "even", stopBits: 2, flow: "software" }));
    const json = serializeLibrary(lib);
    expect(JSON.parse(json).sessions.map((s: { kind: string }) => s.kind)).toEqual(["ssh", "serial"]);
    expect(parseLibrary(json)).toEqual({ ok: true, library: lib });
  });

  it("rejects serial sessions with invalid fields", () => {
    const file = (bad: Record<string, unknown>) =>
      JSON.stringify({ version: 1, folders: [], sessions: [{ ...serial(), ...bad }] });
    for (const bad of [
      { path: 5 },
      { baud: 0 },
      { baud: 9600.5 },
      { dataBits: 9 },
      { parity: "mark" },
      { stopBits: 3 },
      { flow: "rts" },
      { kind: "telnet" },
    ]) {
      expect(parseLibrary(file(bad)), JSON.stringify(bad)).toMatchObject({ ok: false });
    }
  });

  it("round-trips Telnet and Mosh sessions and writes their kind", () => {
    const lib = [session(), telnet({ port: 2323 }), mosh({ serverCommand: "mosh-server new -p 60010" }), mosh({ id: "m2" })].reduce(
      save,
      emptyLibrary,
    );
    const json = serializeLibrary(lib);
    expect(JSON.parse(json).sessions.map((s: { kind: string }) => s.kind)).toEqual(["ssh", "telnet", "mosh", "mosh"]);
    expect(JSON.parse(json).sessions[3]).toEqual({ kind: "mosh", id: "m2", name: "web (mosh)", folder: "", sshSessionId: "s1" });
    expect(parseLibrary(json)).toEqual({ ok: true, library: lib });
  });

  it("drops an empty Mosh server command and stray fields", () => {
    const withStray = { ...mosh({ serverCommand: "  " }), password: "hunter2" } as unknown as SavedMoshSession;
    const json = serializeLibrary(save(emptyLibrary, withStray));
    expect(json).not.toContain("hunter2");
    expect(JSON.parse(json).sessions[0]).not.toHaveProperty("serverCommand");
  });

  it("rejects Telnet and Mosh sessions with invalid fields", () => {
    const file = (s: object) => JSON.stringify({ version: 1, folders: [], sessions: [s] });
    for (const bad of [
      telnet({ host: 5 as unknown as string }),
      telnet({ port: 0 }),
      telnet({ port: 70000 }),
      telnet({ port: 23.5 }),
      mosh({ sshSessionId: 1 as unknown as string }),
      mosh({ serverCommand: 3 as unknown as string }),
    ]) {
      expect(parseLibrary(file(bad)), JSON.stringify(bad)).toMatchObject({ ok: false });
    }
  });

  it("treats only SSH sessions as SSH (Telnet and Mosh are not jump hosts)", () => {
    expect([session(), serial(), telnet(), mosh()].map(isSshSession)).toEqual([true, false, false, false]);
    const lib = [telnet({ id: "t1" }), session({ id: "s2", jumpIds: ["t1"] })].reduce(save, emptyLibrary);
    expect(resolveChain(lib, session({ id: "s2", jumpIds: ["t1"] }))).toEqual({
      ok: false,
      error: 'Jump host "old switch" of "web" is not an SSH session.',
    });
  });

  it("never serializes passwords", () => {
    const withSecret = { ...session(), auth: { method: "password", password: "hunter2" } } as unknown as SavedSession;
    const json = serializeLibrary(save(emptyLibrary, withSecret));
    expect(json).not.toContain("hunter2");
    expect(JSON.parse(json).sessions[0].auth).toEqual({ method: "password" });
  });
});

describe("buildTree", () => {
  const lib = [
    session({ id: "1", name: "zeta", folder: "" }),
    session({ id: "2", name: "alpha", folder: "" }),
    session({ id: "3", name: "db", folder: "Prod", host: "10.0.0.9" }),
    session({ id: "4", name: "cache", folder: "Prod/Infra" }),
    serial({ id: "5", name: "router", folder: "Prod", path: "/dev/ttyACM3" }),
  ].reduce(save, libraryReducer(emptyLibrary, { type: "addFolder", path: "Empty" }));

  it("nests folders first, then sessions, each sorted by name", () => {
    const tree = buildTree(lib, "");
    expect(tree.map((n) => n.name)).toEqual(["Empty", "Prod", "alpha", "zeta"]);
    const prod = tree[1];
    expect(prod.kind === "folder" && prod.children.map((n) => n.name)).toEqual(["Infra", "db", "router"]);
  });

  it("filters by name or host and keeps only folders with matches", () => {
    expect(buildTree(lib, "10.0.0").map((n) => n.name)).toEqual(["Prod"]);
    const prod = buildTree(lib, "CACHE")[0];
    expect(prod.kind === "folder" && prod.children.map((n) => n.name)).toEqual(["Infra"]);
  });

  it("matches serial sessions by device path", () => {
    const prod = buildTree(lib, "ttyacm3")[0];
    expect(prod.kind === "folder" && prod.children.map((n) => n.name)).toEqual(["router"]);
  });
});

describe("toTarget", () => {
  it("adds the password typed at connect time only for password sessions", () => {
    expect(toTarget(session({ auth: { method: "password" } }), "pw").auth).toEqual({
      method: "password",
      password: "pw",
    });
    expect(toTarget(session({ auth: { method: "key", path: "/k" } })).auth).toEqual({ method: "key", path: "/k" });
    expect(toTarget(session())).toEqual({
      type: "ssh",
      host: "web.example.com",
      port: 22,
      username: "deploy",
      auth: { method: "agent" },
    });
  });

  it("turns a Telnet session into a Telnet target", () => {
    expect(toTarget(telnet({ port: 2323 }))).toEqual({ type: "telnet", host: "switch.lan", port: 2323 });
  });

  it("turns a serial session into a serial target", () => {
    expect(toTarget(serial({ flow: "hardware" }))).toEqual({
      type: "serial",
      path: "/dev/ttyUSB0",
      baud: 9600,
      dataBits: 8,
      parity: "none",
      stopBits: 1,
      flow: "hardware",
    });
  });
});

describe("saved local sessions (local shells S4)", () => {
  const local = (overrides: Partial<SavedLocalSession> = {}): SavedLocalSession => ({
    kind: "local",
    id: "l1",
    name: "PowerShell admin",
    folder: "Local",
    program: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    args: ["-NoLogo"],
    cwd: "~\\src",
    ...overrides,
  });

  it("round-trips a local session and writes its kind", () => {
    const lib = save(emptyLibrary, local());
    const json = serializeLibrary(lib);
    expect(JSON.parse(json).sessions[0]).toEqual(local());
    expect(parseLibrary(json)).toEqual({ ok: true, library: lib });
  });

  it("keeps a local session with the system default shell as just its name and folder", () => {
    const json = serializeLibrary(save(emptyLibrary, local({ program: "  ", args: [], cwd: " " })));
    expect(JSON.parse(json).sessions[0]).toEqual({ kind: "local", id: "l1", name: "PowerShell admin", folder: "Local" });
  });

  it("rejects local sessions with invalid fields", () => {
    const file = (s: object) => JSON.stringify({ version: 1, folders: [], sessions: [s] });
    for (const bad of [
      local({ program: 7 as unknown as string }),
      local({ args: "-NoLogo" as unknown as string[] }),
      local({ args: [1] as unknown as string[] }),
      local({ cwd: false as unknown as string }),
      local({ name: undefined as unknown as string }),
    ]) {
      expect(parseLibrary(file(bad)), JSON.stringify(bad)).toMatchObject({ ok: false });
    }
  });

  it("finds local sessions by name or program, and opens them as local targets", () => {
    const lib = save(save(emptyLibrary, local()), session());
    const names = (filter: string) =>
      buildTree(lib, filter).flatMap((n) => (n.kind === "folder" ? n.children : [n])).map((n) => n.name);
    expect(names("admin")).toEqual(["PowerShell admin"]);
    expect(names("pwsh")).toEqual(["PowerShell admin"]);
    expect(toTarget(local())).toEqual({
      type: "local",
      program: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      args: ["-NoLogo"],
      cwd: "~\\src",
    });
    expect(toTarget(local({ program: undefined, args: undefined, cwd: undefined }))).toEqual({ type: "local" });
    expect(isSshSession(local())).toBe(false);
  });
});

describe("proxy command of saved sessions", () => {
  const proxied = session({ proxyCommand: "cloudflared access ssh --hostname %h" });

  it("keeps it through save, parse and toTarget", () => {
    const saved = libraryReducer(emptyLibrary, { type: "saveSession", session: proxied });
    const parsed = parseLibrary(serializeLibrary(saved));
    expect(parsed.ok && parsed.library.sessions[0]).toEqual({ kind: "ssh", ...proxied });
    expect(toTarget(proxied)).toMatchObject({ proxyCommand: "cloudflared access ssh --hostname %h" });
    expect(toTarget(session())).not.toHaveProperty("proxyCommand");
  });

  it("drops a blank, multi-line or too long one", () => {
    for (const proxyCommand of [" ", "a\nb", "x".repeat(2001)]) {
      const saved = libraryReducer(emptyLibrary, { type: "saveSession", session: session({ proxyCommand }) });
      expect(saved.sessions[0]).toEqual({ kind: "ssh", ...session() });
    }
  });

  it("refuses a file whose proxy command is not text", () => {
    const file = JSON.stringify({ version: 1, folders: [], sessions: [{ ...session(), proxyCommand: 3 }] });
    expect(parseLibrary(file).ok).toBe(false);
  });

  it("puts it in the ssh command of the session", () => {
    expect(sshCommandOf(session({ proxyCommand: "nc %h %p" }))).toContain("-o 'ProxyCommand=nc %h %p'");
  });
});

describe("SSH options of saved sessions", () => {
  const withOptions = session({ forwardAgent: true, tmuxSession: "work" });

  it("keep agent forwarding and the tmux session through save, parse and toTarget", () => {
    const saved = libraryReducer(emptyLibrary, { type: "saveSession", session: withOptions });
    const parsed = parseLibrary(serializeLibrary(saved));
    expect(parsed.ok && parsed.library.sessions[0]).toEqual({ kind: "ssh", ...withOptions });
    expect(toTarget(withOptions)).toMatchObject({ forwardAgent: true, tmuxSession: "work" });
  });

  it("drop a false flag and an invalid tmux session name", () => {
    const saved = libraryReducer(emptyLibrary, {
      type: "saveSession",
      session: { ...session(), forwardAgent: false as unknown as true, tmuxSession: "a b" },
    });
    expect(saved.sessions[0]).toEqual({ kind: "ssh", ...session() });
    expect(toTarget(session())).not.toHaveProperty("forwardAgent");
    expect(toTarget(session())).not.toHaveProperty("tmuxSession");
  });

  it("refuse a file whose options have the wrong type", () => {
    const file = (extra: object) =>
      JSON.stringify({ version: 1, folders: [], sessions: [{ ...session(), ...extra }] });
    expect(parseLibrary(file({ forwardAgent: "yes" })).ok).toBe(false);
    expect(parseLibrary(file({ tmuxSession: 3 })).ok).toBe(false);
  });
});

describe("sessions of a kind this version does not know (R3a)", () => {
  const spice = { kind: "spice", id: "v1", name: "desk", folder: "Lab", host: "10.0.0.5", port: 5900, extra: { nested: [1, "two"] } };
  const file = (sessions: unknown[], folders: string[] = ["Lab"]) => JSON.stringify({ version: 1, folders, sessions });

  it("loads the library, keeps the known sessions and the unknown one as is", () => {
    const parsed = parseLibrary(file([session(), spice]));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.library.sessions).toEqual([{ kind: "ssh", ...session() }]);
    expect(parsed.library.folders).toEqual(["Lab"]);
    expect(parsed.library.opaqueSessions).toEqual([spice]);
  });

  it("writes the unknown session back unchanged, and reads it back the same", () => {
    const parsed = parseLibrary(file([session(), spice]));
    if (!parsed.ok) throw new Error(parsed.error);
    const json = serializeLibrary(parsed.library);
    expect(JSON.parse(json).sessions).toEqual([{ kind: "ssh", ...session() }, spice]);
    expect(parseLibrary(json)).toEqual(parsed);
  });

  it("keeps it through every edit of the library", () => {
    const parsed = parseLibrary(file([session(), spice]));
    if (!parsed.ok) throw new Error(parsed.error);
    let lib = parsed.library;
    lib = libraryReducer(lib, { type: "saveSession", session: session({ id: "s2", name: "db" }) });
    lib = libraryReducer(lib, { type: "duplicateSession", id: "s2", newId: "s3" });
    lib = libraryReducer(lib, { type: "deleteSession", id: "s1" });
    lib = libraryReducer(lib, { type: "deleteSession", id: "v1" });
    lib = libraryReducer(lib, { type: "addFolder", path: "New" });
    lib = libraryReducer(lib, { type: "deleteFolder", path: "Lab" });
    expect(lib.sessions.map((s) => s.id)).toEqual(["s2", "s3"]);
    expect(JSON.parse(serializeLibrary(lib)).sessions.at(-1)).toEqual(spice);
  });

  it("hides it in the sessions panel", () => {
    const parsed = parseLibrary(file([session(), spice], []));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(buildTree(parsed.library, "").map((n) => n.name)).toEqual(["web"]);
    expect(buildTree(parsed.library, "desk")).toEqual([]);
  });

  it("still refuses an entry that is not a session, and known kinds with invalid fields", () => {
    expect(parseLibrary(file([session(), { kind: "spice", name: "desk", folder: "" }])).ok).toBe(false);
    expect(parseLibrary(file([session(), { kind: "spice", id: "v", name: 3, folder: "" }])).ok).toBe(false);
    expect(parseLibrary(file([session(), { kind: 7, id: "v", name: "x", folder: "" }])).ok).toBe(false);
    expect(parseLibrary(file([spice, { kind: "telnet", id: "t", name: "sw", folder: "", host: "h", port: "23" }])).ok).toBe(false);
    expect(parseLibrary(file([spice, { ...session(), auth: { method: "magic" } }])).ok).toBe(false);
    expect(parseLibrary(file([spice, "not a session"])).ok).toBe(false);
  });
});

describe("sessions of a kind this version does not know: edits and round trips (R3a)", () => {
  const spice = { kind: "spice", id: "v1", name: "desk", folder: "Lab/Sub", host: "10.0.0.5", port: 5900, extra: { nested: [1, "two"] } };
  const load = (sessions: unknown[], folders: string[]) => {
    const parsed = parseLibrary(JSON.stringify({ version: 1, folders, sessions }));
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.library;
  };
  const opaqueOf = (lib: SessionLibrary) => JSON.parse(serializeLibrary(lib)).sessions.filter((s: { kind: string }) => s.kind === "spice");

  it("writes the same text again after save, load and save, even when the unknown entry came first", () => {
    const first = serializeLibrary(load([spice, session()], ["Lab", "Lab/Sub"]));
    const parsed = parseLibrary(first);
    expect(parsed.ok && serializeLibrary(parsed.library)).toBe(first);
  });

  it("never shares the loaded entry with a later load", () => {
    const text = JSON.stringify({ version: 1, folders: [], sessions: [spice] });
    const one = parseLibrary(text);
    if (!one.ok) throw new Error(one.error);
    (one.library.opaqueSessions![0].extra as { nested: unknown[] }).nested.push("changed");
    one.library.opaqueSessions![0].name = "changed";
    const two = parseLibrary(text);
    expect(two.ok && two.library.opaqueSessions).toEqual([spice]);
  });

  it("keeps it unchanged when a known session is moved to another folder", () => {
    let lib = load([session({ folder: "Lab/Sub" }), spice], ["Lab", "Lab/Sub", "Other"]);
    lib = libraryReducer(lib, { type: "saveSession", session: { ...lib.sessions[0], folder: "Other" } });
    expect(lib.sessions[0].folder).toBe("Other");
    expect(opaqueOf(lib)).toEqual([spice]);
  });

  it("keeps it unchanged through an import (saveSessions)", () => {
    let lib = load([spice], ["Lab", "Lab/Sub"]);
    lib = libraryReducer(lib, { type: "saveSessions", sessions: [session({ id: "i1", folder: "Imported/Lab/Sub" })] });
    expect(lib.sessions.map((s) => s.folder)).toEqual(["Imported/Lab/Sub"]);
    expect(opaqueOf(lib)).toEqual([spice]);
  });

  it("deleting a folder deletes its known sessions and keeps the hidden ones with their folders", () => {
    let lib = load([session({ folder: "Lab/Sub" }), session({ id: "s2", folder: "Lab/Other" }), session({ id: "s3", folder: "Keep" }), spice], ["Lab", "Lab/Sub", "Lab/Other", "Keep"]);
    lib = libraryReducer(lib, { type: "deleteFolder", path: "Lab" });
    expect(lib.sessions.map((s) => s.id)).toEqual(["s3"]);
    expect(opaqueOf(lib)).toEqual([spice]);
    expect(lib.folders).toEqual(["Lab", "Lab/Sub", "Keep"]);
  });

  it("deleting a folder without hidden sessions works as before", () => {
    let lib = load([session({ folder: "Lab/Sub" }), { ...spice, folder: "Elsewhere" }], ["Lab", "Lab/Sub", "Elsewhere"]);
    lib = libraryReducer(lib, { type: "deleteFolder", path: "Lab" });
    expect(lib.sessions).toEqual([]);
    expect(lib.folders).toEqual(["Elsewhere"]);
  });

  it("refuses every malformed entry with the invalid-sessions error", () => {
    const corpus: unknown[] = [
      null,
      7,
      "session",
      [],
      { id: "x" },
      { ...session(), kind: undefined, port: "22" },
      { ...session(), kind: "ssh", auth: { method: "magic" } },
      { ...session(), kind: "ssh", auth: { method: "passwordCommand", command: " " } },
      { ...session(), kind: "ssh", jumpIds: [1] },
      { ...session(), kind: "ssh", username: 3 },
      { kind: "serial", id: "x", name: "r", folder: "", path: "/dev/ttyS0", baud: 0, dataBits: 8, parity: "none", stopBits: 1, flow: "none" },
      { kind: "serial", id: "x", name: "r", folder: "", path: "/dev/ttyS0", baud: 9600, dataBits: 9, parity: "none", stopBits: 1, flow: "none" },
      { kind: "telnet", id: "x", name: "t", folder: "", host: "h", port: 70000 },
      { kind: "telnet", id: "x", name: "t", folder: "", port: 23 },
      { kind: "mosh", id: "x", name: "m", folder: "" },
      { kind: "mosh", id: "x", name: "m", folder: "", sshSessionId: "a", serverCommand: 1 },
      { kind: "local", id: "x", name: "l", folder: "", args: ["a", 1] },
      { kind: "local", id: "x", name: "l", folder: 3 },
      { kind: 7, id: "x", name: "n", folder: "" },
      { kind: null, id: "x", name: "n", folder: "" },
      { kind: true, id: "x", name: "n", folder: "" },
      { kind: "vnc", name: "n", folder: "" },
      { kind: "vnc", id: 1, name: "n", folder: "" },
      { kind: "vnc", id: "x", folder: "" },
      { kind: "vnc", id: "x", name: "n" },
    ];
    for (const entry of corpus) {
      const file = JSON.stringify({ version: 1, folders: [], sessions: [session(), entry] });
      expect(parseLibrary(file), JSON.stringify(entry)).toEqual({ ok: false, error: "sessions file has invalid sessions" });
    }
  });
});

describe("saved VNC sessions (S20a)", () => {
  const vnc = (overrides: Partial<SavedVncSession> = {}): SavedVncSession => ({
    kind: "vnc",
    id: "v1",
    name: "desk",
    folder: "Lab",
    host: "10.0.0.5",
    port: 5900,
    mode: "embedded",
    security: "auto",
    quality: "auto",
    viewOnly: false,
    sharedSession: true,
    clipboard: true,
    scaling: "remote",
    ...overrides,
  });
  const file = (...sessions: unknown[]) => JSON.stringify({ version: 1, folders: ["Lab"], sessions });

  it("saves, loads and connects a VNC session, filling in the fields it leaves out", () => {
    const saved = libraryReducer(emptyLibrary, { type: "saveSession", session: vnc() });
    expect(saved.sessions).toEqual([vnc()]);
    const parsed = parseLibrary(serializeLibrary(saved));
    expect(parsed).toEqual({ ok: true, library: saved });
    if (!parsed.ok) return;
    expect(isVncSession(parsed.library.sessions[0])).toBe(true);
    const { kind: _kind, id: _id, name: _name, folder: _folder, ...fields } = vnc();
    expect(toTarget(parsed.library.sessions[0] as SavedVncSession)).toEqual({ type: "vnc", ...fields });
  });

  it("connects it with the R1 defaults when the file names only a host", () => {
    const parsed = parseLibrary(file({ kind: "vnc", id: "v1", name: "desk", folder: "", host: "desk.lan" }));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.library.sessions[0]).toMatchObject({ port: 5900, mode: "embedded", security: "auto", scaling: "remote" });
    expect(toTarget(parsed.library.sessions[0] as SavedVncSession)).toMatchObject({ type: "vnc", host: "desk.lan", port: 5900 });
  });

  it("shows it in the sessions panel, found by its host", () => {
    const parsed = parseLibrary(file(vnc({ name: "build desk" })));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(buildTree(parsed.library, "").map((n) => n.name)).toEqual(["Lab"]);
    expect(buildTree(parsed.library, "10.0.0.5").map((n) => n.name)).toEqual(["Lab"]);
    expect(buildTree(parsed.library, "nothing")).toEqual([]);
  });

  it("keeps a VNC setting a newer version added as a hidden entry, never as damage (R3a)", () => {
    const newer = { ...vnc(), security: "vencrypt" };
    const parsed = parseLibrary(file(newer));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.library.sessions).toEqual([]);
    expect(parsed.library.opaqueSessions).toEqual([newer]);
    expect(JSON.parse(serializeLibrary(parsed.library)).sessions).toEqual([newer]);
  });

  it("refuses a malformed VNC session", () => {
    for (const entry of [
      { kind: "vnc", id: "v1", name: "desk", folder: "" },
      { kind: "vnc", id: "v1", name: "desk", folder: "", host: "" },
      { kind: "vnc", id: "v1", name: "desk", folder: "", host: "h", port: 70000 },
      { kind: "vnc", id: "v1", name: "desk", folder: "", host: "h", viewOnly: "yes" },
    ]) {
      expect(parseLibrary(file(entry)), JSON.stringify(entry)).toEqual({
        ok: false,
        error: "sessions file has invalid sessions",
      });
    }
  });

  it("tells a saved VNC session from the other kinds", () => {
    for (const other of [session(), serial()] as LibrarySession[]) expect(isVncSession(other), other.kind).toBe(false);
  });
});
