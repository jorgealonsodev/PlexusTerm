/**
 * The VNC session form and the quick connect address (R1, R3): the TigerVNC address syntax
 * `host`, `host:N` (display N, port 5900 + N), `host::port` and the bracketed IPv6 forms, read into
 * VNC fields that `checkVncFields` accepts, with the error to show otherwise.
 */
import { t } from "../../i18n/i18n";
import type { VncTarget } from "../sessions/types";
import { hasControlCharacter } from "../rdp/rdpTarget";
import { isIpv6 } from "../rdp/rdpForm";
import {
  checkVncFields,
  VNC_DEFAULT_PORT,
  VNC_DEFAULTS,
  vncFields,
  type VncFields,
  type VncMode,
  type VncQuality,
  type VncScaling,
  type VncSecurity,
} from "./vncTarget";

/** The highest display number: `host:N` is a display only below it (R1). */
export const VNC_MAX_DISPLAY = 99;

/** The longest host (a DNS name) a VNC address may hold. */
const MAX_HOST = 253;
/** A host name or IPv4 address: a letter, digit or underscore, then names' characters. */
const HOST_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
/** The zone of a link-local IPv6 literal (`fe80::1%eth0`), as an interface name or a scope id. */
const ZONE = /^[A-Za-z0-9_.-]{1,32}$/;

type Parsed<T> = ({ ok: true } & T) | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const addressInvalid = () => fail(t("vnc.form.addressInvalid"));

/**
 * Whether `text` is an IPv6 address as a VNC address may hold one: RDP's rule (rdpForm.ts `isIpv6`),
 * plus the zone a link-local address carries (`[fe80::1%eth0]`, R1).
 */
function isVncIpv6(text: string): boolean {
  const percent = text.indexOf("%");
  if (percent === -1) return isIpv6(text);
  return isIpv6(text.slice(0, percent)) && ZONE.test(text.slice(percent + 1));
}

/**
 * The version of `text` with only a plain host name, or null when it is not one: no whitespace, no
 * bracket, no `@` or `/`, at most 253 characters. An IPv6 address never passes: R1 writes IPv6
 * literals in brackets, so a bare one is a typo, not a host.
 */
function plainHost(text: string): string | null {
  const host = text.trim();
  if (!host || [...host].length > MAX_HOST || !HOST_NAME.test(host)) return null;
  return host;
}

/** The port a `host::port` names, or the error to show. */
function rawPort(text: string): Parsed<{ port: number }> {
  if (!/^\d+$/.test(text)) return fail(t("sessions.form.portRange"));
  const port = Number(text);
  return port >= 1 && port <= 65535 ? { ok: true, port } : fail(t("sessions.form.portRange"));
}

/** The port a `host:N` names: display N below 100 (R1), and the address syntax's error above it. */
function displayPort(text: string): Parsed<{ port: number }> {
  if (!/^\d+$/.test(text)) return addressInvalid();
  const display = Number(text);
  return display <= VNC_MAX_DISPLAY ? { ok: true, port: VNC_DEFAULT_PORT + display } : fail(t("vnc.form.displayRange"));
}

/**
 * Splits a VNC address into a host and a port (R1):
 *
 * - `host` — the default port;
 * - `host:N` — display N, for N below 100 (port 5900 + N);
 * - `host::port` — the port itself;
 * - `[IPv6]`, `[IPv6]:N`, `[IPv6]::port` — the same for a bracketed IPv6 literal, which R1 requires:
 *   an unbracketed one cannot be told from `host::port` (`fe80::1` reads as host `fe80`, port 1).
 */
function splitAddress(text: string): Parsed<{ host: string; port: number }> {
  const address = text.trim();
  if (!address) return fail(t("sessions.form.hostRequired"));
  // Control characters get their own error (they never reach an address).
  if (hasControlCharacter(address)) return fail(t("vnc.form.controlCharacters"));
  if (address.startsWith("[")) {
    const bracketed = /^\[([^\]]*)\](.*)$/.exec(address);
    if (!bracketed) return addressInvalid();
    const host = bracketed[1];
    if (!host) return fail(t("sessions.form.hostRequired"));
    if (!isVncIpv6(host)) return addressInvalid();
    const rest = bracketed[2];
    if (!rest) return { ok: true, host, port: VNC_DEFAULT_PORT };
    if (rest.startsWith("::")) {
      const port = rawPort(rest.slice(2));
      return port.ok ? { ok: true, host, port: port.port } : port;
    }
    if (!rest.startsWith(":")) return addressInvalid();
    const port = displayPort(rest.slice(1));
    return port.ok ? { ok: true, host, port: port.port } : port;
  }
  if (/[[\]]/.test(address)) return addressInvalid();
  const double = address.indexOf("::");
  if (double !== -1) {
    const hostText = address.slice(0, double);
    if (!hostText.trim()) return fail(t("sessions.form.hostRequired"));
    const host = plainHost(hostText);
    const portText = address.slice(double + 2);
    if (!host || portText.includes(":")) return addressInvalid();
    const port = rawPort(portText);
    return port.ok ? { ok: true, host, port: port.port } : port;
  }
  const colon = address.indexOf(":");
  if (colon === -1) {
    const host = plainHost(address);
    return host ? { ok: true, host, port: VNC_DEFAULT_PORT } : addressInvalid();
  }
  const hostText = address.slice(0, colon);
  if (!hostText.trim()) return fail(t("sessions.form.hostRequired"));
  const host = plainHost(hostText);
  if (!host) return addressInvalid();
  const port = displayPort(address.slice(colon + 1));
  return port.ok ? { ok: true, host, port: port.port } : port;
}

/**
 * The fields after the R1 defaults, if `checkVncFields` takes them, and a tunnel only when a saved
 * session carries it. Otherwise the error: control characters get their own; any other value
 * `checkVncFields` does not call valid (malformed, or one this version would hide as newer) gets the
 * generic invalid-value error, so it is never saved.
 */
function checked(fields: Partial<VncFields>): Parsed<{ fields: VncFields }> {
  const full = vncFields(fields);
  if (checkVncFields(full as unknown as Record<string, unknown>) !== "valid") {
    const text = [full.host, full.username, full.tunnelVia];
    return text.some((v) => v !== undefined && hasControlCharacter(v))
      ? fail(t("vnc.form.controlCharacters"))
      : fail(t("vnc.form.invalidValue"));
  }
  // R5a: a tunnel is a saved SSH session, and the form asks for it.
  if (full.security === "ssh-tunnel" && full.tunnelVia === undefined) return fail(t("vnc.form.tunnelRequired"));
  return { ok: true, fields: full };
}

/** An address typed in quick connect, opened with the R1 defaults. */
export function parseVncQuickConnect(text: string): { ok: true; target: VncTarget } | { ok: false; error: string } {
  const split = splitAddress(text);
  if (!split.ok) return split;
  const result = checked({ host: split.host, port: split.port });
  if (!result.ok) return result;
  return { ok: true, target: { type: "vnc", ...result.fields } };
}

/** The VNC part of the session edit form, as typed. */
export interface VncForm {
  /** A host, or a whole `host[:N]` / `host::port` / `[IPv6]…` address; the port field wins over its port. */
  host: string;
  /** Blank: the address's port, else 5900. A raw port, never a display number. */
  port: string;
  username: string;
  mode: VncMode;
  security: VncSecurity;
  /** The saved SSH session the tunnel goes through; blank when the session does not use one (R5a). */
  tunnelVia: string;
  quality: VncQuality;
  viewOnly: boolean;
  sharedSession: boolean;
  clipboard: boolean;
  scaling: VncScaling;
}

export const emptyVncForm: VncForm = {
  host: "",
  port: "",
  username: "",
  mode: VNC_DEFAULTS.mode,
  security: VNC_DEFAULTS.security,
  tunnelVia: "",
  quality: VNC_DEFAULTS.quality,
  viewOnly: VNC_DEFAULTS.viewOnly,
  sharedSession: VNC_DEFAULTS.sharedSession,
  clipboard: VNC_DEFAULTS.clipboard,
  scaling: VNC_DEFAULTS.scaling,
};

/** The form of saved VNC fields; the default port stays blank. */
export function vncFormFrom(fields: VncFields): VncForm {
  return {
    host: fields.host,
    port: fields.port === VNC_DEFAULT_PORT ? "" : String(fields.port),
    username: fields.username ?? "",
    mode: fields.mode,
    security: fields.security,
    tunnelVia: fields.tunnelVia ?? "",
    quality: fields.quality,
    viewOnly: fields.viewOnly,
    sharedSession: fields.sharedSession,
    clipboard: fields.clipboard,
    scaling: fields.scaling,
  };
}

/** Validates the VNC part of the edit form: what it saves always passes `checkVncFields`. */
export function parseVncForm(form: VncForm): Parsed<{ fields: VncFields }> {
  const address = splitAddress(form.host);
  if (!address.ok) return address;
  const portText = form.port.trim();
  let port = address.port;
  if (portText) {
    const raw = rawPort(portText);
    if (!raw.ok) return raw;
    port = raw.port;
  }
  return checked({
    host: address.host,
    port,
    username: form.username,
    mode: form.mode,
    security: form.security,
    tunnelVia: form.tunnelVia,
    quality: form.quality,
    viewOnly: form.viewOnly,
    sharedSession: form.sharedSession,
    clipboard: form.clipboard,
    scaling: form.scaling,
  });
}
