import { useEffect, useRef, useState } from "react";
import type { CompositionEvent, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { CircleAlert, CircleCheck, Eye, Loader2, Lock, Monitor } from "lucide-react";
import { useT } from "../../i18n/i18n";
import { vncAddress, type PasswordStorage, type VncTarget } from "../sessions/types";
import { PasswordPrompt } from "../sessions/PasswordPrompt";
import { storageFor } from "../sessions/passwordFlow";
import { secretExists } from "../sessions/secrets";
import { listenHere } from "../windows/currentWindow";
import { openVideo, type VideoLink } from "../rdp/frameTransport";
import { visibilityMessage } from "../rdp/sessionControl";
import { InputQueue, MOUSE_BUTTON, type MouseButton } from "../rdp/inputQueue";
import { fitSize, KEY_ACTION, lockStates, toDesktop, WheelAccumulator } from "../rdp/keyboardCapture";
import { scancodeOf, strokesOf, type Scancode } from "../rdp/scancodes";
import { DIAG_PROTOCOL, diagConnectFailure, diagError, diagSessionFailure, diagWarn, errorFacts } from "../rdp/remoteDiag";
import { FRAME_KIND, MAX_SURFACE_SIDE, parseFrame } from "../rdp/surfaceUploader";
import type { RdpTabStatus } from "../rdp/rdpSession";
import {
  closeVnc,
  connectVnc,
  forgetVncHost,
  isVncError,
  trustVncHost,
  VNC_ERROR,
  VNC_MAX_PASSWORD_ATTEMPTS,
  VNC_SESSION_END,
  VNC_SESSION_EVENT,
  VNC_WAITING_AFTER_MS,
  vncErrorOf,
  vncErrorText,
  vncSessionEndOf,
  vncSessionId,
  type VncCertificateInfo,
  type VncError,
} from "./vncSession";
import { VncCertificateChangedPrompt, VncDowngradePrompt, VncTrustPrompt } from "./VncTrustPrompt";
import {
  CURSOR_VIEW,
  cssCursor,
  cursorDataUrl,
  cursorView,
  drawCursor,
  KIND_CURSOR,
  layerOffset,
  parseCursor,
  type CursorShape,
} from "./vncCursor";
import {
  ALTGR_MODIFIERS,
  registerVncPane,
  SEND_RESULT,
  sendKeysEvents,
  vncKeyAction,
} from "./vncKeys";
import { isVncNetworkLoss, vncReconnectDelayMs, VNC_RECONNECT_MAX_ATTEMPTS } from "./vncReconnect";
import { resizeMessage, VNC_RESIZE_DEBOUNCE_MS, vncResizesRemotely } from "./vncScaling";
import {
  sameVncStats,
  setVncQuality,
  VNC_HUD_POLL_MS,
  vncQualityFromSaved,
  vncSessionStats,
  type VncQualityChoice,
  type VncSessionStats,
} from "./vncStats";
import { VncStatusHud, type VncHudValues } from "./VncStatusHud";
import type { VncScaling } from "./vncTarget";

/** Where a tab's embedded VNC session is. */
type Phase =
  | { kind: "idle" }
  | { kind: "password"; rejected?: VncError }
  | { kind: "connecting" }
  | { kind: "connected"; warning?: string }
  /** R6a: the host has no pin yet; the prompt shows the certificate before anything is trusted. */
  | { kind: "trust"; fingerprint: string; certificate: VncCertificateInfo }
  /** R6b: the pinned key changed; nothing is overwritten until the user forgets the old one. */
  | { kind: "changed"; expected: string; received: string }
  /** R5: a host with a pin stopped offering encryption. */
  | { kind: "downgrade" }
  | { kind: "error"; error: VncError }
  /** Three rejected passwords (R6): the tab stops asking. */
  | { kind: "failed" }
  | { kind: "cancelled" }
  /** The server closed the session. */
  | { kind: "closed" }
  /** The tab menu's Disconnect (R14). */
  | { kind: "disconnected" }
  /** The video socket closed while connected: the backend ended the session. */
  | { kind: "videoClosed" }
  /**
   * R14: the network went away under a connected session. `attempt` counts the attempts already
   * made in this outage, and `trying` says one is being made.
   */
  | { kind: "lost"; error: VncError; attempt: number; trying: boolean }
  /** R14's Cancel: the automatic attempts stopped. */
  | { kind: "lostCancelled" };

/** How one connect attempt ended (R14 needs to tell a lost network from everything else). */
type ConnectOutcome =
  | { kind: "connected" }
  | { kind: "failed"; error: VncError }
  /** The attempt is no longer the tab's (it was replaced, or the pane is gone). */
  | { kind: "stale" };

/** How long the "Keyboard captured" badge shows before it becomes a lock icon (as RDP's R9). */
const CAPTURE_BADGE_MS = 3000;

/** `MouseEvent.button` (0 left, 1 middle, 2 right, 3 back, 4 forward) as the wire numbers it. */
const BUTTONS: readonly MouseButton[] = [
  MOUSE_BUTTON.LEFT,
  MOUSE_BUTTON.MIDDLE,
  MOUSE_BUTTON.RIGHT,
  MOUSE_BUTTON.BACK,
  MOUSE_BUTTON.FORWARD,
];

/** What the tab's icon shows for a phase (R14a, as RDP's): the prompts are part of connecting. */
function tabStateOf(phase: Phase["kind"]): "connecting" | "connected" | "failed" | "closed" {
  switch (phase) {
    case "password":
    case "trust":
    case "changed":
    case "connecting":
      return "connecting";
    case "connected":
      return "connected";
    case "error":
    case "failed":
    case "downgrade":
      return "failed";
    default:
      return "closed";
  }
}

/**
 * The phase an error asks for (R5, R6): a certificate to trust, one that changed, a downgraded host,
 * or a plain sentence for everything else. Nothing is stored here: the prompts decide.
 */
function phaseForError(error: VncError): Phase {
  if (error.kind === VNC_ERROR.UNKNOWN_HOST && error.fingerprint && error.certificate) {
    return { kind: "trust", fingerprint: error.fingerprint, certificate: error.certificate };
  }
  if (error.kind === VNC_ERROR.CERTIFICATE_CHANGED) {
    return { kind: "changed", expected: error.old ?? "", received: error.new ?? "" };
  }
  if (error.kind === VNC_ERROR.DOWNGRADE) return { kind: "downgrade" };
  return { kind: "error", error };
}

interface VncViewProps {
  target: VncTarget;
  active: boolean;
  /** The tab's key: the connection id (`vncSessionId`) and what a reconnect replaces. */
  tabKey: string;
  /** The saved session, whose password the backend may use and save (R18). */
  sessionId?: string;
  /**
   * R9: the level the tab menu or the palette picked for this session, applied at once. Absent, the
   * session starts at the level it saved.
   */
  quality?: VncQualityChoice;
  /** R10: how the pane shows the desktop (`remote` resizes the server's, `fit` scales it, `none` is 1:1). */
  scaling?: VncScaling;
  /** R14: whether the status HUD is open; the pane measures only while it is. */
  hud?: boolean;
  /** The connection's state changed: the tab's icon and menu follow it (R14a). */
  onStateChange?: (status: RdpTabStatus) => void;
}

/**
 * A VNC tab's embedded session (`docs/vnc-prd.md` V4b). It is built on the modules RDP's pane uses
 * -- the loopback video socket (`frameTransport.ts`), the input queue and its framing
 * (`inputQueue.ts`), keyboard capture (`keyboardCapture.ts`) -- without sharing `RdpView` itself
 * (the V0 refactor is deferred, L77):
 *
 * - It connects when the tab is first shown (R4): with the session's saved password when the
 *   keyring holds one, else without, and asks for a password only when the server needs one (R6).
 *   A rejected password reopens the prompt with the server's reason; the third stops the tab. A
 *   typed password lives only for the attempt; the backend saves it only when the prompt's box is
 *   ticked (R18).
 * - Every failure, the clear-text refusal of a public peer included (§9, R5b), is a translated
 *   sentence with Reconnect.
 * - The desktop is drawn on a 2D canvas (Path B: `KIND_SIZE`, `KIND_RECTS` of surface 0), scaled to
 *   the pane (`fit`, and `remote` until ExtendedDesktopSize lands in V6) or 1:1 with scrollbars
 *   (`none`).
 * - The server's cursor (R8, `vncCursor.ts`) is a CSS cursor up to 128×128, a layer that follows
 *   the pointer up to 256×256, and hidden for a 0×0 shape.
 * - Focusing the pane captures the keyboard (Ctrl+Alt+Home gives it back): keys go as scancodes,
 *   and characters the US keysym table cannot type as Unicode (`vncKeys.ts`); the pointer and the
 *   wheel go through the same queue (R11). A view-only session (R13) sends nothing and says so.
 * - The tab menu and the palette send Ctrl+Alt+Del and R14b's other keys through
 *   `registerVncPane`, and Disconnect closes the connection (R14).
 * - The pane reports whether it is on screen (P6) and closes its session when the tab goes away.
 *
 * V6 adds what the link and the pane ask of it (R9, R10, R14): the level the tab menu picks is sent
 * to the live session at once (`vnc_set_quality`), the pane's own size is requested from a server
 * that can resize its desktop 300 ms after it changes (`remote` scaling), the status HUD shows what
 * `vnc_stats` measured while it is open, a slow server raises one dismissible notice while it is
 * not, and a connection the network took away is retried by itself with R12's schedule and the
 * credentials it was connected with.
 *
 * V7 makes the security R5's and the trust decisions the user's (R5, R6a–R6b): an unpinned
 * certificate is shown in full before anything is trusted, a changed key is refused with both
 * fingerprints and Cancel as the default, and a host that stopped offering encryption is refused
 * until its pin is forgotten (`VncTrustPrompt.tsx`). Each of those stops R14's retries, and every
 * trust, forget and refusal failure is logged by code only.
 *
 * The viewer carries V3's "Preview" label until V10 removes it.
 */
export function VncView({ target, active, tabKey, sessionId, quality, scaling, hud = false, onStateChange }: VncViewProps) {
  const t = useT();
  const id = vncSessionId(tabKey);
  /** What a log line and the pin store name this session by: `host:port`, as the backend writes it. */
  const logAddress = vncAddress({ host: target.host.trim(), port: target.port }, true);
  /** R9: the level the menu picked, or the one the session saved. */
  const wantedQuality = quality ?? vncQualityFromSaved(target.quality);
  /** R10: how the desktop is shown: the menu's choice, or the session's own setting. */
  const wantedScaling = scaling ?? target.scaling;
  /** The drops this attempt already reported, so a broken frame cannot fill the log (S21). */
  const logged = useRef(new Set<string>());
  const viewOnly = target.viewOnly === true;
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [waited, setWaited] = useState(0);
  const [hadSecret, setHadSecret] = useState(false);
  /** A trust or forget is being applied: the prompt's buttons wait (R6). */
  const [busy, setBusy] = useState(false);
  const attempts = useRef(0);
  const started = useRef(false);
  const mounted = useRef(true);
  /** The attempt whose result may still set the phase: Escape and every new attempt bump it. */
  const generation = useRef(0);
  /** What the current connection was made with, so a reconnection asks for nothing (R14). */
  const credentials = useRef<{ password?: string; storage?: PasswordStorage; useSaved?: boolean }>({});
  /**
   * R14: the automatic attempts of the current outage. It only goes back to zero once the session
   * delivers the desktop again, so a reconnection that never got there keeps counting.
   */
  const reconnectAttempts = useRef(0);
  const pane = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const cursorLayer = useRef<HTMLCanvasElement>(null);
  const keys = useRef<HTMLTextAreaElement>(null);
  const video = useRef<VideoLink | null>(null);
  const queue = useRef<InputQueue | null>(null);
  /** The desktop's size, from the last `KIND_SIZE`; rectangles before one are dropped. */
  const surface = useRef<{ width: number; height: number } | null>(null);
  const [desktop, setDesktop] = useState<{ width: number; height: number } | null>(null);
  /** The size the last remote resize asked for, so the same one is not asked twice (R10). */
  const lastFit = useRef<{ width: number; height: number; scale: number } | null>(null);
  /** R9: the level the live session is at, so it is only asked when the choice differs. */
  const appliedQuality = useRef<VncQualityChoice | null>(null);
  /** R14: what the session measured for the HUD, polled while it is connected. */
  const [stats, setStats] = useState<VncSessionStats | null>(null);
  /** R14: the frames this pane presented, and the rate it measured while the HUD is open. */
  const presents = useRef(0);
  const [measuredFps, setMeasuredFps] = useState<number | null>(null);
  /** R14: the one "Server-bound" notice of this session, raised while the HUD is hidden. */
  const [boundNotice, setBoundNotice] = useState(false);
  const boundNoticed = useRef(false);
  const boundDismissed = useRef(false);
  /** The shape the layer shows, when the cursor is too large for CSS (R8). */
  const layerShape = useRef<CursorShape | null>(null);
  const capturedNow = useRef(false);
  const [captured, setCaptured] = useState(false);
  const [badge, setBadge] = useState(false);
  /** Keys pressed on the remote and not released yet, by `KeyboardEvent.code`. */
  const pressed = useRef(new Map<string, Scancode>());
  const locksSent = useRef(false);
  const wheelY = useRef(new WheelAccumulator());
  const wheelX = useRef(new WheelAccumulator());
  const lastPoint = useRef<{ x: number; y: number } | null>(null);
  const intersecting = useRef(true);
  const activeNow = useRef(active);
  activeNow.current = active;
  const viewOnlyNow = useRef(viewOnly);
  viewOnlyNow.current = viewOnly;
  const phaseNow = useRef(phase);
  phaseNow.current = phase;

  /** Takes the keyboard: the badge shows, and keys go to the remote. */
  const capture = () => {
    if (capturedNow.current || !queue.current) return;
    capturedNow.current = true;
    locksSent.current = false;
    setCaptured(true);
    setBadge(true);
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
    if (blur && keys.current && document.activeElement === keys.current) keys.current.blur();
  };

  /** A drop worth a log line, once per attempt: a server repeating it cannot fill the log (S21). */
  const logOnce = (key: string, message: string) => {
    if (logged.current.has(key)) return;
    logged.current.add(key);
    diagWarn(DIAG_PROTOCOL.VNC, message);
  };

  /** Closes the session's video socket and its input queue (a new attempt, the end, the tab). */
  const closeVideo = () => {
    release();
    queue.current?.dispose();
    queue.current = null;
    video.current?.close();
    video.current = null;
  };

  /** The pointer goes back to the system's own (a new session, or one that ended). */
  const resetCursor = () => {
    layerShape.current = null;
    if (cursorLayer.current) cursorLayer.current.hidden = true;
    if (canvas.current) canvas.current.style.cursor = "";
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      closeVideo();
      // Closing the tab disconnects; the remote desktop keeps running (R14).
      void closeVnc(id).catch(() => false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // The tab menu and the palette reach this pane by its session id (R14, R14b).
  useEffect(
    () =>
      registerVncPane(id, {
        sendKeys: (action) => {
          // R13: a view-only session sends no input, Send keys included.
          if (viewOnlyNow.current) return SEND_RESULT.VIEW_ONLY;
          const input = queue.current;
          if (!input) {
            diagWarn(DIAG_PROTOCOL.VNC, `session ${id} has no live session to send keys to`);
            return SEND_RESULT.NOT_CONNECTED;
          }
          for (const event of sendKeysEvents(action)) input.press(event.code, event.extended, event.released);
          return SEND_RESULT.SENT;
        },
        disconnect: () => {
          if (!video.current) return false;
          generation.current += 1;
          closeVideo();
          resetCursor();
          void closeVnc(id).catch(() => false);
          setPhase({ kind: "disconnected" });
          return true;
        },
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id],
  );

  // The badge shows for 3 s, then only the lock.
  useEffect(() => {
    if (!badge) return;
    const timer = setTimeout(() => setBadge(false), CAPTURE_BADGE_MS);
    return () => clearTimeout(timer);
  }, [badge]);

  /** The desktop pixel under the pointer, or null outside the picture (or before a size). */
  const pointAt = (event: { clientX: number; clientY: number }) => {
    const element = canvas.current;
    const size = surface.current;
    if (!element || !size) return null;
    return toDesktop(event.clientX, event.clientY, element.getBoundingClientRect(), size);
  };

  // The wheels: a native listener, so the page does not scroll as well.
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
      const horizontal = -wheelX.current.take(event.deltaX, event.deltaMode);
      if (horizontal !== 0) queue.current.wheel(point.x, point.y, horizontal, true);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** P6: tells the session whether the pane is on screen, and whether the page is hidden. */
  const reportVisibility = () => {
    const visible = activeNow.current && intersecting.current;
    const pageHidden = typeof document !== "undefined" && document.hidden === true;
    video.current?.send(visibilityMessage(visible, pageHidden));
  };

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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase.kind, active]);

  // R9: the level the tab menu picked is applied to the live session at once, and only when it
  // differs from the one the session is at (the level it saved, or the last one sent).
  useEffect(() => {
    if (phase.kind !== "connected") {
      appliedQuality.current = null;
      return;
    }
    if (appliedQuality.current === wantedQuality) return;
    appliedQuality.current = wantedQuality;
    setVncQuality(id, wantedQuality).catch((error: unknown) => {
      // Nothing was applied: the next render (or the menu again) asks once more.
      appliedQuality.current = null;
      diagWarn(DIAG_PROTOCOL.VNC, `the quality could not be changed (${errorFacts(DIAG_PROTOCOL.VNC, error)})`);
    });
  }, [phase.kind, wantedQuality, id]);

  // R10: `remote` asks the server for the pane's size in device pixels, 300 ms after the pane stops
  // changing — as the RDP pane does. The request goes on the session's socket as a `Control::Resize`
  // (vnc/input.rs), which becomes `SetDesktopSize` when the server announced it; a server that
  // cannot resize keeps its desktop, and the picture is scaled to the pane instead.
  const resizesRemotely = vncResizesRemotely(wantedScaling);
  useEffect(() => {
    if (phase.kind !== "connected" || !resizesRemotely) return;
    const element = pane.current;
    if (!element) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const box = element.getBoundingClientRect();
        if (box.width < 1 || box.height < 1) return;
        const fit = fitSize(box.width, box.height, globalThis.devicePixelRatio || 1);
        const last = lastFit.current;
        if (last && last.width === fit.width && last.height === fit.height && last.scale === fit.scale) return;
        lastFit.current = fit;
        video.current?.send(resizeMessage(fit.width, fit.height, fit.scale));
      }, VNC_RESIZE_DEBOUNCE_MS);
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(element);
    return () => {
      clearTimeout(timer);
      observer?.disconnect();
    };
  }, [phase.kind, resizesRemotely]);

  // R14: what the session measured, polled while it is connected. It is polled while the HUD is
  // closed too: R14's "Server-bound" notice must raise then. What only the pane can measure (the
  // frames it presented) is sampled only while the HUD is open, below.
  useEffect(() => {
    if (phase.kind !== "connected") {
      setStats(null);
      return;
    }
    let stopped = false;
    const poll = () => {
      vncSessionStats(id)
        .then((next) => {
          if (stopped || !mounted.current) return;
          setStats((current) => (sameVncStats(current, next) ? current : next));
        })
        .catch(() => {});
    };
    poll();
    const timer = setInterval(poll, VNC_HUD_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [phase.kind, id]);

  // R14: the frames this pane presented per second, sampled only while the HUD is open: a closed
  // HUD measures nothing.
  useEffect(() => {
    if (!hud || phase.kind !== "connected") {
      setMeasuredFps(null);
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
      if (stopped || !mounted.current || elapsed <= 0) return;
      setMeasuredFps(Math.round(((presented * 1000) / elapsed) * 10) / 10);
    };
    const timer = setInterval(sample, VNC_HUD_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [hud, phase.kind]);

  // R14: while the HUD is hidden, a server that is the bottleneck raises one dismissible notice per
  // session; the HUD itself says so with its badge instead.
  useEffect(() => {
    if (!stats?.serverBound || hud || boundNoticed.current || boundDismissed.current) return;
    boundNoticed.current = true;
    setBoundNotice(true);
  }, [stats?.serverBound, hud]);

  /** R14: the notice is dismissed for the rest of the session. */
  const dismissBoundNotice = () => {
    boundDismissed.current = true;
    setBoundNotice(false);
  };

  /** R8: shows the server's cursor shape at the local pointer. */
  const showCursor = (shape: CursorShape | null) => {
    const element = canvas.current;
    const layer = cursorLayer.current;
    if (!shape || !element) return;
    const view = cursorView(shape);
    if (view === CURSOR_VIEW.REFUSED) {
      logOnce(`cursor:${shape.width}x${shape.height}`, "the server's cursor shape cannot be shown (too large)");
      return;
    }
    layerShape.current = null;
    if (layer) layer.hidden = true;
    if (view === CURSOR_VIEW.HIDDEN) {
      element.style.cursor = "none";
      return;
    }
    if (view === CURSOR_VIEW.CSS) {
      const url = cursorDataUrl(shape);
      element.style.cursor = url ? cssCursor(url, shape.hotX, shape.hotY) : "";
      return;
    }
    if (!layer || !drawCursor(layer, shape)) {
      logOnce("cursor:draw", "the server's cursor shape could not be drawn");
      element.style.cursor = "";
      return;
    }
    // The layer follows the pointer; the system's own is hidden over the desktop.
    layerShape.current = shape;
    element.style.cursor = "none";
    layer.hidden = false;
  };

  /** Moves the cursor layer so its hot spot sits under the pointer (R8, large shapes). */
  const moveLayer = (event: { clientX: number; clientY: number }) => {
    const shape = layerShape.current;
    const layer = cursorLayer.current;
    const box = pane.current?.getBoundingClientRect();
    if (!shape || !layer || !box) return;
    const { x, y } = layerOffset(event.clientX, event.clientY, box, shape);
    layer.style.transform = `translate(${x}px, ${y}px)`;
  };

  /** Draws one frame message of the attempt `mine`; messages of an older attempt are ignored. */
  const paint = (mine: number, message: ArrayBuffer) => {
    if (!mounted.current || mine !== generation.current) return;
    if (message.byteLength > 0 && new DataView(message).getUint8(0) === KIND_CURSOR) {
      showCursor(parseCursor(message));
      return;
    }
    const frame = parseFrame(message);
    const element = canvas.current;
    if (!frame) {
      logOnce("frame:unreadable", `a frame message could not be read (${message.byteLength} bytes)`);
      return;
    }
    if (frame.surface !== 0 || !element) return;
    if (frame.kind === FRAME_KIND.SIZE) {
      const { width, height } = frame;
      if (width < 1 || height < 1 || width > MAX_SURFACE_SIDE || height > MAX_SURFACE_SIDE) {
        logOnce(`size:${width}x${height}`, `the server announced a size that cannot be drawn (${width}x${height})`);
        return;
      }
      // The desktop was reached: a later outage starts its ten attempts again (R14).
      reconnectAttempts.current = 0;
      // Setting the size clears the canvas: the session sends the whole picture next.
      element.width = width;
      element.height = height;
      surface.current = { width, height };
      setDesktop((current) => (current?.width === width && current.height === height ? current : { width, height }));
      return;
    }
    const size = surface.current;
    if (!size) {
      logOnce("frame:no-size", "a frame arrived before the desktop's size, and was dropped");
      return;
    }
    const context = element.getContext("2d");
    if (!context) {
      logOnce("frame:no-context", "the canvas has no 2D context to draw a frame on");
      return;
    }
    for (const rect of frame.rects) {
      if (rect.width < 1 || rect.height < 1 || rect.x + rect.width > size.width || rect.y + rect.height > size.height) {
        continue;
      }
      const bytes = rect.width * rect.height * 4;
      const source = new Uint8Array(message, rect.offset, bytes);
      const image = context.createImageData(rect.width, rect.height);
      const target = image.data;
      // BGRA (the X byte of the server's pixels is not alpha) becomes opaque RGBA.
      for (let i = 0; i < bytes; i += 4) {
        target[i] = source[i + 2];
        target[i + 1] = source[i + 1];
        target[i + 2] = source[i];
        target[i + 3] = 255;
      }
      context.putImageData(image, rect.x, rect.y);
    }
    // R14: what the HUD shows as presented frames per second.
    presents.current += 1;
  };

  /** The video socket of the attempt `mine` closed while connected: the backend ends the session. */
  const videoClosed = (mine: number) => {
    if (!mounted.current || mine !== generation.current || !video.current) return;
    pressed.current.clear();
    closeVideo();
    resetCursor();
    void closeVnc(id).catch(() => false);
    diagWarn(DIAG_PROTOCOL.VNC, `session ${id} ended: its video socket closed`);
    setPhase({ kind: "videoClosed" });
  };

  /**
   * Opens the session; every failure is turned into a phase, and answered as the outcome (R14 needs
   * to tell a lost network from everything else). `automatic` is R14's own attempt: the pane keeps
   * saying the connection was lost, and nothing counts the attempt but the caller. The password is
   * never kept beyond the connection it was typed for.
   */
  const connect = async (options: {
    password?: string;
    storage?: PasswordStorage;
    useSaved?: boolean;
    automatic?: boolean;
  }): Promise<ConnectOutcome> => {
    if (!mounted.current) return { kind: "stale" };
    const automatic = options.automatic === true;
    generation.current += 1;
    const mine = generation.current;
    logged.current.clear();
    closeVideo();
    resetCursor();
    // Kept for exactly this: an automatic reconnection cannot ask for anything (R14).
    credentials.current = {
      ...(options.useSaved ? { useSaved: true } : {}),
      ...(options.password ? { password: options.password } : {}),
      ...(options.storage ? { storage: options.storage } : {}),
    };
    if (!automatic) {
      surface.current = null;
      setDesktop(null);
      setPhase({ kind: "connecting" });
      setWaited(0);
      // R14's notice is per session: a new one may raise it again.
      boundNoticed.current = false;
      boundDismissed.current = false;
      setBoundNotice(false);
    }
    try {
      const connected = await connectVnc({
        id,
        target,
        ...(options.useSaved && sessionId ? { sessionId } : {}),
        ...(options.password ? { password: options.password } : {}),
        ...(options.storage ? { storage: options.storage } : {}),
      });
      if (!mounted.current || mine !== generation.current) return { kind: "stale" };
      const link = connected.video
        ? openVideo(connected.video, { onFrame: (message) => paint(mine, message), onClose: () => videoClosed(mine) })
        : null;
      if (!link) {
        diagError(DIAG_PROTOCOL.VNC, `session ${id} ended: no video socket`);
        void closeVnc(id).catch(() => false);
        setPhase({ kind: "error", error: { kind: VNC_ERROR.VIDEO } });
        return { kind: "failed", error: { kind: VNC_ERROR.VIDEO } };
      }
      video.current = link;
      // R13: a view-only session gets no input queue at all, so nothing can be sent.
      queue.current = viewOnly ? null : new InputQueue((message) => link.send(message));
      intersecting.current = true;
      // The session starts at the level it saved: the menu's choice is only sent when it differs.
      appliedQuality.current = vncQualityFromSaved(target.quality);
      // A new session has the server's own size: the pane asks for its own again (R10).
      lastFit.current = null;
      setPhase({ kind: "connected", ...(connected.storageWarning ? { warning: connected.storageWarning } : {}) });
      return { kind: "connected" };
    } catch (err) {
      if (!mounted.current || mine !== generation.current) return { kind: "stale" };
      const error = vncErrorOf(err);
      if (!error) {
        diagError(DIAG_PROTOCOL.VNC, `session ${id} to ${logAddress} ended without a typed error`);
        setPhase({ kind: "error", error: { kind: "unknown" } });
        return { kind: "failed", error: { kind: "unknown" } };
      }
      // A cancelled attempt is the user's own doing, not a failure worth a log line (S21).
      if (isVncError(err, VNC_ERROR.CANCELLED)) {
        setPhase({ kind: "cancelled" });
        return { kind: "stale" };
      }
      // A prompt the user answers (a password, a certificate) is part of connecting, not a failure.
      // R6's server sentence is shown in the tab: the log keeps the code only.
      if (error.kind === VNC_ERROR.AUTH_FAILED) {
        diagWarn(DIAG_PROTOCOL.VNC, `the server rejected the login (${errorFacts(DIAG_PROTOCOL.VNC, error)})`);
      } else if (error.kind !== VNC_ERROR.PASSWORD_REQUIRED && error.kind !== VNC_ERROR.UNKNOWN_HOST) {
        diagConnectFailure(DIAG_PROTOCOL.VNC, logAddress, error);
      }
      if (error.kind === VNC_ERROR.PASSWORD_REQUIRED) {
        setPhase({ kind: "password" });
        return { kind: "failed", error };
      }
      if (error.kind === VNC_ERROR.AUTH_FAILED) {
        // R6: the prompt reopens with the server's reason; nothing was stored. Three stop the tab.
        attempts.current += 1;
        setPhase(attempts.current >= VNC_MAX_PASSWORD_ATTEMPTS ? { kind: "failed" } : { kind: "password", rejected: error });
        return { kind: "failed", error };
      }
      // R5, R6a–R6b: the certificate is trusted, changed or downgraded only by an explicit choice,
      // and nothing is stored until it is made.
      if (
        error.kind === VNC_ERROR.UNKNOWN_HOST ||
        error.kind === VNC_ERROR.CERTIFICATE_CHANGED ||
        error.kind === VNC_ERROR.DOWNGRADE
      ) {
        setPhase(phaseForError(error));
        return { kind: "failed", error };
      }
      setPhase({ kind: "error", error });
      return { kind: "failed", error };
    }
  };

  /** The request fields a retry after a trust decision reuses: the password the session was opened with. */
  const requestOfCredentials = () => ({
    ...(credentials.current.useSaved && sessionId ? { sessionId } : {}),
    ...(credentials.current.password ? { password: credentials.current.password } : {}),
    ...(credentials.current.storage ? { storage: credentials.current.storage } : {}),
  });

  /** R6a: stores the pin the prompt showed and opens the session again; nothing is trusted unseen. */
  const trustAndConnect = async (fingerprint: string, subject: string) => {
    setBusy(true);
    try {
      await trustVncHost(logAddress, fingerprint, subject);
    } catch (err) {
      diagError(
        DIAG_PROTOCOL.VNC,
        `the pin of ${logAddress} could not be stored (${errorFacts(DIAG_PROTOCOL.VNC, err)})`,
      );
      if (mounted.current) setPhase(phaseForError(vncErrorOf(err) ?? { kind: "unknown" }));
      return;
    } finally {
      if (mounted.current) setBusy(false);
    }
    if (mounted.current) void connect({ ...credentials.current });
  };

  /**
   * R6b: forgets the old pin and pins the fingerprint the prompt showed, then connects again. The
   * backend's changed-certificate error carries the two fingerprints only, so the new certificate's
   * own fields come from one connection attempt made after the old pin is gone — and nothing is
   * stored unless the fingerprint received then is exactly the one the user was shown.
   */
  const forgetAndTrustNew = async (received: string) => {
    setBusy(true);
    try {
      try {
        await forgetVncHost(logAddress);
      } catch (err) {
        diagError(
          DIAG_PROTOCOL.VNC,
          `the pin of ${logAddress} could not be forgotten (${errorFacts(DIAG_PROTOCOL.VNC, err)})`,
        );
        if (mounted.current) setPhase(phaseForError(vncErrorOf(err) ?? { kind: "unknown" }));
        return;
      }
      let certificate: VncCertificateInfo;
      try {
        // This attempt is expected to be refused (R6a): it only learns what the server presents.
        await connectVnc({ id, target, ...requestOfCredentials() });
        // The server stopped presenting a certificate altogether: there is nothing to pin, and the
        // session it opened in clear text is not one the user asked for.
        await closeVnc(id).catch(() => false);
        diagWarn(DIAG_PROTOCOL.VNC, `${logAddress} offered no certificate after its pin was forgotten`);
        if (mounted.current) setPhase({ kind: "downgrade" });
        return;
      } catch (err) {
        const fresh = vncErrorOf(err);
        if (fresh?.kind !== VNC_ERROR.UNKNOWN_HOST || !fresh.fingerprint || !fresh.certificate) {
          diagConnectFailure(DIAG_PROTOCOL.VNC, logAddress, fresh ?? { kind: "unknown" });
          if (mounted.current) setPhase(phaseForError(fresh ?? { kind: "unknown" }));
          return;
        }
        if (fresh.fingerprint !== received) {
          // It changed again between the prompt and this attempt: show what arrived, pin nothing.
          diagWarn(DIAG_PROTOCOL.VNC, `${logAddress} presented another certificate while its pin was replaced`);
          if (mounted.current) setPhase({ kind: "trust", fingerprint: fresh.fingerprint, certificate: fresh.certificate });
          return;
        }
        certificate = fresh.certificate;
      }
      try {
        await trustVncHost(logAddress, received, certificate.subject);
      } catch (err) {
        diagError(
          DIAG_PROTOCOL.VNC,
          `the pin of ${logAddress} could not be stored (${errorFacts(DIAG_PROTOCOL.VNC, err)})`,
        );
        if (mounted.current) setPhase(phaseForError(vncErrorOf(err) ?? { kind: "unknown" }));
        return;
      }
      if (mounted.current) void connect({ ...credentials.current });
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  /** R5's downgrade prompt: forgetting the pin is the only way the connection may proceed. */
  const forgetPin = async () => {
    setBusy(true);
    try {
      await forgetVncHost(logAddress);
    } catch (err) {
      diagError(
        DIAG_PROTOCOL.VNC,
        `the pin of ${logAddress} could not be forgotten (${errorFacts(DIAG_PROTOCOL.VNC, err)})`,
      );
      if (mounted.current) setPhase(phaseForError(vncErrorOf(err) ?? { kind: "unknown" }));
      return;
    } finally {
      if (mounted.current) setBusy(false);
    }
    if (mounted.current) void connect({ ...credentials.current });
  };

  /** The first attempt of a sequence: the saved password when there is one, else none (R6). */
  const begin = async () => {
    attempts.current = 0;
    reconnectAttempts.current = 0;
    const saved = sessionId
      ? await secretExists(sessionId).catch((error: unknown) => {
          diagWarn(DIAG_PROTOCOL.VNC, `the saved password could not be read (${errorFacts(DIAG_PROTOCOL.VNC, error)})`);
          return false;
        })
      : false;
    if (!mounted.current) return;
    setHadSecret(saved);
    void connect({ useSaved: saved });
  };

  /**
   * R14: one automatic attempt, with the credentials the session was connected with (a typed
   * password is kept in memory for exactly this: an automatic reconnection cannot ask for one).
   */
  const reconnectOnce = async (attemptsMade: number) => {
    const lost = phaseNow.current;
    if (!mounted.current || lost.kind !== "lost") return;
    setPhase({ kind: "lost", error: lost.error, attempt: attemptsMade, trying: true });
    const outcome = await connect({ ...credentials.current, automatic: true });
    if (!mounted.current || outcome.kind === "stale" || outcome.kind === "connected") return;
    if (outcome.kind === "failed" && isVncNetworkLoss(outcome.error)) {
      const made = attemptsMade + 1;
      reconnectAttempts.current = made;
      if (made >= VNC_RECONNECT_MAX_ATTEMPTS) {
        // Out of attempts: the pane says why the host cannot be reached, with Reconnect.
        diagError(
          DIAG_PROTOCOL.VNC,
          `reconnection to ${logAddress} gave up after ${VNC_RECONNECT_MAX_ATTEMPTS} attempts (${errorFacts(DIAG_PROTOCOL.VNC, outcome.error)})`,
        );
        setPhase({ kind: "error", error: outcome.error });
        return;
      }
      diagWarn(
        DIAG_PROTOCOL.VNC,
        `reconnection attempt ${made} to ${logAddress} failed (${errorFacts(DIAG_PROTOCOL.VNC, outcome.error)})`,
      );
      setPhase({ kind: "lost", error: outcome.error, attempt: made, trying: false });
    }
    // Everything else set its own phase (a prompt, a refusal, an error): the retries stop.
  };
  /** What the pane's own interval and the countdown timer call, always the latest render's. */
  const reconnectNowRef = useRef(reconnectOnce);
  reconnectNowRef.current = reconnectOnce;

  /**
   * R14: the wait before the next automatic attempt. A lost session arms one timer; a connected
   * one, a prompt, an error or Cancel clears it.
   */
  const lostKey = phase.kind === "lost" ? `lost:${phase.attempt}:${phase.trying ? "trying" : "waiting"}` : phase.kind;
  useEffect(() => {
    if (phase.kind !== "lost" || phase.trying) return;
    const made = phase.attempt;
    const timer = setTimeout(() => void reconnectNowRef.current(made), vncReconnectDelayMs(made));
    return () => clearTimeout(timer);
    // A new attempt or a new state re-arms the timer; the values are read from the phase above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lostKey]);

  /** R14's "Reconnect now": the next attempt at once, without waiting for the countdown. */
  const reconnectNow = () => {
    const lost = phaseNow.current;
    if (lost.kind !== "lost" || lost.trying) return;
    void reconnectOnce(lost.attempt);
  };

  /** R14's "Cancel": the retries stop; the remote desktop is probably still running. */
  const cancelReconnect = () => {
    // Whatever is still connecting belongs to the cancelled attempt: its result is ignored.
    generation.current += 1;
    closeVideo();
    void closeVnc(id).catch(() => false);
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
    listenHere(VNC_SESSION_EVENT, ({ payload }) => {
      const end = vncSessionEndOf(payload);
      if (!end || end.id !== id || !mounted.current) return;
      if (end.kind === VNC_SESSION_END.FAILED && end.error) diagSessionFailure(DIAG_PROTOCOL.VNC, id, end.error);
      else if (end.kind === VNC_SESSION_END.VIDEO_CLOSED) diagWarn(DIAG_PROTOCOL.VNC, `session ${id} ended: its video socket closed`);
      // R14: a connection the network took away is retried by itself, with the credentials it was
      // connected with. The socket is gone with it, and the last desktop stays on screen.
      if (end.kind === VNC_SESSION_END.FAILED && isVncNetworkLoss(end.error)) {
        closeVideo();
        diagWarn(DIAG_PROTOCOL.VNC, `session ${id} lost its connection; reconnecting`);
        setPhase({ kind: "lost", error: end.error!, attempt: reconnectAttempts.current, trying: false });
        return;
      }
      credentials.current = {};
      // The socket closing says less than the session's own end, which replaces it.
      if (end.kind === VNC_SESSION_END.VIDEO_CLOSED && !video.current) return;
      closeVideo();
      resetCursor();
      // R5, R6: a certificate that needs a decision is asked for, not just reported.
      if (end.kind === VNC_SESSION_END.FAILED && end.error) setPhase(phaseForError(end.error));
      else if (end.kind === VNC_SESSION_END.VIDEO_CLOSED) setPhase({ kind: "videoClosed" });
      else setPhase({ kind: "closed" });
    })
      .then((unlisten) => (disposed ? unlisten() : (stop = unlisten)))
      .catch(() => {});
    return () => {
      disposed = true;
      stop?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // The tab's icon and menu follow the connection (R14a); a reconnection says which attempt it is.
  const plainState = tabStateOf(phase.kind);
  const tabStateKey = phase.kind === "lost" ? `reconnecting:${phase.attempt + 1}` : plainState;
  useEffect(() => {
    onStateChange?.(phase.kind === "lost" ? { state: "reconnecting", attempt: phase.attempt + 1 } : { state: plainState });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabStateKey]);

  // "Waiting for the host… N s (Esc cancels)" after 3 s.
  useEffect(() => {
    if (phase.kind !== "connecting") return;
    const startedAt = Date.now();
    const timer = setInterval(() => setWaited(Math.floor((Date.now() - startedAt) / 1000)), 500);
    return () => clearInterval(timer);
  }, [phase.kind]);

  const cancel = () => {
    generation.current += 1;
    closeVideo();
    void closeVnc(id).catch(() => false);
    setPhase({ kind: "cancelled" });
  };

  // Escape cancels a connection that is still being made, or a prompt it waits on (R6).
  useEffect(() => {
    const waiting =
      phase.kind === "connecting" ||
      phase.kind === "trust" ||
      phase.kind === "changed" ||
      phase.kind === "downgrade";
    if (!waiting) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase.kind]);

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!queue.current) return;
    // Clicking the desktop captures the keyboard.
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
    moveLayer(event);
    // Input is dropped while the pane does not have the keyboard (as RDP's PRD §9).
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

  /** Types `text` as Unicode; AltGr's modifiers are lifted on the remote around it (R11). */
  const typeUnicode = (input: InputQueue, text: string, altGraph: boolean) => {
    const lifted = altGraph ? ALTGR_MODIFIERS.filter((code) => pressed.current.has(code)) : [];
    for (const code of lifted) {
      for (const stroke of strokesOf(pressed.current.get(code)!)) input.press(stroke.code, stroke.extended, true);
    }
    input.text(text);
    for (const code of lifted) {
      for (const stroke of strokesOf(pressed.current.get(code)!)) input.press(stroke.code, stroke.extended, false);
    }
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const input = queue.current;
    if (!capturedNow.current || !input) return;
    const native = event.nativeEvent;
    const action = vncKeyAction(native);
    if (action === KEY_ACTION.OS) return;
    event.stopPropagation();
    if (action === KEY_ACTION.IGNORE) {
      // A dead key waits for its character; an input method's text comes with compositionend.
      if (native.key === "Dead") event.preventDefault();
      return;
    }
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
      const altGraph = native.getModifierState?.("AltGraph") === true || (native.ctrlKey && native.altKey);
      typeUnicode(input, native.key, altGraph);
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

  /** An input method's result, typed as Unicode; the field is emptied for the next one. */
  const onCompositionEnd = (event: CompositionEvent<HTMLTextAreaElement>) => {
    if (capturedNow.current && event.data) queue.current?.text(event.data);
    event.currentTarget.value = "";
  };

  /** Text that arrived without a key (an emoji picker, dictation), typed as Unicode. */
  const onInput = (event: { nativeEvent: Event }) => {
    const field = keys.current;
    if (!field || !capturedNow.current || (event.nativeEvent as InputEvent).isComposing) return;
    if (field.value) queue.current?.text(field.value);
    field.value = "";
  };

  const address = vncAddress(target);
  const endpoint = sessionId ? { id: sessionId, username: target.username ?? "", host: target.host, port: target.port } : null;
  // R14: as RDP's pane does, a lost connection says so over the pane, with the last picture out of
  // the way rather than fighting it for the pane's height.
  const showDesktop = phase.kind === "connected" && desktop !== null;
  const oneToOne = wantedScaling === "none";
  const dpr = globalThis.devicePixelRatio || 1;
  const ended =
    phase.kind === "closed" ||
    phase.kind === "cancelled" ||
    phase.kind === "disconnected" ||
    phase.kind === "videoClosed" ||
    phase.kind === "lostCancelled";
  /** R14: what the status HUD shows, from the session's poll and the pane's own counter. */
  const hudValues: VncHudValues = {
    encoding: stats?.encoding ?? null,
    quality: stats?.quality ?? wantedQuality,
    level: stats?.level ?? "medium",
    fps: measuredFps,
    throughputBps: stats?.throughputBps ?? null,
    roundTripMs: stats?.roundTripMs ?? null,
    decodeMs: stats?.decodeMs ?? null,
    serverBound: stats?.serverBound ?? false,
  };

  return (
    <div
      ref={pane}
      className={showDesktop ? `rdp-pane rdp-pane--desktop vnc-pane${oneToOne ? " vnc-pane--none" : ""}` : "rdp-pane vnc-pane"}
      hidden={!active}
      role="status"
      aria-live="polite"
      data-vnc-state={phase.kind}
      aria-label={t("vnc.view.label", { address })}
    >
      <canvas
        ref={canvas}
        className={`rdp-pane__desktop vnc-pane__desktop vnc-pane__desktop--${oneToOne ? "none" : "fit"}`}
        hidden={!showDesktop}
        aria-label={t("vnc.view.desktop")}
        style={oneToOne && desktop ? { width: desktop.width / dpr, height: desktop.height / dpr } : undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={() => {
          if (cursorLayer.current && layerShape.current) cursorLayer.current.style.transform = "translate(-10000px, 0)";
        }}
        // The focus stays on the keyboard field: a click must not move it to the page.
        onMouseDown={(event) => event.preventDefault()}
        onContextMenu={(event) => event.preventDefault()}
      />
      {/* R8: a cursor too large for CSS, moved with the pointer; it takes no pointer input. */}
      <canvas ref={cursorLayer} className="vnc-pane__cursor" hidden aria-hidden="true" />
      {phase.kind === "connected" && !viewOnly && (
        <textarea
          ref={keys}
          className="rdp-pane__keys"
          aria-label={t("vnc.view.keyboard")}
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
      <span className="vnc-pane__preview" title={t("vnc.view.previewDetail")}>
        {t("vnc.view.preview")}
      </span>
      {/* R14: the status HUD, below V3's preview label until V10 removes it. */}
      {hud && phase.kind === "connected" && <VncStatusHud values={hudValues} />}
      {/* R14: one dismissible notice per session, while the HUD is hidden (its own badge says the same). */}
      {boundNotice && !hud && (
        <p className="rdp-files vnc-pane__notice" role="status">
          {t("vnc.notice.serverBound")}
          <button type="button" className="btn rdp-files__dismiss" onClick={dismissBoundNotice}>
            {t("vnc.notice.dismiss")}
          </button>
        </p>
      )}
      {captured &&
        (badge ? (
          <p className="rdp-pane__badge">{t("rdp.view.captured")}</p>
        ) : (
          <span className="rdp-pane__lock" role="img" aria-label={t("rdp.view.capturedShort")} title={t("rdp.view.captured")}>
            <Lock size={12} aria-hidden="true" />
          </span>
        ))}
      {phase.kind === "connected" && viewOnly && (
        <p className="vnc-pane__view-only">
          <Eye size={12} aria-hidden="true" /> {t("vnc.view.viewOnly")}
        </p>
      )}
      {!showDesktop && (
        <>
          <Monitor size={32} aria-hidden="true" />
          <p className="rdp-pane__address" dir="auto">
            {address}
          </p>
        </>
      )}
      {phase.kind === "connecting" && (
        <p className="muted rdp-pane__state">
          <Loader2 size={14} className="rdp-pane__spinner" aria-hidden="true" />
          {waited * 1000 >= VNC_WAITING_AFTER_MS ? t("rdp.view.waiting", { seconds: waited }) : t("rdp.view.connecting")}
        </p>
      )}
      {phase.kind === "connected" && (
        <>
          {!showDesktop && (
            <p className="muted rdp-pane__state">
              <CircleCheck size={14} aria-hidden="true" /> {t("rdp.view.connected")}
            </p>
          )}
          {phase.warning && <p className="form-error rdp-pane__notice">{phase.warning}</p>}
        </>
      )}
      {phase.kind === "error" && (
        <>
          <p className="form-error rdp-pane__state">
            <CircleAlert size={14} aria-hidden="true" /> {vncErrorText(phase.error)}
          </p>
          <div className="rdp-pane__actions">
            <button type="button" className="btn" onClick={() => void begin()}>
              {t("rdp.view.reconnect")}
            </button>
          </div>
        </>
      )}
      {phase.kind === "failed" && (
        <>
          <p className="form-error rdp-pane__state">
            <CircleAlert size={14} aria-hidden="true" /> {t("rdp.error.loginFailed")}
          </p>
          <div className="rdp-pane__actions">
            <button type="button" className="btn" onClick={() => void begin()}>
              {t("rdp.view.reconnect")}
            </button>
          </div>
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
              ? t("rdp.view.lostTrying", { attempt: phase.attempt + 1, max: VNC_RECONNECT_MAX_ATTEMPTS })
              : t("rdp.view.lostWaiting", {
                  seconds: Math.max(1, Math.ceil(vncReconnectDelayMs(phase.attempt) / 1000)),
                  attempt: phase.attempt + 1,
                  max: VNC_RECONNECT_MAX_ATTEMPTS,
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
      {ended && (
        <>
          <p className="muted rdp-pane__state">
            {phase.kind === "closed"
              ? t("vnc.view.closed")
              : phase.kind === "disconnected"
                ? t("vnc.view.disconnected")
                : phase.kind === "videoClosed"
                  ? t("vnc.view.videoClosed")
                  : phase.kind === "lostCancelled"
                    ? t("rdp.view.lostCancelled")
                    : t("vnc.error.cancelled")}
          </p>
          <div className="rdp-pane__actions">
            <button type="button" className="btn" onClick={() => void begin()}>
              {t("rdp.view.reconnect")}
            </button>
          </div>
        </>
      )}
      {phase.kind === "password" && (
        <PasswordPrompt
          label={address}
          {...(phase.rejected ? { error: vncErrorText(phase.rejected) } : {})}
          remember={endpoint ? { initial: hadSecret } : undefined}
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
        <VncTrustPrompt
          address={logAddress}
          certificate={phase.certificate}
          fingerprint={phase.fingerprint}
          busy={busy}
          onTrust={() => void trustAndConnect(phase.fingerprint, phase.certificate.subject)}
          onCancel={cancel}
        />
      )}
      {phase.kind === "changed" && (
        <VncCertificateChangedPrompt
          address={logAddress}
          expected={phase.expected}
          received={phase.received}
          busy={busy}
          onForgetAndTrust={() => void forgetAndTrustNew(phase.received)}
          onCancel={cancel}
        />
      )}
      {phase.kind === "downgrade" && (
        <VncDowngradePrompt address={logAddress} busy={busy} onForget={() => void forgetPin()} onCancel={cancel} />
      )}
    </div>
  );
}
