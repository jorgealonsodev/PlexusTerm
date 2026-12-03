import { stripAnsi } from "../terminal/output";
import { paneIds } from "../panes/paneLayout";
import { parseTabsDocument } from "./tabsPersist";

/**
 * What the terminals of the restored tabs showed, kept apart from tabs.json in `screens.json`
 * when Settings → General → "Restore what terminals showed" is on (off by default: terminal
 * output can hold secrets). Plain text only, capped per pane; tab sets never carry it.
 */

export const SCREENS_DOCUMENT_VERSION = 1;
/** Lines of a pane's scrollback kept, the newest ones. */
export const SCREEN_MAX_LINES = 1000;
/**
 * How often what the terminals show is saved while it changes: a save when the window closes may
 * not finish before PlexusTerm quits, so the file must already be close to up to date.
 */
export const SCREENS_SAVE_INTERVAL_MS = 5000;
/** UTF-8 bytes of a pane's saved text, at most. */
export const SCREEN_MAX_BYTES = 128 * 1024;

export interface ScreensDocument {
  version: typeof SCREENS_DOCUMENT_VERSION;
  /**
   * The exact tabs.json contents the screens were taken with: pane ids are only meaningful in it,
   * so screens saved with another tabs.json are not shown.
   */
  tabs: string;
  /** The text each terminal pane showed, by pane id of `tabs`. */
  panes: Record<string, string>;
}

/** Escape sequences (OSC 52 clipboard, titles, colours…) and control characters other than LF and Tab. */
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** Plain text that cannot act on a terminal when printed again: no escape sequences, no controls. */
export function sanitizeScreen(text: string): string {
  return stripAnsi(text).replace(CONTROLS, "");
}

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;

/** The last `SCREEN_MAX_LINES` lines within `SCREEN_MAX_BYTES`, without trailing blank lines. */
export function capScreen(text: string): string {
  const lines = text.split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  const kept = lines.slice(-SCREEN_MAX_LINES);
  let size = kept.reduce((sum, line) => sum + bytes(line) + 1, -1);
  while (kept.length > 1 && size > SCREEN_MAX_BYTES) size -= bytes(kept.shift()!) + 1;
  if (kept.length === 1 && size > SCREEN_MAX_BYTES) {
    // One line longer than the cap: its end, cut on a character boundary. Every character takes at
    // least one byte, so only its last SCREEN_MAX_BYTES code units can be kept (a cut surrogate pair
    // is dropped below).
    const tail = kept[0].slice(-SCREEN_MAX_BYTES);
    const whole = /^[\udc00-\udfff]/.test(tail) ? tail.slice(1) : tail;
    const chars = Array.from(whole);
    size = bytes(whole);
    let start = 0;
    while (size > SCREEN_MAX_BYTES) size -= bytes(chars[start++]);
    kept[0] = chars.slice(start).join("");
  }
  return kept.join("\n");
}

const clean = (text: string) => capScreen(sanitizeScreen(text));

/**
 * The screens to save with tabs.json `tabs` (null when there is none): each pane of its tabs that
 * `screenOf` gives text for, sanitized and capped; panes showing nothing are left out.
 */
export function snapshotScreens(tabs: string | null, screenOf: (paneId: string) => string | null): ScreensDocument | null {
  const doc = parseTabsDocument(tabs);
  if (!tabs || !doc) return null;
  const panes: Record<string, string> = {};
  for (const tab of doc.tabs) {
    for (const id of paneIds(tab.layout)) {
      const text = screenOf(id);
      const kept = text === null ? "" : clean(text);
      if (kept.trim() !== "") panes[id] = kept;
    }
  }
  return { version: SCREENS_DOCUMENT_VERSION, tabs, panes };
}

export const serializeScreens = (doc: ScreensDocument) => JSON.stringify(doc);

/** A saved screens.json, or null when it is missing or not one. */
export function parseScreensDocument(json: string | null): ScreensDocument | null {
  if (!json) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { version, tabs, panes } = value as Record<string, unknown>;
  if (version !== SCREENS_DOCUMENT_VERSION || typeof tabs !== "string") return null;
  if (typeof panes !== "object" || panes === null || Array.isArray(panes)) return null;
  const texts: Record<string, string> = {};
  for (const [id, text] of Object.entries(panes)) if (typeof text === "string") texts[id] = text;
  return { version, tabs, panes: texts };
}

/** The screens of `doc` by saved pane id, sanitized again; none when taken with another tabs.json. */
export function screensFor(doc: ScreensDocument | null, tabs: string | null): Record<string, string> {
  if (!doc || tabs === null || doc.tabs !== tabs) return {};
  const screens: Record<string, string> = {};
  for (const [id, text] of Object.entries(doc.panes)) {
    const kept = clean(text);
    if (kept.trim() !== "") screens[id] = kept;
  }
  return screens;
}

const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

/**
 * What a restored pane prints before its new shell starts: the saved lines dimmed, then `separator`.
 * The separators of earlier restores, saved with the screen, are dropped: only the last one shows.
 */
export function restoredScreenOutput(text: string, separator: string): string {
  const mark = sanitizeScreen(separator);
  const kept = clean(text)
    .split("\n")
    .filter((line) => line.trim() !== mark.trim())
    .join("\n");
  if (kept.trim() === "") return "";
  return `${DIM}${kept.split("\n").join("\r\n")}\r\n${RESET}${DIM}${mark}${RESET}\r\n`;
}
