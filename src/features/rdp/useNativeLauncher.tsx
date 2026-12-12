import { useEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { t } from "../../i18n/i18n";
import { SAVED_PASSWORD_FAILURE } from "../sessions/passwordFlow";
import { PasswordPrompt } from "../sessions/PasswordPrompt";
import { rdpAddress, type RdpTarget } from "../sessions/types";
import { DIAG_PROTOCOL, diagError, diagWarn, errorFacts } from "./remoteDiag";
import {
  isNativeError,
  launchNative,
  nativeClientFor,
  nativeErrorText,
  nativeLaunchedText,
  nativePasswordFailure,
  NATIVE_ERROR,
  type NativeClientInfo,
} from "./nativeClient";

/** How a launch ended, when the caller acts on it. */
export interface NativeLaunchHandlers {
  /** No client was found (R16); without it the R16 message is shown. */
  onNoClient?: () => void;
  /**
   * The client needs a user name the session lacks: given the text for a dialog that asks for it,
   * answers whether one opened. When none did (or without it), the error is shown as a notice.
   */
  onUsernameRequired?: (editNotice: string) => boolean;
}

interface PendingPrompt {
  /** Tells prompts apart, so each one starts empty. */
  id: number;
  label: string;
  resolve: (password: string | null) => void;
}

/**
 * Opens RDP sessions in the system's client (R15–R17) and says where it opened. When the client
 * cannot ask for the password itself (`passwordRequired`), the password prompt asks for it once and
 * the launch is retried with it; it is never saved (the native launch request carries no storage).
 * Launches waiting for a password (Connect all on a folder) are asked for one after another, in the
 * order they asked: none replaces another, and each one's promise settles.
 */
export function useNativeLauncher(clientPath: string, onNotice: (text: string) => void) {
  /**
   * The launches waiting for a password, first on screen: the queue's only copy. It lives in a ref
   * because answering a prompt settles its launch at once, and unmounting settles the rest, which
   * render state cannot give; `revise` re-renders the prompt on screen when the queue changes.
   */
  const pending = useRef<readonly PendingPrompt[]>([]);
  const [, revise] = useReducer((count: number) => count + 1, 0);
  /** Whether the app is still there: a prompt asked for after it goes away is never enqueued. */
  const mounted = useRef(false);
  const nextId = useRef(0);
  const noticeRef = useRef(onNotice);
  noticeRef.current = onNotice;

  const setPending = (queue: readonly PendingPrompt[]) => {
    pending.current = queue;
    revise();
  };

  const askPassword = (label: string) =>
    new Promise<string | null>((resolve) => {
      // A refusal that arrives after the app went away settles as cancelled: no prompt stays pending.
      if (!mounted.current) return resolve(null);
      nextId.current += 1;
      setPending([...pending.current, { id: nextId.current, label, resolve }]);
    });

  /** Answers the prompt on screen (null: cancelled) and shows the next one. */
  const answer = (prompt: PendingPrompt, password: string | null) => {
    setPending(pending.current.filter((queued) => queued.id !== prompt.id));
    prompt.resolve(password);
  };

  // Launches still waiting when the app goes away end as cancelled: no promise stays pending.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const left = pending.current;
      pending.current = [];
      for (const prompt of left) prompt.resolve(null);
    };
  }, []);

  const launch = async (target: RdpTarget, sessionId: string | undefined, handlers: NativeLaunchHandlers = {}) => {
    const notice = (text: string) => noticeRef.current(text);
    /** The session a log line names: `host:port`, never a user name or a password (S21). */
    const logAddress = (session: RdpTarget) => rdpAddress({ host: session.host, port: session.port }, true);
    const attempt = (password?: string) => launchNative({ target, sessionId, password, clientPath });
    const launched = async (password?: string) => notice(nativeLaunchedText(await attempt(password)));
    const failed = (err: unknown) => {
      // S21: the launch failed. The client, its exit and the error's codes are logged; the
      // password, the connection file and its path are not.
      diagError(DIAG_PROTOCOL.RDP, `the native client could not open ${logAddress(target)} (${errorFacts(DIAG_PROTOCOL.RDP, err)})`);
      if (isNativeError(err, NATIVE_ERROR.NO_CLIENT) && handlers.onNoClient) return handlers.onNoClient();
      if (isNativeError(err, NATIVE_ERROR.USERNAME_REQUIRED) && handlers.onUsernameRequired?.(t("rdp.native.usernameRequiredEdit"))) {
        return;
      }
      notice(nativeErrorText(err));
    };
    try {
      await launched();
      return;
    } catch (err) {
      // Only a missing password is asked for, and only once: a second refusal is shown.
      if (nativePasswordFailure(err) !== SAVED_PASSWORD_FAILURE.MISSING) return failed(err);
    }
    const password = await askPassword(rdpAddress(target));
    if (password === null) return;
    try {
      await launched(password);
    } catch (err) {
      // PlexusTerm does not ask again, so this refusal does not say "type it when asked".
      if (nativePasswordFailure(err) === SAVED_PASSWORD_FAILURE.MISSING) {
        diagWarn(DIAG_PROTOCOL.RDP, `the native client asked for the password again (${logAddress(target)})`);
        notice(t("rdp.native.error.passwordStillRequired"));
      } else failed(err);
    }
  };

  const prompt = pending.current[0];
  const element: ReactNode = prompt && (
    <PasswordPrompt
      key={prompt.id}
      label={prompt.label}
      onSubmit={(password) => answer(prompt, password)}
      onCancel={() => answer(prompt, null)}
    />
  );

  return { launch, prompt: element };
}

/**
 * The client "Open in native client" would use (R16): its info, null when none is found, or
 * undefined while unknown (not asked yet, or the check failed). Only asked while `wanted`.
 */
export function useNativeClient(clientPath: string, wanted: boolean): NativeClientInfo | null | undefined {
  const [client, setClient] = useState<NativeClientInfo | null | undefined>(undefined);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    nativeClientFor(clientPath)
      .then((found) => live && setClient(found))
      .catch(() => live && setClient(undefined));
    return () => {
      live = false;
    };
  }, [clientPath, wanted]);
  return client;
}
