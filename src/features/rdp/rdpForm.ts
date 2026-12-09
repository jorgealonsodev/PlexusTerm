/**
 * The RDP session form and the quick connect address (R1, R3, R3b): `[DOMAIN\]user@host[:port]`,
 * read into RDP fields that `checkRdpFields` accepts, with the error to show otherwise.
 */
import { t } from "../../i18n/i18n";
import type { RdpMode, RdpPerformance, RdpTarget } from "../sessions/types";
import {
  checkRdpFields,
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

/**
 * Splits `[DOMAIN\]user@host[:port]`. The user is what comes before the last `@` (so `user@corp.com@host`
 * keeps a UPN), the domain what comes before its `\`. The host is a name, an IPv4 address, `[IPv6]`
 * with or without a port, or a bare IPv6 address (several colons, so no port).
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
    if (!username || username.includes("\\") || domain === "") return addressInvalid();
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
    if (bracketed[2] !== undefined) parts.portText = bracketed[2];
  } else if ((rest.match(/:/g) ?? []).length === 1) {
    const colon = rest.indexOf(":");
    parts.host = rest.slice(0, colon).trim();
    parts.portText = rest.slice(colon + 1);
  } else {
    parts.host = rest;
  }
  return { ok: true, parts };
}

function parsePort(text: string | undefined): number | null {
  if (text === undefined) return RDP_DEFAULT_PORT;
  if (!/^\d+$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

/** The fields after the R1 defaults, if `checkRdpFields` takes them; else the control-character error. */
function checked(fields: Partial<RdpFields>): Parsed<{ fields: RdpFields }> {
  const full = rdpFields(fields);
  return checkRdpFields(full as unknown as Record<string, unknown>) === "valid"
    ? { ok: true, fields: full }
    : fail(t("rdp.form.controlCharacters"));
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
  /** Not shown yet (the native client comes with RDP slice 5): kept as saved. */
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
