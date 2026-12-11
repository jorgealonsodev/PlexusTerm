/**
 * Embedded VNC sessions (`docs/vnc-prd.md` V2–V4): the backend commands `vnc_connect` and
 * `vnc_close`, the `vnc-session` event, the typed errors they answer with, and the text the user is
 * told (always translated, never a raw backend string, except the server's own authentication
 * failure reason, which R6 shows verbatim).
 *
 * The shapes mirror `src-tauri/src/vnc/session.rs` (`VncConnectRequest`, `VncConnected`, `VncEvent`)
 * and `src-tauri/src/vnc/mod.rs` (`VncError`). The desktop's frames and the tab's input travel on the
 * session's loopback WebSocket, exactly as RDP's (`../rdp/frameTransport.ts`).
 */
import { invoke } from "@tauri-apps/api/core";
import type { VideoTicket } from "../rdp/frameTransport";
import { t } from "../../i18n/i18n";
import type { PasswordStorage, VncTarget } from "../sessions/types";

/** The event the backend sends to the window that opened the session when it ends by itself. */
export const VNC_SESSION_EVENT = "vnc-session";

/** The error kinds `vnc_connect` and the session event carry (`VncError` in vnc/mod.rs). */
export const VNC_ERROR = {
  INVALID_FIELD: "invalidField",
  /** The server asks for VNC Authentication and no password was typed or saved. */
  PASSWORD_REQUIRED: "passwordRequired",
  /** The server rejected the password; `reason` is its own text on RFB 3.8 (R6). */
  AUTH_FAILED: "authFailed",
  /** `requested` names the server's first security type. */
  UNSUPPORTED_SECURITY: "unsupportedSecurity",
  /** Clear text to a peer that is not private, and the session did not choose it (§9, R5b). */
  INSECURE_PEER: "insecurePeer",
  /** The session asks for TLS, which arrives in V7. */
  ENCRYPTION_REQUIRED: "encryptionRequired",
  /** A setting this version does not implement; `feature` is a fixed code (`sshTunnel`). */
  UNAVAILABLE: "unavailable",
  UNREACHABLE: "unreachable",
  PROTOCOL: "protocol",
  /** The connection ended or failed while running; `reason` is `closed`, `aborted`, `timeout`, `failed`. */
  CONNECTION: "connection",
  ALREADY_OPEN: "alreadyOpen",
  CANCELLED: "cancelled",
  /** Not a backend error: the video ticket was missing or its socket could not be opened. */
  VIDEO: "video",
} as const;

/** A tagged backend error; `kind` may be one a newer backend added. */
export interface VncError {
  kind: string;
  field?: string;
  reason?: string;
  requested?: string;
  feature?: string;
  stage?: string;
}

/** What `vnc_connect` answers: the id `vnc_close` takes, a keyring warning, and the video ticket. */
export interface VncConnected {
  id: string;
  storageWarning?: string;
  video?: VideoTicket;
}

export interface VncConnectRequest {
  /** The tab's session id (`vncSessionId`); also what `vnc_close` cancels. */
  id: string;
  target: VncTarget;
  /** The saved session, whose saved password the backend may use (R18). */
  sessionId?: string;
  /** A typed password; never logged, never kept by the pane beyond the attempt. */
  password?: string;
  /** What the backend does with a typed password after a successful login (R18). */
  storage?: PasswordStorage;
}

/** How a live session ended by itself (`VncEvent` in session.rs). */
export const VNC_SESSION_END = {
  CLOSED: "closed",
  FAILED: "failed",
  /** The tab's video socket closed while the session was alive. */
  VIDEO_CLOSED: "videoClosed",
} as const;

export interface VncSessionEnd {
  kind: string;
  id: string;
  error?: VncError;
}

/** The backend error in `err`, or null when it is not one. */
export function vncErrorOf(err: unknown): VncError | null {
  if (typeof err !== "object" || err === null) return null;
  const kind = (err as { kind?: unknown }).kind;
  return typeof kind === "string" ? (err as VncError) : null;
}

/** Whether `err` is the backend error `kind`. */
export const isVncError = (err: unknown, kind: string) => vncErrorOf(err)?.kind === kind;

/** The session id of a tab: one per tab, so a reconnect replaces the old connection. */
export const vncSessionId = (tabKey: string) => `vnc:${tabKey}`;

/** The event payload in `payload`, or null when it is not one. */
export function vncSessionEndOf(payload: unknown): VncSessionEnd | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { kind, id, error } = payload as Record<string, unknown>;
  if (typeof kind !== "string" || typeof id !== "string") return null;
  return { kind, id, ...(error !== undefined ? { error: error as VncError } : {}) };
}

/** Opens the session; rejects with a {@link VncError} (or a newer kind) when it cannot. */
export function connectVnc(request: VncConnectRequest): Promise<VncConnected> {
  const body = {
    id: request.id,
    target: request.target,
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    ...(request.password ? { password: request.password } : {}),
    ...(request.storage ? { storage: request.storage } : {}),
  };
  return invoke<VncConnected>("vnc_connect", { request: body });
}

/** Closes (or cancels) the session of `id`; true when there was one. The remote desktop keeps running. */
export function closeVnc(id: string): Promise<boolean> {
  return invoke<boolean>("vnc_close", { id });
}

/** The io reasons the backend sends (`Unreachable.reason`); RDP's translated reasons are shared. */
const REASONS = ["refused", "timeout", "dns", "unreachable", "closed", "failed"] as const;
type Reason = (typeof REASONS)[number];
const isReason = (reason: unknown): reason is Reason => (REASONS as readonly unknown[]).includes(reason);

function reasonText(reason: unknown): string {
  return isReason(reason) ? t(`rdp.error.reason.${reason}`) : t("rdp.error.reason.failed");
}

/**
 * The text of a connection failure, translated; an unknown kind gets the generic text, never a raw
 * string. The server's own authentication failure reason is shown verbatim (R6).
 */
export function vncErrorText(err: unknown): string {
  const error = vncErrorOf(err);
  switch (error?.kind) {
    case VNC_ERROR.INVALID_FIELD:
      return t("vnc.error.invalidField");
    case VNC_ERROR.PASSWORD_REQUIRED:
      return t("vnc.error.passwordRequired");
    case VNC_ERROR.AUTH_FAILED:
      return error.reason ? t("vnc.error.authFailedReason", { reason: error.reason }) : t("vnc.error.authFailed");
    case VNC_ERROR.UNSUPPORTED_SECURITY:
      return t("vnc.error.unsupportedSecurity", { name: error.requested ?? "?" });
    case VNC_ERROR.INSECURE_PEER:
      return t("vnc.error.insecurePeer");
    case VNC_ERROR.ENCRYPTION_REQUIRED:
      return t("vnc.error.encryptionRequired");
    case VNC_ERROR.UNAVAILABLE:
      return error.feature === "sshTunnel" ? t("vnc.error.sshTunnelUnavailable") : t("vnc.error.unavailable");
    case VNC_ERROR.UNREACHABLE:
      return t("vnc.error.unreachable", { reason: reasonText(error.reason) });
    case VNC_ERROR.PROTOCOL:
      return t("vnc.error.protocol");
    case VNC_ERROR.CONNECTION:
      return t("vnc.error.connection");
    case VNC_ERROR.ALREADY_OPEN:
      return t("vnc.error.alreadyOpen");
    case VNC_ERROR.CANCELLED:
      return t("vnc.error.cancelled");
    case VNC_ERROR.VIDEO:
      return t("vnc.error.video");
    default:
      return t("vnc.error.generic");
  }
}

/** After this many rejected passwords a tab stops asking (R6, as rdp-prd R6c). */
export const VNC_MAX_PASSWORD_ATTEMPTS = 3;

/** Whether the pane has waited long enough to show "Waiting for the host…" (as RDP's R14a). */
export const VNC_WAITING_AFTER_MS = 3000;
