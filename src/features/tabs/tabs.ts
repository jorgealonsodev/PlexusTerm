import type { PathOrigin } from "../drop/pathDrag";
import { targetTitle, type SessionTarget } from "../sessions/types";
import { isRemoteDesktop } from "../rdp/rdpTarget";
import type { ViewerPosition } from "../settings/settings";
import {
  closePane,
  leaf,
  MAX_PANES,
  neighbour,
  paneIds,
  setRatio,
  splitPane,
  swapPanes,
  type FocusDirection,
  type PaneLayout,
  type SplitDirection,
} from "../panes/paneLayout";
import { findGroup, gatherGroups, groupAfterMove, lastOfGroup, sameGroup, type TabGroup } from "./tabGroups";

/** An AI chat pane (S9) and the terminal pane its commands are inserted into. */
export interface ChatLink {
  terminalPaneId: string;
  /** Terminal selection when the chat opened, offered with its first question ("" for none). */
  selection: string;
  /** A question already typed in the chat when it opens (a failed command to explain). */
  question?: string;
}

/** A file viewer pane: the file it shows and the terminal pane it opened next to. */
export interface ViewerLink {
  terminalPaneId: string;
  path: string;
  /** Where the file is: this computer, or the SFTP session of an SSH tab. */
  origin: PathOrigin;
  /** Counts the files viewed in it, so viewing one again reads it again. */
  opened: number;
  /** "recording": an asciicast player (S6), read-only, kept apart from the file viewer. */
  kind?: "recording";
  /**
   * With Settings → Files → "Open files in tabs": every file viewed in it, in order, as tabs; `path`
   * and `origin` are the one shown. Absent without tabs (a new file replaces the shown one).
   */
  files?: ViewerFile[];
}

/** A file open in a tab of a file viewer. */
export interface ViewerFile {
  path: string;
  origin: PathOrigin;
  /** Counts the times it was viewed, so viewing it again reads it again. */
  opened: number;
}

const sameFile = (a: Pick<ViewerFile, "path" | "origin">, b: Pick<ViewerFile, "path" | "origin">) =>
  a.path === b.path && JSON.stringify(a.origin) === JSON.stringify(b.origin);

/** The files of a viewer: its tabs, or the one it shows. */
export const viewerFiles = (link: ViewerLink): ViewerFile[] =>
  link.files ?? [{ path: link.path, origin: link.origin, opened: link.opened }];

export interface Tab {
  key: string;
  /** The title the shell or the user gave the tab; until then the target's title is shown. */
  title: string;
  /** False while `title` is still the target's default title (shown in the current language). */
  renamed?: boolean;
  target: SessionTarget;
  /**
   * Split panes of the tab; every pane runs its own terminal for `target`, except the
   * panes listed in `chats`, which are AI chats.
   */
  layout: PaneLayout;
  focusedPane: string;
  /** AI chat panes by pane id; at most one per terminal pane. */
  chats: Record<string, ChatLink>;
  /** File viewer panes (and recording players) by pane id; at most one of each per terminal pane. */
  viewers?: Record<string, ViewerLink>;
  /** The colour the user gave the tab (#rrggbb), to tell tabs apart. */
  color?: string;
  /** The saved session the tab was opened from: tabs.json refers to it instead of saving its login. */
  savedId?: string;
  /** The group the tab is in (see tabGroups.ts); the tabs of a group always sit together. */
  group?: TabGroup;
  /**
   * The pane shown alone, filling the tab (zoomed); the others stay open out of sight. Cleared when
   * the layout changes or another pane gets the focus. Not saved in tabs.json.
   */
  zoomedPane?: string;
}

/** A pane that runs a terminal (not an AI chat, a file viewer or a remote desktop). */
export const isTerminalPane = (tab: Tab, paneId: string) =>
  !isRemoteDesktop(tab.target) && !tab.chats[paneId] && !tab.viewers?.[paneId];

/** The terminal of a pane: itself, or the terminal an AI chat or a file viewer belongs to. */
export const terminalOf = (tab: Tab, paneId: string) =>
  tab.chats[paneId]?.terminalPaneId ?? tab.viewers?.[paneId]?.terminalPaneId ?? paneId;

/** The terminal of the focused pane. */
export const terminalPaneOf = (tab: Tab) => terminalOf(tab, tab.focusedPane);

/**
 * What opening the AI chat does in a tab: open one, focus one, go back to the terminal, or nothing
 * (full tab, or a remote desktop, which has no terminal to talk about).
 */
export type ChatAction =
  | { kind: "open"; terminalPaneId: string }
  | { kind: "focus"; paneId: string }
  | { kind: "terminal"; paneId: string }
  | { kind: "full" }
  | { kind: "unavailable" };

export function chatAction(tab: Tab): ChatAction {
  if (isRemoteDesktop(tab.target)) return { kind: "unavailable" };
  // From a file viewer, the chat is its terminal's.
  const focused = tab.viewers?.[tab.focusedPane]?.terminalPaneId ?? tab.focusedPane;
  const link = tab.chats[focused];
  if (link) return { kind: "terminal", paneId: link.terminalPaneId };
  const existing = Object.keys(tab.chats).find((id) => tab.chats[id].terminalPaneId === focused);
  if (existing) return { kind: "focus", paneId: existing };
  if (paneIds(tab.layout).length >= MAX_PANES) return { kind: "full" };
  return { kind: "open", terminalPaneId: focused };
}

export interface TabsState {
  tabs: Tab[];
  activeKey: string | null;
  nextSeq: number;
  nextPaneSeq: number;
}

export type TabsAction =
  /** Opens a tab and makes it active; with `group`, it joins the end of that group when it exists (PLX-39). */
  | { type: "open"; target: SessionTarget; savedId?: string; group?: string }
  /**
   * Tabs read back from tabs.json at startup (see `planRestore`), added after the open ones; their
   * keys and pane ids follow `nextSeq` and `nextPaneSeq`.
   */
  | { type: "restore"; tabs: Tab[]; activeKey: string | null }
  | { type: "close"; key: string }
  | { type: "closeOthers"; key: string }
  | { type: "closeRight"; key: string }
  | { type: "closeAll" }
  | { type: "activate"; key: string }
  /**
   * Puts a tab at index `to` of the tab list (dragged in the tab bar or DEV mode's column). It
   * joins `group` when given (dropped on the group's name), else see `groupAfterMove`.
   */
  | { type: "move"; key: string; to: number; group?: string }
  | { type: "rename"; key: string; title: string }
  /** A new tab for the same target, with the same colour. */
  | { type: "duplicate"; key: string }
  | { type: "setColor"; key: string; color: string | null }
  /**
   * Puts a tab in the group called `name` (null: takes it out of its group). An existing group, by
   * name in any case, gets the tab at its end; a new one is made with `color`.
   */
  | { type: "setGroup"; key: string; name: string | null; color?: string }
  /** Renames a group; nothing changes when another group already has the name. */
  | { type: "renameGroup"; name: string; to: string }
  | { type: "setGroupColor"; name: string; color: string | null }
  /** Folds a group in the DEV column (its tabs out of sight), or unfolds it. */
  | { type: "setGroupCollapsed"; name: string; collapsed: boolean }
  /**
   * Moves every tab of a group, in order, before the tab `before` (before its whole group when it
   * is in one, so no group is split), or to the end when null.
   */
  | { type: "moveGroup"; name: string; before: string | null }
  /** Takes every tab of a group out of it; the tabs keep their places. */
  | { type: "ungroup"; name: string }
  | { type: "split"; key: string; direction: SplitDirection }
  /** The AI chat key (S9): see `chatAction`. */
  | { type: "openChat"; key: string; selection: string; question?: string }
  /** Shows a file in the viewer of the focused terminal, opening one at its left if it has none. */
  /** `position` places a new viewer next to its terminal; "left" when omitted. */
  /** `tabs`: the file joins the viewer's tabs instead of replacing the shown one. */
  | { type: "openViewer"; key: string; path: string; origin: PathOrigin; position?: ViewerPosition; tabs?: boolean }
  /** Shows the file of tab `index` of a file viewer. */
  | { type: "selectViewerFile"; key: string; paneId: string; index: number }
  /** Closes tab `index` of a file viewer; its last one closes the viewer. */
  | { type: "closeViewerFile"; key: string; paneId: string; index: number }
  /** Plays a recording (a local `.cast` file) in the player of the focused terminal, opening one at its right if it has none. */
  | { type: "openPlayer"; key: string; path: string; position?: ViewerPosition }
  | { type: "closePane"; key: string; paneId: string }
  | { type: "focusPane"; key: string; paneId: string }
  | { type: "focusDirection"; key: string; direction: FocusDirection }
  /** Zooms the focused pane (see `Tab.zoomedPane`), or shows the whole layout again. */
  | { type: "toggleZoom"; key: string }
  /** Exchanges the focused pane with its neighbour in `direction`, or with the next pane (wrapping). */
  | { type: "swapPane"; key: string; direction: FocusDirection | "next" }
  | { type: "resizeSplit"; key: string; splitId: string; ratio: number };

export const initialTabs: TabsState = { tabs: [], activeKey: null, nextSeq: 1, nextPaneSeq: 1 };

function closeTab(state: TabsState, key: string): TabsState {
  const index = state.tabs.findIndex((t) => t.key === key);
  if (index === -1) return state;
  const tabs = state.tabs.filter((t) => t.key !== key);
  if (state.activeKey !== key) return { ...state, tabs };
  const neighbourTab = tabs[index] ?? tabs[index - 1] ?? null;
  return { ...state, tabs, activeKey: neighbourTab?.key ?? null };
}

/** The tab with its whole layout on screen (no zoomed pane). */
function unzoomed(tab: Tab): Tab {
  if (tab.zoomedPane === undefined) return tab;
  const { zoomedPane: _zoomed, ...rest } = tab;
  return rest;
}

/** The pane the focused one swaps places with; null when there is none. */
function swapTarget(tab: Tab, direction: FocusDirection | "next"): string | null {
  if (direction !== "next") return neighbour(tab.layout, tab.focusedPane, direction);
  const ids = paneIds(tab.layout);
  if (ids.length < 2) return null;
  return ids[(ids.indexOf(tab.focusedPane) + 1) % ids.length];
}

/** Applies `fn` to one tab; returns the same state when the tab is unknown or unchanged. */
function updateTab(state: TabsState, key: string, fn: (tab: Tab) => Tab): TabsState {
  const tab = state.tabs.find((t) => t.key === key);
  if (!tab) return state;
  const next = fn(tab);
  return next === tab ? state : { ...state, tabs: state.tabs.map((t) => (t === tab ? next : t)) };
}

/**
 * Shows `file` in the focused terminal's viewer of the same kind (file viewer or recording
 * player), opening one at `position` of the terminal if it has none.
 */
function openLinked(
  state: TabsState,
  key: string,
  file: Pick<ViewerLink, "path" | "origin" | "kind">,
  position: ViewerPosition,
  tabs = false,
): TabsState {
  const tab = state.tabs.find((t) => t.key === key);
  // A remote desktop has no terminal to view files or recordings next to.
  if (!tab || isRemoteDesktop(tab.target)) return state;
  const terminalPaneId = terminalPaneOf(tab);
  const viewers = tab.viewers ?? {};
  const existing = Object.keys(viewers).find(
    (id) => viewers[id].terminalPaneId === terminalPaneId && viewers[id].kind === file.kind,
  );
  const opened = (existing ? viewers[existing].opened : 0) + 1;
  const link: ViewerLink = { terminalPaneId, path: file.path, origin: file.origin, opened };
  if (file.kind) link.kind = file.kind;
  if (tabs && !file.kind) {
    const before = existing ? viewerFiles(viewers[existing]) : [];
    const at = before.findIndex((f) => sameFile(f, file));
    link.files =
      at < 0
        ? [...before, { path: file.path, origin: file.origin, opened: 1 }]
        : before.map((f, i) => (i === at ? { ...f, opened: f.opened + 1 } : f));
  }
  if (existing) {
    // The viewer gets the focus: a zoom on another pane ends.
    return updateTab(state, tab.key, (t) => ({
      ...(t.zoomedPane === existing ? t : unzoomed(t)),
      focusedPane: existing,
      viewers: { ...viewers, [existing]: link },
    }));
  }
  const pane = `pane-${state.nextPaneSeq}`;
  const layout = splitPane(
    tab.layout,
    terminalPaneId,
    position === "below" ? "column" : "row",
    pane,
    position === "left" ? "before" : "after",
  );
  if (layout === tab.layout) return state;
  return {
    ...updateTab(state, tab.key, (t) => ({ ...unzoomed(t), layout, focusedPane: pane, viewers: { ...viewers, [pane]: link } })),
    nextPaneSeq: state.nextPaneSeq + 1,
  };
}

/** `tab` without its group. */
function withoutGroup(tab: Tab): Tab {
  const { group: _old, ...rest } = tab;
  return rest;
}

/** `tabs` with the tab at `index` moved to `to` (an index of the result). */
function moved(tabs: readonly Tab[], from: number, to: number): Tab[] {
  const next = tabs.filter((_, i) => i !== from);
  next.splice(to, 0, tabs[from]);
  return next;
}

/** The state with `tabs`, each group's tabs gathered together. */
const withTabs = (state: TabsState, tabs: Tab[]): TabsState => ({ ...state, tabs: gatherGroups(tabs) });

/** Applies `fn` to the tabs of the group called `name`. */
function updateGroup(state: TabsState, name: string, fn: (tab: Tab) => Tab): TabsState {
  if (!findGroup(state.tabs, name)) return state;
  return { ...state, tabs: state.tabs.map((t) => (t.group && sameGroup(t.group.name, name) ? fn(t) : t)) };
}

/** What the tab bar shows: the given title, or the target's title in the current language. */
export const tabTitle = (tab: Tab) => (tab.renamed === false ? targetTitle(tab.target) : tab.title);

export function tabsReducer(state: TabsState, action: TabsAction): TabsState {
  switch (action.type) {
    case "open": {
      const pane = `pane-${state.nextPaneSeq}`;
      const tab: Tab = {
        key: `tab-${state.nextSeq}`,
        title: targetTitle(action.target),
        renamed: false,
        target: action.target,
        layout: leaf(pane),
        focusedPane: pane,
        chats: {},
        viewers: {},
        ...(action.savedId ? { savedId: action.savedId } : {}),
      };
      const opened: TabsState = {
        tabs: [...state.tabs, tab],
        activeKey: tab.key,
        nextSeq: state.nextSeq + 1,
        nextPaneSeq: state.nextPaneSeq + 1,
      };
      return action.group && findGroup(state.tabs, action.group)
        ? tabsReducer(opened, { type: "setGroup", key: tab.key, name: action.group })
        : opened;
    }
    case "restore": {
      if (action.tabs.length === 0) return state;
      const keys = new Set(state.tabs.map((t) => t.key));
      const panes = new Set(state.tabs.flatMap((t) => paneIds(t.layout)));
      const added = action.tabs.flatMap((t) => paneIds(t.layout));
      // Built for another state (ids already in use): nothing is added rather than two tabs sharing an id.
      if (action.tabs.some((t) => keys.has(t.key)) || added.some((id) => panes.has(id))) return state;
      const activeKey = action.tabs.some((t) => t.key === action.activeKey) ? action.activeKey : action.tabs[0].key;
      return {
        tabs: gatherGroups([...state.tabs, ...action.tabs]),
        activeKey,
        nextSeq: state.nextSeq + action.tabs.length,
        nextPaneSeq: state.nextPaneSeq + added.length,
      };
    }
    case "close":
      return closeTab(state, action.key);
    case "closeOthers": {
      const tab = state.tabs.find((t) => t.key === action.key);
      return tab ? { ...state, tabs: [tab], activeKey: tab.key } : state;
    }
    case "closeRight": {
      const index = state.tabs.findIndex((t) => t.key === action.key);
      if (index === -1) return state;
      const tabs = state.tabs.slice(0, index + 1);
      const activeKey = tabs.some((t) => t.key === state.activeKey) ? state.activeKey : action.key;
      return { ...state, tabs, activeKey };
    }
    case "closeAll":
      return { ...state, tabs: [], activeKey: null };
    case "move": {
      const from = state.tabs.findIndex((t) => t.key === action.key);
      const to = Math.max(0, Math.min(action.to, state.tabs.length - 1));
      const joined = action.group === undefined ? undefined : findGroup(state.tabs, action.group);
      if (from === -1 || (from === to && !joined)) return state;
      const tabs = moved(state.tabs, from, to);
      const group = joined ?? groupAfterMove(tabs, to);
      const tab = tabs[to];
      if (group !== tab.group) tabs[to] = group ? { ...tab, group } : withoutGroup(tab);
      return withTabs(state, tabs);
    }
    case "activate":
      return state.tabs.some((t) => t.key === action.key)
        ? { ...state, activeKey: action.key }
        : state;
    case "duplicate": {
      const tab = state.tabs.find((t) => t.key === action.key);
      if (!tab) return state;
      const next = tabsReducer(state, { type: "open", target: tab.target, savedId: tab.savedId });
      if (!tab.color && !tab.group) return next;
      const key = next.activeKey!;
      return withTabs(next, updateTab(next, key, (t) => ({ ...t, ...(tab.color ? { color: tab.color } : {}), ...(tab.group ? { group: tab.group } : {}) })).tabs);
    }
    case "setGroup": {
      const from = state.tabs.findIndex((t) => t.key === action.key);
      if (from === -1) return state;
      const tab = state.tabs[from];
      const own = tab.group;
      if (action.name === null) {
        if (!own) return state;
        // It leaves after the group's other tabs.
        const last = lastOfGroup(state.tabs, own.name);
        const tabs = moved(state.tabs, from, last);
        tabs[last] = withoutGroup(tab);
        return withTabs(state, tabs);
      }
      if (own && sameGroup(own.name, action.name)) return state;
      const existing = findGroup(state.tabs, action.name);
      if (!existing) {
        // A new group sits above the tabs in no group (PLX-36): before the first of them, unless it is already.
        const group: TabGroup = { name: action.name, ...(action.color ? { color: action.color } : {}) };
        const others = state.tabs.filter((t) => t !== tab);
        const firstLoose = others.findIndex((t) => !t.group);
        const at = firstLoose === -1 || firstLoose >= from ? from : firstLoose;
        return withTabs(state, [...others.slice(0, at), { ...tab, group }, ...others.slice(at)]);
      }
      // It joins at the end of the group.
      const last = lastOfGroup(state.tabs, existing.name);
      const tabs = moved(state.tabs, from, from < last ? last : last + 1);
      return withTabs(state, tabs.map((t) => (t === tab ? { ...t, group: existing } : t)));
    }
    case "renameGroup": {
      const own = findGroup(state.tabs, action.name);
      const taken = findGroup(state.tabs, action.to);
      if (!own || (taken && !sameGroup(taken.name, own.name)) || own.name === action.to) return state;
      const group = { ...own, name: action.to };
      return updateGroup(state, action.name, (t) => ({ ...t, group }));
    }
    case "setGroupColor": {
      const own = findGroup(state.tabs, action.name);
      if (!own || (own.color ?? null) === action.color) return state;
      const { color: _old, ...rest } = own;
      const group = action.color ? { ...rest, color: action.color } : rest;
      return updateGroup(state, action.name, (t) => ({ ...t, group }));
    }
    case "setGroupCollapsed": {
      const own = findGroup(state.tabs, action.name);
      if (!own || (own.collapsed ?? false) === action.collapsed) return state;
      const { collapsed: _old, ...rest } = own;
      const group = action.collapsed ? { ...rest, collapsed: true } : rest;
      return updateGroup(state, action.name, (t) => ({ ...t, group }));
    }
    case "moveGroup": {
      const own = findGroup(state.tabs, action.name);
      if (!own) return state;
      const inGroup = (t: Tab) => !!t.group && sameGroup(t.group.name, own.name);
      const members = state.tabs.filter(inGroup);
      const rest = state.tabs.filter((t) => !inGroup(t));
      let at = action.before === null ? rest.length : rest.findIndex((t) => t.key === action.before);
      if (at === -1) return state;
      // Before a tab inside another group: before that whole group.
      const target = rest[at]?.group;
      if (target) at = rest.findIndex((t) => t.group && sameGroup(t.group.name, target.name));
      const tabs = [...rest.slice(0, at), ...members, ...rest.slice(at)];
      return tabs.every((t, i) => t === state.tabs[i]) ? state : { ...state, tabs };
    }
    case "ungroup":
      return updateGroup(state, action.name, withoutGroup);
    case "setColor":
      return updateTab(state, action.key, (tab) => {
        if ((tab.color ?? null) === action.color) return tab;
        const { color: _old, ...rest } = tab;
        return action.color ? { ...rest, color: action.color } : rest;
      });
    case "rename": {
      // Programs set the same title again and again (prompts, AI tools): nothing to re-render.
      const tab = state.tabs.find((t) => t.key === action.key);
      if (!tab || (tab.title === action.title && tab.renamed)) return state;
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.key === action.key ? { ...t, title: action.title, renamed: true } : t)),
      };
    }
    case "split": {
      // A remote desktop tab has exactly one pane (R5).
      if (state.tabs.some((t) => t.key === action.key && isRemoteDesktop(t.target))) return state;
      const pane = `pane-${state.nextPaneSeq}`;
      const next = updateTab(state, action.key, (tab) => {
        const layout = splitPane(tab.layout, tab.focusedPane, action.direction, pane);
        return layout === tab.layout ? tab : { ...unzoomed(tab), layout, focusedPane: pane };
      });
      return next === state ? state : { ...next, nextPaneSeq: state.nextPaneSeq + 1 };
    }
    case "openChat": {
      const tab = state.tabs.find((t) => t.key === action.key);
      if (!tab) return state;
      const next = chatAction(tab);
      if (next.kind === "full" || next.kind === "unavailable") return state;
      if (next.kind !== "open") return tabsReducer(state, { type: "focusPane", key: tab.key, paneId: next.paneId });
      const pane = `pane-${state.nextPaneSeq}`;
      const layout = splitPane(tab.layout, next.terminalPaneId, "column", pane);
      if (layout === tab.layout) return state;
      const link: ChatLink = { terminalPaneId: next.terminalPaneId, selection: action.selection };
      if (action.question) link.question = action.question;
      const chats = { ...tab.chats, [pane]: link };
      return {
        ...updateTab(state, tab.key, (t) => ({ ...unzoomed(t), layout, focusedPane: pane, chats })),
        nextPaneSeq: state.nextPaneSeq + 1,
      };
    }
    case "openViewer":
      return openLinked(state, action.key, { path: action.path, origin: action.origin }, action.position ?? "left", action.tabs);
    case "selectViewerFile":
    case "closeViewerFile": {
      const tab = state.tabs.find((t) => t.key === action.key);
      const link = tab?.viewers?.[action.paneId];
      const files = link?.files;
      if (!tab || !link || !files?.[action.index]) return state;
      const shownAt = files.findIndex((f) => sameFile(f, link));
      let left = files;
      let show = action.index;
      if (action.type === "closeViewerFile") {
        left = files.filter((_, i) => i !== action.index);
        if (left.length === 0) return tabsReducer(state, { type: "closePane", key: tab.key, paneId: action.paneId });
        // The shown tab stays shown; closing it shows the one that takes its place, else the one before.
        show = shownAt === action.index ? Math.min(action.index, left.length - 1) : left.findIndex((f) => sameFile(f, link));
      }
      const { path, origin } = left[show];
      return updateTab(state, tab.key, (t) => ({
        ...(t.zoomedPane === action.paneId ? t : unzoomed(t)),
        focusedPane: action.paneId,
        viewers: { ...t.viewers, [action.paneId]: { ...link, path, origin, files: left } },
      }));
    }
    case "openPlayer":
      return openLinked(state, action.key, { path: action.path, origin: { kind: "local" }, kind: "recording" }, action.position ?? "right");
    case "closePane": {
      const tab = state.tabs.find((t) => t.key === action.key);
      if (!tab) return state;
      // A terminal's chat and viewer panes go with it.
      const viewers = tab.viewers ?? {};
      const closing = [
        action.paneId,
        ...Object.keys(tab.chats).filter((id) => tab.chats[id].terminalPaneId === action.paneId),
        ...Object.keys(viewers).filter((id) => viewers[id].terminalPaneId === action.paneId),
      ];
      let layout: PaneLayout | null = tab.layout;
      for (const id of closing) layout = layout && closePane(layout, id);
      if (layout === null) return closeTab(state, tab.key);
      if (layout === tab.layout) return state;
      let focusedPane = tab.focusedPane;
      const linkOf = tab.chats[action.paneId] ?? viewers[action.paneId];
      if (linkOf && focusedPane === action.paneId) {
        // A closed chat or viewer gives the focus back to its terminal.
        focusedPane = linkOf.terminalPaneId;
      } else if (closing.includes(focusedPane)) {
        // Focus the pane that now sits where the closed one was in visual order.
        const index = paneIds(tab.layout).indexOf(action.paneId);
        const remaining = paneIds(layout);
        focusedPane = remaining[Math.min(index, remaining.length - 1)];
      }
      const chats = Object.fromEntries(Object.entries(tab.chats).filter(([id]) => !closing.includes(id)));
      const keptViewers = Object.fromEntries(Object.entries(viewers).filter(([id]) => !closing.includes(id)));
      return updateTab(state, tab.key, (t) => ({ ...unzoomed(t), layout: layout!, focusedPane, chats, viewers: keptViewers }));
    }
    case "focusPane":
      return updateTab(state, action.key, (tab) =>
        tab.focusedPane !== action.paneId && paneIds(tab.layout).includes(action.paneId)
          ? { ...unzoomed(tab), focusedPane: action.paneId }
          : tab,
      );
    case "focusDirection":
      return updateTab(state, action.key, (tab) => {
        const target = neighbour(tab.layout, tab.focusedPane, action.direction);
        return target ? { ...unzoomed(tab), focusedPane: target } : tab;
      });
    case "toggleZoom":
      return updateTab(state, action.key, (tab) => {
        if (tab.zoomedPane !== undefined) return unzoomed(tab);
        return paneIds(tab.layout).length > 1 ? { ...tab, zoomedPane: tab.focusedPane } : tab;
      });
    case "swapPane":
      return updateTab(state, action.key, (tab) => {
        const target = swapTarget(tab, action.direction);
        const layout = target ? swapPanes(tab.layout, tab.focusedPane, target) : tab.layout;
        return layout === tab.layout ? tab : { ...unzoomed(tab), layout };
      });
    case "resizeSplit":
      return updateTab(state, action.key, (tab) => {
        const layout = setRatio(tab.layout, action.splitId, action.ratio);
        return layout === tab.layout ? tab : { ...tab, layout };
      });
  }
}
