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
import { RdpTrustPrompt } from "./RdpTrustPrompt";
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
import { CTRL_ALT_DEL, scancodeOf, strokesOf, type Scancode } from "./scancodes";
import { FRAME_KIND, SURFACE_FAILURE, SurfaceUploader, type TooLargeFailure } from "./surfaceUploader";
import { COMPOSITOR_ERROR, type CompositorError } from "./pathACompositor";
import { createPathARenderer, type DesktopRenderer } from "./pathARenderer";
import { pathAFellBack, rememberPathAFallback, videoCapability, VIDEO_PATH } from "./videoPath";
import {
  closeRdp,
  connectRdp,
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
  | { kind: "videoClosed" };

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
}: RdpViewProps) {
  const t = useT();
  const id = rdpSessionId(tabKey);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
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
  /** Whether the session shares its clipboard: without it a drop is refused (R10b). */
  const clipboardOff = target.clipboard === false;
  const fits = target.resolution === "fit";

  const showDrawing = (value: boolean) => {
    if (drawingNow.current === value) return;
    drawingNow.current = value;
    setDrawing(value);
  };
  const showNotice = (next: DrawNotice | null) => {
    if (sameNotice(noticeNow.current, next)) return;
    noticeNow.current = next;
    setNotice(next);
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

  // The tab menu and the palette reach this pane's keyboard by its session id (R3b, R9).
  useEffect(
    () =>
      registerRdpPane(id, {
        sendCtrlAltDel: () => {
          const input = queue.current;
          if (!input) return false;
          for (const stroke of CTRL_ALT_DEL) input.press(stroke.code, stroke.extended, false);
          for (const stroke of [...CTRL_ALT_DEL].reverse()) input.press(stroke.code, stroke.extended, true);
          return true;
        },
      }),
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
      // A desktop too large to draw stays explained: nothing was drawn to lose (R3-003).
      if (mounted.current && noticeNow.current?.kind !== DRAW_NOTICE.TOO_LARGE) {
        showNotice({ kind: DRAW_NOTICE.CONTEXT_LOST });
      }
    };
    const onRestored = () => {
      if (pathAOn.current) return;
      contextLost.current = false;
      const gl = element.getContext("webgl", GL_OPTIONS);
      if (!gl || !mounted.current) return;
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
      if (!capturedNow.current || !queue.current) return;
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
        setFilesNotice(t("rdp.files.pasteFailed"));
        return;
      }
      pasteDroppedFiles(input, point);
    } catch (err) {
      if (!mounted.current) return;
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
    if (!queue.current) return;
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
    if (!capturedNow.current || !queue.current) return;
    const point = pointAt(event);
    if (!point) return;
    lastPoint.current = point;
    queue.current.move(point.x, point.y);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!queue.current) return;
    const button = BUTTONS[event.button];
    const point = pointAt(event) ?? lastPoint.current;
    if (button !== undefined && point) queue.current.button(button, point.x, point.y, true);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const input = queue.current;
    if (!capturedNow.current || !input) return;
    const native = event.nativeEvent;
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
      void fallBackToPathB(mine);
      return;
    }
    if (error.kind === COMPOSITOR_ERROR.PROTOCOL) {
      // A message the tab cannot read: nothing can be drawn of it, so the session ends (§9).
      closeVideo();
      endSession();
      setPhase({ kind: "error", error: { kind: RDP_ERROR.PROTOCOL, stage: "graphics" } });
      return;
    }
    if (error.kind === COMPOSITOR_ERROR.TOO_LARGE) {
      showDrawing(false);
      showNotice({
        kind: DRAW_NOTICE.TOO_LARGE,
        width: error.width ?? 0,
        height: error.height ?? 0,
        max: error.max ?? 0,
      });
      return;
    }
    showNotice({ kind: DRAW_NOTICE.NO_WEBGL });
  };

  /** Paints one frame message of the attempt `mine`; frames of an older attempt are ignored. */
  const paint = (mine: number, message: ArrayBuffer) => {
    if (!mounted.current || mine !== generation.current) return;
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

  /** Opens the session with the given password/trust; every failure is turned into a phase. */
  const connect = async (options: {
    password?: string;
    storage?: PasswordStorage;
    useSaved?: boolean;
    trustedFingerprint?: string;
    trustOnce?: boolean;
  }) => {
    if (!mounted.current) return;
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
    if (!mounted.current || mine !== generation.current) return;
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
    setPhase({ kind: "connecting" });
    setWaited(0);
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
      if (!mounted.current || mine !== generation.current) return;
      // What the attempt was made with stays until the session ends: a Path A failure reconnects
      // once without asking for the password again (§8.1), and nothing is stored.
      // The desktop and the input travel on the session's own socket (P1).
      const link = connected.video
        ? openVideo(connected.video, { onFrame: (message) => paint(mine, message), onClose: () => videoClosed(mine) })
        : null;
      if (!link) {
        // Without its socket the session can show nothing and take no input: end it (L55).
        endSession();
        setPhase({ kind: "error", error: { kind: RDP_ERROR.VIDEO } });
        return;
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
    } catch (err) {
      if (!mounted.current || mine !== generation.current) return;
      const error = rdpErrorOf(err);
      if (!error) {
        setPhase({ kind: "closed" });
        return;
      }
      if (isRdpError(err, RDP_ERROR.CANCELLED)) {
        setPhase({ kind: "cancelled" });
        return;
      }
      if (error.kind === RDP_ERROR.PROTOCOL && error.stage === "pathA" && pathAOn.current) {
        // Path A could not even start here: the tab tries Path B (§8.1).
        void fallBackToPathB(mine);
        return;
      }
      if (error.kind === RDP_ERROR.UNKNOWN_HOST && error.fingerprint && error.certificate) {
        setPhase({ kind: "trust", fingerprint: error.fingerprint, certificate: error.certificate });
        return;
      }
      if (error.kind === RDP_ERROR.PASSWORD_REQUIRED && target.username) {
        // A saved password could not be used: ask for one, like a first login.
        setPhase({ kind: "password", rejected: false });
        return;
      }
      if (error.kind === RDP_ERROR.AUTH_FAILED && target.username) {
        // R6c: the prompt reopens with the sentence above it; nothing was stored.
        attempts.current += 1;
        if (attempts.current >= MAX_PASSWORD_ATTEMPTS) {
          setPhase({ kind: "failed" });
          return;
        }
        setPhase({ kind: "password", rejected: true });
        return;
      }
      setPhase({ kind: "error", error });
    }
  };

  /** The first attempt of the tab: the saved password when there is one, else the prompt. */
  const begin = async () => {
    // The session the pane ended is still being closed: a new one would find it open (R4-002).
    if (closingNow.current > 0) return;
    // A new sequence asks up to three times again (R6c): Reconnect after "Login failed." is not
    // the fourth rejection of the old one.
    attempts.current = 0;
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
  const tabState = tabStateOf(phase.kind);
  useEffect(() => {
    onStateChange?.({ state: tabState });
    // Reported when the state changes, not when the parent passes a new callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabState]);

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
        : phase.kind === "closed" ||
            phase.kind === "cancelled" ||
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
  const showTransfer = transfer !== null && (transferActive(transfer) || transfer.cancelled || transfer.failed !== null);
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

  return (
    <div
      ref={pane}
      className={showDesktop ? "rdp-pane rdp-pane--desktop" : "rdp-pane"}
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
      {/* The embedded client is a preview from slice 9 until slice 14 (reconnection and the HUD):
          the label stays while the desktop is drawn, as a corner chip that takes no input. */}
      {showDesktop && (
        <span className="rdp-pane__preview rdp-pane__preview--corner" title={t("rdp.view.previewDetail")}>
          {t("rdp.view.preview")}
        </span>
      )}
      {!showDesktop && (
        <>
          <Monitor size={32} aria-hidden="true" />
          <p className="rdp-pane__address" dir="auto">
            {address}
          </p>
          <span className="rdp-pane__preview" title={t("rdp.view.previewDetail")}>
            {t("rdp.view.preview")}
          </span>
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
        </div>
      )}
      {filesNotice && (
        <p className="form-error rdp-pane__notice" role="status">
          {filesNotice}
        </p>
      )}
    </div>
  );
}
