/**
 * The RDP form and quick connect follow the native launcher's rules (L24; src-tauri/src/rdp/native.rs
 * `NativeTarget::validate`): a host of [A-Za-z0-9._-] not starting with `-` or `.` (or an IPv6
 * address), at most 253 characters for the host and 256 for the other texts, a gateway written as
 * `host[:port]`, and no comma in the gateway user name. These are form rules only: a session saved
 * before them still loads, opens and syncs.
 */
import { describe, expect, it } from "vitest";
import { defaultSerialForm } from "../serial/serialSettings";
import { parseLibrary, serializeLibrary, toTarget, type SavedRdpSession } from "../sessions/library";
import { parseSessionForm, type SessionForm } from "../sessions/sessionForm";
import { emptyRdpForm, parseRdpQuickConnect, type RdpForm } from "./rdpForm";
import { emptyVncForm } from "../vnc/vncForm";
import { checkRdpFields } from "./rdpTarget";

const HOST_INVALID =
  "The host can only contain letters, digits, dots, hyphens and underscores, and cannot start with a dot or hyphen (or be an IPv6 address)";
const TOO_LONG =
  "The host can have at most 253 characters, and the user name, domain, gateway and gateway user name at most 256 each";
const GATEWAY_INVALID = "Write the gateway as host[:port], with a port from 1 to 65535 (an IPv6 address with a port in brackets)";
const GATEWAY_USER_COMMA = "The gateway user name cannot contain a comma";

const sessionForm = (rdp: Partial<RdpForm>): SessionForm => ({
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
});

const formError = (rdp: Partial<RdpForm>) => {
  const result = parseSessionForm(sessionForm(rdp), "r1");
  return result.ok ? null : result.error;
};

describe("the RDP host follows the launcher's host rule (L24)", () => {
  const refused = ["wïn", "münchen.example", "win$", "win/box", "win,box", "-win", ".win", "win*", "wín.corp"];
  for (const host of refused) {
    it(`refuses ${JSON.stringify(host)} in the form and in quick connect`, () => {
      expect(formError({ host })).toBe(HOST_INVALID);
      expect(parseRdpQuickConnect(host)).toEqual({ ok: false, error: HOST_INVALID });
      expect(parseRdpQuickConnect(`admin@${host}:3390`)).toEqual({ ok: false, error: HOST_INVALID });
    });
  }

  const accepted = ["win", "win-01.corp_lab.local", "10.0.0.7", "_srv", "9win", "win.", "WIN-BOX", "fe80::1"];
  for (const host of accepted) {
    it(`accepts ${JSON.stringify(host)}`, () => {
      expect(formError({ host })).toBeNull();
      expect(parseRdpQuickConnect(host).ok).toBe(true);
    });
  }

  it("accepts a host of 253 characters and refuses one of 254", () => {
    const host = (n: number) => "a".repeat(n);
    expect(formError({ host: host(253) })).toBeNull();
    expect(formError({ host: host(254) })).toBe(TOO_LONG);
    expect(parseRdpQuickConnect(host(254))).toEqual({ ok: false, error: TOO_LONG });
  });
});

describe("RDP texts are at most 256 characters, as the launcher takes them (L24)", () => {
  for (const field of ["username", "domain", "gatewayUser"] as const) {
    it(`accepts a ${field} of 256 characters and refuses one of 257`, () => {
      const extra = field === "domain" ? { username: "admin" } : {};
      expect(formError({ host: "win", ...extra, [field]: "u".repeat(256) })).toBeNull();
      expect(formError({ host: "win", ...extra, [field]: "u".repeat(257) })).toBe(TOO_LONG);
    });
  }

  it("counts characters, not UTF-16 units: 256 emoji are accepted", () => {
    expect(formError({ host: "win", username: "😀".repeat(256) })).toBeNull();
    expect(formError({ host: "win", username: "😀".repeat(257) })).toBe(TOO_LONG);
  });

  it("refuses a gateway of 257 characters", () => {
    expect(formError({ host: "win", gateway: "g".repeat(250) + ".corp.x" })).toBe(TOO_LONG);
  });

  it("refuses an overlong user name typed in quick connect", () => {
    expect(parseRdpQuickConnect(`${"u".repeat(257)}@win`)).toEqual({ ok: false, error: TOO_LONG });
    expect(parseRdpQuickConnect(`${"u".repeat(256)}@win`).ok).toBe(true);
  });
});

describe("the RD Gateway is host[:port] as the launcher reads it (L24)", () => {
  const accepted = ["gw.corp.local", "gw.corp.local:443", "10.0.0.1:8443", "[2001:db8::1]:443", "[2001:db8::1]", "2001:db8::443"];
  for (const gateway of accepted) {
    it(`accepts ${JSON.stringify(gateway)}`, () => {
      expect(formError({ host: "win", gateway })).toBeNull();
    });
  }
  const refused = ["gw corp", "gw:0", "gw:65536", "gw:abc", "gw:", "[gw]:443", "[2001:db8::1]443", "-gw", "gw$", "gw:443:1"];
  for (const gateway of refused) {
    it(`refuses ${JSON.stringify(gateway)}`, () => {
      expect(formError({ host: "win", gateway })).toBe(GATEWAY_INVALID);
    });
  }
});

describe("the RD Gateway table of the T5 UI verifier (L31), as the launcher's parse_gateway reads it", () => {
  it.each(["::1", "1:2:3:4:5:6:7::", "[::1]:443", "2001:db8::443", "gw:0005", "gw:65535"])("accepts %j", (gateway) => {
    expect(formError({ host: "win", gateway })).toBeNull();
  });
  it.each([
    "[::1]:",
    "[::1]x",
    "[gw]:443",
    "[]:443",
    "gw:0",
    "gw:65536",
    "gw:",
    "gw:-1",
    "gw: 443",
    "gw:443:1",
    ":443",
    "::ffff:01.2.3.4",
    "fe80::1%eth0",
    "1:2:3:4:5:6:7:1.2.3.4",
  ])("refuses %j", (gateway) => {
    expect(formError({ host: "win", gateway })).toBe(GATEWAY_INVALID);
  });
});

describe("the gateway user name has no comma (L24: FreeRDP separates /gateway: options with commas)", () => {
  it("refuses a comma and accepts the same name without it", () => {
    expect(formError({ host: "win", gateway: "gw", gatewayUser: "CORP\\a,b" })).toBe(GATEWAY_USER_COMMA);
    expect(formError({ host: "win", gateway: "gw", gatewayUser: "CORP\\ab" })).toBeNull();
  });
});

describe("sessions saved before the launcher rules stay readable (form-only rules)", () => {
  const old: SavedRdpSession = {
    kind: "rdp",
    id: "old",
    name: "old box",
    folder: "",
    host: "münchen.example",
    port: 3389,
    username: "u".repeat(300),
    domain: "D".repeat(300),
    adminSession: false,
    resolution: "fit",
    mode: "native",
    performance: "auto",
    clipboard: true,
    audio: false,
    allowNonNla: false,
    gateway: "gw corp:99999",
    gatewayUser: "a,b",
  };

  it("loads, saves and opens such a session unchanged", () => {
    expect(checkRdpFields(old as unknown as Record<string, unknown>)).toBe("valid");
    const json = JSON.stringify({ version: 1, folders: [], sessions: [old] });
    const parsed = parseLibrary(json);
    expect(parsed).toEqual({ ok: true, library: { version: 1, folders: [], sessions: [old] } });
    if (!parsed.ok) return;
    expect(parseLibrary(serializeLibrary(parsed.library))).toEqual(parsed);
    expect(toTarget(old)).toMatchObject({ type: "rdp", host: "münchen.example", gatewayUser: "a,b", mode: "native" });
  });
});
