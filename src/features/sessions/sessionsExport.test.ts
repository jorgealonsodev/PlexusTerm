import { describe, expect, it } from "vitest";
import { emptyLibrary, parseLibrary, type LibrarySession, type SessionLibrary } from "./library";
import { skippedLabel } from "./iniImport";
import { exportLibrary, planLibraryImport } from "./sessionsExport";

const sessions: LibrarySession[] = [
  { kind: "ssh", id: "b", name: "bastion", folder: "Prod", host: "1.2.3.4", port: 22, username: "admin", auth: { method: "key", path: "~/.ssh/id_b" } },
  { kind: "ssh", id: "a", name: "app", folder: "Prod", host: "10.0.0.2", port: 2222, username: "root", auth: { method: "password" }, jumpIds: ["b"], forwardAgent: true, tmuxSession: "app" },
  { kind: "mosh", id: "m", name: "app (mosh)", folder: "Prod", sshSessionId: "a" },
  { kind: "telnet", id: "t", name: "switch", folder: "", host: "10.0.0.9", port: 23 },
  { kind: "serial", id: "s", name: "router", folder: "Lab", path: "/dev/ttyUSB0", baud: 9600, dataBits: 8, parity: "none", stopBits: 1, flow: "none" },
  { kind: "local", id: "l", name: "fish", folder: "", program: "/usr/bin/fish", args: ["--login"] },
];
const library: SessionLibrary = { version: 1, folders: ["Empty"], sessions };

const counter = () => {
  let n = 0;
  return () => `new-${++n}`;
};

describe("session export: proxy commands", () => {
  it("keeps the proxy command of an imported file's session, for the preview to show it", () => {
    const proxied: LibrarySession = {
      kind: "ssh",
      id: "p",
      name: "cf",
      folder: "",
      host: "h",
      port: 22,
      username: "u",
      auth: { method: "agent" },
      proxyCommand: "cloudflared access ssh --hostname %h",
    };
    const file: SessionLibrary = { version: 1, folders: [], sessions: [proxied] };
    const plan = planLibraryImport(emptyLibrary, exportLibrary(file), counter());
    expect(plan.toAdd).toMatchObject([{ name: "cf", proxyCommand: "cloudflared access ssh --hostname %h" }]);
  });
});

describe("session export", () => {
  it("writes the whole library as PlexusTerm reads it back, with no password field", () => {
    const json = exportLibrary(library);
    const parsed = parseLibrary(json);
    expect(parsed.ok && parsed.library).toEqual(library);
    expect(json).not.toMatch(/password"\s*:/i);
  });

  it("imports every session under Imported with new ids, keeping jump hosts and Mosh logins linked", () => {
    const plan = planLibraryImport(emptyLibrary, exportLibrary(library), counter());
    expect(plan.duplicates).toBe(0);
    expect(plan.skipped).toEqual({});
    expect(plan.toAdd.map((s) => [s.name, s.folder])).toEqual([
      ["bastion", "Imported/Prod"],
      ["app", "Imported/Prod"],
      ["switch", "Imported"],
      ["router", "Imported/Lab"],
      ["fish", "Imported"],
      ["app (mosh)", "Imported/Prod"],
    ]);
    const byName = Object.fromEntries(plan.toAdd.map((s) => [s.name, s]));
    expect(byName.app).toMatchObject({ id: "new-2", jumpIds: ["new-1"], auth: { method: "password" } });
    expect(byName.bastion).toMatchObject({ auth: { method: "key", path: "~/.ssh/id_b" } });
    expect(byName["app (mosh)"]).toMatchObject({ sshSessionId: "new-2" });
  });

  it("never turns agent forwarding on from a file: an export may come from someone else", () => {
    const plan = planLibraryImport(emptyLibrary, exportLibrary(library), counter());
    const app = plan.toAdd.find((s) => s.name === "app")!;
    expect("forwardAgent" in app).toBe(false);
    // Everything else of the session is kept, tmux included.
    expect(app).toMatchObject({ tmuxSession: "app", jumpIds: ["new-1"] });
  });

  it("adds nothing when the same export is imported again, and links to the sessions already saved", () => {
    const first = planLibraryImport(emptyLibrary, exportLibrary(library), counter());
    const saved: SessionLibrary = { version: 1, folders: [], sessions: first.toAdd };
    const again = planLibraryImport(saved, exportLibrary(library), counter());
    expect(again.toAdd).toEqual([]);
    expect(again.duplicates).toBe(sessions.length);
  });

  it("refuses a file that is not a PlexusTerm export", () => {
    expect(() => planLibraryImport(emptyLibrary, "{ nope", counter())).toThrow();
    expect(() => planLibraryImport(emptyLibrary, JSON.stringify({ version: 9 }), counter())).toThrow();
  });
});

describe("session export: sessions of a kind this version does not know (R3a)", () => {
  const spice = { kind: "spice", id: "v1", name: "desk", folder: "Lab", host: "10.0.0.5", port: 5900 };
  const withSpice = JSON.stringify({ version: 1, folders: ["Empty", "Lab"], sessions: [...sessions, spice] });

  it("exports them unchanged with the rest of the library", () => {
    const parsed = parseLibrary(withSpice);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(JSON.parse(exportLibrary(parsed.library)).sessions).toEqual([...JSON.parse(exportLibrary(library)).sessions, spice]);
  });

  it("imports the known sessions and reports the others as skipped, by kind", () => {
    const plan = planLibraryImport(emptyLibrary, withSpice, counter());
    expect(plan.toAdd.map((s) => s.name)).toEqual(["bastion", "app", "switch", "router", "fish", "app (mosh)"]);
    expect(plan.skipped).toEqual({ '"spice"': 1 });
    expect(plan.duplicates).toBe(0);
  });
});

describe("session export: skipped unknown kinds never collide (R3a)", () => {
  const entry = (kind: string, id: string) => ({ kind, id, name: id, folder: "" });
  const file = (...entries: object[]) => JSON.stringify({ version: 1, folders: [], sessions: [...sessions, ...entries] });

  it("counts kinds named like prototype keys as kinds", () => {
    const plan = planLibraryImport(emptyLibrary, file(entry("constructor", "c"), entry("__proto__", "p"), entry("__proto__", "p2")), counter());
    expect(Object.entries(plan.skipped)).toEqual([
      ['"constructor"', 1],
      ['"__proto__"', 2],
    ]);
    expect(Object.getPrototypeOf(plan.skipped)).toBe(Object.prototype);
  });

  it("counts kinds named like a skip reason apart from that reason", () => {
    const broken = { kind: "mosh", id: "m2", name: "lost", folder: "", sshSessionId: "nowhere" };
    const plan = planLibraryImport(emptyLibrary, file(entry("invalid", "i"), entry("jump", "j"), broken), counter());
    expect(plan.skipped).toEqual({ '"invalid"': 1, '"jump"': 1, invalid: 1 });
  });

  it("labels them by their kind", () => {
    const plan = planLibraryImport(emptyLibrary, file(entry("spice", "v")), counter());
    expect(Object.keys(plan.skipped).map(skippedLabel)).toEqual(['"spice" sessions']);
  });
});

describe("session export: a VNC session is a kind of its own (S20a, R1)", () => {
  const desk: LibrarySession = {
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
  };
  /** An SSH login that agrees with the VNC session in name, host and port. */
  const twin: LibrarySession = {
    kind: "ssh",
    id: "s1",
    name: "desk",
    folder: "Lab",
    host: "10.0.0.5",
    port: 5900,
    username: "me",
    auth: { method: "agent" },
  };

  it("exports it with the whole library and imports it back as a VNC session", () => {
    const exported: SessionLibrary = { version: 1, folders: ["Lab"], sessions: [desk] };
    const plan = planLibraryImport(emptyLibrary, exportLibrary(exported), counter());
    expect(plan.skipped).toEqual({});
    expect(plan.toAdd).toEqual([{ ...desk, folder: "Imported/Lab", id: "new-1" }]);
  });

  it("never takes it for an SSH session of the same name, host and port", () => {
    const saved: SessionLibrary = { version: 1, folders: ["Lab"], sessions: [twin] };
    const plan = planLibraryImport(saved, exportLibrary({ version: 1, folders: ["Lab"], sessions: [desk] }), counter());
    expect(plan.duplicates).toBe(0);
    expect(plan.toAdd.map((s) => [s.kind, s.name])).toEqual([["vnc", "desk"]]);
  });

  it("skips it as a duplicate of itself the second time", () => {
    const exported: SessionLibrary = { version: 1, folders: [], sessions: [desk] };
    const first = planLibraryImport(emptyLibrary, exportLibrary(exported), counter());
    const saved: SessionLibrary = { version: 1, folders: [], sessions: first.toAdd };
    const again = planLibraryImport(saved, exportLibrary(exported), counter());
    expect(again.toAdd).toEqual([]);
    expect(again.duplicates).toBe(1);
  });
});
