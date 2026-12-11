import { describe, expect, it } from "vitest";
import { emptyVncForm, parseVncForm, parseVncQuickConnect, vncFormFrom, type VncForm } from "./vncForm";
import { vncFields } from "./vncTarget";

/** The target quick connect opens for an address, or the error it shows instead. */
const quick = (text: string) => parseVncQuickConnect(text);

const portOf = (text: string) => {
  const parsed = quick(text);
  if (!parsed.ok) throw new Error(`${text}: ${parsed.error}`);
  return [parsed.target.host, parsed.target.port];
};

describe("the VNC address syntax (R1)", () => {
  it("opens the default port when the address names none", () => {
    expect(portOf("desk")).toEqual(["desk", 5900]);
    expect(portOf("  desk.lan  ")).toEqual(["desk.lan", 5900]);
    expect(portOf("[::1]")).toEqual(["::1", 5900]);
  });

  it("reads N below 100 in host:N as display N", () => {
    expect(portOf("desk:0")).toEqual(["desk", 5900]);
    expect(portOf("desk:1")).toEqual(["desk", 5901]);
    expect(portOf("desk:99")).toEqual(["desk", 5999]);
    expect(portOf("[::1]:2")).toEqual(["::1", 5902]);
    expect(portOf("[fe80::1%eth0]:1")).toEqual(["fe80::1%eth0", 5901]);
  });

  it("reads host::port as the port itself", () => {
    expect(portOf("desk::5901")).toEqual(["desk", 5901]);
    expect(portOf("desk::1")).toEqual(["desk", 1]);
    expect(portOf("desk::65535")).toEqual(["desk", 65535]);
    expect(portOf("[::1]::5905")).toEqual(["::1", 5905]);
  });

  it("opens the R1 defaults besides the address", () => {
    const parsed = quick("desk:1");
    expect(parsed).toEqual({
      ok: true,
      target: {
        type: "vnc",
        host: "desk",
        port: 5901,
        mode: "embedded",
        security: "auto",
        quality: "auto",
        viewOnly: false,
        sharedSession: true,
        clipboard: true,
        scaling: "remote",
      },
    });
  });

  it("refuses a display number that is not one, pointing at the raw port syntax", () => {
    expect(quick("desk:100")).toEqual({
      ok: false,
      error: "A display number must be from 0 to 99: write host::port for a raw port",
    });
    expect(quick("desk:5901")).toEqual({
      ok: false,
      error: "A display number must be from 0 to 99: write host::port for a raw port",
    });
  });

  it("refuses a port out of range, a missing one and a missing host", () => {
    const range = { ok: false, error: "Port must be a number between 1 and 65535" };
    for (const text of ["desk::0", "desk::65536", "desk::", "desk::port", "[::1]::0"]) {
      expect(quick(text), text).toEqual(range);
    }
    expect(quick("")).toEqual({ ok: false, error: "Host is required" });
    expect(quick("   ")).toEqual({ ok: false, error: "Host is required" });
    expect(quick(":1")).toEqual({ ok: false, error: "Host is required" });
    expect(quick("[::1]:")).toEqual({
      ok: false,
      error: "Write the address as host, host:display, host::port or [IPv6]:display",
    });
  });

  it("refuses a malformed address, never reading it as a host", () => {
    const invalid = { ok: false, error: "Write the address as host, host:display, host::port or [IPv6]:display" };
    for (const text of [
      "my host",
      "desk:",
      "desk:abc",
      "desk:1:2",
      "fe80::1:2",
      "desk::5901::2",
      "[desk]:1",
      "[::1",
      "::1]",
      "[::1]x",
      "[fe80::1%]:1",
      "desk/x",
      "user@desk",
    ]) {
      expect(quick(text), text).toEqual(invalid);
    }
  });
});

describe("the VNC session form (R1)", () => {
  const form = (over: Partial<VncForm> = {}): VncForm => ({ ...emptyVncForm, host: "desk", ...over });

  it("starts empty with the R1 defaults", () => {
    expect(emptyVncForm).toEqual({
      host: "",
      port: "",
      username: "",
      mode: "embedded",
      security: "auto",
      tunnelVia: "",
      quality: "auto",
      viewOnly: false,
      sharedSession: true,
      clipboard: true,
      scaling: "remote",
    });
  });

  it("keeps the port blank when it is the default one, and fills the address's port otherwise", () => {
    expect(vncFormFrom(vncFields({ host: "desk" }))).toEqual({ ...emptyVncForm, host: "desk" });
    expect(vncFormFrom(vncFields({ host: "desk", port: 5901 })).port).toBe("5901");
  });

  it("round-trips the fields of a saved session", () => {
    const fields = vncFields({
      host: "desk.lan",
      port: 5902,
      username: "ana",
      mode: "native",
      security: "ssh-tunnel",
      tunnelVia: "s1",
      quality: "broadband",
      viewOnly: true,
      sharedSession: false,
      clipboard: false,
      scaling: "fit",
    });
    const back = parseVncForm(vncFormFrom(fields));
    expect(back).toEqual({ ok: true, fields });
  });

  it("reads a whole address typed in the host field, whose port the port field overrides", () => {
    const parsed = parseVncForm(form({ host: "desk:1" }));
    expect(parsed.ok && parsed.fields).toMatchObject({ host: "desk", port: 5901 });
    const overridden = parseVncForm(form({ host: "desk:1", port: "6000" }));
    expect(overridden.ok && overridden.fields).toMatchObject({ host: "desk", port: 6000 });
    const bracketed = parseVncForm(form({ host: "[fe80::1%eth0]:1" }));
    expect(bracketed.ok && bracketed.fields).toMatchObject({ host: "fe80::1%eth0", port: 5901 });
  });

  it("keeps the port field a raw port, never a display number", () => {
    expect(parseVncForm(form({ port: "5901" }))).toEqual({
      ok: true,
      fields: vncFields({ host: "desk", port: 5901 }),
    });
    expect(parseVncForm(form({ port: "0" }))).toEqual({ ok: false, error: "Port must be a number between 1 and 65535" });
    expect(parseVncForm(form({ port: "70000" }))).toEqual({
      ok: false,
      error: "Port must be a number between 1 and 65535",
    });
  });

  it("needs a host", () => {
    expect(parseVncForm(form({ host: "" }))).toEqual({ ok: false, error: "Host is required" });
    expect(parseVncForm(form({ host: "   " }))).toEqual({ ok: false, error: "Host is required" });
  });

  it("needs a saved SSH session for the tunnel, and keeps one only through a tunnel", () => {
    const missing = { ok: false, error: "Choose the saved SSH session the tunnel goes through" };
    expect(parseVncForm(form({ security: "ssh-tunnel" }))).toEqual(missing);
    expect(parseVncForm(form({ security: "ssh-tunnel", tunnelVia: "s1" })).ok).toBe(true);
    const untunnelled = parseVncForm(form({ security: "auto", tunnelVia: "s1" }));
    expect(untunnelled.ok && untunnelled.fields).not.toHaveProperty("tunnelVia");
  });

  it("refuses control characters with their own message", () => {
    expect(parseVncForm(form({ username: "a\tb" }))).toEqual({
      ok: false,
      error: "The fields cannot contain control characters such as tabs or line breaks",
    });
    expect(parseVncQuickConnect("desk\u0000")).toEqual({
      ok: false,
      error: "The fields cannot contain control characters such as tabs or line breaks",
    });
  });

  it("saves nothing when a setting holds a value this version cannot write", () => {
    const stale = { ...form(), security: "vencrypt" } as unknown as VncForm;
    expect(parseVncForm(stale)).toEqual({ ok: false, error: "A setting holds a value this version cannot save" });
  });

  it("keeps a username the address does not carry", () => {
    const parsed = parseVncForm(form({ username: " ana " }));
    expect(parsed.ok && parsed.fields).toMatchObject({ username: "ana" });
    expect(quick("desk").ok && (quick("desk") as { target: object }).target).not.toHaveProperty("username");
  });
});
