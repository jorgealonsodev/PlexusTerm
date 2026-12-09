/**
 * Opening an RDP session in the system's own client (R15–R17): the backend commands
 * (src-tauri/src/rdp/mod.rs `rdp_native_client`, `rdp_launch_native`) and what the user is told
 * about their results and errors, always translated (never a raw error kind).
 */
import { invoke } from "@tauri-apps/api/core";
import { t } from "../../i18n/i18n";
import { SAVED_PASSWORD_FAILURE, type SavedPasswordFailure } from "../sessions/passwordFlow";
import type { RdpTarget } from "../sessions/types";

/** A client as the backend names it: its label, and what is run (a path, `flatpak run <id>`, an app bundle). */
export interface NativeClientInfo {
  label: string;
  path: string;
}

/** What became of the password in a launch (see `CredentialUse` in native.rs). */
export const NATIVE_CREDENTIALS = {
  /** Handed to the client (FreeRDP and Thincast on stdin, mstsc through a temporary credential). */
  PASSED: "passed",
  /** mstsc signs in with the credential the user saved in Windows for the host; the given password was not used. */
  EXISTING: "existing",
  /** Nothing was handed over: the client asks for the password itself. */
  PROMPT: "prompt",
} as const;
export type NativeCredentials = (typeof NATIVE_CREDENTIALS)[keyof typeof NATIVE_CREDENTIALS];

export interface NativeLaunched {
  client: NativeClientInfo;
  credentials: NativeCredentials;
}

export interface NativeLaunchRequest {
  target: RdpTarget;
  /** The saved session, whose saved password the backend may use. */
  sessionId?: string;
  /** A typed password; sent only when one was typed. */
  password?: string;
  /** The client set in Settings → Connections; blank means "discover". */
  clientPath?: string;
}

/** The error kinds `rdp_launch_native` and `rdp_native_client` answer with (`NativeError` in native.rs). */
export const NATIVE_ERROR = {
  INVALID_FIELD: "invalidField",
  NO_CLIENT: "noClient",
  CLIENT_NOT_FOUND: "clientNotFound",
  FILE: "file",
  LAUNCH: "launch",
  CREDENTIAL: "credential",
  PASSWORD_REQUIRED: "passwordRequired",
  USERNAME_REQUIRED: "usernameRequired",
  /** FreeRDP without a dialog, with a gateway user other than the session's: it cannot ask for that password. */
  GATEWAY_PASSWORD_REQUIRED: "gatewayPasswordRequired",
} as const;

/** A tagged backend error; `kind` may be one a newer backend added. */
export interface NativeError {
  kind: string;
  field?: string;
  reason?: string;
  path?: string;
  message?: string;
}

/** The backend error in `err`, or null when it is not one (a plain string, nothing). */
export function nativeErrorOf(err: unknown): NativeError | null {
  if (typeof err !== "object" || err === null) return null;
  const kind = (err as { kind?: unknown }).kind;
  return typeof kind === "string" ? (err as NativeError) : null;
}

/** Whether `err` is the backend error `kind`. */
export const isNativeError = (err: unknown, kind: string) => nativeErrorOf(err)?.kind === kind;

/** Whether `path` is absolute on any system: `/…`, `C:\…` or `C:/…`, or a UNC path `\\server\…`. */
export const isAbsoluteClientPath = (path: string) => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path);

/** The client "Open in native client" would use: the one at `clientPath` when set, else the one found; null for none. */
export async function nativeClientFor(clientPath: string): Promise<NativeClientInfo | null> {
  const path = clientPath.trim();
  const client = await invoke<NativeClientInfo | null>("rdp_native_client", path ? { clientPath: path } : {});
  return client ?? null;
}

/** Opens `target` in the native client; the password and client path go only when given. */
export function launchNative({ target, sessionId, password, clientPath }: NativeLaunchRequest): Promise<NativeLaunched> {
  const path = clientPath?.trim();
  const request = {
    target,
    ...(sessionId ? { sessionId } : {}),
    ...(password ? { password } : {}),
    ...(path ? { clientPath: path } : {}),
  };
  return invoke<NativeLaunched>("rdp_launch_native", { request });
}

/** Where the session opened, and whose password the client uses; `sentence` when a note follows it. */
function openedText({ client, credentials }: NativeLaunched, sentence: boolean): string {
  if (credentials === NATIVE_CREDENTIALS.EXISTING) return t("rdp.native.existingCredential", { client: client.label });
  if (credentials === NATIVE_CREDENTIALS.PROMPT) return t("rdp.native.clientPrompts", { client: client.label });
  return t(sentence ? "rdp.native.openedSentence" : "rdp.native.opened", { client: client.label });
}

/**
 * Whether `client` is FreeRDP or built on it (Thincast), as the backend labels them: those are
 * restricted to NLA unless the session allows logins without it (src-tauri/src/rdp/native.rs).
 */
const isFreeRdpBased = (client: NativeClientInfo) => /^(?:FreeRDP|Thincast)\b/.test(client.label);

/**
 * What the user is told after a launch: where it opened, and whose password the client uses. A
 * FreeRDP-based client of a session that does not allow logins without NLA (`allowNonNla` false)
 * refuses servers without NLA, and its window just closes: the notice says so and names the fix.
 */
export function nativeLaunchedText(launched: NativeLaunched, allowNonNla: boolean): string {
  if (allowNonNla || !isFreeRdpBased(launched.client)) return openedText(launched, false);
  return `${openedText(launched, true)} ${t("rdp.native.nlaOnly", { setting: t("rdp.form.allowNonNla") })}`;
}

const FIELDS = ["host", "port", "username", "domain", "resolution", "scale", "performance", "gateway", "gatewayUser"] as const;
type NativeField = (typeof FIELDS)[number];
const isNativeField = (field: unknown): field is NativeField => (FIELDS as readonly unknown[]).includes(field);

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** The translated text of a backend error; an unknown kind, or anything else, gets the generic one. */
export function nativeErrorText(err: unknown): string {
  const error = nativeErrorOf(err);
  switch (error?.kind) {
    case NATIVE_ERROR.INVALID_FIELD:
      if (error.field === "password") return t("rdp.native.error.passwordLineBreak");
      return isNativeField(error.field)
        ? t("rdp.native.error.invalidField", { field: t(`rdp.native.fields.${error.field}`) })
        : t("rdp.native.error.invalidSetting");
    case NATIVE_ERROR.NO_CLIENT:
      return t("rdp.native.error.noClient");
    case NATIVE_ERROR.CLIENT_NOT_FOUND:
      return t("rdp.native.error.clientNotFound", { path: text(error.path) });
    case NATIVE_ERROR.FILE:
      return t("rdp.native.error.file", { message: text(error.message) });
    case NATIVE_ERROR.LAUNCH:
      return t("rdp.native.error.launch", { message: text(error.message) });
    case NATIVE_ERROR.CREDENTIAL:
      return t("rdp.native.error.credential", { message: text(error.message) });
    case NATIVE_ERROR.PASSWORD_REQUIRED:
      return t("rdp.native.error.passwordRequired");
    case NATIVE_ERROR.USERNAME_REQUIRED:
      return t("rdp.native.error.usernameRequired");
    case NATIVE_ERROR.GATEWAY_PASSWORD_REQUIRED:
      return t("rdp.native.error.gatewayPasswordRequired");
    default:
      return t("rdp.native.error.generic");
  }
}

/**
 * The native launcher's error predicate for the generic password flow: `passwordRequired` (the
 * client cannot ask) is a missing password the prompt fixes; nothing else is.
 */
export function nativePasswordFailure(err: unknown): SavedPasswordFailure | null {
  return isNativeError(err, NATIVE_ERROR.PASSWORD_REQUIRED) ? SAVED_PASSWORD_FAILURE.MISSING : null;
}
