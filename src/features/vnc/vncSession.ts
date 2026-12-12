/**
 * Embedded VNC sessions (`docs/vnc-prd.md` V2–V8): the backend commands `vnc_connect`, `vnc_close`,
 * `vnc_trust_host`, `vnc_forget_host` and `vnc_known_hosts`, the `vnc-session` event, the typed
 * errors they answer with, and the text the user is told (always translated, never a raw backend
 * string, except the server's own authentication failure reason, which R6 shows verbatim). V8 adds
 * R5a's tunnel: the request's `tunnel` field (see `vncTunnel.ts`) and the `sshHostKey`,
 * `sshHostKeyChanged`, `sshAuthFailed` and `sshTunnel` failures, whose `hop` and `reason` are codes.
 *
 * The shapes mirror `src-tauri/src/vnc/session.rs` (`VncConnectRequest`, `VncConnected`, `VncEvent`)
 * and `src-tauri/src/vnc/mod.rs` (`VncError`, `KnownVncHost`). The desktop's frames and the tab's
 * input travel on the session's loopback WebSocket, exactly as RDP's (`../rdp/frameTransport.ts`).
 */
import { invoke } from "@tauri-apps/api/core";
import type { VideoTicket } from "../rdp/frameTransport";
import { t } from "../../i18n/i18n";
import type { PasswordStorage, VncTarget } from "../sessions/types";
import type { VncTunnel } from "./vncTunnel";

export type { VncTunnel } from "./vncTunnel";

/** The event the backend sends to the window that opened the session when it ends by itself. */
export const VNC_SESSION_EVENT = "vnc-session";

/** The error kinds `vnc_connect` and the session event carry (`VncError` in vnc/mod.rs). */
export const VNC_ERROR = {
  INVALID_FIELD: "invalidField",
  /** The server asks for VNC Authentication and no password was typed or saved. */
  PASSWORD_REQUIRED: "passwordRequired",
  /** The server rejected the password; `reason` is its own text on RFB 3.8 (R6). */
  AUTH_FAILED: "authFailed",
  /** `requested` names the server's first security type (RSA-AES included, R6). */
  UNSUPPORTED_SECURITY: "unsupportedSecurity",
  /** The host is not pinned yet: the trust prompt shows the certificate and retries (R6a). */
  UNKNOWN_HOST: "unknownHost",
  /** A pinned host presented another key: refused until the pin is forgotten (R6b). */
  CERTIFICATE_CHANGED: "certificateChanged",
  /** The certificate the server presented could not be read, so it cannot be pinned. */
  CERTIFICATE_UNREADABLE: "certificateUnreadable",
  /** The pin store could not be read or written; `reason` is `unreadable` or `unwritable`. */
  KNOWN_HOSTS: "knownHosts",
  /** A host with a pin no longer offers encryption (R5): someone may be intercepting it. */
  DOWNGRADE: "downgrade",
  /** The TLS handshake failed (R5); `reason` is `handshake`, `closed` or `failed`. */
  TLS: "tls",
  /** Clear text to a peer that is not private, and the session did not choose it (§9, R5b). */
  INSECURE_PEER: "insecurePeer",
  /** The session asks for encryption and the server offers none this client can use (§9). */
  ENCRYPTION_REQUIRED: "encryptionRequired",
  /** A setting this version does not implement; `feature` is a fixed code (`sshTunnel`). */
  UNAVAILABLE: "unavailable",
  /** R5a: the tunnel's SSH host key is not known yet; `host`, `fingerprint` and `hop` say which. */
  SSH_HOST_KEY: "sshHostKey",
  /** R5a: the tunnel's SSH host key changed, so the tunnel is refused. */
  SSH_HOST_KEY_CHANGED: "sshHostKeyChanged",
  /** R5a: the SSH session the tunnel runs in refused the login (`hop` says which one). */
  SSH_AUTH_FAILED: "sshAuthFailed",
  /** R5a: the tunnel could not be opened; `reason` is a fixed code (see {@link VNC_TUNNEL_REASON}). */
  SSH_TUNNEL: "sshTunnel",
  UNREACHABLE: "unreachable",
  PROTOCOL: "protocol",
  /** The connection ended or failed while running; `reason` is `closed`, `aborted`, `timeout`, `failed`. */
  CONNECTION: "connection",
  ALREADY_OPEN: "alreadyOpen",
  CANCELLED: "cancelled",
  /** R14b: saving or copying a screenshot failed; `reason` is `encode`, `write` or `clipboard`. */
  SCREENSHOT: "screenshot",
  /** Not a backend error: the video ticket was missing or its socket could not be opened. */
  VIDEO: "video",
} as const;

/**
 * The reasons `sshTunnel` carries (R5a): fixed codes of PlexusTerm's own, never the SSH backend's
 * text, which names hosts and files.
 */
export const VNC_TUNNEL_REASON = {
  /** No saved password could be read for a password login (the pane asks for one). */
  SECRET_MISSING: "secretMissing",
  /** The command that prints the password or passphrase gave no usable secret. */
  PASSWORD_COMMAND: "passwordCommand",
  /** The SSH connection timed out. */
  TIMEOUT: "timeout",
  /** A jump host could not be reached. */
  JUMPS: "jumps",
  /** The session's proxy command failed. */
  PROXY: "proxy",
  /** The SSH server could not be reached. */
  UNREACHABLE: "unreachable",
  /** The SSH server could not reach the VNC host. */
  CHANNEL: "channel",
  /** Anything else the SSH backend reported. */
  FAILED: "failed",
} as const;

type TunnelReason = (typeof VNC_TUNNEL_REASON)[keyof typeof VNC_TUNNEL_REASON];
const TUNNEL_REASONS: readonly string[] = Object.values(VNC_TUNNEL_REASON);
const isTunnelReason = (reason: unknown): reason is TunnelReason => TUNNEL_REASONS.includes(reason as string);

/** The certificate as the first-use prompt shows it (R6a): `CertificateInfo` in vnc/mod.rs. */
export interface VncCertificateInfo {
  subject: string;
  issuer: string;
  notBefore: string;
  notAfter: string;
  selfSigned: boolean;
}

/** A tagged backend error; `kind` may be one a newer backend added. */
export interface VncError {
  kind: string;
  field?: string;
  reason?: string;
  requested?: string;
  feature?: string;
  stage?: string;
  /** `unknownHost`: the `AA:BB:…` SPKI fingerprint of the certificate that was presented. */
  fingerprint?: string;
  /** `unknownHost`: what the certificate says, for R6a's prompt. */
  certificate?: VncCertificateInfo;
  /** `certificateChanged`: the pinned fingerprint and the one the server presented (R6b). */
  old?: string;
  new?: string;
  /** `sshHostKey`, `sshHostKeyChanged`: the SSH host the key belongs to (R5a). */
  host?: string;
  /** `sshHostKey`, `sshHostKeyChanged`, `sshAuthFailed`, `sshTunnel`: the 1-based jump host, when any. */
  hop?: number;
}

/** A pinned host, as `vnc_known_hosts` lists it (`KnownVncHost` in vnc/mod.rs). */
export interface KnownVncHost {
  /** `host:port`, IPv6 in brackets: what {@link forgetVncHost} and {@link trustVncHost} take. */
  address: string;
  /** `AA:BB:…` over the certificate's SubjectPublicKeyInfo. */
  spkiSha256: string;
  /** The certificate's subject when it was trusted. */
  subject: string;
  /** Unix seconds. */
  firstSeen: number;
}

/** What `vnc_connect` answers: the id `vnc_close` takes, the desktop name, a keyring warning, and the video ticket. */
export interface VncConnected {
  id: string;
  /** R13: the server's initial desktop name from `ServerInit`. */
  desktopName?: string;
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
  /** R5a: the saved SSH session `tunnelVia` names, resolved by the tab (`VncTunnel` in vnc/tunnel.rs). */
  tunnel?: VncTunnel;
  /**
   * R9a (V11): this tab decodes H.264 with WebCodecs (`videoPath.ts`), so the session may offer Open
   * H.264. Sent only when true: absent is `false` for the backend.
   */
  h264?: boolean;
}

/** The protocol stage every Open H.264 failure ends a session with (`vnc/h264.rs` `STAGE`). */
export const VNC_H264_STAGE = "h264";

/** Whether `error` is an Open H.264 failure: the tab connects again without `h264` (V11). */
export function isVncH264Failure(error: VncError | undefined): boolean {
  return error?.kind === VNC_ERROR.PROTOCOL && error.stage === VNC_H264_STAGE;
}

/** Lifecycle and metadata events a live session emits (`VncEvent` in session.rs). */
export const VNC_SESSION_END = {
  CLOSED: "closed",
  FAILED: "failed",
  /** The tab's video socket closed while the session was alive. */
  VIDEO_CLOSED: "videoClosed",
  /** R13: the server updated the desktop name via `DesktopName` (`-307`). */
  DESKTOP_NAME: "desktopName",
} as const;

export interface VncSessionEnd {
  kind: string;
  id: string;
  error?: VncError;
  /** `desktopName`: the server's updated desktop name (R13). */
  name?: string;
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
  const { kind, id, error, name } = payload as Record<string, unknown>;
  if (typeof kind !== "string" || typeof id !== "string") return null;
  return {
    kind,
    id,
    ...(error !== undefined ? { error: error as VncError } : {}),
    ...(typeof name === "string" ? { name } : {}),
  };
}

/** Opens the session; rejects with a {@link VncError} (or a newer kind) when it cannot. */
export function connectVnc(request: VncConnectRequest): Promise<VncConnected> {
  const body = {
    id: request.id,
    target: request.target,
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    ...(request.password ? { password: request.password } : {}),
    ...(request.storage ? { storage: request.storage } : {}),
    ...(request.tunnel ? { tunnel: request.tunnel } : {}),
    ...(request.h264 ? { h264: true } : {}),
  };
  return invoke<VncConnected>("vnc_connect", { request: body });
}

/** Closes (or cancels) the session of `id`; true when there was one. The remote desktop keeps running. */
export function closeVnc(id: string): Promise<boolean> {
  return invoke<boolean>("vnc_close", { id });
}

/** R12: toggles clipboard sharing on the live session of `id` without reconnecting. */
export function setVncClipboard(id: string, enabled: boolean): Promise<boolean> {
  return invoke<boolean>("vnc_set_clipboard", { id, enabled });
}

/** R13: toggles view-only mode on the live session of `id` without reconnecting. */
export function setVncViewOnly(id: string, viewOnly: boolean): Promise<boolean> {
  return invoke<boolean>("vnc_set_view_only", { id, viewOnly });
}

/** R14b: asks the live session of `id` for a full non-incremental framebuffer refresh. */
export function refreshVnc(id: string): Promise<boolean> {
  return invoke<boolean>("vnc_refresh", { id });
}

/** R14b: writes a PNG screenshot of the live shadow framebuffer to `path`. */
export function saveVncScreenshot(id: string, path: string): Promise<boolean> {
  return invoke<boolean>("vnc_screenshot_to_file", { id, path });
}

/** R14b: copies the live shadow framebuffer as an image to the OS clipboard. */
export function copyVncScreenshot(id: string): Promise<boolean> {
  return invoke<boolean>("vnc_screenshot_to_clipboard", { id });
}

/**
 * Stores the pin the user accepted in R6a's prompt (`address` is `host:port`, `fingerprint`
 * `AA:BB:…` over the certificate's SubjectPublicKeyInfo); true when a new pin was written. A host
 * already pinned to another key is refused with `certificateChanged` until it is forgotten (R6b).
 */
export function trustVncHost(address: string, fingerprint: string, subject: string): Promise<boolean> {
  return invoke<boolean>("vnc_trust_host", { address, fingerprint, subject });
}

/**
 * Forgets the pin of `address` (R6b): the next connection asks again (R6a), and R5's downgrade
 * refusal stops applying to it. True when the host was pinned.
 */
export function forgetVncHost(address: string): Promise<boolean> {
  return invoke<boolean>("vnc_forget_host", { address });
}

/** The pinned VNC hosts `vnc_known_hosts.json` holds, sorted by address (R5, R6a). */
export function listKnownVncHosts(): Promise<KnownVncHost[]> {
  return invoke<KnownVncHost[]>("vnc_known_hosts");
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
    case VNC_ERROR.UNKNOWN_HOST:
      return t("vnc.error.unknownHost");
    case VNC_ERROR.CERTIFICATE_CHANGED:
      return t("vnc.error.certificateChanged", { old: error.old ?? "", new: error.new ?? "" });
    case VNC_ERROR.CERTIFICATE_UNREADABLE:
      return t("vnc.error.certificateUnreadable");
    case VNC_ERROR.KNOWN_HOSTS:
      return t("vnc.error.knownHosts");
    case VNC_ERROR.DOWNGRADE:
      return t("vnc.error.downgrade");
    case VNC_ERROR.TLS:
      return t("vnc.error.tls");
    case VNC_ERROR.INSECURE_PEER:
      return t("vnc.error.insecurePeer");
    case VNC_ERROR.ENCRYPTION_REQUIRED:
      return t("vnc.error.encryptionRequired");
    case VNC_ERROR.UNAVAILABLE:
      return error.feature === "sshTunnel" ? t("vnc.error.sshTunnelUnavailable") : t("vnc.error.unavailable");
    case VNC_ERROR.SSH_HOST_KEY:
      return t("vnc.error.sshHostKey", { host: error.host ?? "", fingerprint: error.fingerprint ?? "" });
    case VNC_ERROR.SSH_HOST_KEY_CHANGED:
      return t("vnc.error.sshHostKeyChanged", { host: error.host ?? "", fingerprint: error.fingerprint ?? "" });
    case VNC_ERROR.SSH_AUTH_FAILED:
      return t("vnc.error.sshAuthFailed");
    case VNC_ERROR.SSH_TUNNEL:
      return t(`vnc.tunnel.reason.${isTunnelReason(error.reason) ? error.reason : VNC_TUNNEL_REASON.FAILED}`);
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
    case VNC_ERROR.SCREENSHOT:
      return t("vnc.error.screenshot");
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
