/**
 * The RDP session model (R1): defaults, the fields an RDP session or tab keeps, and how they are read
 * from untrusted files (sessions.json, the sync file, tabs.json).
 */
import { RDP_MODES, RDP_PERFORMANCE, type RdpTarget, type SessionTarget } from "../sessions/types";

export const RDP_DEFAULT_PORT = 3389;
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

/** A remote desktop tab: it has no terminal, so terminal-only features never apply to it (R5a). */
export const isRemoteDesktop = (target: SessionTarget): target is RdpTarget => target.type === "rdp";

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
const isText = (v: unknown): v is string => typeof v === "string" && !CONTROL.test(v);
const optionalText = (v: unknown) => v === undefined || isText(v);
const optionalFlag = (v: unknown) => v === undefined || typeof v === "boolean";
const isSide = (v: unknown) => Number.isInteger(v) && (v as number) >= RDP_MIN_SIZE && (v as number) <= RDP_MAX_SIZE;
const isPort = (v: unknown) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;
const oneOf = <T>(values: readonly T[], v: unknown): v is T => values.includes(v as T);

function isResolution(v: unknown): boolean {
  if (v === "fit") return true;
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const size = v as Record<string, unknown>;
  return isSide(size.width) && isSide(size.height);
}

/**
 * Whether `v` holds valid RDP fields: a host, and any other field either absent (its default applies)
 * or valid. Text never carries control characters (it reaches `.rdp` files and command lines).
 * `scale` must be present when `needsScale` (an open tab's target).
 */
export function isRdpFields(v: Record<string, unknown>, needsScale = false): boolean {
  return (
    isText(v.host) &&
    v.host.trim() !== "" &&
    (v.port === undefined || isPort(v.port)) &&
    optionalText(v.username) &&
    optionalText(v.domain) &&
    optionalFlag(v.adminSession) &&
    (v.resolution === undefined || isResolution(v.resolution)) &&
    (needsScale ? oneOf(RDP_SCALES, v.scale) : v.scale === undefined || oneOf(RDP_SCALES, v.scale)) &&
    (v.mode === undefined || oneOf(RDP_MODES, v.mode)) &&
    (v.performance === undefined || oneOf(RDP_PERFORMANCE, v.performance)) &&
    optionalFlag(v.clipboard) &&
    optionalFlag(v.audio) &&
    optionalFlag(v.allowNonNla) &&
    optionalText(v.gateway) &&
    optionalText(v.gatewayUser)
  );
}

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
