/**
 * The RDP session form and the quick connect address (R1, R3, R3b): `[DOMAIN\]user@host[:port]`,
 * read into RDP fields that `checkRdpFields` accepts, with the error to show otherwise.
 */
import { t } from "../../i18n/i18n";
import type { RdpMode, RdpPerformance, RdpTarget } from "../sessions/types";
import {
  checkRdpFields,
  hasControlCharacter,
  RDP_DEFAULT_PORT,
  RDP_DEFAULTS,
  RDP_MAX_SIZE,
  RDP_MIN_SIZE,
  rdpFields,
  windowRdpScale,
  type RdpFields,
} from "./rdpTarget";

/** The parts of an address as typed, before the port is checked. */
interface AddressParts {
  host: string;
  /** Absent when the address names no port. */
  portText?: string;
  username?: string;
  domain?: string;
}

type Parsed<T> = ({ ok: true } & T) | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const addressInvalid = () => fail(t("rdp.form.addressInvalid"));

const HEX_GROUP = /^[0-9a-fA-F]{1,4}$/;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/**
 * Whether `text` is an IPv6 address as the native launcher reads one (Rust's `Ipv6Addr`): eight groups
 * of 1 to 4 hex digits, fewer with one `::`, the last two may be an IPv4 address; no zone (`%eth0`).
 */
export function isIpv6(text: string): boolean {
  const halves = text.split("::");
  if (halves.length > 2) return false;
  const groupsOf = (half: string) => (half === "" ? [] : half.split(":"));
  const groups = halves.flatMap(groupsOf);
  // An IPv4 address may only end the address, where it stands for two groups.
  const last = groups[groups.length - 1];
  let count = groups.length;
  if (last !== undefined && last.includes(".")) {
    if (!IPV4.test(last) || !text.endsWith(last)) return false;
    groups.pop();
    count += 1;
  }
  if (!groups.every((group) => HEX_GROUP.test(group))) return false;
  return halves.length === 2 ? count <= 7 : count === 8;
}

/**
 * Splits `[DOMAIN\]user@host[:port]`. The user is what comes before the last `@` (so `user@corp.com@host`
 * keeps a UPN), the domain what comes before its `\` (and never holds `@`). The host is a name, an IPv4
 * address, `[IPv6]` with or without a port, or a bare IPv6 address (several colons, so no port); a host
 * with whitespace, a stray `[` or `]`, or several colons that are no IPv6 address is refused (R3-001).
 */
function splitAddress(text: string): Parsed<{ parts: AddressParts }> {
  const at = text.lastIndexOf("@");
  const login = at === -1 ? undefined : text.slice(0, at);
  let rest = at === -1 ? text : text.slice(at + 1);
  const parts: AddressParts = { host: "" };
  if (login !== undefined) {
    const slash = login.indexOf("\\");
    const username = (slash === -1 ? login : login.slice(slash + 1)).trim();
    const domain = slash === -1 ? undefined : login.slice(0, slash).trim();
    if (!username || username.includes("\\") || domain === "" || domain?.includes("@")) return addressInvalid();
    parts.username = username;
    if (domain !== undefined) parts.domain = domain;
  } else if (rest.includes("\\")) {
    // DOMAIN\ only comes before a user name.
    return addressInvalid();
  }
  rest = rest.trim();
  if (rest.startsWith("[")) {
    const bracketed = /^\[([^\]]*)\](?::(.*))?$/.exec(rest);
    if (!bracketed) return addressInvalid();
    parts.host = bracketed[1].trim();
    // Brackets hold an IPv6 address only; empty ones are a missing host.
    if (parts.host && !isIpv6(parts.host)) return addressInvalid();
    if (bracketed[2] !== undefined) parts.portText = bracketed[2];
    return { ok: true, parts };
  }
  if (/[[\]]/.test(rest)) return addressInvalid();
  const colons = (rest.match(/:/g) ?? []).length;
  if (colons === 1) {
    const colon = rest.indexOf(":");
    parts.host = rest.slice(0, colon).trim();
    parts.portText = rest.slice(colon + 1);
  } else if (colons > 1 && !isIpv6(rest)) {
    return addressInvalid();
  } else {
    parts.host = rest;
  }
  // Control characters get their own error from `checked`.
  if (!hasControlCharacter(parts.host) && /\s/.test(parts.host)) return addressInvalid();
  return { ok: true, parts };
}

function parsePort(text: string | undefined): number | null {
  if (text === undefined) return RDP_DEFAULT_PORT;
  if (!/^\d+$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * The fields after the R1 defaults, if `checkRdpFields` takes them and the native launcher would too
 * (src-tauri/src/rdp/native.rs `NativeTarget::validate`: no `\` in the user name, no `\` or `@` in the
 * domain) and a domain comes with a user name. Otherwise the error: control characters get their own;
 * any other value `checkRdpFields` does not call valid (malformed, or one this version would hide as
 * newer) gets the generic invalid-value error, so it is never saved.
 */
function checked(fields: Partial<RdpFields>): Parsed<{ fields: RdpFields }> {
  const full = rdpFields(fields);
  if (checkRdpFields(full as unknown as Record<string, unknown>) !== "valid") {
    const text = [full.host, full.username, full.domain, full.gateway, full.gatewayUser];
    return text.some((v) => v !== undefined && hasControlCharacter(v))
      ? fail(t("rdp.form.controlCharacters"))
      : fail(t("rdp.form.invalidValue"));
  }
  if (full.username?.includes("\\")) return fail(t("rdp.form.usernameBackslash"));
  if (full.domain !== undefined && /[\\@]/.test(full.domain)) return fail(t("rdp.form.domainInvalid"));
  if (full.domain !== undefined && full.username === undefined) return addressInvalid();
  return launcherCheck(full) ?? { ok: true, fields: full };
}

/** The longest host (a DNS name) and the longest other text the native launcher takes. */
const MAX_HOST = 253;
const MAX_TEXT = 256;
/** A host name or IPv4 address as the native launcher takes it. */
const HOST_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
/** Length in characters (code points), as Rust's `chars().count()`. */
const length = (text: string) => [...text].length;

/** Whether `host` is a name or address the launcher takes: a bare IPv6 address, or HOST_NAME. */
const isLauncherHost = (host: string) => (host.includes(":") ? isIpv6(host) : HOST_NAME.test(host));

/**
 * Whether `gateway` is `host[:port]` as the launcher reads it (`parse_gateway`): a bare IPv6
 * address, taken whole as the host and so with no port (`2001:db8::443`); `[IPv6]` or `[IPv6]:port`,
 * the brackets holding an IPv6 address only; or a named `host` with its port after the first colon
 * (`gw:443`). A second colon, an empty host, brackets around a name, and a port outside 1–65535 are
 * refused.
 */
function isLauncherGateway(gateway: string): boolean {
  if (isIpv6(gateway)) return true;
  const portOk = (portText: string | undefined) => portText === undefined || parsePort(portText) !== null;
  // `[IPv6]` or `[IPv6]:port`: brackets hold an IPv6 address only.
  const bracketed = /^\[([^\]]*)\](?::(.*))?$/.exec(gateway);
  if (bracketed) return isIpv6(bracketed[1]) && portOk(bracketed[2]);
  // `host` or `host:port`, the port after the first colon (so a second colon makes it invalid).
  const colon = gateway.indexOf(":");
  const host = colon === -1 ? gateway : gateway.slice(0, colon);
  const portText = colon === -1 ? undefined : gateway.slice(colon + 1);
  if (length(host) > MAX_HOST || !HOST_NAME.test(host)) return false;
  return portOk(portText);
}

/**
 * The native launcher's rules the library does not enforce (L24; src-tauri/src/rdp/native.rs
 * `NativeTarget::validate`): the host's characters, the texts' lengths, the gateway's form and no
 * comma in the gateway user name. Form and quick connect only: saved sessions keep loading.
 */
function launcherCheck(fields: RdpFields): { ok: false; error: string } | null {
  // Lengths first: an overlong host is "too long", whatever its characters.
  const texts = [fields.username, fields.domain, fields.gateway, fields.gatewayUser];
  if (length(fields.host) > MAX_HOST || texts.some((v) => v !== undefined && length(v) > MAX_TEXT)) {
    return fail(t("rdp.form.tooLong"));
  }
  if (!isLauncherHost(fields.host)) return fail(t("rdp.form.hostInvalid"));
  if (fields.gateway !== undefined && !isLauncherGateway(fields.gateway)) return fail(t("rdp.form.gatewayInvalid"));
  if (fields.gatewayUser?.includes(",")) return fail(t("rdp.form.gatewayUserComma"));
  return null;
}

/** An address typed in quick connect, opened with the R1 defaults and this window's scale. */
export function parseRdpQuickConnect(text: string): { ok: true; target: RdpTarget } | { ok: false; error: string } {
  const split = splitAddress(text.trim());
  if (!split.ok) return split;
  const { host, portText, username, domain } = split.parts;
  if (!host) return fail(t("sessions.form.hostRequired"));
  const port = parsePort(portText);
  if (port === null) return fail(t("sessions.form.portRange"));
  const result = checked({ host, port, username, domain });
  if (!result.ok) return result;
  const { scale: _scale, ...fields } = result.fields;
  return { ok: true, target: { type: "rdp", ...fields, scale: windowRdpScale() } };
}

/** The RDP part of the session edit form, as typed. */
export interface RdpForm {
  /** A host, or a whole `[DOMAIN\]user@host[:port]` address; the fields below win over its parts. */
  host: string;
  /** Blank: the address's port, else 3389. */
  port: string;
  username: string;
  domain: string;
  adminSession: boolean;
  resolution: "fit" | "fixed";
  width: string;
  height: string;
  /** Blank: follows the window's pixel ratio; else a percentage of RDP_SCALES. */
  scale: string;
  /** Opens in a PlexusTerm tab or in the system's RDP client (R15). */
  mode: RdpMode;
  performance: RdpPerformance;
  clipboard: boolean;
  /** Not shown (audio is deferred, R11): kept as saved. */
  audio: boolean;
  allowNonNla: boolean;
  gateway: string;
  gatewayUser: string;
}

export const emptyRdpForm: RdpForm = {
  host: "",
  port: "",
  username: "",
  domain: "",
  adminSession: RDP_DEFAULTS.adminSession,
  resolution: "fit",
  width: "",
  height: "",
  scale: "",
  mode: RDP_DEFAULTS.mode,
  performance: RDP_DEFAULTS.performance,
  clipboard: RDP_DEFAULTS.clipboard,
  audio: RDP_DEFAULTS.audio,
  allowNonNla: RDP_DEFAULTS.allowNonNla,
  gateway: "",
  gatewayUser: "",
};

/** The form of saved RDP fields; a default port stays blank. */
export function rdpFormFrom(fields: RdpFields): RdpForm {
  const size = fields.resolution === "fit" ? null : fields.resolution;
  return {
    host: fields.host,
    port: fields.port === RDP_DEFAULT_PORT ? "" : String(fields.port),
    username: fields.username ?? "",
    domain: fields.domain ?? "",
    adminSession: fields.adminSession,
    resolution: size ? "fixed" : "fit",
    width: size ? String(size.width) : "",
    height: size ? String(size.height) : "",
    scale: fields.scale === undefined ? "" : String(fields.scale),
    mode: fields.mode,
    performance: fields.performance,
    clipboard: fields.clipboard,
    audio: fields.audio,
    allowNonNla: fields.allowNonNla,
    gateway: fields.gateway ?? "",
    gatewayUser: fields.gatewayUser ?? "",
  };
}

const parseSide = (text: string): number | null => {
  const value = /^\d+$/.test(text.trim()) ? Number(text.trim()) : NaN;
  return value >= RDP_MIN_SIZE && value <= RDP_MAX_SIZE ? value : null;
};

/** Validates the RDP part of the edit form: what it saves always passes `checkRdpFields`. */
export function parseRdpForm(form: RdpForm): Parsed<{ fields: RdpFields }> {
  const split = splitAddress(form.host.trim());
  if (!split.ok) return split;
  const address = split.parts;
  if (!address.host) return fail(t("sessions.form.hostRequired"));
  const portText = form.port.trim();
  const port = parsePort(portText || address.portText);
  if (port === null) return fail(t("sessions.form.portRange"));
  let resolution: RdpFields["resolution"] = "fit";
  if (form.resolution === "fixed") {
    const width = parseSide(form.width);
    const height = parseSide(form.height);
    if (width === null || height === null) {
      return fail(t("rdp.form.sizeRange", { min: RDP_MIN_SIZE, max: RDP_MAX_SIZE }));
    }
    resolution = { width, height };
  }
  return checked({
    host: address.host,
    port,
    username: form.username.trim() || address.username,
    domain: form.domain.trim() || address.domain,
    adminSession: form.adminSession,
    resolution,
    ...(form.scale ? { scale: Number(form.scale) } : {}),
    mode: form.mode,
    performance: form.performance,
    clipboard: form.clipboard,
    audio: form.audio,
    allowNonNla: form.allowNonNla,
    gateway: form.gateway,
    gatewayUser: form.gatewayUser,
  });
}
