import { useEffect, useRef, useState } from "react";
import type { CompositionEvent, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { CircleAlert, CircleCheck, Loader2, Lock, Monitor } from "lucide-react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useT } from "../../i18n/i18n";
import { rdpAddress, type RdpTarget } from "../sessions/types";
import { PasswordPrompt } from "../sessions/PasswordPrompt";
import { storageFor } from "../sessions/passwordFlow";
import { secretExists } from "../sessions/secrets";
import { listenHere } from "../windows/currentWindow";
import type { PathDrag } from "../drop/pathDrag";
import { RdpStatusHud, type RdpHudValues } from "./RdpStatusHud";
import { RdpTrustPrompt } from "./RdpTrustPrompt";
import { RdpOpenH264Prompt } from "./RdpOpenH264Prompt";
import {
  clearOpenH264PromptDismissed,
  dismissOpenH264Prompt,
  isOpenH264PromptDismissed,
  rdpOpenH264Status,
  type OpenH264Status,
} from "./rdpOpenH264";
import { isNetworkLoss, reconnectDelayMs, RDP_RECONNECT_MAX_ATTEMPTS } from "./rdpReconnect";
import {
  DECODING,
  framesPerSecond,
  hardwareDecoding,
  HUD_PATH,
  rdpSessionStats,
  RDP_HUD_POLL_MS,
  sameSessionStats,
  type Decoding,
  type RdpSessionStats,
} from "./rdpStats";
import {
  cancelFileTransfer,
  copyFilesToRemote,
  filesErrorText,
  FILES_POLL_MS,
  formatBytes,
  pasteDroppedFiles,
  RDP_DROP_EVENT,
  sameFilesState,
  rdpFilesState,
  transferActive,
  transferFailureText,
  type RdpFilesState,
} from "./rdpFiles";
import { openVideo, type VideoLink } from "./frameTransport";
import { ackMessage, focusMessage, visibilityMessage } from "./sessionControl";
import { InputQueue, MOUSE_BUTTON, type MouseButton } from "./inputQueue";
import { fitSize, KEY_ACTION, keyAction, lockStates, toDesktop, WheelAccumulator, type FitSize } from "./keyboardCapture";
import { registerRdpPane } from "./rdpControls";
import { isFullScreenChord, RemoteFullScreenBar, RemoteFullScreenButton, useRemoteFullScreen } from "./RemoteFullScreen";
import { CTRL_ALT_DEL, scancodeOf, strokesOf, type Scancode } from "./scancodes";
import { FRAME_KIND, SURFACE_FAILURE, SurfaceUploader, type TooLargeFailure } from "./surfaceUploader";
import { COMPOSITOR_ERROR, type CompositorError } from "./pathACompositor";
import { createPathARenderer, type DesktopRenderer } from "./pathARenderer";
import { pathAFellBack, rememberPathAFallback, videoCapability, VIDEO_PATH } from "./videoPath";
import { DIAG_PROTOCOL, diagConnectFailure, diagError, diagSessionFailure, diagWarn, errorFacts } from "./remoteDiag";
import {
  closeRdp,
  connectRdp,
  disconnectRdp,
  isRdpError,
  MAX_PASSWORD_ATTEMPTS,
  RDP_ERROR,
  RDP_SESSION_END,
  RDP_SESSION_EVENT,
  RDP_TRUST,
  RDP_WAITING_AFTER_MS,
  rdpErrorOf,
  rdpErrorText,
  rdpSessionEndOf,
  rdpSessionId,
  type RdpCertificateInfo,
  type RdpError,
  type RdpTabStatus,
} from "./rdpSession";
import type { PasswordStorage } from "../sessions/types";

/** Where a tab's embedded session is (PRD slice 7); a connected one paints its desktop (slice 8). */
type Phase =
  | { kind: "idle" }
  | { kind: "password"; rejected: boolean }
  | { kind: "trust"; fingerprint: string; certificate: RdpCertificateInfo }
  | { kind: "connecting" }
  | { kind: "connected"; warning?: string }
  | { kind: "error"; error: RdpError }
  | { kind: "failed" }
  | { kind: "cancelled" }
  | { kind: "closed" }
  /** Ended by the tab menu's Sign out (R14a). */
  | { kind: "signedOut" }
  /** Ended by the tab menu's Disconnect: the remote session stays signed in (R14a). */
  | { kind: "disconnected" }
  /** Sign out, but the server kept the session: the connection was closed instead (R14a). */
  | { kind: "signOutRefused" }
  /**
   * The video socket closed while the session was connected (L55): the backend ends the session
   * as Disconnect does, so the remote session stays signed in.
   */
  | { kind: "videoClosed" }
  /**
   * R12: the network went away under a connected session. The tab retries by itself after
   * {@link reconnectDelayMs}; `attempt` counts the attempts already made, and `trying` says one is
   * running now.
   */
  | { kind: "lost"; error: RdpError; attempt: number; trying: boolean }
  /** R12: Cancel was pressed during a lost connection: nothing more is retried. */
  | { kind: "lostCancelled" };

/** Why a connected pane cannot show (all of) the desktop. */
const DRAW_NOTICE = {
  /** No WebGL, or its shaders did not build: nothing can be drawn (R3-003). */
  NO_WEBGL: "noWebgl",
  /** The desktop is larger than this window's textures (R3-002). */
  TOO_LARGE: "tooLarge",
  /** The WebGL context was lost: parts of the picture are missing until they change (R4-002). */
  CONTEXT_LOST: "contextLost",
} as const;

type DrawNotice =
  | { kind: typeof DRAW_NOTICE.NO_WEBGL }
  | { kind: typeof DRAW_NOTICE.CONTEXT_LOST }
  | (Omit<TooLargeFailure, "kind"> & { kind: typeof DRAW_NOTICE.TOO_LARGE });

/** Whether two notices say the same: a refused frame repeating one does not render again (A2). */
function sameNotice(a: DrawNotice | null, b: DrawNotice | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === DRAW_NOTICE.TOO_LARGE && b.kind === DRAW_NOTICE.TOO_LARGE) {
    return a.width === b.width && a.height === b.height && a.max === b.max;
  }
  return true;
}

/**
 * How one connect attempt ended (R12 needs to tell a lost network from everything else: only that
 * is retried by itself).
 */
type ConnectOutcome =
  | { kind: "connected" }
  /** A prompt is on screen (password, certificate): the user decides. */
  | { kind: "prompt" }
  | { kind: "cancelled" }
  /** The attempt is no longer the tab's (it was replaced, or the pane is gone). */
  | { kind: "stale" }
  /** The session ended in a way that is not a failed attempt (the backend sent nothing typed). */
  | { kind: "ended" }
  | { kind: "failed"; error: RdpError };

/** How long the "Keyboard captured" badge shows before it becomes a lock icon (R9). */
export const CAPTURE_BADGE_MS = 3000;
/** How long a drop's refusal or failure stays on the pane (R10b). */
const FILES_NOTICE_MS = 6000;
/** How long the pane's size must hold before the remote desktop is resized to it (R8). */
export const RESIZE_DEBOUNCE_MS = 300;
/** Messages held for a Path A renderer that is not made yet; more are dropped (§9's bounds). */
const PENDING_PATH_A_MAX = 256;

/** `MouseEvent.button` (0 left, 1 middle, 2 right, 3 back, 4 forward) as the wire numbers it. */
const BUTTONS: readonly MouseButton[] = [
  MOUSE_BUTTON.LEFT,
  MOUSE_BUTTON.MIDDLE,
  MOUSE_BUTTON.RIGHT,
  MOUSE_BUTTON.BACK,
  MOUSE_BUTTON.FORWARD,
];

const GL_OPTIONS: WebGLContextAttributes = { alpha: false, antialias: false, depth: false, stencil: false };

/** What the tab's icon shows for a phase (R14a): the prompts are part of connecting. */
function tabStateOf(phase: Phase["kind"]): "connecting" | "connected" | "failed" | "closed" {
  switch (phase) {
    case "password":
    case "trust":
    case "connecting":
      return "connecting";
    case "connected":
      return "connected";
    case "error":
    case "failed":
      return "failed";
    default:
      return "closed";
  }
}

interface RdpViewProps {
  target: RdpTarget;
  active: boolean;
  /** The tab's key: the connection id (`rdpSessionId`) and what a reconnect replaces. */
  tabKey: string;
  /** The saved session, whose password the backend may use and save (R18). */
  sessionId?: string;
  /** Opens Settings → Connections, where a pinned host is forgotten (R6b). */
  onOpenSettings?: () => void;
  /** "Open in native client" for a tab (R15), offered when the embedded login cannot work (R6c). */
  onOpenNative?: () => void;
  /** The connection's state changed: the tab's icon and menu follow it (R14a). */
  onStateChange?: (status: RdpTabStatus) => void;
  /**
   * Whether the remote's clipboard now holds files (R10c): the tab menu and the palette offer
   * **Save copied files…** while it does.
   */
  onFilesChange?: (state: RdpFilesState) => void;
  /**
   * Whether the status HUD is shown (R13): the tab menu and the palette toggle it, the pane draws
   * it and measures what only it can while it is open.
   */
  hud?: boolean;
  /**
   * T27: whether the app shows this pane in full screen (one pane at a time); absent, the pane keeps
   * its own state. Leaving it any way at all reports `false` through `onFullScreenChange`.
   */
  fullScreen?: boolean;
  /** T27: the pane asks to enter or leave full screen (its button, Ctrl+Alt+Enter, the bar). */
  onFullScreenChange?: (on: boolean) => void;
}

/**
 * A remote desktop tab's session (R6–R6c, R14a): it connects when the tab is first shown, asks
 * before trusting an unknown certificate, asks again for a rejected password and reports every
 * failure in the user's language. The desktop is painted into a WebGL canvas from the frames the
 * session sends (slice 8, Path B: `surfaceUploader.ts`) on its video socket (`frameTransport.ts`).
 *
 * Slice 9 (R8, R9, P5): focusing the pane captures the keyboard (a badge for 3 s, then a lock):
 * keys go to the remote as scancodes, PlexusTerm's own shortcuts included, through the input queue
 * that also carries the pointer and the wheels. Ctrl+Alt+Home, or a click outside, gives the
 * keyboard back, releasing on the remote any key still held. A session that fits its window
 * starts at the pane's size and asks for the new size 300 ms after the pane (or the screen's
 * scale) changes.
 *
 * Slice 11 (§8.1, P2, P3): when this window decodes H.264 with WebCodecs, the session is asked for
 * Path A instead: its H.264 chunks and EGFX surfaces are decoded and composited by a dedicated
 * Worker that owns the pane's `OffscreenCanvas` (or, without one, by the same compositor here).
 * When Path A cannot draw -- the session ends on `pathA`, or the decoder fails -- the tab connects
 * once more without the flag, on Path B, remembers it for the rest of its life and says so.
 *
 * The session lives as long as its video socket (L55): a socket that closes, or a ticket that is
 * missing or refused, ends it, and the pane shows the end with Reconnect instead of "Connected";
 * Reconnect waits until the backend has closed the old session. A specific end the backend reports
 * afterwards (signed out, failed…) replaces "the connection closed".
 *
 * Slice 14 (R12, R13): a session the network took away is retried by itself (1, 2, 5, 10 s, then
 * every 30 s, ten attempts, with a countdown and Reconnect now/Cancel; see `rdpReconnect.ts`), and
 * the tab's status HUD (`RdpStatusHud.tsx`) shows what the session measured, toggled from the tab
 * menu and the palette. The embedded client is no longer a preview, so the pane carries no label.
 *
 * T27: the pane goes full screen (`RemoteFullScreen.tsx`) from its button, the tab menu, the palette
 * or Ctrl+Alt+Enter, which is handled before the remote sees it, like the release chord.
 */
export function RdpView({
  target,
  active,
  tabKey,
  sessionId,
  onOpenSettings,
  onOpenNative,
  onStateChange,
  onFilesChange,
  hud = false,
  fullScreen: fullScreenProp,
  onFullScreenChange,
}: RdpViewProps) {
  const t = useT();
  const id = rdpSessionId(tabKey);
  /** What a log line names this session by: `host:port`, never a user name or a password (S21). */
  const logAddress = rdpAddress({ host: target.host, port: target.port }, true);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  /** What the phase is now, for the timers and socket callbacks that run outside a render. */
  const phaseNow = useRef<Phase>(phase);
  phaseNow.current = phase;
  const [waited, setWaited] = useState(0);
  const [hadSecret, setHadSecret] = useState(false);
  const attempts = useRef(0);
  const started = useRef(false);
  const mounted = useRef(true);
  /**
   * The attempt whose result may still set the phase. Escape, and every new attempt, bump it, so a
   * connection that lands late is ignored instead of showing **Connected** (R14a).
   */
  const generation = useRef(0);
  /**
   * What the current attempt was made with, so accepting a certificate can retry it (R6a): the
   * prompt appears after the password was typed, and the retry must not lose it. Kept only for
   * the attempt: cleared once it connects.
   */
  const attempt = useRef<{ password?: string; storage?: PasswordStorage; useSaved?: boolean }>({});
  const canvas = useRef<HTMLCanvasElement>(null);
  /** The desktop's painter, made on the first frame; it keeps one texture for the tab. */
  const painter = useRef<SurfaceUploader | null>(null);
  /** Path A's renderer: the Worker that decodes and composites, or the same compositor here. */
  const pathA = useRef<DesktopRenderer | null>(null);
  /** Whether the attempt being made asked the session for Path A (§8.1). */
  const pathAOn = useRef(false);
  /** Whether this attempt wants Path A: its renderer is made after its canvas is in place. */
  const pathAWanted = useRef(false);
  /** Whether the pane's canvas is a Worker's now: the next attempt needs a new one. */
  const canvasTransferred = useRef(false);
  /** The AVC codec this window accepted (§8.1). */
  const codec = useRef<string | null>(null);
  /** Messages that arrived before the Path A renderer of the new canvas was made. */
  const pendingPathA = useRef<ArrayBuffer[]>([]);
  /** Whether the current session has painted (its first frame arrived). */
  const [drawing, setDrawing] = useState(false);
  /** Why the pane cannot show (all of) the desktop: the session still runs, the pane says why. */
  const [notice, setNotice] = useState<DrawNotice | null>(null);
  /** The desktop was reached again without H.264: the picture uses more bandwidth (slice 11). */
  const [pathBNotice, setPathBNotice] = useState(false);
  /** A Path A session gets a canvas of its own: one given to a Worker cannot be given again. */
  const [canvasEpoch, setCanvasEpoch] = useState(0);
  /** The WebGL context is lost: frames are dropped until it is restored. */
  const contextLost = useRef(false);
  /** The session's last size message that was applied, replayed into a rebuilt painter. */
  const lastSize = useRef<ArrayBuffer | null>(null);
  /** What `drawing` and `notice` are now, so a frame that changes neither renders nothing (A2). */
  const drawingNow = useRef(false);
  const noticeNow = useRef<DrawNotice | null>(null);
  const pane = useRef<HTMLDivElement>(null);
  /** The hidden field that holds the keyboard focus, and IME composition, while captured. */
  const keys = useRef<HTMLTextAreaElement>(null);
  /** The session's video socket and the input queue on it, while connected. */
  const video = useRef<VideoLink | null>(null);
  const queue = useRef<InputQueue | null>(null);
  /** Whether the pane has the keyboard (R9): what the handlers read, `captured` what renders. */
  const capturedNow = useRef(false);
  /** Whether the pane is on screen: its tab is the active one and it is in view (P6). */
  const paneVisible = useRef(false);
  /** Whether the pane last told the session it has the keyboard (R10). */
  const focusNow = useRef(false);
  /** Whether the pane is in the window's viewport (P6, `IntersectionObserver`). */
  const intersecting = useRef(true);
  const [captured, setCaptured] = useState(false);
  /** The badge's first 3 s; then only the lock icon shows. */
  const [badge, setBadge] = useState(false);
  /** Keys pressed on the remote and not released yet, by `KeyboardEvent.code`. */
  const pressed = useRef(new Map<string, Scancode>());
  /** The lock keys' states are sent with the first key of each capture. */
  const locksSent = useRef(false);
  const wheelY = useRef(new WheelAccumulator());
  const wheelX = useRef(new WheelAccumulator());
  /** The last desktop pixel the pointer was on: a button released outside the picture lands there. */
  const lastPoint = useRef<{ x: number; y: number } | null>(null);
  /** The size last asked for (R8), so the same size is not asked for again. */
  const lastFit = useRef<FitSize | null>(null);
  /**
   * The `rdp_close` calls still running for a session the pane ended itself (R4-002): Reconnect
   * waits for them, so a new attempt never finds the old one still open (`alreadyOpen`).
   */
  const closingNow = useRef(0);
  const [closing, setClosing] = useState(false);
  /** R10a–R10c: what the remote's clipboard offers, and how the transfer is going. */
  const [files, setFiles] = useState<RdpFilesState | null>(null);
  /** Files the OS is dragging over the pane, when it is over it (the overlay's count). */
  const [dragging, setDragging] = useState<number | null>(null);
  /** A one-off message of a drop or a save (refused, failed), cleared after a few seconds. */
  const [filesNotice, setFilesNotice] = useState<string | null>(null);
  /** Where an in-app drag (the explorer's rows) was released over the desktop, in desktop pixels. */
  const dropPoint = useRef<{ x: number; y: number } | null>(null);
  /**
   * R13: the frames the pane presented since the HUD's last sample, and the smoothed decode time of
   * this thread's compositor. Both are measured whether the HUD is open or not (a counter and a
   * number); only sampling is.
   */
  const presents = useRef(0);
  const decodeEma = useRef<number | null>(null);
  /** The session's own measurements, polled while the HUD is open (`rdp_stats`). */
  const [hudStats, setHudStats] = useState<RdpSessionStats | null>(null);
  const [hudFps, setHudFps] = useState<number | null>(null);
  const [hudDecodeMs, setHudDecodeMs] = useState<number | null>(null);
  const [hudDecoding, setHudDecoding] = useState<Decoding>(DECODING.UNKNOWN);
  /** The finished transfer whose toast was dismissed (L71); the next one shows again. */
  const [dismissedTransfer, setDismissedTransfer] = useState<string | null>(null);
  /**
   * S19b: what a live Path B session offers of Cisco's OpenH264, when it is worth offering. The
   * pane never downloads anything itself: the consent dialog's button does.
   */
  const [openH264, setOpenH264] = useState<OpenH264Status | null>(null);
  /** Whether the consent dialog is open on top of the pane. */
  const [openH264Prompt, setOpenH264Prompt] = useState(false);
  /**
   * R12: the automatic attempts of the current outage. It only goes back to zero once the desktop
   * is on screen again (a session that accepts the login and drops before drawing has not reached
   * the desktop, so a flapping server cannot retry for ever), or when the user starts over.
   */
  const reconnectAttempts = useRef(0);
  /** Whether the session shares its clipboard: without it a drop is refused (R10b). */
  const clipboardOff = target.clipboard === false;
  const fits = target.resolution === "fit";
  /** T27: full screen, while the tab is the active one and the session is connected. */
  const fullScreen = useRemoteFullScreen({
    fullScreen: fullScreenProp,
    onFullScreenChange,
    available: active && phase.kind === "connected",
  });
  /** T27: the connection bar shows: the pointer is the bar's, not the remote's. */
  const barOpen = useRef(false);

  const showDrawing = (value: boolean) => {
    if (drawingNow.current === value) return;
    drawingNow.current = value;
    setDrawing(value);
  };
  const showNotice = (next: DrawNotice | null) => {
    if (sameNotice(noticeNow.current, next)) return;
    noticeNow.current = next;
    setNotice(next);
    // S21: once per change (a refused frame repeating one renders nothing), the reason the picture
    // is missing, by code and size only: no pixel, no address of the desktop.
    if (next?.kind === DRAW_NOTICE.NO_WEBGL) diagWarn(DIAG_PROTOCOL.RDP, "the desktop cannot be drawn: no WebGL");
    else if (next?.kind === DRAW_NOTICE.CONTEXT_LOST) diagWarn(DIAG_PROTOCOL.RDP, "the WebGL context was lost");
    else if (next?.kind === DRAW_NOTICE.TOO_LARGE)
      diagWarn(DIAG_PROTOCOL.RDP, `the desktop is too large to draw (${next.width}x${next.height}, max ${next.max})`);
  };

  /**
   * R10: tells the session whether the pane has the keyboard, which is when the local clipboard is
   * shared with the remote desktop. A pane that is not the active tab's, is scrolled out of view, or
   * belongs to a hidden page (the window is in the background) has nothing to share (L70
   * R3-focus-ignores-hidden-page).
   */
  const reportFocus = () => {
    const pageHidden = typeof document !== "undefined" && document.hidden === true;
    const focused = capturedNow.current && active && intersecting.current && !pageHidden;
    if (focusNow.current === focused) return;
    focusNow.current = focused;
    video.current?.send(focusMessage(focused));
  };

  /** Takes the keyboard (R9): the badge shows, and keys go to the remote. */
  const capture = () => {
    if (capturedNow.current) return;
    capturedNow.current = true;
    locksSent.current = false;
    setCaptured(true);
    setBadge(true);
    reportFocus();
  };

  /** Gives the keyboard back: every key still held is released on the remote, so none sticks. */
  const release = (blur = true) => {
    if (!capturedNow.current) return;
    capturedNow.current = false;
    for (const held of pressed.current.values()) {
      for (const stroke of strokesOf(held)) queue.current?.press(stroke.code, stroke.extended, true, stroke.extended1);
    }
    pressed.current.clear();
    if (mounted.current) {
      setCaptured(false);
      setBadge(false);
    }
    reportFocus();
    if (blur && keys.current && document.activeElement === keys.current) keys.current.blur();
  };

  /**
   * The video socket of the attempt `mine` closed while connected (L55). Nothing more can reach
   * the remote through it, so keys still held are forgotten here and the keyboard is given back.
   * The backend ends the session too; closing it here also covers a socket that never opened.
   */
  const videoClosed = (mine: number) => {
    if (!mounted.current || mine !== generation.current || !video.current) return;
    pressed.current.clear();
    attempt.current = {};
    closeVideo();
    endSession();
    diagWarn(DIAG_PROTOCOL.RDP, `session ${id} ended: its video socket closed`);
    setPhase({ kind: "videoClosed" });
  };

  /** Ends the session from the pane; Reconnect is disabled until the backend has (R4-002). */
  const endSession = () => {
    closingNow.current += 1;
    setClosing(true);
    void closeRdp(id)
      .catch(() => false)
      .finally(() => {
        closingNow.current -= 1;
        if (mounted.current && closingNow.current === 0) setClosing(false);
      });
  };

  /** Closes the session's video socket and its input queue (a new attempt, the end, the tab). */
  const closeVideo = () => {
    release();
    queue.current?.dispose();
    queue.current = null;
    video.current?.close();
    video.current = null;
  };

  /** The pane's size as the desktop to ask for (R8); null while the pane is not laid out. */
  const measureFit = (): FitSize | null => {
    const box = pane.current?.getBoundingClientRect();
    if (!box || box.width < 1 || box.height < 1) return null;
    return fitSize(box.width, box.height, globalThis.devicePixelRatio || 1);
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // A closed tab's remote clipboard cannot offer files any more (R10c's menu item goes away).
      onFilesChange?.({ remoteFiles: false, transfer: null });
      closeVideo();
      // Closing the tab disconnects without asking; the remote session stays logged on (R14a).
      void closeRdp(id);
      painter.current?.dispose();
      painter.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  /** Sends Ctrl+Alt+Del to the remote (the local OS keeps the real chord); false when not connected. */
  const sendCtrlAltDel = () => {
    const input = queue.current;
    if (!input) return false;
    for (const stroke of CTRL_ALT_DEL) input.press(stroke.code, stroke.extended, false);
    for (const stroke of [...CTRL_ALT_DEL].reverse()) input.press(stroke.code, stroke.extended, true);
    return true;
  };

  // The tab menu and the palette reach this pane's keyboard by its session id (R3b, R9).
  useEffect(
    () => registerRdpPane(id, { sendCtrlAltDel }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id],
  );

  // The badge shows for 3 s, then only the lock (R9).
  useEffect(() => {
    if (!badge) return;
    const timer = setTimeout(() => setBadge(false), CAPTURE_BADGE_MS);
    return () => clearTimeout(timer);
  }, [badge]);

  // A lost WebGL context (driver reset, sleep) drops the painter; a restored one gets a new painter
  // at the session's size. No backend command redraws the whole desktop, so the pane says the
  // picture comes back as it changes (R4-002).
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const onLost = (event: Event) => {
      // Path A's context belongs to the Worker (or to the compositor of this thread): a lost one
      // is reported there, and the pane never uses this canvas then.
      if (pathAOn.current) return;
      // Asks the browser to restore the context.
      event.preventDefault();
      contextLost.current = true;
      painter.current?.dispose();
      painter.current = null;
      diagWarn(DIAG_PROTOCOL.RDP, "the canvas lost its WebGL context (a driver reset, or sleep)");
      // A desktop too large to draw stays explained: nothing was drawn to lose (R3-003).
      if (mounted.current && noticeNow.current?.kind !== DRAW_NOTICE.TOO_LARGE) {
        showNotice({ kind: DRAW_NOTICE.CONTEXT_LOST });
      }
    };
    const onRestored = () => {
      if (pathAOn.current) return;
      contextLost.current = false;
      const gl = element.getContext("webgl", GL_OPTIONS);
      if (!gl) {
        diagWarn(DIAG_PROTOCOL.RDP, "the canvas could not get its WebGL context back");
        return;
      }
      if (!mounted.current) return;
      painter.current = new SurfaceUploader(gl);
      if (lastSize.current) painter.current.handle(lastSize.current);
    };
    element.addEventListener("webglcontextlost", onLost);
    element.addEventListener("webglcontextrestored", onRestored);
    return () => {
      element.removeEventListener("webglcontextlost", onLost);
      element.removeEventListener("webglcontextrestored", onRestored);
    };
    // A new canvas of a Path A attempt brings its own context to watch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasEpoch]);

  // Path A's renderer (P2): made once the canvas of the attempt is in place, and freed with it.
  useEffect(() => {
    if (!pathAWanted.current) return;
    const element = canvas.current;
    if (!element) return;
    const mine = generation.current;
    const renderer = createPathARenderer({
      canvas: element,
      codec: codec.current ?? "",
      events: {
        onPresent: () => {
          if (!mounted.current || mine !== generation.current) return;
          // A size that fits is on the canvas: the explanation of one that did not goes away.
          if (noticeNow.current?.kind === DRAW_NOTICE.TOO_LARGE) showNotice(null);
          showDrawing(true);
          presents.current += 1;
        },
        // R13: how long this thread's decoder took for one chunk, smoothed for the HUD.
        onDecoded: (milliseconds) => {
          decodeEma.current =
            decodeEma.current === null ? milliseconds : decodeEma.current + 0.2 * (milliseconds - decodeEma.current);
        },
        onError: (error) => rendererFailed(mine, error),
        // P4: every closed frame is acknowledged on the session's socket, with its stamp echoed.
        onAck: (ack) => {
          if (!mounted.current || mine !== generation.current) return;
          video.current?.send(ackMessage(ack.frame, ack.ts));
        },
      },
    });
    pathA.current = renderer;
    renderer?.setHidden(!paneVisible.current || globalThis.document?.hidden === true);
    const waiting = pendingPathA.current;
    pendingPathA.current = [];
    if (renderer) for (const message of waiting) renderer.handle(message);
    return () => {
      renderer?.dispose();
      if (pathA.current === renderer) pathA.current = null;
    };
    // Rebuilt only for a new canvas: the attempt's messages and size live in refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasEpoch]);

  // The wheels (R9): a native listener, so the page does not scroll as well.
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (!capturedNow.current || !queue.current || barOpen.current) return;
      event.preventDefault();
      const point = pointAt(event);
      if (!point) return;
      const vertical = wheelY.current.take(event.deltaY, event.deltaMode);
      if (vertical !== 0) queue.current.wheel(point.x, point.y, vertical, false);
      // The browser's right is positive, as the remote's.
      const horizontal = -wheelX.current.take(event.deltaX, event.deltaMode);
      if (horizontal !== 0) queue.current.wheel(point.x, point.y, horizontal, true);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A session that fits its window follows the pane (R8): its size, 300 ms after it changes, and
  // the screen's scale when the window moves to another monitor.
  const connectedNow = phase.kind === "connected";
  useEffect(() => {
    if (!connectedNow || !fits) return;
    const element = pane.current;
    if (!element) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const fit = measureFit();
        const last = lastFit.current;
        if (!fit || !queue.current) return;
        if (last && last.width === fit.width && last.height === fit.height && last.scale === fit.scale) return;
        lastFit.current = fit;
        queue.current.resize(fit.width, fit.height, fit.scale);
      }, RESIZE_DEBOUNCE_MS);
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(element);
    let media: MediaQueryList | null = null;
    const onScale = () => {
      schedule();
      watchScale();
    };
    const watchScale = () => {
      media?.removeEventListener("change", onScale);
      media = globalThis.matchMedia?.(`(resolution: ${globalThis.devicePixelRatio || 1}dppx)`) ?? null;
      media?.addEventListener("change", onScale);
    };
    watchScale();
    return () => {
      clearTimeout(timer);
      observer?.disconnect();
      media?.removeEventListener("change", onScale);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectedNow, fits]);

  /**
   * P6: tells the session whether the pane is on screen, and stops or resumes painting. A hidden
   * pane keeps decoding and acknowledging its frames, so the server is never left waiting; a
   * hidden page suppresses the output at once, a hidden pane after 2 s (Rust's side).
   */
  const reportVisibility = () => {
    const visible = active && intersecting.current;
    paneVisible.current = visible;
    const pageHidden = typeof document !== "undefined" && document.hidden === true;
    if (pathAOn.current) pathA.current?.setHidden(!visible || pageHidden);
    else painter.current?.setHidden(!visible || pageHidden);
    video.current?.send(visibilityMessage(visible, pageHidden));
    // A pane that is no longer on screen keeps no clipboard either (R10).
    reportFocus();
  };

  // The pane's visibility (P6): its tab's state, whether it is in view, and the whole page's.
  useEffect(() => {
    if (phase.kind !== "connected") return;
    const element = pane.current;
    const observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver((entries) => {
            const entry = entries[entries.length - 1];
            if (!entry) return;
            intersecting.current = entry.isIntersecting && entry.intersectionRatio > 0;
            reportVisibility();
          });
    if (element) observer?.observe(element);
    globalThis.document?.addEventListener?.("visibilitychange", reportVisibility);
    reportVisibility();
    return () => {
      observer?.disconnect();
      globalThis.document?.removeEventListener?.("visibilitychange", reportVisibility);
    };
    // A new session reports its own visibility; the tab's state is read, not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase.kind, active, canvasEpoch]);

  /** The desktop pixel under the pointer, or null outside the picture (or before a size). */
  const pointAt = (event: { clientX: number; clientY: number }) => {
    const element = canvas.current;
    const size = pathAOn.current ? pathA.current?.size : painter.current?.size;
    if (!element || !size) return null;
    return toDesktop(event.clientX, event.clientY, element.getBoundingClientRect(), size);
  };

  /**
   * R10a/R10b: offers `paths` to the remote's clipboard and, once it has accepted the file list,
   * pastes them there: the pointer moves to the drop point and clicks, then Ctrl+V (R10b). A refused
   * or unanswered list means nothing is clicked or pasted, and the pane says why.
   */
  const copyAndPaste = async (paths: string[], point: { x: number; y: number } | null) => {
    if (clipboardOff) {
      setFilesNotice(t("rdp.files.clipboardOff"));
      return;
    }
    if (paths.length === 0) return;
    setFilesNotice(null);
    try {
      const copied = await copyFilesToRemote(id, paths);
      if (!mounted.current) return;
      const input = queue.current;
      if (!copied.acknowledged || !input) {
        // S21: the remote never took the list. Counted files only: never their names.
        diagWarn(DIAG_PROTOCOL.RDP, `the remote did not accept ${copied.files} offered files`);
        setFilesNotice(t("rdp.files.pasteFailed"));
        return;
      }
      pasteDroppedFiles(input, point);
    } catch (err) {
      if (!mounted.current) return;
      diagError(DIAG_PROTOCOL.RDP, `local files could not be offered (${errorFacts(DIAG_PROTOCOL.RDP, err)})`);
      setFilesNotice(t("rdp.files.copyFailed", { reason: filesErrorText(err) }));
    }
  };
  /** What the pane's drop listeners call, always the handler of the latest render. */
  const dropNow = useRef(copyAndPaste);
  dropNow.current = copyAndPaste;

  // R10c: the remote's clipboard is polled while connected, so the tab menu and the palette offer
  // Save copied files… exactly while it holds files, and the progress toast follows a transfer.
  useEffect(() => {
    if (phase.kind !== "connected") {
      setFiles(null);
      return;
    }
    let stopped = false;
    const poll = () => {
      rdpFilesState(id)
        .then((next) => {
          if (!stopped && mounted.current) setFiles((current) => (sameFilesState(current, next) ? current : next));
        })
        .catch(() => {});
    };
    poll();
    const timer = setInterval(poll, FILES_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [phase.kind, id]);

  // R13: what only the pane can measure, sampled while the HUD is open: the frames it presented
  // per second and its own decoder's time. A closed HUD measures nothing.
  useEffect(() => {
    if (!hud || phase.kind !== "connected") {
      setHudFps(null);
      setHudDecodeMs(null);
      return;
    }
    const now = () => globalThis.performance?.now?.() ?? Date.now();
    let stopped = false;
    let sampled = presents.current;
    let since = now();
    const sample = () => {
      const at = now();
      const presented = presents.current - sampled;
      sampled = presents.current;
      const elapsed = at - since;
      since = at;
      if (!mounted.current || stopped) return;
      const rate = framesPerSecond(presented, elapsed);
      if (rate !== null) setHudFps(Math.round(rate * 10) / 10);
      const decode = decodeEma.current;
      setHudDecodeMs(decode === null ? null : Math.round(decode * 10) / 10);
    };
    const timer = setInterval(sample, RDP_HUD_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [hud, phase.kind]);

  // R13: the session's own measurements (the capability version and codec the server confirmed,
  // the frame's round trip, Rust's decode time), polled while the HUD is open.
  useEffect(() => {
    if (!hud || phase.kind !== "connected") return;
    let stopped = false;
    const poll = () => {
      rdpSessionStats(id)
        .then((next) => {
          if (stopped || !mounted.current) return;
          setHudStats((current) => (sameSessionStats(current, next) ? current : next));
        })
        .catch(() => {});
    };
    poll();
    const timer = setInterval(poll, RDP_HUD_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [hud, phase.kind, id]);

  // R13: whether the decode is hardware. Path B decodes in Rust, on the CPU, always; Path A asks
  // the platform once, since WebCodecs itself does not report it.
  useEffect(() => {
    if (!hud) return;
    if (!pathAOn.current) {
      setHudDecoding(DECODING.SOFTWARE);
      return;
    }
    let stopped = false;
    void hardwareDecoding().then((decoding) => {
      if (!stopped && mounted.current) setHudDecoding(decoding);
    });
    return () => {
      stopped = true;
    };
  }, [hud, phase.kind]);

  /**
   * S19b: a live Path B session offers Cisco's OpenH264 when it is not installed, and says nothing
   * when the user dismissed the offer before or when Cisco publishes no binary here. Nothing is
   * downloaded by this effect: it only reads `rdp_openh264_status`.
   */
  const openH264Offered = phase.kind === "connected" && !pathAOn.current;
  useEffect(() => {
    if (!openH264Offered) {
      setOpenH264Prompt(false);
      return;
    }
    if (isOpenH264PromptDismissed()) return;
    let live = true;
    rdpOpenH264Status()
      .then((status) => {
        if (!live || !mounted.current) return;
        if (status.supportedPlatform && !status.installed) setOpenH264(status);
        // Installed: a session opened after the install already advertises AVC, so the offer is
        // over; one opened before it is offered the reconnect by `installOpenH264`.
        else if (status.installed) setOpenH264(null);
      })
      .catch((error: unknown) => diagWarn(DIAG_PROTOCOL.RDP, `the OpenH264 status could not be read (${errorFacts(DIAG_PROTOCOL.RDP, error)})`));
    return () => {
      live = false;
    };
  }, [openH264Offered]);

  /** **Not now** on the offer: later sessions stay quiet (Settings still allows downloading). */
  const dismissOpenH264Offer = () => {
    dismissOpenH264Prompt();
    setOpenH264Prompt(false);
    setOpenH264(null);
  };

  /**
   * The library was installed from the dialog during this session. That session was opened before
   * it existed and advertises AVC disabled, so the offer becomes a one-click reconnect that uses
   * it; the same credentials are reused, so nothing is asked again (as R12's attempts do).
   */
  const installOpenH264 = (status: OpenH264Status) => {
    clearOpenH264PromptDismissed();
    setOpenH264Prompt(false);
    setOpenH264(status);
  };

  // The tab menu and the palette read it from the tab: only a remote clipboard that offers files
  // makes Save copied files… available, and nothing is ever downloaded without that click (R10c).
  const filesAvailable = files?.remoteFiles === true;
  useEffect(() => {
    onFilesChange?.({ remoteFiles: filesAvailable, transfer: files?.transfer ?? null });
    // Reported when the availability changes, not when the parent passes a new callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filesAvailable]);

  // A drop's refusal or failure is shown for a few seconds, then the pane is quiet again.
  useEffect(() => {
    if (!filesNotice) return;
    const timer = setTimeout(() => setFilesNotice(null), FILES_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [filesNotice]);

  // R10b: files dragged from the OS file manager onto the pane. The overlay counts them while they
  // are over it, and the drop offers them to the remote and pastes them where they landed.
  useEffect(() => {
    if (phase.kind !== "connected") return;
    let stop: (() => void) | undefined;
    let disposed = false;
    /** Whether a physical point (the OS reports device pixels) is over this pane's picture. */
    const inside = ({ x, y }: { x: number; y: number }) => {
      const rect = pane.current?.getBoundingClientRect();
      if (!rect) return false;
      const [cx, cy] = [x / (globalThis.devicePixelRatio || 1), y / (globalThis.devicePixelRatio || 1)];
      return cx >= rect.left && cx <= rect.right && cy >= rect.top && cy <= rect.bottom;
    };
    const at = ({ x, y }: { x: number; y: number }) => {
      const ratio = globalThis.devicePixelRatio || 1;
      return pointAt({ clientX: x / ratio, clientY: y / ratio });
    };
    try {
      getCurrentWebview()
        .onDragDropEvent(({ payload }) => {
          if (payload.type === "enter") {
            setDragging(inside(payload.position) ? payload.paths.length : null);
            return;
          }
          if (payload.type === "over") {
            // The `over` event names no paths: the count of the `enter` is kept while inside.
            setDragging((count) => (inside(payload.position) ? count : null));
            return;
          }
          setDragging(null);
          if (payload.type !== "drop" || !inside(payload.position)) return;
          void dropNow.current(payload.paths, at(payload.position));
        })
        .then((unlisten) => (disposed ? unlisten() : (stop = unlisten)))
        .catch(() => {});
    } catch {
      // Not running inside Tauri (e.g. tests): no desktop drops.
    }
    return () => {
      disposed = true;
      stop?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase.kind]);

  // R10b: files dragged from the PlexusTerm explorer are delivered by the app's own drag, which
  // dispatches its drop on the pane (`pathDrag.ts`); the release point was recorded just before.
  useEffect(() => {
    const element = pane.current;
    if (!element) return;
    const onDrop = (event: Event) => {
      const drag = (event as CustomEvent<PathDrag>).detail;
      if (!drag || !Array.isArray(drag.paths)) return;
      if (drag.origin?.kind !== "local") {
        // An SFTP session's paths are not this computer's (PRD §4, R10b).
        setFilesNotice(t("rdp.files.onlyLocal"));
        return;
      }
      void dropNow.current(
        drag.paths.map((path) => path.path),
        dropPoint.current,
      );
    };
    element.addEventListener(RDP_DROP_EVENT, onDrop);
    return () => element.removeEventListener(RDP_DROP_EVENT, onDrop);
  }, [t]);

  /** An in-app drag is over the pane: the overlay shows, without a count it does not know. */
  const onPanePointerMove = () => {
    if (globalThis.document?.body?.classList?.contains("is-dragging-path")) {
      setDragging((count) => count ?? 0);
    }
  };

  /**
   * The release of an in-app drag is recorded before the app dispatches it, so the click of R10b
   * lands where the user dropped the files (outside the picture: no click, only Ctrl+V).
   */
  const onPanePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (globalThis.document?.body?.classList?.contains("is-dragging-path")) {
      dropPoint.current = pointAt(event);
    }
    setDragging(null);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    // T27: while the connection bar shows, the pointer is the bar's.
    if (!queue.current || barOpen.current) return;
    // Clicking the desktop captures the keyboard (R9).
    keys.current?.focus({ preventScroll: true });
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // A pointer that cannot be captured still clicks.
    }
    const button = BUTTONS[event.button];
    const point = pointAt(event);
    if (point) lastPoint.current = point;
    if (button !== undefined && point) queue.current.button(button, point.x, point.y, false);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    // Input is dropped while the pane does not have the keyboard (PRD §9).
    if (!capturedNow.current || !queue.current || barOpen.current) return;
    const point = pointAt(event);
    if (!point) return;
    lastPoint.current = point;
    queue.current.move(point.x, point.y);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!queue.current || barOpen.current) return;
    const button = BUTTONS[event.button];
    const point = pointAt(event) ?? lastPoint.current;
    if (button !== undefined && point) queue.current.button(button, point.x, point.y, true);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const input = queue.current;
    if (!capturedNow.current || !input) return;
    const native = event.nativeEvent;
    // T27: Ctrl+Alt+Enter enters or leaves full screen, and never reaches the remote.
    if (isFullScreenChord(native)) {
      event.preventDefault();
      event.stopPropagation();
      fullScreen.toggle();
      return;
    }
    const action = keyAction(native);
    // What the OS reserves is left to it (Ctrl+Alt+Del, the Linux console switch).
    if (action === KEY_ACTION.OS) return;
    // Nothing else reaches PlexusTerm's shortcuts while captured.
    event.stopPropagation();
    // An input method composing keeps its keys; its text comes with compositionend.
    if (action === KEY_ACTION.IGNORE) return;
    event.preventDefault();
    if (action === KEY_ACTION.RELEASE) {
      release();
      return;
    }
    if (!locksSent.current) {
      locksSent.current = true;
      input.locks(lockStates(native));
    }
    if (action === KEY_ACTION.UNICODE) {
      input.text(native.key);
      return;
    }
    const scancode = scancodeOf(native.code);
    if (!scancode) return;
    pressed.current.set(native.code, scancode);
    for (const stroke of strokesOf(scancode)) input.press(stroke.code, stroke.extended, false, stroke.extended1);
  };

  const onKeyUp = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const input = queue.current;
    const code = event.nativeEvent.code;
    const held = pressed.current.get(code);
    if (!capturedNow.current || !input || !held) return;
    event.preventDefault();
    event.stopPropagation();
    pressed.current.delete(code);
    for (const stroke of strokesOf(held)) input.press(stroke.code, stroke.extended, true, stroke.extended1);
  };

  /** An input method's result, typed as Unicode (R9); the field is emptied for the next one. */
  const onCompositionEnd = (event: CompositionEvent<HTMLTextAreaElement>) => {
    if (capturedNow.current && event.data) queue.current?.text(event.data);
    event.currentTarget.value = "";
  };

  /** Text that arrived without a key (an emoji picker, dictation), typed as Unicode. */
  const onInput = (event: { nativeEvent: Event }) => {
    const field = keys.current;
    // While an input method composes, its text is sent once, at compositionend.
    if (!field || !capturedNow.current || (event.nativeEvent as InputEvent).isComposing) return;
    if (field.value) queue.current?.text(field.value);
    field.value = "";
  };

  /**
   * Path A broke (a `pathA` end, a decoder error): the tab connects once more without the flag, on
   * Path B, and remembers it for the rest of this tab's life (§8.1, P3). It never loops.
   */
  const fallBackToPathB = async (mine: number) => {
    if (!mounted.current || mine !== generation.current || !pathAOn.current) return;
    pathAOn.current = false;
    pathAWanted.current = false;
    rememberPathAFallback(tabKey);
    setPathBNotice(true);
    closeVideo();
    setPhase({ kind: "connecting" });
    // The same credentials: a typed password was not saved anywhere and cannot be asked again
    // without a prompt, which an automatic reconnection must not show. Taken before the wait: the
    // socket's own end may clear them meanwhile.
    const credentials = { ...attempt.current };
    // The backend session may still be open (a decoder error) or already ended (a `pathA` end):
    // the new attempt must not find it open, and Reconnect is not asked for.
    await closeRdp(id).catch(() => false);
    if (!mounted.current) return;
    void connect({ ...credentials });
  };

  /** Why Path A stopped drawing: a fallback, an error, or a notice the pane shows (§8.1). */
  const rendererFailed = (mine: number, error: CompositorError) => {
    if (!mounted.current || mine !== generation.current) return;
    if (error.kind === COMPOSITOR_ERROR.DECODER) {
      // S21: the H.264 decoder of Path A, and the fallback the tab takes because of it.
      diagWarn(DIAG_PROTOCOL.RDP, "path A's H.264 decoder failed, connecting again on path B");
      void fallBackToPathB(mine);
      return;
    }
    if (error.kind === COMPOSITOR_ERROR.PROTOCOL) {
      // A message the tab cannot read: nothing can be drawn of it, so the session ends (§9).
      diagError(DIAG_PROTOCOL.RDP, "a frame message could not be read (stage=graphics), ending the session");
      closeVideo();
      endSession();
      setPhase({ kind: "error", error: { kind: RDP_ERROR.PROTOCOL, stage: "graphics" } });
      return;
    }
    if (error.kind === COMPOSITOR_ERROR.TOO_LARGE) {
      // No fallback: Path B draws with the same graphics card's textures, so it would not fit
      // either; a smaller desktop later ends the notice on this path.
      showDrawing(false);
      showNotice({
        kind: DRAW_NOTICE.TOO_LARGE,
        width: error.width ?? 0,
        height: error.height ?? 0,
        max: error.max ?? 0,
      });
      return;
    }
    if (pathAOn.current) {
      // Path A's renderer cannot draw with WebGL (a webview whose Worker has none on an
      // OffscreenCanvas, or a Worker that fails to load): Path B draws on this thread's WebGL.
      diagWarn(DIAG_PROTOCOL.RDP, `path A's renderer failed (${error.kind}), connecting again on path B`);
      void fallBackToPathB(mine);
      return;
    }
    showNotice({ kind: DRAW_NOTICE.NO_WEBGL });
  };

  /** Paints one frame message of the attempt `mine`; frames of an older attempt are ignored. */
  const paint = (mine: number, message: ArrayBuffer) => {
    if (!mounted.current || mine !== generation.current) return;
    // R12: the session is alive and its desktop exists (the size arrives first), so an outage's
    // attempts start over: a reconnection that never got here keeps counting instead.
    if (message.byteLength > 0 && new DataView(message).getUint8(0) === FRAME_KIND.SIZE) {
      reconnectAttempts.current = 0;
    }
    // Path A: the Worker (or the compositor here) reads every kind of the wire (§8.1).
    if (pathAOn.current) {
      const renderer = pathA.current;
      if (renderer) renderer.handle(message);
      // The renderer of an attempt is made once its canvas is in place; the session's first
      // messages wait here (a bounded number: the socket's frames start after the canvas is).
      else if (pendingPathA.current.length < PENDING_PATH_A_MAX) pendingPathA.current.push(message);
      return;
    }
    if (contextLost.current) return;
    if (!painter.current) {
      const gl = canvas.current?.getContext("webgl", GL_OPTIONS) ?? null;
      if (!gl) {
        showNotice({ kind: DRAW_NOTICE.NO_WEBGL });
        return;
      }
      painter.current = new SurfaceUploader(gl);
    }
    if (painter.current.handle(message)) {
      if (message.byteLength > 0 && new DataView(message).getUint8(0) === FRAME_KIND.SIZE) {
        lastSize.current = message;
        // A size that fits ends the explanation of one that did not (R3-001).
        if (noticeNow.current?.kind === DRAW_NOTICE.TOO_LARGE) showNotice(null);
      } else {
        // R13: a picture reached the canvas (a size message carries no pixels).
        presents.current += 1;
      }
      showDrawing(true);
      return;
    }
    const failure = painter.current.failure;
    if (failure?.kind === SURFACE_FAILURE.NO_PROGRAM) {
      showNotice({ kind: DRAW_NOTICE.NO_WEBGL });
    } else if (failure?.kind === SURFACE_FAILURE.TOO_LARGE) {
      lastSize.current = null;
      showDrawing(false);
      showNotice({ kind: DRAW_NOTICE.TOO_LARGE, width: failure.width, height: failure.height, max: failure.max });
    }
  };

  /**
   * Opens the session with the given password/trust; every failure is turned into a phase.
   *
   * `automatic` is R12's own attempt: the pane keeps saying the connection was lost (nothing is
   * reset for a session the user is not starting), and the caller is told how it ended so it can
   * count the attempt and wait again.
   */
  const connect = async (options: {
    password?: string;
    storage?: PasswordStorage;
    useSaved?: boolean;
    trustedFingerprint?: string;
    trustOnce?: boolean;
    automatic?: boolean;
  }): Promise<ConnectOutcome> => {
    if (!mounted.current) return { kind: "stale" };
    generation.current += 1;
    const mine = generation.current;
    if (!options.trustedFingerprint) {
      attempt.current = {
        ...(options.password ? { password: options.password } : {}),
        ...(options.storage ? { storage: options.storage } : {}),
        ...(options.useSaved ? { useSaved: true } : {}),
      };
    }
    closeVideo();
    // §8.1: Path A only when this window decodes H.264 (probed once) and this tab has not fallen
    // back. The probe is remembered by the process, not by the tab.
    const capability = await videoCapability();
    if (!mounted.current || mine !== generation.current) return { kind: "stale" };
    const usePathA = capability.path === VIDEO_PATH.A && capability.codec !== null && !pathAFellBack(tabKey);
    pathAOn.current = usePathA;
    pathAWanted.current = usePathA;
    codec.current = capability.codec;
    // A canvas handed to the Worker cannot be handed over again, and Path B cannot take a context
    // on it: a Path A attempt, and the attempt after it, gets a canvas of its own.
    if (usePathA || canvasTransferred.current) {
      painter.current?.dispose();
      painter.current = null;
      contextLost.current = false;
      setCanvasEpoch((epoch) => epoch + 1);
    }
    canvasTransferred.current = usePathA;
    if (!options.automatic) {
      setPhase({ kind: "connecting" });
      setWaited(0);
    }
    showDrawing(false);
    lastSize.current = null;
    // A new session starts with its own picture; a window without WebGL still has none.
    showNotice(noticeNow.current?.kind === DRAW_NOTICE.NO_WEBGL ? noticeNow.current : null);
    // R8: a session that fits its window starts at the pane's size.
    const fit = fits ? measureFit() : null;
    lastFit.current = fit;
    try {
      const connected = await connectRdp({
          id,
          target,
          ...(options.useSaved && sessionId ? { sessionId } : {}),
          ...(options.password ? { password: options.password } : {}),
          ...(options.trustedFingerprint
            ? {
                trustedFingerprint: options.trustedFingerprint,
                trust: options.trustOnce ? RDP_TRUST.ONCE : RDP_TRUST.ALWAYS,
              }
            : {}),
          ...(options.storage ? { storage: options.storage } : {}),
          ...(fit ? { fit } : {}),
          // §8.1: Path A only when this window decodes H.264 (slice 11), else Path B.
          webCodecsH264: usePathA,
        });
      if (!mounted.current || mine !== generation.current) return { kind: "stale" };
      // What the attempt was made with stays until the session ends: a Path A failure reconnects
      // once without asking for the password again (§8.1), and nothing is stored.
      // The desktop and the input travel on the session's own socket (P1).
      const link = connected.video
        ? openVideo(connected.video, { onFrame: (message) => paint(mine, message), onClose: () => videoClosed(mine) })
        : null;
      if (!link) {
        // Without its socket the session can show nothing and take no input: end it (L55).
        diagError(DIAG_PROTOCOL.RDP, `session ${id} ended: no video socket`);
        endSession();
        setPhase({ kind: "error", error: { kind: RDP_ERROR.VIDEO } });
        return { kind: "failed", error: { kind: RDP_ERROR.VIDEO } };
      }
      video.current = link;
      queue.current = new InputQueue((message) => link.send(message));
      // P6: the session is told at once whether the pane is on screen (a restored tab may not be).
      intersecting.current = true;
      const pageHidden = typeof document !== "undefined" && document.hidden === true;
      paneVisible.current = active;
      link.send(visibilityMessage(active, pageHidden));
      setPhase({
        kind: "connected",
        ...(connected.storageWarning ? { warning: connected.storageWarning } : {}),
      });
      return { kind: "connected" };
    } catch (err) {
      if (!mounted.current || mine !== generation.current) return { kind: "stale" };
      const error = rdpErrorOf(err);
      if (!error) {
        // No typed error: whatever it was, it is not something R12 could retry.
        diagError(DIAG_PROTOCOL.RDP, `session ${id} to ${logAddress} ended without a typed error`);
        setPhase({ kind: "closed" });
        return { kind: "ended" };
      }
      // A cancelled attempt is the user's own doing, not a failure worth a log line (S21).
      if (isRdpError(err, RDP_ERROR.CANCELLED)) {
        setPhase({ kind: "cancelled" });
        return { kind: "cancelled" };
      }
      // A prompt the user answers (a password, a certificate) is part of connecting, not a failure.
      if (error.kind === RDP_ERROR.PASSWORD_REQUIRED || error.kind === RDP_ERROR.UNKNOWN_HOST) {
        // Nothing to log: the pane is asking.
      } else if (error.kind === RDP_ERROR.AUTH_FAILED) {
        diagWarn(DIAG_PROTOCOL.RDP, `the server rejected the login (${errorFacts(DIAG_PROTOCOL.RDP, error)})`);
      } else {
        diagConnectFailure(DIAG_PROTOCOL.RDP, logAddress, error);
      }
      if (error.kind === RDP_ERROR.PROTOCOL && error.stage === "pathA" && pathAOn.current) {
        // Path A could not even start here: the tab tries Path B (§8.1).
        void fallBackToPathB(mine);
        return { kind: "failed", error };
      }
      if (error.kind === RDP_ERROR.UNKNOWN_HOST && error.fingerprint && error.certificate) {
        setPhase({ kind: "trust", fingerprint: error.fingerprint, certificate: error.certificate });
        return { kind: "prompt" };
      }
      if (error.kind === RDP_ERROR.PASSWORD_REQUIRED && target.username) {
        // A saved password could not be used: ask for one, like a first login.
        setPhase({ kind: "password", rejected: false });
        return { kind: "prompt" };
      }
      if (error.kind === RDP_ERROR.AUTH_FAILED && target.username) {
        // R6c: the prompt reopens with the sentence above it; nothing was stored.
        attempts.current += 1;
        if (attempts.current >= MAX_PASSWORD_ATTEMPTS) {
          setPhase({ kind: "failed" });
          return { kind: "prompt" };
        }
        setPhase({ kind: "password", rejected: true });
        return { kind: "prompt" };
      }
      setPhase({ kind: "error", error });
      return { kind: "failed", error };
    }
  };

  /** The first attempt of the tab: the saved password when there is one, else the prompt. */
  const begin = async () => {    // The session the pane ended is still being closed: a new one would find it open (R4-002).
    if (closingNow.current > 0) return;
    // A new sequence asks up to three times again (R6c): Reconnect after "Login failed." is not
    // the fourth rejection of the old one. The user starting over also clears R12's count.
    attempts.current = 0;
    reconnectAttempts.current = 0;
    const saved = sessionId && target.username ? await secretExists(sessionId) : false;
    if (!mounted.current) return;
    setHadSecret(saved);
    if (saved) {
      void connect({ useSaved: true });
      return;
    }
    if (target.username) {
      setPhase({ kind: "password", rejected: false });
      return;
    }
    // No user name: NLA cannot run, and only a session allowing TLS without it connects.
    void connect({});
  };

  /**
   * S19b: the session was opened before OpenH264 was installed, so it never advertised AVC. The
   * reconnect uses the credentials it was connected with (as R12's attempts do), so nothing is
   * asked again and the new session can use H.264.
   */
  const reconnectWithOpenH264 = () => {
    if (closingNow.current > 0) return;
    const credentials = { ...attempt.current };
    void connect({ ...credentials });
  };

  /**
   * R12: one automatic attempt, with the credentials the session was connected with (a typed
   * password is kept in memory for exactly this: an automatic reconnection cannot ask).
   */
  const reconnectOnce = async (attemptsMade: number) => {
    const lost = phaseNow.current;
    if (!mounted.current || lost.kind !== "lost") return;
    setPhase({ kind: "lost", error: lost.error, attempt: attemptsMade, trying: true });
    const credentials = { ...attempt.current };
    const outcome = await connect({ ...credentials, automatic: true });
    if (!mounted.current || outcome.kind === "stale" || outcome.kind === "connected") return;
    if (outcome.kind === "failed" && isNetworkLoss(outcome.error)) {
      const made = attemptsMade + 1;
      reconnectAttempts.current = made;
      if (made >= RDP_RECONNECT_MAX_ATTEMPTS) {
        // Out of attempts: the pane says why the host cannot be reached, with Reconnect.
        diagError(
          DIAG_PROTOCOL.RDP,
          `reconnection to ${logAddress} gave up after ${RDP_RECONNECT_MAX_ATTEMPTS} attempts (${errorFacts(DIAG_PROTOCOL.RDP, outcome.error)})`,
        );
        setPhase({ kind: "error", error: outcome.error });
        return;
      }
      diagWarn(
        DIAG_PROTOCOL.RDP,
        `reconnection attempt ${made} to ${logAddress} failed (${errorFacts(DIAG_PROTOCOL.RDP, outcome.error)})`,
      );
      setPhase({ kind: "lost", error: outcome.error, attempt: made, trying: false });
    }
    // Everything else set its own phase (a prompt, a certificate, a refusal): the retries stop.
  };
  /** What the pane's own interval and the countdown timer call, always the latest render's. */
  const reconnectNowRef = useRef(reconnectOnce);
  reconnectNowRef.current = reconnectOnce;

  /**
   * R12: the wait before the next automatic attempt. A lost session arms one timer; a connected
   * one, a prompt, an error or Cancel clears it.
   */
  const lostKey = phase.kind === "lost" ? `lost:${phase.attempt}:${phase.trying ? "trying" : "waiting"}` : phase.kind;
  useEffect(() => {
    if (phase.kind !== "lost" || phase.trying) return;
    const attempts = phase.attempt;
    const timer = setTimeout(() => void reconnectNowRef.current(attempts), reconnectDelayMs(attempts));
    return () => clearTimeout(timer);
    // A new attempt or a new state re-arms the timer; the values are read from the phase above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lostKey]);

  /** R12's "Reconnect now": the next attempt at once, without waiting for the countdown. */
  const reconnectNow = () => {
    const lost = phaseNow.current;
    if (lost.kind !== "lost" || lost.trying) return;
    void reconnectOnce(lost.attempt);
  };

  /** R12's "Cancel": the retries stop; the remote session is probably still signed in. */
  const cancelReconnect = () => {
    // Whatever is still connecting belongs to the cancelled attempt: its result is ignored.
    generation.current += 1;
    closeVideo();
    void closeRdp(id);
    setPhase({ kind: "lostCancelled" });
  };

  // Restored tabs connect lazily: only when the tab is first shown (R4).
  useEffect(() => {
    if (!active || started.current) return;
    started.current = true;
    void begin();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // The session ended by itself after connecting (the server closed it, or it failed).
  useEffect(() => {
    let stop: (() => void) | undefined;
    let disposed = false;
    listenHere(RDP_SESSION_EVENT, ({ payload }) => {
      const end = rdpSessionEndOf(payload);
      if (!end || end.id !== id || !mounted.current) return;
      // S21: a session that ended in a failure, or whose socket went away, says so in the log with
      // its id and its codes (a Path A end reconnects, and is logged here too).
      if (end.kind === RDP_SESSION_END.FAILED && end.error) diagSessionFailure(DIAG_PROTOCOL.RDP, id, end.error);
      else if (end.kind === RDP_SESSION_END.VIDEO_CLOSED) diagWarn(DIAG_PROTOCOL.RDP, `session ${id} ended: its video socket closed`);
      if (
        end.kind === RDP_SESSION_END.FAILED &&
        end.error?.kind === RDP_ERROR.PROTOCOL &&
        end.error.stage === "pathA" &&
        pathAOn.current
      ) {
        // The session ended on Path A: the tab reconnects once on Path B (§8.1).
        void fallBackToPathB(generation.current);
        return;
      }
      // R12: a connection the network took away is retried by itself, with the credentials it was
      // connected with. The socket is gone with it.
      const lost = end.error;
      if (end.kind === RDP_SESSION_END.FAILED && lost && isNetworkLoss(lost)) {
        closeVideo();
        // A recovery that never drew has not reached the desktop: its attempts keep counting.
        setPhase({ kind: "lost", error: lost, attempt: reconnectAttempts.current, trying: false });
        return;
      }
      attempt.current = {};
      // The socket closing says less than the session's own end (signed out, failed…), which may
      // come after it and replaces it; `videoClosed` never replaces an end already shown (R3-001).
      if (end.kind === RDP_SESSION_END.VIDEO_CLOSED && !video.current) return;
      closeVideo();
      if (end.kind === RDP_SESSION_END.FAILED && end.error) setPhase({ kind: "error", error: end.error });
      else if (end.kind === RDP_SESSION_END.SIGNED_OUT) setPhase({ kind: "signedOut" });
      else if (end.kind === RDP_SESSION_END.DISCONNECTED) setPhase({ kind: "disconnected" });
      else if (end.kind === RDP_SESSION_END.SIGN_OUT_REFUSED) setPhase({ kind: "signOutRefused" });
      else if (end.kind === RDP_SESSION_END.VIDEO_CLOSED) setPhase({ kind: "videoClosed" });
      else setPhase({ kind: "closed" });
    })
      .then((unlisten) => (disposed ? unlisten() : (stop = unlisten)))
      .catch(() => {});
    return () => {
      disposed = true;
      stop?.();
    };
  }, [id]);

  // The tab's icon and its menu's Sign out and Disconnect follow the connection (R14a).
  /** R14a: a reconnecting tab spins, with the attempt number in its tooltip (R12). */
  const tabState: RdpTabStatus["state"] = phase.kind === "lost" ? "reconnecting" : tabStateOf(phase.kind);
  /** A stable key: the tab is told when the state changes, not on every render. */
  const tabStateKey = phase.kind === "lost" ? `reconnecting:${phase.attempt + 1}` : tabState;
  useEffect(() => {
    onStateChange?.(
      phase.kind === "lost"
        ? { state: "reconnecting", attempt: phase.attempt + 1 }
        : { state: tabStateOf(phase.kind) },
    );
    // Reported when the state changes, not when the parent passes a new callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabStateKey]);

  // "Waiting for the host… N s (Esc cancels)" after 3 s (R14a).
  useEffect(() => {
    if (phase.kind !== "connecting") return;
    const startedAt = Date.now();
    const timer = setInterval(() => setWaited(Math.floor((Date.now() - startedAt) / 1000)), 500);
    return () => clearInterval(timer);
  }, [phase.kind]);

  const cancel = () => {
    // Whatever is still being connected belongs to the cancelled attempt: its result is ignored.
    generation.current += 1;
    closeVideo();
    void closeRdp(id);
    attempt.current = {};
    setPhase({ kind: "cancelled" });
  };

  // Escape cancels a connection that is still being made (R14a).
  useEffect(() => {
    if (phase.kind !== "connecting" && phase.kind !== "trust") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase.kind]);

  const address = rdpAddress(target);
  /** `host:port`, the address the pin is stored under: what the trust prompt names (R6a). */
  const hostAddress = rdpAddress({ host: target.host, port: target.port }, true);
  const endpoint = sessionId
    ? { id: sessionId, username: target.username ?? "", host: target.host, port: target.port }
    : null;

  const state =
    phase.kind === "connected"
      ? "connected"
      : phase.kind === "error" || phase.kind === "failed"
        ? "error"
        : phase.kind === "lost"
          ? "lost"
          : phase.kind === "closed" ||
              phase.kind === "cancelled" ||
              phase.kind === "lostCancelled" ||
              phase.kind === "signedOut" ||
              phase.kind === "disconnected" ||
              phase.kind === "signOutRefused" ||
              phase.kind === "videoClosed"
            ? "closed"
            : "connecting";

  /** The desktop replaces the pane's text once the session paints. */
  const showDesktop = phase.kind === "connected" && drawing;
  /** R10a–R10c: the transfer the toast shows, while it has something to say. */
  const transfer = files?.transfer ?? null;
  /**
   * A finished transfer's toast is dismissible (L71): a failure or a cancel stays until it is
   * dismissed, and the next transfer shows again.
   */
  const transferKey = !transfer
    ? null
    : `${transfer.direction}:${transfer.files}:${transfer.bytes}:${transfer.cancelled ? "cancelled" : ""}:${transfer.failed ?? ""}`;
  const transferFinished = transfer !== null && (transfer.cancelled || transfer.failed !== null);
  const transferDismissed = transferFinished && dismissedTransfer === transferKey;
  // L71 (S18): a dismissal silences only the transfer it was for. Once a new attempt starts (a
  // running transfer, or none), the next failure is news again even when it is identical.
  useEffect(() => {
    if (!transferFinished) setDismissedTransfer(null);
  }, [transferFinished]);
  // A transfer that finished well closes its toast; one that failed or was cancelled stays until
  // it is dismissed (L71), and the pane stops offering Cancel for it.
  const showTransfer = transfer !== null && transferActive(transfer) && !transferDismissed;
  const transferText = !transfer
    ? ""
    : transfer.failed
      ? t("rdp.files.failed", { reason: transferFailureText(transfer.failed) })
      : transfer.cancelled
        ? t("rdp.files.cancelled")
        : t(transfer.direction === "download" ? "rdp.files.download" : "rdp.files.offer", {
            done: transfer.filesDone,
            files: transfer.files,
            sent: formatBytes(transfer.bytesDone),
            total: formatBytes(transfer.bytes),
          });

  /** R13: what the status HUD shows, when the tab has it on. */
  const hudValues: RdpHudValues = {
    state: phase.kind === "lost" ? "reconnecting" : tabState,
    attempt: phase.kind === "lost" ? phase.attempt + 1 : undefined,
    path: pathAOn.current ? HUD_PATH.A : HUD_PATH.B,
    capabilityVersion: hudStats?.capabilityVersion ?? null,
    codec: hudStats?.codec ?? null,
    fps: hudFps,
    // Path A decodes in the tab (this thread's compositor, or its Worker); Path B in Rust.
    decodeMs:
      (pathAOn.current ? (hudDecodeMs ?? hudStats?.decodeMs) : hudStats?.decodeMs) ?? null,
    roundTripMs: hudStats?.roundTripMs ?? null,
    decoding: hudDecoding,
  };

  return (
    <div
      ref={pane}
      className={`${showDesktop ? "rdp-pane rdp-pane--desktop" : "rdp-pane"}${fullScreen.on ? " rdp-pane--fullscreen" : ""}`}
      hidden={!active}
      role="status"
      aria-live="polite"
      data-rdp-state={state}
      data-rdp-drop={phase.kind === "connected" ? tabKey : undefined}
      onPointerMove={onPanePointerMove}
      onPointerUp={onPanePointerUp}
      aria-label={t("rdp.view.label", { address })}
    >
      <canvas
        key={canvasEpoch}
        ref={canvas}
        className="rdp-pane__desktop"
        hidden={!showDesktop}
        aria-label={t("rdp.view.desktop")}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        // The focus stays on the keyboard field: a click must not move it to the page.
        onMouseDown={(event) => event.preventDefault()}
        onContextMenu={(event) => event.preventDefault()}
      />
      {phase.kind === "connected" && (
        <textarea
          ref={keys}
          className="rdp-pane__keys"
          aria-label={t("rdp.view.keyboard")}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          onFocus={capture}
          onBlur={() => release(false)}
          onKeyDown={onKeyDown}
          onKeyUp={onKeyUp}
          onCompositionEnd={onCompositionEnd}
          onInput={onInput}
        />
      )}
      {captured &&
        (badge ? (
          <p className="rdp-pane__badge">{t("rdp.view.captured")}</p>
        ) : (
          <span className="rdp-pane__lock" role="img" aria-label={t("rdp.view.capturedShort")} title={t("rdp.view.captured")}>
            <Lock size={12} aria-hidden="true" />
          </span>
        ))}
      {/* Slice 14: the embedded client is no longer a preview (S16), so it carries no label. */}
      {!showDesktop && (
        <>
          <Monitor size={32} aria-hidden="true" />
          <p className="rdp-pane__address" dir="auto">
            {address}
          </p>
        </>
      )}
      {phase.kind === "lost" && (
        <div className="rdp-pane__lost" role="status">
          <p className="rdp-pane__lost-title">
            <CircleAlert size={14} aria-hidden="true" /> {t("rdp.view.lost")}
          </p>
          <p className="muted rdp-pane__lost-when">
            <Loader2 size={14} className="rdp-pane__spinner" aria-hidden="true" />{" "}
            {phase.trying
              ? t("rdp.view.lostTrying", { attempt: phase.attempt + 1, max: RDP_RECONNECT_MAX_ATTEMPTS })
              : t("rdp.view.lostWaiting", {
                  seconds: Math.max(1, Math.ceil(reconnectDelayMs(phase.attempt) / 1000)),
                  attempt: phase.attempt + 1,
                  max: RDP_RECONNECT_MAX_ATTEMPTS,
                })}
          </p>
          <div className="rdp-pane__actions">
            <button type="button" className="btn" disabled={phase.trying} onClick={reconnectNow}>
              {t("rdp.view.lostNow")}
            </button>
            <button type="button" className="btn" onClick={cancelReconnect}>
              {t("rdp.view.lostCancel")}
            </button>
          </div>
        </div>
      )}
      {phase.kind === "lostCancelled" && (
        <>
          <p className="muted rdp-pane__state">{t("rdp.view.lostCancelled")}</p>
          <div className="rdp-pane__actions">
            <button type="button" className="btn" disabled={closing} onClick={() => void begin()}>
              {t("rdp.view.reconnect")}
            </button>
          </div>
        </>
      )}
      {phase.kind === "connecting" && (
        <p className="muted rdp-pane__state">
          <Loader2 size={14} className="rdp-pane__spinner" aria-hidden="true" />
          {waited * 1000 >= RDP_WAITING_AFTER_MS
            ? t("rdp.view.waiting", { seconds: waited })
            : t("rdp.view.connecting")}
        </p>
      )}
      {phase.kind === "connected" && (
        <>
          {!showDesktop && (
            <p className="muted rdp-pane__state">
              <CircleCheck size={14} aria-hidden="true" /> {t("rdp.view.connected")}
            </p>
          )}
          {notice?.kind === DRAW_NOTICE.NO_WEBGL && <p className="form-error rdp-pane__state">{t("rdp.view.noWebgl")}</p>}
          {notice?.kind === DRAW_NOTICE.TOO_LARGE && (
            <p className="form-error rdp-pane__state">
              {t("rdp.view.tooLarge", { width: notice.width, height: notice.height, max: notice.max })}
            </p>
          )}
          {notice?.kind === DRAW_NOTICE.CONTEXT_LOST && (
            <p className="form-error rdp-pane__notice">{t("rdp.view.contextLost")}</p>
          )}
          {phase.warning && <p className="form-error rdp-pane__notice">{phase.warning}</p>}
          {pathBNotice && <p className="form-error rdp-pane__notice">{t("rdp.view.pathB")}</p>}
          {/* S19b: the offer of Cisco's OpenH264, which never downloads anything by itself. */}
          {openH264 && (
            <div className="rdp-pane__notice rdp-openh264-offer" role="status" data-rdp-openh264-offer="">
              <p className="rdp-openh264-offer__text">
                {openH264.installed
                  ? t("rdp.openH264.bannerReady", { version: openH264.version })
                  : t("rdp.openH264.banner")}
              </p>
              <div className="rdp-pane__actions">
                {openH264.installed ? (
                  <button type="button" className="btn" disabled={closing} onClick={reconnectWithOpenH264}>
                    {t("rdp.view.reconnect")}
                  </button>
                ) : (
                  <button type="button" className="btn" onClick={() => setOpenH264Prompt(true)}>
                    {t("rdp.openH264.bannerEnable")}
                  </button>
                )}
                <button
                  type="button"
                  className="btn"
                  // Once installed the offer is over: hiding the reconnect hint is not a preference
                  // about downloading, so nothing is remembered.
                  onClick={openH264.installed ? () => setOpenH264(null) : dismissOpenH264Offer}
                >
                  {t("rdp.openH264.bannerLater")}
                </button>
              </div>
            </div>
          )}
        </>
      )}
      {phase.kind === "error" && (
        <>
          <p className="form-error rdp-pane__state">
            <CircleAlert size={14} aria-hidden="true" /> {rdpErrorText(phase.error)}
          </p>
          <div className="rdp-pane__actions">
            <button type="button" className="btn" disabled={closing} onClick={() => void begin()}>
              {t("rdp.view.reconnect")}
            </button>
            {phase.error.kind === RDP_ERROR.CERTIFICATE_CHANGED && onOpenSettings && (
              <button type="button" className="btn" onClick={onOpenSettings}>
                {t("rdp.knownHosts.title")}
              </button>
            )}
            {phase.error.kind === RDP_ERROR.ACCOUNT_UNAVAILABLE && onOpenNative && (
              <button type="button" className="btn" onClick={onOpenNative}>
                {t("rdp.native.open")}
              </button>
            )}
          </div>
        </>
      )}
      {phase.kind === "failed" && (
        <>
          <p className="form-error rdp-pane__state">
            <CircleAlert size={14} aria-hidden="true" /> {t("rdp.error.loginFailed")}
          </p>
          <div className="rdp-pane__actions">
            <button type="button" className="btn" disabled={closing} onClick={() => void begin()}>
              {t("rdp.view.reconnect")}
            </button>
            {onOpenNative && (
              <button type="button" className="btn" onClick={onOpenNative}>
                {t("rdp.native.open")}
              </button>
            )}
          </div>
        </>
      )}
      {(phase.kind === "closed" ||
        phase.kind === "cancelled" ||
        phase.kind === "signedOut" ||
        phase.kind === "disconnected" ||
        phase.kind === "signOutRefused" ||
        phase.kind === "videoClosed") && (
        <>
          <p className="muted rdp-pane__state">
            {phase.kind === "closed"
              ? t("rdp.view.closed")
              : phase.kind === "signedOut"
                ? t("rdp.view.signedOut")
                : phase.kind === "disconnected"
                  ? t("rdp.view.disconnected")
                  : phase.kind === "signOutRefused"
                    ? t("rdp.view.signOutRefused")
                    : phase.kind === "videoClosed"
                      ? t("rdp.view.videoClosed")
                      : t("rdp.error.cancelled")}
          </p>
          <div className="rdp-pane__actions">
            <button type="button" className="btn" disabled={closing} onClick={() => void begin()}>
              {t("rdp.view.reconnect")}
            </button>
          </div>
        </>
      )}
      {phase.kind === "password" && (
        <PasswordPrompt
          label={address}
          {...(phase.rejected ? { error: t("rdp.error.authFailed") } : {})}
          remember={endpoint && target.username ? { initial: hadSecret } : undefined}
          onSubmit={(password, remember) => {
            setHadSecret(remember === true);
            void connect({
              password,
              ...(endpoint ? { storage: storageFor(endpoint, remember, hadSecret) } : {}),
            });
          }}
          onCancel={cancel}
        />
      )}
      {phase.kind === "trust" && (
        <RdpTrustPrompt
          address={hostAddress}
          certificate={phase.certificate}
          fingerprint={phase.fingerprint}
          onTrust={() => void connect({ ...attempt.current, trustedFingerprint: phase.fingerprint })}
          onOnce={() =>
            void connect({ ...attempt.current, trustedFingerprint: phase.fingerprint, trustOnce: true })
          }
          onCancel={cancel}
        />
      )}
      {/* R10b: the overlay that counts what a drop would copy, or says why it cannot. */}
      {dragging !== null && phase.kind === "connected" && (
        <p className="rdp-pane__drop" role="status">
          {clipboardOff
            ? t("rdp.files.clipboardOff")
            : dragging > 0
              ? t("rdp.files.dropCount", { count: dragging })
              : t("rdp.files.drop")}
        </p>
      )}
      {/* R10a–R10c: the transfer's progress and its Cancel. */}
      {showTransfer && transfer && (
        <div className="rdp-files" role="status">
          <span>{transferText}</span>
          {!transfer.cancelled && !transfer.failed && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                void cancelFileTransfer(id).catch(() => false);
              }}
            >
              {t("rdp.files.cancel")}
            </button>
          )}
          {/* A failure or a cancel stays until the user dismisses it (L71). */}
          {(transfer.cancelled || transfer.failed) && (
            <button type="button" className="btn rdp-files__dismiss" onClick={() => setDismissedTransfer(transferKey)}>
              {t("rdp.files.dismiss")}
            </button>
          )}
        </div>
      )}
      {filesNotice && (
        <p className="form-error rdp-pane__notice" role="status">
          {filesNotice}
        </p>
      )}
      {/* R13: the status HUD, while the tab has it on. */}
      {hud && <RdpStatusHud values={hudValues} />}
      {/* T27: full screen, from the pane's button; in it, the connection bar at the top edge. */}
      {showDesktop && !fullScreen.on && <RemoteFullScreenButton onClick={() => fullScreen.set(true)} />}
      {fullScreen.on && (
        <RemoteFullScreenBar
          label={address}
          onExit={() => fullScreen.set(false)}
          onDisconnect={() => {
            fullScreen.set(false);
            // As the tab menu's Disconnect (R14a): the remote session stays signed in.
            void disconnectRdp(id).catch(() => {});
          }}
          onCtrlAltDel={() => void sendCtrlAltDel()}
          onOpenChange={(open) => {
            barOpen.current = open;
          }}
        />
      )}
      {/* S19b: the explicit Cisco consent, over the pane it was opened from. */}
      {openH264Prompt && openH264 && (
        <RdpOpenH264Prompt status={openH264} onInstalled={installOpenH264} onDismiss={dismissOpenH264Offer} />
      )}
    </div>
  );
}
