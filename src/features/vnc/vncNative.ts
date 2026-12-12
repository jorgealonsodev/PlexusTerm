/**
 * Opening a VNC session in the system's own VNC viewer (V10, R15–R16): the backend commands
 * (`src-tauri/src/vnc/mod.rs` `vnc_native_client`, `vnc_launch_native`, `native.rs`), the event a
 * viewer that closes right away sends, and what the user is told, always translated (never a raw
 * error kind or backend text).
 *
 * The request never carries a password: the backend reads a saved one from the keyring and hands it
 * to TigerVNC only, in the child's environment (R16); every other viewer asks for it itself. A
 * tunnelled session's SSH login travels in `tunnel`, as `vnc_connect`'s does (`vncTunnel.ts`).
 */
import { invoke } from "@tauri-apps/api/core";
import { t } from "../../i18n/i18n";
import type { NativeExit } from "../rdp/nativeExit";
import type { VncTarget } from "../sessions/types";
import { VNC_ERROR, vncErrorOf, vncErrorText } from "./vncSession";
import type { VncTunnel } from "./vncTunnel";

/** The event the backend sends to the window that called `vnc_launch_native` (`NATIVE_EXITED_EVENT`). */
export const VNC_NATIVE_EXITED_EVENT = "vnc-native-exited";

/** The viewer families the backend tells apart (`VncClientKind` in native.rs). */
export const VNC_CLIENT_KIND = {
  TIGER_VNC: "tigerVnc",
  TURBO_VNC: "turboVnc",
  REAL_VNC: "realVnc",
  REMMINA: "remmina",
  SCREEN_SHARING: "screenSharing",
  GENERIC: "generic",
} as const;

/** A VNC viewer as the backend names it (`NativeVncClientInfo`); `kind` may be one a newer backend added. */
export interface VncNativeClientInfo {
  kind: string;
  label: string;
  path: string;
  /** Only TigerVNC receives the saved password (in its environment, never argv, R16). */
  takesPassword: boolean;
}

/** What became of the saved password in a launch (`VncCredentialUse` in native.rs). */
export const VNC_NATIVE_CREDENTIALS = {
  /** Handed to TigerVNC in its environment. */
  PASSED: "passed",
  /** Nothing was handed over: the viewer asks for the password itself. */
  PROMPT: "prompt",
} as const;
export type VncNativeCredentials = (typeof VNC_NATIVE_CREDENTIALS)[keyof typeof VNC_NATIVE_CREDENTIALS];

export interface VncNativeLaunched {
  client: VncNativeClientInfo;
  credentials: VncNativeCredentials;
}

export interface VncNativeLaunchRequest {
  target: VncTarget;
  /** The saved session, whose saved password the backend may hand to TigerVNC. */
  sessionId?: string;
  /** The VNC client set in Settings → Connections; blank means "discover". */
  clientPath?: string;
  /** R5a: the saved SSH session `tunnelVia` names, for the local forward the viewer connects to. */
  tunnel?: VncTunnel;
}

/** The feature code of a launch that found no viewer (`VncError::Unavailable`). */
const NO_CLIENT_FEATURE = "nativeClient";

/** The client "Open in native client" would use: the one at `clientPath` when set, else the one found; null for none. */
export async function vncNativeClientFor(clientPath: string): Promise<VncNativeClientInfo | null> {
  const path = clientPath.trim();
  const client = await invoke<VncNativeClientInfo | null>("vnc_native_client", path ? { clientPath: path } : {});
  return client ?? null;
}

/** Opens `target` in the native VNC viewer; the session, client path and tunnel go only when given. */
export function launchVncNative({ target, sessionId, clientPath, tunnel }: VncNativeLaunchRequest): Promise<VncNativeLaunched> {
  const path = clientPath?.trim();
  const request = {
    target,
    ...(sessionId ? { sessionId } : {}),
    ...(path ? { clientPath: path } : {}),
    ...(tunnel ? { tunnel } : {}),
  };
  return invoke<VncNativeLaunched>("vnc_launch_native", { request });
}

/** Whether `err` says no VNC viewer was found (R15). */
export function isVncNoClient(err: unknown): boolean {
  const error = vncErrorOf(err);
  return error?.kind === VNC_ERROR.UNAVAILABLE && error.feature === NO_CLIENT_FEATURE;
}

/**
 * What the user is told after a launch: where it opened, whether the viewer asks for the password,
 * and that the embedded viewer's certificate pin does not apply to it (R15).
 */
export function vncNativeLaunchedText({ client, credentials }: VncNativeLaunched): string {
  const opened =
    credentials === VNC_NATIVE_CREDENTIALS.PASSED
      ? t("vnc.native.opened", { client: client.label })
      : t("vnc.native.clientPrompts", { client: client.label });
  return `${opened} ${t("vnc.native.pinNote")}`;
}

const FIELDS = ["host", "port", "username", "tunnelVia"] as const;
type NativeField = (typeof FIELDS)[number];
const isNativeField = (field: unknown): field is NativeField => (FIELDS as readonly unknown[]).includes(field);

/** The translated text of a launch error; an unknown kind, or anything else, gets the generic one. */
export function vncNativeErrorText(err: unknown): string {
  const error = vncErrorOf(err);
  switch (error?.kind) {
    case VNC_ERROR.UNAVAILABLE:
      return error.feature === NO_CLIENT_FEATURE ? t("vnc.native.error.noClient") : t("vnc.native.error.generic");
    case VNC_ERROR.INVALID_FIELD:
      if (error.field === "clientPath") return t("vnc.native.error.clientPath");
      if (error.field === "password") return t("vnc.native.error.passwordControl");
      return isNativeField(error.field)
        ? t("vnc.native.error.invalidField", { field: t(`vnc.native.fields.${error.field}`) })
        : t("vnc.native.error.invalidSetting");
    case VNC_ERROR.CONNECTION:
      return error.reason === "launch" ? t("vnc.native.error.launch") : t("vnc.native.error.generic");
    // R5b: a viewer that cannot be kept from clear text is not started for a public peer.
    case VNC_ERROR.INSECURE_PEER:
      return t("vnc.native.error.insecurePeer");
    // R5a: the tunnel's SSH failures read exactly as the embedded pane's.
    case VNC_ERROR.SSH_HOST_KEY:
    case VNC_ERROR.SSH_HOST_KEY_CHANGED:
    case VNC_ERROR.SSH_AUTH_FAILED:
    case VNC_ERROR.SSH_TUNNEL:
      return vncErrorText(error);
    default:
      return t("vnc.native.error.generic");
  }
}

/** Which VNC viewer closed right away, and how: its exit code, or the signal that ended it. */
export function vncNativeExitText(exit: NativeExit): string {
  return exit.code === null
    ? t("vnc.native.exit.closedSignal", { client: exit.client, signal: exit.signal ?? "" })
    : t("vnc.native.exit.closedCode", { client: exit.client, code: exit.code });
}
