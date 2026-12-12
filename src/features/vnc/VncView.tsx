import { useEffect, useRef, useState } from "react";
import type { CompositionEvent, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { CircleAlert, CircleCheck, Eye, Loader2, Monitor } from "lucide-react";
import { useT } from "../../i18n/i18n";
import { vncAddress, type PasswordStorage, type VncTarget } from "../sessions/types";
import { PasswordPrompt } from "../sessions/PasswordPrompt";
import { isSshSession, isVncSession, type LibrarySession, type SavedSession } from "../sessions/library";
import { storageFor } from "../sessions/passwordFlow";
import { secretExists } from "../sessions/secrets";
import { HostKeyPrompt } from "../ssh/HostKeyPrompt";
import { listenHere } from "../windows/currentWindow";
import { openVideo, type VideoLink } from "../rdp/frameTransport";
import { focusMessage, visibilityMessage } from "../rdp/sessionControl";
import { InputQueue, MOUSE_BUTTON, type MouseButton } from "../rdp/inputQueue";
import { fitSize, KEY_ACTION, lockStates, toDesktop, WheelAccumulator } from "../rdp/keyboardCapture";
import { scancodeOf, strokesOf, type Scancode } from "../rdp/scancodes";
import {
  isFullScreenChord,
  RemoteFullScreenBar,
  useRemoteFullScreen,
} from "../rdp/RemoteFullScreen";
import { DIAG_PROTOCOL, diagConnectFailure, diagError, diagSessionFailure, diagWarn, errorFacts } from "../rdp/remoteDiag";
import { FRAME_KIND, MAX_SURFACE_SIDE, parseFrame } from "../rdp/surfaceUploader";
import type { RdpTabStatus } from "../rdp/rdpSession";
import { createPathARenderer, type DesktopRenderer } from "../rdp/pathARenderer";
import type { CompositorError } from "../rdp/pathACompositor";
import { pathAFellBack, rememberPathAFallback, videoCapability, VIDEO_PATH } from "../rdp/videoPath";
import {
  closeVnc,
  connectVnc,
  forgetVncHost,
  isVncError,
  isVncH264Failure,
  setVncClipboard,
  setVncViewOnly,
  trustVncHost,
  VNC_ERROR,
  VNC_MAX_PASSWORD_ATTEMPTS,
  VNC_SESSION_END,
  VNC_SESSION_EVENT,
  VNC_TUNNEL_REASON,
  VNC_WAITING_AFTER_MS,
  vncErrorOf,
  vncErrorText,
  vncSessionEndOf,
  vncSessionId,
  type VncCertificateInfo,
  type VncConnectRequest,
  type VncError,
  type VncTunnel,
} from "./vncSession";
import { VncCertificateChangedPrompt, VncDowngradePrompt, VncTrustPrompt } from "./VncTrustPrompt";
import { VncRefusalPrompt } from "./VncRefusalPrompt";
import {
  patchVncTunnel,
  vncTunnelFor,
  vncTunnelHop,
  vncTunnelHopLabel,
  type VncTunnelPatch,
} from "./vncTunnel";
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
  disconnectVnc,
  registerVncPane,
  SEND_KEYS,
  SEND_RESULT,
  sendKeysEvents,
  sendVncKeys,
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
  /** R5a: `tunnelVia` names no saved SSH session (deleted, or not an SSH one). */
  | { kind: "tunnelMissing"; message?: string }
  /** R5a: the tunnel's SSH host key is not known yet; trusting it stores the key and reconnects. */
  | { kind: "sshHostKey"; host: string; fingerprint: string; hop?: number }
  /** R5a: the tunnel's SSH session needs its password (or refused the one it was given). */
  | { kind: "sshPassword"; hop?: number; rejected?: boolean }
  /** R5: a clear-text connection to a public peer was refused; the ways forward are offered. */
  | { kind: "refused"; error: VncError }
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
    case "sshHostKey":
    case "sshPassword":
    case "connecting":
      return "connecting";
    case "connected":
      return "connected";
    case "error":
    case "failed":
    case "downgrade":
    case "tunnelMissing":
    case "refused":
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
  // R5: a refused clear-text connection is a choice, not a sentence with Reconnect.
  if (error.kind === VNC_ERROR.INSECURE_PEER) return { kind: "refused", error };
  // R5a: the tunnel's SSH host key, prompted for before any RFB byte.
  if (error.kind === VNC_ERROR.SSH_HOST_KEY && error.fingerprint) {
    return {
      kind: "sshHostKey",
      host: error.host ?? "",
      fingerprint: error.fingerprint,
      ...(error.hop !== undefined ? { hop: error.hop } : {}),
    };
  }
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
   * R5a: the session library, where `tunnelVia` is resolved and the refusal's SSH sessions are
   * listed. Absent, a tunnelled session says the SSH session is gone and opens the editor.
   */
  sessions?: readonly LibrarySession[];
  /** R5a: opens the session editor, where the tunnel's SSH session is chosen. */
  onEditSession?: () => void;
  /** R5, R5a: keeps the session's encryption choice (`ssh-tunnel` + `tunnelVia`, or `none`). */
  onSecurityChange?: (change: { security: VncTarget["security"]; tunnelVia?: string }) => void;
  /**
   * R9: the level the tab menu or the palette picked for this session, applied at once. Absent, the
   * session starts at the level it saved.
   */
  quality?: VncQualityChoice;
  /** R10: how the pane shows the desktop (`remote` resizes the server's, `fit` scales it, `none` is 1:1). */
  scaling?: VncScaling;
  /** R13: live view-only mode toggled from the tab menu or palette without reconnecting. */
  viewOnly?: boolean;
  /** R12: live clipboard sharing toggle from the tab menu or palette without reconnecting. */
  clipboard?: boolean;
  /** R14: whether the status HUD is open; the pane measures only while it is. */
  hud?: boolean;
  /** The connection's state changed: the tab's icon and menu follow it (R14a). */
  onStateChange?: (status: RdpTabStatus) => void;
  /** R13: the server announced a non-empty desktop name (initial or live `DesktopName` update). */
  onDesktopName?: (name: string) => void;
  /** R12: the server reported whether clipboard exchange is available (`-318`). */
  onClipboardAvailability?: (available: boolean) => void;
  /**
   * T27: whether the app shows this pane in full screen (one pane at a time); absent, the pane keeps
   * its own state. Leaving it any way at all reports `false` through `onFullScreenChange`.
   */
  fullScreen?: boolean;
  /** T27: the pane asks to enter or leave full screen (the tab's button, Ctrl+Alt+Enter, the bar). */
  onFullScreenChange?: (on: boolean) => void;
  /**
   * Whether the pane has the keyboard: the tab shows it as a lock, since nothing of PlexusTerm's is
   * ever drawn over the remote desktop (its window buttons stay reachable).
   */
  onCapturedChange?: (captured: boolean) => void;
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
 * V8 runs the stream in an SSH tunnel (R5a): `tunnelVia` is resolved from the session library into
 * the `tunnel` field of the request (`vncTunnel.ts`, its jump hosts, proxy and login), a missing
 * SSH session is reported and opens the session editor, an unknown SSH host key is asked before any
 * RFB byte, a changed one is refused, and the SSH password is asked when the tunnel needs it. R5's
 * refusal of a clear-text public peer offers **Connect through SSH**, **Connect without encryption**
 * (after a confirmation) and **Cancel** (`VncRefusalPrompt.tsx`). The tunnel's own failures are
 * logged by code only, never with a password or a fingerprint.
 *
 * V10 removed V3's "Preview" label: the viewer is no longer a preview.
 *
 * V11 (R9a) decodes Open H.264 in the tab with RDP's Path A renderer and compositor
 * (`pathARenderer.ts`, unchanged): `h264` is asked of `vnc_connect` only when `videoPath.ts`'s one
 * decision says this window decodes H.264 with WebCodecs and WebGL and this tab never fell back.
 * Such a session hands its whole stream to the renderer (the shadow framebuffer's `KIND_RECTS` under
 * one surface per H.264 context); the cursor stays the pane's own. VNC has no frame
 * acknowledgements, so the renderer's are never sent. A renderer failure (a decoder error) or a
 * session ending with stage `h264` reconnects once without the flag on the 2D canvas, is remembered
 * for the tab, and says so.
 *
 * T27 shows the pane in full screen as RDP's does (`RemoteFullScreen.tsx`): its button, the tab
 * menu, the palette or Ctrl+Alt+Enter (never sent to the remote, view-only sessions included).
 */
export function VncView({
  target,
  active,
  tabKey,
  sessionId,
  sessions,
  quality,
  scaling,
  viewOnly: viewOnlyProp,
  clipboard: clipboardProp,
  hud = false,
  onStateChange,
  onDesktopName,
  onClipboardAvailability,
  onEditSession,
  onSecurityChange,
  fullScreen: fullScreenProp,
  onFullScreenChange,
  onCapturedChange,
}: VncViewProps) {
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
  const viewOnly = viewOnlyProp ?? (target.viewOnly === true);
  const wantedClipboard = clipboardProp ?? (target.clipboard !== false);
  const onDesktopNameRef = useRef(onDesktopName);
  onDesktopNameRef.current = onDesktopName;
  const onClipboardAvailabilityRef = useRef(onClipboardAvailability);
  onClipboardAvailabilityRef.current = onClipboardAvailability;
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  /** T27: full screen, while the tab is the active one and the session is connected. */
  const fullScreen = useRemoteFullScreen({
    fullScreen: fullScreenProp,
    onFullScreenChange,
    available: active && phase.kind === "connected",
  });
  /** T27: the connection bar shows: the pointer is the bar's, not the remote's. */
  const barOpen = useRef(false);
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
  /** R5: the encryption choice the refusal's buttons made, which wins over the session's own. */
  const securityChoice = useRef<{ security: VncTarget["security"]; tunnelVia?: string } | null>(null);
  /** R5a: the answers the tunnel's prompts gave, by hop (0 is the SSH target itself). */
  const tunnelTrust = useRef(new Map<number, string>());
  const tunnelLogins = useRef(new Map<number, VncTunnelPatch>());
  /** R5a: the SSH chain of the last resolution (jump hosts first, the target last), for its labels. */
  const tunnelHops = useRef<SavedSession[]>([]);
  /** R5a: the editor is opened once for a missing tunnel, never again by a retry. */
  const editOpened = useRef(false);
  /**
   * R5a/R5: the target of the next attempt. The saved session's encryption choice wins over the tab's
   * snapshot, so editing the session takes effect on the next attempt, and the pane's own choice (the
   * refusal's buttons) wins over both.
   */
  const currentTarget = (): VncTarget => {
    const saved = sessionId ? sessions?.find((session) => session.id === sessionId) : undefined;
    const savedSecurity = saved && isVncSession(saved) ? { security: saved.security, tunnelVia: saved.tunnelVia } : null;
    return { ...target, ...savedSecurity, ...securityChoice.current };
  };

  /**
   * R5a: the `tunnel` field of one attempt, resolved from the library now — the SSH target, its jump
   * hosts, proxy and login — with what the host-key and password prompts answered. `null` when there
   * is no tunnel to open, which the pane reports as the missing SSH session.
   */
  const tunnelOf = async (connectTarget: VncTarget): Promise<VncTunnel | null | { missing: true; message?: string }> => {
    if (connectTarget.security !== "ssh-tunnel") return null;
    const resolved = await vncTunnelFor(sessions ?? [], connectTarget);
    if (!resolved.ok) return { missing: true, ...(resolved.message ? { message: resolved.message } : {}) };
    tunnelHops.current = resolved.hops;
    let tunnel = resolved.tunnel;
    for (const [hop, fingerprint] of tunnelTrust.current) tunnel = patchVncTunnel(tunnel, hop, { trustedFingerprint: fingerprint });
    for (const [hop, login] of tunnelLogins.current) tunnel = patchVncTunnel(tunnel, hop, login);
    return tunnel;
  };

  /** The request of one attempt, with the tunnel resolved and its prompts' answers applied (R5a). */
  const buildRequest = async (
    options: { password?: string; storage?: PasswordStorage; useSaved?: boolean },
  ): Promise<{ ok: true; request: VncConnectRequest } | { ok: false; message?: string }> => {
    const connectTarget = currentTarget();
    const tunnel = await tunnelOf(connectTarget);
    if (tunnel && "missing" in tunnel) return { ok: false, ...(tunnel.message ? { message: tunnel.message } : {}) };
    return {
      ok: true,
      request: {
        id,
        target: connectTarget,
        ...(options.useSaved && sessionId ? { sessionId } : {}),
        ...(options.password ? { password: options.password } : {}),
        ...(options.storage ? { storage: options.storage } : {}),
        ...(tunnel ? { tunnel } : {}),
      },
    };
  };

  /**
   * R14: the automatic attempts of the current outage. It only goes back to zero once the session
   * delivers the desktop again, so a reconnection that never got there keeps counting.
   */
  const reconnectAttempts = useRef(0);
  const pane = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const cursorLayer = useRef<HTMLCanvasElement>(null);
  const keys = useRef<HTMLTextAreaElement>(null);
  /** V11 (R9a): this attempt asked for Open H.264: its whole stream goes to the Path A renderer. */
  const h264On = useRef(false);
  /** V11: the AVC codec the capability probe accepted. */
  const codec = useRef<string | null>(null);
  /** V11: the Path A renderer of the H.264 attempt, and the messages that arrived before it. */
  const renderer = useRef<DesktopRenderer | null>(null);
  const pendingH264 = useRef<ArrayBuffer[]>([]);
  /**
   * V11: a canvas handed to the renderer cannot be handed over again nor drawn on in 2D, so an H.264
   * attempt, and the attempt after it, gets a canvas of its own (its `key`).
   */
  const canvasTransferred = useRef(false);
  const [canvasEpoch, setCanvasEpoch] = useState(0);
  /** V11: the HUD's compositor is the GPU one while the attempt decodes H.264. */
  const [gpu, setGpu] = useState(false);
  /** V11: the tab fell back from H.264; one dismissible notice says so. */
  const [h264Notice, setH264Notice] = useState(false);
  const video = useRef<VideoLink | null>(null);
  const queue = useRef<InputQueue | null>(null);
  /** The desktop's size, from the last `KIND_SIZE`; rectangles before one are dropped. */
  const surface = useRef<{ width: number; height: number } | null>(null);
  const [desktop, setDesktop] = useState<{ width: number; height: number } | null>(null);
  /** The size the last remote resize asked for, so the same one is not asked twice (R10). */
  const lastFit = useRef<{ width: number; height: number; scale: number } | null>(null);
  /** R9: the level the live session is at, so it is only asked when the choice differs. */
  const appliedQuality = useRef<VncQualityChoice | null>(null);
  /** R13: the view-only state the live session is at, so it is only sent when toggled. */
  const appliedViewOnly = useRef<boolean | null>(null);
  /** R12: the clipboard state the live session is at, so it is only sent when toggled. */
  const appliedClipboard = useRef<boolean | null>(null);
  /** R12: the last clipboard availability reported upward. */
  const reportedClipboardAvailable = useRef<boolean | null>(null);
  /** R14: what the session measured for the HUD, polled while it is connected. */
  const [stats, setStats] = useState<VncSessionStats | null>(null);
  /** R14: the frames this pane presented, and the rate it measured while the HUD is open. */
  const presents = useRef(0);
  const [measuredFps, setMeasuredFps] = useState<number | null>(null);
  /** R14: the one "Server-bound" notice of this session, raised while the HUD is hidden. */
  const [boundNotice, setBoundNotice] = useState(false);
  const boundNoticed = useRef(false);
  const boundDismissed = useRef(false);
  /** R12: the one Latin-1 replacement notice of this session. */
  const [latin1Notice, setLatin1Notice] = useState(false);
  /** A file was dropped on the desktop: VNC cannot transfer files (`docs/vnc-prd.md:46`). */
  const [dropNotice, setDropNotice] = useState(false);
  const latin1Noticed = useRef(false);
  const latin1Dismissed = useRef(false);
  /** The shape the layer shows, when the cursor is too large for CSS (R8). */
  const layerShape = useRef<CursorShape | null>(null);
  const capturedNow = useRef(false);
  /** R12/§9: last focus state reported on the video socket (`[5, 1]` / `[5, 0]`). */
  const focusNow = useRef<boolean | null>(null);
  const [captured, setCaptured] = useState(false);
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

  /**
   * R12 / §9: tells the session whether the pane holds keyboard focus and is visible, which gates
   * clipboard sharing. A hidden page, inactive tab, or unfocused pane never shares the clipboard.
   */
  const reportFocus = () => {
    const pageHidden = typeof document !== "undefined" && document.hidden === true;
    const focused = capturedNow.current && activeNow.current && intersecting.current && !pageHidden;
    if (focusNow.current === focused) return;
    focusNow.current = focused;
    video.current?.send(focusMessage(focused));
  };

  /** Takes the keyboard: the tab shows a lock, and keys go to the remote. */
  const capture = () => {
    if (capturedNow.current || !queue.current) return;
    capturedNow.current = true;
    locksSent.current = false;
    setCaptured(true);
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
    }
    reportFocus();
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
    focusNow.current = null;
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


  // The tab shows the capture (a lock); the pane draws nothing over the desktop. A pane that goes
  // away no longer has the keyboard.
  const onCapturedChangeNow = useRef(onCapturedChange);
  onCapturedChangeNow.current = onCapturedChange;
  useEffect(() => {
    onCapturedChangeNow.current?.(captured);
  }, [captured]);
  useEffect(() => () => onCapturedChangeNow.current?.(false), []);

  // R5/R5a: the refusal's choice is only a head start for the library write. Once the saved session
  // says the same — or the editor changed it to something else — the saved session wins again.
  const saved = sessionId ? sessions?.find((session) => session.id === sessionId) : undefined;
  const savedSecurityKey = saved && isVncSession(saved) ? `${saved.security}:${saved.tunnelVia ?? ""}` : "";
  useEffect(() => {
    securityChoice.current = null;
    // L90: editing `tunnelVia` to another SSH session must not reuse the previous host's trust or login.
    tunnelTrust.current.clear();
    tunnelLogins.current.clear();
  }, [savedSecurityKey]);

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
      if (!capturedNow.current || !queue.current || barOpen.current) return;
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
    // A new canvas (V11's H.264 attempts) needs its own listener.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasEpoch]);

  /** P6 & §9: tells the session whether the pane is on screen, whether the page is hidden, and focus. */
  const reportVisibility = () => {
    const visible = activeNow.current && intersecting.current;
    const pageHidden = typeof document !== "undefined" && document.hidden === true;
    video.current?.send(visibilityMessage(visible, pageHidden));
    // V11: a hidden pane stops painting; the renderer is local to the tab, nothing goes on the socket.
    renderer.current?.setHidden(!visible || pageHidden);
    reportFocus();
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

  // R13: live view-only toggle without reconnecting. Stops/starts the input queue and notifies the backend.
  useEffect(() => {
    if (phase.kind !== "connected") {
      appliedViewOnly.current = null;
      return;
    }
    if (viewOnly) {
      release();
      queue.current?.dispose();
      queue.current = null;
    } else if (!queue.current && video.current) {
      const link = video.current;
      queue.current = new InputQueue((message) => link.send(message));
    }
    if (appliedViewOnly.current === viewOnly) return;
    appliedViewOnly.current = viewOnly;
    setVncViewOnly(id, viewOnly).catch((error: unknown) => {
      appliedViewOnly.current = null;
      diagWarn(DIAG_PROTOCOL.VNC, `view-only mode could not be changed (${errorFacts(DIAG_PROTOCOL.VNC, error)})`);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase.kind, viewOnly, id]);

  // R12: live clipboard toggle without reconnecting.
  useEffect(() => {
    if (phase.kind !== "connected") {
      appliedClipboard.current = null;
      return;
    }
    if (appliedClipboard.current === wantedClipboard) return;
    appliedClipboard.current = wantedClipboard;
    setVncClipboard(id, wantedClipboard).catch((error: unknown) => {
      appliedClipboard.current = null;
      diagWarn(DIAG_PROTOCOL.VNC, `clipboard sharing could not be changed (${errorFacts(DIAG_PROTOCOL.VNC, error)})`);
    });
  }, [phase.kind, wantedClipboard, id]);

  // R12: report server clipboard availability upward so the tab menu and palette can disable the toggle.
  useEffect(() => {
    if (phase.kind !== "connected") {
      reportedClipboardAvailable.current = null;
      return;
    }
    const available = stats?.clipboardAvailable ?? true;
    if (reportedClipboardAvailable.current === available) return;
    reportedClipboardAvailable.current = available;
    onClipboardAvailabilityRef.current?.(available);
  }, [phase.kind, stats?.clipboardAvailable]);

  // R12: one-time dismissible Latin-1 replacement notice per session.
  useEffect(() => {
    if (!stats?.clipboardLatin1Replaced || latin1Noticed.current || latin1Dismissed.current) return;
    latin1Noticed.current = true;
    setLatin1Notice(true);
  }, [stats?.clipboardLatin1Replaced]);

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

  // Files dragged from the OS file manager onto the pane, received as RDP's pane receives them
  // (R10b): VNC has no file transfer and the TightVNC/UltraVNC extensions are not implemented
  // (`docs/vnc-prd.md:46`), so the pane says so instead of staying silent. Nothing is sent to the
  // session for a drop -- no pointer, click or key event -- and no session state changes.
  useEffect(() => {
    if (phase.kind !== "connected") return;
    let stop: (() => void) | undefined;
    let disposed = false;
    /** Whether a physical point (the OS reports device pixels) is over this pane. */
    const inside = ({ x, y }: { x: number; y: number }) => {
      const rect = pane.current?.getBoundingClientRect();
      if (!rect) return false;
      const [cx, cy] = [x / (globalThis.devicePixelRatio || 1), y / (globalThis.devicePixelRatio || 1)];
      return cx >= rect.left && cx <= rect.right && cy >= rect.top && cy <= rect.bottom;
    };
    try {
      getCurrentWebview()
        .onDragDropEvent(({ payload }) => {
          // Only a drop says anything: nothing shows while files are dragged over the desktop, and a
          // drop that carries no files (text, a link) keeps the behaviour it has today.
          if (payload.type !== "drop" || !inside(payload.position)) return;
          if (payload.paths.length === 0) return;
          setDropNotice(true);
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
  }, [phase.kind]);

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

  /**
   * V11: one message of an H.264 attempt, handed to the Path A renderer (or kept until it exists).
   * The desktop's size is read first, for the pointer and the pane: the renderer takes the buffer.
   */
  const forwardH264 = (message: ArrayBuffer) => {
    if (message.byteLength > 0 && new DataView(message).getUint8(0) === FRAME_KIND.SIZE) {
      const frame = parseFrame(message);
      if (frame?.kind === FRAME_KIND.SIZE && frame.surface === 0) {
        const { width, height } = frame;
        // A size the compositor cannot draw is refused by it, which falls back without H.264.
        if (width >= 1 && height >= 1 && width <= MAX_SURFACE_SIDE && height <= MAX_SURFACE_SIDE) {
          reconnectAttempts.current = 0;
          surface.current = { width, height };
          setDesktop((current) => (current?.width === width && current.height === height ? current : { width, height }));
        }
      }
    }
    const current = renderer.current;
    if (current) current.handle(message);
    else pendingH264.current.push(message);
  };

  /** Draws one frame message of the attempt `mine`; messages of an older attempt are ignored. */
  const paint = (mine: number, message: ArrayBuffer) => {
    if (!mounted.current || mine !== generation.current) return;
    if (message.byteLength > 0 && new DataView(message).getUint8(0) === KIND_CURSOR) {
      showCursor(parseCursor(message));
      return;
    }
    if (h264On.current) {
      forwardH264(message);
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

  /**
   * V11 (R9a): H.264 did not work in this tab (a decoder error, or the session ended with stage
   * `h264`): it connects once more without the flag, on the 2D canvas, with the credentials it was
   * connected with, and remembers it for the rest of the tab's life. It never loops: the flag is
   * never asked for again here.
   */
  const fallBackFromH264 = async (mine: number) => {
    if (!mounted.current || mine !== generation.current || !h264On.current) return;
    h264On.current = false;
    rememberPathAFallback(tabKey);
    setH264Notice(true);
    // Taken first: the session's own end may clear them meanwhile.
    const kept = { ...credentials.current };
    closeVideo();
    resetCursor();
    setPhase({ kind: "connecting" });
    // The backend session may still be open (a decoder error) or already ended (stage `h264`).
    await closeVnc(id).catch(() => false);
    if (!mounted.current || mine !== generation.current) return;
    void connect(kept);
  };

  /** V11: the Path A renderer of the attempt `mine` cannot draw: the tab falls back without H.264. */
  const h264Failed = (mine: number, error: CompositorError) => {
    if (!mounted.current || mine !== generation.current || !h264On.current) return;
    // S21: the compositor's fixed code only, never a byte of the stream.
    diagWarn(DIAG_PROTOCOL.VNC, `session ${id}: H.264 could not be drawn (${error.kind}), connecting again without it`);
    void fallBackFromH264(mine);
  };

  // V11: the Path A renderer of an H.264 attempt, made once its canvas is in place and freed with it.
  useEffect(() => {
    if (!h264On.current) return;
    const element = canvas.current;
    if (!element) return;
    const mine = generation.current;
    const made = createPathARenderer({
      canvas: element,
      codec: codec.current ?? "",
      // No `onAck`: VNC has no frame acknowledgements, so nothing but its own controls is sent.
      events: {
        onPresent: () => {
          if (mounted.current && mine === generation.current) presents.current += 1;
        },
        onError: (error) => h264Failed(mine, error),
      },
    });
    renderer.current = made;
    const pageHidden = typeof document !== "undefined" && document.hidden === true;
    made?.setHidden(!(activeNow.current && intersecting.current) || pageHidden);
    const waiting = pendingH264.current;
    pendingH264.current = [];
    if (made) for (const message of waiting) made.handle(message);
    return () => {
      made?.dispose();
      if (renderer.current === made) renderer.current = null;
    };
    // Rebuilt only for a new canvas: the attempt's state lives in refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasEpoch]);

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
      // R12's Latin-1 notice is per session too.
      latin1Noticed.current = false;
      latin1Dismissed.current = false;
      setLatin1Notice(false);
    }
    try {
      // V11 (R9a): H.264 only when this window decodes it (probed once) and this tab never fell back.
      const capability = await videoCapability();
      if (!mounted.current || mine !== generation.current) return { kind: "stale" };
      const useH264 = capability.path === VIDEO_PATH.A && capability.codec !== null && !pathAFellBack(tabKey);
      h264On.current = useH264;
      codec.current = capability.codec;
      pendingH264.current = [];
      if (useH264 || canvasTransferred.current) setCanvasEpoch((epoch) => epoch + 1);
      canvasTransferred.current = useH264;
      setGpu(useH264);
      const built = await buildRequest(options);
      if (!mounted.current || mine !== generation.current) return { kind: "stale" };
      if (!built.ok) {
        // R5a: there is no tunnel to open — the SSH session `tunnelVia` names is gone, or its own
        // chain of jump hosts broke. Nothing is sent to the VNC host, and a retry cannot fix it.
        diagWarn(DIAG_PROTOCOL.VNC, `session ${id} has no SSH tunnel to connect through`);
        setPhase({ kind: "tunnelMissing", ...(built.message ? { message: built.message } : {}) });
        // R5a: the editor is where the tunnel is chosen; opened once, never by an automatic retry.
        if (!automatic && !editOpened.current) {
          editOpened.current = true;
          onEditSession?.();
        }
        return { kind: "failed", error: { kind: VNC_ERROR.SSH_TUNNEL, reason: "missing" } };
      }
      const connected = await connectVnc({ ...built.request, ...(useH264 ? { h264: true } : {}) });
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
      focusNow.current = null;
      // R13: a view-only session gets no input queue at all, so nothing can be sent.
      queue.current = viewOnlyNow.current ? null : new InputQueue((message) => link.send(message));
      intersecting.current = true;
      // The session starts at the settings it saved: menu changes are only sent when they differ.
      appliedQuality.current = vncQualityFromSaved(target.quality);
      appliedViewOnly.current = target.viewOnly === true;
      appliedClipboard.current = target.clipboard !== false;
      // A new session has the server's own size: the pane asks for its own again (R10).
      lastFit.current = null;
      // R13: update the tab title with the server's initial desktop name when non-empty.
      const initialName = connected.desktopName?.trim();
      if (initialName) onDesktopNameRef.current?.(initialName);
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
      // R5a: the tunnel's SSH login is asked before any RFB byte, and is never retried by itself.
      // An automatic reconnection cannot ask for anything (R14), so these end the attempt instead.
      const prompting = !automatic;
      if (
        prompting &&
        (error.kind === VNC_ERROR.SSH_AUTH_FAILED ||
          (error.kind === VNC_ERROR.SSH_TUNNEL && error.reason === VNC_TUNNEL_REASON.SECRET_MISSING))
      ) {
        setPhase({
          kind: "sshPassword",
          ...(error.hop !== undefined ? { hop: error.hop } : {}),
          ...(error.kind === VNC_ERROR.SSH_AUTH_FAILED ? { rejected: true } : {}),
        });
        return { kind: "failed", error };
      }
      // R5, R6a–R6b, R5a: the certificate, the downgrade and the SSH host key are chosen only by an
      // explicit click, and nothing is stored until it is made. An automatic retry prompts for no
      // tunnel decision either (R14).
      if (
        error.kind === VNC_ERROR.UNKNOWN_HOST ||
        error.kind === VNC_ERROR.CERTIFICATE_CHANGED ||
        error.kind === VNC_ERROR.DOWNGRADE ||
        (prompting &&
          (error.kind === VNC_ERROR.INSECURE_PEER || (error.kind === VNC_ERROR.SSH_HOST_KEY && error.fingerprint)))
      ) {
        setPhase(phaseForError(error));
        return { kind: "failed", error };
      }
      setPhase({ kind: "error", error });
      return { kind: "failed", error };
    }
  };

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
        const built = await buildRequest(credentials.current);
        if (!built.ok) {
          if (mounted.current) setPhase({ kind: "tunnelMissing", ...(built.message ? { message: built.message } : {}) });
          return;
        }
        await connectVnc(built.request);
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

  /**
   * R5a: the SSH host key the prompt showed is trusted for this connection — the backend records it
   * in the user's `known_hosts` — and the tunnel is opened again.
   */
  const trustSshHost = (hop: number | undefined, fingerprint: string) => {
    tunnelTrust.current.set(hop ?? 0, fingerprint);
    void connect({ ...credentials.current });
  };

  /**
   * R5a: the SSH password typed for `hop` (0 is the SSH target). It lives only in the tunnel of the
   * next attempts, exactly like the VNC password: the keyring keeps it only if the box was ticked.
   */
  const submitSshPassword = (password: string, remember: boolean | undefined) => {
    const hop = phaseNow.current.kind === "sshPassword" ? (phaseNow.current.hop ?? 0) : 0;
    const endpoint = vncTunnelHop(tunnelHops.current, hop);
    const storage = endpoint ? storageFor(endpoint, remember, false) : undefined;
    tunnelLogins.current.set(hop, { auth: { method: "password", password }, ...(storage ? { storage } : {}) });
    void connect({ ...credentials.current });
  };

  /**
   * R5: the refusal's ways forward. The choice is saved to the session (when there is one) and used
   * at once, without waiting for the library to be written back.
   */
  const chooseSecurity = (change: { security: VncTarget["security"]; tunnelVia?: string }) => {
    securityChoice.current = change;
    onSecurityChange?.(change);
    void connect({ ...credentials.current });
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
      // R13: live DesktopName update — keep the session running and report the title upward.
      if (end.kind === VNC_SESSION_END.DESKTOP_NAME) {
        const nextName = end.name?.trim();
        if (nextName) onDesktopNameRef.current?.(nextName);
        return;
      }
      if (end.kind === VNC_SESSION_END.FAILED && end.error) diagSessionFailure(DIAG_PROTOCOL.VNC, id, end.error);
      else if (end.kind === VNC_SESSION_END.VIDEO_CLOSED) diagWarn(DIAG_PROTOCOL.VNC, `session ${id} ended: its video socket closed`);
      // V11 (R9a): an Open H.264 failure connects again without the flag, once for the tab.
      if (end.kind === VNC_SESSION_END.FAILED && isVncH264Failure(end.error) && h264On.current) {
        diagWarn(DIAG_PROTOCOL.VNC, `session ${id} ended on H.264 (stage=h264), connecting again without it`);
        void fallBackFromH264(generation.current);
        return;
      }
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
      phase.kind === "downgrade" ||
      phase.kind === "sshHostKey" ||
      phase.kind === "sshPassword" ||
      phase.kind === "refused";
    if (!waiting) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase.kind]);

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    // T27: while the connection bar shows, the pointer is the bar's.
    if (!queue.current || barOpen.current) return;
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
    // T27: Ctrl+Alt+Enter enters or leaves full screen, and never reaches the remote.
    if (isFullScreenChord(native)) {
      event.preventDefault();
      event.stopPropagation();
      fullScreen.toggle();
      return;
    }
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
  /** R5: the saved SSH sessions an offered tunnel can run through (R5a). */
  const sshSessions = (sessions ?? []).filter(isSshSession).map(({ id: sessionIdOf, name }) => ({ id: sessionIdOf, name }));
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
    gpu,
  };

  return (
    <div
      ref={pane}
      className={`${
        showDesktop ? `rdp-pane rdp-pane--desktop vnc-pane${oneToOne ? " vnc-pane--none" : ""}` : "rdp-pane vnc-pane"
      }${fullScreen.on ? " rdp-pane--fullscreen" : ""}`}
      hidden={!active}
      role="status"
      aria-live="polite"
      data-vnc-state={phase.kind}
      aria-label={t("vnc.view.label", { address })}
    >
      <canvas
        key={canvasEpoch}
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
      {/* R14: the status HUD, in the pane's top-left corner. */}
      {hud && phase.kind === "connected" && <VncStatusHud values={hudValues} />}
      {/* T27: in full screen, the connection bar at the top edge. Outside it nothing is drawn over the
          desktop: the tab carries the Full screen button and the keyboard's lock. */}
      {fullScreen.on && (
        <RemoteFullScreenBar
          label={address}
          onExit={() => fullScreen.set(false)}
          onDisconnect={() => {
            fullScreen.set(false);
            // As the tab menu's Disconnect (R14): the remote desktop keeps running.
            disconnectVnc(id);
          }}
          // A view-only session sends no keys (R13).
          {...(viewOnly ? {} : { onCtrlAltDel: () => void sendVncKeys(id, { kind: SEND_KEYS.CTRL_ALT_DEL }) })}
          onOpenChange={(open) => {
            barOpen.current = open;
          }}
        />
      )}
      {/* R14: one dismissible notice per session, while the HUD is hidden (its own badge says the same). */}
      {boundNotice && !hud && (
        <p className="rdp-files vnc-pane__notice" role="status">
          {t("vnc.notice.serverBound")}
          <button type="button" className="btn rdp-files__dismiss" onClick={dismissBoundNotice}>
            {t("vnc.notice.dismiss")}
          </button>
        </p>
      )}
      {/* V11 (R9a): the tab fell back from H.264; said once, dismissible. */}
      {h264Notice && (
        <p className="rdp-files vnc-pane__notice vnc-pane__h264-notice" role="status">
          {t("vnc.notice.h264Fallback")}
          <button type="button" className="btn rdp-files__dismiss" onClick={() => setH264Notice(false)}>
            {t("vnc.notice.dismiss")}
          </button>
        </p>
      )}
      {/* R12: one-time dismissible notice when classic Latin-1 replaces unsupported clipboard characters. */}
      {latin1Notice && (
        <p className="rdp-files vnc-pane__notice vnc-pane__latin1-notice" role="status">
          {t("vnc.notice.latin1Replaced")}
          <button
            type="button"
            className="btn rdp-files__dismiss"
            onClick={() => {
              latin1Dismissed.current = true;
              setLatin1Notice(false);
            }}
          >
            {t("vnc.notice.dismiss")}
          </button>
        </p>
      )}
      {/* A file dropped on the desktop: VNC cannot transfer files (`docs/vnc-prd.md:46`). */}
      {dropNotice && (
        <p className="rdp-files vnc-pane__notice vnc-pane__drop-notice" role="status">
          {t("vnc.notice.fileDrop")}
          <button type="button" className="btn rdp-files__dismiss" onClick={() => setDropNotice(false)}>
            {t("vnc.notice.dismiss")}
          </button>
        </p>
      )}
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
      {phase.kind === "tunnelMissing" && (
        <>
          <p className="form-error rdp-pane__state">
            <CircleAlert size={14} aria-hidden="true" /> {phase.message ?? t("vnc.form.tunnelMissing")}
          </p>
          <p className="muted rdp-pane__state">{t("vnc.tunnel.missingDetail")}</p>
          <div className="rdp-pane__actions">
            {onEditSession && (
              <button type="button" className="btn" onClick={() => onEditSession()}>
                {t("vnc.tunnel.edit")}
              </button>
            )}
            <button type="button" className="btn" onClick={() => void begin()}>
              {t("rdp.view.reconnect")}
            </button>
          </div>
        </>
      )}
      {phase.kind === "sshHostKey" && (
        <HostKeyPrompt
          host={phase.host}
          fingerprint={phase.fingerprint}
          otherKnownKeys={[]}
          {...(phase.hop !== undefined ? { via: t("vnc.tunnel.jumpHop", { hop: phase.hop }) } : {})}
          onTrust={() => trustSshHost(phase.hop, phase.fingerprint)}
          onCancel={cancel}
        />
      )}
      {phase.kind === "sshPassword" && (
        <PasswordPrompt
          label={vncTunnelHopLabel(tunnelHops.current, phase.hop ?? 0) || address}
          {...(phase.rejected ? { error: t("vnc.error.sshAuthFailed") } : {})}
          remember={{ initial: false }}
          onSubmit={submitSshPassword}
          onCancel={cancel}
        />
      )}
      {phase.kind === "refused" && (
        <VncRefusalPrompt
          address={logAddress}
          sshSessions={sshSessions}
          onConnectThroughSsh={(via) => chooseSecurity({ security: "ssh-tunnel", tunnelVia: via })}
          onConnectUnencrypted={() => chooseSecurity({ security: "none" })}
          {...(onEditSession ? { onEditSession: () => onEditSession() } : {})}
          onCancel={cancel}
        />
      )}
    </div>
  );
}
