/**
 * The VNC session model (R1): defaults, the fields a VNC session or tab keeps, and how they are read
 * from untrusted files (sessions.json, the sync file, tabs.json).
 */
import { VNC_DEFAULT_PORT, type SessionTarget, type VncTarget } from "../sessions/types";
import { ENUM_TOKEN, hasControlCharacter, type RdpFieldsCheck } from "../rdp/rdpTarget";

// Declared next to the target type, which `vncAddress` needs without importing this module back.
export { VNC_DEFAULT_PORT };

/** How a VNC session opens (R1): in a PlexusTerm tab, or in the system's VNC client (R15). */
export const VNC_MODES = ["embedded", "native"] as const;
/** The encryption chosen for the RFB stream (R5); `auto` takes the strongest the server offers. */
export const VNC_SECURITIES = ["auto", "tls", "ssh-tunnel", "none"] as const;
/** The bandwidth the picture is tuned for (R9); `auto` measures the link. */
export const VNC_QUALITIES = ["auto", "lan", "broadband", "low"] as const;
/** Whether the remote desktop is resized to the pane, scaled to it, or shown 1:1 (R10). */
export const VNC_SCALINGS = ["remote", "fit", "none"] as const;

export type VncMode = VncTarget["mode"];
export type VncSecurity = VncTarget["security"];
export type VncQuality = VncTarget["quality"];
export type VncScaling = VncTarget["scaling"];

/** What a VNC session saves besides its name and folder. */
export type VncFields = Omit<VncTarget, "type">;

/** The R1 defaults of every field a session may leave out. */
export const VNC_DEFAULTS = {
  port: VNC_DEFAULT_PORT,
  mode: "embedded",
  security: "auto",
  quality: "auto",
  viewOnly: false,
  sharedSession: true,
  clipboard: true,
  scaling: "remote",
} as const satisfies Partial<VncFields>;

/** A VNC tab: a remote desktop, so terminal-only features never apply to it (R2). */
export const isVncSession = (target: SessionTarget): target is VncTarget => target.type === "vnc";

/**
 * The enumerated settings of a VNC session, and the values this version knows. Every value must be
 * spelled as an ENUM_TOKEN (rdpTarget.ts), so older versions keep a session using a value they do not
 * know as a hidden entry instead of refusing the whole file (R3a).
 */
export const VNC_ENUMS: readonly (readonly [keyof VncFields, readonly string[]])[] = [
  ["mode", VNC_MODES],
  ["security", VNC_SECURITIES],
  ["quality", VNC_QUALITIES],
  ["scaling", VNC_SCALINGS],
];

/**
 * How the fields of a VNC session or tab read: `valid`; `newer` when they have the right shape but an
 * enumerated setting holds a value this version does not know (written by a newer version, kept as an
 * opaque entry, R3a); `invalid` for anything malformed.
 */
export type VncFieldsCheck = RdpFieldsCheck;

const isText = (v: unknown): v is string => typeof v === "string" && !hasControlCharacter(v);
const optionalText = (v: unknown) => v === undefined || isText(v);
const optionalFlag = (v: unknown) => v === undefined || typeof v === "boolean";
const isPort = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;

/**
 * An enumerated setting: absent or known, a value a newer version may have added (spelled like an
 * enum token), or malformed (anything else, a hand-edited typo included).
 */
function enumCheck(values: readonly string[], v: unknown): VncFieldsCheck {
  if (v === undefined || values.includes(v as string)) return "valid";
  return typeof v === "string" && ENUM_TOKEN.test(v) ? "newer" : "invalid";
}

/**
 * Reads VNC fields (see VncFieldsCheck): a host, and any other field either absent (its default
 * applies) or valid. Text never carries control characters (it reaches command lines and the RFB
 * handshake).
 */
export function checkVncFields(v: Record<string, unknown>): VncFieldsCheck {
  const shaped =
    isText(v.host) &&
    v.host.trim() !== "" &&
    (v.port === undefined || isPort(v.port)) &&
    optionalText(v.username) &&
    optionalText(v.tunnelVia) &&
    optionalFlag(v.viewOnly) &&
    optionalFlag(v.sharedSession) &&
    optionalFlag(v.clipboard);
  if (!shaped) return "invalid";
  const checks = VNC_ENUMS.map(([field, values]) => enumCheck(values, v[field]));
  if (checks.includes("invalid")) return "invalid";
  return checks.includes("newer") ? "newer" : "valid";
}

/** Whether `v` holds valid VNC fields this version can use (see checkVncFields). */
export const isVncFields = (v: Record<string, unknown>) => checkVncFields(v) === "valid";

const filled = (name: keyof VncFields, v: string | undefined) => {
  const text = v?.trim();
  return text ? { [name]: text } : {};
};

/**
 * Only the VNC fields of `v`, defaults filled in, blank text left out (nothing else, no secrets). A
 * tunnel is kept only while the session goes through one (R5a), so the two never disagree.
 */
export function vncFields(v: Partial<VncFields>): VncFields {
  const security = v.security ?? VNC_DEFAULTS.security;
  return {
    host: v.host?.trim() ?? "",
    port: v.port ?? VNC_DEFAULTS.port,
    ...filled("username", v.username),
    mode: v.mode ?? VNC_DEFAULTS.mode,
    security,
    ...(security === "ssh-tunnel" ? filled("tunnelVia", v.tunnelVia) : {}),
    quality: v.quality ?? VNC_DEFAULTS.quality,
    viewOnly: v.viewOnly ?? VNC_DEFAULTS.viewOnly,
    sharedSession: v.sharedSession ?? VNC_DEFAULTS.sharedSession,
    clipboard: v.clipboard ?? VNC_DEFAULTS.clipboard,
    scaling: v.scaling ?? VNC_DEFAULTS.scaling,
  };
}
