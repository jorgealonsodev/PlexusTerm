import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { windowTitle } from "./features/tabs/windowTitle";
import { ColorMenu } from "./features/toolbar/ColorMenu";
import { ContextMenu } from "./features/menu/ContextMenu";
import { loadToolbarColor, saveToolbarColor } from "./features/toolbar/toolbarColor";
import { toolbarColors } from "./features/settings/uiTheme";
import { MacroProgress, NameMacroDialog, RecordingIndicator } from "./features/macros/MacroBars";
import { MacroEditDialog } from "./features/macros/MacroEditDialog";
import { MacrosPanel } from "./features/macros/MacrosPanel";
import { hotkeyLabel, recordedSteps, recorderReduce, type Macro, type Step } from "./features/macros/macros";
import { createTargetRegistry, playMacro, type MacroRun, type MacroTarget } from "./features/macros/player";
import { useMacros } from "./features/macros/useMacros";
import { fillMacro, macroVariables } from "./features/macros/variables";
import { broadcastTargets, createWriterRegistry, multiExecGroup, type PaneInfo } from "./features/panes/multiExec";
import { MoshDialog } from "./features/mosh/MoshDialog";
import { PlatformProvider, usePlatform } from "./features/platform/usePlatform";
import { ShellsProvider, useShells } from "./features/platform/useShells";
import { localTargetOf, runningShellOf } from "./features/terminal/localShell";
import { UpdateNotice } from "./features/updates/UpdateNotice";
import { NoticeToast } from "./features/notifications/NoticeToast";
import { UpdateInstallationProvider } from "./features/updates/UpdateInstallation";
import { checkForUpdate, type Release } from "./features/updates/updates";
import { MultiExecBanner } from "./features/panes/MultiExecBanner";
import { resolveLocale, setLocale, systemLanguages, useT } from "./i18n/i18n";
import type { AppKey } from "./i18n/catalogs";
import { forgetChatsExcept } from "./features/ai/chatMemory";
import { PaneCloseButton } from "./features/panes/PaneCloseButton";
import { DialogProvider, useDialogs } from "./features/dialogs/DialogProvider";
import { installDialogResize } from "./features/dialogs/dialogResize";
import { EditUploads } from "./features/sftp/EditUploads";
import { writeText } from "./features/terminal/clipboard";
import { PaneGrid } from "./features/panes/PaneGrid";
import { MAX_PANES, neighbour, paneIds, shownLayout } from "./features/panes/paneLayout";
import {
  SHORTCUT_ACTION_IDS,
  SHORTCUT_ACTIONS,
  shortcutFor,
  shortcutHint,
  shortcutLabel,
  type Shortcut,
  type ShortcutActionId,
} from "./features/panes/shortcuts";
import { CommandPalette } from "./features/palette/CommandPalette";
import type { PaletteItem } from "./features/palette/paletteItems";
import { SerialDialog } from "./features/serial/SerialDialog";
import { LocalPanel, recentItems } from "./features/local/LocalPanel";
import { useShellCwd } from "./features/local/useShellCwd";
import { sftp } from "./features/sftp/sftpClient";
import { quotePath, shellFlavor } from "./features/terminal/shellPath";
import { dropAction, sameMachine } from "./features/drop/dropAction";
import { dropTargetAt, setDropHandler, type PathDrag, type PathOrigin } from "./features/drop/pathDrag";
import { local } from "./features/local/localClient";
import { PopupTerminal, type PopupState } from "./features/popup/PopupTerminal";
import { popupCommandFor, popupTarget, type PopupCommand } from "./features/popup/popupCommands";
import { resolvePath, type FileLinks } from "./features/terminal/fileLinks";
import type { Reveal } from "./features/files/FileTree";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { BASE_TEXT_SIZE, focusBorderCss } from "./features/settings/settings";
import { attachWheelZoom, zoomed, zoomTargetOf } from "./features/settings/wheelZoom";
import { SETTINGS_SECTIONS, SettingsDialog, type SettingsSection } from "./features/settings/SettingsDialog";
import { TelnetDialog } from "./features/telnet/TelnetDialog";
import { useSettings } from "./features/settings/useSettings";
import { useDropDown } from "./features/settings/useDropDown";
import { useDiagnosticLog } from "./features/diagnostics/useDiagnosticLog";
import { chainTarget, collectLogins } from "./features/sessions/jumpHosts";
import {
  isMoshSession,
  isRdpSession,
  isSshSession,
  isVncSession,
  jumpUsers,
  normalizeFolder,
  renameFolder,
  resolveChain,
  toTarget,
  type LibraryAction,
  type LibrarySession,
  type SavedRdpSession,
  type SavedSession,
  type SavedVncSession,
} from "./features/sessions/library";
import { removedSshSessions, secretToForgetOnEdit } from "./features/sessions/passwordFlow";
import { forgetSecrets } from "./features/sessions/secrets";
import { SessionEditDialog } from "./features/sessions/SessionEditDialog";
import { SessionsPanel } from "./features/sessions/SessionsPanel";
import { SftpPanel } from "./features/sftp/SftpPanel";
import { shownSidebarView, Sidebar, SIDEBAR_VIEWS, type SidebarView } from "./features/sidebar/Sidebar";
import { loadSidebarView, saveSidebarView } from "./features/sidebar/uiMemory";
import type { MoshTarget, SessionTarget, SshTarget, VncTarget } from "./features/sessions/types";
import type { SessionKind } from "./features/sessions/sessionForm";
import { vncAddress } from "./features/sessions/types";
import { useSessionLibrary } from "./features/sessions/useSessionLibrary";
import { useSessionSync } from "./features/sessions/useSessionSync";
import { useSettingsSync } from "./features/settings/useSettingsSync";
import { QuickConnectDialog, type QuickConnectProtocol } from "./features/ssh/QuickConnectDialog";
import { TabBar } from "./features/tabs/TabBar";
import { parseTabsDocument, planRestore, serializeTabs, snapshotTabs, type TabsDocument } from "./features/tabs/tabsPersist";
import {
  SCREEN_MAX_LINES,
  SCREENS_SAVE_INTERVAL_MS,
  parseScreensDocument,
  screensFor,
  serializeScreens,
  snapshotScreens,
} from "./features/tabs/screensPersist";
import {
  MAX_TAB_SET_NAME,
  cleanTabSetName,
  findTabSet,
  parseTabSets,
  putTabSet,
  removeTabSet,
  renameTabSet,
  serializeTabSets,
  type TabSet,
} from "./features/tabs/tabSets";
import { TabSetsDialog } from "./features/tabs/TabSetsDialog";
import {
  parseLayoutHistory,
  recordLayout,
  removeLayoutSnapshot,
  serializeLayoutHistory,
  summarizeLayout,
  type LayoutSnapshot,
} from "./features/tabs/layoutHistory";
import { LayoutHistoryDialog, snapshotTime } from "./features/tabs/LayoutHistoryDialog";
import { chatAction, initialTabs, isTerminalPane, tabTitle, tabsReducer, terminalPaneOf, viewerFiles, type ChatLink, type Tab, type TabsAction, type ViewerLink } from "./features/tabs/tabs";
import { FileViewer } from "./features/viewer/FileViewer";
import { imageType } from "./features/viewer/markdown";
import type { AttentionNotice } from "./features/terminal/attention";
import { branchSourceOf, GitBranchReporter, sameTracking, type Tracking } from "./features/terminal/gitBranch";
import { BranchTracking } from "./features/terminal/BranchTracking";
import { BranchSwitcher } from "./features/terminal/BranchSwitcher";
import { WorktreesMenu } from "./features/git/WorktreesMenu";
import { UsageFooter } from "./features/usage/UsageFooter";
import { applyPaneFooterHeight } from "./features/panes/paneFooter";
import { providersFor } from "./features/usage/aiUsage";
import { createNotifier } from "./features/notifications/notifier";
import { showSystemNotification } from "./features/notifications/systemNotification";
import { useShares, type ShareNotice } from "./features/share/useShares";
import { ShareDialog } from "./features/share/ShareDialog";
import { ShareToasts } from "./features/share/ShareToasts";
import { AuditLogDialog } from "./features/share/AuditLogDialog";
import { noticeText } from "./features/share/labels";
import { SharedView } from "./features/share/SharedView";
import { RdpView } from "./features/rdp/RdpView";
import { isRemoteDesktop, RDP_DEFAULTS } from "./features/rdp/rdpTarget";
import { disconnectRdp, rdpSessionId, signOutRdp, type RdpTabStatus } from "./features/rdp/rdpSession";
import { filesErrorText, RDP_DROP_EVENT, saveCopiedFiles as saveRdpFiles } from "./features/rdp/rdpFiles";
import { sendRdpCtrlAltDel } from "./features/rdp/rdpControls";
import { DIAG_PROTOCOL, diagError, diagWarn, errorFacts } from "./features/rdp/remoteDiag";
import { VncView } from "./features/vnc/VncView";
import { vncFields, VNC_DEFAULTS } from "./features/vnc/vncTarget";
import { copyVncScreenshot, refreshVnc, saveVncScreenshot, vncSessionId } from "./features/vnc/vncSession";
import { useVncNativeClient, useVncNativeLauncher } from "./features/vnc/useVncNativeLauncher";
import { VNC_NATIVE_EXITED_EVENT, vncNativeExitText } from "./features/vnc/vncNative";
import {
  qualityLabel,
  scalingLabel,
  VNC_QUALITY_CHOICES,
  VNC_SCALING_CHOICES,
  vncQualityFromSaved,
  type VncMenuState,
} from "./features/vnc/vncStats";
import {
  disconnectVnc,
  SEND_KEYS,
  SEND_KEYS_ACTIONS,
  SEND_RESULT,
  sendKeysName,
  sendVncKeys,
  type SendKeysAction,
} from "./features/vnc/vncKeys";
import { useNativeClient, useNativeLauncher } from "./features/rdp/useNativeLauncher";
import { NATIVE_EXITED_EVENT, nativeExitNotice, nativeExitOf, type NativeExitNotice } from "./features/rdp/nativeExit";
import { NativeExitToast } from "./features/rdp/NativeExitToast";
import { OpenSharedDialog } from "./features/share/OpenSharedDialog";
import { TerminalView, type Adoption, type AiSuggestContext, type AssistTarget, type PaneDetach, type PathSource } from "./features/terminal/TerminalView";
import { parseMovedTab, type MovedTab } from "./features/tabs/movedTab";
import { listenHere } from "./features/windows/currentWindow";
import { FindAllDialog } from "./features/search/FindAllDialog";
import { findInPanes, locate, searchablePanes, type FindResult, type FindTarget } from "./features/search/findAll";
import { ChatPane, type ChatTarget } from "./features/ai/ChatPane";
import { setChatSaving } from "./features/ai/chatHistory";
import { aiComplete, describeAiError } from "./features/ai/aiClient";
import { aiConfigOf, aiHint, newAiSessionId, truncateSelection } from "./features/ai/aiContext";
import { createAiLimiter } from "./features/ai/aiLimiter";
import { matchesShortcut } from "./features/settings/shortcutCapture";
import { hostKeyOf } from "./features/history/history";
import { commandHistory } from "./features/history/historyStore";
import { TunnelEditDialog } from "./features/tunnels/TunnelEditDialog";
import { TunnelsPanel } from "./features/tunnels/TunnelsPanel";
import type { Tunnel } from "./features/tunnels/tunnels";
import { useTunnelLauncher } from "./features/tunnels/useTunnelLauncher";
import { useTunnels } from "./features/tunnels/useTunnels";
import markUrl from "./assets/plexusterm-mark.svg";
import markLightUrl from "./assets/plexusterm-mark-light.svg";
import { applyUiTheme } from "./features/settings/uiTheme";
import { useCompactToolbar } from "./features/toolbar/compact";
import { ToolbarButtons, type ToolbarSpecs } from "./features/toolbar/ToolbarButtons";
import { DEFAULT_TOOLBAR_LAYOUT } from "./features/toolbar/toolbarLayout";
import { WakeOnLanDialog } from "./features/tools/WakeOnLanDialog";
import { KeyGenDialog } from "./features/tools/keygen/KeyGenDialog";
import { NetworkScannerDialog } from "./features/tools/scan/NetworkScannerDialog";
import { PortScannerDialog } from "./features/tools/scan/PortScannerDialog";
import { RemoteMonitorBar } from "./features/tools/monitor/RemoteMonitorBar";
import {
  Circle,
  Code,
  Activity,
  Columns2,
  KeySquare,
  Network,
  Power,
  ScanSearch,
  GitBranch,
  KeyRound,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Radio,
  Rows2,
  Settings as SettingsIcon,
  SquareTerminal,
  Usb,
  Cable,
  Laptop,
  Link,
  Smartphone,
  Monitor,
  ScreenShare,
  Film,
  Layers,
  History,
  X,
} from "lucide-react";
import { open as pickFile, save as saveFile } from "@tauri-apps/plugin-dialog";
import { CastPlayer } from "./features/recording/CastPlayer";
import { themeById } from "./features/terminal/themes";
import { useDevMode, type LocateProject } from "./features/devmode/useDevMode";
import { byUrgency, detectAgentScreen, nextAgentToVisit, observedAgent, type AgentState, type ScreenVerdict } from "./features/devmode/agentState";
import { useAgentStates } from "./features/devmode/useAgentStates";
import { cliName } from "./features/devmode/CliIcon";
import { withDefaultCommands } from "./features/devmode/devMode";
import { playAgentSound, type AgentSound } from "./features/notifications/agentSounds";
import { basename } from "./features/local/localPath";
import { assignResumes, canResume, LISTED_CLIS, runningSlot } from "./features/devmode/agentResume";
import { cleanGroupName, findGroup, MAX_GROUP_NAME, nextGroupColor, sameGroup } from "./features/tabs/tabGroups";
import { parseWorkspaceFile } from "./features/files/workspaceFile";
import { addRecentFolder, loadRecentFolders, loadRecentWorkspaces, saveRecentFolders, saveRecentWorkspaces } from "./features/devmode/recentFolders";
import "./App.css";


type Modal =
  | { kind: "quickConnect"; protocol?: QuickConnectProtocol }
  | { kind: "serial" }
  | { kind: "telnet" }
  | { kind: "mosh" }
  /** `notice`: why the dialog opened, shown at its top (a native RDP launch that needs a user name). */
  | {
      kind: "editSession";
      session: LibrarySession;
      isNew: boolean;
      notice?: string;
      /** Connects to the session once saved (the toolbar's RDP… / VNC…). */
      openAfterSave?: true;
    }
  | { kind: "editTunnel"; tunnel: Tunnel; isNew: boolean }
  | { kind: "settings"; section?: SettingsSection }
  | { kind: "wakeOnLan" }
  | { kind: "keyGen" }
  | { kind: "portScan" }
  | { kind: "networkScan" }
  | { kind: "editMacro"; macro: Macro; isNew: boolean }
  /** A recording just stopped: name it or discard it (S16.2). */
  | { kind: "nameMacro"; steps: Step[] }
  /** The Share dialog of a tab's pane. */
  | { kind: "share"; tabKey: string; paneId: string }
  | { kind: "shareAudit" }
  /** Paste a share link to open it as a pane (PRD-share P3). */
  | { kind: "openShared" }
  /** The saved tab sets (S2). */
  | { kind: "tabSets" }
  | { kind: "layoutHistory" }
  | null;

/** Short status of a pane's last failed AI suggestion (S2), with the full message as tooltip. */
interface AiHint {
  text: string;
  detail: string;
}

const prefersReducedMotion = () =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The macro playing now and its progress (S16.3). */
interface RunningMacro {
  name: string;
  step: number;
  total: number;
}

/** What a terminal pane reported about its backend session, plus its multi-execution exclusion. */
interface PaneMeta {
  sessionId: number | null;
  cwd: string | null;
  excluded: boolean;
  /** The pane's output is being logged to a file (S15.5). */
  logging: boolean;
  /** A program in the pane asked for attention while the user was not looking at it. */
  attention: boolean;
  /** Times the shell's prompt came back (OSC 7, OSC 133 or a command's output going quiet). */
  prompts: number;
  /** Git branch of the pane's folder, or null outside a repository. */
  branch: string | null;
  /** How far that branch is from its upstream (S10: ahead/behind), or null without one. */
  tracking: Tracking | null;
  /** The pane is printing on its own (an AI CLI working). */
  busy: boolean;
  /** The terminal's own title (its shell's), or null before it sets one. */
  title: string | null;
  /** What the screen of a DEV tab's AI CLI shows (S2): waiting for the user, working, or not sure (null). */
  screen: ScreenVerdict | null;
}

/** "Open in terminal" over SSH: the shell is ready once its login output is quiet this long... */
const SHELL_QUIET_MS = 400;
/** tabs.json is written this long after the tabs last changed, so a crash loses little (S2.1). */
const TABS_SAVE_DELAY_MS = 500;
/** ...or when it printed nothing this long after the session started. */
const SHELL_FIRST_OUTPUT_MS = 1500;

/** Terminals that can run AI command-line tools, so their bar has the DEV button (S10). */
/** The folders a VS Code workspace file lists; none when it cannot be read. */
const workspaceFoldersOf = (file: string) =>
  local
    .readText(file)
    .then((text) => parseWorkspaceFile(text, file))
    .catch(() => [] as string[]);

const DEV_TARGETS: ReadonlySet<string> = new Set(["local", "ssh", "mosh"]);

const NO_SESSION: PaneMeta = {
  sessionId: null,
  cwd: null,
  excluded: false,
  logging: false,
  attention: false,
  prompts: 0,
  branch: null,
  tracking: null,
  busy: false,
  title: null,
  screen: null,
};

/** The terminal pane a tab's focus stands for: an AI chat pane stands for its terminal (S9). */

/**
 * A new session of `kind` (SSH by default) in `folder`, with that type's defaults, for the New session
 * form: the Sessions panel's New session menu, and the toolbar's RDP… / VNC… (with the R1 defaults).
 */
function draftSession(folder: string): SavedSession;
function draftSession(folder: string, kind: SessionKind): LibrarySession;
function draftSession(folder: string, kind: SessionKind = "ssh"): LibrarySession {
  const base = { id: crypto.randomUUID(), name: "", folder };
  switch (kind) {
    case "serial":
      return { kind, ...base, path: "", baud: 115200, dataBits: 8, parity: "none", stopBits: 1, flow: "none" };
    case "telnet":
      return { kind, ...base, host: "", port: 23 };
    case "mosh":
      return { kind, ...base, sshSessionId: "" };
    case "local":
      return { kind, ...base };
    case "rdp":
      return { kind, ...base, host: "", ...RDP_DEFAULTS };
    case "vnc":
      return { kind, ...base, host: "", ...VNC_DEFAULTS };
    case "ssh":
      return { kind, ...base, host: "", port: 22, username: "", auth: { method: "password" } };
  }
}

const draftTunnel = (): Tunnel => ({
  id: crypto.randomUUID(),
  name: "",
  type: "local",
  sessionId: "",
  listenHost: "127.0.0.1",
  listenPort: 8080,
  destHost: "localhost",
  destPort: 80,
});

/** Most commands the history search lists. */
const HISTORY_SHOWN = 1000;

/** This computer's folders, for path completion in local terminals. */
const LOCAL_PATHS: PathSource = { list: local.list, home: local.home, cwd: local.shellCwd };


/** Runs `f` once the layout after the current change was drawn (two frames: the fit runs in the first). */
function afterLayout(f: () => void) {
  if (typeof requestAnimationFrame !== "function") return void setTimeout(f, 32);
  requestAnimationFrame(() => requestAnimationFrame(f));
}

function AppContent() {
  const [state, dispatch] = useReducer(tabsReducer, initialTabs);
  const [modal, setModal] = useState<Modal>(null);
  const terminalSettings = useSettings();
  const fileIconPacks = useMemo(
    () => ({ list: terminalSettings.settings.fileIconsList, tree: terminalSettings.settings.fileIconsTree }),
    [terminalSettings.settings.fileIconsList, terminalSettings.settings.fileIconsTree],
  );
  useDiagnosticLog(
    terminalSettings.loaded,
    terminalSettings.settings.diagnosticLog,
    terminalSettings.settings.diagnosticLogDir,
    terminalSettings.settings.gpuAcceleration,
  );
  // The system-wide shortcut that brings the window down from the top of the screen (S5).
  const dropDownError = useDropDown(
    terminalSettings.settings.dropDownShortcut,
    terminalSettings.settings.dropDownHeight,
    terminalSettings.loaded,
  );
  // Start with one local terminal open, once the settings say which shell it runs.
  const started = useRef(false);
  const openWorkspaceFileRef = useRef<(file: string, folders: string[]) => void>(() => {});
  /** Opens a local terminal in a folder given to PlexusTerm (a file manager's action). */
  const openFolderRef = useRef<(folder: string) => void>(() => {});
  /** The tabs of the last run read from tabs.json, waiting for the session library to reopen (S2). */
  const [pendingRestore, setPendingRestore] = useState<TabsDocument | null>(null);
  /** Startup has opened its tabs: from now on tabs.json follows them (never the empty list before). */
  const [startupDone, setStartupDone] = useState(false);
  /** Panes whose terminal connected once: a later session is a reconnection (S1). */
  const connectedPanes = useRef(new Set<string>());
  /** Opened with a workspace or a folder: its tabs never replace the saved ones in tabs.json. */
  const explicitLaunch = useRef(false);
  /** This window was opened for a tab moved out of another one; it closes with its last tab. */
  const [movedWindow, setMovedWindow] = useState(false);
  /** The tab moved here, until its tab is open: its sessions by the pane ids of the other window. */
  const movedIn = useRef<MovedTab | null>(null);
  /** Sessions moved here from another window, by their pane id here (each pane reads its own once). */
  const adoptions = useRef(new Map<string, Adoption>());
  /** What the panes of tabs.json showed last run (Settings → General), by saved pane id, until restored. */
  const startupScreens = useRef<Record<string, string>>({});
  /** What each restored pane prints before its shell starts, by pane id, until its session starts. */
  const restoredScreens = useRef(new Map<string, string>());
  /** How each terminal pane lets its session go to another window, by pane id. */
  const paneDetachers = useRef(new Map<string, PaneDetach>());
  // Every dialog grows or shrinks by dragging any of its corners.
  useEffect(() => installDialogResize(document), []);
  useEffect(() => {
    if (!terminalSettings.loaded || started.current) return;
    started.current = true;
    // A window opened for a tab moved out of another one opens that tab, with its sessions, and
    // nothing else; it never reads or writes tabs.json.
    void invoke<string | null>("window_handoff_take")
      .catch(() => null)
      .then((handoff) => {
        const moved = parseMovedTab(handoff);
        if (!moved) return startAsUsual();
        explicitLaunch.current = true;
        movedIn.current = moved;
        setMovedWindow(true);
        setPendingRestore(moved.doc);
      });
    // Opened with a VS Code workspace file: its DEV tab instead of the usual terminal; opened with
    // a folder: the usual terminal, started there; otherwise the tabs of the last run when
    // Settings say so.
    const startAsUsual = () => void invoke<string | null>("launch_workspace_take")
      .catch(() => null)
      .then(async (file) => ({ file, folders: file ? await workspaceFoldersOf(file) : [] }))
      .then(async ({ file, folders }) => {
        if (file && folders.length > 0) {
          explicitLaunch.current = true;
          openWorkspaceFileRef.current(file, folders);
          return setStartupDone(true);
        }
        const folder = await invoke<string | null>("launch_folder_take").catch(() => null);
        // Another PlexusTerm already running owns tabs.json, screens.json and the layout history:
        // this one opens a new terminal and never reads or writes them (it would reopen, and
        // resume, the other one's tabs, and the two would write over each other's).
        const secondary = (await invoke<boolean | null>("instance_is_primary").catch(() => null)) === false;
        if (folder || secondary) explicitLaunch.current = true;
        const settings = terminalSettings.settings;
        if (!folder && !secondary && settings.restoreTabs) {
          const [text, screens] = await Promise.all([
            invoke<string | null>("tabs_state_load").catch(() => null),
            settings.restoreScreens ? invoke<string | null>("screens_state_load").catch(() => null) : null,
          ]);
          const saved = parseTabsDocument(text);
          if (saved && saved.tabs.length > 0) {
            startupScreens.current = screensFor(parseScreensDocument(screens), text);
            return setPendingRestore(saved);
          }
        }
        dispatch({ type: "open", target: localTargetOf(folder ? { ...settings, localCwd: folder } : settings) });
        setStartupDone(true);
      });
  }, [terminalSettings.loaded, terminalSettings.settings]);
  const shells = useShells();
  // Once per launch, when Settings allow it: a newer release only shows a notice.
  const [update, setUpdate] = useState<Release | null>(null);
  const updateChecked = useRef(false);
  useEffect(() => {
    if (!terminalSettings.loaded || updateChecked.current) return;
    updateChecked.current = true;
    if (!terminalSettings.settings.checkUpdates) return;
    checkForUpdate()
      .then(({ latest }) => setUpdate(latest))
      .catch(() => {});
  }, [terminalSettings.loaded, terminalSettings.settings.checkUpdates]);
  const dialogs = useDialogs();
  // The whole window follows the terminal colour scheme, like an editor theme.
  const scheme = themeById(terminalSettings.settings.theme);
  useLayoutEffect(() => applyUiTheme(scheme), [scheme]);
  // The interface, the AI chat, the file viewer and the Explorer scale their text apart from the terminal (App.css: --ui-scale).
  const { uiFont, editorFont, fontFamily, uiFontSize, chatFontSize, viewerFontSize, explorerFontSize, tabColumnFontSize } =
    terminalSettings.settings;
  useLayoutEffect(() => {
    const root = document.documentElement.style;
    root.setProperty("--ui-font", uiFont ? `"${uiFont}"` : "system-ui");
    // The file viewer and editor: their own font, or the terminal's.
    root.setProperty("--viewer-font", editorFont || fontFamily);
    root.setProperty("--ui-scale", String(uiFontSize / BASE_TEXT_SIZE));
    root.setProperty("--chat-scale", String(chatFontSize / BASE_TEXT_SIZE));
    root.setProperty("--viewer-scale", String(viewerFontSize / BASE_TEXT_SIZE));
    root.setProperty("--explorer-scale", String(explorerFontSize / BASE_TEXT_SIZE));
    root.setProperty("--tab-column-scale", String(tabColumnFontSize / BASE_TEXT_SIZE));
  }, [uiFont, editorFont, fontFamily, uiFontSize, chatFontSize, viewerFontSize, explorerFontSize, tabColumnFontSize]);
  // The focused pane's border, as Settings → Appearance choose it.
  const { focusBorderColor, focusBorderStrength } = terminalSettings.settings;
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--focus-border", focusBorderCss(focusBorderColor, focusBorderStrength));
  }, [focusBorderColor, focusBorderStrength]);
  // The height of the bars under the panes, as Settings → Appearance sets it.
  const { paneFooterHeight } = terminalSettings.settings;
  useLayoutEffect(() => applyPaneFooterHeight(paneFooterHeight), [paneFooterHeight]);
  // The interface language (S3): the chosen one, or the system's, English when unsupported.
  const language = terminalSettings.settings.language;
  useLayoutEffect(() => setLocale(resolveLocale(language, systemLanguages())), [language]);
  const t = useT();
  const stateRef = useRef(state);
  stateRef.current = state;
  /** Viewers holding unsaved edits, as `tabKey\npaneId`. */
  const unsavedViewers = useRef(new Set<string>());
  /** Marks the file `path` of a viewer pane as holding unsaved edits, or not. */
  const markUnsaved = (tabKey: string, paneId: string, path: string, dirty: boolean) => {
    const id = `${tabKey}\n${paneId}\n${path}`;
    if (dirty) unsavedViewers.current.add(id);
    else unsavedViewers.current.delete(id);
  };
  /**
   * Dispatches a tab action, asking first when it would close a viewer holding unsaved edits or
   * show another file in it (its tab, its terminal or the viewer itself closing).
   */
  /**
   * Applies a tab action, asking first when it would discard unsaved edits or close shared panes
   * ("This tab is shared with N people. Stop sharing and close?"). `exited`: the pane's program
   * exited, which ends its share by itself.
   */
  const dispatchKeepingEdits = async (action: TabsAction, exited = false) => {
    const before = stateRef.current;
    const after = tabsReducer(before, action);
    const remaining = new Set(after.tabs.flatMap((tab) => paneIds(tab.layout)));
    const closingShared = exited
      ? []
      : before.tabs.flatMap((tab) => paneIds(tab.layout)).filter((id) => !remaining.has(id) && shares.byPane[id]);
    if (closingShared.length > 0) {
      const count = shares.viewersOf(closingShared);
      const question = t("share.close.question", { count });
      if (!(await dialogs.confirm({ message: question, confirmLabel: t("share.close.confirm"), danger: true }))) return;
      closingShared.forEach((id) => shares.stop(id));
    }
    // A file with unsaved edits is lost when it is no longer open in its viewer, or is read again.
    const lost = before.tabs.flatMap((tab) =>
      Object.entries(tab.viewers ?? {}).flatMap(([paneId, viewer]) => {
        const kept = after.tabs.find((next) => next.key === tab.key)?.viewers?.[paneId];
        const keptFiles = kept ? viewerFiles(kept) : [];
        const single = !viewer.files;
        return viewerFiles(viewer)
          .filter((file) => {
            if (!unsavedViewers.current.has(`${tab.key}\n${paneId}\n${file.path}`)) return false;
            // Without tabs, the viewer reads its file again whenever its count changes.
            if (single) return kept?.opened !== viewer.opened;
            return !keptFiles.some((k) => k.path === file.path && k.opened === file.opened);
          })
          .map((file) => basename(file.path));
      }),
    );
    if (lost.length > 0) {
      const question = t("app.viewer.discardQuestion", { name: lost.join(", ") });
      if (!(await dialogs.confirm({ message: question, confirmLabel: t("app.viewer.discard"), danger: true }))) return;
    }
    dispatch(action);
  };
  const sessions = useSessionLibrary();
  const sessionSync = useSessionSync(sessions, terminalSettings.settings.syncFolder);
  const settingsSync = useSettingsSync(
    terminalSettings,
    terminalSettings.settings.settingsSyncFolder,
    modal?.kind === "settings",
  );
  // Tunnels run over SSH, so they only see SSH sessions.
  const sshSessions = useMemo(() => sessions.library.sessions.filter(isSshSession), [sessions.library.sessions]);
  const tunnels = useTunnels();
  const launcher = useTunnelLauncher(
    sessions.library.sessions,
    tunnels.statusOf,
    tunnels.reportError,
    tunnels.list.tunnels,
  );
  const [paneMeta, setPaneMeta] = useState<Record<string, PaneMeta>>({});
  // The sidebar opens on the tab it was left on; the first launch shows Sessions.
  const [sidebarView, setSidebarView] = useState<SidebarView>(() => loadSidebarView(SIDEBAR_VIEWS) ?? "sessions");
  useEffect(() => saveSidebarView(sidebarView), [sidebarView]);
  /** A tab chosen in an earlier run: the terminal PlexusTerm starts with does not replace it. */
  const keepStartupView = useRef(loadSidebarView(SIDEBAR_VIEWS) !== null);
  const [followCwd, setFollowCwd] = useState(true);
  const [followLocalCwd, setFollowLocalCwd] = useState(true);
  // Multi-execution is off at start and never persisted (S11.4).
  const [multiExec, setMultiExec] = useState(false);
  const [writers] = useState(createWriterRegistry);
  /** Non-blocking message, e.g. a saved password the keyring refused to delete. */
  const [notice, setNotice] = useState<string | null>(null);
  /** Opens RDP sessions in the system's RDP client (R15–R17), with the client set in Settings → Connections. */
  const nativeLauncher = useNativeLauncher(terminalSettings.settings.rdpClientPath, setNotice);
  /**
   * V10 (R15): opens VNC sessions in the system's VNC viewer, with the client set in Settings →
   * Connections; a tunnelled session's SSH questions are asked with the embedded pane's prompts.
   */
  const vncNativeLauncher = useVncNativeLauncher(terminalSettings.settings.vncClientPath, sessions.library.sessions, setNotice);
  /** Each RDP tab's connection, as its pane reports it: the tab's icon and menu follow it (R14a). */
  const [rdpStatus, setRdpStatus] = useState<ReadonlyMap<string, RdpTabStatus>>(() => new Map());
  const reportRdpStatus = (key: string, status: RdpTabStatus) =>
    setRdpStatus((current) => new Map(current).set(key, status));
  /**
   * The remote desktop tabs whose pane has the keyboard: the tab shows a lock, since the pane draws
   * nothing over the remote desktop.
   */
  const [rdpCaptured, setRdpCaptured] = useState<ReadonlySet<string>>(() => new Set());
  const reportRdpCaptured = (key: string, captured: boolean) =>
    setRdpCaptured((current) => {
      if (current.has(key) === captured) return current;
      const next = new Set(current);
      if (captured) next.add(key);
      else next.delete(key);
      return next;
    });
  /** R13, VNC R14: the remote desktop tabs whose status HUD is on, toggled from the tab menu and the palette. */
  const [rdpHud, setRdpHud] = useState<ReadonlySet<string>>(() => new Set());
  /**
   * T27: the remote desktop tab shown in full screen, if any: only one at a time. Its pane puts the
   * window in full screen and covers it, and reports when it leaves.
   */
  const [fullScreenTab, setFullScreenTab] = useState<string | null>(null);
  /** T27: the tab menu's and the palette's Full screen: the tab comes forward, over the whole window. */
  const enterFullScreen = (key: string) => {
    if (key !== state.activeKey) dispatch({ type: "activate", key });
    setFullScreenTab(key);
  };
  /** T27: a pane entering or leaving full screen itself (its button, Ctrl+Alt+Enter, its bar). */
  const fullScreenChange = (key: string) => (on: boolean) =>
    setFullScreenTab((current) => (on ? key : current === key ? null : current));
  // T27: another tab (or none) became the active one: the full screen tab leaves it.
  useEffect(() => {
    if (fullScreenTab !== null && fullScreenTab !== state.activeKey) setFullScreenTab(null);
  }, [fullScreenTab, state.activeKey]);
  /**
   * VNC (R9, R10): the level and the scaling each VNC tab shows now, from its tab menu or the
   * palette. A tab missing here shows the ones its session saved.
   */
  const [vncView, setVncView] = useState<ReadonlyMap<string, VncMenuState>>(() => new Map());
  /**
   * What a VNC tab's menu says is in force: the choice made during this window, or what the tab's
   * session saved.
   */
  const vncMenuState = (key: string): VncMenuState | null => {
    const tab = state.tabs.find((candidate) => candidate.key === key);
    if (!tab || tab.target.type !== "vnc") return null;
    return (
      vncView.get(key) ?? {
        quality: vncQualityFromSaved(tab.target.quality),
        scaling: tab.target.scaling,
        viewOnly: tab.target.viewOnly === true,
        clipboard: tab.target.clipboard !== false,
        clipboardAvailable: true,
      }
    );
  };
  /** Applies a VNC tab's live menu state at once; its pane sends the change to the live session. */
  const updateVncView = (key: string, change: Partial<VncMenuState>) => {
    setVncView((choices) => {
      const tab = state.tabs.find((candidate) => candidate.key === key);
      if (!tab || tab.target.type !== "vnc") return choices;
      const current = choices.get(key) ?? {
        quality: vncQualityFromSaved(tab.target.quality),
        scaling: tab.target.scaling,
        viewOnly: tab.target.viewOnly === true,
        clipboard: tab.target.clipboard !== false,
        clipboardAvailable: true,
      };
      return new Map(choices).set(key, { ...current, ...change });
    });
  };
  /** R12: toggles shared clipboard on a live VNC tab (respecting availability and view-only). */
  const toggleVncClipboard = (key: string) => {
    const current = vncMenuState(key);
    if (!current) return;
    if (current.clipboardAvailable === false) {
      setNotice(t("vnc.menu.clipboardUnavailable"));
      return;
    }
    if (current.viewOnly) {
      setNotice(t("vnc.menu.clipboardViewOnly"));
      return;
    }
    updateVncView(key, { clipboard: !(current.clipboard ?? true) });
  };
  /** R13: toggles view-only mode on a live VNC tab without reconnecting. */
  const toggleVncViewOnly = (key: string) => {
    const current = vncMenuState(key);
    if (!current) return;
    updateVncView(key, { viewOnly: !(current.viewOnly ?? false) });
  };
  /** R14b: asks a live VNC session for a full non-incremental screen refresh. */
  const refreshVncTab = async (key: string) => {
    const tab = state.tabs.find((candidate) => candidate.key === key);
    if (!tab || tab.target.type !== "vnc") return;
    try {
      await refreshVnc(vncSessionId(key));
    } catch (err) {
      diagWarn(DIAG_PROTOCOL.VNC, `screen refresh failed (${errorFacts(DIAG_PROTOCOL.VNC, err)})`);
    }
  };
  /** R14b: saves a PNG screenshot of a live VNC session to a user-chosen file. */
  const saveVncTabScreenshot = async (key: string) => {
    const tab = state.tabs.find((candidate) => candidate.key === key);
    if (!tab || tab.target.type !== "vnc") return;
    const path = await saveFile({
      title: t("vnc.menu.saveScreenshot"),
      defaultPath: "screenshot.png",
      filters: [{ name: "PNG", extensions: ["png"] }],
    });
    if (typeof path !== "string") return;
    try {
      const saved = await saveVncScreenshot(vncSessionId(key), path);
      setNotice(t(saved ? "vnc.screenshot.saved" : "vnc.screenshot.failed"));
    } catch (err) {
      diagError(DIAG_PROTOCOL.VNC, `screenshot save failed (${errorFacts(DIAG_PROTOCOL.VNC, err)})`);
      setNotice(t("vnc.screenshot.failed"));
    }
  };
  /** R14b: copies a screenshot of a live VNC session to the OS clipboard. */
  const copyVncTabScreenshot = async (key: string) => {
    const tab = state.tabs.find((candidate) => candidate.key === key);
    if (!tab || tab.target.type !== "vnc") return;
    try {
      const copied = await copyVncScreenshot(vncSessionId(key));
      setNotice(t(copied ? "vnc.screenshot.copied" : "vnc.screenshot.failed"));
    } catch (err) {
      diagError(DIAG_PROTOCOL.VNC, `screenshot copy failed (${errorFacts(DIAG_PROTOCOL.VNC, err)})`);
      setNotice(t("vnc.screenshot.failed"));
    }
  };
  /**
   * Whether each RDP tab's remote clipboard holds files (R10c): the tab menu and the palette offer
   * **Save copied files…** only while one does, so nothing is ever downloaded automatically.
   */
  const [rdpFiles, setRdpFiles] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const reportRdpFiles = (key: string, available: boolean) =>
    setRdpFiles((current) => {
      if ((current.get(key) ?? false) === available) return current;
      return new Map(current).set(key, available);
    });
  /** The native client of a session that closed right away (T5), and why. */
  const [nativeExit, setNativeExit] = useState<NativeExitNotice | null>(null);
  /** The client found (R16), asked only while an RDP session is saved or open; null greys out "Open in native client". */
  const nativeClient = useNativeClient(
    terminalSettings.settings.rdpClientPath,
    terminalSettings.loaded &&
      (sessions.library.sessions.some(isRdpSession) || state.tabs.some((tab) => isRemoteDesktop(tab.target))),
  );
  /** The VNC viewer found (R15), asked only while a VNC session is saved or open; null greys out its "Open in native client". */
  const vncNativeClient = useVncNativeClient(
    terminalSettings.settings.vncClientPath,
    terminalSettings.loaded &&
      (sessions.library.sessions.some(isVncSession) || state.tabs.some((tab) => tab.target.type === "vnc")),
  );
  const shares = useShares((shareNotice: ShareNotice) => {
    const text = noticeText(shareNotice);
    setNotice(text);
    // Nobody joins unnoticed, and a password wait is told even out of sight (PRD-share §4.1.3, §6.2).
    if (shareNotice.kind === "joinRequest" || shareNotice.kind === "joined") {
      void showSystemNotification(t("share.join.title", { tab: shareNotice.tab }), text);
    }
    if (shareNotice.kind === "password") void showSystemNotification("PlexusTerm", text);
  });
  /** Writes tabs.json and screens.json before quitting; set once they are known (below). */
  const saveBeforeQuit = useRef<() => Promise<unknown>>(() => Promise.resolve());
  const sharesRef = useRef(shares);
  sharesRef.current = shares;
  // Quitting with shares asks first; the backend holds the window until the answer.
  useEffect(() => {
    const stop = listenHere("share-quit-requested", () => {
      const all = Object.keys(sharesRef.current.byPane);
      const count = sharesRef.current.viewersOf(all);
      void dialogs
        .confirm({ message: t("share.close.quitQuestion", { count }), confirmLabel: t("share.close.quit"), danger: true })
        .then(async (yes) => {
          if (!yes) return;
          // What the tabs and terminals show is written before quitting.
          await saveBeforeQuit.current();
          await invoke("share_quit");
        });
    });
    return () => void stop.then((unlisten) => unlisten()).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // A moved tab's window being closed: its tabs close first, their sessions with them (unsaved
  // edits ask, and can keep it open), then it closes itself once it has none (see moveToWindow).
  const closeMovedWindow = useRef<() => void>(() => {});
  useEffect(() => {
    const stop = listenHere("moved-window-close-requested", () => closeMovedWindow.current());
    return () => void stop.then((unlisten) => unlisten()).catch(() => {});
  }, []);
  const macros = useMacros();
  const [macroTargets] = useState(() => createTargetRegistry<MacroTarget>());
  // Refs too: keystrokes can arrive before the next render.
  const [recording, setRecording] = useState(false);
  const recordingRef = useRef(false);
  const recorded = useRef<string[]>([]);
  const [running, setRunning] = useState<RunningMacro | null>(null);
  const runRef = useRef<MacroRun | null>(null);
  /** The values last typed for each macro's variables, by macro id; memory only, never saved (S4). */
  const macroValues = useRef(new Map<string, Record<string, string>>());
  const [assistTargets] = useState(() => createTargetRegistry<AssistTarget>());
  /** What Find in all tabs reads and selects in each terminal pane. */
  const [findTargets] = useState(() => createTargetRegistry<FindTarget>());
  const [chatDrops] = useState(() => createTargetRegistry<ChatTarget>());
  /** Each terminal's own actions (find, copy, clear…), for the command palette. */
  const [paneShortcuts] = useState(() => createTargetRegistry<(shortcut: Shortcut) => void>());
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [findAllOpen, setFindAllOpen] = useState(false);
  /** The history search: the commands of the focused terminal's computer, newest first. */
  const [historyItems, setHistoryItems] = useState<PaletteItem[] | null>(null);
  /** The app's actions as the keyboard runs them, kept by the shortcut effect below. */
  const runShortcutRef = useRef<(shortcut: Shortcut, fromPalette?: boolean) => void>(() => {});
  const [aiLimit] = useState(() => createAiLimiter());
  const [aiHints, setAiHints] = useState<Record<string, AiHint>>({});
  /** Folders added to each DEV tab's workspace, by tab key (VS Code-style roots in the Explorer). */
  const [workspaceFolders, setWorkspaceFolders] = useState<Record<string, string[]>>({});
  /** This window's toolbar colour (right-click the toolbar), to tell PlexusTerm windows apart. */
  const [toolbarColor, setToolbarColorState] = useState<string | null>(loadToolbarColor);
  const [toolbarMenu, setToolbarMenu] = useState<{ x: number; y: number } | null>(null);
  const setToolbarColor = (color: string | null) => {
    setToolbarColorState(color);
    saveToolbarColor(color);
  };
  /** Bumped on every assistant open: a new key restarts the X's spin (S5); 0 = not spinning. */
  const [spin, setSpin] = useState(0);
  const platform = usePlatform();

  const updatePane = useCallback((paneId: string, patch: Partial<PaneMeta>) => {
    setPaneMeta((prev) => {
      const current = prev[paneId] ?? NO_SESSION;
      const next = { ...current, ...patch };
      return next.sessionId === current.sessionId &&
        next.cwd === current.cwd &&
        next.excluded === current.excluded &&
        next.logging === current.logging &&
        next.attention === current.attention &&
        next.prompts === current.prompts &&
        next.branch === current.branch &&
        sameTracking(next.tracking, current.tracking) &&
        next.busy === current.busy &&
        next.title === current.title &&
        next.screen === current.screen
        ? prev
        : { ...prev, [paneId]: next };
    });
  }, []);

  /** Counts a pane's prompts, so its git branch is read again after each command. */
  const promptCameBack = useCallback((paneId: string) => {
    setPaneMeta((prev) => {
      const current = prev[paneId] ?? NO_SESSION;
      return { ...prev, [paneId]: { ...current, prompts: current.prompts + 1 } };
    });
  }, []);

  /**
   * DEV mode's project for a tab turning on (S10): the folder the tool was opened in, the pane's
   * shell folder (OSC 7, else asked from the backend); null when it cannot be known (Mosh, Telnet
   * and serial terminals have no channel to ask through).
   */
  const locateProject: LocateProject = async (tabKey, paneId) => {
    const tab = state.tabs.find((t) => t.key === tabKey);
    const sessionId = paneMeta[paneId]?.sessionId ?? null;
    const kind = tab?.target.type;
    if (sessionId === null || (kind !== "local" && kind !== "ssh")) return null;
    const folder =
      paneMeta[paneId]?.cwd ?? (kind === "local" ? await local.shellCwd(sessionId) : await sftp.shellCwd(sessionId));
    if (!folder) return null;
    return { folder, root: folder };
  };
  const dev = useDevMode(locateProject);
  const { forget: forgetDev, toggle: devToggle, show: devShow } = dev;
  const { recentFolderLimit } = terminalSettings.settings;
  /** The last local folders DEV mode was used in, newest first (the Explorer's Recent folders). */
  const [savedRecentFolders, setRecentFolders] = useState<readonly string[]>(loadRecentFolders);
  // A lower limit in Settings shortens the list at once; the next folder saves it shortened.
  const recentFolders = savedRecentFolders.slice(0, recentFolderLimit);
  /** The workspace files last opened or saved, newest first, listed above the recent folders. */
  const [savedRecentWorkspaces, setRecentWorkspaces] = useState<readonly string[]>(loadRecentWorkspaces);
  const recentWorkspaces = savedRecentWorkspaces.slice(0, recentFolderLimit);
  const rememberWorkspace = (file: string) =>
    setRecentWorkspaces((prev) => {
      const next = addRecentFolder(prev, file, recentFolderLimit);
      if (next !== prev) saveRecentWorkspaces(next);
      return next;
    });
  /** Where the recent folders' menu opened by its shortcut shows, or null while closed. */
  /** The last screen read of each DEV tab's AI CLI pane, to judge it again when its title changes (S2). */
  const agentScreens = useRef(new Map<string, string>());
  const [recentMenu, setRecentMenu] = useState<{ x: number; y: number } | null>(null);
  /** The project each local DEV tab was last recorded with: a tab is recorded once per project. */
  const recordedDev = useRef(new Map<string, string>());
  useEffect(() => {
    for (const tab of state.tabs) {
      const tabDev = dev.state[tab.key];
      const folder = tabDev ? (tabDev.root ?? tabDev.folder) : null;
      if (folder === null) recordedDev.current.delete(tab.key);
      if (folder === null || tab.target.type !== "local" || recordedDev.current.get(tab.key) === folder) continue;
      recordedDev.current.set(tab.key, folder);
      setRecentFolders((prev) => {
        const next = addRecentFolder(prev, folder, recentFolderLimit);
        if (next !== prev) saveRecentFolders(next);
        return next;
      });
    }
  }, [state.tabs, dev.state, recentFolderLimit]);
  /**
   * Whether `tab` is a remote desktop, saying so when it is: the terminal-only features that check
   * it (DEV mode, sharing, macros and their recording, AI chat, file viewer, recording player) do
   * nothing there (R5a).
   */
  const refusedOnDesktop = (tab: Tab | null | undefined): boolean => {
    if (!tab || !isRemoteDesktop(tab.target)) return false;
    setNotice(t("rdp.terminalOnly"));
    return true;
  };
  /** A tab's panes other than `pane` and its own viewer and chat: what DEV mode on `pane` hides. */
  const othersOf = (tab: Tab, pane: string) => {
    const linkOf = (id: string) => tab.chats[id] ?? tab.viewers?.[id];
    return paneIds(tab.layout).filter((id) => (linkOf(id)?.terminalPaneId ?? id) !== pane);
  };
  /**
   * Turns a tab's DEV mode on or off by hand from one of its terminals. On, the tab shows only that
   * terminal (and its viewer and chat): its other panes are hidden until DEV mode is turned off.
   */
  const toggleDev = useCallback(
    (tab: Tab, pane: string) => {
      // A remote desktop runs no AI CLI.
      if (refusedOnDesktop(tab)) return;
      devToggle(tab.key, pane, othersOf(tab, pane));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [devToggle],
  );

  // Forget what closed panes reported.
  useEffect(() => {
    forgetDev(new Map(state.tabs.map((t) => [t.key, paneIds(t.layout)])));
    const open = new Set(state.tabs.flatMap((t) => paneIds(t.layout)));
    setPaneMeta((prev) => {
      const ids = Object.keys(prev).filter((id) => open.has(id));
      return ids.length === Object.keys(prev).length ? prev : Object.fromEntries(ids.map((id) => [id, prev[id]]));
    });
    setAiHints((prev) => {
      const ids = Object.keys(prev).filter((id) => open.has(id));
      return ids.length === Object.keys(prev).length ? prev : Object.fromEntries(ids.map((id) => [id, prev[id]]));
    });
    forgetChatsExcept(open);
    const tabKeys = new Set(state.tabs.map((t) => t.key));
    setWorkspaceFolders((prev) => {
      const keys = Object.keys(prev).filter((key) => tabKeys.has(key));
      return keys.length === Object.keys(prev).length ? prev : Object.fromEntries(keys.map((key) => [key, prev[key]]));
    });
  }, [state.tabs, forgetDev]);
  // The conversations belong to this window's terminals.
  useEffect(() => () => forgetChatsExcept(new Set()), []);

  const activeTab = state.tabs.find((t) => t.key === state.activeKey) ?? null;
  // The title bar names the focused tab, as the tab bar shows it, and the repository it works in:
  // DEV mode's project root, else the git repository holding a local terminal's folder.
  const activeTitle = activeTab ? tabTitle(activeTab) : null;
  const activeRoot = activeTab ? (dev.state[activeTab.key]?.root ?? null) : null;
  const activeLocalCwd =
    activeTab?.target.type === "local" ? (paneMeta[terminalPaneOf(activeTab)]?.cwd ?? null) : null;
  const [activeRepo, setActiveRepo] = useState<string | null>(null);
  useEffect(() => {
    if (activeRoot) return setActiveRepo(basename(activeRoot) || null);
    if (!activeLocalCwd) return setActiveRepo(null);
    let live = true;
    void local
      .repoInfo(activeLocalCwd)
      .then((repo) => live && setActiveRepo(repo ? basename(repo.root) || null : null))
      .catch(() => live && setActiveRepo(null));
    return () => {
      live = false;
    };
  }, [activeRoot, activeLocalCwd]);
  useEffect(() => {
    // Outside Tauri (tests) there is no window to name.
    try {
      void getCurrentWindow()
        .setTitle(windowTitle(activeTitle, activeRepo))
        .catch(() => {});
    } catch {
      /* no window */
    }
  }, [activeTitle, activeRepo]);
  /** A tab opened from a DEV tab (+, Duplicate, Open in terminal): it turns DEV mode on once its shell has started. */
  const devOnStart = useRef<string | null>(null);
  useEffect(() => {
    const tab = state.tabs.find((t) => t.key === devOnStart.current);
    if (!tab) return;
    const pane = terminalPaneOf(tab);
    if ((paneMeta[pane]?.sessionId ?? null) === null) return;
    devOnStart.current = null;
    if (!dev.state[tab.key]) devToggle(tab.key, pane);
  }, [state.tabs, paneMeta, dev.state, devToggle]);
  // SFTP and the followed folder belong to the focused pane of the active tab (S11.5); an AI
  // chat pane stands for its terminal (S9).
  const activePane = activeTab ? terminalPaneOf(activeTab) : null;
  const activeSession = (activePane && paneMeta[activePane]) || NO_SESSION;
  // DEV mode of the active tab (S10): its file lists stay at the project the CLI started in.
  const activeDev = activeTab ? dev.state[activeTab.key] : undefined;
  const devAnchor = activeDev ? (activeDev.root ?? activeDev.folder) : null;
  /**
   * The DEV look (tab column, VS Code-style lists): the active tab's DEV mode, or, when Settings keep
   * it, any open DEV tab's.
   */
  const keepDevLook =
    terminalSettings.settings.devOtherTab === "keep" && state.tabs.some((tab) => dev.state[tab.key] !== undefined);
  const devLook = activeDev !== undefined || keepDevLook;
  /** DEV mode lays the tabs out as a column at the right (S13), unless Settings keep the usual bar. */
  const devColumn = devLook && terminalSettings.settings.devTabsLayout === "column";
  /** The active tab as last seen, and whether it was in DEV mode then. */
  const lastActive = useRef<{ key: string; dev: boolean } | null>(null);
  // Settings may turn DEV mode on in a tab gone to from a DEV tab (still open, so not one closed).
  useEffect(() => {
    const before = lastActive.current;
    lastActive.current = activeTab ? { key: activeTab.key, dev: activeDev !== undefined } : null;
    if (!activeTab || !before || before.key === activeTab.key || !before.dev || activeDev !== undefined) return;
    if (terminalSettings.settings.devOtherTab !== "activate" || !DEV_TARGETS.has(activeTab.target.type)) return;
    if (!state.tabs.some((tab) => tab.key === before.key)) return;
    toggleDev(activeTab, terminalPaneOf(activeTab));
  });
  const sftpSessionId = activeTab?.target.type === "ssh" ? activeSession.sessionId : null;
  /**
   * The DEV tab whose Explorer view is pinned (Pin Explorer view): the Explorer keeps showing its
   * folders while other terminals open or are active; null shows the active tab's.
   */
  const [pinnedExplorer, setPinnedExplorer] = useState<string | null>(null);
  const pinnedTab =
    pinnedExplorer !== null && dev.state[pinnedExplorer] ? (state.tabs.find((t) => t.key === pinnedExplorer) ?? null) : null;
  // A pinned tab closed or out of DEV mode unpins, so it never comes back pinned on its own.
  useEffect(() => {
    if (pinnedExplorer !== null && pinnedTab === null) setPinnedExplorer(null);
  }, [pinnedExplorer, pinnedTab]);
  const explorerTab = pinnedTab ?? activeTab;
  const explorerPane = explorerTab ? terminalPaneOf(explorerTab) : null;
  const explorerSession = (explorerPane && paneMeta[explorerPane]) || NO_SESSION;
  const explorerDev = explorerTab ? dev.state[explorerTab.key] : undefined;
  const explorerAnchor = explorerDev ? (explorerDev.root ?? explorerDev.folder) : null;
  // The Explorer tab belongs to a local terminal; its pty id lets the backend read the shell's folder.
  const localPtyId = explorerTab?.target.type === "local" ? explorerSession.sessionId : null;
  // What the sidebar shows, not only the tab chosen: SFTP chosen on an SSH tab shows the Explorer
  // for a local one, and the Explorer chosen shows SFTP for an SSH tab.
  const shownView = terminalSettings.settings.sidebarCollapsed
    ? null
    : shownSidebarView(sidebarView, sftpSessionId !== null, localPtyId !== null);
  const localShown = localPtyId !== null && shownView === "explorer";
  const localCwd = useShellCwd(localPtyId, explorerSession.cwd, localShown && followLocalCwd);
  // SFTP follows a remote shell without OSC 7 by reading its folder on the server.
  const sftpShown = sftpSessionId !== null && shownView === "sftp";
  const sftpCwd = useShellCwd(sftpSessionId, activeSession.cwd, sftpShown && followCwd, sftp.shellCwd);
  // The file lists read their git status again while the active terminal prints (AI CLIs edit
  // files as they go), through the same output feed macros wait on.
  const activeSessionId = activeSession.sessionId;
  const activePaneOutput = useCallback(
    (listener: (text: string) => void) =>
      (activePane !== null && activeSessionId !== null ? macroTargets.get(activePane)?.subscribe(listener) : undefined) ??
      (() => {}),
    [activePane, activeSessionId, macroTargets],
  );
  const explorerSessionId = explorerSession.sessionId;
  const explorerPaneOutput = useCallback(
    (listener: (text: string) => void) =>
      (explorerPane !== null && explorerSessionId !== null ? macroTargets.get(explorerPane)?.subscribe(listener) : undefined) ??
      (() => {}),
    [explorerPane, explorerSessionId, macroTargets],
  );
  const canSplit =
    activeTab !== null &&
    activeTab.target.type !== "shared" &&
    !isRemoteDesktop(activeTab.target) &&
    paneIds(activeTab.layout).length < MAX_PANES;
  const loggingTabs = new Set(
    state.tabs.filter((t) => paneIds(t.layout).some((id) => paneMeta[id]?.logging)).map((t) => t.key),
  );
  const attentionTabs = new Set(
    state.tabs.filter((t) => paneIds(t.layout).some((id) => paneMeta[id]?.attention)).map((t) => t.key),
  );
  /** Shared tabs and the people connected to them (the sharing mark). */
  const sharedTabs = new Map(
    state.tabs
      .filter((tab) => paneIds(tab.layout).some((id) => shares.byPane[id]))
      .map((tab) => [tab.key, shares.viewersOf(paneIds(tab.layout))] as const),
  );
  /** The Share dialog of a tab: its shared pane, or the focused one to share. */
  const openShare = (key: string) => {
    const tab = state.tabs.find((t) => t.key === key);
    if (!tab) return;
    // A remote desktop has no terminal to share.
    if (refusedOnDesktop(tab)) return;
    const sharedPane = paneIds(tab.layout).find((id) => shares.byPane[id]);
    const paneId = sharedPane ?? (isTerminalPane(tab, tab.focusedPane) ? tab.focusedPane : terminalPaneOf(tab));
    if (paneId) setModal({ kind: "share", tabKey: key, paneId });
  };
  const devTabs = new Set(Object.keys(dev.state));
  /** Tabs whose CLI is working: its pane is printing (S13). */
  const busyTabs = new Set(
    Object.entries(dev.state)
      .filter(([, tabDev]) => tabDev.cli !== null && tabDev.pane !== null && paneMeta[tabDev.pane]?.busy)
      .map(([key]) => key),
  );
  /** What each DEV tab's AI CLI is seen doing now (S2), by tab. */
  const observedAgents = new Map(
    Object.entries(dev.state).flatMap(([key, tabDev]) =>
      tabDev.cli !== null && tabDev.pane !== null
        ? [[key, observedAgent(paneMeta[tabDev.pane]?.screen ?? null, paneMeta[tabDev.pane]?.busy ?? false)] as const]
        : [],
    ),
  );
  /** One sound per tab and kind at most every few seconds, with the notifications' limits (S11). */
  const [agentSounder] = useState(() => createNotifier({ send: (sound) => playAgentSound(sound as AgentSound) }));
  const agentSoundsOn = useRef(terminalSettings.settings.agentSounds);
  agentSoundsOn.current = terminalSettings.settings.agentSounds;
  /** The state of each DEV tab's agent (S2); a sound when one out of sight finishes or waits for an answer (S11). */
  const agentStates = useAgentStates(observedAgents, activeTab?.key ?? null, (tab, from, to) => {
    if (!agentSoundsOn.current || from === to) return;
    const lookedAt = tab === activeTab?.key && document.hasFocus();
    if (to === "done" || (to === "blocked" && !lookedAt)) agentSounder.notify(`${tab}:${to}`, to, "");
  });
  /** Every AI agent of every tab, local or remote (S3, S12), in the tabs' order. */
  const agents = state.tabs.flatMap((tab) => {
    const tabDev = dev.state[tab.key];
    if (!tabDev?.cli || tabDev.pane === null) return [];
    return [{ tab: tab.key, pane: tabDev.pane, cli: tabDev.cli, title: tabTitle(tab), state: agentStates.get(tab.key) ?? ("idle" as AgentState) }];
  });
  const [agentsOpen, setAgentsOpen] = useState(false);
  const goToAgent = (agent: { tab: string; pane: string }) => {
    dispatch({ type: "activate", key: agent.tab });
    dispatch({ type: "focusPane", key: agent.tab, paneId: agent.pane });
  };
  const agentLabel = (state: AgentState) =>
    t(state === "blocked" ? "app.tabs.agentBlocked" : state === "done" ? "app.tabs.agentDone" : state === "working" ? "app.tabs.working" : "app.tabs.agentIdle");
  /** The agents' list (S3): most urgent first; typing a state's name keeps the agents in it. */
  const agentItems = (): PaletteItem[] =>
    byUrgency(agents).map((agent) => ({
      id: agent.tab,
      group: "agents" as const,
      label: agent.title,
      detail: `${agentLabel(agent.state)} · ${cliName(agent.cli)}`,
      run: () => goToAgent(agent),
    }));
  const agentKeys = useRef({ next: () => {}, list: () => {} });
  agentKeys.current = {
    next: () => {
      const agent = nextAgentToVisit(agents, state.activeKey);
      if (agent) goToAgent(agent);
      else setNotice(t("app.notice.noAgentWaiting"));
    },
    list: () => setAgentsOpen(true),
  };
  /** The terminals of each DEV tab that keeps some out of sight, for the column; `shown`: the one on screen. */
  const hiddenPanes = new Map(
    state.tabs.flatMap((tab) => {
      const hidden = dev.state[tab.key]?.hidden ?? [];
      const terminals = paneIds(tab.layout).filter((id) => isTerminalPane(tab, id));
      const out = terminals.filter((id) => hidden.includes(id));
      if (out.length === 0 || out.length === terminals.length) return [];
      return [
        [
          tab.key,
          terminals.map((id) => {
            const cwd = paneMeta[id]?.cwd;
            // Numbered by its place among the tab's terminals, so it keeps its number when shown.
            const n = paneIds(tab.layout).filter((p) => isTerminalPane(tab, p)).indexOf(id) + 1;
            return {
              id,
              title: paneMeta[id]?.title || t("app.tabs.terminalN", { n }),
              folder: cwd ? basename(cwd) || cwd : null,
              shown: !hidden.includes(id),
            };
          }),
        ] as const,
      ];
    }),
  );
  /** The tab column of DEV mode (S13): each tab's CLI and project folder (its terminal's folder outside DEV mode). */
  const tabDetails = new Map(
    state.tabs.map((t) => {
      const tabDev = dev.state[t.key];
      const folder = tabDev ? (tabDev.root ?? tabDev.folder) : (paneMeta[terminalPaneOf(t)]?.cwd ?? null);
      return [t.key, { cli: tabDev?.cli ?? null, folder: folder ? basename(folder) : null }];
    }),
  );

  // The pane being looked at loses its attention mark: when it gets the focus, and when the window
  // comes back to the front with it focused.
  const lookedAt = activeTab?.focusedPane ?? null;
  const lookedAtRef = useRef(lookedAt);
  lookedAtRef.current = lookedAt;
  useEffect(() => {
    if (lookedAt !== null && document.hasFocus()) updatePane(lookedAt, { attention: false });
  }, [lookedAt, updatePane]);
  useEffect(() => {
    const onFocus = () => {
      if (lookedAtRef.current !== null) updatePane(lookedAtRef.current, { attention: false });
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [updatePane]);
  const [notifier] = useState(() =>
    createNotifier({ send: (title, body) => void showSystemNotification(title, body) }),
  );

  // Terminal panes only: AI chat panes never take part in multi-execution (S9).
  const allPanes: PaneInfo[] = state.tabs.flatMap((t) =>
    paneIds(t.layout).filter((id) => isTerminalPane(t, id)).map((id) => ({
      id,
      sessionId: paneMeta[id]?.sessionId ?? null,
      excluded: paneMeta[id]?.excluded ?? false,
    })),
  );

  /** Mirrors what is typed in the focused pane of the active tab to the other panes of the group. */
  const broadcast = (paneId: string, data: string) => {
    if (!multiExec || !activeTab || activeTab.focusedPane !== paneId) return;
    writers.write(broadcastTargets(allPanes, paneId), data);
  };

  /** Records what is typed in the focused pane of the active tab while recording (S16.2). */
  const record = (paneId: string, data: string) => {
    if (recordingRef.current && activeTab?.focusedPane === paneId) recorded.current = recorderReduce(recorded.current, data);
  };

  const toggleRecording = () => {
    if (!recordingRef.current) {
      if (macros.status.state !== "ready") return setNotice(t("app.notice.macrosUnreadable"));
      // Keys typed into a remote desktop are not recorded.
      if (refusedOnDesktop(activeTab)) return;
      recorded.current = [];
      recordingRef.current = true;
      setRecording(true);
      return;
    }
    recordingRef.current = false;
    setRecording(false);
    const steps = recordedSteps(recorded.current);
    recorded.current = [];
    if (steps.length === 0) setNotice(t("app.notice.nothingRecorded"));
    else setModal({ kind: "nameMacro", steps });
  };

  /**
   * Plays a macro into the focused pane of the active tab, through its normal input path (S16.3).
   * A macro with variables first asks for their values (S4); cancelling plays nothing.
   */
  const startMacro = async (macro: Macro) => {
    if (runRef.current) return setNotice(t("app.notice.macroRunning"));
    // Macros type into terminals only.
    if (refusedOnDesktop(activeTab)) return;
    const paneId = activeTab?.focusedPane;
    if (!paneId || !macroTargets.get(paneId)) return setNotice(t("app.notice.noMacroTarget"));
    const variables = macroVariables(macro);
    if (variables.length > 0) {
      const last = macroValues.current.get(macro.id) ?? {};
      const answers = await dialogs.promptFields({
        title: t("macros.variables.title", { name: macro.name }),
        message: t("macros.variables.message"),
        fields: variables.map((v) => ({ label: v.name, defaultValue: last[v.name] ?? v.default ?? "" })),
        confirmLabel: t("macros.variables.play"),
      });
      if (answers === null) return;
      const values = Object.fromEntries(variables.map((v, i) => [v.name, answers[i]]));
      macroValues.current.set(macro.id, values);
      macro = fillMacro(macro, values);
      // The pane or another macro may have changed while the dialog was open.
      if (runRef.current) return setNotice(t("app.notice.macroRunning"));
    }
    const target = macroTargets.get(paneId);
    if (!target) return setNotice(t("app.notice.noMacroTarget"));
    setRunning({ name: macro.name, step: 0, total: macro.steps.length });
    let current: MacroRun | null = null;
    const run = playMacro(macro, target, {
      onProgress: (step, total) => {
        // The first step starts before playMacro returns.
        if (current === null || runRef.current === current) setRunning({ name: macro.name, step, total });
      },
    });
    current = run;
    runRef.current = run;
    void run.done.then((result) => {
      if (runRef.current === run) {
        runRef.current = null;
        setRunning(null);
      }
      if (result.status === "failed") target.notice(result.message);
    });
  };

  const stopMacro = () => runRef.current?.stop();

  const playHotkey = (hotkey: number) => {
    const macro = macros.list.macros.find((m) => m.hotkey === hotkey);
    if (macro) void startMacro(macro);
    else setNotice(t("app.notice.noMacroForHotkey", { hotkey: hotkeyLabel(hotkey) }));
  };

  // Reached from the window key listener without re-subscribing it on every render.
  const macroKeys = useRef({ toggleRecording, playHotkey });
  macroKeys.current = { toggleRecording, playHotkey };

  // Escape stops a running macro; captured before the terminal sees it.
  const isRunning = running !== null;
  useEffect(() => {
    if (!isRunning) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      runRef.current?.stop();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [isRunning]);

  const open = useCallback(
    (target: SessionTarget, savedId?: string, group?: string) =>
      dispatch({ type: "open", target, ...(savedId ? { savedId } : {}), ...(group ? { group } : {}) }),
    [],
  );
  const { localShell, localShellArgs, localCwd: localStart } = terminalSettings.settings;
  const openLocal = useCallback(
    () => open(localTargetOf({ localShell, localShellArgs, localCwd: localStart })),
    [open, localShell, localShellArgs, localStart],
  );
  /** A local terminal in the starting folder, in `group` (see `newTerminal`). */
  const openLocalIn = (group?: string) => open(localTargetOf({ localShell, localShellArgs, localCwd: localStart }), undefined, group);

  /** A workspace's folders open as a new DEV tab in the first one, with the others added. */
  const openWorkspace = ([first, ...others]: string[]) => {
    const key = `tab-${state.nextSeq}`;
    devOnStart.current = key;
    setWorkspaceFolders((prev) => ({ ...prev, [key]: others }));
    open(localTargetOf({ localShell, localShellArgs, localCwd: first }));
  };
  /** A workspace file's folders open as a new DEV tab, and the file joins the recent ones. */
  const openWorkspaceFile = (file: string, folders: string[]) => {
    rememberWorkspace(file);
    openWorkspace(folders);
  };
  openWorkspaceFileRef.current = openWorkspaceFile;
  openFolderRef.current = (folder) => open(localTargetOf({ localShell, localShellArgs, localCwd: folder }));

  /**
   * The popup terminal (S7): one at a time, over the workspace, on this computer. It starts where the
   * active local terminal is (its program's folder, else its shell's), else in the starting folder.
   */
  const [popup, setPopup] = useState<PopupState | null>(null);
  const popupSeq = useRef(0);
  const openPopup = (name: string, command: string) => {
    const localTab = activeTab?.target.type === "local";
    const sessionId = localTab ? activeSession.sessionId : null;
    const known = localTab ? (activeSession.cwd ?? devAnchor) : null;
    const folder = sessionId === null ? Promise.resolve(null) : local.programCwd(sessionId).catch(() => null);
    void folder.then((here) => {
      const cwd = here ?? known ?? (localStart.trim() || null);
      const target = popupTarget(command, { localShell, localShellArgs }, shells, platform, cwd);
      setPopup({ id: ++popupSeq.current, name, command, target, hidden: false, failed: null });
    });
  };
  /** Gives the keyboard back to the tab's terminal once the popup is gone or hidden. */
  const focusPane = () => {
    if (activePane) afterLayout(() => assistTargets.get(activePane)?.focus());
  };
  const showPopup = (hidden: boolean) => {
    setPopup((current) => (current ? { ...current, hidden } : current));
    if (hidden) focusPane();
  };
  const closePopup = () => {
    setPopup(null);
    focusPane();
  };
  /**
   * The popup shell key (`entry` null) hides and shows the popup, whatever it runs, and opens a shell
   * when there is none; a command's key does that for its own popup and replaces another one. From the
   * palette, a hidden popup is shown instead of being toggled.
   */
  const runPopup = (entry: PopupCommand | null, fromPalette = false) => {
    const current = popup;
    const same = current !== null && (entry === null || (current.command === entry.command && current.name === entry.name));
    if (same) return showPopup(fromPalette ? false : !current.hidden);
    if (entry === null) return openPopup(t("popup.shell"), "");
    openPopup(entry.name, entry.command);
  };
  /** Closes the popup when its process ends well; a failure stays on screen until it is closed. */
  const popupExited = (id: number, code: number | null) => {
    if (code === 0 || code === null) {
      setPopup((current) => (current?.id === id ? null : current));
      focusPane();
    } else setPopup((current) => (current?.id === id ? { ...current, failed: code } : current));
  };
  const popupKeys = useRef({ run: runPopup, commands: terminalSettings.settings.popupCommands });
  popupKeys.current = { run: runPopup, commands: terminalSettings.settings.popupCommands };
  /** A recent workspace file, read again: it may have changed or gone since. */
  const openRecentWorkspace = (file: string) =>
    void workspaceFoldersOf(file).then((folders) =>
      folders.length > 0
        ? openWorkspaceFileRef.current(file, folders)
        : setNotice(t("sftp.panel.workspace.noFolders", { file: basename(file) })),
    );
  /** A recent folder opens in a new DEV tab, like a workspace with that one folder. */
  const recent = {
    folders: recentFolders,
    onOpen: (folder: string) => openWorkspace([folder]),
    workspaces: recentWorkspaces,
    onOpenWorkspace: openRecentWorkspace,
  };

  // A workspace file or folder given to a second launch of PlexusTerm (it then exits) opens here.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    listenHere<string>("open-workspace", ({ payload }) => {
      void workspaceFoldersOf(payload).then((folders) => folders.length > 0 && openWorkspaceFileRef.current(payload, folders));
    })
      .then((stop) => (disposed ? stop() : (unlisten = stop)))
      .catch(() => {});
    // A folder given to a second launch opens as a new terminal here.
    let unlistenFolder: (() => void) | undefined;
    listenHere<string>("open-folder", ({ payload }) => openFolderRef.current(payload))
      .then((stop) => (disposed ? stop() : (unlistenFolder = stop)))
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
      unlistenFolder?.();
    };
  }, []);

  // A native client that fails at once (FreeRDP refusing a server without NLA, above all) is
  // reported to the window that launched it: the notice says why, and offers the session's edit
  // dialog when its own settings are what needs changing (T5).
  const onNativeExitRef = useRef<(payload: unknown) => void>(() => {});
  onNativeExitRef.current = (payload) => {
    const exit = nativeExitOf(payload);
    if (!exit) return;
    const saved = exit.sessionId ? sessions.library.sessions.find((session) => session.id === exit.sessionId) : undefined;
    setNativeExit(
      nativeExitNotice(exit, {
        session: saved && isRdpSession(saved) ? { id: saved.id, allowNonNla: saved.allowNonNla } : null,
        editable: sessions.status.state === "ready",
      }),
    );
  };
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    listenHere(NATIVE_EXITED_EVENT, ({ payload }) => onNativeExitRef.current(payload))
      .then((stop) => (disposed ? stop() : (unlisten = stop)))
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  // V10 (R15): a VNC viewer that fails at once is reported the same way, by its exit code or signal.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    listenHere(VNC_NATIVE_EXITED_EVENT, ({ payload }) => {
      const exit = nativeExitOf(payload);
      if (exit) setNativeExit({ text: vncNativeExitText(exit) });
    })
      .then((stop) => (disposed ? stop() : (unlisten = stop)))
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  /** The session the early-exit notice offers to edit, as it is saved now (it may be gone since). */
  const nativeExitSession = nativeExit?.sessionId
    ? sessions.library.sessions.find((session) => session.id === nativeExit.sessionId)
    : undefined;
  const editNativeExitSession = nativeExitSession && isRdpSession(nativeExitSession) ? nativeExitSession : undefined;

  /**
   * The login of a saved SSH session, through its jump hosts (S14). Password hops connect
   * first (the backend tries the SSH agent and default keys, then the saved password); the
   * terminal asks for a password only when the server still needs one. Null when the chain
   * is invalid (a notice says why).
   */
  const sshLoginFor = async (session: SavedSession): Promise<SshTarget | null> => {
    const chain = resolveChain(sessions.library, session);
    if (!chain.ok) {
      setNotice(chain.error);
      return null;
    }
    const hops = [...chain.jumps, session];
    const logins = await collectLogins(hops);
    return logins && chainTarget(hops, logins);
  };

  /** Mosh starts its server with the login of a saved SSH session (S17.2). */
  const moshTarget = async (sshSessionId: string, serverCommand: string | undefined, name?: string): Promise<MoshTarget | null> => {
    const ssh = sessions.library.sessions.find((s) => s.id === sshSessionId);
    if (!ssh || !isSshSession(ssh)) {
      setNotice(
        name
          ? t("app.notice.moshSessionGone", { name })
          : t("app.notice.sshSessionGone"),
      );
      return null;
    }
    const login = await sshLoginFor(ssh);
    return login && { type: "mosh", ssh: login, ...(serverCommand ? { serverCommand } : {}) };
  };
  const openMosh = async (sshSessionId: string, serverCommand: string | undefined, name?: string) => {
    const target = await moshTarget(sshSessionId, serverCommand, name);
    if (target) open(target);
  };

  /** What a saved session connects to, as it is saved now; null when it cannot (a notice says why). */
  const savedTarget = async (session: LibrarySession): Promise<SessionTarget | null> => {
    if (isMoshSession(session)) return moshTarget(session.sshSessionId, session.serverCommand, session.name);
    if (!isSshSession(session)) return toTarget(session);
    return sshLoginFor(session);
  };

  /**
   * Opens a saved RDP session in the system's RDP client, as it is saved now (R15): no tab. A client
   * that needs a user name opens the session's edit dialog; `orEmbedded` (a native-mode session)
   * opens it in a tab instead when no client is found (R16).
   */
  const openNativeSession = (session: SavedRdpSession, orEmbedded = false) =>
    nativeLauncher.launch(toTarget(session), session.id, {
      // Without the edit dialog (the library is not ready), the launcher shows its own text.
      onUsernameRequired: (notice) => {
        if (sessions.status.state !== "ready") return false;
        setModal({ kind: "editSession", session, isNew: false, notice });
        return true;
      },
      ...(orEmbedded
        ? {
            onNoClient: () => {
              open(toTarget(session), session.id);
              setNotice(t("rdp.native.openedEmbedded", { name: session.name, reason: t("rdp.native.error.noClient") }));
            },
          }
        : {}),
    });
  /**
   * V10 (R15): opens a saved VNC session in the system's VNC viewer, as it is saved now: no tab. A
   * tunnel whose SSH session is gone opens the session's editor; `orEmbedded` (a native-mode session)
   * opens it in a tab instead when no viewer is found.
   */
  const openVncNativeSession = (session: SavedVncSession, orEmbedded = false) =>
    vncNativeLauncher.launch(toTarget(session), session.id, {
      onTunnelMissing: () => {
        if (sessions.status.state === "ready") setModal({ kind: "editSession", session, isNew: false });
      },
      ...(orEmbedded
        ? {
            onNoClient: () => {
              open(toTarget(session), session.id);
              setNotice(t("vnc.native.openedEmbedded", { name: session.name, reason: t("vnc.native.error.noClient") }));
            },
          }
        : {}),
    });
  /** R13: shows or hides an RDP tab's status HUD. */
  const toggleRdpHud = (key: string) =>
    setRdpHud((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  /**
   * R10c: **Save copied files…**: asks for a folder and downloads what the remote's clipboard holds
   * there. Only this click downloads anything; the pane's toast shows the progress.
   */
  const saveRdpCopiedFiles = async (key: string) => {
    const dir = await pickFile({ title: t("rdp.files.chooseFolder"), multiple: false, directory: true });
    if (typeof dir !== "string") return;
    try {
      await saveRdpFiles(rdpSessionId(key), dir);
      setNotice(t("rdp.files.saved"));
    } catch (err) {
      setNotice(t("rdp.files.saveFailed", { reason: filesErrorText(err) }));
    }
  };
  /** Whether the tab of `key` is a VNC session (its menu entries reach the VNC pane). */
  const isVncTab = (key: string) => state.tabs.find((tab) => tab.key === key)?.target.type === "vnc";
  /** Sends R14b's keys to a VNC tab's pane; says so when nothing could be sent. */
  const sendVncTabKeys = (key: string, action: SendKeysAction) => {
    const result = sendVncKeys(vncSessionId(key), action);
    if (result === SEND_RESULT.SENT) return;
    const keys = sendKeysName(action);
    setNotice(
      result === SEND_RESULT.VIEW_ONLY ? t("vnc.sendKeys.viewOnly", { keys }) : t("vnc.sendKeys.notConnected", { keys }),
    );
  };
  /** Sends Ctrl+Alt+Del to a remote desktop tab's pane (R9, R14b); says so when nothing could be sent (L55). */
  const sendCtrlAltDel = (key: string) => {
    if (isVncTab(key)) {
      sendVncTabKeys(key, { kind: SEND_KEYS.CTRL_ALT_DEL });
      return;
    }
    if (!sendRdpCtrlAltDel(rdpSessionId(key))) setNotice(t("rdp.tab.ctrlAltDelFailed"));
  };
  /** The tab menu's Disconnect (R14a; VNC: R14, which closes the connection and leaves the desktop running). */
  const disconnectTab = (key: string) => {
    if (isVncTab(key)) {
      disconnectVnc(vncSessionId(key));
      return;
    }
    void disconnectRdp(rdpSessionId(key)).catch(() => {});
  };
  /** The tab menu's Sign out: RDP only (R14a). A VNC tab never offers it, because VNC has none. */
  const signOutTab = (key: string) => {
    void signOutRdp(rdpSessionId(key)).catch(() => {});
  };
  /**
   * R5a: the session editor of a VNC tab, where a tunnel or its missing SSH session is chosen. A tab
   * opened from quick connect has no saved session yet, so the editor starts one from its target.
   */
  const editVncSession = (key: string) => {
    const tab = state.tabs.find((candidate) => candidate.key === key);
    if (!tab || tab.target.type !== "vnc") return;
    const saved = tab.savedId ? sessions.library.sessions.find((candidate) => candidate.id === tab.savedId) : undefined;
    setModal({
      kind: "editSession",
      session:
        saved && isVncSession(saved)
          ? saved
          : { kind: "vnc", id: crypto.randomUUID(), name: vncAddress(tab.target), folder: "", ...vncFields(tab.target) },
      isNew: !saved,
    });
  };

  /** R5, R5a: the encryption a VNC pane's refusal chose is saved to the tab's session. */
  const setVncSecurity = (key: string, change: { security: VncTarget["security"]; tunnelVia?: string }) => {
    const tab = state.tabs.find((candidate) => candidate.key === key);
    const saved = tab?.savedId ? sessions.library.sessions.find((candidate) => candidate.id === tab.savedId) : undefined;
    if (!saved || !isVncSession(saved)) return;
    sessions.dispatch({ type: "saveSession", session: { ...saved, ...change } });
  };

  /**
   * Opens a remote desktop tab's desktop in the system's client, the saved session as it is saved now
   * (R15): RDP's client for an RDP tab, the VNC viewer for a VNC tab (V10).
   */
  const openTabNative = (key: string) => {
    const tab = state.tabs.find((candidate) => candidate.key === key);
    if (!tab) return;
    const saved = sessions.library.sessions.find((s) => s.id === tab.savedId);
    if (tab.target.type === "vnc") {
      if (saved && isVncSession(saved)) return void openVncNativeSession(saved);
      return void vncNativeLauncher.launch(tab.target, undefined);
    }
    if (tab.target.type !== "rdp") return;
    if (saved && isRdpSession(saved)) return void openNativeSession(saved);
    void nativeLauncher.launch(tab.target, undefined);
  };

  /** The tab remembers its saved session, so tabs.json refers to it instead of saving its login (S2.2). */
  const openSaved = async (session: LibrarySession) => {
    // A native-mode RDP session opens in the system's client, with no tab (R15).
    if (isRdpSession(session) && session.mode === "native") return openNativeSession(session, true);
    // A native-mode VNC session opens in the system's VNC viewer, with no tab (V10, R15).
    if (isVncSession(session) && session.mode === "native") return openVncNativeSession(session, true);
    // Opened at once when there is no login to look up.
    if (!isSshSession(session) && !isMoshSession(session)) return open(toTarget(session), session.id);
    const target = await savedTarget(session);
    if (target) open(target, session.id);
  };

  /** Panes restored at startup that turn DEV mode on once their shell has started, by tab key. */
  const devOnRestore = useRef(new Map<string, string>());
  /** The folder each restored local pane started in, until its shell reports one (OSC 7). */
  const restoredCwds = useRef(new Map<string, string>());
  /**
   * Adds the tabs of `doc` after the open ones (tabs.json at startup, or a tab set), each saved
   * session as it is saved now; a deleted session's tab is skipped. Resolves to how many were added.
   * `screens`: what its panes showed, by saved pane id (tabs.json at startup only, never a tab set).
   */
  const openTabsDocument = async (
    doc: TabsDocument,
    activateFirst: boolean,
    screens: Record<string, string> = {},
  ): Promise<number> => {
    const targets = await Promise.all(
      doc.tabs.map(({ source }) => {
        if ("target" in source) return source.target;
        const session = sessions.library.sessions.find((s) => s.id === source.sessionId);
        return session ? savedTarget(session).catch(() => null) : null;
      }),
    );
    const plan = planRestore(doc, targets, stateRef.current, screens);
    if (plan.tabs.length === 0) return 0;
    for (const [pane, text] of Object.entries(plan.screens)) restoredScreens.current.set(pane, text);
    const moved = movedIn.current;
    if (moved) {
      movedIn.current = null;
      // The panes keep their order: each running session goes to the pane that takes its place.
      const before = paneIds(doc.tabs[0].layout);
      const after = paneIds(plan.tabs[0].layout);
      before.forEach((pane, i) => {
        const adoption = moved.panes[pane];
        if (!adoption) return;
        adoptions.current.set(after[i], adoption);
        // The shell is in its folder already: nothing is typed into it.
        delete plan.cwds[after[i]];
      });
    }
    for (const tab of plan.tabs) {
      if (tab.target.type !== "local" || !tab.target.cwd) continue;
      for (const pane of paneIds(tab.layout)) restoredCwds.current.set(pane, plan.cwds[pane] ?? tab.target.cwd);
    }
    for (const [pane, folder] of Object.entries(plan.cwds)) pendingCd.current.set(pane, folder);
    for (const { key, pane } of plan.dev) devOnRestore.current.set(key, pane);
    // The AI CLI each restored local DEV tab was running resumes its conversation once the shell is ready.
    if (terminalSettings.settings.devResumeAgents && !moved) {
      const entries = plan.dev.flatMap(({ key, pane, cli }) => {
        const tab = plan.tabs.find((t) => t.key === key);
        const folder = restoredCwds.current.get(pane);
        return cli && tab?.target.type === "local" && folder && canResume(cli) ? [{ key: pane, cli, folder }] : [];
      });
      const listed = new Map<string, number>();
      for (const { cli, folder } of entries) if (LISTED_CLIS.includes(cli)) listed.set(folder, (listed.get(folder) ?? 0) + 1);
      const ids = new Map(
        await Promise.all(
          [...listed].map(async ([cwd, limit]) => {
            const found = await invoke<string[]>("agent_sessions", { cli: "claude", cwd, limit }).catch(() => null);
            return [cwd, Array.isArray(found) ? found : []] as const;
          }),
        ),
      );
      // Tabs added to open ones (a tab set, the layout history) leave a CLI that already runs in its
      // folder alone: resuming it again would put two of them in one conversation.
      // A pane PlexusTerm resumed a CLI in counts until the tab learns it from its shell.
      const openPanes = new Set(stateRef.current.tabs.flatMap((tab) => paneIds(tab.layout)));
      const running = new Set([
        ...stateRef.current.tabs.flatMap((tab) => {
          const open = dev.state[tab.key];
          const folder = open && ((open.pane !== null ? paneMeta[open.pane]?.cwd : null) ?? open.folder ?? open.root);
          return open?.cli && folder ? [runningSlot(open.cli, folder)] : [];
        }),
        ...[...resumedSlots.current].flatMap(([pane, slot]) => (openPanes.has(pane) ? [slot] : [])),
      ]);
      const byPane = new Map(entries.map((entry) => [entry.key, entry]));
      for (const [pane, command] of assignResumes(entries, ids, running)) {
        pendingResume.current.set(pane, command);
        const entry = byPane.get(pane)!;
        resumedSlots.current.set(pane, runningSlot(entry.cli, entry.folder));
      }
    }
    const added = plan.dev.filter((d) => d.folders.length > 0);
    if (added.length) setWorkspaceFolders((prev) => ({ ...prev, ...Object.fromEntries(added.map((d) => [d.key, d.folders])) }));
    dispatch({ type: "restore", tabs: plan.tabs, activeKey: activateFirst ? plan.tabs[0].key : plan.activeKey });
    if (moved?.title) dispatch({ type: "rename", key: plan.tabs[0].key, title: moved.title });
    return plan.tabs.length;
  };
  // The tabs of the last run reopen once the saved sessions they refer to are known (S2.2): a
  // deleted session's tab is skipped, and with nothing left the usual terminal opens.
  const restoring = useRef(false);
  useEffect(() => {
    if (!pendingRestore || sessions.status.state === "loading" || restoring.current) return;
    restoring.current = true;
    const screens = startupScreens.current;
    startupScreens.current = {};
    void openTabsDocument(pendingRestore, false, screens).then((added) => {
      if (added === 0) dispatch({ type: "open", target: localTargetOf(terminalSettings.settings) });
      setPendingRestore(null);
      setStartupDone(true);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingRestore, sessions.status.state]);
  // A restored DEV tab turns DEV mode on from its pane once that pane's shell has started.
  useEffect(() => {
    for (const [key, pane] of devOnRestore.current) {
      const tab = state.tabs.find((t) => t.key === key);
      if (!tab || !paneIds(tab.layout).includes(pane)) {
        devOnRestore.current.delete(key);
        continue;
      }
      if ((paneMeta[pane]?.sessionId ?? null) === null) continue;
      devOnRestore.current.delete(key);
      if (!dev.state[key]) toggleDev(tab, pane);
    }
  }, [state.tabs, paneMeta, dev.state, toggleDev]);

  /** What tabs.json (or a tab set) holds for the tabs open now. */
  const openTabsSnapshot = (titled = false) =>
    snapshotTabs({
      ...(titled ? { titleOf: (key: string) => { const tab = state.tabs.find((t) => t.key === key); return tab ? tabTitle(tab) : null; } } : {}),
      tabs: state.tabs,
      activeKey: state.activeKey,
      cwdOf: (pane) => paneMeta[pane]?.cwd ?? restoredCwds.current.get(pane) ?? null,
      devOf: (key) => {
        const tabDev = dev.state[key];
        return tabDev && { pane: tabDev.pane, folder: tabDev.folder ?? tabDev.root, cli: tabDev.cli };
      },
      workspaceOf: (key) => workspaceFolders[key],
    });
  /**
   * Moves tab `key`, live, to a new window: its sessions leave this window without ending, the new
   * window shows what their panes showed and takes them, and the tab leaves this window's list.
   * When the window cannot open, the panes take their sessions back.
   */
  const moveToWindow = async (key: string) => {
    const tab = state.tabs.find((t) => t.key === key);
    // A remote desktop stays in its window until moving its connection is built (R5a, PRD §13 Q2).
    if (!tab || tab.target.type === "shared" || isRemoteDesktop(tab.target) || sharedTabs.has(key)) return;
    const doc = snapshotTabs({
      tabs: [tab],
      activeKey: key,
      cwdOf: (pane) => paneMeta[pane]?.cwd ?? restoredCwds.current.get(pane) ?? null,
      devOf: (k) => {
        const tabDev = dev.state[k];
        return tabDev && { pane: tabDev.pane, folder: tabDev.folder ?? tabDev.root };
      },
      workspaceOf: (k) => workspaceFolders[k],
    });
    const saved = doc.tabs[0];
    if (!saved) return;
    const moved: { pane: string; adoption: Adoption; undo: () => void }[] = [];
    for (const pane of paneIds(saved.layout)) {
      const result = await paneDetachers.current.get(pane)?.().catch(() => null);
      if (result) moved.push({ pane, ...result });
    }
    const handoff: MovedTab = {
      doc,
      panes: Object.fromEntries(moved.map(({ pane, adoption }) => [pane, adoption])),
      title: tab.title,
    };
    try {
      await invoke("window_open_tab", { handoff: JSON.stringify(handoff), title: tab.title });
    } catch (err) {
      moved.forEach(({ undo }) => undo());
      setNotice(t("app.tabs.moveFailed", { error: String(err) }));
      return;
    }
    dispatch({ type: "close", key });
  };
  closeMovedWindow.current = () => {
    if (stateRef.current.tabs.length === 0) void invoke("window_close_self").catch(() => {});
    else void dispatchKeepingEdits({ type: "closeAll" });
  };
  // A window opened for a moved tab closes once its last tab is closed (or moved on).
  useEffect(() => {
    if (movedWindow && startupDone && state.tabs.length === 0) void invoke("window_close_self").catch(() => {});
  }, [movedWindow, startupDone, state.tabs.length]);
  // tabs.json follows the open tabs, a moment after they change, once startup has opened its own (S2.1).
  const { restoreTabs, restoreScreens } = terminalSettings.settings;
  const lastSavedTabs = useRef<string | null>(null);
  /**
   * Saves what each pane of the last saved tabs.json shows into screens.json, when Settings keep it
   * (S9); written after tabs.json, so both describe the same panes.
   */
  const saveScreens = useRef<() => Promise<unknown>>(() => Promise.resolve());
  /** What tabs.json holds with each tab's title, for the layout history; set at every render. */
  const titledTabs = useRef<() => TabsDocument>(() => ({ version: 1, active: 0, tabs: [] }));
  titledTabs.current = () => openTabsSnapshot(true);
  /** The screens.json contents last written, so an unchanged screen is not written again. */
  const lastSavedScreens = useRef<string | null>(null);
  saveScreens.current = () => {
    if (!startupDone || explicitLaunch.current || !restoreTabs || !restoreScreens) return Promise.resolve();
    const screens = snapshotScreens(lastSavedTabs.current, (pane) => assistTargets.get(pane)?.screen?.(SCREEN_MAX_LINES) ?? null);
    if (!screens) return Promise.resolve();
    const contents = serializeScreens(screens);
    // What the terminals show has not changed since the last save: nothing to write.
    if (contents === lastSavedScreens.current) return Promise.resolve();
    lastSavedScreens.current = contents;
    return invoke("screens_state_save", { contents }).catch(() => {});
  };
  // Saved while the terminals run too, not only with tabs.json and on closing: the save when the
  // window closes may not finish before PlexusTerm quits.
  useEffect(() => {
    if (!startupDone || !restoreTabs || !restoreScreens) return;
    const timer = setInterval(() => saveScreens.current(), SCREENS_SAVE_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [startupDone, restoreTabs, restoreScreens]);
  // Turned off (or tabs no longer restored): what the terminals showed is deleted at once.
  useEffect(() => {
    if (terminalSettings.loaded && (!restoreTabs || !restoreScreens)) void invoke("screens_state_delete").catch(() => {});
  }, [terminalSettings.loaded, restoreTabs, restoreScreens]);
  /** The contents waiting for the delay to be written, or null. */
  const unsavedTabs = useRef<string | null>(null);
  const saveTabsTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The layout history (S14), newest first, from layout-history.json; kept on this computer, never synced. */
  const [layoutHistory, setLayoutHistory] = useState<LayoutSnapshot[]>([]);
  const layoutHistoryRef = useRef(layoutHistory);
  /** null while layout-history.json is read, false when it could not be: nothing is then written over it. */
  const layoutHistoryReadable = useRef<boolean | null>(null);
  useEffect(() => {
    invoke<string | null>("layout_history_load").then(
      (json) => {
        layoutHistoryReadable.current = true;
        layoutHistoryRef.current = parseLayoutHistory(json);
        setLayoutHistory(layoutHistoryRef.current);
      },
      () => (layoutHistoryReadable.current = false),
    );
  }, []);
  /** Keeps `history` and writes it to layout-history.json; `onError` hears of a failed write. */
  const writeLayoutHistory = useCallback((history: LayoutSnapshot[], onError: (error: unknown) => void = () => {}) => {
    if (layoutHistoryReadable.current !== true) return;
    layoutHistoryRef.current = history;
    setLayoutHistory(history);
    void invoke("layout_history_save", { contents: serializeLayoutHistory(history) }).catch(onError);
  }, []);
  /** Writes tabs.json now when a write is waiting, and screens.json with it; null when nothing was waiting, else the writes. */
  const flushTabs = useCallback((): Promise<unknown> | null => {
    clearTimeout(saveTabsTimer.current);
    const contents = unsavedTabs.current;
    if (contents === null) return null;
    unsavedTabs.current = null;
    lastSavedTabs.current = contents;
    const tabsWritten = invoke("tabs_state_save", { contents }).catch(() => {});
    // What tabs.json now holds joins the layout history when the layout changed and the last snapshot is old enough.
    const saved = parseTabsDocument(contents);
    // With the tabs' titles as shown, when they are still the tabs being saved.
    const titled = titledTabs.current();
    const untitled = { ...titled, tabs: titled.tabs.map(({ title: _title, ...tab }) => tab) };
    const doc = saved && (serializeTabs(untitled) === contents ? titled : saved);
    const history = doc && recordLayout(layoutHistoryRef.current, doc, Date.now());
    if (history) writeLayoutHistory(history);
    return Promise.all([tabsWritten, saveScreens.current()]);
  }, [writeLayoutHistory]);
  useEffect(() => {
    if (!startupDone || explicitLaunch.current) return;
    if (!restoreTabs) {
      clearTimeout(saveTabsTimer.current);
      unsavedTabs.current = null;
      return;
    }
    const contents = serializeTabs(openTabsSnapshot());
    // Pane reports that change nothing saved (output, prompts) neither write nor postpone a write.
    if (contents === unsavedTabs.current) return;
    clearTimeout(saveTabsTimer.current);
    if (contents === lastSavedTabs.current) {
      unsavedTabs.current = null;
      return;
    }
    unsavedTabs.current = contents;
    saveTabsTimer.current = setTimeout(flushTabs, TABS_SAVE_DELAY_MS);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startupDone, restoreTabs, state.tabs, state.activeKey, paneMeta, dev.state, workspaceFolders, flushTabs]);
  saveBeforeQuit.current = () => flushTabs() ?? saveScreens.current();
  // Closing the window does not wait for the delay.
  // What the terminals show is saved then too, even when the tabs did not change.
  useEffect(() => {
    const closing = () => flushTabs() ?? saveScreens.current();
    window.addEventListener("beforeunload", closing);
    // Closing the main window waits for these writes: the backend holds it until PlexusTerm may quit
    // (app_quit_saved), else a screen typed just before closing would be lost.
    const stop = listenHere("main-window-close-requested", () => {
      void closing().finally(() => invoke("app_quit_saved").catch(() => {}));
    });
    return () => {
      window.removeEventListener("beforeunload", closing);
      void stop.then((unlisten) => unlisten()).catch(() => {});
      flushTabs();
    };
  }, [flushTabs]);

  /** Deletes sessions and the passwords saved for them; a keyring failure only shows a notice. */
  const deleteSessions = (action: LibraryAction) => {
    const ids = removedSshSessions(sessions.library, action).map((s) => s.id);
    sessions.dispatch(action);
    void forgetSecrets(ids).then((error) => error && setNotice(error));
  };

  /** Asks before deleting, naming the sessions that use the deleted ones as jump hosts (S14.5). */
  /** A session dragged onto a folder; one of the same name already there is announced first. */
  const moveSession = async (session: LibrarySession, folder: string) => {
    const clash = sessions.library.sessions.some(
      (s) => s.id !== session.id && s.folder === folder && s.name.trim().toLowerCase() === session.name.trim().toLowerCase(),
    );
    if (clash) {
      const message = folder
        ? t("app.confirm.sameNameInFolder", { name: session.name, folder })
        : t("app.confirm.sameNameAtRoot", { name: session.name });
      if (!(await dialogs.confirm({ message, confirmLabel: t("app.confirm.moveAnyway") }))) return;
    }
    sessions.dispatch({ type: "saveSession", session: { ...session, folder } });
  };

  const confirmDelete = async (question: string, action: LibraryAction) => {
    const ids = removedSshSessions(sessions.library, action).map((s) => s.id);
    const users = jumpUsers(sessions.library, ids).map((s) => `"${s.name}"`);
    const note = users.length
      ? `\n\n${t("app.confirm.jumpHostNote", { users: users.join(", ") })}`
      : "";
    if (await dialogs.confirm({ message: question + note, confirmLabel: t("common.delete"), danger: true })) deleteSessions(action);
  };

  /** Asks for a name and creates the folder inside `parent`; resolves to its path, or null when cancelled. */
  const newFolder = async (parent: string): Promise<string | null> => {
    const name = await dialogs.prompt({
      message: parent ? t("app.confirm.newFolderInside", { parent }) : t("app.confirm.newFolder"),
      confirmLabel: t("app.confirm.create"),
    });
    if (!name?.trim()) return null;
    const path = normalizeFolder(parent ? `${parent}/${name}` : name);
    if (!path) return null;
    sessions.dispatch({ type: "addFolder", path });
    return path;
  };

  /** Asks for a new name and renames `oldPath`; resolves to the new path, or null when cancelled/unchanged. */
  const renameSessionFolder = async (oldPath: string): Promise<string | null> => {
    const slash = oldPath.lastIndexOf("/");
    const parent = slash === -1 ? "" : oldPath.slice(0, slash);
    const currentName = slash === -1 ? oldPath : oldPath.slice(slash + 1);
    const name = await dialogs.prompt({
      message: t("sessions.menu.renameFolderPrompt"),
      defaultValue: currentName,
      confirmLabel: t("common.rename"),
    });
    if (!name?.trim()) return null;
    const cleaned = normalizeFolder(name);
    if (!cleaned) return null;
    const nextPath = cleaned.includes("/") ? cleaned : parent ? `${parent}/${cleaned}` : cleaned;
    if (nextPath === oldPath) return null;
    if (renameFolder(sessions.library, oldPath, nextPath) === sessions.library) return null;
    sessions.renameFolder(oldPath, nextPath);
    return nextPath;
  };

  const { updateWith: updateSettingsWith } = terminalSettings;
  const settings = terminalSettings.settings;
  // Ctrl+wheel sizes the text of the terminals, the AI chat, the Explorer, DEV mode's tab column or the file viewer under the pointer, like Ctrl+= / Ctrl+-.
  const updateSettingsRef = useRef(updateSettingsWith);
  updateSettingsRef.current = updateSettingsWith;
  useEffect(
    () =>
      attachWheelZoom(window, (where, step) => updateSettingsRef.current((s) => zoomed(s, where, step))),
    [],
  );
  // Settings → AI → keep conversations (S9): read before the first chat is listed.
  setChatSaving(settings.aiSaveChats);

  /**
   * A program in a pane rang the bell or sent a desktop notification. Nothing happens while the user
   * is looking at that pane (so a shell's bell while typing raises no noise); otherwise the pane and
   * its tab are marked, and a desktop notification is shown when the window is in the background.
   */
  const attend = (tab: Tab, paneId: string, notice: AttentionNotice) => {
    const windowFocused = document.hasFocus();
    if (windowFocused && state.activeKey === tab.key && tab.focusedPane === paneId) return;
    updatePane(paneId, { attention: true });
    // A DEV tab notifies even with desktop notifications off (S10).
    if (!windowFocused && (settings.attentionNotifications || dev.state[tab.key])) {
      notifier.notify(paneId, notice.title ?? tabTitle(tab), notice.body ?? t("app.tabs.attentionNotice"));
    }
  };

  /** One AI conversation ID per pane for its inline suggestions, kept while the app runs (S6). */
  const aiSessions = useRef(new Map<string, string>());
  const aiSessionOf = (paneId: string) => {
    let id = aiSessions.current.get(paneId);
    if (!id) {
      id = newAiSessionId();
      aiSessions.current.set(paneId, id);
    }
    return id;
  };

  /** Completes the typed line of `paneId` with the AI provider (S2); errors only leave a hint. */
  const aiSuggestFor = (paneId: string, target: SessionTarget) => async (context: AiSuggestContext) => {
    const config = aiConfigOf(settings, aiSessionOf(paneId));
    const shell = runningShellOf(target, shells);
    const request = {
      line: context.line,
      os: platform,
      ...(shell ? { shell } : {}),
      cwd: context.cwd,
      history: context.history,
    };
    try {
      const completion = await aiLimit(paneId, () => aiComplete(config, request));
      setAiHints((prev) => {
        if (!(paneId in prev)) return prev;
        const { [paneId]: _cleared, ...rest } = prev;
        return rest;
      });
      return completion ? context.line + completion : null;
    } catch (err) {
      setAiHints((prev) => ({ ...prev, [paneId]: { text: aiHint(err), detail: describeAiError(err) } }));
      return null;
    }
  };

  /**
   * The assistant shortcut and the X (S5, S9): opens an AI chat pane below the focused terminal
   * of the active tab (or focuses the one it has), spinning the X; from a chat pane it goes
   * back to the chat's terminal.
   */
  const openAssistant = () => {
    if (!activeTab) return setNotice(t("app.notice.noTerminalForAi"));
    openAssistantFor(activeTab);
  };

  /** Opens (or focuses) the AI chat of `tab`'s focused pane, with that pane's selection attached. */
  const openAssistantFor = (tab: Tab) => {
    if (refusedOnDesktop(tab)) return;
    const next = chatAction(tab);
    // Only a remote desktop has no chat (tabs.test pins it), refused above; never silent all the same.
    if (next.kind === "unavailable") return setNotice(t("app.notice.noTerminalForAi"));
    if (next.kind === "full") {
      return setNotice(t("app.notice.tabFull", { max: MAX_PANES }));
    }
    if (next.kind === "terminal") {
      dispatch({ type: "focusPane", key: tab.key, paneId: next.paneId });
      assistTargets.get(next.paneId)?.focus();
      return;
    }
    const selection =
      next.kind === "open" ? truncateSelection(assistTargets.get(next.terminalPaneId)?.selection() ?? "") : "";
    void commandHistory.ready();
    dispatch({ type: "openChat", key: tab.key, selection });
    if (!prefersReducedMotion()) setSpin((n) => n + 1);
  };

  /** "Ask the AI" from a terminal's menu (S7): that pane's chat, with the selection it was opened on. */
  const askAiFrom = (tab: Tab, paneId: string) => {
    const open = Object.keys(tab.chats).find((id) => tab.chats[id].terminalPaneId === paneId);
    if (open) {
      // Its chat is already open: the selection goes to its next question.
      dispatch({ type: "focusPane", key: tab.key, paneId: open });
      chatDrops.get(open)?.attachSelection(assistTargets.get(paneId)?.selection() ?? "");
      return;
    }
    dispatch({ type: "focusPane", key: tab.key, paneId });
    openAssistantFor({ ...tab, focusedPane: paneId });
  };

  /** A failed command's dot: that pane's chat, with the command and its output attached and a question typed. */
  const explainFailure = (tab: Tab, paneId: string, text: string, question: string) => {
    const open = Object.keys(tab.chats).find((id) => tab.chats[id].terminalPaneId === paneId);
    if (open) {
      dispatch({ type: "focusPane", key: tab.key, paneId: open });
      chatDrops.get(open)?.attachSelection(text, question);
      return;
    }
    if (refusedOnDesktop(tab)) return;
    const next = chatAction({ ...tab, focusedPane: paneId }).kind;
    if (next === "unavailable") return setNotice(t("app.notice.noTerminalForAi"));
    if (next === "full") return setNotice(t("app.notice.tabFull", { max: MAX_PANES }));
    void commandHistory.ready();
    dispatch({ type: "focusPane", key: tab.key, paneId });
    dispatch({ type: "openChat", key: tab.key, selection: truncateSelection(text), question });
  };

  /**
   * The X (S5, S9): opens the focused terminal's AI chat like the shortcut, and when that chat is
   * already open (the chat or its terminal has the focus) closes it; both spin the X.
   */
  const toggleAssistantFromLogo = () => {
    const tab = activeTab;
    const focused = tab?.focusedPane;
    const chatId =
      tab && focused
        ? tab.chats[focused]
          ? focused
          : Object.keys(tab.chats).find((id) => tab.chats[id].terminalPaneId === focused)
        : undefined;
    if (!tab || !chatId) return openAssistant();
    const terminalPaneId = tab.chats[chatId].terminalPaneId;
    dispatch({ type: "closePane", key: tab.key, paneId: chatId });
    assistTargets.get(terminalPaneId)?.focus();
    if (!prefersReducedMotion()) setSpin((n) => n + 1);
  };

  /** What a chat pane knows about its terminal: OS, folder and the host's recent commands, never its output. */
  const chatContextOf = (tab: Tab, terminalPaneId: string) => {
    const hostKey = hostKeyOf(tab.target);
    const { commandHistory: historyOn, aiHistoryContext } = settings;
    return {
      os: platform,
      shell: runningShellOf(tab.target, shells),
      cwd: paneMeta[terminalPaneId]?.cwd ?? null,
      history: () => (historyOn ? commandHistory.recent(hostKey, aiHistoryContext) : []),
    };
  };

  /**
   * Files or folders dropped on a terminal pane (S4): a folder on an empty command line of its own
   * machine runs `cd`; anything else types the quoted paths at the cursor.
   */
  const dropOnPane = (paneId: string, drag: PathDrag) => {
    const tab = state.tabs.find((t) => paneIds(t.layout).includes(paneId) && isTerminalPane(t, paneId));
    const pane = assistTargets.get(paneId);
    if (!tab || !pane) return;
    const { target } = tab;
    const action = dropAction(drag.paths, {
      lineEmpty: pane.lineEmpty?.() ?? false,
      sameMachine: sameMachine(drag.origin, target.type, paneMeta[paneId]?.sessionId ?? null),
      flavor: shellFlavor(platform, target.type, runningShellOf(target, shells)),
    });
    if (action.kind === "unsafe") setNotice(t("sftp.error.unsafePath"));
    else if (action.kind === "run") pane.run(action.command);
    else pane.insert(action.text);
    dispatch({ type: "focusPane", key: tab.key, paneId });
    pane.focus();
  };
  /**
   * A folder opened in the SFTP browser or the Explorer (L16): the pane's shell changes to it when
   * Settings ask for it, the panel's Follow terminal folder is on (off unlinks both ways), the
   * command line is empty and the folder is on the pane's machine.
   */
  const cdFromBrowser = (paneId: string | null, origin: PathOrigin, path: string, follow: boolean) => {
    if (!paneId || !follow || !terminalSettings.settings.terminalFollowsBrowser) return;
    const tab = state.tabs.find((t) => paneIds(t.layout).includes(paneId) && isTerminalPane(t, paneId));
    const pane = assistTargets.get(paneId);
    if (!tab || !pane?.lineEmpty?.()) return;
    const action = dropAction([{ path, isDir: true }], {
      lineEmpty: true,
      sameMachine: sameMachine(origin, tab.target.type, paneMeta[paneId]?.sessionId ?? null),
      flavor: shellFlavor(platform, tab.target.type, runningShellOf(tab.target, shells)),
    });
    if (action.kind === "run") pane.run(action.command);
  };

  /** A stable way to listen to each terminal pane's output (a file viewer follows its terminal's). */
  const outputListeners = useRef(new Map<string, (listener: (text: string) => void) => () => void>());
  const outputOf = (paneId: string) => {
    let subscribe = outputListeners.current.get(paneId);
    if (!subscribe) {
      subscribe = (listener) => macroTargets.get(paneId)?.subscribe(listener) ?? (() => {});
      outputListeners.current.set(paneId, subscribe);
    }
    return subscribe;
  };
  /** The text of a viewer's file, from this computer or through its SFTP session. */
  const viewFile = (viewer: ViewerLink, encoding?: string) =>
    viewer.origin.kind === "local"
      ? local.viewText(viewer.path, encoding)
      : sftp.viewText(viewer.origin.sessionId, viewer.path, encoding);
  /** An image a viewed Markdown file shows, read from the same disk as the file. */
  const viewImage = async (viewer: ViewerLink, path: string) => {
    const bytes =
      viewer.origin.kind === "local" ? await local.readImage(path) : await sftp.readImage(viewer.origin.sessionId, path);
    return new Blob([bytes], { type: imageType(path) });
  };
  /** Saves a viewer's edited text over its file while the file still holds `expected`. */
  const saveViewedFile = (viewer: ViewerLink, expected: string, content: string, encoding: string, readAs: string) =>
    viewer.origin.kind === "local"
      ? local.writeText(viewer.path, expected, content, encoding, readAs)
      : sftp.writeText(viewer.origin.sessionId, viewer.path, expected, content, encoding, readAs);
  /** The project folder of a local DEV tab (where its `.plexusterm` settings go), or null. */
  const projectOf = (key: string) => {
    const tab = state.tabs.find((t) => t.key === key);
    const tabDev = dev.state[key];
    const project = tabDev ? (tabDev.root ?? tabDev.folder) : null;
    return tab?.target.type === "local" ? project : null;
  };
  /**
   * A tab's colour; a local DEV tab's is its project's too, saved in `<project>/.plexusterm/` so the
   * project's tabs get it again (like VS Code's Peacock).
   */
  const colorTab = (key: string, color: string | null) => {
    dispatch({ type: "setColor", key, color });
    const project = projectOf(key);
    if (!project) return;
    invoke("project_color_set", { folder: project, kind: "tab", color }).catch((err) => setNotice(String(err)));
  };
  /** The name of the git repository tab `key` works in (DEV project root, else a local terminal's folder), or null. */
  const repoNameOf = async (key: string): Promise<string | null> => {
    const tab = state.tabs.find((t) => t.key === key);
    if (!tab) return null;
    const root = dev.state[key]?.root;
    if (root) return basename(root) || null;
    // The folder the shell last reported, else the one it started in.
    const cwd = tab.target.type === "local" ? (paneMeta[terminalPaneOf(tab)]?.cwd ?? tab.target.cwd) : null;
    if (!cwd) return null;
    const repo = await local.repoInfo(cwd).catch(() => null);
    return repo ? basename(repo.root) || null : null;
  };
  /** A group name typed in a prompt, trimmed; null when cancelled or refused (a notice says why). */
  const askGroupName = async (defaultValue: string) => {
    const typed = await dialogs.prompt({ message: t("app.tabs.groupName"), defaultValue, confirmLabel: t("common.ok") });
    if (typed === null) return null;
    const name = cleanGroupName(typed);
    if (!name) setNotice(t("app.tabs.groupNameInvalid", { max: MAX_GROUP_NAME }));
    return name;
  };
  /**
   * A new local terminal from a +: the bar's or column's, or a group's (`group`, which it joins).
   * `atStart` always uses the Settings starting folder; otherwise Settings choose whether it starts
   * there or where the active local terminal is: its program's folder, else its shell's. From the
   * DEV column the new terminal stays in DEV mode, as the column does.
   */
  const newTerminal = (atStart: boolean, group?: string) => {
    if (activeDev) devOnStart.current = `tab-${stateRef.current.nextSeq}`;
    if (atStart) return openLocalIn(group);
    const where = activeDev ? settings.devNewTerminalFolder : settings.newTerminalFolder;
    const sessionId = where === "terminal" && activeTab?.target.type === "local" ? activeSession.sessionId : null;
    if (sessionId === null) return openLocalIn(group);
    const known = activeSession.cwd ?? devAnchor;
    void local
      .programCwd(sessionId)
      .catch(() => null)
      .then((here) => open(localTargetOf({ localShell, localShellArgs, localCwd: here ?? known ?? localStart }), undefined, group));
  };
  /**
   * Puts a tab in a group, asking for its name: the tab's repository by default. A name of an
   * existing group adds the tab to it; a new one gets the next free colour.
   */
  const groupTab = async (key: string) => {
    const name = await askGroupName((await repoNameOf(key)) ?? "");
    if (!name) return;
    const { groupColorMode, groupColors } = terminalSettings.settings;
    dispatch({ type: "setGroup", key, name, color: nextGroupColor(stateRef.current.tabs, groupColorMode, groupColors) });
  };
  /**
   * Opens a git worktree of tab `fromKey`'s repository in a new local tab in its folder (a DEV tab
   * from a DEV tab), in the tab group named after the repository: created when missing, with the
   * tab it was opened from joining it when that tab is in no group, so a repository's worktrees sit together.
   */
  const openWorktree = (fromKey: string, path: string, repo: string) => {
    const { tabs, nextSeq } = stateRef.current;
    const from = tabs.find((t) => t.key === fromKey);
    if (!from || from.target.type !== "local") return;
    const key = `tab-${nextSeq}`;
    if (dev.state[fromKey]) devOnStart.current = key;
    const name = cleanGroupName(repo);
    const color = nextGroupColor(tabs, terminalSettings.settings.groupColorMode, terminalSettings.settings.groupColors);
    if (name && !from.group) dispatch({ type: "setGroup", key: fromKey, name, color });
    open({ ...from.target, cwd: path });
    if (name) dispatch({ type: "setGroup", key, name, color });
  };
  const renameGroup = async (name: string) => {
    const to = await askGroupName(name);
    if (!to) return;
    const taken = findGroup(stateRef.current.tabs, to);
    if (taken && !sameGroup(taken.name, name)) return setNotice(t("app.tabs.groupNameTaken", { name: taken.name }));
    dispatch({ type: "renameGroup", name, to });
  };
  /** The toolbar colour saved by each project (DEV mode), shown while one of its tabs is active. */
  const [projectToolbar, setProjectToolbar] = useState<Record<string, string | null>>({});
  const activeProject = activeTab ? projectOf(activeTab.key) : null;
  const shownToolbarColor = (activeProject && projectToolbar[activeProject]) || toolbarColor;
  /** The toolbar's colour menu: the active DEV tab's project's colour, else this window's. */
  const pickToolbarColor = (color: string | null) => {
    if (!activeProject) return setToolbarColor(color);
    setProjectToolbar((prev) => ({ ...prev, [activeProject]: color }));
    invoke("project_color_set", { folder: activeProject, kind: "toolbar", color }).catch((err) => setNotice(String(err)));
  };
  /** DEV tabs already given their project's colours, by tab and project. */
  const projectColorsRead = useRef(new Set<string>());
  useEffect(() => {
    for (const tab of state.tabs) {
      const tabDev = dev.state[tab.key];
      const project = tabDev ? (tabDev.root ?? tabDev.folder) : null;
      if (tab.target.type !== "local" || !project) continue;
      const read = `${tab.key}\0${project}`;
      if (projectColorsRead.current.has(read)) continue;
      projectColorsRead.current.add(read);
      invoke<{ tabColor: string | null; toolbarColor: string | null }>("project_colors_get", { folder: project })
        .then((colors) => {
          if (colors.tabColor) dispatch({ type: "setColor", key: tab.key, color: colors.tabColor });
          setProjectToolbar((prev) => ({ ...prev, [project]: colors.toolbarColor }));
        })
        .catch(() => {});
    }
  }, [state.tabs, dev.state]);
  /** The file the Explorer shows next (Ctrl+click on a path in a terminal). */
  const [reveal, setReveal] = useState<Reveal | null>(null);
  /** The home folder, read once, for `~/...` paths printed in local terminals. */
  const localHome = useRef<Promise<string | null> | null>(null);
  /**
   * Paths printed in a local terminal (an AI tool's `docs/PRD.md`): relative ones are read from the
   * folder of the program running in it, else of its shell; only existing files become links.
   */
  const localFileLinks = (paneId: string): FileLinks => ({
    resolve: async (text) => {
      const sessionId = paneMeta[paneId]?.sessionId ?? null;
      const folder = (sessionId !== null ? await local.programCwd(sessionId).catch(() => null) : null) ?? paneMeta[paneId]?.cwd ?? null;
      localHome.current ??= local.home().catch(() => null);
      const path = resolvePath(text, folder, await localHome.current);
      if (path === null) return null;
      const entry = await local.stat(path).catch(() => null);
      return entry && entry.kind !== "dir" ? path : null;
    },
    // Opened in the editor (the file viewer) and shown in the Explorer, which opens if folded.
    open: (path) => {
      viewInTab({ kind: "local" }, path);
      setReveal((prev) => ({ path, id: (prev?.id ?? 0) + 1 }));
      setSidebarView("explorer");
      if (terminalSettings.settings.sidebarCollapsed) terminalSettings.update({ sidebarCollapsed: false });
    },
  });

  /** Shows a file of the file lists in the viewer of the active tab's terminal, on the side Settings choose. */
  const viewInTab = (origin: PathOrigin, path: string) => {
    if (!activeTab || refusedOnDesktop(activeTab)) return;
    const terminal = terminalPaneOf(activeTab);
    const hasViewer = Object.values(activeTab.viewers ?? {}).some((v) => v.terminalPaneId === terminal && !v.kind);
    if (!hasViewer && paneIds(activeTab.layout).length >= MAX_PANES) return setNotice(t("app.viewer.full"));
    const position = terminalSettings.settings.viewerPosition;
    void dispatchKeepingEdits({ type: "openViewer", key: activeTab.key, path, origin, position, tabs: terminalSettings.settings.viewerTabs });
  };
  /** "Play recording…" (S6): a `.cast` file picked here plays in a player next to the active tab's terminal. */
  const playRecording = async () => {
    if (!activeTab) return setNotice(t("terminal.player.noTerminal"));
    if (refusedOnDesktop(activeTab)) return;
    const path = await pickFile({
      multiple: false,
      directory: false,
      filters: [{ name: t("terminal.view.castFiles"), extensions: ["cast"] }],
    });
    if (typeof path !== "string") return;
    const terminal = terminalPaneOf(activeTab);
    const hasPlayer = Object.values(activeTab.viewers ?? {}).some((v) => v.terminalPaneId === terminal && v.kind === "recording");
    if (!hasPlayer && paneIds(activeTab.layout).length >= MAX_PANES) return setNotice(t("app.notice.tabFull", { max: MAX_PANES }));
    dispatch({ type: "openPlayer", key: activeTab.key, path });
  };
  /**
   * "Open in terminal" on a folder of the file lists. The Explorer opens a local terminal with the
   * same shell starting there; the SFTP browser opens another tab of the same SSH login (as
   * Duplicate does, so it authenticates the same way) and changes to the folder once its shell is
   * ready, with the same quoted `cd` a dropped folder runs.
   */
  const openInTerminal = (path: string) => {
    if (!activeTab) return;
    const { target } = activeTab;
    if (target.type !== "local" && target.type !== "ssh") return;
    // From a DEV tab the new terminal is a DEV tab too.
    if (activeDev) devOnStart.current = `tab-${state.nextSeq}`;
    if (target.type === "local") return open({ ...target, cwd: path });
    // The pane the "open" action is about to create (see tabsReducer).
    pendingCd.current.set(`pane-${state.nextPaneSeq}`, path);
    open(target);
  };
  /** SSH panes opened by "Open in terminal" and the folder each changes to once ready. */
  const pendingCd = useRef(new Map<string, string>());
  /** Restored DEV panes and the command that resumes their AI CLI's conversation once ready. */
  const pendingResume = useRef(new Map<string, string>());
  /** The CLI (and folder, see runningSlot) PlexusTerm resumed in each pane, by pane id. */
  const resumedSlots = useRef(new Map<string, string>());
  /**
   * Runs a pending `cd`, then a pending resume command, in a pane whose session just started, once
   * its shell is ready: when what it prints at login (banner, prompt) has gone quiet, or soon if it
   * printed before we listened.
   */
  const cdWhenReady = (paneId: string, target: SessionTarget) => {
    const path = pendingCd.current.get(paneId);
    const resume = pendingResume.current.get(paneId);
    if (path === undefined && resume === undefined) return;
    pendingCd.current.delete(paneId);
    pendingResume.current.delete(paneId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop: () => void = () => {};
    const run = () => {
      stop();
      const pane = assistTargets.get(paneId);
      if (path !== undefined) {
        const action = dropAction([{ path, isDir: true }], {
          lineEmpty: true,
          sameMachine: true,
          flavor: shellFlavor(platform, target.type, runningShellOf(target, shells)),
        });
        if (action.kind === "unsafe") setNotice(t("sftp.error.unsafePath"));
        else if (action.kind === "run") pane?.run(action.command);
      }
      // Typed like a command of the user's: DEV mode learns the CLI from it.
      if (resume !== undefined) pane?.run(resume);
    };
    const wait = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(run, ms);
    };
    stop = macroTargets.get(paneId)?.subscribe(() => wait(SHELL_QUIET_MS)) ?? (() => {});
    wait(SHELL_FIRST_OUTPUT_MS);
  };

  const dropRef = useRef<(drag: PathDrag, target: Element | null) => void>(() => {});
  dropRef.current = (drag, target) => {
    // An RDP pane takes local files and pastes them on the remote desktop (R10b): its own listener
    // reads the drag and the point where it was released, recorded from the release.
    const rdpPane = target?.getAttribute("data-rdp-pane");
    if (rdpPane && target) {
      target
        .querySelector("[data-rdp-drop]")
        ?.dispatchEvent(new CustomEvent(RDP_DROP_EVENT, { bubbles: true, detail: drag }));
      return;
    }
    const paneId = target?.getAttribute("data-drop-pane");
    if (paneId) return dropOnPane(paneId, drag);
    // Files dropped on an AI chat are attached to its next question (S6).
    const chatId = target?.getAttribute("data-drop-chat");
    if (chatId) chatDrops.get(chatId)?.attachFiles(drag);
  };
  useEffect(() => setDropHandler((drag, target) => dropRef.current(drag, target)), []);

  // Files dropped from the desktop: on a terminal pane they are handled like the Explorer's rows.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    let over: Element | null = null;
    const highlight = (next: Element | null) => {
      if (next === over) return;
      over?.classList.remove("drop-target--over");
      next?.classList.add("drop-target--over");
      over = next;
    };
    const at = ({ x, y }: { x: number; y: number }) => dropTargetAt(x / window.devicePixelRatio, y / window.devicePixelRatio);
    try {
      getCurrentWebview()
        .onDragDropEvent(({ payload }) => {
          if (payload.type === "enter" || payload.type === "over") return highlight(at(payload.position));
          highlight(null);
          if (payload.type !== "drop") return;
          const target = at(payload.position);
          if (!target) return;
          void Promise.all(
            payload.paths.map((path) =>
              local
                .stat(path)
                .then((entry) => ({ path, isDir: entry.kind === "dir" }))
                .catch(() => ({ path, isDir: false })),
            ),
          ).then((paths) => dropRef.current({ origin: { kind: "local" }, paths }, target));
        })
        .then((stop) => (disposed ? stop() : (unlisten = stop)))
        .catch(() => {});
    } catch {
      // Not running inside Tauri (e.g. tests): no desktop drops.
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  /** Types an AI command into the chat's terminal, without Enter, and focuses it. */
  const insertFromChat = (tab: Tab, link: ChatLink, command: string) => {
    // Typed like the user's own keys (so Enter records it in the history), only into this terminal.
    assistTargets.get(link.terminalPaneId)?.insert(command);
    dispatch({ type: "focusPane", key: tab.key, paneId: link.terminalPaneId });
    assistTargets.get(link.terminalPaneId)?.focus();
  };

  /** Runs an AI command in the chat's terminal (Run): sent with Enter, then the terminal gets the focus. */
  const runFromChat = (tab: Tab, link: ChatLink, command: string) => {
    if (!assistTargets.get(link.terminalPaneId)?.run(command)) {
      setNotice(t("app.notice.commandNotRun"));
      return;
    }
    dispatch({ type: "focusPane", key: tab.key, paneId: link.terminalPaneId });
    assistTargets.get(link.terminalPaneId)?.focus();
  };

  // Another dialog keeps its place: the shortcut does not replace it.
  const assistantKeys = useRef({ openAssistant, shortcut: settings.assistantShortcut, blocked: modal !== null });
  assistantKeys.current = { openAssistant, shortcut: settings.assistantShortcut, blocked: modal !== null };
  /** The user's shortcut overrides and what the window shortcuts read without re-subscribing. */
  const shortcutKeys = useRef({
    overrides: settings.shortcuts,
    tabs: state.tabs,
    activeKey: state.activeKey,
    sidebarCollapsed: settings.sidebarCollapsed,
  });
  shortcutKeys.current = {
    overrides: settings.shortcuts,
    tabs: state.tabs,
    activeKey: state.activeKey,
    sidebarCollapsed: settings.sidebarCollapsed,
  };

  // Terminals let these keys through unhandled (see TerminalView), so the window sees them. A layout
  // effect: the listener knows a new tab as soon as it is on screen, so a shortcut pressed right
  // after it opens (Split, Close pane) is never ignored as if no tab were open.
  useLayoutEffect(() => {
    /** The tab `step` places after (or before) the active one, wrapping around. */
    const tabBeside = (step: 1 | -1) => {
      const { tabs, activeKey } = shortcutKeys.current;
      if (tabs.length < 2) return;
      const index = tabs.findIndex((tab) => tab.key === activeKey);
      dispatch({ type: "activate", key: tabs[(index + step + tabs.length) % tabs.length].key });
    };
    /** Runs an action; `fromPalette` runs the focused terminal's own ones too (its keys reach it first). */
    const runShortcut = (shortcut: Shortcut, fromPalette = false) => {
      switch (shortcut.type) {
        case "commandPalette":
          return setPaletteOpen(true);
        case "searchHistory":
          return openHistorySearch();
        case "findAll":
          return setFindAllOpen(true);
        case "newTerminal":
          return openLocal();
        case "quickConnect":
          return setModal({ kind: "quickConnect" });
        case "newSerial":
          return setModal({ kind: "serial" });
        case "newTelnet":
          return setModal({ kind: "telnet" });
        case "newMosh":
          return setModal({ kind: "mosh" });
        case "tool":
          return setModal({ kind: shortcut.tool });
        case "openSettings":
          return setModal({ kind: "settings" });
        case "toggleRemoteMonitor":
          return updateSettingsWith((s) => ({ remoteMonitor: !s.remoteMonitor }));
        case "toggleMultiExec":
          return setMultiExec((on) => !on);
        case "toggleDevMode":
          if (activeTab) toggleDev(activeTab, terminalPaneOf(activeTab));
          return;
        case "nextAgent":
          return agentKeys.current.next();
        case "listAgents":
          return agentKeys.current.list();
        case "fontSize":
        {
          // The keys size the text Ctrl+wheel would: of the area with the focus, else of the one
          // under the pointer (the AI chat, the Explorer, the file viewer, DEV mode's tab column),
          // else the terminals'.
          const hovered = [...document.querySelectorAll(":hover")].pop() ?? null;
          const where = zoomTargetOf(document.activeElement) ?? zoomTargetOf(hovered) ?? "terminal";
          return updateSettingsWith((s) => zoomed(s, where, shortcut.step));
        }
        case "recordMacro":
          return macroKeys.current.toggleRecording();
        case "toggleSidebar":
          return updateSettingsWith((s) => ({ sidebarCollapsed: !s.sidebarCollapsed }));
        case "toggleDevColumn":
          if (terminalSettings.settings.devTabsLayout !== "column") return;
          return updateSettingsWith((s) => ({ devColumnCollapsed: !s.devColumnCollapsed }));
        case "popupShell":
          return popupKeys.current.run(null, fromPalette);
        case "recentFolders":
          // Under the toolbar, in the middle: the Explorer's button may be out of sight.
          return setRecentMenu({ x: Math.round(window.innerWidth / 2), y: 48 });
        case "sidebarView":
          // Like a click on the sidebar tab: a folded sidebar opens.
          setSidebarView(shortcut.view);
          if (shortcutKeys.current.sidebarCollapsed) updateSettingsWith(() => ({ sidebarCollapsed: false }));
          return;
        case "playMacro":
          return macroKeys.current.playHotkey(shortcut.hotkey);
        case "nextTab":
          return tabBeside(1);
        case "previousTab":
          return tabBeside(-1);
        case "goToTab": {
          const tab = shortcutKeys.current.tabs[shortcut.index - 1];
          if (tab) dispatch({ type: "activate", key: tab.key });
          return;
        }
        // Handled by the focused terminal itself.
        case "find":
        case "copy":
        case "paste":
        case "selectAll":
        case "copyMode":
        case "quickSelect":
        case "clear":
        case "saveOutput":
        case "toggleLogging":
        case "askAi":
        case "previousCommand":
        case "nextCommand":
        case "copyCommandOutput":
        case "previousFailedCommand":
        case "nextFailedCommand":
        case "rerunFailedCommand":
          if (fromPalette && activeTab) paneShortcuts.get(activeTab.focusedPane)?.(shortcut);
          return;
      }
      if (!activeTab) return;
      const key = activeTab.key;
      if (shortcut.type === "closeTab") void dispatchKeepingEdits({ type: "close", key });
      else if (shortcut.type === "closePane") void dispatchKeepingEdits({ type: "closePane", key, paneId: activeTab.focusedPane });
      else if (shortcut.type === "split") dispatch({ type: "split", key, direction: shortcut.direction });
      else if (shortcut.type === "toggleZoom") dispatch({ type: "toggleZoom", key });
      else if (shortcut.type === "swap") dispatch({ type: "swapPane", key, direction: shortcut.direction });
      else dispatch({ type: "focusDirection", key, direction: shortcut.direction });
    };
    runShortcutRef.current = runShortcut;
    const onKey = (e: KeyboardEvent) => {
      if (matchesShortcut(e, assistantKeys.current.shortcut)) {
        e.preventDefault();
        if (!assistantKeys.current.blocked) assistantKeys.current.openAssistant();
        return;
      }
      const shortcut = shortcutFor(e, shortcutKeys.current.overrides);
      if (!shortcut) {
        // A popup command's key (S7); the actions keep any combination both have.
        const entry = popupCommandFor(e, popupKeys.current.commands);
        if (!entry) return;
        e.preventDefault();
        return popupKeys.current.run(entry);
      }
      e.preventDefault();
      runShortcut(shortcut);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openLocal, activeTab, updateSettingsWith, toggleDev]);

  /** Lists the commands run on the focused terminal's computer; the chosen one is typed at its prompt, not run. */
  const openHistorySearch = () => {
    const tab = activeTab;
    const paneId = tab ? terminalPaneOf(tab) : null;
    if (!tab || !paneId) return setNotice(t("app.notice.noTerminalForHistory"));
    void commandHistory.ready().then(() => {
      const commands = commandHistory.recent(hostKeyOf(tab.target), HISTORY_SHOWN).reverse();
      setHistoryItems(
        commands.map((command, i) => ({
          id: String(i),
          group: "history" as const,
          label: command,
          run: () => {
            dispatch({ type: "focusPane", key: tab.key, paneId });
            assistTargets.get(paneId)?.insert(command);
            assistTargets.get(paneId)?.focus();
          },
        })),
      );
    });
  };

  /** The saved tab sets (S2), from tab-sets.json; kept on this computer, never synced. */
  const [tabSets, setTabSets] = useState<TabSet[]>([]);
  const tabSetsRef = useRef(tabSets);
  /** null while tab-sets.json is read, false when it could not be: nothing is then written over it. */
  const tabSetsReadable = useRef<boolean | null>(null);
  useEffect(() => {
    invoke<string | null>("tab_sets_load").then(
      (json) => {
        tabSetsReadable.current = true;
        tabSetsRef.current = parseTabSets(json);
        setTabSets(tabSetsRef.current);
      },
      () => (tabSetsReadable.current = false),
    );
  }, []);
  /** Keeps `sets` and writes them to tab-sets.json; a failed write is shown as a notice. */
  const writeTabSets = (sets: TabSet[]) => {
    tabSetsRef.current = sets;
    setTabSets(sets);
    void invoke("tab_sets_save", { contents: serializeTabSets(sets) }).catch((e) => setNotice(String(e)));
  };
  /** The name typed for a tab set, trimmed; null when cancelled or refused (a notice says why). */
  const askTabSetName = async (defaultValue: string | undefined, confirmLabel: string) => {
    if (tabSetsReadable.current !== true) {
      setNotice(t("app.tabSets.unreadable"));
      return null;
    }
    const typed = await dialogs.prompt({ message: t("app.tabSets.name"), defaultValue, confirmLabel });
    if (typed === null) return null;
    const name = cleanTabSetName(typed);
    if (!name) setNotice(t("app.tabSets.nameInvalid", { max: MAX_TAB_SET_NAME }));
    return name;
  };
  /** Saves the open tabs as a tab set, exactly as tabs.json keeps them (no secrets). */
  const saveTabSet = async () => {
    const doc = openTabsSnapshot();
    if (doc.tabs.length === 0) return setNotice(t("app.tabSets.nothingToSave"));
    const name = await askTabSetName(undefined, t("common.save"));
    if (!name) return;
    const existing = findTabSet(tabSetsRef.current, name);
    if (existing) {
      const message = t("app.tabSets.replace", { name: existing.name });
      if (!(await dialogs.confirm({ message, confirmLabel: t("app.tabSets.replaceButton") }))) return;
    }
    writeTabSets(putTabSet(tabSetsRef.current, name, doc));
  };
  /** Adds a tab set's tabs after the open ones and shows the first of them. */
  const openTabSet = async (set: TabSet) => {
    setModal(null);
    if ((await openTabsDocument(set.tabs, true)) === 0) setNotice(t("app.tabSets.nothingLeft", { name: set.name }));
  };
  const renameTabSetAsked = async (set: TabSet) => {
    const name = await askTabSetName(set.name, t("common.rename"));
    if (!name) return;
    const renamed = renameTabSet(tabSetsRef.current, set.name, name);
    if (renamed) writeTabSets(renamed);
    else setNotice(t("app.tabSets.nameTaken", { name }));
  };
  /** Adds a past layout's tabs after the open ones and shows the first of them; nothing is closed. */
  /** Opens a snapshot's tabs, or only its tab at `index`. */
  const openLayoutSnapshot = async (snapshot: LayoutSnapshot, index?: number) => {
    setModal(null);
    const doc = index === undefined ? snapshot.tabs : { ...snapshot.tabs, active: 0, tabs: snapshot.tabs.tabs.slice(index, index + 1) };
    if ((await openTabsDocument(doc, true)) === 0) setNotice(t("app.layoutHistory.nothingLeft"));
  };
  const summarizeSnapshot = (snapshot: LayoutSnapshot) =>
    summarizeLayout(snapshot.tabs, (id) => sessions.library.sessions.find((s) => s.id === id)?.name ?? null);
  const deleteLayoutSnapshot = async (snapshot: LayoutSnapshot) => {
    const message = t("app.layoutHistory.confirmDelete", { time: snapshotTime(snapshot.at) });
    if (await dialogs.confirm({ message, confirmLabel: t("common.delete"), danger: true })) {
      writeLayoutHistory(removeLayoutSnapshot(layoutHistoryRef.current, snapshot.at), (e) => setNotice(String(e)));
    }
  };
  const clearLayoutHistory = async () => {
    const message = t("app.layoutHistory.confirmClear");
    if (await dialogs.confirm({ message, confirmLabel: t("app.layoutHistory.clearButton"), danger: true })) {
      writeLayoutHistory([], (e) => setNotice(String(e)));
    }
  };
  const deleteTabSet = async (set: TabSet) => {
    const message = t("app.tabSets.confirmDelete", { name: set.name });
    if (await dialogs.confirm({ message, confirmLabel: t("common.delete"), danger: true })) {
      writeTabSets(removeTabSet(tabSetsRef.current, set.name));
    }
  };

  /** Searches the buffer of every terminal pane in every tab (S3); nothing is sent to the sessions. */
  const findInAllTabs = (query: string, matchCase: boolean) => {
    const paneTitleOf = (paneId: string) => {
      const tab = state.tabs.find((candidate) => paneIds(candidate.layout).includes(paneId));
      const n = tab ? paneIds(tab.layout).filter((p) => isTerminalPane(tab, p)).indexOf(paneId) + 1 : 1;
      return paneMeta[paneId]?.title || t("app.tabs.terminalN", { n });
    };
    return findInPanes(searchablePanes(state.tabs, findTargets.get, paneTitleOf), query, { matchCase });
  };

  /** Shows a Find in all tabs result: its tab and pane come to the front and the match is selected. */
  const revealFound = (result: FindResult) => {
    dispatch({ type: "activate", key: result.tabKey });
    dispatch({ type: "focusPane", key: result.tabKey, paneId: result.paneId });
    // Once the tab is on screen and its terminal fitted (it may have rewrapped at the new size),
    // the match is looked for again where it is now.
    afterLayout(() => {
      const target = findTargets.get(result.paneId);
      const at = target && locate(target.rows(), result);
      if (target && at) target.reveal(at.row, at.column, result.length);
    });
  };

  /** What the command palette offers: actions, saved sessions, macros, open tabs and Settings sections. */
  const paletteItems = (): PaletteItem[] => [
    ...SHORTCUT_ACTION_IDS.filter((id) => id !== "commandPalette").map((id) => ({
      id,
      group: "actions" as const,
      label: t(`settings.shortcuts.actions.${id}`),
      shortcut: shortcutLabel(id, settings.shortcuts) || undefined,
      run: () => runShortcutRef.current(SHORTCUT_ACTIONS[id].shortcut as Shortcut, true),
    })),
    {
      id: "newRdpConnection",
      group: "actions" as const,
      label: t("rdp.palette.newConnection"),
      run: () => setModal({ kind: "quickConnect", protocol: "rdp" }),
    },
    {
      id: "newVncConnection",
      group: "actions" as const,
      label: t("vnc.palette.newConnection"),
      run: () => setModal({ kind: "quickConnect", protocol: "vnc" }),
    },
    // Only on a remote desktop tab (R3b); greyed out with the R16 message when no client is found.
    ...(activeTab && isRemoteDesktop(activeTab.target)
      ? [
          {
            id: "openInNativeClient",
            group: "actions" as const,
            label: t("rdp.native.open"),
            // A VNC tab opens in the VNC viewer (V10), whose absence greys it out instead.
            ...(activeTab.target.type === "vnc"
              ? vncNativeClient === null
                ? { detail: t("vnc.native.error.noClient"), disabled: true }
                : {}
              : nativeClient === null
                ? { detail: t("rdp.native.error.noClient"), disabled: true }
                : {}),
            run: () => openTabNative(activeTab.key),
          },
        ]
      : []),
    // R10c: a remote clipboard holding files offers saving them, and only this click downloads.
    ...(activeTab && isRemoteDesktop(activeTab.target) && rdpFiles.get(activeTab.key) === true
      ? [
          {
            id: "rdpSaveCopiedFiles",
            group: "actions" as const,
            label: t("rdp.files.save"),
            run: () => void saveRdpCopiedFiles(activeTab.key),
          },
        ]
      : []),
    // R13, VNC R14: the status HUD of a remote desktop, on or off.
    ...(activeTab && isRemoteDesktop(activeTab.target)
      ? [
          {
            id: "rdpToggleStatusHud",
            group: "actions" as const,
            label: t("rdp.palette.toggleHud"),
            run: () => toggleRdpHud(activeTab.key),
          },
        ]
      : []),
    // R9, R10: a connected VNC session's quality and scaling, applied at once with no reconnect.
    ...(activeTab && activeTab.target.type === "vnc" && rdpStatus.get(activeTab.key)?.state === "connected"
      ? [
          ...VNC_QUALITY_CHOICES.map((quality) => ({
            id: `vncQuality:${quality}`,
            group: "actions" as const,
            label: qualityLabel(t, quality, vncMenuState(activeTab.key)?.quality ?? null),
            run: () => updateVncView(activeTab.key, { quality }),
          })),
          ...VNC_SCALING_CHOICES.map((scaling) => ({
            id: `vncScaling:${scaling}`,
            group: "actions" as const,
            label: scalingLabel(t, scaling, vncMenuState(activeTab.key)?.scaling ?? null),
            run: () => updateVncView(activeTab.key, { scaling }),
          })),
          {
            id: "vncToggleClipboard",
            group: "actions" as const,
            label: `${
              (vncMenuState(activeTab.key)?.clipboard ?? true) &&
              vncMenuState(activeTab.key)?.clipboardAvailable !== false &&
              !(vncMenuState(activeTab.key)?.viewOnly ?? false)
                ? "✓ "
                : ""
            }${t("vnc.menu.clipboard")}`,
            run: () => toggleVncClipboard(activeTab.key),
          },
          {
            id: "vncToggleViewOnly",
            group: "actions" as const,
            label: `${vncMenuState(activeTab.key)?.viewOnly ? "✓ " : ""}${t("vnc.menu.viewOnly")}`,
            run: () => toggleVncViewOnly(activeTab.key),
          },
          {
            id: "vncRefresh",
            group: "actions" as const,
            label: t("vnc.menu.refresh"),
            run: () => void refreshVncTab(activeTab.key),
          },
          {
            id: "vncSaveScreenshot",
            group: "actions" as const,
            label: t("vnc.menu.saveScreenshot"),
            run: () => void saveVncTabScreenshot(activeTab.key),
          },
          {
            id: "vncCopyScreenshot",
            group: "actions" as const,
            label: t("vnc.menu.copyScreenshot"),
            run: () => void copyVncTabScreenshot(activeTab.key),
          },
        ]
      : []),
    // T27: a connected remote desktop over the whole window.
    ...(activeTab && isRemoteDesktop(activeTab.target) && rdpStatus.get(activeTab.key)?.state === "connected"
      ? [
          {
            id: "rdpFullScreen",
            group: "actions" as const,
            label: t("rdp.fullScreen.palette"),
            shortcut: "Ctrl+Alt+Enter",
            run: () => enterFullScreen(activeTab.key),
          },
        ]
      : []),
    // A connected remote desktop's Ctrl+Alt+Del, which the local OS keeps (R3b, R9). There is no
    // "Release keyboard": while captured the palette shortcut goes to the remote, and opening the
    // palette takes the focus, which releases the keyboard (L55).
    ...(activeTab && isRemoteDesktop(activeTab.target) && rdpStatus.get(activeTab.key)?.state === "connected"
      ? [
          {
            id: "rdpSendCtrlAltDel",
            group: "actions" as const,
            label: t("rdp.palette.sendCtrlAltDel"),
            run: () => sendCtrlAltDel(activeTab.key),
          },
        ]
      : []),
    // R14b: a connected VNC tab's other Send keys (Ctrl+Alt+Del is the entry above).
    ...(activeTab && activeTab.target.type === "vnc" && rdpStatus.get(activeTab.key)?.state === "connected"
      ? SEND_KEYS_ACTIONS.filter((action) => action.kind !== SEND_KEYS.CTRL_ALT_DEL).map((action) => ({
          id: `vncSendKeys:${sendKeysName(action)}`,
          group: "actions" as const,
          label: t("vnc.sendKeys.palette", { keys: sendKeysName(action) }),
          run: () => sendVncTabKeys(activeTab.key, action),
        }))
      : []),
    { id: "playRecording", group: "actions" as const, label: t("terminal.player.open"), run: () => void playRecording() },
    { id: "saveTabSet", group: "actions" as const, label: t("app.tabSets.saveAs"), run: () => void saveTabSet() },
    { id: "tabSets", group: "actions" as const, label: t("app.tabSets.menu"), run: () => setModal({ kind: "tabSets" }) },
    {
      id: "layoutHistory",
      group: "actions" as const,
      label: t("app.layoutHistory.menu"),
      run: () => setModal({ kind: "layoutHistory" }),
    },
    ...settings.popupCommands.map((entry, i) => ({
      id: `popup:${i}`,
      group: "actions" as const,
      label: t("popup.paletteItem", { name: entry.name }),
      detail: entry.command,
      shortcut: entry.shortcut || undefined,
      run: () => popupKeys.current.run(entry, true),
    })),
    ...tabSets.map((set) => ({
      id: `tabSet:${set.name}`,
      group: "actions" as const,
      label: t("app.tabSets.openNamed", { name: set.name }),
      run: () => void openTabSet(set),
    })),
    ...sessions.library.sessions.map((session) => ({
      id: session.id,
      group: "sessions" as const,
      label: session.name,
      detail: session.folder || undefined,
      run: () => void openSaved(session),
    })),
    ...macros.list.macros.map((macro) => ({
      id: macro.id,
      group: "macros" as const,
      label: macro.name,
      shortcut: macro.hotkey ? hotkeyLabel(macro.hotkey) : undefined,
      run: () => void startMacro(macro),
    })),
    ...state.tabs.map((tab) => ({
      id: tab.key,
      group: "tabs" as const,
      label: tabTitle(tab),
      run: () => dispatch({ type: "activate", key: tab.key }),
    })),
    ...SETTINGS_SECTIONS.map((section) => ({
      id: section,
      group: "settings" as const,
      label: t(`settings.sections.${section}`),
      run: () => setModal({ kind: "settings", section }),
    })),
  ];

  /** A title with an action's shortcut in it, or the plain label when the action has none. */
  const titleWith = (key: AppKey, plainKey: AppKey, action: ShortcutActionId) => {
    const shortcut = shortcutLabel(action, settings.shortcuts);
    return shortcut ? t(key, { shortcut }) : t(plainKey);
  };
  const sshShortcut = shortcutLabel("quickConnect", settings.shortcuts);

  const toolbarRef = useRef<HTMLElement>(null);
  const compactToolbar = useCompactToolbar(toolbarRef);

  const split = (direction: "row" | "column") => {
    if (activeTab) dispatch({ type: "split", key: activeTab.key, direction });
  };

  /** Every toolbar action; Settings → Toolbar decides where each one shows. */
  const toolbarSpecs: ToolbarSpecs = {
    sidebar: {
      label: settings.sidebarCollapsed ? t("app.toolbar.showSidebar") : t("app.toolbar.hideSidebar"),
      title: settings.sidebarCollapsed
        ? titleWith("app.toolbar.showSidebarTitle", "app.toolbar.showSidebar", "toggleSidebar")
        : titleWith("app.toolbar.hideSidebarTitle", "app.toolbar.hideSidebar", "toggleSidebar"),
      icon: settings.sidebarCollapsed ? PanelLeftOpen : PanelLeftClose,
      shortcut: shortcutHint("toggleSidebar", settings.shortcuts),
      onSelect: () => updateSettingsWith((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
      className: "toolbar__sidebar",
      iconOnly: true,
    },
    terminal: {
      label: t("app.toolbar.terminal"),
      title: titleWith("app.toolbar.terminalTitle", "app.toolbar.terminal", "newTerminal"),
      icon: SquareTerminal,
      shortcut: shortcutHint("newTerminal", settings.shortcuts),
      onSelect: openLocal,
    },
    ssh: {
      label: "SSH",
      title: sshShortcut ? `SSH (${sshShortcut})` : "SSH",
      icon: KeyRound,
      shortcut: shortcutHint("quickConnect", settings.shortcuts),
      onSelect: () => setModal({ kind: "quickConnect" }),
    },
    serial: {
      label: t("app.toolbar.serial"),
      icon: Usb,
      shortcut: shortcutHint("newSerial", settings.shortcuts),
      onSelect: () => setModal({ kind: "serial" }),
    },
    telnet: {
      label: "Telnet…",
      icon: Cable,
      shortcut: shortcutHint("newTelnet", settings.shortcuts),
      onSelect: () => setModal({ kind: "telnet" }),
    },
    // Mosh has no Windows client (S18.2).
    mosh:
      platform === "windows"
        ? null
        : {
            label: "Mosh…",
            icon: Smartphone,
            shortcut: shortcutHint("newMosh", settings.shortcuts),
            onSelect: () => setModal({ kind: "mosh" }),
          },
    rdp: {
      label: "RDP…",
      icon: Monitor,
      onSelect: () => setModal({ kind: "editSession", session: draftSession("", "rdp"), isNew: true, openAfterSave: true }),
    },
    vnc: {
      label: "VNC…",
      icon: ScreenShare,
      onSelect: () => setModal({ kind: "editSession", session: draftSession("", "vnc"), isNew: true, openAfterSave: true }),
    },
    openShared: { label: t("share.view.open"), icon: Link, onSelect: () => setModal({ kind: "openShared" }) },
    playRecording: { label: t("terminal.player.open"), icon: Film, onSelect: () => void playRecording() },
    tabSets: { label: t("app.tabSets.menu"), icon: Layers, onSelect: () => setModal({ kind: "tabSets" }) },
    layoutHistory: { label: t("app.layoutHistory.menu"), icon: History, onSelect: () => setModal({ kind: "layoutHistory" }) },
    keyGen: {
      label: t("app.tools.keyGenerator"),
      icon: KeySquare,
      shortcut: shortcutHint("keyGen", settings.shortcuts),
      onSelect: () => setModal({ kind: "keyGen" }),
    },
    portScan: {
      label: t("app.tools.portScanner"),
      icon: ScanSearch,
      shortcut: shortcutHint("portScan", settings.shortcuts),
      onSelect: () => setModal({ kind: "portScan" }),
    },
    networkScan: {
      label: t("app.tools.networkScanner"),
      icon: Network,
      shortcut: shortcutHint("networkScan", settings.shortcuts),
      onSelect: () => setModal({ kind: "networkScan" }),
    },
    wakeOnLan: {
      label: t("app.tools.wakeOnLan"),
      icon: Power,
      shortcut: shortcutHint("wakeOnLan", settings.shortcuts),
      onSelect: () => setModal({ kind: "wakeOnLan" }),
    },
    remoteMonitor: {
      label: terminalSettings.settings.remoteMonitor ? t("app.tools.hideMonitor") : t("app.tools.showMonitor"),
      icon: Activity,
      shortcut: shortcutHint("toggleRemoteMonitor", settings.shortcuts),
      onSelect: () => terminalSettings.update({ remoteMonitor: !terminalSettings.settings.remoteMonitor }),
    },
    splitRight: {
      label: t("app.toolbar.splitRight"),
      title: titleWith("app.toolbar.splitRightTitle", "app.toolbar.splitRight", "splitRight"),
      icon: Columns2,
      shortcut: shortcutHint("splitRight", settings.shortcuts),
      onSelect: () => split("row"),
      disabled: !canSplit,
    },
    splitDown: {
      label: t("app.toolbar.splitDown"),
      title: titleWith("app.toolbar.splitDownTitle", "app.toolbar.splitDown", "splitDown"),
      icon: Rows2,
      shortcut: shortcutHint("splitDown", settings.shortcuts),
      onSelect: () => split("column"),
      disabled: !canSplit,
    },
    multiExec: {
      label: t("app.toolbar.multiExec"),
      title: titleWith("app.toolbar.multiExecTitle", "app.toolbar.multiExec", "toggleMultiExec"),
      icon: Radio,
      shortcut: shortcutHint("toggleMultiExec", settings.shortcuts),
      onSelect: () => setMultiExec((on) => !on),
      pressed: multiExec,
    },
    recordMacro: {
      label: t("app.toolbar.recordMacro"),
      title: titleWith("app.toolbar.recordMacroTitle", "app.toolbar.recordMacro", "recordMacro"),
      icon: Circle,
      shortcut: shortcutHint("recordMacro", settings.shortcuts),
      onSelect: toggleRecording,
      pressed: recording,
      className: recording ? "btn--recording" : undefined,
    },
    // DEV mode's tab column folds like the sidebar: to its icons, or away (Settings).
    devColumn: devColumn
      ? {
          label: settings.devColumnCollapsed ? t("app.toolbar.showDevColumn") : t("app.toolbar.hideDevColumn"),
          title: settings.devColumnCollapsed
            ? titleWith("app.toolbar.showDevColumnTitle", "app.toolbar.showDevColumn", "toggleDevColumn")
            : titleWith("app.toolbar.hideDevColumnTitle", "app.toolbar.hideDevColumn", "toggleDevColumn"),
          icon: settings.devColumnCollapsed ? PanelRightOpen : PanelRightClose,
          shortcut: shortcutHint("toggleDevColumn", settings.shortcuts),
          onSelect: () => updateSettingsWith((s) => ({ devColumnCollapsed: !s.devColumnCollapsed })),
          className: "toolbar__dev-column",
          iconOnly: true,
        }
      : null,
  };

  return (
    <div className="app">
      <header
        className={`toolbar${settings.toolbarIconsOnly ? " toolbar--icons-only" : ""}${compactToolbar ? " toolbar--compact" : ""}${shownToolbarColor ? " toolbar--coloured" : ""}`}
        ref={toolbarRef}
        style={
          shownToolbarColor
            ? (toolbarColors(shownToolbarColor) as CSSProperties)
            : undefined
        }
        onContextMenu={(e) => {
          // The bar itself, not its buttons.
          if ((e.target as Element).closest("button, input, a, select")) return;
          e.preventDefault();
          setToolbarMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        {toolbarMenu && (
          <ColorMenu
            x={toolbarMenu.x}
            y={toolbarMenu.y}
            current={shownToolbarColor}
            onPick={pickToolbarColor}
            onClose={() => setToolbarMenu(null)}
          />
        )}
        <button
          type="button"
          className="brand-button"
          aria-label={t("app.toolbar.aiAssistant")}
          title={t("app.toolbar.aiAssistantTitle", { shortcut: settings.assistantShortcut })}
          onClick={toggleAssistantFromLogo}
        >
          <img
            key={spin}
            className={`brand${spin ? " brand--spin" : ""}`}
            src={scheme.dark ? markUrl : markLightUrl}
            alt="PlexusTerm"
            onAnimationEnd={() => setSpin(0)}
          />
        </button>
        <ToolbarButtons layout={settings.toolbarLayout ?? DEFAULT_TOOLBAR_LAYOUT} specs={toolbarSpecs} />
        <button
          className="btn btn--icon toolbar__settings"
          aria-label={t("app.toolbar.settings")}
          title={t("app.toolbar.settings")}
          onClick={() => setModal({ kind: "settings" })}
        >
          <SettingsIcon size={16} />
        </button>
      </header>
      <EditUploads onNotice={setNotice} />
      {recentMenu && (
        <ContextMenu
          x={recentMenu.x}
          y={recentMenu.y}
          items={
            recentFolders.length > 0 || recentWorkspaces.length > 0
              ? recentItems(recent)
              : [{ label: t("sftp.panel.noRecent"), onSelect: () => {}, disabled: true }]
          }
          onClose={() => setRecentMenu(null)}
        />
      )}
      {/* The password of a native RDP launch whose client cannot ask for it (R17). */}
      {nativeLauncher.prompt}
      {/* V10: a native VNC launch's tunnel asking for its SSH host key or password (R5a). */}
      {vncNativeLauncher.prompt}
      {(update || notice || nativeExit) && (
        <div className="toast-stack">
          {notice && <NoticeToast text={notice} onClose={() => setNotice(null)} />}
          {update && <UpdateNotice release={update} onClose={() => setUpdate(null)} />}
          {nativeExit && (
            <NativeExitToast
              text={nativeExit.text}
              {...(editNativeExitSession
                ? {
                    onEdit: () => {
                      // The notice has done its work: the session's edit dialog says what to change.
                      setNativeExit(null);
                      setModal({ kind: "editSession", session: editNativeExitSession, isNew: false });
                    },
                  }
                : {})}
              onClose={() => setNativeExit(null)}
            />
          )}
        </div>
      )}
      {recording && <RecordingIndicator onStop={toggleRecording} />}
      {running && running.total > 0 && (
        <MacroProgress name={running.name} step={running.step} total={running.total} onStop={stopMacro} />
      )}
      {multiExec && (
        <MultiExecBanner count={multiExecGroup(allPanes).length} onTurnOff={() => setMultiExec(false)} />
      )}
      <div className="body">
        {!(settings.sidebarCollapsed && settings.sidebarHideWhenCollapsed) && (
          <Sidebar
            view={sidebarView}
            onViewChange={setSidebarView}
            collapsed={settings.sidebarCollapsed}
            onExpand={() => terminalSettings.update({ sidebarCollapsed: false })}
            width={settings.sidebarWidth}
            onWidthChange={(sidebarWidth) => terminalSettings.update({ sidebarWidth })}
            sftpAvailable={sftpSessionId !== null}
            localAvailable={localPtyId !== null}
            local={
              activeTab &&
              explorerTab &&
              localPtyId !== null && (
                <LocalPanel
                  // DEV mode lists from the project root (S10) and starts over when it ends.
                  key={`${explorerPane}:${localPtyId}${explorerDev ? `:dev:${explorerAnchor ?? ""}` : ""}`}
                  // DEV mode opens at the folder the tool was opened in, then follows the terminal if asked.
                  cwd={explorerDev && (!followLocalCwd || localCwd === null) ? explorerAnchor : localCwd}
                  follow={followLocalCwd}
                  startAt={explorerDev ? explorerAnchor : null}
                  onFollowChange={setFollowLocalCwd}
                  pinned={pinnedTab !== null}
                  onPinnedChange={(pin) => setPinnedExplorer(pin ? explorerTab.key : null)}
                  workspace={{
                    folders: workspaceFolders[explorerTab.key] ?? [],
                    onAdd: (folder) =>
                      setWorkspaceFolders((prev) => ({ ...prev, [explorerTab.key]: [...(prev[explorerTab.key] ?? []), folder] })),
                    onRemove: (folder) =>
                      setWorkspaceFolders((prev) => ({
                        ...prev,
                        [explorerTab.key]: (prev[explorerTab.key] ?? []).filter((f) => f !== folder),
                      })),
                    // A workspace file opens a new DEV tab in its first folder, with the others added.
                    onOpenFolders: openWorkspace,
                    // Add Folder opens where the terminal is: its OSC 7 folder, else its shell's.
                    terminalDir: () => (explorerSession.cwd ? Promise.resolve(explorerSession.cwd) : local.shellCwd(localPtyId)),
                    onFile: rememberWorkspace,
                  }}
                  recent={recent}
                  reveal={reveal ?? undefined}
                  // The terminal runs an AI CLI in DEV mode: no cd is typed into it.
                  onUserNavigate={(path) => !explorerDev && cdFromBrowser(explorerPane, { kind: "local" }, path, followLocalCwd)}
                  onPathToTerminal={(path) => {
                    const flavor = shellFlavor(platform, activeTab.target.type, runningShellOf(activeTab.target, shells));
                    const text = quotePath(path, flavor);
                    if (activePane && text !== null) writers.write([activePane], text);
                  }}
                  textEditor={terminalSettings.settings.textEditor}
                  details={terminalSettings.settings.fileDetails}
                  refreshSeconds={terminalSettings.settings.fileListRefreshSeconds}
                  iconPacks={fileIconPacks}
                  onOpenInTerminal={openInTerminal}
                  onView={(path) => viewInTab({ kind: "local" }, path)}
                  // DEV mode's tree, icons and git status (S10).
                  devStyle={explorerDev !== undefined || keepDevLook}
                  git={{
                    enabled: terminalSettings.settings.gitFileStatus,
                    visible: localShown,
                    prompt: explorerSession.prompts,
                    subscribeOutput: explorerPaneOutput,
                  }}
                />
              )
            }
            sftp={
              activeTab &&
              sftpSessionId !== null && (
                <SftpPanel
                  key={`${activePane}:${sftpSessionId}${activeDev ? `:dev:${devAnchor ?? ""}` : ""}`}
                  sessionId={sftpSessionId}
                  cwd={activeDev && (!followCwd || sftpCwd === null) ? devAnchor : sftpCwd}
                  follow={followCwd}
                  startAt={activeDev ? devAnchor : null}
                  onFollowChange={setFollowCwd}
                  onPathToTerminal={(text) => activePane && writers.write([activePane], text)}
                  onUserNavigate={(path) =>
                    !activeDev && cdFromBrowser(activePane, { kind: "sftp", sessionId: sftpSessionId }, path, followCwd)
                  }
                  textEditor={terminalSettings.settings.textEditor}
                  details={terminalSettings.settings.fileDetails}
                  iconPacks={fileIconPacks}
                  onOpenInTerminal={openInTerminal}
                  onView={(path) => sftpSessionId !== null && viewInTab({ kind: "sftp", sessionId: sftpSessionId }, path)}
                  // DEV mode's tree, icons and git status (S10).
                  devStyle={devLook}
                  git={{
                    enabled: terminalSettings.settings.gitFileStatus,
                    visible: sftpShown,
                    prompt: activeSession.prompts,
                    subscribeOutput: activePaneOutput,
                  }}
                />
              )
            }
            tunnels={
              <TunnelsPanel
                list={tunnels.list}
                status={tunnels.status}
                saveError={tunnels.saveError}
                sessions={sshSessions}
                statusOf={tunnels.statusOf}
                onToggle={(tunnel) => {
                  if (launcher.isActive(tunnels.statusOf(tunnel.id))) void launcher.stop(tunnel.id);
                  else void launcher.start(tunnel);
                }}
                onNew={() => setModal({ kind: "editTunnel", tunnel: draftTunnel(), isNew: true })}
                onEdit={(tunnel) => setModal({ kind: "editTunnel", tunnel, isNew: false })}
                onDelete={async (tunnel) => {
                  if (await dialogs.confirm({ message: t("app.confirm.deleteTunnel", { name: tunnel.name }), confirmLabel: t("common.delete"), danger: true })) {
                    void launcher.stop(tunnel.id);
                    tunnels.dispatch({ type: "delete", id: tunnel.id });
                  }
                }}
                onStartAll={() => void launcher.startAll(tunnels.list.tunnels)}
                onStopAll={() => void launcher.stopAll(tunnels.list.tunnels)}
              />
            }
            macros={
              <MacrosPanel
                recordShortcut={shortcutLabel("recordMacro", settings.shortcuts)}
                list={macros.list}
                status={macros.status}
                saveError={macros.saveError}
                canPlay={activeTab !== null && running === null}
                onPlay={(macro) => void startMacro(macro)}
                onNew={() =>
                  setModal({ kind: "editMacro", macro: { id: crypto.randomUUID(), name: "", steps: [] }, isNew: true })
                }
                onEdit={(macro) => setModal({ kind: "editMacro", macro, isNew: false })}
                onDuplicate={(macro) => macros.dispatch({ type: "duplicate", id: macro.id, newId: crypto.randomUUID() })}
                onDelete={async (macro) => {
                  if (await dialogs.confirm({ message: t("app.confirm.deleteMacro", { name: macro.name }), confirmLabel: t("common.delete"), danger: true })) {
                    macros.dispatch({ type: "delete", id: macro.id });
                  }
                }}
              />
            }
            sessions={
              <SessionsPanel
                library={sessions.library}
                status={sessions.status}
                saveError={sessions.saveError}
                onOpen={(session) => void openSaved(session)}
                onNewSession={(folder, kind) => setModal({ kind: "editSession", session: draftSession(folder, kind), isNew: true })}
                onEdit={(session) => setModal({ kind: "editSession", session, isNew: false })}
                onOpenNative={(session) => void openNativeSession(session)}
                nativeClientMissing={nativeClient === null}
                onOpenVncNative={(session) => void openVncNativeSession(session)}
                vncNativeClientMissing={vncNativeClient === null}
                onDelete={(session) =>
                  void confirmDelete(t("app.confirm.deleteSession", { name: session.name }), { type: "deleteSession", id: session.id })
                }
                onNewFolder={newFolder}
                onRenameFolder={renameSessionFolder}
                onImport={(imported) => sessions.dispatch({ type: "saveSessions", sessions: imported })}
                onMove={(session, folder) => void moveSession(session, folder)}
                onDuplicate={(session) =>
                  sessions.dispatch({ type: "duplicateSession", id: session.id, newId: crypto.randomUUID() })
                }
                onDeleteFolder={(path) =>
                  void confirmDelete(t("app.confirm.deleteFolder", { path }), { type: "deleteFolder", path })
                }
              />
            }
          />
        )}
        {/* DEV mode puts the tabs in a column at the right (S13); the workspace keeps its place in the tree. */}
        <section className={`main${devColumn ? " main--dev" : ""}`}>
          {!(devColumn && settings.devColumnCollapsed && settings.devColumnHideWhenCollapsed) && (
          <TabBar
            tabs={state.tabs}
            activeKey={state.activeKey}
            logging={loggingTabs}
            attention={attentionTabs}
            dev={devTabs}
            busy={busyTabs}
            agents={agentStates}
            column={devColumn}
            collapsed={settings.devColumnCollapsed}
            details={tabDetails}
            hiddenPanes={hiddenPanes}
            onShowPane={(key, pane) => {
              const tab = state.tabs.find((t) => t.key === key);
              if (!tab) return;
              devShow(key, pane, othersOf(tab, pane));
              dispatch({ type: "focusPane", key, paneId: pane });
            }}
            onClosePane={(key, paneId) => void dispatchKeepingEdits({ type: "closePane", key, paneId })}
            columnWidth={settings.tabColumnWidth}
            onColumnWidthChange={(tabColumnWidth) => terminalSettings.update({ tabColumnWidth })}
            onActivate={(key) => dispatch({ type: "activate", key })}
            onMove={(key, to, group) => dispatch({ type: "move", key, to, ...(group !== undefined ? { group } : {}) })}
            onGroup={(key) => void groupTab(key)}
            onLeaveGroup={(key) => dispatch({ type: "setGroup", key, name: null })}
            onRenameGroup={(name) => void renameGroup(name)}
            onGroupColor={(name, color) => dispatch({ type: "setGroupColor", name, color })}
            onMoveGroup={(name, before) => dispatch({ type: "moveGroup", name, before })}
            onUngroup={(name) => dispatch({ type: "ungroup", name })}
            onToggleGroup={(name) =>
              dispatch({ type: "setGroupCollapsed", name, collapsed: !findGroup(state.tabs, name)?.collapsed })
            }
            onClose={(key) => void dispatchKeepingEdits({ type: "close", key })}
            onNew={() => newTerminal(false)}
            onNewAtStart={() => newTerminal(true)}
            onNewInGroup={(name, atStart) => {
              // A folded group opens, so the new terminal is in sight.
              if (findGroup(state.tabs, name)?.collapsed) dispatch({ type: "setGroupCollapsed", name, collapsed: false });
              newTerminal(atStart, name);
            }}
            onDuplicate={(key) => {
              // The copy of a DEV tab is a DEV tab too.
              if (dev.state[key]) devOnStart.current = `tab-${state.nextSeq}`;
              dispatch({ type: "duplicate", key });
            }}
            onColor={colorTab}
            onMoveToWindow={(key) => void moveToWindow(key)}
            onCloseOthers={(key) => void dispatchKeepingEdits({ type: "closeOthers", key })}
            onCloseRight={(key) => void dispatchKeepingEdits({ type: "closeRight", key })}
            onCloseAll={() => void dispatchKeepingEdits({ type: "closeAll" })}
            onShowInExplorer={(key) => {
              // The Explorer shows the active tab's folder, following its terminal: the tab becomes
              // active, a pin on another tab's view is lifted, and the folder followed again.
              dispatch({ type: "activate", key });
              if (pinnedExplorer !== key) setPinnedExplorer(null);
              if (state.tabs.find((t) => t.key === key)?.target.type === "ssh") setFollowCwd(true);
              else setFollowLocalCwd(true);
              setSidebarView("explorer");
              if (terminalSettings.settings.sidebarCollapsed) terminalSettings.update({ sidebarCollapsed: false });
            }}
            onCopyHost={(host) =>
              void writeText(host).catch(() => setNotice(t("app.notice.copyFailed")))
            }
            onOpenNative={openTabNative}
            nativeClientMissing={nativeClient === null}
            vncNativeClientMissing={vncNativeClient === null}
            rdpStatus={rdpStatus}
            rdpCaptured={rdpCaptured}
            rdpFiles={rdpFiles}
            rdpHud={rdpHud}
            onRdpToggleHud={toggleRdpHud}
            vncView={vncView}
            onVncQuality={(key, quality) => updateVncView(key, { quality })}
            onVncScaling={(key, scaling) => updateVncView(key, { scaling })}
            onVncToggleClipboard={toggleVncClipboard}
            onVncToggleViewOnly={toggleVncViewOnly}
            onVncRefresh={(key) => void refreshVncTab(key)}
            onVncSaveScreenshot={(key) => void saveVncTabScreenshot(key)}
            onVncCopyScreenshot={(key) => void copyVncTabScreenshot(key)}
            onRdpSaveFiles={(key) => void saveRdpCopiedFiles(key)}
            onRdpSignOut={signOutTab}
            onRdpDisconnect={disconnectTab}
            onRdpCtrlAltDel={sendCtrlAltDel}
            onRdpFullScreen={enterFullScreen}
            shared={sharedTabs}
            onShare={openShare}
          />
          )}
          <main className="workspace">
            {state.tabs.map((tab) => {
              const active = tab.key === state.activeKey;
              const tabDev = dev.state[tab.key];
              return (
                <div key={tab.key} className="tab-panes" hidden={!active}>
                  <PaneGrid
                    layout={tab.layout}
                    focusedPane={tab.focusedPane}
                    onFocusPane={(paneId) => dispatch({ type: "focusPane", key: tab.key, paneId })}
                    onResize={(splitId, ratio) => dispatch({ type: "resizeSplit", key: tab.key, splitId, ratio })}
                    hidden={tabDev?.hidden}
                    zoomedPane={tab.zoomedPane}
                    zoomLabel={t("app.pane.zoomed")}
                    zoomTitle={titleWith("app.pane.unzoomTitle", "app.pane.unzoom", "toggleZoom")}
                    onUnzoom={() => dispatch({ type: "toggleZoom", key: tab.key })}
                    renderPane={(paneId) => {
                      const viewer = tab.viewers?.[paneId];
                      if (viewer?.kind === "recording") {
                        return (
                          <CastPlayer
                            // Each Play recording… reads the file again.
                            key={viewer.opened}
                            path={viewer.path}
                            load={() => invoke<string>("read_recording_file", { path: viewer.path })}
                            settings={terminalSettings.settings}
                            onClose={() => void dispatchKeepingEdits({ type: "closePane", key: tab.key, paneId })}
                          />
                        );
                      }
                      if (viewer) {
                        /** The viewer of one file of the pane (the shown one, or one of its tabs). */
                        const closeViewer = () => void dispatchKeepingEdits({ type: "closePane", key: tab.key, paneId });
                        const fileViewer = (file: ViewerLink, key: string | number, closable = true) => (
                          <FileViewer
                            // Each View reads the file again (it may have changed, or come from elsewhere).
                            key={key}
                            path={file.path}
                            load={(encoding) => viewFile(file, encoding)}
                            loadImage={(imagePath) => viewImage(file, imagePath)}
                            save={(expected, content, encoding, readAs) => saveViewedFile(file, expected, content, encoding, readAs)}
                            autoSave={terminalSettings.settings.viewerAutoSave}
                            onDirtyChange={(dirty) => markUnsaved(tab.key, paneId, file.path, dirty)}
                            confirmDiscard={() =>
                              dialogs.confirm({
                                message: t("app.viewer.reloadQuestion", { name: basename(file.path) }),
                                confirmLabel: t("app.viewer.discard"),
                                danger: true,
                              })
                            }
                            // Changed lines against the last commit, for local files (git on this machine).
                            loadCommitted={file.origin.kind === "local" ? () => local.committedText(file.path) : undefined}
                            showChanges={terminalSettings.settings.viewerChangedLines}
                            onShowChangesChange={(show) => updateSettingsWith(() => ({ viewerChangedLines: show }))}
                            showOldLines={terminalSettings.settings.viewerOldLines}
                            onShowOldLinesChange={(show) => updateSettingsWith(() => ({ viewerOldLines: show }))}
                            // It follows the file while its terminal works (an AI tool editing it).
                            subscribeOutput={outputOf(viewer.terminalPaneId)}
                            prompt={paneMeta[viewer.terminalPaneId]?.prompts ?? 0}
                            onClose={closable ? closeViewer : undefined}
                          />
                        );
                        if (!viewer.files) return fileViewer(viewer, viewer.opened);
                        // One viewer per open file, kept while another tab is shown (its edits and scroll stay).
                        return (
                          <div className="viewer-files">
                            <div className="viewer-files__bar">
                            <div className="viewer-files__tabs" role="tablist" aria-label={t("app.viewer.openFiles")}>
                              {viewer.files.map((file, index) => {
                                const name = basename(file.path);
                                const shown = file.path === viewer.path;
                                return (
                                  <div key={file.path} className={`viewer-files__tab${shown ? " viewer-files__tab--on" : ""}`} title={file.path}>
                                    <button
                                      type="button"
                                      role="tab"
                                      aria-selected={shown}
                                      className="viewer-files__name"
                                      onClick={() => dispatch({ type: "selectViewerFile", key: tab.key, paneId, index })}
                                      onAuxClick={(e) => e.button === 1 && void dispatchKeepingEdits({ type: "closeViewerFile", key: tab.key, paneId, index })}
                                    >
                                      {name}
                                    </button>
                                    <button
                                      type="button"
                                      className="viewer-files__close"
                                      aria-label={t("app.viewer.closeFile", { name })}
                                      title={t("app.viewer.closeFile", { name })}
                                      onClick={() => void dispatchKeepingEdits({ type: "closeViewerFile", key: tab.key, paneId, index })}
                                    >
                                      <X size={12} />
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                            {/* Closes every file: the viewer itself. */}
                            <button type="button" className="viewer__close viewer-files__close-all" aria-label={t("app.viewer.close")} title={t("app.viewer.close")} onClick={closeViewer}>
                              <X size={14} aria-hidden="true" />
                            </button>
                            </div>
                            {viewer.files.map((file) => (
                              <div key={file.path} className="viewer-files__page" hidden={file.path !== viewer.path}>
                                {fileViewer({ ...viewer, path: file.path, origin: file.origin }, file.opened, false)}
                              </div>
                            ))}
                          </div>
                        );
                      }
                      const link = tab.chats[paneId];
                      if (link) {
                        return (
                          <div className="pane-stack">
                            <div className="pane-stack__terminal" data-drop-chat={paneId}>
                              <ChatPane
                                conversationKey={link.terminalPaneId}
                                settings={settings}
                                context={chatContextOf(tab, link.terminalPaneId)}
                                selection={link.selection}
                                question={link.question}
                                focused={active && paneId === tab.focusedPane}
                                onInsert={(command) => insertFromChat(tab, link, command)}
                                onRun={(command) => runFromChat(tab, link, command)}
                                onSelectModel={(aiProvider, aiModel) => terminalSettings.update({ aiProvider, aiModel })}
                                onOpenSettings={() => setModal({ kind: "settings", section: "ai" })}
                                onClose={() => void dispatchKeepingEdits({ type: "closePane", key: tab.key, paneId })}
                                registerDropTarget={(target) => chatDrops.register(paneId, target)}
                              />
                            </div>
                          </div>
                        );
                      }
                      const excluded = paneMeta[paneId]?.excluded ?? false;
                      if (tab.target.type === "vnc") {
                        // A VNC session is a remote desktop, never a terminal (R2): its embedded pane
                        // (V4) reports its state to the tab's icon and menu as an RDP pane does (R14a).
                        return (
                          <div className="pane-stack">
                            <div
                              className="pane-stack__desktop"
                              data-drop-pane={paneId}
                              data-vnc-pane={tab.key}
                            >
                              <VncView
                                target={tab.target}
                                active={active}
                                tabKey={tab.key}
                                sessionId={tab.savedId}
                                sessions={sessions.library.sessions}
                                quality={vncMenuState(tab.key)?.quality}
                                scaling={vncMenuState(tab.key)?.scaling}
                                viewOnly={vncMenuState(tab.key)?.viewOnly}
                                clipboard={vncMenuState(tab.key)?.clipboard}
                                hud={rdpHud.has(tab.key)}
                                onStateChange={(status) => reportRdpStatus(tab.key, status)}
                                onDesktopName={(name) => dispatch({ type: "rename", key: tab.key, title: name })}
                                onClipboardAvailability={(clipboardAvailable) =>
                                  updateVncView(tab.key, { clipboardAvailable })
                                }
                                onEditSession={() => editVncSession(tab.key)}
                                onSecurityChange={(change) => setVncSecurity(tab.key, change)}
                                fullScreen={fullScreenTab === tab.key}
                                onFullScreenChange={fullScreenChange(tab.key)}
                                onCapturedChange={(captured) => reportRdpCaptured(tab.key, captured)}
                              />
                            </div>
                          </div>
                        );
                      }
                      if (isRemoteDesktop(tab.target)) {
                        // A remote desktop, never a terminal: no terminal-only feature reaches it (R5a),
                        // nor anything that looks for a terminal's classes (Ctrl+wheel zoom).
                        return (
                          <div className="pane-stack">
                            <div
                              className="pane-stack__desktop"
                              data-drop-pane={paneId}
                              data-rdp-pane={tab.key}
                            >
                              <RdpView
                                target={tab.target}
                                active={active}
                                tabKey={tab.key}
                                sessionId={tab.savedId}
                                hud={rdpHud.has(tab.key)}
                                onOpenSettings={() => setModal({ kind: "settings", section: "ssh" })}
                                onOpenNative={() => openTabNative(tab.key)}
                                onStateChange={(status) => reportRdpStatus(tab.key, status)}
                                onFilesChange={(files) => reportRdpFiles(tab.key, files.remoteFiles)}
                                fullScreen={fullScreenTab === tab.key}
                                onFullScreenChange={fullScreenChange(tab.key)}
                                onCapturedChange={(captured) => reportRdpCaptured(tab.key, captured)}
                              />
                            </div>
                          </div>
                        );
                      }
                      if (tab.target.type === "shared") {
                        return (
                          <div className="pane-stack">
                            <div className="pane-stack__terminal">
                              <SharedView
                                target={tab.target}
                                active={active}
                                focused={paneId === tab.focusedPane}
                                settings={terminalSettings.settings}
                              />
                            </div>
                          </div>
                        );
                      }
                      return (
                        <div className="pane-stack">
                          <div className="pane-stack__terminal" data-drop-pane={paneId}>
                          <TerminalView
                            target={tab.target}
                            active={active}
                            focused={paneId === tab.focusedPane}
                            onTitle={(title) => {
                              if (paneId === tab.focusedPane) dispatch({ type: "rename", key: tab.key, title });
                              updatePane(paneId, {
                                title,
                                ...(tabDev?.cli && tabDev.pane === paneId
                                  ? { screen: detectAgentScreen(tabDev.cli, agentScreens.current.get(paneId) ?? "", title) }
                                  : {}),
                              });
                              dev.title(tab.key, paneId, title, settings.devCommands);
                              // A DEV tab that does not know its CLI (one not in the DEV commands, or started
                              // unseen) asks the system which program runs, so it can resume it at the next start.
                              const titleSession = paneMeta[paneId]?.sessionId ?? null;
                              if (tabDev && tabDev.cli === null && tab.target.type === "local" && titleSession !== null) {
                                void local
                                  .foregroundProgram(titleSession)
                                  .then((name) => {
                                    if (name && withDefaultCommands(settings.devCommands).includes(name)) dev.program(tab.key, paneId, name);
                                  })
                                  .catch(() => {});
                              }
                            }}
                            onExit={() => void dispatchKeepingEdits({ type: "closePane", key: tab.key, paneId }, true)}
                            onCwd={(cwd) => updatePane(paneId, { cwd })}
                            onSession={(sessionId) => {
                              updatePane(paneId, { sessionId });
                              if (sessionId !== null) cdWhenReady(paneId, tab.target);
                              if (sessionId !== null) restoredScreens.current.delete(paneId);
                              const reconnected = sessionId !== null && connectedPanes.current.has(paneId);
                              if (sessionId !== null) connectedPanes.current.add(paneId);
                              // A new SSH connection brings its file browser to the front, but not again when
                              // it reconnects; a local terminal shows the Explorer instead of Sessions,
                              // leaving any other tab chosen (L18).
                              if (sessionId !== null && tab.target.type === "ssh" && !reconnected) setSidebarView("sftp");
                              if (sessionId !== null && tab.target.type === "local") {
                                if (keepStartupView.current) keepStartupView.current = false;
                                else setSidebarView((view) => (view === "sessions" ? "explorer" : view));
                              }
                            }}
                            onInput={(data) => {
                              broadcast(paneId, data);
                              record(paneId, data);
                            }}
                            registerWriter={(write) => writers.register(paneId, write)}
                            registerMacroTarget={(target) => macroTargets.register(paneId, target)}
                            triggerMacro={(id) => macros.list.macros.find((macro) => macro.id === id)}
                            registerPaneShortcuts={(run) => paneShortcuts.register(paneId, run)}
                            registerAssistTarget={(target) => assistTargets.register(paneId, target)}
                            registerFindTarget={(target) => findTargets.register(paneId, target)}
                            registerSharePane={(pane) => sharesRef.current.registerPane(paneId, pane)}
                            adopt={adoptions.current.get(paneId)}
                            restoredScreen={restoredScreens.current.get(paneId)}
                            registerDetach={(detach) => {
                              paneDetachers.current.set(paneId, detach);
                              return () => paneDetachers.current.delete(paneId);
                            }}
                            aiSuggest={settings.aiSuggestions ? aiSuggestFor(paneId, tab.target) : undefined}
                            paths={tab.target.type === "local" ? LOCAL_PATHS : undefined}
                            settings={terminalSettings.settings}
                            onSettingsChange={terminalSettings.update}
                            onLogging={(path) => updatePane(paneId, { logging: path !== null })}
                            onAskAi={() => askAiFrom(tab, paneId)}
                            zoom={tab.zoomedPane ? "on" : paneIds(tab.layout).length > 1 ? "off" : undefined}
                            onToggleZoom={() => {
                              dispatch({ type: "focusPane", key: tab.key, paneId });
                              dispatch({ type: "toggleZoom", key: tab.key });
                            }}
                            onExplainFailure={(text, question) => explainFailure(tab, paneId, text, question)}
                            onAttention={(notice) => attend(tab, paneId, notice)}
                            onPrompt={(mark) => {
                              promptCameBack(paneId);
                              if (mark) dev.promptMark(tab.key, paneId);
                            }}
                            onCommand={(command, prompt) => dev.command(tab.key, paneId, command, prompt, settings.devCommands)}
                            // Only a DEV tab running an AI tool shows it: anywhere else every burst
                            // of output would draw the whole window again for nothing.
                            onActivity={(busy) => {
                              if (!busy || tabDev?.cli) updatePane(paneId, { busy });
                            }}
                            onScreen={
                              tabDev?.cli && tabDev.pane === paneId
                                ? (text) => {
                                    agentScreens.current.set(paneId, text);
                                    updatePane(paneId, { screen: detectAgentScreen(tabDev.cli!, text, paneMeta[paneId]?.title ?? "") });
                                  }
                                : undefined
                            }
                            fileLinks={tab.target.type === "local" ? localFileLinks(paneId) : undefined}
                            onOutputQuiet={
                              tabDev?.pane === paneId && tabDev.prompt
                                ? (row) => dev.quiet(tab.key, paneId, row)
                                : undefined
                            }
                          />
                          <GitBranchReporter
                            source={branchSourceOf(tab.target, paneMeta[paneId]?.sessionId ?? null)}
                            cwd={paneMeta[paneId]?.cwd ?? null}
                            prompt={paneMeta[paneId]?.prompts ?? 0}
                            // Only DEV mode reads and shows the branch (S10, L5).
                            enabled={tabDev !== undefined}
                            // Watched (read every few seconds) when a CLI runs in it, as its prompt does
                            // not come back, and always in a local terminal: a branch switched in
                            // another app (VS Code) shows without relying on the window's focus event,
                            // which the Linux webview does not always send. A local read is one small file.
                            watch={tab.target.type === "local" || (tabDev?.cli != null && tabDev.pane === paneId)}
                            onBranch={(branch, tracking) => updatePane(paneId, { branch, tracking })}
                          />
                          {paneIds(tab.layout).length > 1 && paneMeta[paneId]?.attention && (
                            <span
                              className="pane__attention"
                              role="img"
                              aria-label={t("app.tabs.attention")}
                              title={t("app.tabs.attention")}
                            />
                          )}
                          {aiHints[paneId] && (
                            <div className="pane__ai-hint" title={aiHints[paneId].detail}>
                              {aiHints[paneId].text}
                            </div>
                          )}
                          {shares.byPane[paneId] && (
                            <ShareToasts
                              share={shares.byPane[paneId]}
                              onCommand={(command) => shares.command(paneId, command)}
                              onDismissWarning={() => shares.dismissWarning(paneId)}
                            />
                          )}
                          {paneIds(tab.layout).length > 1 && (
                            <PaneCloseButton
                              shortcut={shortcutLabel("closePane", settings.shortcuts)}
                              onClose={() => void dispatchKeepingEdits({ type: "closePane", key: tab.key, paneId })}
                            />
                          )}
                          {multiExec && (
                            <button
                              className={`pane__exclude${excluded ? " pane__exclude--on" : ""}`}
                              aria-pressed={excluded}
                              aria-label={t("app.pane.excludeFromMultiExec")}
                              title={excluded ? t("app.pane.excludedFromMultiExec") : t("app.pane.excludeFromMultiExec")}
                              // Keep the keyboard focus where it is.
                              onMouseDown={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                              }}
                              onClick={() => updatePane(paneId, { excluded: !excluded })}
                            >
                              {excluded ? t("app.pane.excluded") : t("app.pane.exclude")}
                            </button>
                          )}
                          </div>
                          {(() => {
                            // One bar under the terminal: its git branch (DEV mode only), then (SSH) the remote
                            // monitor, and the DEV button at its right end for terminals that can run AI CLIs.
                            // A terminal with another one below it keeps only the DEV option, without the bar:
                            // the bar of the one below shows its own branch and monitor.
                            // Below it on screen: the panes DEV mode hides do not count.
                            const below = neighbour(shownLayout(tab.layout, tabDev?.hidden ?? []), paneId, "down");
                            const bare = below !== null && isTerminalPane(tab, below);
                            const branch = tabDev && !bare ? paneMeta[paneId]?.branch : null;
                            const monitor = tab.target.type === "ssh" && settings.remoteMonitor && !bare;
                            const devButton = DEV_TARGETS.has(tab.target.type);
                            // DEV mode names each terminal's folder, to tell a tab's terminals apart.
                            const folder =
                              tabDev && settings.devFolderInFooter
                                ? (paneMeta[paneId]?.cwd ?? (tabDev.pane === paneId ? tabDev.folder : null))
                                : null;
                            // The plan usages ticked, and of the AI CLI running here, when Settings show them.
                            // Only in DEV mode, unless Settings show it in every terminal.
                            const usageHere =
                              settings.aiUsageInFooter && !bare && (settings.aiUsageWhere === "always" || tabDev !== undefined);
                            const usage =
                              usageHere
                                ? providersFor(settings.aiUsageProviders, tabDev?.pane === paneId ? (tabDev.cli ?? null) : null)
                                : [];
                            // None to show (all unticked, or Auto with no AI CLI here): an icon stays, to tick more.
                            const usageOff = usageHere && usage.length === 0;
                            if (!branch && !monitor && !devButton && usage.length === 0 && !usageOff) return null;
                            const devShortcut = shortcutLabel("toggleDevMode", settings.shortcuts);
                            return (
                              <div className={`pane-footer${bare ? " pane-footer--bare" : ""}`}>
                                {folder && (
                                  <span className="pane-footer__folder" dir="auto" title={folder}>
                                    <Laptop size={13} aria-hidden="true" />
                                    <span className="pane-footer__folder-name">{basename(folder) || folder}</span>
                                  </span>
                                )}
                                {branch &&
                                  (tab.target.type === "local" && paneMeta[paneId]?.sessionId != null ? (
                                    // A local terminal's branch can be switched from here, and its repository's worktrees opened.
                                    <>
                                      <BranchSwitcher
                                        branch={branch}
                                        ptyId={paneMeta[paneId]!.sessionId!}
                                        cwd={paneMeta[paneId]?.cwd ?? null}
                                        // Another branch: its counts are read again with it.
                                        onSwitched={(to) => updatePane(paneId, { branch: to, tracking: null })}
                                        onNotice={setNotice}
                                      />
                                      <WorktreesMenu
                                        ptyId={paneMeta[paneId]!.sessionId!}
                                        cwd={paneMeta[paneId]?.cwd ?? null}
                                        onOpen={(path, repo) => openWorktree(tab.key, path, repo)}
                                        onNotice={setNotice}
                                      />
                                    </>
                                  ) : (
                                    <span className="pane-footer__branch" dir="auto" title={t("app.tabs.branch", { branch })}>
                                      <GitBranch size={13} aria-hidden="true" />
                                      <span className="pane-footer__branch-name">{branch}</span>
                                    </span>
                                  ))}
                                {branch && <BranchTracking tracking={paneMeta[paneId]?.tracking} />}
                                {monitor && <RemoteMonitorBar sessionId={paneMeta[paneId]?.sessionId ?? null} active={active} />}
                                {(usage.length > 0 || usageOff) && (
                                  <UsageFooter
                                    providers={usage}
                                    sources={settings.aiUsageProviders}
                                    active={active}
                                    onChange={(aiUsageProviders) => terminalSettings.update({ aiUsageProviders })}
                                  />
                                )}
                                {devButton && (
                                  <button
                                    type="button"
                                    className={`pane-footer__dev${tabDev ? " pane-footer__dev--on" : ""}`}
                                    aria-pressed={tabDev !== undefined}
                                    aria-label={tabDev ? t("app.dev.on") : t("app.dev.off")}
                                    title={
                                      devShortcut
                                        ? t(tabDev ? "app.dev.onShortcut" : "app.dev.offShortcut", { shortcut: devShortcut })
                                        : tabDev
                                          ? t("app.dev.on")
                                          : t("app.dev.off")
                                    }
                                    // Keep the keyboard focus in the terminal.
                                    onMouseDown={(e) => e.preventDefault()}
                                    onClick={() => toggleDev(tab, paneId)}
                                  >
                                    <Code size={12} aria-hidden="true" />
                                    <span className="pane-footer__dev-label">DEV</span>
                                  </button>
                                )}
                              </div>
                            );
                          })()}
                        </div>
                      );
                    }}
                  />
                </div>
              );
            })}
            {state.tabs.length === 0 && terminalSettings.loaded && (
              <div className="empty">
                <p>{t("app.empty.noSessions")}</p>
                <div className="empty__actions">
                  <button className="btn" onClick={openLocal}>
                    {t("app.empty.startLocal")}
                  </button>
                  <button className="btn" onClick={() => setModal({ kind: "quickConnect" })}>
                    {t("app.empty.newSsh")}
                  </button>
                </div>
              </div>
            )}
            {popup && (
              <PopupTerminal
                popup={popup}
                settings={terminalSettings.settings}
                toggleShortcut={shortcutLabel("popupShell", settings.shortcuts)}
                onExit={(code) => popupExited(popup.id, code)}
                onClose={closePopup}
              />
            )}
          </main>
        </section>
      </div>

      {modal?.kind === "quickConnect" && (
        <QuickConnectDialog
          initialProtocol={modal.protocol}
          onCancel={() => setModal(null)}
          onConnect={(target) => {
            setModal(null);
            open(target);
          }}
        />
      )}
      {modal?.kind === "serial" && (
        <SerialDialog
          onCancel={() => setModal(null)}
          onConnect={(target) => {
            setModal(null);
            open(target);
          }}
        />
      )}
      {modal?.kind === "telnet" && (
        <TelnetDialog
          onCancel={() => setModal(null)}
          onConnect={(target) => {
            setModal(null);
            open(target);
          }}
        />
      )}
      {modal?.kind === "mosh" && (
        <MoshDialog
          sessions={sshSessions}
          onCancel={() => setModal(null)}
          onConnect={(sshSessionId, serverCommand) => {
            setModal(null);
            void openMosh(sshSessionId, serverCommand);
          }}
        />
      )}
      {modal?.kind === "editSession" && (
        <SessionEditDialog
          session={modal.session}
          isNew={modal.isNew}
          notice={modal.notice}
          folders={sessions.library.folders}
          jumpCandidates={sshSessions}
          onCancel={() => setModal(null)}
          onSave={(session) => {
            const before = modal.session;
            sessions.dispatch({ type: "saveSession", session });
            // Switching away from password authentication drops the saved password too.
            if (isSshSession(before)) {
              const stale = secretToForgetOnEdit(before, session as SavedSession);
              if (stale) void forgetSecrets([stale]).then((error) => error && setNotice(error));
            }
            setModal(null);
            // As a double-click on it in the Sessions panel would (a native-mode one in its client).
            if (modal.openAfterSave) void openSaved(session);
          }}
        />
      )}
      {modal?.kind === "editTunnel" && (
        <TunnelEditDialog
          tunnel={modal.tunnel}
          isNew={modal.isNew}
          sessions={sshSessions}
          onCancel={() => setModal(null)}
          onSave={(tunnel) => {
            tunnels.dispatch({ type: "save", tunnel });
            setModal(null);
          }}
        />
      )}
      {modal?.kind === "wakeOnLan" && <WakeOnLanDialog onClose={() => setModal(null)} />}
      {modal?.kind === "keyGen" && (
        <KeyGenDialog sessions={sessions.library.sessions.filter(isSshSession)} onClose={() => setModal(null)} />
      )}
      {modal?.kind === "portScan" && <PortScannerDialog onClose={() => setModal(null)} />}
      {modal?.kind === "networkScan" && (
        <NetworkScannerDialog
          onClose={() => setModal(null)}
          onNewSshSession={(host) =>
            setModal({ kind: "editSession", session: { ...draftSession(""), name: host, host }, isNew: true })
          }
        />
      )}
      {agentsOpen && (
        <CommandPalette
          items={agentItems()}
          title={t("app.palette.agentsTitle")}
          placeholder={t("app.palette.agentsPlaceholder")}
          onClose={(run) => {
            setAgentsOpen(false);
            if (run) setTimeout(run, 0);
          }}
        />
      )}
      {historyItems && (
        <CommandPalette
          items={historyItems}
          title={t("app.palette.historyTitle")}
          placeholder={t("app.palette.historyPlaceholder")}
          onClose={(run) => {
            setHistoryItems(null);
            if (run) setTimeout(run, 0);
          }}
        />
      )}
      {findAllOpen && (
        <FindAllDialog
          search={findInAllTabs}
          onClose={(chosen) => {
            setFindAllOpen(false);
            // After the dialog is gone, so the terminal keeps the focus.
            if (chosen) setTimeout(() => revealFound(chosen), 0);
          }}
        />
      )}
      {paletteOpen && (
        <CommandPalette
          items={paletteItems()}
          onClose={(run) => {
            setPaletteOpen(false);
            // After the palette is gone, so a dialog it opens or a terminal it acts on gets the focus.
            if (run) setTimeout(run, 0);
          }}
        />
      )}
      {modal?.kind === "settings" && (
        <SettingsDialog
          settings={terminalSettings.settings}
          initialSection={modal.section}
          onCancel={() => setModal(null)}
          onSave={(next) => terminalSettings.update(next)}
          onLanguageNow={(language) => terminalSettings.update({ language })}
          syncStatus={sessionSync}
          settingsSyncStatus={settingsSync}
          macros={macros.list.macros}
          dropDownError={dropDownError}
        />
      )}
      {modal?.kind === "share" && (
        <ShareDialog
          tab={tabTitle(state.tabs.find((tab) => tab.key === modal.tabKey) ?? state.tabs[0])}
          share={shares.byPane[modal.paneId]}
          configured={settings.shareRelayUrl !== "" && settings.shareViewerOrigin !== ""}
          viewerOrigin={settings.shareViewerOrigin}
          lidSleeps={platform !== "linux"}
          onStart={async (options) => {
            const tab = state.tabs.find((t) => t.key === modal.tabKey);
            if (!tab) return;
            const unixShell = tab.target.type !== "local" || platform !== "windows";
            await shares.start({
              paneId: modal.paneId,
              tabKey: tab.key,
              tab: tabTitle(tab),
              options,
              relayUrl: settings.shareRelayUrl,
              viewerOrigin: settings.shareViewerOrigin,
              viewNeedsApproval: settings.shareViewNeedsApproval,
              recordInput: settings.shareRecordInput,
              blockLid: settings.shareBlockLid,
              sudoReset:
                settings.shareSudoReset &&
                options.accesses.includes("type") &&
                unixShell &&
                ["local", "ssh", "mosh"].includes(tab.target.type),
            });
          }}
          onCommand={(command) => shares.command(modal.paneId, command)}
          onOpenSettings={() => setModal({ kind: "settings", section: "sharing" })}
          onAuditLog={() => setModal({ kind: "shareAudit" })}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === "shareAudit" && <AuditLogDialog onClose={() => setModal(null)} />}
      {modal?.kind === "tabSets" && (
        <TabSetsDialog
          sets={tabSets}
          onSave={() => void saveTabSet()}
          onOpen={(set) => void openTabSet(set)}
          onRename={(set) => void renameTabSetAsked(set)}
          onDelete={(set) => void deleteTabSet(set)}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === "layoutHistory" && (
        <LayoutHistoryDialog
          snapshots={layoutHistory}
          summarize={summarizeSnapshot}
          onOpen={(snapshot) => void openLayoutSnapshot(snapshot)}
          onOpenTab={(snapshot, index) => void openLayoutSnapshot(snapshot, index)}
          onDelete={(snapshot) => void deleteLayoutSnapshot(snapshot)}
          onClear={() => void clearLayoutHistory()}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === "openShared" && (
        <OpenSharedDialog
          onCancel={() => setModal(null)}
          onOpen={(target) => {
            setModal(null);
            open(target);
          }}
        />
      )}
      {modal?.kind === "editMacro" && (
        <MacroEditDialog
          macro={modal.macro}
          isNew={modal.isNew}
          macros={macros.list.macros}
          onCancel={() => setModal(null)}
          onSave={(macro) => {
            macros.dispatch({ type: "save", macro });
            setModal(null);
          }}
        />
      )}
      {modal?.kind === "nameMacro" && (
        <NameMacroDialog
          stepCount={modal.steps.length}
          onDiscard={() => setModal(null)}
          onSave={(name) => {
            macros.dispatch({ type: "save", macro: { id: crypto.randomUUID(), name, steps: modal.steps } });
            setModal(null);
          }}
        />
      )}
      {launcher.dialog}
    </div>
  );
}

/**
 * The app, with the platform (asked from the backend once) and the in-app confirmations and
 * prompts available to every component.
 */
export default function App() {
  return (
    <PlatformProvider>
      <ShellsProvider>
        <DialogProvider>
          <UpdateInstallationProvider>
            <AppContent />
          </UpdateInstallationProvider>
        </DialogProvider>
      </ShellsProvider>
    </PlatformProvider>
  );
}
