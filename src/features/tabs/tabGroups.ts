/**
 * Tab groups: tabs put under a name and a colour, like a browser's tab groups, to tell which
 * project each tab belongs to. A group is the tabs that carry it (`Tab.group`): it has no other
 * record, and it is gone when its last tab closes or leaves it. Its tabs always sit together.
 */
import { TOOLBAR_COLORS } from "../toolbar/toolbarColor";
import type { Tab } from "./tabs";

export const MAX_GROUP_NAME = 80;

export interface TabGroup {
  name: string;
  /** #rrggbb; without it the group shows in a neutral colour. */
  color?: string;
  /** Folded in the DEV column: its tabs are out of sight. */
  collapsed?: boolean;
}

/** Group names are compared regardless of case. */
export const sameGroup = (a: string, b: string) => a.toLocaleLowerCase() === b.toLocaleLowerCase();

/** The name as it is kept (trimmed), or null when it is empty or longer than MAX_GROUP_NAME. */
export function cleanGroupName(name: string): string | null {
  const trimmed = name.trim();
  return trimmed && trimmed.length <= MAX_GROUP_NAME ? trimmed : null;
}

/** The group called `name` among the tabs, as its tabs carry it. */
export const findGroup = (tabs: readonly Tab[], name: string): TabGroup | undefined =>
  tabs.find((tab) => tab.group && sameGroup(tab.group.name, name))?.group;

/** The index of the last tab of the group called `name`, or -1. */
export function lastOfGroup(tabs: readonly Tab[], name: string): number {
  for (let i = tabs.length - 1; i >= 0; i--) if (tabs[i].group && sameGroup(tabs[i].group!.name, name)) return i;
  return -1;
}

/**
 * The colour for a new group, as Settings choose: in turn (`cycle`), the first colour of the list
 * no group uses, else the first one; always the first one (`same`); or none (`none`, or no colours).
 */
export function nextGroupColor(
  tabs: readonly Pick<Tab, "group">[],
  mode: "cycle" | "same" | "none" = "cycle",
  colors: readonly string[] = TOOLBAR_COLORS.map(([, color]) => color),
): string | undefined {
  if (mode === "none" || colors.length === 0) return undefined;
  if (mode === "same") return colors[0];
  const used = new Set(tabs.map((tab) => tab.group?.color?.toLowerCase()));
  return colors.find((color) => !used.has(color.toLowerCase())) ?? colors[0];
}

/** The tabs in their order, each group's tabs gathered where its first tab is. */
export function gatherGroups(tabs: readonly Tab[]): Tab[] {
  const gathered: Tab[] = [];
  const done = new Set<string>();
  for (const tab of tabs) {
    if (!tab.group) {
      gathered.push(tab);
      continue;
    }
    const id = tab.group.name.toLocaleLowerCase();
    if (done.has(id)) continue;
    done.add(id);
    gathered.push(...tabs.filter((t) => t.group && sameGroup(t.group.name, tab.group!.name)));
  }
  return gathered.every((tab, i) => tab === tabs[i]) ? (tabs as Tab[]) : gathered;
}

/** A group and its tabs, or a single tab in no group, as the tab bar shows them in order. */
export interface GroupRun {
  group: TabGroup | null;
  tabs: Tab[];
}

export function groupRuns(tabs: readonly Tab[]): GroupRun[] {
  const runs: GroupRun[] = [];
  for (const tab of tabs) {
    const last = runs[runs.length - 1];
    if (tab.group && last?.group && sameGroup(last.group.name, tab.group.name)) last.tabs.push(tab);
    else runs.push({ group: tab.group ?? null, tabs: [tab] });
  }
  return runs;
}

/**
 * The group a tab dropped at `index` of `tabs` (the tab already there) belongs to: the group of
 * the tabs on both sides when they share one; its own group while it stays next to it; else none.
 */
export function groupAfterMove(tabs: readonly Tab[], index: number): TabGroup | undefined {
  const tab = tabs[index];
  const before = tabs[index - 1]?.group;
  const after = tabs[index + 1]?.group;
  if (before && after && sameGroup(before.name, after.name)) return before;
  const own = tab.group;
  if (own && [before, after].some((g) => g && sameGroup(g.name, own.name))) return own;
  return undefined;
}
