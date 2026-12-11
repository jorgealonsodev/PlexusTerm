/**
 * The RDP session form and quick connect address (R1, R3, R3b): what each documented address form
 * reads as, the exact errors, and the exact saved session, through `parseRdpQuickConnect`,
 * `parseSessionForm` and `formFromSession`.
 */
import { describe, expect, it } from "vitest";
import { defaultSerialForm } from "../serial/serialSettings";
import type { SavedRdpSession } from "../sessions/library";
import { formFromSession, parseSessionForm, type SessionForm } from "../sessions/sessionForm";
import { emptyRdpForm, parseRdpQuickConnect, type RdpForm } from "./rdpForm";
import { emptyVncForm } from "../vnc/vncForm";
import { checkRdpFields } from "./rdpTarget";

const HOST_REQUIRED = "Host is required";
const PORT_RANGE = "Port must be a number between 1 and 65535";
const ADDRESS = "Write the address as [DOMAIN\\]user@host[:port]";
const CONTROL = "The fields cannot contain control characters such as tabs or line breaks";
const SIZE = "Width and height must be whole numbers from 200 to 8192";
const USER_BACKSLASH = "The user name cannot contain \\: write the domain in the Domain field";
const DOMAIN_INVALID = "The domain cannot contain \\ or @";
const INVALID_VALUE = "A setting holds a value this version cannot save";

/** The R1 defaults of a target opened by quick connect (jsdom/node: a pixel ratio of 1, so 100 %). */
const targetDefaults = {
  type: "rdp",
  adminSession: false,
  resolution: "fit",
  scale: 100,
  mode: "embedded",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: false,
};

describe("quick connect RDP address: [DOMAIN\\]user@host[:port] (R3b)", () => {
  const cases: [string, Record<string, unknown>][] = [
    ["win.example.com", { host: "win.example.com", port: 3389 }],
    ["  10.0.0.7  ", { host: "10.0.0.7", port: 3389 }],
    ["win:3390", { host: "win", port: 3390 }],
    ["admin@win", { host: "win", port: 3389, username: "admin" }],
    ["admin@win:65535", { host: "win", port: 65535, username: "admin" }],
    ["CORP\\admin@win", { host: "win", port: 3389, username: "admin", domain: "CORP" }],
    ["CORP\\admin@win.corp.local:3390", { host: "win.corp.local", port: 3390, username: "admin", domain: "CORP" }],
    ["user@corp.com@win", { host: "win", port: 3389, username: "user@corp.com" }],
    ["[::1]", { host: "::1", port: 3389 }],
    ["[fe80::1]:3390", { host: "fe80::1", port: 3390 }],
    ["fe80::1", { host: "fe80::1", port: 3389 }],
    ["CORP\\admin@[2001:db8::5]:4000", { host: "2001:db8::5", port: 4000, username: "admin", domain: "CORP" }],
    ["admin@2001:db8::5", { host: "2001:db8::5", port: 3389, username: "admin" }],
    // The documented forms (T3 verifier).
    ["win", { host: "win", port: 3389 }],
    ["[2001:db8::5]:3390", { host: "2001:db8::5", port: 3390 }],
    ["user@corp.com@host", { host: "host", port: 3389, username: "user@corp.com" }],
    // Well-formed hosts the stricter host check keeps (R3-001).
    ["::1", { host: "::1", port: 3389 }],
    ["::ffff:10.0.0.1", { host: "::ffff:10.0.0.1", port: 3389 }],
    ["1:2:3:4:5:6:7:8", { host: "1:2:3:4:5:6:7:8", port: 3389 }],
    ["[1:2:3:4:5:6:7::]:3390", { host: "1:2:3:4:5:6:7::", port: 3390 }],
    ["win-01.corp_lab.local", { host: "win-01.corp_lab.local", port: 3389 }],
    ["  win :3390 ", { host: "win", port: 3390 }],
  ];
  for (const [text, address] of cases) {
    it(`reads ${JSON.stringify(text)}`, () => {
      expect(parseRdpQuickConnect(text)).toEqual({ ok: true, target: { ...targetDefaults, ...address } });
    });
  }

  const errors: [string, string][] = [
    ["", HOST_REQUIRED],
    ["   ", HOST_REQUIRED],
    ["admin@", HOST_REQUIRED],
    ["[]:3390", HOST_REQUIRED],
    ["win:0", PORT_RANGE],
    ["win:65536", PORT_RANGE],
    ["win:abc", PORT_RANGE],
    ["win:", PORT_RANGE],
    ["win:-1", PORT_RANGE],
    ["[::1]:x", PORT_RANGE],
    ["@win", ADDRESS],
    ["CORP\\@win", ADDRESS],
    ["\\admin@win", ADDRESS],
    ["CORP\\win", ADDRESS],
    ["A\\B\\admin@win", ADDRESS],
    ["[::1", ADDRESS],
    ["[::1]3390", ADDRESS],
    ["win\tbox", CONTROL],
    ["ad\u0007min@win", CONTROL],
    ["CORP\\ad\nmin@win", CONTROL],
    // Exact errors the T3 verifier pinned.
    ["[fe80::1", ADDRESS],
    ["win: 3390", PORT_RANGE],
    ["[ ]:3390", HOST_REQUIRED],
    // Malformed hosts (R3-001): whitespace, stray brackets, colons that are no IPv6 address.
    ["win:33:90", ADDRESS],
    ["my host", ADDRESS],
    ["my host:3390", ADDRESS],
    ["admin@my host", ADDRESS],
    ["win box", ADDRESS],
    ["fe80::1]:3390", ADDRESS],
    ["win]", ADDRESS],
    ["w[in", ADDRESS],
    ["[win]", ADDRESS],
    ["[win]:3390", ADDRESS],
    ["[fe80::1]]", ADDRESS],
    ["[[fe80::1]", ADDRESS],
    ["[fe80:: 1]", ADDRESS],
    ["1:2:3:4:5:6:7:8:9", ADDRESS],
    ["1::2::3", ADDRESS],
    ["gggg::1", ADDRESS],
    ["12345::1", ADDRESS],
    [":::1", ADDRESS],
    ["fe80::1%eth0", ADDRESS],
    ["::ffff:10.0.0.256", ADDRESS],
    // A domain that the native client would refuse (R3-002 and native.rs): no @ in it.
    ["CO@RP\\admin@win", ADDRESS],
  ];
  for (const [text, error] of errors) {
    it(`refuses ${JSON.stringify(text)}: ${error}`, () => {
      expect(parseRdpQuickConnect(text)).toEqual({ ok: false, error });
    });
  }
});

const sessionForm = (rdp: Partial<RdpForm>, overrides: Partial<SessionForm> = {}): SessionForm => ({
  name: "",
  folder: "",
  host: "",
  port: "",
  username: "",
  method: "password",
  password: "",
  keyPath: "",
  passphrase: "",
  forwardAgent: false,
  tmux: false,
  tmuxSession: "plexus",
  proxyCommand: "",
  kind: "rdp",
  serial: defaultSerialForm,
  telnet: { host: "", port: "" },
  mosh: { sshSessionId: "", serverCommand: "" },
  local: { program: "", args: "", cwd: "" },
  rdp: { ...emptyRdpForm, ...rdp },
  vnc: emptyVncForm,
  ...overrides,
});

/** The fields an RDP session saved with only a host has (R1 AC). */
const savedDefaults = {
  port: 3389,
  adminSession: false,
  resolution: "fit",
  mode: "embedded",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: false,
};

describe("the RDP session form (R1, R3)", () => {
  it("saves a session with only a host with exactly the R1 defaults, named after its address", () => {
    expect(parseSessionForm(sessionForm({ host: " win.example.com " }), "r1")).toEqual({
      ok: true,
      session: { kind: "rdp", id: "r1", name: "win.example.com", folder: "", host: "win.example.com", ...savedDefaults },
    });
  });

  it("reads the address syntax in the host field; the port, user and domain fields win over it", () => {
    expect(parseSessionForm(sessionForm({ host: "CORP\\admin@[fe80::1]:3390" }), "r1")).toEqual({
      ok: true,
      session: {
        kind: "rdp",
        id: "r1",
        name: "CORP\\admin@[fe80::1]:3390",
        folder: "",
        host: "fe80::1",
        ...savedDefaults,
        port: 3390,
        username: "admin",
        domain: "CORP",
      },
    });
    const explicit = sessionForm({ host: "CORP\\admin@win:3390", port: "4000", username: "bob", domain: "LAB" });
    expect(parseSessionForm(explicit, "r1")).toMatchObject({
      ok: true,
      session: { host: "win", port: 4000, username: "bob", domain: "LAB", name: "LAB\\bob@win:4000" },
    });
  });

  it("saves every field the form shows, in the library's order, and no blank text", () => {
    const filled = sessionForm(
      {
        host: "win",
        port: "3390",
        username: " admin ",
        domain: " CORP ",
        adminSession: true,
        resolution: "fixed",
        width: "1920",
        height: "1080",
        scale: "150",
        performance: "lan",
        clipboard: false,
        allowNonNla: true,
        gateway: " gw.example.com ",
        gatewayUser: "  ",
      },
      { name: " Build box ", folder: " Lab / Windows " },
    );
    const parsed = parseSessionForm(filled, "r2");
    expect(parsed).toEqual({
      ok: true,
      session: {
        kind: "rdp",
        id: "r2",
        name: "Build box",
        folder: "Lab/Windows",
        host: "win",
        port: 3390,
        username: "admin",
        domain: "CORP",
        adminSession: true,
        resolution: { width: 1920, height: 1080 },
        scale: 150,
        mode: "embedded",
        performance: "lan",
        clipboard: false,
        audio: false,
        allowNonNla: true,
        gateway: "gw.example.com",
      },
    });
    expect(JSON.stringify(parsed.ok && parsed.session)).toBe(
      '{"kind":"rdp","id":"r2","name":"Build box","folder":"Lab/Windows","host":"win","port":3390,"username":"admin",' +
        '"domain":"CORP","adminSession":true,"resolution":{"width":1920,"height":1080},"scale":150,"mode":"embedded",' +
        '"performance":"lan","clipboard":false,"audio":false,"allowNonNla":true,"gateway":"gw.example.com"}',
    );
  });

  it("refuses what checkRdpFields refuses, with the exact error, and nothing it accepts", () => {
    const refused: [Partial<RdpForm>, string][] = [
      [{ host: "" }, HOST_REQUIRED],
      [{ host: "win", port: "0" }, PORT_RANGE],
      [{ host: "win", port: "65536" }, PORT_RANGE],
      [{ host: "win", port: "33 89" }, PORT_RANGE],
      [{ host: "@win" }, ADDRESS],
      [{ host: "win", resolution: "fixed", width: "199", height: "1080" }, SIZE],
      [{ host: "win", resolution: "fixed", width: "1920", height: "8193" }, SIZE],
      [{ host: "win", resolution: "fixed", width: "1920.5", height: "1080" }, SIZE],
      [{ host: "win", resolution: "fixed", width: "", height: "1080" }, SIZE],
      [{ host: "win", username: "ad\tmin" }, CONTROL],
      [{ host: "win", domain: "CO\nRP" }, CONTROL],
      [{ host: "win", gateway: "gw\u0085" }, CONTROL],
      [{ host: "win", gatewayUser: "u\u007f" }, CONTROL],
      // A domain needs a user name (R3-002), from the Domain field or the address.
      [{ host: "win", domain: "CORP" }, ADDRESS],
      [{ host: "CORP\\@win" }, ADDRESS],
      [{ host: "CORP\\win" }, ADDRESS],
      // Malformed hosts (R3-001).
      [{ host: "win:33:90" }, ADDRESS],
      [{ host: "my host" }, ADDRESS],
      [{ host: "fe80::1]:3390" }, ADDRESS],
      [{ host: "[fe80::1" }, ADDRESS],
      [{ host: "[ ]:3390" }, HOST_REQUIRED],
      [{ host: "admin@" }, HOST_REQUIRED],
      [{ host: "win:" }, PORT_RANGE],
      [{ host: "win: 3390" }, PORT_RANGE],
      // The user name and domain the native client accepts (native.rs NativeTarget::validate).
      [{ host: "win", username: "CORP\\admin" }, USER_BACKSLASH],
      [{ host: "win", username: "\\admin", domain: "CORP" }, USER_BACKSLASH],
      [{ host: "win", username: "admin", domain: "CO\\RP" }, DOMAIN_INVALID],
      [{ host: "win", username: "admin", domain: "corp@lab" }, DOMAIN_INVALID],
    ];
    for (const [rdp, error] of refused) {
      expect(parseSessionForm(sessionForm(rdp), "r1"), JSON.stringify(rdp)).toEqual({ ok: false, error });
    }
    for (const size of ["200", "8192"]) {
      const parsed = parseSessionForm(sessionForm({ host: "win", resolution: "fixed", width: size, height: size }), "r1");
      expect(parsed.ok && parsed.session, size).toMatchObject({ resolution: { width: Number(size), height: Number(size) } });
      expect(parsed.ok && checkRdpFields(parsed.session as unknown as Record<string, unknown>)).toBe("valid");
    }
  });

  it("keeps a domain from the address when the user name comes from the Username field, and a UPN with @", () => {
    expect(parseSessionForm(sessionForm({ host: "CORP\\admin@win", username: "bob" }), "r1")).toMatchObject({
      ok: true,
      session: { host: "win", username: "bob", domain: "CORP" },
    });
    expect(parseSessionForm(sessionForm({ host: "win", username: "user@corp.com" }), "r1")).toMatchObject({
      ok: true,
      session: { host: "win", username: "user@corp.com" },
    });
  });

  it("refuses, with the invalid-value error and not the control-character one, a setting this version would hide", () => {
    for (const rdp of [
      { host: "win", mode: "remoteApp" },
      { host: "win", performance: "wan" },
    ] as unknown as Partial<RdpForm>[]) {
      expect(parseSessionForm(sessionForm(rdp), "r1"), JSON.stringify(rdp)).toEqual({ ok: false, error: INVALID_VALUE });
    }
    const malformed = { host: "win", performance: "Wan" } as unknown as Partial<RdpForm>;
    expect(parseSessionForm(sessionForm(malformed), "r1")).toEqual({ ok: false, error: INVALID_VALUE });
    const both = { host: "win", performance: "wan", gateway: "g\tw" } as unknown as Partial<RdpForm>;
    expect(parseSessionForm(sessionForm(both), "r1")).toEqual({ ok: false, error: CONTROL });
  });

  it("fills the form back from a saved session and saves it unchanged, settings it does not show included", () => {
    const saved: SavedRdpSession = {
      kind: "rdp",
      id: "r3",
      name: "console",
      folder: "Lab",
      host: "2001:db8::5",
      port: 3390,
      username: "admin",
      domain: "CORP",
      adminSession: true,
      resolution: { width: 1280, height: 800 },
      scale: 125,
      mode: "native",
      performance: "low",
      clipboard: false,
      audio: true,
      allowNonNla: false,
      gateway: "gw",
      gatewayUser: "CORP\\gwuser",
    };
    const form = formFromSession(saved);
    expect(form.kind).toBe("rdp");
    expect(form.rdp).toEqual({
      host: "2001:db8::5",
      port: "3390",
      username: "admin",
      domain: "CORP",
      adminSession: true,
      resolution: "fixed",
      width: "1280",
      height: "800",
      scale: "125",
      mode: "native",
      performance: "low",
      clipboard: false,
      audio: true,
      allowNonNla: false,
      gateway: "gw",
      gatewayUser: "CORP\\gwuser",
    });
    expect(parseSessionForm(form, "r3")).toEqual({ ok: true, session: saved });
  });

  it("keeps a name made from the address empty, so it follows a changed host", () => {
    const parsed = parseSessionForm(sessionForm({ host: "admin@win" }), "r4");
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.session.name).toBe("admin@win");
    const form = formFromSession(parsed.session);
    expect(form.name).toBe("");
    expect(form.rdp).toMatchObject({ host: "win", port: "", username: "admin", scale: "", resolution: "fit" });
    expect(parseSessionForm({ ...form, rdp: { ...form.rdp, host: "win2" } }, "r4")).toMatchObject({
      ok: true,
      session: { name: "admin@win2", host: "win2" },
    });
  });

  it("still refuses to read a session of a kind it has no form for as SSH", () => {
    const spice = { kind: "spice", id: "v", name: "v", folder: "", host: "h" } as unknown as Parameters<typeof formFromSession>[0];
    expect(() => formFromSession(spice)).toThrow("no edit form for spice sessions");
  });
});
