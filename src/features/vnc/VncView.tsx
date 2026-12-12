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
import { KEY_ACTION, lockStates, toDesktop, WheelAccumulator } from "../rdp/keyboardCapture";
import { scancodeOf, strokesOf, type Scancode } from "../rdp/scancodes";
import { DIAG_PROTOCOL, diagConnectFailure, diagError, diagSessionFailure, diagWarn, errorFacts } from "../rdp/remoteDiag";
import { FRAME_KIND, MAX_SURFACE_SIDE, parseFrame } from "../rdp/surfaceUploader";
import type { RdpTabStatus } from "../rdp/rdpSession";
import {
  closeVnc,
  connectVnc,
  isVncError,
  VNC_ERROR,
  VNC_MAX_PASSWORD_ATTEMPTS,
  VNC_SESSION_END,
  VNC_SESSION_EVENT,
  VNC_WAITING_AFTER_MS,
  vncErrorOf,
  vncErrorText,
  vncSessionEndOf,
  vncSessionId,
  type VncError,
} from "./vncSession";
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

/** Where a tab's embedded VNC session is. */
type Phase =
  | { kind: "idle" }
  | { kind: "password"; rejected?: VncError }
  | { kind: "connecting" }
  | { kind: "connected"; warning?: string }
  | { kind: "error"; error: VncError }
  /** Three rejected passwords (R6): the tab stops asking. */
  | { kind: "failed" }
  | { kind: "cancelled" }
  /** The server closed the session. */
  | { kind: "closed" }
  /** The tab menu's Disconnect (R14). */
  | { kind: "disconnected" }
  /** The video socket closed while connected: the backend ended the session. */
  | { kind: "videoClosed" };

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

/** What the tab's icon shows for a phase (R14a, as RDP's): the prompt is part of connecting. */
function tabStateOf(phase: Phase["kind"]): "connecting" | "connected" | "failed" | "closed" {
  switch (phase) {
    case "password":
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

interface VncViewProps {
  target: VncTarget;
  active: boolean;
  /** The tab's key: the connection id (`vncSessionId`) and what a reconnect replaces. */
  tabKey: string;
  /** The saved session, whose password the backend may use and save (R18). */
  sessionId?: string;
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
 * The viewer carries V3's "Preview" label until V10 removes it.
 */
export function VncView({ target, active, tabKey, sessionId, onStateChange }: VncViewProps) {
  const t = useT();
  const id = vncSessionId(tabKey);
  /** What a log line names this session by: `host:port`, never a user name or a password (S21). */
  const logAddress = vncAddress({ host: target.host, port: target.port }, true);
  /** The drops this attempt already reported, so a broken frame cannot fill the log (S21). */
  const logged = useRef(new Set<string>());
  const viewOnly = target.viewOnly === true;
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [waited, setWaited] = useState(0);
  const [hadSecret, setHadSecret] = useState(false);
  const attempts = useRef(0);
  const started = useRef(false);
  const mounted = useRef(true);
  /** The attempt whose result may still set the phase: Escape and every new attempt bump it. */
  const generation = useRef(0);
  const pane = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const cursorLayer = useRef<HTMLCanvasElement>(null);
  const keys = useRef<HTMLTextAreaElement>(null);
  const video = useRef<VideoLink | null>(null);
  const queue = useRef<InputQueue | null>(null);
  /** The desktop's size, from the last `KIND_SIZE`; rectangles before one are dropped. */
  const surface = useRef<{ width: number; height: number } | null>(null);
  const [desktop, setDesktop] = useState<{ width: number; height: number } | null>(null);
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

  /** Opens the session; every failure is turned into a phase. The password is never kept. */
  const connect = async (options: { password?: string; storage?: PasswordStorage; useSaved?: boolean }) => {
    if (!mounted.current) return;
    generation.current += 1;
    const mine = generation.current;
    logged.current.clear();
    closeVideo();
    resetCursor();
    surface.current = null;
    setDesktop(null);
    setPhase({ kind: "connecting" });
    setWaited(0);
    try {
      const connected = await connectVnc({
        id,
        target,
        ...(options.useSaved && sessionId ? { sessionId } : {}),
        ...(options.password ? { password: options.password } : {}),
        ...(options.storage ? { storage: options.storage } : {}),
      });
      if (!mounted.current || mine !== generation.current) return;
      const link = connected.video
        ? openVideo(connected.video, { onFrame: (message) => paint(mine, message), onClose: () => videoClosed(mine) })
        : null;
      if (!link) {
        diagError(DIAG_PROTOCOL.VNC, `session ${id} ended: no video socket`);
        void closeVnc(id).catch(() => false);
        setPhase({ kind: "error", error: { kind: VNC_ERROR.VIDEO } });
        return;
      }
      video.current = link;
      // R13: a view-only session gets no input queue at all, so nothing can be sent.
      queue.current = viewOnly ? null : new InputQueue((message) => link.send(message));
      intersecting.current = true;
      setPhase({ kind: "connected", ...(connected.storageWarning ? { warning: connected.storageWarning } : {}) });
    } catch (err) {
      if (!mounted.current || mine !== generation.current) return;
      const error = vncErrorOf(err);
      if (!error) {
        diagError(DIAG_PROTOCOL.VNC, `session ${id} to ${logAddress} ended without a typed error`);
        setPhase({ kind: "error", error: { kind: "unknown" } });
        return;
      }
      // A cancelled attempt is the user's own doing, not a failure worth a log line (S21).
      if (isVncError(err, VNC_ERROR.CANCELLED)) {
        setPhase({ kind: "cancelled" });
        return;
      }
      // A prompt the user answers (a password to type) is part of connecting, not a failure. R6's
      // server sentence is shown in the tab: the log keeps the code only.
      if (error.kind === VNC_ERROR.AUTH_FAILED) {
        diagWarn(DIAG_PROTOCOL.VNC, `the server rejected the login (${errorFacts(DIAG_PROTOCOL.VNC, error)})`);
      } else if (error.kind !== VNC_ERROR.PASSWORD_REQUIRED) {
        diagConnectFailure(DIAG_PROTOCOL.VNC, logAddress, error);
      }
      if (error.kind === VNC_ERROR.PASSWORD_REQUIRED) {
        setPhase({ kind: "password" });
        return;
      }
      if (error.kind === VNC_ERROR.AUTH_FAILED) {
        // R6: the prompt reopens with the server's reason; nothing was stored. Three stop the tab.
        attempts.current += 1;
        setPhase(attempts.current >= VNC_MAX_PASSWORD_ATTEMPTS ? { kind: "failed" } : { kind: "password", rejected: error });
        return;
      }
      setPhase({ kind: "error", error });
    }
  };

  /** The first attempt of a sequence: the saved password when there is one, else none (R6). */
  const begin = async () => {
    attempts.current = 0;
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
      // The socket closing says less than the session's own end, which replaces it.
      if (end.kind === VNC_SESSION_END.VIDEO_CLOSED && !video.current) return;
      closeVideo();
      resetCursor();
      if (end.kind === VNC_SESSION_END.FAILED && end.error) setPhase({ kind: "error", error: end.error });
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

  // The tab's icon and menu follow the connection (R14a).
  const tabState = tabStateOf(phase.kind);
  useEffect(() => {
    onStateChange?.({ state: tabState });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabState]);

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

  // Escape cancels a connection that is still being made.
  useEffect(() => {
    if (phase.kind !== "connecting") return;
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
  const showDesktop = phase.kind === "connected" && desktop !== null;
  const oneToOne = target.scaling === "none";
  const dpr = globalThis.devicePixelRatio || 1;
  const ended =
    phase.kind === "closed" || phase.kind === "cancelled" || phase.kind === "disconnected" || phase.kind === "videoClosed";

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
      {ended && (
        <>
          <p className="muted rdp-pane__state">
            {phase.kind === "closed"
              ? t("vnc.view.closed")
              : phase.kind === "disconnected"
                ? t("vnc.view.disconnected")
                : phase.kind === "videoClosed"
                  ? t("vnc.view.videoClosed")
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
    </div>
  );
}
