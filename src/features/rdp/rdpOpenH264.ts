/**
 * Cisco's OpenH264 for Path B (S19b, PRD §12): the backend commands, the error kinds they answer,
 * and the preference that keeps a dismissed offer quiet.
 *
 * ```text
 * rdp_openh264_status    () -> { installed, supportedPlatform, version, binaryName?, downloadUrl? }
 * rdp_download_openh264  () -> the same status, from Cisco's pinned archive of this platform
 * rdp_remove_openh264    () -> the same status, with nothing installed
 * ```
 *
 * H.264 is covered by patents, so PlexusTerm never bundles a decoder: it is downloaded from
 * `ciscobinary.openh264.org`, verified against a pinned SHA-256 and loaded at runtime (S19a,
 * `src-tauri/src/rdp/openh264.rs`). The address itself comes from the backend, never from here:
 * the webview asks for a download, never for a URL. Nothing in this module downloads anything by
 * itself; only {@link rdpDownloadOpenH264} does, and only when a click calls it.
 */
import { invoke } from "@tauri-apps/api/core";
import type { AppKey } from "../../i18n/catalogs";
import { t } from "../../i18n/i18n";

/** What `rdp_openh264_status` answers (`openh264::Status`). */
export interface OpenH264Status {
  /** The pinned binary is installed, and Path B advertises AVC. */
  installed: boolean;
  /** Cisco publishes a binary for this platform, so a download can be offered. */
  supportedPlatform: boolean;
  /** The OpenH264 release the pinned binary belongs to, such as `2.7.0`. */
  version: string;
  /** The file name inside the install folder; absent on an unsupported platform. */
  binaryName?: string;
  /** The Cisco address the download reads; absent on an unsupported platform. */
  downloadUrl?: string;
}

/** Every way an install, a download or a removal can fail (`openh264::OpenH264Error`). */
export const OPENH264_ERROR = {
  UNSUPPORTED_PLATFORM: "unsupportedPlatform",
  TOO_LARGE: "tooLarge",
  ARCHIVE: "archive",
  CHECKSUM: "checksum",
  FILE: "file",
  NETWORK: "network",
} as const;

/** A refusal from the OpenH264 commands: a fixed code, never a URL, a path or the server's text. */
export interface OpenH264Error {
  kind: string;
  /** The fixed reason of `file` (`denied`, `unwritable`) and `network` (`timeout`, `body`…). */
  reason?: string;
}

/** The message of each fixed kind; anything else is a failure this module does not know. */
const ERROR_KEYS: Record<string, AppKey> = {
  [OPENH264_ERROR.UNSUPPORTED_PLATFORM]: "rdp.openH264.error.unsupportedPlatform",
  [OPENH264_ERROR.TOO_LARGE]: "rdp.openH264.error.tooLarge",
  [OPENH264_ERROR.ARCHIVE]: "rdp.openH264.error.archive",
  [OPENH264_ERROR.CHECKSUM]: "rdp.openH264.error.checksum",
  [OPENH264_ERROR.FILE]: "rdp.openH264.error.file",
  [OPENH264_ERROR.NETWORK]: "rdp.openH264.error.network",
};

/**
 * The key of the preference that keeps the pane from offering OpenH264 again (S19b): **Not now**
 * silences the offer for the following sessions, while Settings always allows downloading.
 */
export const OPENH264_PROMPT_DISMISSED_KEY = "rdp.openH264.promptDismissed";

const string = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** `value` as a status, or a throw: an answer that is not one must not read as "not installed". */
function statusOf(value: unknown): OpenH264Status {
  if (typeof value !== "object" || value === null) throw new Error("rdp_openh264_status: unexpected answer");
  const { installed, supportedPlatform, version, binaryName, downloadUrl } = value as Record<string, unknown>;
  if (typeof installed !== "boolean" || typeof supportedPlatform !== "boolean" || typeof version !== "string") {
    throw new Error("rdp_openh264_status: unexpected answer");
  }
  return {
    installed,
    supportedPlatform,
    version,
    ...(string(binaryName) !== undefined ? { binaryName: string(binaryName) } : {}),
    ...(string(downloadUrl) !== undefined ? { downloadUrl: string(downloadUrl) } : {}),
  };
}

/** Whether the verified Cisco OpenH264 library is installed, and where it would come from. */
export async function rdpOpenH264Status(): Promise<OpenH264Status> {
  return statusOf(await invoke<unknown>("rdp_openh264_status"));
}

/**
 * Downloads this platform's pinned Cisco archive, checks its SHA-256 and installs it. The one
 * command that fetches anything, and only the pinned address is ever read.
 */
export async function rdpDownloadOpenH264(): Promise<OpenH264Status> {
  return statusOf(await invoke<unknown>("rdp_download_openh264"));
}

/** Removes the installed library; the next session advertises AVC disabled again. */
export async function rdpRemoveOpenH264(): Promise<OpenH264Status> {
  return statusOf(await invoke<unknown>("rdp_remove_openh264"));
}

/** The fixed kind of an OpenH264 refusal, or null when `err` is not one. */
export function openH264ErrorOf(err: unknown): string | null {
  const kind = (err as { kind?: unknown } | null)?.kind;
  return typeof kind === "string" ? kind : null;
}

/**
 * Why an OpenH264 command failed, in the user's language. The message never carries the backend's
 * own text (it may name a path) and never the address of the download.
 */
export function openH264ErrorText(err: unknown): string {
  const kind = openH264ErrorOf(err);
  const key = kind === null ? undefined : ERROR_KEYS[kind];
  return t(key ?? "rdp.openH264.error.generic");
}

/** Whether the pane's OpenH264 offer was dismissed before (S19b). */
export function isOpenH264PromptDismissed(): boolean {
  try {
    return globalThis.localStorage?.getItem(OPENH264_PROMPT_DISMISSED_KEY) === "1";
  } catch {
    // A window that refuses storage offers it again rather than never: the offer is not a download.
    return false;
  }
}

/** **Not now**: later sessions do not offer OpenH264 again (Settings still does). */
export function dismissOpenH264Prompt(): void {
  try {
    globalThis.localStorage?.setItem(OPENH264_PROMPT_DISMISSED_KEY, "1");
  } catch {
    // Nothing to remember the preference in: the offer comes back next session.
  }
}

/** Forgets the dismissal: the offer shows again (it was installed, or the preference is reset). */
export function clearOpenH264PromptDismissed(): void {
  try {
    globalThis.localStorage?.removeItem(OPENH264_PROMPT_DISMISSED_KEY);
  } catch {
    // As above: nothing was stored to forget.
  }
}
