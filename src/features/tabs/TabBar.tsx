import { Fragment, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { useT } from "../../i18n/i18n";
import { ContextMenu, type ContextMenuItem } from "../menu/ContextMenu";
import { InlineRename, useHoverF2 } from "../common/InlineRename";
import { ColorMenu } from "../toolbar/ColorMenu";
import { ChevronDown, ChevronRight, Code, Lock, Monitor, MonitorOff, MonitorX, Share2 } from "lucide-react";
import { CliIcon, cliName } from "../devmode/CliIcon";
import { titleWithoutCliMark } from "../devmode/devMode";
import { mostUrgent, type AgentState } from "../devmode/agentState";
import { clampTabColumnWidth, TAB_COLUMN_MAX_WIDTH, TAB_COLUMN_MIN_WIDTH } from "../settings/settings";
import { DRAG_THRESHOLD } from "../drop/pathDrag";
import { tabTitle, type Tab } from "./tabs";
import { isRemoteDesktop } from "../rdp/rdpTarget";
import type { RdpTabStatus } from "../rdp/rdpSession";
import { qualityLabel, scalingLabel, VNC_QUALITY_CHOICES, VNC_SCALING_CHOICES, vncQualityFromSaved, type VncMenuState, type VncQualityChoice } from "../vnc/vncStats";
import type { VncScaling } from "../vnc/vncTarget";
import { groupRuns, sameGroup, type TabGroup } from "./tabGroups";

/** A terminal of a DEV tab that hides some, as the column lists it; `shown`: the one on screen. */
interface PaneRow {
  id: string;
  title: string;
  folder: string | null;
  shown: boolean;
}

interface TabBarProps {
  tabs: Tab[];
  activeKey: string | null;
  /** Tabs whose output is being logged to a file. */
  logging?: ReadonlySet<string>;
  /** Tabs where a program asked for attention (bell, desktop notification) out of sight. */
  attention?: ReadonlySet<string>;
  /** Tabs in DEV mode (S10). */
  dev?: ReadonlySet<string>;
  /** Tabs whose AI CLI is working: a spinner shows it. */
  busy?: ReadonlySet<string>;
  /**
   * The state of each DEV tab's AI agent (S2): working shows the spinner, blocked and done a mark;
   * a group's name shows the most urgent state of its tabs.
   */
  agents?: ReadonlyMap<string, AgentState>;
  /** DEV mode's layout (S13): a column of rows, each with its CLI's icon and project folder. */
  column?: boolean;
  /** The column folded to a narrow strip of its rows' icons, each titled with its tab's title. */
  collapsed?: boolean;
  /** What the column shows of each tab: the CLI it runs (null for none) and its project folder's name. */
  details?: ReadonlyMap<string, { cli: string | null; folder: string | null }>;
  /**
   * In the column: the terminals of a DEV tab that keeps some out of sight, listed under its row by
   * tab key; `shown` marks the one on screen.
   */
  hiddenPanes?: ReadonlyMap<string, readonly PaneRow[]>;
  /** A hidden terminal of the column was clicked: the tab shows it instead. */
  onShowPane?: (key: string, pane: string) => void;
  /** A hidden terminal's close button (or middle click). */
  onClosePane?: (key: string, pane: string) => void;
  /** The column's width dragged by the user; null keeps the default width. */
  columnWidth?: number | null;
  /** The column's edge was dragged to a width, or double-clicked (null: back to the default). */
  onColumnWidthChange?: (width: number | null) => void;
  onActivate: (key: string) => void;
  onClose: (key: string) => void;
  onNew: () => void;
  /** Opens a new local terminal in the Settings starting folder (the + button's right-click menu). */
  onNewAtStart?: () => void;
  /** Right-click menu actions (the menu leaves out the ones not given). */
  /** Moves the tab, its sessions still running, to a new window. */
  onMoveToWindow?: (key: string) => void;
  onDuplicate?: (key: string) => void;
  onCloseOthers?: (key: string) => void;
  onCloseRight?: (key: string) => void;
  onCloseAll?: () => void;
  /** Shows the folder of a tab's terminal in the sidebar's Explorer (local and SSH tabs). */
  onShowInExplorer?: (key: string) => void;
  /**
   * Opens a remote desktop tab's desktop in the system's client (R15): RDP's client for an RDP tab,
   * the VNC viewer for a VNC tab (V10).
   */
  onOpenNative?: (key: string) => void;
  /** No RDP client was found (R16): an RDP tab's "Open in native client" is greyed out, saying why. */
  nativeClientMissing?: boolean;
  /** No VNC viewer was found (V10, R15): a VNC tab's "Open in native client" is greyed out, saying why. */
  vncNativeClientMissing?: boolean;
  /**
   * The connection of each RDP tab, by tab key (R14a): its icon shows it, and Sign out and
   * Disconnect are offered only while connected. A tab missing here is not connected.
   */
  rdpStatus?: ReadonlyMap<string, RdpTabStatus>;
  /**
   * Whether each RDP tab's remote clipboard holds files (R10c): only then does its menu offer
   * **Save copied files…**, so nothing is downloaded without that click.
   */
  rdpFiles?: ReadonlyMap<string, boolean>;
  /** Saves what an RDP tab's remote clipboard holds (R10c), into a folder the app asks for. */
  onRdpSaveFiles?: (key: string) => void;
  /** The tab menu's Sign out of a connected RDP tab (R14a); without it the menu has no such item. */
  onRdpSignOut?: (key: string) => void;
  /** The tab menu's Disconnect of a connected RDP tab (R14a): the remote session stays signed in. */
  onRdpDisconnect?: (key: string) => void;
  /** Sends Ctrl+Alt+Del to a connected RDP tab (R9): the local OS keeps the real chord. */
  onRdpCtrlAltDel?: (key: string) => void;
  /**
   * T27: shows a connected RDP or VNC tab in full screen (the tab becomes the active one), from its
   * menu and from the small button before its close button: nothing is drawn over the desktop.
   */
  onRdpFullScreen?: (key: string) => void;
  /**
   * The remote desktop tabs whose pane has the keyboard: each shows a lock, since the pane draws
   * nothing over the remote desktop.
   */
  rdpCaptured?: ReadonlySet<string>;
  /**
   * Whether each remote desktop shows its status HUD (R13, VNC R14). The menu offers the toggle for
   * every remote desktop, connected or not: it says which state it is in.
   */
  rdpHud?: ReadonlySet<string>;
  /** Shows or hides a remote desktop's status HUD (R13, VNC R14). */
  onRdpToggleHud?: (key: string) => void;
  /**
   * VNC (R9, R10): the level and the scaling each VNC tab shows now, by tab key. A tab missing here
   * starts at the ones its session saved.
   */
  vncView?: ReadonlyMap<string, VncMenuState>;
  /** Applies the level a VNC tab's menu picks to its live session (R9). */
  onVncQuality?: (key: string, quality: VncQualityChoice) => void;
  /** R10: how a VNC tab shows its desktop: resize the remote one, scale it, or 1:1 pixels. */
  onVncScaling?: (key: string, scaling: VncScaling) => void;
  /** R12: toggles shared clipboard on a live VNC session without reconnecting. */
  onVncToggleClipboard?: (key: string) => void;
  /** R13: toggles view-only mode on a live VNC session without reconnecting. */
  onVncToggleViewOnly?: (key: string) => void;
  /** R14b: requests a full non-incremental screen refresh on a live VNC session. */
  onVncRefresh?: (key: string) => void;
  /** R14b: saves a PNG screenshot of a live VNC session to a file. */
  onVncSaveScreenshot?: (key: string) => void;
  /** R14b: copies a screenshot of a live VNC session to the OS clipboard. */
  onVncCopyScreenshot?: (key: string) => void;
  /** Copies a tab's host address (SSH, Telnet and Mosh tabs). */
  onCopyHost?: (host: string) => void;
  /** Gives a tab a colour (null: none); without it the menu has no colour item. */
  onColor?: (key: string, color: string | null) => void;
  /**
   * A tab dragged to another place: `to` is its index in the new order; `group` when it was dropped
   * on a group's name, to join it. Without it tabs do not drag.
   */
  onMove?: (key: string, to: number, group?: string) => void;
  /** Puts a tab in a group (asks for its name); without it the menu has no group items. */
  onGroup?: (key: string) => void;
  /** Takes a tab out of its group. */
  onLeaveGroup?: (key: string) => void;
  /** A group's own menu (right-click on its name): rename it, colour it, ungroup its tabs. */
  onRenameGroup?: (name: string, next: string) => void;
  onGroupColor?: (name: string, color: string | null) => void;
  onUngroup?: (name: string) => void;
  /**
   * A group dragged by its name to another place: its tabs go before the tab `before` (the first
   * of a group or a tab in no group), or to the end when null. Without it groups do not drag.
   */
  onMoveGroup?: (name: string, before: string | null) => void;
  /**
   * The + at the end of a group's name (PLX-39): a new terminal in the group, as the bar's + opens
   * one (`atStart`: in the starting folder, from its menu). Without it group names have no +.
   */
  onNewInGroup?: (name: string, atStart: boolean) => void;
  /**
   * In the column: a click on a group's name folds it (all its tabs out of sight; the name is
   * marked while the active tab is among them) or unfolds it. Without it the names do not fold.
   */
  onToggleGroup?: (name: string) => void;
  /** Shared tabs and how many people are connected to each: the sharing mark shows it. */
  shared?: ReadonlyMap<string, number>;
  /** Opens the Share dialog of a tab (the menu's Share item and the sharing mark). */
  onShare?: (key: string) => void;
}

/**
 * The title of a DEV column row: without the CLI's mark, and none at all when all that is left is
 * the CLI's own name (the icon says it) and the row shows a folder; the CLI's name otherwise.
 */
function rowTitle(title: string, cli: string | null, hasFolder: boolean): string | null {
  if (!cli) return title;
  const rest = titleWithoutCliMark(title, cli, "");
  const nameOnly = !rest || [cli, cliName(cli)].some((name) => name.toLowerCase() === rest.toLowerCase());
  if (!nameOnly) return rest;
  return hasFolder ? null : cliName(cli);
}

/** The host a tab connects to (a remote desktop's too), or null for local and serial terminals. */
function hostOf(tab: Tab): string | null {
  const t = tab.target;
  if (t.type === "ssh" || t.type === "telnet" || t.type === "rdp") return t.host;
  if (t.type === "mosh") return t.ssh.host;
  return null;
}

export function TabBar(props: TabBarProps) {
  const { tabs, activeKey, logging, attention, dev, busy, agents, column = false, details, onActivate, onClose, onNew } = props;
  /** The mark of an agent's state; none for idle. `place` is the tab's or the group's class. */
  const agentMark = (state: AgentState | null | undefined, place: "tab" | "tab-group") => {
    if (state === "working") {
      // An SVG ring stays perfectly round while it turns, unlike a bordered box of odd pixel size.
      return (
        <span className={place === "tab" ? "tab__busy" : "tab-group__agent tab-group__agent--working"} role="img" aria-label={t("app.tabs.working")} title={t("app.tabs.working")}>
          <svg className="tab__busy-ring" viewBox="0 0 16 16" aria-hidden="true">
            <circle className="tab__busy-track" cx="8" cy="8" r="6" />
            <circle className="tab__busy-arc" cx="8" cy="8" r="6" pathLength={100} />
          </svg>
        </span>
      );
    }
    if (state !== "blocked" && state !== "done") return null;
    const label = t(state === "blocked" ? "app.tabs.agentBlocked" : "app.tabs.agentDone");
    return <span className={`${place}__agent ${place}__agent--${state}`} role="img" aria-label={label} title={label} />;
  };
  /** An RDP tab's icon (R14a): a spinner while connecting or reconnecting, red when it failed. */
  const rdpMark = (key: string) => {
    const status = props.rdpStatus?.get(key) ?? { state: "closed" as const };
    const label =
      status.state === "reconnecting" ? t("rdp.tab.reconnecting", { attempt: status.attempt }) : t(`rdp.tab.${status.state}`);
    const spinning = status.state === "connecting" || status.state === "reconnecting";
    return (
      <span className={`tab__rdp tab__rdp--${status.state}`} role="img" aria-label={label} title={label}>
        {spinning ? (
          <svg className="tab__busy-ring" viewBox="0 0 16 16" aria-hidden="true">
            <circle className="tab__busy-track" cx="8" cy="8" r="6" />
            <circle className="tab__busy-arc" cx="8" cy="8" r="6" pathLength={100} />
          </svg>
        ) : status.state === "failed" ? (
          <MonitorX size={12} aria-hidden="true" />
        ) : status.state === "connected" ? (
          <Monitor size={12} aria-hidden="true" />
        ) : (
          <MonitorOff size={12} aria-hidden="true" />
        )}
      </span>
    );
  };
  const folded = column && (props.collapsed ?? false);
  /** Groups fold only in the column, and only where the names can unfold them again. */
  const foldsGroup = (group: TabGroup) => column && !!props.onToggleGroup && !!group.collapsed;
  const t = useT();
  const [menu, setMenu] = useState<{ key: string; x: number; y: number } | null>(null);
  const [colorMenu, setColorMenu] = useState<{ key: string; x: number; y: number } | null>(null);
  /** The menu of a group's name, and the colour menu it opens. */
  const [groupMenu, setGroupMenu] = useState<{ name: string; x: number; y: number } | null>(null);
  const [groupColorMenu, setGroupColorMenu] = useState<{ name: string; x: number; y: number } | null>(null);
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null);
  const [hoveredGroup, setHoveredGroup] = useState<string | null>(null);
  useHoverF2(hoveredGroup, (name) => setRenamingGroup(name), !!props.onRenameGroup && renamingGroup === null && !folded);
  /** The right-click menu of the bar's + (or of a group's +, with `group`): a new terminal, or one in the starting folder. */
  const [newMenu, setNewMenu] = useState<{ x: number; y: number; group?: string } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [dragged, setDragged] = useState<number | null>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  const shownWidth = dragged ?? props.columnWidth ?? null;
  /**
   * The tab being dragged to another place, and where it would land (before or after `at`), or the
   * group whose name it is over (it joins that group as its first tab).
   */
  const [moving, setMoving] = useState<{ key: string; at: string; after: boolean; group?: string } | null>(null);
  const stopMove = useRef<(() => void) | null>(null);
  /**
   * The group being dragged by its name, and where it would land: before the tab `at` (null: at the
   * end); `at` is missing while the pointer is over its own place.
   */
  const [movingGroup, setMovingGroup] = useState<{ name: string; at?: string | null } | null>(null);
  const stopGroupMove = useRef<(() => void) | null>(null);
  /** A drag of a group's name just ended: the click that follows it must not fold the group. */
  const groupDragged = useRef(false);
  // An unmount in the middle of a drag must not leave listeners or the no-selection class behind.
  useEffect(
    () => () => {
      stopDrag.current?.();
      stopMove.current?.();
      stopGroupMove.current?.();
    },
    [],
  );

  /**
   * Drags a tab to another place along the bar, or up and down the column. The pointer is followed
   * over the whole window; a press that moves less than DRAG_THRESHOLD stays a click.
   */
  const startMove = (e: ReactPointerEvent<HTMLElement>, key: string) => {
    if (!props.onMove || e.button !== 0 || (e.target as Element).closest(".tab__close")) return;
    stopMove.current?.();
    const from = tabs.findIndex((tab) => tab.key === key);
    const startX = e.clientX;
    const startY = e.clientY;
    let started = false;
    let to: number | null = null;
    let group: string | undefined;
    /** Where the pointer drops the tab: on a group's name, else its index among the other tabs, by their middles. */
    const place = (ev: PointerEvent) => {
      const others = tabs.filter((tab) => tab.key !== key);
      const header = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-group-name]") ?? [])].find((el) => {
        const box = el.getBoundingClientRect();
        return ev.clientX >= box.left && ev.clientX <= box.right && ev.clientY >= box.top && ev.clientY <= box.bottom;
      });
      const name = header?.dataset.groupName;
      const first = name === undefined ? -1 : others.findIndex((tab) => tab.group && sameGroup(tab.group.name, name));
      if (name !== undefined && first !== -1) {
        to = first;
        group = name;
        return setMoving({ key, at: others[first].key, after: false, group: name });
      }
      group = undefined;
      const middles = others.map((tab) => {
        const rows = [...(listRef.current?.querySelectorAll<HTMLElement>(`[data-tab-key="${CSS.escape(tab.key)}"]`) ?? [])];
        const boxes = rows.map((row) => row.getBoundingClientRect());
        if (boxes.length === 0) return Infinity;
        return column
          ? (Math.min(...boxes.map((b) => b.top)) + Math.max(...boxes.map((b) => b.bottom))) / 2
          : (Math.min(...boxes.map((b) => b.left)) + Math.max(...boxes.map((b) => b.right))) / 2;
      });
      const at = column ? ev.clientY : ev.clientX;
      const rtl = !column && document.documentElement.dir === "rtl";
      const index = middles.filter((middle) => (rtl ? middle > at : middle < at)).length;
      to = index;
      if (others.length === 0) return setMoving(null);
      const after = index === others.length;
      setMoving({ key, at: others[after ? index - 1 : index].key, after });
    };
    const move = (ev: PointerEvent) => {
      if (!started && Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD) return;
      if (!started) {
        started = true;
        document.body.classList.add("is-moving-tab");
      }
      place(ev);
    };
    const end = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", end);
      document.body.classList.remove("is-moving-tab");
      stopMove.current = null;
      setMoving(null);
    };
    const finish = () => {
      end();
      if (!started || to === null) return;
      if (group !== undefined) props.onMove?.(key, to, group);
      else if (to !== from) props.onMove?.(key, to);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", end);
    stopMove.current = end;
  };
  /**
   * Drags a whole group by its name (PLX-38) to before another group or tab in no group, or to the
   * end: never into another group. A press that moves less than DRAG_THRESHOLD stays a click.
   */
  const startGroupMove = (e: ReactPointerEvent<HTMLElement>, name: string) => {
    if (!props.onMoveGroup || e.button !== 0) return;
    stopGroupMove.current?.();
    const runs = groupRuns(tabs);
    const origin = runs.findIndex((run) => run.group && sameGroup(run.group.name, name));
    if (origin === -1) return;
    const others = runs.filter((_, i) => i !== origin);
    const startX = e.clientX;
    const startY = e.clientY;
    let started = false;
    let index: number | null = null;
    /** Where the pointer drops the group: its index among the other groups and tabs, by their middles. */
    const place = (ev: PointerEvent) => {
      const list = listRef.current;
      const middles = others.map((run) => {
        const els = [
          ...(run.group ? [...(list?.querySelectorAll<HTMLElement>(`[data-group-name="${CSS.escape(run.group.name)}"]`) ?? [])] : []),
          ...run.tabs.flatMap((tab) => [...(list?.querySelectorAll<HTMLElement>(`[data-tab-key="${CSS.escape(tab.key)}"]`) ?? [])]),
        ];
        const boxes = els.map((el) => el.getBoundingClientRect());
        if (boxes.length === 0) return Infinity;
        return column
          ? (Math.min(...boxes.map((b) => b.top)) + Math.max(...boxes.map((b) => b.bottom))) / 2
          : (Math.min(...boxes.map((b) => b.left)) + Math.max(...boxes.map((b) => b.right))) / 2;
      });
      const at = column ? ev.clientY : ev.clientX;
      const rtl = !column && document.documentElement.dir === "rtl";
      index = middles.filter((middle) => (rtl ? middle > at : middle < at)).length;
      setMovingGroup({ name, ...(index === origin ? {} : { at: others[index]?.tabs[0].key ?? null }) });
    };
    const move = (ev: PointerEvent) => {
      if (!started && Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD) return;
      if (!started) {
        started = true;
        document.body.classList.add("is-moving-tab");
      }
      place(ev);
    };
    const end = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", end);
      document.body.classList.remove("is-moving-tab");
      stopGroupMove.current = null;
      setMovingGroup(null);
    };
    const finish = () => {
      end();
      if (!started) return;
      // The click after the release would fold or unfold the group: it is skipped once.
      groupDragged.current = true;
      setTimeout(() => (groupDragged.current = false), 0);
      if (index === null || index === origin) return;
      props.onMoveGroup?.(name, others[index]?.tabs[0].key ?? null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", end);
    stopGroupMove.current = end;
  };
  /** The drag classes of a group's name: dragged, or where the dragged group would land. */
  const groupMoveClass = (group: TabGroup, first: string, last: boolean) => {
    if (!movingGroup) return "";
    if (sameGroup(movingGroup.name, group.name)) return " tab-group--dragging";
    if (movingGroup.at === first) return " tab-group--drop-before";
    // At the end after a folded group, whose tabs are out of sight: the line goes on its name.
    if (movingGroup.at === null && last && foldsGroup(group)) return " tab-group--drop-after";
    return "";
  };
  /** The drag classes of one of a tab's rows: dragged, or where the dragged tab would land. */
  const moveClass = (key: string, first: boolean, last: boolean) => {
    if (movingGroup) {
      const tab = tabs.find((t) => t.key === key);
      const dragged = (t: Tab) => !!t.group && sameGroup(t.group.name, movingGroup.name);
      if (tab && dragged(tab)) return " tab--dragging";
      // Before a tab in no group (a group's first tab is marked on the group's name).
      if (movingGroup.at === key && !tab?.group) return first ? " tab--drop-before" : "";
      // At the end: on the last tab, unless it is out of sight in a folded group.
      const rest = tabs.filter((t) => !dragged(t));
      if (movingGroup.at === null && last && rest[rest.length - 1]?.key === key) {
        return tab?.group && foldsGroup(tab.group) ? "" : " tab--drop-after";
      }
      return "";
    }
    if (!moving) return "";
    if (moving.key === key) return " tab--dragging";
    if (moving.at !== key || moving.group !== undefined) return "";
    if (moving.after) return last ? " tab--drop-after" : "";
    return first ? " tab--drop-before" : "";
  };

  /**
   * Drags the column's inner edge, as the sidebar's edge is dragged: the pointer is followed over
   * the whole window, text selection is blocked meanwhile, and the width is saved once on release.
   */
  const startDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    stopDrag.current?.();
    let latest: number | null = null;
    const widthAt = (clientX: number) => {
      const bounds = listRef.current?.getBoundingClientRect();
      if (!bounds) return null;
      // The column sits at the end of the row: its inner edge is on the left (right in RTL).
      const rtl = document.documentElement.dir === "rtl";
      return clampTabColumnWidth(rtl ? clientX - bounds.left : bounds.right - clientX);
    };
    const move = (ev: PointerEvent) => {
      const next = widthAt(ev.clientX);
      if (next === null) return;
      latest = next;
      setDragged(next);
    };
    const end = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      document.body.classList.remove("is-resizing");
      stopDrag.current = null;
      setDragged(null);
    };
    const finish = () => {
      const width = latest;
      end();
      if (width !== null) props.onColumnWidthChange?.(width);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    document.body.classList.add("is-resizing");
    stopDrag.current = end;
  };
  const menuIndex = menu ? tabs.findIndex((t) => t.key === menu.key) : -1;
  const menuItems = (key: string) => {
    const tab = tabs.find((t) => t.key === key)!;
    const host = hostOf(tab);
    // A tab watching another PlexusTerm's share cannot be shared: it is left by closing it.
    const watching = tab.target.type === "shared";
    // A remote desktop is not a terminal: it is never shared, nor moved yet (R5a).
    const desktop = isRemoteDesktop(tab.target);
    const notForDesktops = desktop ? { disabled: true, title: t("rdp.terminalOnly") } : {};
    // The VNC session this tab shows, and what its menu names (R9, R10). Sign out is RDP's alone:
    // a VNC session has none, so its tabs never offer it (L78a).
    const vncTarget = tab.target.type === "vnc" ? tab.target : null;
    const vncState = vncTarget
      ? (props.vncView?.get(key) ?? {
          quality: vncQualityFromSaved(vncTarget.quality),
          scaling: vncTarget.scaling,
          viewOnly: vncTarget.viewOnly === true,
          clipboard: vncTarget.clipboard !== false,
          clipboardAvailable: true,
        })
      : null;
    const vncViewOnly = vncTarget ? (vncState?.viewOnly ?? (vncTarget.viewOnly === true)) : false;
    const vncClipboard = vncTarget ? (vncState?.clipboard ?? (vncTarget.clipboard !== false)) : false;
    const vncClipboardAvailable = vncState?.clipboardAvailable !== false;
    const vncSharedSession = vncTarget ? vncTarget.sharedSession !== false : false;
    // Sign out and Disconnect act on a live connection only (R14a).
    const connected = props.rdpStatus?.get(key)?.state === "connected";
    const notConnected = connected ? {} : { disabled: true, title: t("rdp.tab.notConnected") };
    // By purpose, the most used first, parted by lines: the tab itself, how it is grouped, where it
    // leads, and closing.
    const groups: (ContextMenuItem | false | "" | null | undefined)[][] = [
      [
        props.onDuplicate && { label: t("app.tabs.duplicate"), onSelect: () => props.onDuplicate!(key) },
        props.onMoveToWindow &&
          !watching && {
            label: t("app.tabs.openInNewWindow"),
            onSelect: () => props.onMoveToWindow!(key),
            // A shared tab stays where its share runs.
            disabled: props.shared?.has(key) ?? false,
            ...notForDesktops,
          },
      ],
      [
        props.onColor && menu && { label: t("app.tabs.colour"), onSelect: () => setColorMenu({ key, x: menu.x, y: menu.y }) },
        props.onGroup && { label: t("app.tabs.group"), onSelect: () => props.onGroup!(key) },
        props.onLeaveGroup && tab.group && { label: t("app.tabs.leaveGroup"), onSelect: () => props.onLeaveGroup!(key) },
      ],
      [
        props.onShowInExplorer &&
          (tab.target.type === "local" || tab.target.type === "ssh") && {
            label: t("app.tabs.showInExplorer"),
            onSelect: () => props.onShowInExplorer!(key),
          },
        // R15: an RDP tab opens in the RDP client, a VNC tab in the VNC viewer (V10); each is
        // greyed out by its own client's absence.
        props.onOpenNative &&
          tab.target.type === "rdp" && {
            label: t("rdp.native.open"),
            onSelect: () => props.onOpenNative!(key),
            ...(props.nativeClientMissing ? { disabled: true, title: t("rdp.native.error.noClient") } : {}),
          },
        props.onOpenNative &&
          vncTarget && {
            label: t("rdp.native.open"),
            onSelect: () => props.onOpenNative!(key),
            ...(props.vncNativeClientMissing ? { disabled: true, title: t("vnc.native.error.noClient") } : {}),
          },
        props.onRdpSaveFiles &&
          desktop &&
          props.rdpFiles?.get(key) === true && {
            label: t("rdp.files.save"),
            onSelect: () => props.onRdpSaveFiles!(key),
            ...notConnected,
          },
        // R9: the levels a live VNC session can be switched to, the one in force marked.
        ...(props.onVncQuality && vncState && connected
          ? VNC_QUALITY_CHOICES.map((quality) => ({
              label: qualityLabel(t, quality, vncState.quality),
              onSelect: () => props.onVncQuality!(key, quality),
            }))
          : []),
        // R10: how the desktop is shown, mid-session and with no reconnect.
        ...(props.onVncScaling && vncState && connected
          ? VNC_SCALING_CHOICES.map((scaling) => ({
              label: scalingLabel(t, scaling, vncState.scaling),
              onSelect: () => props.onVncScaling!(key, scaling),
            }))
          : []),
        // R12: live shared clipboard toggle (greyed out when server disabled it or in view-only mode).
        props.onVncToggleClipboard &&
          vncTarget &&
          connected && {
            label: `${vncClipboard && vncClipboardAvailable && !vncViewOnly ? "✓ " : ""}${t("vnc.menu.clipboard")}`,
            onSelect: () => props.onVncToggleClipboard!(key),
            ...(!vncClipboardAvailable
              ? { disabled: true, title: t("vnc.menu.clipboardUnavailable") }
              : vncViewOnly
                ? { disabled: true, title: t("vnc.menu.clipboardViewOnly") }
                : {}),
          },
        // R13: live view-only toggle without reconnecting.
        props.onVncToggleViewOnly &&
          vncTarget &&
          connected && {
            label: `${vncViewOnly ? "✓ " : ""}${t("vnc.menu.viewOnly")}`,
            onSelect: () => props.onVncToggleViewOnly!(key),
          },
        // R13: shared session state (informational, applies on reconnect).
        vncTarget && {
          label: `${vncSharedSession ? "✓ " : ""}${t("vnc.menu.sharedSession")}`,
          disabled: true,
          title: t("vnc.menu.sharedSessionNote"),
          onSelect: () => {},
        },
        // R14b: refresh screen and screenshots.
        props.onVncRefresh &&
          vncTarget &&
          connected && {
            label: t("vnc.menu.refresh"),
            onSelect: () => props.onVncRefresh!(key),
          },
        props.onVncSaveScreenshot &&
          vncTarget &&
          connected && {
            label: t("vnc.menu.saveScreenshot"),
            onSelect: () => props.onVncSaveScreenshot!(key),
          },
        props.onVncCopyScreenshot &&
          vncTarget &&
          connected && {
            label: t("vnc.menu.copyScreenshot"),
            onSelect: () => props.onVncCopyScreenshot!(key),
          },
        // T27: the remote desktop over the whole window, while it is connected.
        props.onRdpFullScreen &&
          desktop && { label: t("rdp.fullScreen.enter"), onSelect: () => props.onRdpFullScreen!(key), ...notConnected },
        props.onRdpSignOut &&
          tab.target.type === "rdp" && { label: t("rdp.tab.signOut"), onSelect: () => props.onRdpSignOut!(key), ...notConnected },
        props.onRdpDisconnect &&
          desktop && { label: t("rdp.tab.disconnect"), onSelect: () => props.onRdpDisconnect!(key), ...notConnected },
        props.onRdpCtrlAltDel &&
          desktop && { label: t("rdp.tab.sendCtrlAltDel"), onSelect: () => props.onRdpCtrlAltDel!(key), ...notConnected },
        props.onRdpToggleHud &&
          desktop && { label: t("rdp.tab.toggleHud"), onSelect: () => props.onRdpToggleHud!(key) },
        props.onCopyHost && host && { label: t("app.tabs.copyHost", { host }), onSelect: () => props.onCopyHost!(host) },
        // A tab watching another PlexusTerm's share cannot be shared: it is left by closing it.
        watching && { label: t("share.view.disconnect"), onSelect: () => onClose(key) },
        !watching &&
          props.onShare && {
            label: props.shared?.has(key) ? t("share.menu.sharing") : t("share.menu.share"),
            onSelect: () => props.onShare!(key),
            ...notForDesktops,
          },
      ],
      [
        { label: t("app.tabs.close"), onSelect: () => onClose(key) },
        props.onCloseOthers && {
          label: t("app.tabs.closeOthers"),
          onSelect: () => props.onCloseOthers!(key),
          disabled: tabs.length < 2,
        },
        props.onCloseRight && {
          // DEV mode lists the tabs in a column: the ones after are below, not to the right.
          label: t(column ? "app.tabs.closeBelow" : "app.tabs.closeRight"),
          onSelect: () => props.onCloseRight!(key),
          disabled: menuIndex === tabs.length - 1,
        },
        props.onCloseAll && { label: t("app.tabs.closeAll"), onSelect: props.onCloseAll },
      ],
    ];
    return groups
      .map((group) => group.filter((item): item is ContextMenuItem => !!item))
      .filter((group) => group.length > 0)
      .flatMap((group, i): ContextMenuItem[] => (i === 0 ? group : [{ separator: true }, ...group]));
  };
  const groupMenuItems = ({ name, x, y }: { name: string; x: number; y: number }) =>
    [
      props.onRenameGroup && { label: t("app.tabs.renameGroup"), onSelect: () => setRenamingGroup(name) },
      props.onGroupColor && { label: t("app.tabs.groupColour"), onSelect: () => setGroupColorMenu({ name, x, y }) },
      props.onUngroup && { label: t("app.tabs.ungroup"), onSelect: () => props.onUngroup!(name) },
    ].filter((item) => !!item);
  /** A group's name before its tabs: a label in the bar, a heading row in the column; right-click for its menu. */
  const groupHeader = (group: TabGroup, count: number, holdsActive = false, first = "", last = false) => {
    const title = t("app.tabs.groupNamed", { name: group.name });
    const isRenaming = renamingGroup !== null && sameGroup(renamingGroup, group.name);
    const toggle = column && props.onToggleGroup
      ? () => {
          if (groupDragged.current) {
            groupDragged.current = false;
            return;
          }
          props.onToggleGroup!(group.name);
        }
      : null;
    const shut = foldsGroup(group);
    return (
      <div
        key={`group:${group.name}`}
        className={`tab-group${column ? " tab-group--row" : ""}${group.color ? " tab-group--coloured" : ""}${toggle ? " tab-group--toggle" : ""}${holdsActive ? " tab-group--active" : ""}${moving?.group !== undefined && sameGroup(moving.group, group.name) ? " tab-group--drop" : ""}${props.onMoveGroup ? " tab-group--movable" : ""}${groupMoveClass(group, first, last)}`}
        style={group.color ? ({ "--group-color": group.color } as CSSProperties) : undefined}
        data-group-name={group.name}
        role={toggle ? "button" : "presentation"}
        tabIndex={toggle || props.onRenameGroup ? 0 : undefined}
        aria-label={toggle ? title : undefined}
        aria-expanded={toggle ? !shut : undefined}
        title={title}
        onMouseEnter={() => setHoveredGroup(group.name)}
        onMouseLeave={() => setHoveredGroup((prev) => (prev && sameGroup(prev, group.name) ? null : prev))}
        onPointerDown={(e) => {
          if (!isRenaming) startGroupMove(e, group.name);
        }}
        onClick={isRenaming ? undefined : (toggle ?? undefined)}
        onKeyDown={(e) => {
          if (props.onRenameGroup && !folded && e.key === "F2" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            setRenamingGroup(group.name);
            return;
          }
          if (toggle && !isRenaming && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            toggle();
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setGroupMenu({ name: group.name, x: e.clientX, y: e.clientY });
        }}
      >
        {toggle && !folded && (shut ? <ChevronRight size={12} className="tab-group__chevron" aria-hidden="true" /> : <ChevronDown size={12} className="tab-group__chevron" aria-hidden="true" />)}
        {agents && agentMark(mostUrgent(tabs.flatMap((tab) => (tab.group && sameGroup(tab.group.name, group.name) && agents.get(tab.key)) || [])), "tab-group")}
        {!folded &&
          (isRenaming ? (
            <InlineRename
              value={group.name}
              ariaLabel={t("app.tabs.renameGroup")}
              onCommit={(next) => {
                setRenamingGroup(null);
                props.onRenameGroup?.(group.name, next);
              }}
              onCancel={() => setRenamingGroup(null)}
            />
          ) : (
            <span className="tab-group__name" dir="auto">
              {group.name}
            </span>
          ))}
        {shut && !folded && <span className="tab-group__count">{count}</span>}
        {props.onNewInGroup && !folded && (
          <button
            type="button"
            className="tab-group__new"
            aria-label={t("app.tabs.newInGroup", { name: group.name })}
            title={t("app.tabs.newInGroup", { name: group.name })}
            // The name around it folds the group and drags it: the + does neither.
            onPointerDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              props.onNewInGroup!(group.name, false);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setMenu(null);
              setGroupMenu(null);
              setNewMenu({ x: e.clientX, y: e.clientY, group: group.name });
            }}
          >
            +
          </button>
        )}
      </div>
    );
  };
  /** The rows of one tab: its row, or one per terminal when it lists them (DEV column). */
  const tabRows = (tab: Tab) => {
    const paneRows = column ? props.hiddenPanes?.get(tab.key) : undefined;
    // A grouped tab shows its group's colour; the last one closes the group's outline in the bar.
    const groupClass = tab.group ? ` tab--grouped${tab.group.color ? " tab--group-coloured" : ""}` : "";
    const groupStyle = tab.group?.color ? { "--group-color": tab.group.color } : {};
      /**
       * The tab's row. When the tab lists its terminals, it stands for the one on screen (its
       * title, folder and close button), so each terminal has one row and no extra row repeats it.
       */
      const rowCount = paneRows?.length ? paneRows.length : 1;
      const tabRow = (pane?: PaneRow, n = 0) => {
        const close = () => (pane ? props.onClosePane?.(tab.key, pane.id) : onClose(tab.key));
        const label = pane?.title ?? tabTitle(tab);
        const folder = column ? (pane ? pane.folder : details?.get(tab.key)?.folder) : null;
        const shown = pane
          ? (rowTitle(pane.title, details?.get(tab.key)?.cli ?? null, !!pane.folder) ?? pane.title)
          : column
            ? rowTitle(tabTitle(tab), details?.get(tab.key)?.cli ?? null, !!details?.get(tab.key)?.folder)
            : tabTitle(tab);
        return (
          <div
            key={pane?.id ?? tab.key}
            role="tab"
            aria-selected={tab.key === activeKey}
            className={`tab ${tab.key === activeKey ? "tab--active" : ""}${attention?.has(tab.key) ? " tab--attention" : ""}${column ? " tab--row" : ""}${tab.color ? " tab--coloured" : ""}${groupClass}${moveClass(tab.key, n === 0, n === rowCount - 1)}`}
            style={{ ...(tab.color ? { "--tab-color": tab.color } : {}), ...groupStyle } as CSSProperties}
            data-tab-key={tab.key}
            onPointerDown={(e) => startMove(e, tab.key)}
            onMouseDown={(e) => {
              if (e.button === 1) close();
              else if (e.button === 0) onActivate(tab.key);
            }}
            title={label}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu({ key: tab.key, x: e.clientX, y: e.clientY });
            }}
          >
            {/* The selected tab of a group curves out at its feet into the group's line (see App.css). */}
            {tab.group && !column && tab.key === activeKey && (
              <>
                <span className="tab__foot tab__foot--start" aria-hidden="true" />
                <span className="tab__foot tab__foot--end" aria-hidden="true" />
              </>
            )}
            {column && <CliIcon cli={details?.get(tab.key)?.cli ?? null} />}
            {isRemoteDesktop(tab.target) && n === 0 && rdpMark(tab.key)}
            {isRemoteDesktop(tab.target) && n === 0 && props.rdpCaptured?.has(tab.key) && (
              <span className="tab__captured" role="img" aria-label={t("rdp.tab.captured")} title={t("rdp.tab.captured")}>
                <Lock size={11} aria-hidden="true" />
              </span>
            )}
            {agentMark(agents?.get(tab.key) ?? (busy?.has(tab.key) ? "working" : null), "tab")}
            {logging?.has(tab.key) && (
              <span className="tab__log" role="img" aria-label={t("app.tabs.logging")} title={t("app.tabs.logging")}>
                ●
              </span>
            )}
            {attention?.has(tab.key) && (
              <span className="tab__attention" role="img" aria-label={t("app.tabs.attention")} title={t("app.tabs.attention")} />
            )}
            {props.shared?.has(tab.key) && n === 0 && (
              <button
                type="button"
                className="tab__share"
                aria-label={t("share.mark", { count: props.shared.get(tab.key) ?? 0 })}
                title={t("share.mark", { count: props.shared.get(tab.key) ?? 0 })}
                onPointerDown={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => props.onShare?.(tab.key)}
              >
                <Share2 size={12} aria-hidden="true" />
                {props.shared.get(tab.key) ?? 0}
              </button>
            )}
            {!folded && shown !== null && (
              <span className="tab__title" dir="auto">
                {shown}
              </span>
            )}
            {!folded && folder && (
              <span className="tab__folder" dir="auto">
                {folder}
              </span>
            )}
            {!folded && dev?.has(tab.key) && (
              <span className="tab__dev" role="img" aria-label={t("app.tabs.dev")} title={t("app.tabs.dev")}>
                <Code size={12} aria-hidden="true" />
              </span>
            )}
            {!folded &&
              n === 0 &&
              props.onRdpFullScreen &&
              isRemoteDesktop(tab.target) &&
              props.rdpStatus?.get(tab.key)?.state === "connected" && (
                <button
                  type="button"
                  className="tab__fullscreen"
                  aria-label={t("rdp.fullScreen.enter")}
                  title={t("rdp.fullScreen.enterHint")}
                  onPointerDown={(e) => e.stopPropagation()}
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    // A captured pane keeps the keyboard: the click must not take the focus from it.
                    e.preventDefault();
                  }}
                  onClick={() => props.onRdpFullScreen!(tab.key)}
                >
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 12 12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M1.75 4.25V1.75h2.5M7.75 1.75h2.5v2.5M10.25 7.75v2.5h-2.5M4.25 10.25h-2.5v-2.5" />
                  </svg>
                </button>
              )}
            {!folded && (
              <button
                className="tab__close"
                aria-label={t("app.tabs.closeNamed", { title: label })}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={close}
              >
                ×
              </button>
            )}
          </div>
        );
      };
      /** A terminal of the tab out of sight: the same row as a tab's; a click shows it. */
      const paneRow = (pane: PaneRow, n: number) => {
        const show = () => {
          onActivate(tab.key);
          props.onShowPane?.(tab.key, pane.id);
        };
        return (
          <div
            key={pane.id}
            className={`tab tab--row${groupClass}${moveClass(tab.key, n === 0, n === rowCount - 1)}`}
            style={groupStyle as CSSProperties}
            data-tab-key={tab.key}
            onPointerDown={(e) => startMove(e, tab.key)}
            role="button"
            tabIndex={0}
            title={pane.title}
            onMouseDown={(e) => {
              if (e.button === 1) props.onClosePane?.(tab.key, pane.id);
              else if (e.button === 0) show();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") show();
            }}
          >
            <CliIcon cli={null} />
            {!folded && (
              <>
                <span className="tab__title" dir="auto">
                  {pane.title}
                </span>
                {pane.folder && (
                  <span className="tab__folder" dir="auto">
                    {pane.folder}
                  </span>
                )}
                <button
                  className="tab__close"
                  aria-label={t("app.tabs.closeNamed", { title: pane.title })}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => props.onClosePane?.(tab.key, pane.id)}
                >
                  ×
                </button>
              </>
            )}
          </div>
        );
      };
      if (!paneRows?.length) return tabRow();
      return <Fragment key={tab.key}>{paneRows.map((pane, n) => (pane.shown ? tabRow(pane, n) : paneRow(pane, n)))}</Fragment>;
  };
  return (
    <>
      <div
        ref={listRef}
        className={`tabbar${column ? " tabbar--column" : ""}${folded ? " tabbar--collapsed" : ""}`}
        role="tablist"
        aria-orientation={column ? "vertical" : undefined}
        style={column && !folded && shownWidth !== null ? { width: shownWidth } : undefined}
      >
        {groupRuns(tabs).map((run, i, runs) => {
          if (!run.group) return run.tabs.map((tab) => tabRows(tab));
          const group = run.group;
          // A folded group hides all its tabs; its name is marked when the one on screen is among them.
          const shut = foldsGroup(group);
          return (
            <Fragment key={`group:${group.name}`}>
              {groupHeader(group, run.tabs.length, shut && run.tabs.some((tab) => tab.key === activeKey), run.tabs[0].key, i === runs.length - 1)}
              {!shut && run.tabs.map((tab) => tabRows(tab))}
            </Fragment>
          );
        })}
        <button
          className="tabbar__new"
          aria-label={t("app.tabs.newLocal")}
          onClick={onNew}
          onContextMenu={(e) => {
            e.preventDefault();
            if (!props.onNewAtStart) return;
            setMenu(null);
            setGroupMenu(null);
            setNewMenu({ x: e.clientX, y: e.clientY });
          }}
        >
          +
        </button>
        {newMenu && (newMenu.group !== undefined ? props.onNewInGroup : props.onNewAtStart) && (
          <ContextMenu
            x={newMenu.x}
            y={newMenu.y}
            items={
              newMenu.group !== undefined
                ? [
                    { label: t("app.tabs.newTerminal"), onSelect: () => props.onNewInGroup!(newMenu.group!, false) },
                    { label: t("app.tabs.newInStartFolder"), onSelect: () => props.onNewInGroup!(newMenu.group!, true) },
                  ]
                : [
                    { label: t("app.tabs.newTerminal"), onSelect: onNew },
                    { label: t("app.tabs.newInStartFolder"), onSelect: props.onNewAtStart! },
                  ]
            }
            onClose={() => setNewMenu(null)}
          />
        )}
        {colorMenu && props.onColor && (
          <ColorMenu
            x={colorMenu.x}
            y={colorMenu.y}
            current={tabs.find((tab) => tab.key === colorMenu.key)?.color ?? null}
            onPick={(color) => props.onColor!(colorMenu.key, color)}
            onClose={() => setColorMenu(null)}
          />
        )}
        {menu && menuIndex !== -1 && (
          <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.key)} onClose={() => setMenu(null)} />
        )}
        {groupMenu && (
          <ContextMenu x={groupMenu.x} y={groupMenu.y} items={groupMenuItems(groupMenu)} onClose={() => setGroupMenu(null)} />
        )}
        {groupColorMenu && props.onGroupColor && (
          <ColorMenu
            x={groupColorMenu.x}
            y={groupColorMenu.y}
            current={tabs.find((tab) => tab.group && sameGroup(tab.group.name, groupColorMenu.name))?.group?.color ?? null}
            onPick={(color) => props.onGroupColor!(groupColorMenu.name, color)}
            onClose={() => setGroupColorMenu(null)}
          />
        )}
      </div>
      {column && !folded && (
        // After the column in the tree: DEV mode's row-reverse layout puts it between the terminals and the column.
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("app.tabs.resizeColumn")}
          aria-valuemin={TAB_COLUMN_MIN_WIDTH}
          aria-valuemax={TAB_COLUMN_MAX_WIDTH}
          aria-valuenow={shownWidth ?? undefined}
          title={t("app.tabs.resizeColumnHint")}
          className="tabbar__resizer"
          onPointerDown={startDrag}
          onDoubleClick={() => props.onColumnWidthChange?.(null)}
        />
      )}
    </>
  );
}
