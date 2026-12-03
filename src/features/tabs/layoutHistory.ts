/**
 * Layout history: the last MAX_LAYOUT_SNAPSHOTS layouts of the window's tabs, taken when tabs.json
 * is written, to bring back by hand a layout that was closed or changed. Kept in one file,
 * `layout-history.json`, next to tabs.json; each snapshot holds the same document tabs.json does,
 * written and read with the same sanitizer (tabsPersist.ts), so nothing secret is kept.
 */
import { targetTitle } from "../sessions/types";
import { readTabsDocument, type TabsDocument } from "./tabsPersist";

export const LAYOUT_HISTORY_VERSION = 1;
export const MAX_LAYOUT_SNAPSHOTS = 20;
/** At most one snapshot is taken in this time. */
export const LAYOUT_SNAPSHOT_INTERVAL_MS = 5 * 60_000;

export interface LayoutSnapshot {
  /** When it was taken (ms since the epoch); also tells snapshots apart. */
  at: number;
  tabs: TabsDocument;
}

/** What makes a layout: the tabs, their splits, groups and folders, but not which tab or pane has the focus. */
const layoutOf = (doc: TabsDocument) => JSON.stringify(doc.tabs.map(({ focused: _focused, ...tab }) => tab));

/**
 * `history` (newest first) with `doc` taken at `now` as the newest snapshot, the oldest dropped past
 * MAX_LAYOUT_SNAPSHOTS; null when nothing is taken: no tabs, the same layout as the newest snapshot,
 * or that snapshot is younger than LAYOUT_SNAPSHOT_INTERVAL_MS.
 */
export function recordLayout(history: readonly LayoutSnapshot[], doc: TabsDocument, now: number): LayoutSnapshot[] | null {
  if (doc.tabs.length === 0) return null;
  const newest = history[0];
  if (newest && (layoutOf(newest.tabs) === layoutOf(doc) || now - newest.at < LAYOUT_SNAPSHOT_INTERVAL_MS)) return null;
  return [{ at: now, tabs: doc }, ...history].slice(0, MAX_LAYOUT_SNAPSHOTS);
}

export const serializeLayoutHistory = (history: readonly LayoutSnapshot[]) =>
  JSON.stringify({ version: LAYOUT_HISTORY_VERSION, snapshots: history });

/** The snapshots in `json`, newest first; a missing, bad or foreign file has none. Unusable ones are dropped. */
export function parseLayoutHistory(json: string | null): LayoutSnapshot[] {
  if (json === null) return [];
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return [];
  }
  if (typeof value !== "object" || value === null) return [];
  const { version, snapshots } = value as { version?: unknown; snapshots?: unknown };
  if (version !== LAYOUT_HISTORY_VERSION || !Array.isArray(snapshots)) return [];
  const read: LayoutSnapshot[] = [];
  for (const raw of snapshots as unknown[]) {
    if (typeof raw !== "object" || raw === null) continue;
    const { at, tabs } = raw as { at?: unknown; tabs?: unknown };
    const doc = readTabsDocument(tabs);
    if (typeof at === "number" && Number.isFinite(at) && doc && !read.some((s) => s.at === at)) read.push({ at, tabs: doc });
  }
  return read.sort((a, b) => b.at - a.at).slice(0, MAX_LAYOUT_SNAPSHOTS);
}

/** `history` without the snapshot taken at `at`. */
export const removeLayoutSnapshot = (history: readonly LayoutSnapshot[], at: number) => history.filter((s) => s.at !== at);

export interface LayoutSummary {
  tabs: number;
  /** The groups' names, in tab order, once each. */
  groups: string[];
  /** Each tab's title: its saved session's name, or where it connects; a deleted session's tab has none. */
  titles: string[];
}

/** What a snapshot holds, to tell it apart in the list; `sessionName` names a saved session by id (null: deleted). */
export function summarizeLayout(doc: TabsDocument, sessionName: (id: string) => string | null): LayoutSummary {
  const groups: string[] = [];
  const titles: string[] = [];
  for (const { source, group } of doc.tabs) {
    if (group && !groups.includes(group.name)) groups.push(group.name);
    const title = "target" in source ? targetTitle(source.target) : sessionName(source.sessionId);
    if (title) titles.push(title);
  }
  return { tabs: doc.tabs.length, groups, titles };
}
