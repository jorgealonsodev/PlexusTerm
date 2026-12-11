import { describe, expect, it } from "vitest";
import { isRemoteDesktop, ENUM_TOKEN } from "../rdp/rdpTarget";
import { VNC_DEFAULT_PORT, type SessionTarget } from "../sessions/types";
import {
  checkVncFields,
  isVncFields,
  isVncSession,
  VNC_DEFAULTS,
  VNC_ENUMS,
  vncFields,
} from "./vncTarget";

/** A VNC entry with every field present, as a session saved by this version is written. */
const valid = { host: "desk.lan", port: VNC_DEFAULT_PORT };

describe("the VNC session model (R1)", () => {
  it("fills in every default of a session saved with only a host", () => {
    expect(vncFields({ host: "  desk.lan  " })).toEqual({
      host: "desk.lan",
      port: VNC_DEFAULT_PORT,
      mode: "embedded",
      security: "auto",
      quality: "auto",
      viewOnly: false,
      sharedSession: true,
      clipboard: true,
      scaling: "remote",
    });
  });

  it("keeps the values it is given and leaves blank text out", () => {
    const fields = vncFields({
      host: "desk",
      port: 5901,
      username: "  ana  ",
      mode: "native",
      security: "ssh-tunnel",
      tunnelVia: " s1 ",
      quality: "low",
      viewOnly: true,
      sharedSession: false,
      clipboard: false,
      scaling: "none",
    });
    expect(fields).toEqual({
      host: "desk",
      port: 5901,
      username: "ana",
      mode: "native",
      security: "ssh-tunnel",
      tunnelVia: "s1",
      quality: "low",
      viewOnly: true,
      sharedSession: false,
      clipboard: false,
      scaling: "none",
    });
    expect(vncFields({ host: "desk", username: "   " })).not.toHaveProperty("username");
  });

  it("keeps a tunnel only while the session goes through one", () => {
    expect(vncFields({ host: "desk", security: "auto", tunnelVia: "s1" })).not.toHaveProperty("tunnelVia");
    expect(vncFields({ host: "desk", security: "ssh-tunnel", tunnelVia: "" })).not.toHaveProperty("tunnelVia");
    expect(vncFields({ host: "desk", security: "ssh-tunnel", tunnelVia: "s1" })).toMatchObject({ tunnelVia: "s1" });
  });

  it("names the defaults it declares", () => {
    expect(VNC_DEFAULTS).toEqual({
      port: 5900,
      mode: "embedded",
      security: "auto",
      quality: "auto",
      viewOnly: false,
      sharedSession: true,
      clipboard: true,
      scaling: "remote",
    });
  });
});

describe("reading VNC fields from a file (R3a)", () => {
  it("takes a host with any field absent, which keeps its default", () => {
    expect(checkVncFields(valid)).toBe("valid");
    expect(isVncFields({ host: "desk" })).toBe(true);
    expect(
      isVncFields({
        ...valid,
        username: "ana",
        security: "ssh-tunnel",
        tunnelVia: "s1",
        viewOnly: true,
        sharedSession: false,
        scaling: "fit",
      }),
    ).toBe(true);
  });

  it("refuses a malformed field, so the file is not silently accepted", () => {
    for (const entry of [
      {},
      { host: "" },
      { host: "   " },
      { host: 3 },
      { host: "desk", port: 0 },
      { host: "desk", port: 70000 },
      { host: "desk", port: "5900" },
      { host: "desk", username: 3 },
      { host: "desk", tunnelVia: 3 },
      { host: "desk", viewOnly: "yes" },
      { host: "desk", clipboard: 1 },
      { host: "desk", sharedSession: null },
      { host: "desk", mode: "Embedded" },
      { host: "desk", security: "auto " },
      { host: "desk", quality: "Auto" },
      { host: "desk", scaling: "1:1" },
      { host: "desk\n", port: 5900 },
    ]) {
      expect(checkVncFields(entry), JSON.stringify(entry)).toBe("invalid");
    }
  });

  it("reads a setting value a newer version added as newer, never as damage", () => {
    expect(checkVncFields({ ...valid, security: "vencrypt" })).toBe("newer");
    expect(checkVncFields({ ...valid, quality: "satellite" })).toBe("newer");
    expect(checkVncFields({ ...valid, scaling: "integer" })).toBe("newer");
    expect(checkVncFields({ ...valid, mode: "remoteApp" })).toBe("newer");
  });

  it("spells every enumerated value as an ENUM_TOKEN, so a newer version can add one", () => {
    for (const [field, values] of VNC_ENUMS) {
      expect(values.length, String(field)).toBeGreaterThan(0);
      for (const value of values) expect(value, `${String(field)}: ${value}`).toMatch(ENUM_TOKEN);
      expect(values, String(field)).toContain(VNC_DEFAULTS[field as keyof typeof VNC_DEFAULTS]);
    }
    expect(VNC_ENUMS.map(([field]) => field)).toEqual(["mode", "security", "quality", "scaling"]);
    expect(Object.keys(VNC_DEFAULTS).sort()).toEqual(
      expect.arrayContaining(["port", "mode", "security", "quality", "viewOnly", "sharedSession", "clipboard", "scaling"]),
    );
  });
});

describe("remote desktop predicates (R2)", () => {
  it("tells a VNC target from the other kinds", () => {
    const target: SessionTarget = { type: "vnc", ...vncFields({ host: "desk" }) };
    expect(isVncSession(target)).toBe(true);
    expect(isVncSession({ type: "telnet", host: "h", port: 23 })).toBe(false);
  });

  it("counts both remote desktop kinds as one, and no terminal as one", () => {
    expect(isRemoteDesktop({ type: "vnc", ...vncFields({ host: "desk" }) })).toBe(true);
    expect(isRemoteDesktop({ type: "rdp", host: "win", port: 3389, adminSession: false, resolution: "fit", scale: 100, mode: "embedded", performance: "auto", clipboard: true, audio: false, allowNonNla: false })).toBe(true);
    for (const other of [
      { type: "telnet", host: "h", port: 23 },
      { type: "serial", path: "/dev/ttyS0", baud: 9600, dataBits: 8, parity: "none", stopBits: 1, flow: "none" },
      { type: "local" },
    ] satisfies SessionTarget[]) {
      expect(isRemoteDesktop(other), other.type).toBe(false);
    }
  });
});
