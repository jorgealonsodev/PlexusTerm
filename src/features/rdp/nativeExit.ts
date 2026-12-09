/**
 * A native client that fails right after starting (`rdp-native-exited`, src-tauri/src/rdp/mod.rs):
 * the payload's shape, and the notice the launching window shows. It is what replaced the NLA
 * sentence that "Opened in <client>" carried for every FreeRDP launch (T5): the backend now names
 * the failure, so only a real negotiation failure explains NLA.
 */
import { t } from "../../i18n/i18n";

/** The event the backend sends to the window that called `rdp_launch_native` (`NATIVE_EXITED_EVENT`). */
export const NATIVE_EXITED_EVENT = "rdp-native-exited";

/** FreeRDP's `XF_EXIT_NEGO_FAILURE`: the security negotiation failed (its exit codes start at 128). */
export const NEGOTIATION_FAILED_EXIT_CODE = 133;

/** A native client that exited with a failure within 10 s of starting (`native::EarlyExit`). */
export interface NativeExit {
  /** The client's label, as the launch reported it. */
  client: string;
  /** The exit code; null when a signal ended it. */
  code: number | null;
  /** The signal's name (`SIGKILL`); null when it exited with a code. */
  signal: string | null;
  /** How long it ran, in seconds, with one decimal. */
  seconds: number;
  /** The saved session the launch was for; absent when it had none. */
  sessionId?: string;
}

/**
 * The event's payload as a `NativeExit`, or null when it is not one (another backend's shape): a
 * payload carrying neither an exit code nor a signal, or both, is never shown as one of them.
 */
export function nativeExitOf(payload: unknown): NativeExit | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { client, code, signal, seconds, sessionId } = payload as Record<string, unknown>;
  if (typeof client !== "string" || typeof seconds !== "number") return null;
  if ((code === null) === (signal === null)) return null;
  if (!(code === null || typeof code === "number") || !(signal === null || typeof signal === "string")) return null;
  return { client, code, signal, seconds, ...(typeof sessionId === "string" ? { sessionId } : {}) };
}

/** What the library knows of the session the client was opened for. */
export interface ExitSession {
  id: string;
  allowNonNla: boolean;
}

/** What the notice may know of that session. */
export interface ExitContext {
  /** The saved session as it is saved now; null when it is gone, or the library is not loaded. */
  session: ExitSession | null;
  /** Whether the library can be edited now: only then is the session offered to edit. */
  editable: boolean;
}

/** The notice, and the session it offers to edit (absent when editing would not help). */
export interface NativeExitNotice {
  text: string;
  sessionId?: string;
}

/**
 * What the user is told: which client closed right away, and how (its exit code, or the signal that
 * ended it). FreeRDP's security negotiation failure gets one more sentence: the session refuses
 * logins without NLA and the server may need them allowed (offering the session for editing), or
 * the session allows them and the server refused what it was offered. Nothing else is guessed.
 */
export function nativeExitNotice(exit: NativeExit, { session, editable }: ExitContext): NativeExitNotice {
  const closed =
    exit.code === null
      ? t("rdp.native.exit.closedSignal", { client: exit.client, signal: exit.signal ?? "" })
      : t("rdp.native.exit.closedCode", { client: exit.client, code: exit.code });
  if (exit.code !== NEGOTIATION_FAILED_EXIT_CODE || !session) return { text: closed };
  if (session.allowNonNla) return { text: `${closed} ${t("rdp.native.exit.securityRefused")}` };
  const nla = t("rdp.native.exit.nlaRefused", { setting: t("rdp.form.allowNonNla") });
  return { text: `${closed} ${nla}`, ...(editable ? { sessionId: session.id } : {}) };
}
