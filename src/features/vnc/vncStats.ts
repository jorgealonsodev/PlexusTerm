/**
 * V6 (R9, R10, R14): what a VNC tab's menu and its status HUD are built from, kept apart from the
 * components so they are tested on their own.
 *
 * - The **quality levels** of R9 (`vnc/menu.quality*`): `vnc_set_quality` takes one of them and the
 *   live session applies it at once, with no reconnect. A session saved as `lan`, `broadband` or
 *   `low` starts at the level the backend maps it to (`high`, `medium`, `low`); `auto` measures the
 *   link.
 * - The **scaling modes** of R10 are the session's own (`VNC_SCALINGS`), so only the text that names
 *   them is here.
 * - What `vnc_stats` answers for the HUD (R14), normalized so a field that was not measured is
 *   `null` and never zero.
 *
 * ```text
 * vnc_set_quality { id, quality } -> bool
 * vnc_stats       { id }          -> { encoding?, quality, level, throughputBps?, roundTripMs?,
 *                                      decodeMs?, requestToUpdateMs?, serverBound } | null
 * ```
 */
import { invoke } from "@tauri-apps/api/core";
import type { AppKey } from "../../i18n/catalogs";
import type { Vars } from "../../i18n/types";
import { formatBytes } from "../rdp/rdpFiles";
import { HUD_UNKNOWN } from "../rdp/rdpStats";
import { VNC_SCALINGS, type VncQuality as SavedVncQuality, type VncScaling } from "./vncTarget";

/** The levels `vnc_set_quality` takes, in the menu's order (R9). */
export const VNC_QUALITY = {
  AUTO: "auto",
  LOSSLESS: "lossless",
  HIGH: "high",
  MEDIUM: "medium",
  LOW: "low",
} as const;
export type VncQualityChoice = (typeof VNC_QUALITY)[keyof typeof VNC_QUALITY];

/** Every level the Quality menu offers, the adaptive one first (R9). */
export const VNC_QUALITY_CHOICES: readonly VncQualityChoice[] = [
  VNC_QUALITY.AUTO,
  VNC_QUALITY.LOSSLESS,
  VNC_QUALITY.HIGH,
  VNC_QUALITY.MEDIUM,
  VNC_QUALITY.LOW,
];

/** The menu's name for each level. */
const QUALITY_KEY: Record<VncQualityChoice, AppKey> = {
  auto: "vnc.menu.qualityAuto",
  lossless: "vnc.menu.qualityLossless",
  high: "vnc.menu.qualityHigh",
  medium: "vnc.menu.qualityMedium",
  low: "vnc.menu.qualityLow",
};

/** The i18n key of a level, for a menu that names it. */
export function qualityTextKey(quality: VncQualityChoice): AppKey {
  return QUALITY_KEY[quality];
}

const SCALING_KEY: Record<VncScaling, AppKey> = {
  remote: "vnc.form.scalingRemote",
  fit: "vnc.form.scalingFit",
  none: "vnc.form.scalingNone",
};

/** The i18n key of a scaling mode (the form and the menu name it the same way, R10). */
export function scalingTextKey(scaling: VncScaling): AppKey {
  return SCALING_KEY[scaling];
}

/** The translation function the labels are built with (the pane's `useT`, or `t`). */
export type Translate = (key: AppKey, vars?: Vars) => string;

/** A menu item's label for a level: "Quality: Lossless", marked when it is the one in force. */
export function qualityLabel(t: Translate, quality: VncQualityChoice, current: VncQualityChoice | null): string {
  const mark = quality === current ? "✓ " : "";
  return mark + t("vnc.menu.qualityName", { quality: t(qualityTextKey(quality)) });
}

/** A menu item's label for a scaling mode, marked when it is the one in force. */
export function scalingLabel(t: Translate, scaling: VncScaling, current: VncScaling | null): string {
  const mark = scaling === current ? "✓ " : "";
  return mark + t("vnc.menu.scalingName", { scaling: t(scalingTextKey(scaling)) });
}

/**
 * The level a session saved as its quality starts at: the form's names (`lan`, `broadband`) are the
 * levels the backend maps them to (`session.rs`), and a value a newer version wrote is not one this
 * version knows, so the link is measured instead.
 */
export function vncQualityFromSaved(saved: SavedVncQuality | undefined): VncQualityChoice {
  switch (saved) {
    case "lan":
      return VNC_QUALITY.HIGH;
    case "broadband":
      return VNC_QUALITY.MEDIUM;
    case "low":
      return VNC_QUALITY.LOW;
    default:
      return VNC_QUALITY.AUTO;
  }
}

/** The level's name for the HUD; a token this version does not know shows as itself. */
export function qualityName(t: Translate, token: string): string {
  const key = QUALITY_KEY[token as VncQualityChoice];
  return key ? t(key) : token;
}

/** The scaling modes the tab menu offers, in their order (R10). */
export const VNC_SCALING_CHOICES: readonly VncScaling[] = VNC_SCALINGS;

/** What the tab menu and the palette show of a VNC tab's live settings. */
export interface VncMenuState {
  quality: VncQualityChoice;
  scaling: VncScaling;
  /** R13: live view-only mode (toggled without reconnecting). */
  viewOnly?: boolean;
  /** R12: live shared clipboard toggle (toggled without reconnecting). */
  clipboard?: boolean;
  /** R12: whether the server reports clipboard exchange as available (`-318`). */
  clipboardAvailable?: boolean;
}

/** R9: applies another quality to the live session of `id`; false when it is not live. */
export function setVncQuality(id: string, quality: VncQualityChoice): Promise<boolean> {
  return invoke<boolean>("vnc_set_quality", { id, quality });
}

/** How often the pane asks the session what it measured, while it is connected (R14). */
export const VNC_HUD_POLL_MS = 1000;

/** What one poll of `vnc_stats` says; a field is null when it was not measured. */
export interface VncSessionStats {
  /** The encoding of the last rectangle that painted: `raw`, `tight`, `tightJpeg`, `zrle`… */
  encoding: string | null;
  /** The level the tab chose (`auto` while it measures the link). */
  quality: string;
  /** The level in force (`lossless`, `high`, `medium`, `low`). */
  level: string;
  /** The auto controller's smoothed throughput, in bytes per second. */
  throughputBps: number | null;
  /** The last fence's round trip, in milliseconds (R7). */
  roundTripMs: number | null;
  /** The smoothed time the session spends decoding one update, in milliseconds. */
  decodeMs: number | null;
  /** The last request-to-update time, in milliseconds (only measured while the server waits). */
  requestToUpdateMs: number | null;
  /** R14: a fast round trip with slow updates, held long enough to say the server is the bottleneck. */
  serverBound: boolean;
  /** R12: whether clipboard sharing is enabled on this session. */
  clipboardEnabled: boolean;
  /** R12: whether the server negotiated Extended Clipboard (UTF-8). */
  clipboardExtended: boolean;
  /** R12: whether the server reports clipboard exchange as available (`-318`). */
  clipboardAvailable: boolean;
  /** R12: whether classic Latin-1 encoding replaced any character outside Latin-1 with `'?'`. */
  clipboardLatin1Replaced: boolean;
}

/** A finite, non-negative number, or null. */
function measurement(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function label(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A poll's answer, normalized; null when the session is not live (or the answer is not one). */
export function sessionStatsOf(value: unknown): VncSessionStats | null {
  if (typeof value !== "object" || value === null) return null;
  const answer = value as Record<string, unknown>;
  return {
    encoding: label(answer.encoding),
    quality: label(answer.quality) ?? "auto",
    level: label(answer.level) ?? "medium",
    throughputBps: measurement(answer.throughputBps),
    roundTripMs: measurement(answer.roundTripMs),
    decodeMs: measurement(answer.decodeMs),
    requestToUpdateMs: measurement(answer.requestToUpdateMs),
    serverBound: answer.serverBound === true,
    clipboardEnabled: answer.clipboardEnabled === true,
    clipboardExtended: answer.clipboardExtended === true,
    clipboardAvailable: answer.clipboardAvailable !== false,
    clipboardLatin1Replaced: answer.clipboardLatin1Replaced === true,
  };
}

/** Whether two polls say the same (a new object every second must not re-render the HUD). */
export function sameVncStats(a: VncSessionStats | null, b: VncSessionStats | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.encoding === b.encoding &&
    a.quality === b.quality &&
    a.level === b.level &&
    a.throughputBps === b.throughputBps &&
    a.roundTripMs === b.roundTripMs &&
    a.decodeMs === b.decodeMs &&
    a.requestToUpdateMs === b.requestToUpdateMs &&
    a.serverBound === b.serverBound &&
    a.clipboardEnabled === b.clipboardEnabled &&
    a.clipboardExtended === b.clipboardExtended &&
    a.clipboardAvailable === b.clipboardAvailable &&
    a.clipboardLatin1Replaced === b.clipboardLatin1Replaced
  );
}

/** What the session of `id` measured (R14); null when it is not live. */
export async function vncSessionStats(id: string): Promise<VncSessionStats | null> {
  return sessionStatsOf(await invoke<unknown>("vnc_stats", { id }));
}

/** A throughput as the HUD shows it: bytes per second, in the largest unit that fits. */
export function formatThroughput(bytesPerSecond: number | null): string {
  if (bytesPerSecond === null || !Number.isFinite(bytesPerSecond) || bytesPerSecond < 0) return HUD_UNKNOWN;
  return `${formatBytes(bytesPerSecond)}/s`;
}
