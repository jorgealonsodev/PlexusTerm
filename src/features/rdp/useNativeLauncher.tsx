import { useEffect, useRef, useState, type ReactNode } from "react";
import { t } from "../../i18n/i18n";
import { SAVED_PASSWORD_FAILURE } from "../sessions/passwordFlow";
import { PasswordPrompt } from "../sessions/PasswordPrompt";
import { rdpAddress, type RdpTarget } from "../sessions/types";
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
  /** The client needs a user name the session lacks; without it the error is shown. */
  onUsernameRequired?: (message: string) => void;
}

interface PendingPrompt {
  label: string;
  resolve: (password: string | null) => void;
}

/**
 * Opens RDP sessions in the system's client (R15–R17) and says where it opened. When the client
 * cannot ask for the password itself (`passwordRequired`), the password prompt asks for it once and
 * the launch is retried with it; it is never saved (the native launch request carries no storage).
 */
export function useNativeLauncher(clientPath: string, onNotice: (text: string) => void) {
  const [prompt, setPrompt] = useState<PendingPrompt | null>(null);
  const noticeRef = useRef(onNotice);
  noticeRef.current = onNotice;

  const askPassword = (label: string) =>
    new Promise<string | null>((resolve) => setPrompt({ label, resolve }));

  const launch = async (target: RdpTarget, sessionId: string | undefined, handlers: NativeLaunchHandlers = {}) => {
    const notice = (text: string) => noticeRef.current(text);
    const attempt = (password?: string) => launchNative({ target, sessionId, password, clientPath });
    const failed = (err: unknown) => {
      if (isNativeError(err, NATIVE_ERROR.NO_CLIENT) && handlers.onNoClient) return handlers.onNoClient();
      if (isNativeError(err, NATIVE_ERROR.USERNAME_REQUIRED) && handlers.onUsernameRequired) {
        return handlers.onUsernameRequired(t("rdp.native.usernameRequiredEdit"));
      }
      notice(nativeErrorText(err));
    };
    try {
      notice(nativeLaunchedText(await attempt()));
      return;
    } catch (err) {
      // Only a missing password is asked for, and only once: a second refusal is shown.
      if (nativePasswordFailure(err) !== SAVED_PASSWORD_FAILURE.MISSING) return failed(err);
    }
    const password = await askPassword(rdpAddress(target));
    if (password === null) return;
    try {
      notice(nativeLaunchedText(await attempt(password)));
    } catch (err) {
      failed(err);
    }
  };

  const element: ReactNode = prompt && (
    <PasswordPrompt
      label={prompt.label}
      onSubmit={(password) => {
        setPrompt(null);
        prompt.resolve(password);
      }}
      onCancel={() => {
        setPrompt(null);
        prompt.resolve(null);
      }}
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
