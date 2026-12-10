/**
 * R13 (PRD slice 14): the status HUD's values.
 *
 * ```text
 * rdp_stats { id } -> { capabilityVersion?, codec?, roundTripMs?, decodeMs? } | null
 * ```
 *
 * The session reports what it settled on — the EGFX capability version and codec the server
 * confirmed, the last frame's round trip (its stamp to the tab's acknowledgement, Path A), and
 * Rust's decode time — and the pane adds what only it can measure: the frames it presented per
 * second and its own decoder's time. Whether the decode is hardware is asked of the platform:
 * WebCodecs does not report it, but `MediaCapabilities.decodingInfo` calls a decode that a device
 * accelerates `powerEfficient`.
 */
import { invoke } from "@tauri-apps/api/core";

/** How the HUD names the path a session draws with (PRD §8.1). */
export const HUD_PATH = { A: "pathA", B: "pathB" } as const;
export type HudPath = (typeof HUD_PATH)[keyof typeof HUD_PATH];

/** Whether the decode runs on the GPU, on the CPU, or cannot be told (see the module docs). */
export const DECODING = { HARDWARE: "hardware", SOFTWARE: "software", UNKNOWN: "unknown" } as const;
export type Decoding = (typeof DECODING)[keyof typeof DECODING];

/** What the HUD shows where nothing was measured (or nothing exists: no H.264 codec, no EGFX). */
export const HUD_UNKNOWN = "—";

/** How often the pane asks the session what it measured. */
export const RDP_HUD_POLL_MS = 1000;

/** What one poll of `rdp_stats` says; a field is null when it was not measured. */
export interface RdpSessionStats {
  /** The EGFX capability version the server confirmed: `8`, `8.1`, `10`, `10.1`…`10.7`. */
  capabilityVersion: string | null;
  /** The codec of the last update: `avc420`, `clearCodec`, `planar`, `uncompressed`, `legacy`… */
  codec: string | null;
  /** The last frame's round trip, in milliseconds (Path A: one clock measures both ends). */
  roundTripMs: number | null;
  /** Rust's smoothed decode time for one graphics message, in milliseconds. */
  decodeMs: number | null;
}

/** A finite, non-negative number, or null. */
function measurement(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function label(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A poll's answer, normalized; null when the session is not live (or the answer is not one). */
export function sessionStatsOf(value: unknown): RdpSessionStats | null {
  if (typeof value !== "object" || value === null) return null;
  const { capabilityVersion, codec, roundTripMs, decodeMs } = value as Record<string, unknown>;
  return {
    capabilityVersion: label(capabilityVersion),
    codec: label(codec),
    roundTripMs: measurement(roundTripMs),
    decodeMs: measurement(decodeMs),
  };
}

/** Whether two polls say the same (a new object every second must not re-render the HUD). */
export function sameSessionStats(a: RdpSessionStats | null, b: RdpSessionStats | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.capabilityVersion === b.capabilityVersion &&
    a.codec === b.codec &&
    a.roundTripMs === b.roundTripMs &&
    a.decodeMs === b.decodeMs
  );
}

/** What the session of `id` measured (R13); null when it is not live. */
export async function rdpSessionStats(id: string): Promise<RdpSessionStats | null> {
  return sessionStatsOf(await invoke<unknown>("rdp_stats", { id }));
}

/** Presented frames per second over `elapsedMs`; null when no time passed to count them over. */
export function framesPerSecond(presented: number, elapsedMs: number): number | null {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return null;
  const frames = Number.isFinite(presented) && presented > 0 ? presented : 0;
  return (frames * 1000) / elapsedMs;
}

/** A rate as the HUD shows it: whole frames, one decimal below 100. */
export function formatRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return HUD_UNKNOWN;
  return rate >= 100 ? String(Math.round(rate)) : rate.toFixed(1).replace(/\.0$/, "");
}

/** A time as the HUD shows it, in milliseconds with one decimal. */
export function formatMilliseconds(milliseconds: number | null): string {
  if (milliseconds === null || !Number.isFinite(milliseconds)) return HUD_UNKNOWN;
  return `${milliseconds.toFixed(1)} ms`;
}

/** What {@link hardwareDecoding} needs of the window; a test supplies its own. */
export interface DecodeEnvironment {
  mediaCapabilities?: {
    decodingInfo(config: unknown): Promise<{ powerEfficient?: unknown }>;
  };
}

/** The decode the platform is asked about: the first AVC profile this app decodes. */
const DECODE_PROBE = {
  type: "file",
  video: {
    contentType: 'video/H264; codecs="avc1.42E01E"',
    width: 1920,
    height: 1080,
    bitrate: 8_000_000,
    framerate: 30,
  },
} as const;

/**
 * Whether this window's H.264 decode is hardware accelerated, as far as the platform tells:
 * `powerEfficient` is what a device-accelerated decode reports. No MediaCapabilities, a refused
 * answer or an answer that does not say leaves it unknown, which the HUD shows as such.
 */
export async function hardwareDecoding(environment: DecodeEnvironment = globalThis as DecodeEnvironment): Promise<Decoding> {
  const capabilities = environment.mediaCapabilities;
  if (!capabilities?.decodingInfo) return DECODING.UNKNOWN;
  try {
    const info = await capabilities.decodingInfo(DECODE_PROBE);
    if (info?.powerEfficient === true) return DECODING.HARDWARE;
    if (info?.powerEfficient === false) return DECODING.SOFTWARE;
    return DECODING.UNKNOWN;
  } catch {
    return DECODING.UNKNOWN;
  }
}
