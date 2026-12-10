/**
 * Embedded RDP sessions (PRD slice 7): the backend commands `rdp_connect`, `rdp_close`,
 * `rdp_sign_out`, `rdp_disconnect`, `rdp_known_hosts` and `rdp_forget_host`, the typed errors they answer with, and the text the
 * user is told (always translated, never a raw backend string). The desktop's frames, and the tab's
 * input and resize requests, travel on the session's video socket, opened with the ticket
 * `rdp_connect` returns (slice 9, see `frameTransport.ts`).
 */
import { invoke } from "@tauri-apps/api/core";
import type { VideoTicket } from "./frameTransport";
import type { FitSize } from "./keyboardCapture";
import { t } from "../../i18n/i18n";
import { SAVED_PASSWORD_FAILURE, type SavedPasswordFailure } from "../sessions/passwordFlow";
import type { PasswordStorage, RdpTarget } from "../sessions/types";

/** The event the backend sends to the window that opened the session when it ends by itself. */
export const RDP_SESSION_EVENT = "rdp-session";

/** The error kinds `rdp_connect` answers with (`RdpError` in src-tauri/src/rdp/session.rs). */
export const RDP_ERROR = {
  INVALID_FIELD: "invalidField",
  PASSWORD_REQUIRED: "passwordRequired",
  USERNAME_REQUIRED: "usernameRequired",
  /** The host is not pinned yet: the trust prompt shows the certificate and retries. */
  UNKNOWN_HOST: "unknownHost",
  /** The pinned key changed (R6b): only forgetting the pin allows a new first connection. */
  CERTIFICATE_CHANGED: "certificateChanged",
  /** NLA rejected the user name or password (R6c). */
  AUTH_FAILED: "authFailed",
  /** Locked, expired, disabled…: another client is offered. */
  ACCOUNT_UNAVAILABLE: "accountUnavailable",
  /** The server refused NLA and the session does not allow TLS without it. */
  NLA_NOT_AVAILABLE: "nlaNotAvailable",
  /** The server only offers standard RDP security, which PlexusTerm refuses. */
  STANDARD_SECURITY_ONLY: "standardSecurityOnly",
  PROTOCOL: "protocol",
  UNREACHABLE: "unreachable",
  TLS: "tls",
  CERTIFICATE_UNREADABLE: "certificateUnreadable",
  KNOWN_HOSTS: "knownHosts",
  ALREADY_OPEN: "alreadyOpen",
  CANCELLED: "cancelled",
  /**
   * Not a backend error: `rdp_connect` gave no usable video ticket, or its socket could not be
   * opened, so the pane ended the session (L55).
   */
  VIDEO: "video",
} as const;

/** What the first-connection prompt shows (R6a). */
export interface RdpCertificateInfo {
  subject: string;
  issuer: string;
  notBefore: string;
  notAfter: string;
  selfSigned: boolean;
}

/** A tagged backend error; `kind` may be one a newer backend added. */
export interface RdpError {
  kind: string;
  field?: string;
  reason?: string;
  status?: string;
  /** Where a `protocol` error happened; `graphics` is a picture the session could not draw. */
  stage?: string;
  fingerprint?: string;
  certificate?: RdpCertificateInfo;
  old?: string;
  new?: string;
}

/**
 * What `rdp_connect` reports: the id `rdp_close` takes, a keyring warning when one failed, and the
 * ticket of the session's video socket.
 */
export interface RdpConnected {
  id: string;
  storageWarning?: string;
  video?: VideoTicket;
}

/** Whether the fingerprint the prompt showed means "remember it" or "this once" (R6a). */
export const RDP_TRUST = { ONCE: "once", ALWAYS: "always" } as const;
export type RdpTrust = (typeof RDP_TRUST)[keyof typeof RDP_TRUST];

export interface RdpConnectRequest {
  /** The tab's session id; also what `rdp_close` cancels. */
  id: string;
  target: RdpTarget;
  /** The saved session, whose saved password the backend may use (R18). */
  sessionId?: string;
  password?: string;
  /** The fingerprint the user accepted (R6a). */
  trustedFingerprint?: string;
  trust?: RdpTrust;
  storage?: PasswordStorage;
  /** The pane's measured size, when the session fits its window (R8). */
  /** The pane's size for a session that fits its window (R8). */
  fit?: FitSize;
  /**
   * The tab's WebCodecs decodes H.264, so the backend may send the bitstream for the GPU to decode
   * (PRD §8.1, Path A). Sent only when this window's `isConfigSupported` accepted H.264 and the
   * tab has not already fallen back (`videoPath.ts`, slice 11); absent or false is Path B.
   */
  webCodecsH264?: boolean;
}

/** A pinned RDP host, as Settings → Known RDP hosts lists it (R6). */
export interface KnownRdpHost {
  address: string;
  spkiSha256: string;
  subject: string;
  firstSeen: number;
}

/**
 * How a live session ended (`SessionEvent` in session.rs): by itself (`closed`, `failed`), by the
 * tab menu's Sign out and Disconnect (R14a), or because its video socket closed (`videoClosed`).
 */
export const RDP_SESSION_END = {
  CLOSED: "closed",
  FAILED: "failed",
  SIGNED_OUT: "signedOut",
  DISCONNECTED: "disconnected",
  /** Sign out, but the server kept the session (denied, or no answer in 5 s): it was disconnected. */
  SIGN_OUT_REFUSED: "signOutRefused",
  /** The video socket closed (a webview reload): the session was disconnected, still signed in (L55). */
  VIDEO_CLOSED: "videoClosed",
} as const;

/**
 * What an RDP tab's icon shows (R14a): connecting and reconnecting spin (the attempt number in the
 * tooltip), failed is red, and closed is a tab that is not connected (ended, or not shown yet).
 * `reconnecting` is a session that lost the network and is being retried by itself (R12).
 */
export type RdpTabStatus =
  | { state: "connecting" | "connected" | "failed" | "closed" }
  | { state: "reconnecting"; attempt: number };

/** What a live session's window is told when it ends (`SessionEvent` in session.rs). */
export interface RdpSessionEnd {
  kind: string;
  id: string;
  error?: RdpError;
}

/** The backend error in `err`, or null when it is not one. */
export function rdpErrorOf(err: unknown): RdpError | null {
  if (typeof err !== "object" || err === null) return null;
  const kind = (err as { kind?: unknown }).kind;
  return typeof kind === "string" ? (err as RdpError) : null;
}

/** Whether `err` is the backend error `kind`. */
export const isRdpError = (err: unknown, kind: string) => rdpErrorOf(err)?.kind === kind;

/** Whether the session ended because the tab closed it or Escape was pressed. */
export const isRdpCancelled = (err: unknown) => isRdpError(err, RDP_ERROR.CANCELLED);

/** The session id of a tab: one per tab, so a reconnect replaces the old connection. */
export const rdpSessionId = (tabKey: string) => `rdp:${tabKey}`;

/** The event payload in `payload`, or null when it is not one. */
export function rdpSessionEndOf(payload: unknown): RdpSessionEnd | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { kind, id, error } = payload as Record<string, unknown>;
  if (typeof kind !== "string" || typeof id !== "string") return null;
  return { kind, id, ...(error !== undefined ? { error: error as RdpError } : {}) };
}

/**
 * Opens the session; rejects with an {@link RdpError} (or a newer kind) when it cannot. The
 * desktop arrives on the video socket of the returned ticket (`frameTransport.ts`).
 */
export function connectRdp(request: RdpConnectRequest): Promise<RdpConnected> {
  const body = {
    id: request.id,
    target: request.target,
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    ...(request.password ? { password: request.password } : {}),
    ...(request.trustedFingerprint ? { trustedFingerprint: request.trustedFingerprint } : {}),
    ...(request.trust ? { trust: request.trust } : {}),
    ...(request.storage ? { storage: request.storage } : {}),
    ...(request.fit ? { fit: request.fit } : {}),
    // Absent means false (Path B) to the backend, like every other optional field here.
    ...(request.webCodecsH264 === true ? { webCodecsH264: true } : {}),
  };
  return invoke<RdpConnected>("rdp_connect", { request: body });
}

/** Closes (or cancels) the session of `id`; true when there was one. */
export function closeRdp(id: string): Promise<boolean> {
  return invoke<boolean>("rdp_close", { id });
}

/**
 * The tab menu's Sign out (R14a): asks the connected session of `id` to end; the end arrives as a
 * `signedOut` session event. False when it was not connected.
 */
export function signOutRdp(id: string): Promise<boolean> {
  return invoke<boolean>("rdp_sign_out", { id });
}

/**
 * The tab menu's Disconnect (R14a): closes the connection of `id`, leaving the remote session
 * signed in; a `disconnected` session event tells the tab. False when it was not connected.
 */
export function disconnectRdp(id: string): Promise<boolean> {
  return invoke<boolean>("rdp_disconnect", { id });
}

/** Whether `value` is a pinned host as `rdp_known_hosts` reports it. */
function isKnownRdpHost(value: unknown): value is KnownRdpHost {
  if (typeof value !== "object" || value === null) return false;
  const { address, spkiSha256, subject, firstSeen } = value as Record<string, unknown>;
  return (
    typeof address === "string" &&
    typeof spkiSha256 === "string" &&
    typeof subject === "string" &&
    typeof firstSeen === "number"
  );
}

/**
 * The pinned hosts, sorted by address. An answer that is not a list is an error: showing "no
 * hosts" would invite the user to trust every host again without saying so.
 */
export async function knownRdpHosts(): Promise<KnownRdpHost[]> {
  const list = await invoke<unknown>("rdp_known_hosts");
  if (!Array.isArray(list)) throw new Error("rdp_known_hosts: unexpected answer");
  return list.filter(isKnownRdpHost);
}

/** Forgets the pin of `address`; true when one was stored. */
export function forgetRdpHost(address: string): Promise<boolean> {
  return invoke<boolean>("rdp_forget_host", { address });
}

/** The password the saved-password flow may ask again for: NLA rejected it, or none could be used. */
export function rdpSavedPasswordFailure(err: unknown): SavedPasswordFailure | null {
  if (isRdpError(err, RDP_ERROR.AUTH_FAILED)) return SAVED_PASSWORD_FAILURE.REJECTED;
  if (isRdpError(err, RDP_ERROR.PASSWORD_REQUIRED)) return SAVED_PASSWORD_FAILURE.MISSING;
  return null;
}

/** The account states the native client can still sign in with (R6c's "Open in native client"). */
export function isAccountUnavailable(err: unknown): boolean {
  return isRdpError(err, RDP_ERROR.ACCOUNT_UNAVAILABLE);
}

/** The io reasons the backend sends (`Unreachable.reason`). */
const REASONS = ["refused", "timeout", "dns", "unreachable", "closed", "failed"] as const;
type Reason = (typeof REASONS)[number];
const isReason = (reason: unknown): reason is Reason => (REASONS as readonly unknown[]).includes(reason);

/** The translated reason of an `unreachable` error; an unknown one gets the generic text. */
function reasonText(reason: unknown): string {
  return isReason(reason) ? t(`rdp.error.reason.${reason}`) : t("rdp.error.reason.failed");
}

/**
 * The text of a connection failure, translated. A wrong password (R6c) gets exactly the sentence
 * the prompt reopens with; an unknown kind gets the generic text, never a raw string.
 */
export function rdpErrorText(err: unknown): string {
  const error = rdpErrorOf(err);
  switch (error?.kind) {
    case RDP_ERROR.INVALID_FIELD:
      return t("rdp.error.invalidField");
    case RDP_ERROR.PASSWORD_REQUIRED:
      return t("rdp.error.passwordRequired");
    case RDP_ERROR.USERNAME_REQUIRED:
      return t("rdp.error.usernameRequired");
    case RDP_ERROR.CERTIFICATE_CHANGED:
      return t("rdp.error.certificateChanged", { old: error.old ?? "", new: error.new ?? "" });
    case RDP_ERROR.AUTH_FAILED:
      return t("rdp.error.authFailed");
    case RDP_ERROR.ACCOUNT_UNAVAILABLE:
      return t("rdp.error.accountUnavailable", { status: error.status ?? "" });
    case RDP_ERROR.NLA_NOT_AVAILABLE:
      return t("rdp.error.nlaNotAvailable", { setting: t("rdp.form.allowNonNla") });
    case RDP_ERROR.STANDARD_SECURITY_ONLY:
      return t("rdp.error.standardSecurityOnly");
    case RDP_ERROR.PROTOCOL:
      return error.stage === "graphics" ? t("rdp.error.graphics") : t("rdp.error.protocol");
    case RDP_ERROR.UNREACHABLE:
      return t("rdp.error.unreachable", { reason: reasonText(error.reason) });
    case RDP_ERROR.TLS:
      return t("rdp.error.tls");
    case RDP_ERROR.CERTIFICATE_UNREADABLE:
      return t("rdp.error.certificateUnreadable");
    case RDP_ERROR.KNOWN_HOSTS:
      return t("rdp.error.knownHosts");
    case RDP_ERROR.ALREADY_OPEN:
      return t("rdp.error.alreadyOpen");
    case RDP_ERROR.CANCELLED:
      return t("rdp.error.cancelled");
    case RDP_ERROR.VIDEO:
      return t("rdp.error.video");
    default:
      return t("rdp.error.generic");
  }
}

/** The sentence a rejected password reopens the prompt with (R6c). */
export const RDP_BAD_CREDENTIALS = () => t("rdp.error.authFailed");

/** After this many rejections a tab stops asking (R6c). */
export const MAX_PASSWORD_ATTEMPTS = 3;

/** Whether the pane has waited long enough to show "Waiting for the host…" (R14a). */
export const RDP_WAITING_AFTER_MS = 3000;
