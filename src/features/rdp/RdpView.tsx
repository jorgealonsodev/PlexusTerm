import { useEffect, useRef, useState } from "react";
import { CircleAlert, CircleCheck, Loader2, Monitor } from "lucide-react";
import { useT } from "../../i18n/i18n";
import { rdpAddress, type RdpTarget } from "../sessions/types";
import { PasswordPrompt } from "../sessions/PasswordPrompt";
import { storageFor } from "../sessions/passwordFlow";
import { secretExists } from "../sessions/secrets";
import { listenHere } from "../windows/currentWindow";
import { RdpTrustPrompt } from "./RdpTrustPrompt";
import { openFrameChannel } from "./frameTransport";
import { FRAME_KIND, SURFACE_FAILURE, SurfaceUploader, type TooLargeFailure } from "./surfaceUploader";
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
  | { kind: "signOutRefused" };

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
}

/**
 * A remote desktop tab's session (R6–R6c, R14a): it connects when the tab is first shown, asks
 * before trusting an unknown certificate, asks again for a rejected password and reports every
 * failure in the user's language. The desktop is painted into a WebGL canvas from the frames the
 * session sends (slice 8, Path B: `surfaceUploader.ts`); input and resize come in slice 9.
 */
export function RdpView({ target, active, tabKey, sessionId, onOpenSettings, onOpenNative, onStateChange }: RdpViewProps) {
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
  /** Whether the current session has painted (its first frame arrived). */
  const [drawing, setDrawing] = useState(false);
  /** Why the pane cannot show (all of) the desktop: the session still runs, the pane says why. */
  const [notice, setNotice] = useState<DrawNotice | null>(null);
  /** The WebGL context is lost: frames are dropped until it is restored. */
  const contextLost = useRef(false);
  /** The session's last size message that was applied, replayed into a rebuilt painter. */
  const lastSize = useRef<ArrayBuffer | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Closing the tab disconnects without asking; the remote session stays logged on (R14a).
      void closeRdp(id);
      painter.current?.dispose();
      painter.current = null;
    };
  }, [id]);

  // A lost WebGL context (driver reset, sleep) drops the painter; a restored one gets a new painter
  // at the session's size. No backend command redraws the whole desktop, so the pane says the
  // picture comes back as it changes (R4-002).
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const onLost = (event: Event) => {
      // Asks the browser to restore the context.
      event.preventDefault();
      contextLost.current = true;
      painter.current?.dispose();
      painter.current = null;
      if (mounted.current) setNotice({ kind: DRAW_NOTICE.CONTEXT_LOST });
    };
    const onRestored = () => {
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
  }, []);

  /** Paints one frame message of the attempt `mine`; frames of an older attempt are ignored. */
  const paint = (mine: number, message: ArrayBuffer) => {
    if (!mounted.current || mine !== generation.current || contextLost.current) return;
    if (!painter.current) {
      const gl = canvas.current?.getContext("webgl", GL_OPTIONS) ?? null;
      if (!gl) {
        setNotice({ kind: DRAW_NOTICE.NO_WEBGL });
        return;
      }
      painter.current = new SurfaceUploader(gl);
    }
    if (painter.current.handle(message)) {
      if (message.byteLength > 0 && new DataView(message).getUint8(0) === FRAME_KIND.SIZE) {
        lastSize.current = message;
      }
      setDrawing(true);
      return;
    }
    const failure = painter.current.failure;
    if (failure?.kind === SURFACE_FAILURE.NO_PROGRAM) {
      setNotice({ kind: DRAW_NOTICE.NO_WEBGL });
    } else if (failure?.kind === SURFACE_FAILURE.TOO_LARGE) {
      lastSize.current = null;
      setDrawing(false);
      setNotice({ kind: DRAW_NOTICE.TOO_LARGE, width: failure.width, height: failure.height, max: failure.max });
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
    setPhase({ kind: "connecting" });
    setWaited(0);
    setDrawing(false);
    lastSize.current = null;
    // A new session starts with its own picture; a window without WebGL still has none.
    setNotice((current) => (current?.kind === DRAW_NOTICE.NO_WEBGL ? current : null));
    const frames = openFrameChannel((message) => paint(mine, message));
    try {
      const connected = await connectRdp(
        {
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
        },
        frames,
      );
      if (!mounted.current || mine !== generation.current) return;
      // The password (and what to do with it) was used: nothing keeps it in the webview.
      attempt.current = {};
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
      if (end.kind === RDP_SESSION_END.FAILED && end.error) setPhase({ kind: "error", error: end.error });
      else if (end.kind === RDP_SESSION_END.SIGNED_OUT) setPhase({ kind: "signedOut" });
      else if (end.kind === RDP_SESSION_END.DISCONNECTED) setPhase({ kind: "disconnected" });
      else if (end.kind === RDP_SESSION_END.SIGN_OUT_REFUSED) setPhase({ kind: "signOutRefused" });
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
            phase.kind === "signOutRefused"
          ? "closed"
          : "connecting";

  /** The desktop replaces the pane's text once the session paints. */
  const showDesktop = phase.kind === "connected" && drawing;

  return (
    <div
      className={showDesktop ? "rdp-pane rdp-pane--desktop" : "rdp-pane"}
      hidden={!active}
      role="status"
      aria-live="polite"
      data-rdp-state={state}
      aria-label={t("rdp.view.label", { address })}
    >
      <canvas ref={canvas} className="rdp-pane__desktop" hidden={!showDesktop} aria-label={t("rdp.view.desktop")} />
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
        </>
      )}
      {phase.kind === "error" && (
        <>
          <p className="form-error rdp-pane__state">
            <CircleAlert size={14} aria-hidden="true" /> {rdpErrorText(phase.error)}
          </p>
          <div className="rdp-pane__actions">
            <button type="button" className="btn" onClick={() => void begin()}>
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
            <button type="button" className="btn" onClick={() => void begin()}>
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
        phase.kind === "signOutRefused") && (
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
                    : t("rdp.error.cancelled")}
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
    </div>
  );
}
