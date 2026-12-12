import { describe, expect, it } from "vitest";
import { emptyLibrary, libraryReducer, parseLibrary, serializeLibrary, type SavedRdpSession, type SavedSession } from "./library";
import { decodeIni, parseSessionsIni, planImport, skippedLabel } from "./iniImport";
import { isRdpFields } from "../rdp/rdpTarget";
import { isVncFields } from "../vnc/vncTarget";
import type { SavedVncSession } from "./library";

/** What an imported RDP session holds besides its address: the R1 defaults, logins with NLA only. */
const RDP_IMPORT_DEFAULTS = {
  adminSession: false,
  resolution: "fit",
  mode: "embedded",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: false,
} as const;

const SAMPLE = [
  "[Misc]",
  "SessionName=ignored=#109#0%misc.example.com%22%root%",
  "",
  "[Bookmarks]",
  "SubRep=",
  "ImgNum=42",
  "web=#109#0%web.example.com%2222%deploy%%-1%-1%%%22%%0%0%0%%%-1%0%0%0%%1080%%0%0%1#Font%10%0%0%-1%15#0# #-1",
  "bare=#109#0%bare.example.com%%%%-1",
  "telnet box=#98#1%tel.example.com%23%%",
  "desktop=#91#4%rdp.example.com%3389%admin%",
  "rdp=#1#0%rdp2.example.com%3389%",
  "garbage=this is not a session",
  "",
  "[Bookmarks_1]",
  "SubRep=Prod\\DB",
  "ImgNum=41",
  "db1=#109#0%10.0.0.5%abc% admin %",
  "nohost=#109#0%  %22%root%",
  "vnc=#2#0%vnc.example.com%5900%",
  "serial=#131#0%COM1%",
  "wsl=#105#0%Ubuntu%",
  "ftp=#4#0%ftp.example.com%21%",
  "",
  "[Passwords]",
  "root@web.example.com=SECRET_PASSWORD_HASH",
].join("\r\n");

describe("decodeIni", () => {
  it("decodes UTF-8 and strips the BOM", () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("[Bookmarks]\nSeñal=x")]);
    expect(decodeIni(bytes)).toBe("[Bookmarks]\nSeñal=x");
  });

  it("falls back to Windows-1252 when the bytes are not valid UTF-8", () => {
    const bytes = new Uint8Array([0x53, 0x65, 0xf1, 0x61, 0x6c, 0x3d, 0x80]); // "Señal=€" in cp1252
    expect(decodeIni(bytes)).toBe("Señal=€");
  });
});

describe("parseSessionsIni", () => {
  const parsed = parseSessionsIni(SAMPLE);

  it("imports SSH, Telnet and RDP sessions from every Bookmarks section with their SubRep folder", () => {
    expect(parsed.sessions).toEqual([
      { kind: "ssh", name: "web", folder: "Imported", host: "web.example.com", port: 2222, username: "deploy" },
      { kind: "ssh", name: "bare", folder: "Imported", host: "bare.example.com", port: 22, username: "" },
      { kind: "telnet", name: "telnet box", folder: "Imported", host: "tel.example.com", port: 23 },
      {
        kind: "rdp",
        name: "desktop",
        folder: "Imported",
        host: "rdp.example.com",
        port: 3389,
        username: "admin",
        ...RDP_IMPORT_DEFAULTS,
      },
      { kind: "ssh", name: "db1", folder: "Imported/Prod/DB", host: "10.0.0.5", port: 22, username: "admin" },
    ]);
  });

  it("defaults the Telnet port to 23 and skips Telnet lines without a host", () => {
    const text = "[Bookmarks]\nsw=#98#1%sw.lan%%\nbad=#98#1%  %23%\n";
    expect(parseSessionsIni(text)).toEqual({
      sessions: [{ kind: "telnet", name: "sw", folder: "Imported", host: "sw.lan", port: 23 }],
      skipped: { invalid: 1 },
    });
  });

  it("counts skipped lines per type and reason (Telnet and RDP are imported, not skipped)", () => {
    expect(parsed.skipped).toEqual({
      "type 1": 1,
      unrecognized: 1,
      invalid: 1,
      // MobaXterm's VNC entries are type 128 (V10): type 2 is not one of them.
      "type 2": 1,
      Serial: 1,
      WSL: 1,
      FTP: 1,
    });
  });

  it("never reads other sections such as [Passwords]", () => {
    const text = JSON.stringify(parsed);
    expect(text).not.toContain("SECRET_PASSWORD_HASH");
    expect(text).not.toContain("misc.example.com");
  });

  it("accepts LF line endings and rejects out-of-range ports", () => {
    const lf = parseSessionsIni("[Bookmarks_3]\nSubRep=A\\\\B\\\na=#109#0%h%70000%u%\nb=#109#0%h2%0%u%\n");
    expect(lf.sessions).toEqual([
      { kind: "ssh", name: "a", folder: "Imported/A/B", host: "h", port: 22, username: "u" },
      { kind: "ssh", name: "b", folder: "Imported/A/B", host: "h2", port: 22, username: "u" },
    ]);
  });

  it("returns nothing for a file without bookmarks", () => {
    expect(parseSessionsIni("[Misc]\nfoo=bar\n")).toEqual({ sessions: [], skipped: {} });
  });
});

describe("planImport", () => {
  const existing: SavedSession = {
    id: "old",
    name: "web",
    folder: "Imported",
    host: "web.example.com",
    port: 2222,
    username: "deploy",
    auth: { method: "agent" },
  };
  const library = libraryReducer(emptyLibrary, { type: "saveSession", session: existing });

  it("adds new sessions with password auth and skips duplicates of saved sessions", () => {
    let n = 0;
    const plan = planImport(library, parseSessionsIni(SAMPLE), () => `id${++n}`);
    expect(plan.duplicates).toBe(1);
    expect(plan.toAdd).toEqual([
      {
        kind: "ssh",
        id: "id1",
        name: "bare",
        folder: "Imported",
        host: "bare.example.com",
        port: 22,
        username: "",
        auth: { method: "password" },
      },
      {
        kind: "telnet",
        id: "id2",
        name: "telnet box",
        folder: "Imported",
        host: "tel.example.com",
        port: 23,
      },
      {
        kind: "rdp",
        id: "id3",
        name: "desktop",
        folder: "Imported",
        host: "rdp.example.com",
        port: 3389,
        username: "admin",
        ...RDP_IMPORT_DEFAULTS,
      },
      {
        kind: "ssh",
        id: "id4",
        name: "db1",
        folder: "Imported/Prod/DB",
        host: "10.0.0.5",
        port: 22,
        username: "admin",
        auth: { method: "password" },
      },
    ]);
    expect(plan.skipped).toEqual(parseSessionsIni(SAMPLE).skipped);
  });

  it("de-duplicates repeated lines inside the same file", () => {
    const text = "[Bookmarks]\nSubRep=\na=#109#0%h%22%u%\n[Bookmarks_1]\nSubRep=\na=#109#0%h%22%u%\n";
    const plan = planImport(emptyLibrary, parseSessionsIni(text), () => "x");
    expect(plan.toAdd).toHaveLength(1);
    expect(plan.duplicates).toBe(1);
  });

  it("does not compare imported hosts against serial sessions", () => {
    const withSerial = libraryReducer(library, {
      type: "saveSession",
      session: {
        kind: "serial",
        id: "c",
        name: "web",
        folder: "Imported",
        path: "/dev/ttyUSB0",
        baud: 9600,
        dataBits: 8,
        parity: "none",
        stopBits: 1,
        flow: "none",
      },
    });
    const text = "[Bookmarks]\nweb=#109#0%web.example.com%2222%deploy%\n";
    expect(planImport(withSerial, parseSessionsIni(text), () => "x").duplicates).toBe(1);
  });

  it("skips Telnet duplicates of saved Telnet sessions only", () => {
    const withTelnet = libraryReducer(emptyLibrary, {
      type: "saveSession",
      session: { kind: "telnet", id: "t", name: "sw", folder: "Imported", host: "sw.lan", port: 23 },
    });
    const text = "[Bookmarks]\nsw=#98#1%sw.lan%23%\nsw2=#109#0%sw.lan%23%%\n";
    const plan = planImport(withTelnet, parseSessionsIni(text), () => "x");
    expect(plan.duplicates).toBe(1);
    expect(plan.toAdd.map((s) => s.kind)).toEqual(["ssh"]);
  });

  it("treats a different port or user as a different session", () => {
    const text = "[Bookmarks]\nweb=#109#0%web.example.com%22%deploy%\n";
    expect(planImport(library, parseSessionsIni(text), () => "x").toAdd).toHaveLength(1);
  });
});

/**
 * A sessions .ini file saves an RDP session as `#91#4%host%port%user%…`, then settings whose positions are not
 * confirmed (they are not imported), then `#font…#…` blocks. The user may be `DOMAIN\user`.
 */
const RDP_INI = [
  "[Bookmarks]",
  "SubRep=",
  "ImgNum=42",
  "WinSrv=#91#4%192.168.1.10%3389%CORP\\Administrator%0%0%-1%-1%0%0%0%%%%0%-1%0%%0%-1%-1%0%0%0%0%-1%0%-1%0%0%0%0%0%-1%-1%#Font%10%0%0%-1%15%236,236,236%30,30,30%180,180,192%0%-1%0%%xterm%-1%-1%_Std_Colors_0_%80%24%0%1%-1%<none>%%0%0%-1#0# #-1",
  "build box=#91#4%build.lan%3390%%0%0%-1",
  "no port=#91#4%noport.lan%%alice@corp.example.com%",
  "v6=#91#4%fe80::10%%ops%",
  "linux=#109#0%linux.lan%22%root%",
  "",
  "[Bookmarks_1]",
  "SubRep=Windows\\Servers",
  "ImgNum=41",
  "dc=#91#4%dc01.corp.lan%3389% CORP\\svc_admin %",
  "switch=#98#1%sw.lan%23%%",
  "no host=#91#4%  %3389%admin%",
  "empty domain=#91#4%h1.lan%3389%\\alice%",
  "two domains=#91#4%h2.lan%3389%CORP\\ops\\alice%",
  "at domain=#91#4%h3.lan%3389%CO@RP\\alice%",
  "big port=#91#4%h4.lan%70000%alice%",
  "word port=#91#4%h5.lan%rdp%alice%",
  "spaced host=#91#4%bad host.lan%3389%%",
  "tab host=#91#4%bad\thost.lan%3389%%",
  "",
  "[Passwords]",
  "CORP\\Administrator@192.168.1.10=SECRET_RDP_HASH",
].join("\r\n");

const rdp = (fields: Partial<SavedRdpSession> & Pick<SavedRdpSession, "name" | "folder" | "host" | "port">) => ({
  kind: "rdp",
  ...RDP_IMPORT_DEFAULTS,
  ...fields,
});

describe("parseSessionsIni: RDP sessions", () => {
  const parsed = parseSessionsIni(RDP_INI);

  it("imports host, port (3389 when blank), user and domain, with the R1 defaults for the rest", () => {
    expect(parsed.sessions).toEqual([
      rdp({ name: "WinSrv", folder: "Imported", host: "192.168.1.10", port: 3389, username: "Administrator", domain: "CORP" }),
      rdp({ name: "build box", folder: "Imported", host: "build.lan", port: 3390 }),
      rdp({ name: "no port", folder: "Imported", host: "noport.lan", port: 3389, username: "alice@corp.example.com" }),
      rdp({ name: "v6", folder: "Imported", host: "fe80::10", port: 3389, username: "ops" }),
      { kind: "ssh", name: "linux", folder: "Imported", host: "linux.lan", port: 22, username: "root" },
      rdp({
        name: "dc",
        folder: "Imported/Windows/Servers",
        host: "dc01.corp.lan",
        port: 3389,
        username: "svc_admin",
        domain: "CORP",
      }),
      { kind: "telnet", name: "switch", folder: "Imported/Windows/Servers", host: "sw.lan", port: 23 },
    ]);
  });

  it("skips RDP entries the session form would refuse, counted apart from entries without a host", () => {
    expect(parsed.skipped).toEqual({ invalid: 1, rdpInvalid: 7 });
  });

  it("imports only sessions a saved RDP session accepts, and never their passwords", () => {
    for (const session of parsed.sessions.filter((s) => s.kind === "rdp")) {
      expect(isRdpFields(session as unknown as Record<string, unknown>)).toBe(true);
    }
    expect(JSON.stringify(parsed)).not.toContain("SECRET_RDP_HASH");
  });

  it("labels the skipped RDP entries in the preview", () => {
    expect(skippedLabel("rdpInvalid")).toBe("RDP sessions with an invalid address, port or user name");
  });
});

describe("planImport: RDP sessions", () => {
  const saved: SavedRdpSession = {
    kind: "rdp",
    id: "old",
    name: "WinSrv",
    folder: "Imported",
    host: "192.168.1.10",
    port: 3389,
    username: "Administrator",
    domain: "CORP",
    ...RDP_IMPORT_DEFAULTS,
    allowNonNla: true,
  };
  const library = libraryReducer(emptyLibrary, { type: "saveSession", session: saved });

  it("adds new RDP sessions with logins without NLA off, and skips saved duplicates", () => {
    let n = 0;
    const text = [
      "[Bookmarks]",
      "WinSrv=#91#4%192.168.1.10%3389%CORP\\Administrator%",
      "other domain=#91#4%192.168.1.10%3389%LAB\\Administrator%",
      "WinSrv ssh=#109#0%192.168.1.10%3389%Administrator%",
    ].join("\n");
    const plan = planImport(library, parseSessionsIni(text), () => `id${++n}`);
    expect(plan.duplicates).toBe(1);
    expect(plan.toAdd).toEqual([
      {
        ...rdp({ name: "other domain", folder: "Imported", host: "192.168.1.10", port: 3389, username: "Administrator", domain: "LAB" }),
        id: "id1",
      },
      {
        kind: "ssh",
        id: "id2",
        name: "WinSrv ssh",
        folder: "Imported",
        host: "192.168.1.10",
        port: 3389,
        username: "Administrator",
        auth: { method: "password" },
      },
    ]);
    expect(plan.skipped).toEqual({});
  });

  it("de-duplicates repeated RDP lines and adds sessions that load back unchanged", () => {
    const text = "[Bookmarks]\nSubRep=\nw=#91#4%w.lan%%u%\n[Bookmarks_1]\nSubRep=\nw=#91#4%w.lan%3389%u%\n";
    const plan = planImport(emptyLibrary, parseSessionsIni(text), () => "x");
    expect(plan.duplicates).toBe(1);
    expect(plan.toAdd).toHaveLength(1);
    const lib = plan.toAdd.reduce((l, session) => libraryReducer(l, { type: "saveSession", session }), emptyLibrary);
    const loaded = parseLibrary(serializeLibrary(lib));
    expect(loaded.ok && loaded.library.sessions).toEqual(plan.toAdd);
  });
});

/** What an imported VNC session holds besides its address: the R1 defaults (V10, R3). */
const VNC_IMPORT_DEFAULTS = {
  mode: "embedded",
  security: "auto",
  quality: "auto",
  viewOnly: false,
  sharedSession: true,
  clipboard: true,
  scaling: "remote",
} as const;

const vnc = (fields: { name: string; folder: string; host: string; port: number }) => ({
  kind: "vnc",
  ...VNC_IMPORT_DEFAULTS,
  ...fields,
});

/** MobaXterm VNC entries (`#128#`): host, then port; the fields after them are never read. */
const VNC_INI = [
  "[Bookmarks]",
  "SubRep=",
  "lab vm=#128#5%10.0.0.5%5901%0%-1%%%%%0%0%%-1%%%-1%%",
  "no port=#128#5%desk.lan%%",
  "display=#128#5%desk.lan:2%%",
  "v6=#128#5%[fe80::1]:1%%",
  "bad host=#128#5%bad host%5900%",
  "bad port=#128#5%desk.lan%70000%",
  "nohost=#128#5%  %5900%",
  "[Bookmarks_1]",
  "SubRep=Lab",
  "pi=#128#5%pi.lan%5900%",
  "[Passwords]",
  "vnc@10.0.0.5=SECRET_VNC_HASH",
].join("\r\n");

describe("parseSessionsIni: VNC sessions (V10, R3)", () => {
  const parsed = parseSessionsIni(VNC_INI);

  it("imports host and port (5900 when blank, display N as 5900 + N), with the R1 defaults for the rest", () => {
    expect(parsed.sessions).toEqual([
      vnc({ name: "lab vm", folder: "Imported", host: "10.0.0.5", port: 5901 }),
      vnc({ name: "no port", folder: "Imported", host: "desk.lan", port: 5900 }),
      vnc({ name: "display", folder: "Imported", host: "desk.lan", port: 5902 }),
      vnc({ name: "v6", folder: "Imported", host: "fe80::1", port: 5901 }),
      vnc({ name: "pi", folder: "Imported/Lab", host: "pi.lan", port: 5900 }),
    ]);
  });

  it("skips VNC entries the session form would refuse, counted apart from entries without a host", () => {
    expect(parsed.skipped).toEqual({ invalid: 1, vncInvalid: 2 });
  });

  it("imports only sessions a saved VNC session accepts, and never their passwords", () => {
    for (const session of parsed.sessions.filter((s) => s.kind === "vnc")) {
      expect(isVncFields(session as unknown as Record<string, unknown>)).toBe(true);
    }
    expect(JSON.stringify(parsed)).not.toContain("SECRET_VNC_HASH");
  });

  it("labels the skipped VNC entries in the preview", () => {
    expect(skippedLabel("vncInvalid")).toBe("VNC sessions with an invalid address or port");
  });
});

describe("planImport: VNC sessions (V10, R3)", () => {
  const saved: SavedVncSession = {
    kind: "vnc",
    id: "old",
    name: "lab vm",
    folder: "Imported",
    host: "10.0.0.5",
    port: 5901,
    ...VNC_IMPORT_DEFAULTS,
    viewOnly: true,
  };
  const library = libraryReducer(emptyLibrary, { type: "saveSession", session: saved });

  it("adds new VNC sessions and skips saved duplicates", () => {
    let n = 0;
    const text = [
      "[Bookmarks]",
      "lab vm=#128#5%10.0.0.5%5901%",
      "lab vm 2=#128#5%10.0.0.5%5902%",
      "lab vm=#91#4%10.0.0.5%5901%",
    ].join("\n");
    const plan = planImport(library, parseSessionsIni(text), () => `id${++n}`);
    expect(plan.duplicates).toBe(1);
    expect(plan.toAdd).toEqual([
      { ...vnc({ name: "lab vm 2", folder: "Imported", host: "10.0.0.5", port: 5902 }), id: "id1" },
      expect.objectContaining({ kind: "rdp", id: "id2", name: "lab vm", host: "10.0.0.5", port: 5901 }),
    ]);
  });

  it("de-duplicates repeated VNC lines and adds sessions that load back unchanged", () => {
    const text = "[Bookmarks]\nSubRep=\nw=#128#5%w.lan%%\n[Bookmarks_1]\nSubRep=\nw=#128#5%w.lan%5900%\n";
    const plan = planImport(emptyLibrary, parseSessionsIni(text), () => "x");
    expect(plan.duplicates).toBe(1);
    expect(plan.toAdd).toHaveLength(1);
    const lib = plan.toAdd.reduce((l, session) => libraryReducer(l, { type: "saveSession", session }), emptyLibrary);
    const loaded = parseLibrary(serializeLibrary(lib));
    expect(loaded.ok && loaded.library.sessions).toEqual(plan.toAdd);
  });
});

describe("parseSessionsIni: unbracketed MobaXterm VNC hosts (V10, R3)", () => {
  const text = [
    "[Bookmarks]",
    "SubRep=",
    "v6=#128#5%fe80::1%5900%SECRETPW%0%-1%",
    "v6 blank=#128#5%2001:db8::7%%SECRETPW%",
    "lan=#128#5%host.lan%%SECRETPW%0%",
  ].join("\r\n");
  const parsed = parseSessionsIni(text);

  it("takes an IPv6 host field verbatim, never splitting it on a colon", () => {
    expect(parsed.sessions).toEqual([
      vnc({ name: "v6", folder: "Imported", host: "fe80::1", port: 5900 }),
      vnc({ name: "v6 blank", folder: "Imported", host: "2001:db8::7", port: 5900 }),
      vnc({ name: "lan", folder: "Imported", host: "host.lan", port: 5900 }),
    ]);
    expect(parsed.skipped).toEqual({});
  });

  it("never carries a password or any field after the port", () => {
    expect(JSON.stringify(parsed)).not.toContain("SECRETPW");
  });
});
