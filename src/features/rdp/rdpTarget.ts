/**
 * The RDP session model (R1): defaults, the fields an RDP session or tab keeps, and how they are read
 * from untrusted files (sessions.json, the sync file, tabs.json).
 */
import {
  RDP_DEFAULT_PORT,
  RDP_MODES,
  RDP_PERFORMANCE,
  type RdpTarget,
  type SessionTarget,
  type VncTarget,
} from "../sessions/types";

// Declared next to the target type, which `rdpAddress` needs without importing this module back.
export { RDP_DEFAULT_PORT };
/** The remote scales offered, in percent. */
export const RDP_SCALES = [100, 125, 150, 175, 200] as const;
/** The smallest and largest remote desktop side, in pixels (R8). */
export const RDP_MIN_SIZE = 200;
export const RDP_MAX_SIZE = 8192;

/** What an RDP session saves besides its name and folder; absent `scale` follows the window. */
export type RdpFields = Omit<RdpTarget, "type" | "scale"> & { scale?: number };

/** The R1 defaults of every field a session may leave out. */
export const RDP_DEFAULTS = {
  port: RDP_DEFAULT_PORT,
  adminSession: false,
  resolution: "fit",
  mode: "embedded",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: false,
} as const satisfies Partial<RdpFields>;

/**
 * A remote desktop tab, RDP or VNC: it has no terminal, so terminal-only features never apply to it
 * (R5a, VNC R2). Where the two protocols differ, their own predicates (`isVncSession`) are used.
 */
export const isRemoteDesktop = (target: SessionTarget): target is RdpTarget | VncTarget =>
  target.type === "rdp" || target.type === "vnc";

/** The scale step nearest to the window's device pixel ratio (100 % when unknown). */
export function rdpScaleFor(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return RDP_SCALES[0];
  const percent = ratio * 100;
  return RDP_SCALES.reduce((best, step) => (Math.abs(step - percent) < Math.abs(best - percent) ? step : best));
}

/** The scale of this window's display. */
export const windowRdpScale = () => rdpScaleFor(globalThis.devicePixelRatio ?? 1);

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** Whether `text` holds a control character, which no RDP text field may (see checkRdpFields). */
export const hasControlCharacter = (text: string) => CONTROL.test(text);
const isText = (v: unknown): v is string => typeof v === "string" && !CONTROL.test(v);
const optionalText = (v: unknown) => v === undefined || isText(v);
const optionalFlag = (v: unknown) => v === undefined || typeof v === "boolean";
const isSide = (v: unknown) => Number.isInteger(v) && (v as number) >= RDP_MIN_SIZE && (v as number) <= RDP_MAX_SIZE;
const isPort = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;
const isScale = (v: unknown) => (RDP_SCALES as readonly unknown[]).includes(v);

/**
 * How the fields of an RDP session or tab read: `valid`; `newer` when they have the right shape but
 * an enumerated setting holds a value this version does not know (written by a newer version, kept
 * as an opaque entry, R3a); `invalid` for anything malformed.
 */
export type RdpFieldsCheck = "valid" | "newer" | "invalid";

/**
 * An enumerated setting: absent or known, a value a newer version may have added (spelled like an
 * enum token, see ENUM_TOKEN), or malformed (anything else, a hand-edited typo included).
 */
function enumCheck(values: readonly string[], v: unknown): RdpFieldsCheck {
  if (v === undefined || values.includes(v as string)) return "valid";
  return typeof v === "string" && ENUM_TOKEN.test(v) ? "newer" : "invalid";
}

/** "fit", a size within the limits, or another kind of resolution a newer version may name. */
function resolutionCheck(v: unknown): RdpFieldsCheck {
  if (typeof v === "string") return enumCheck(["fit"], v);
  if (v === undefined) return "valid";
  if (typeof v !== "object" || v === null || Array.isArray(v)) return "invalid";
  const size = v as Record<string, unknown>;
  return isSide(size.width) && isSide(size.height) ? "valid" : "invalid";
}

/**
 * The enumerated settings of an RDP session, and the values this version knows. Every value must be
 * spelled as an ENUM_TOKEN (rdpEnumToken.test.ts fails otherwise): older versions then keep a session
 * using a value they do not know as a hidden entry instead of refusing the whole file (R3a).
 */
export const RDP_ENUMS: readonly (readonly [keyof RdpFields, readonly string[]])[] = [
  ["mode", RDP_MODES],
  ["performance", RDP_PERFORMANCE],
];

/**
 * How every enum value the app writes is spelled ("embedded", "native", "auto", "lan", "broadband",
 * "low", and the resolution "fit"): a lowercase ASCII letter, then up to 31 ASCII letters, digits or
 * hyphens. An unknown value spelled this way is one a newer version added, and keeps its session as
 * a hidden entry (R3a); any other unknown value ("Embedded", "embedded ", other scripts, invisible
 * or control characters, "__proto__") is a typo or damage, and refuses the file like any malformed
 * value. A typo that happens to be spelled like a token ("wna" for "wan") still reads as newer and
 * hides its session: the rule cannot tell it from a real newer value. New enum values must follow it;
 * rdpEnumToken.test.ts checks every value of RDP_ENUMS and "fit" against it, and pins its limits.
 *
 * Capitals are allowed after the first letter so a future value may be camelCase ("remoteApp"), as
 * JSON settings often are; older versions must keep such a session hidden, not refuse the file. Only
 * the first letter must be lowercase, which still catches a capitalized typo of today's values.
 */
export const ENUM_TOKEN = /^[a-z][a-zA-Z0-9-]{0,31}$/;

/**
 * Reads RDP fields (see RdpFieldsCheck): a host, and any other field either absent (its default
 * applies) or valid. Text never carries control characters (it reaches `.rdp` files and command
 * lines). `scale` must be present when `needsScale` (an open tab's target).
 */
export function checkRdpFields(v: Record<string, unknown>, needsScale = false): RdpFieldsCheck {
  const shaped =
    isText(v.host) &&
    v.host.trim() !== "" &&
    (v.port === undefined || isPort(v.port)) &&
    optionalText(v.username) &&
    optionalText(v.domain) &&
    optionalFlag(v.adminSession) &&
    (needsScale ? isScale(v.scale) : v.scale === undefined || isScale(v.scale)) &&
    optionalFlag(v.clipboard) &&
    optionalFlag(v.audio) &&
    optionalFlag(v.allowNonNla) &&
    optionalText(v.gateway) &&
    optionalText(v.gatewayUser);
  if (!shaped) return "invalid";
  const checks = [resolutionCheck(v.resolution), ...RDP_ENUMS.map(([field, values]) => enumCheck(values, v[field]))];
  if (checks.includes("invalid")) return "invalid";
  return checks.includes("newer") ? "newer" : "valid";
}

/** Whether `v` holds valid RDP fields this version can use (see checkRdpFields). */
export const isRdpFields = (v: Record<string, unknown>, needsScale = false) => checkRdpFields(v, needsScale) === "valid";

const filled = (name: keyof RdpFields, v: string | undefined) => {
  const text = v?.trim();
  return text ? { [name]: text } : {};
};

/** Only the RDP fields of `v`, defaults filled in, blank text left out (nothing else, no secrets). */
export function rdpFields(v: Partial<RdpFields>): RdpFields {
  const resolution = v.resolution ?? RDP_DEFAULTS.resolution;
  return {
    host: v.host?.trim() ?? "",
    port: v.port ?? RDP_DEFAULTS.port,
    ...filled("username", v.username),
    ...filled("domain", v.domain),
    adminSession: v.adminSession ?? RDP_DEFAULTS.adminSession,
    resolution: resolution === "fit" ? "fit" : { width: resolution.width, height: resolution.height },
    ...(v.scale !== undefined ? { scale: v.scale } : {}),
    mode: v.mode ?? RDP_DEFAULTS.mode,
    performance: v.performance ?? RDP_DEFAULTS.performance,
    clipboard: v.clipboard ?? RDP_DEFAULTS.clipboard,
    audio: v.audio ?? RDP_DEFAULTS.audio,
    allowNonNla: v.allowNonNla ?? RDP_DEFAULTS.allowNonNla,
    ...filled("gateway", v.gateway),
    ...filled("gatewayUser", v.gatewayUser),
  };
}
