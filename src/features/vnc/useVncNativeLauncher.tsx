import { useEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { t } from "../../i18n/i18n";
import { PasswordPrompt } from "../sessions/PasswordPrompt";
import { storageFor } from "../sessions/passwordFlow";
import type { LibrarySession, SavedSession } from "../sessions/library";
import { vncAddress, type VncTarget } from "../sessions/types";
import { HostKeyPrompt } from "../ssh/HostKeyPrompt";
import { DIAG_PROTOCOL, diagError, diagWarn, errorFacts } from "../rdp/remoteDiag";
import { isVncNoClient, launchVncNative, vncNativeClientFor, vncNativeErrorText, vncNativeLaunchedText, type VncNativeClientInfo } from "./vncNative";
import { VNC_ERROR, VNC_TUNNEL_REASON, vncErrorOf } from "./vncSession";
import { patchVncTunnel, vncTunnelFor, vncTunnelHop, vncTunnelHopLabel, type VncTunnel } from "./vncTunnel";

/** How a launch ended, when the caller acts on it. */
export interface VncNativeLaunchHandlers {
  /** No VNC viewer was found (R15); without it the error is shown as a notice. */
  onNoClient?: () => void;
  /**
   * The tunnel's SSH session (or its jump chain) no longer resolves (R5a): called after the notice
   * says so, to open the session's editor. Nothing is launched.
   */
  onTunnelMissing?: () => void;
}

/** What a launch waits for from the user: a tunnel's SSH host key or password (R5a). */
type PromptRequest =
  | { kind: "hostKey"; host: string; fingerprint: string; hop?: number }
  | { kind: "password"; label: string; rejected: boolean };

/** The user's answer: trust (true), a typed password, or null when cancelled. */
type PromptAnswer = true | { password: string; remember: boolean | undefined } | null;

interface PendingPrompt {
  /** Tells prompts apart, so each one starts empty. */
  id: number;
  request: PromptRequest;
  resolve: (answer: PromptAnswer) => void;
}

/**
 * How many times one launch may go back to the user (host keys and passwords of every hop) before
 * it gives up: a chain of three jump hosts each asking twice stays inside it.
 */
const MAX_ROUNDS = 10;

/**
 * Opens VNC sessions in the system's VNC viewer (V10, R15–R16) and says where they opened. A
 * tunnelled session (`security: "ssh-tunnel"`) is resolved from the library like the embedded
 * pane's, and the backend's SSH questions are asked with the same prompts: an unknown host key with
 * SSH's host-key prompt, a missing or rejected SSH password with the password prompt, the typed
 * password living only in the next attempt's tunnel (the keyring keeps it only when the box is
 * ticked). The VNC password is never asked here: TigerVNC gets the saved one from the backend, and
 * every viewer asks for it itself otherwise. Failures are logged by code only (S21): never a
 * password, a fingerprint or a host key.
 */
export function useVncNativeLauncher(
  clientPath: string,
  sessions: readonly LibrarySession[],
  onNotice: (text: string) => void,
) {
  const pending = useRef<readonly PendingPrompt[]>([]);
  const [, revise] = useReducer((count: number) => count + 1, 0);
  const mounted = useRef(false);
  const nextId = useRef(0);
  const noticeRef = useRef(onNotice);
  noticeRef.current = onNotice;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const clientPathRef = useRef(clientPath);
  clientPathRef.current = clientPath;

  const setPending = (queue: readonly PendingPrompt[]) => {
    pending.current = queue;
    revise();
  };

  const ask = (request: PromptRequest) =>
    new Promise<PromptAnswer>((resolve) => {
      if (!mounted.current) return resolve(null);
      nextId.current += 1;
      setPending([...pending.current, { id: nextId.current, request, resolve }]);
    });

  const answer = (prompt: PendingPrompt, value: PromptAnswer) => {
    setPending(pending.current.filter((queued) => queued.id !== prompt.id));
    prompt.resolve(value);
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const left = pending.current;
      pending.current = [];
      for (const prompt of left) prompt.resolve(null);
    };
  }, []);

  const launch = async (target: VncTarget, sessionId: string | undefined, handlers: VncNativeLaunchHandlers = {}) => {
    const notice = (text: string) => noticeRef.current(text);
    /** The session a log line names: `host:port`, never a user name or a password (S21). */
    const logAddress = vncAddress(target, true);
    let tunnel: VncTunnel | undefined;
    let hops: SavedSession[] = [];
    if (target.security === "ssh-tunnel") {
      const resolved = await vncTunnelFor(sessionsRef.current, target);
      if (!resolved.ok) {
        diagError(DIAG_PROTOCOL.VNC, `the native client could not open ${logAddress} (kind=sshTunnel reason=${resolved.reason})`);
        notice(t("vnc.form.tunnelMissing"));
        handlers.onTunnelMissing?.();
        return;
      }
      tunnel = resolved.tunnel;
      hops = resolved.hops;
    }
    /** The hops whose password was typed: a refusal after it says the password was wrong. */
    const typed = new Set<number>();
    for (let round = 0; round <= MAX_ROUNDS; round += 1) {
      try {
        const launched = await launchVncNative({
          target,
          ...(sessionId ? { sessionId } : {}),
          clientPath: clientPathRef.current,
          ...(tunnel ? { tunnel } : {}),
        });
        notice(vncNativeLaunchedText(launched));
        return;
      } catch (err) {
        const error = vncErrorOf(err);
        const facts = errorFacts(DIAG_PROTOCOL.VNC, err);
        const lastRound = round === MAX_ROUNDS;
        if (!lastRound && tunnel && error?.kind === VNC_ERROR.SSH_HOST_KEY && error.fingerprint) {
          diagWarn(DIAG_PROTOCOL.VNC, `the native client's tunnel to ${logAddress} asked to trust a host key (${facts})`);
          const trusted = await ask({ kind: "hostKey", host: error.host ?? "", fingerprint: error.fingerprint, ...(error.hop !== undefined ? { hop: error.hop } : {}) });
          if (trusted !== true) return;
          tunnel = patchVncTunnel(tunnel, error.hop ?? 0, { trustedFingerprint: error.fingerprint });
          continue;
        }
        const needsPassword =
          error?.kind === VNC_ERROR.SSH_AUTH_FAILED ||
          (error?.kind === VNC_ERROR.SSH_TUNNEL && error.reason === VNC_TUNNEL_REASON.SECRET_MISSING);
        if (!lastRound && tunnel && needsPassword) {
          const hop = error?.hop ?? 0;
          diagWarn(DIAG_PROTOCOL.VNC, `the native client's tunnel to ${logAddress} asked for the SSH password (${facts})`);
          const reply = await ask({
            kind: "password",
            label: vncTunnelHopLabel(hops, hop) || logAddress,
            rejected: error?.kind === VNC_ERROR.SSH_AUTH_FAILED && typed.has(hop),
          });
          if (reply === null || reply === true) return;
          typed.add(hop);
          const endpoint = vncTunnelHop(hops, hop);
          const storage = endpoint ? storageFor(endpoint, reply.remember, false) : undefined;
          tunnel = patchVncTunnel(tunnel, hop, { auth: { method: "password", password: reply.password }, ...(storage ? { storage } : {}) });
          continue;
        }
        // S21: the launch failed. The address and the error's codes are logged; never a password.
        diagError(DIAG_PROTOCOL.VNC, `the native client could not open ${logAddress} (${facts})`);
        if (isVncNoClient(err) && handlers.onNoClient) return handlers.onNoClient();
        notice(vncNativeErrorText(err));
        return;
      }
    }
  };

  const prompt = pending.current[0];
  let element: ReactNode = null;
  if (prompt?.request.kind === "hostKey") {
    const { host, fingerprint, hop } = prompt.request;
    element = (
      <HostKeyPrompt
        key={prompt.id}
        host={host}
        fingerprint={fingerprint}
        otherKnownKeys={[]}
        {...(hop !== undefined ? { via: t("vnc.tunnel.jumpHop", { hop }) } : {})}
        onTrust={() => answer(prompt, true)}
        onCancel={() => answer(prompt, null)}
      />
    );
  } else if (prompt?.request.kind === "password") {
    element = (
      <PasswordPrompt
        key={prompt.id}
        label={prompt.request.label}
        {...(prompt.request.rejected ? { error: t("vnc.error.sshAuthFailed") } : {})}
        remember={{ initial: false }}
        onSubmit={(password, remember) => answer(prompt, { password, remember })}
        onCancel={() => answer(prompt, null)}
      />
    );
  }

  return { launch, prompt: element };
}

/**
 * The VNC viewer "Open in native client" would use (R15): its info, null when none is found, or
 * undefined while unknown (not asked yet, or the check failed). Only asked while `wanted`.
 */
export function useVncNativeClient(clientPath: string, wanted: boolean): VncNativeClientInfo | null | undefined {
  const [client, setClient] = useState<VncNativeClientInfo | null | undefined>(undefined);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    vncNativeClientFor(clientPath)
      .then((found) => live && setClient(found))
      .catch(() => live && setClient(undefined));
    return () => {
      live = false;
    };
  }, [clientPath, wanted]);
  return client;
}
