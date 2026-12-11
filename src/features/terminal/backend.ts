import { Channel, invoke } from "@tauri-apps/api/core";
import type { JumpTarget, LocalTarget, PasswordStorage, SessionTarget, SshAuth, SshTarget } from "../sessions/types";
import { moshBackend } from "../mosh/moshBackend";
import { serialBackend } from "../serial/serialBackend";
import { telnetBackend } from "../telnet/telnetBackend";
import type { ZmodemNotice } from "./zmodem";

export type TerminalEvent =
  /** First event: the session's share tap (see `share_start`). */
  | { event: "tap"; data: number }
  | { event: "output"; data: string }
  /** Output of a shared session, with its number for the pane's snapshots. */
  | { event: "sharedOutput"; data: { data: string; seq: number } }
  | { event: "exit"; data: number | null }
  /** SSH only, instead of `exit`: the connection went away under the session (no exit status). */
  | { event: "lost" }
  /** A ZMODEM transfer started by `sz`/`rz` on the other end (not in Mosh sessions). */
  | { event: "zmodem"; data: ZmodemNotice }
  /** Last event of a pane whose tab moved to another window: the rest goes there. */
  | { event: "detached" };

export interface StartOptions {
  cols: number;
  rows: number;
  /** SSH and Mosh (its SSH login) only: fingerprint the user accepted for an unknown host. */
  trustedFingerprint?: string;
  /** SSH only: replaces the target's auth (e.g. a password typed after the saved one failed). */
  auth?: SshAuth;
  /** SSH only: replaces the target's saved-password request. */
  storage?: PasswordStorage;
  /** SSH only: replaces the target's jump hosts (e.g. after trusting one of them). */
  jumps?: JumpTarget[];
  /** Local only: false starts the shell without its prompt marks (Settings → Terminal). */
  shellIntegration?: boolean;
}

/** One kind of terminal session (local PTY, SSH, ...) behind the Rust commands. */
export interface TerminalBackend {
  start(options: StartOptions, onEvent: (event: TerminalEvent) => void): Promise<number>;
  write(id: number, data: string): Promise<void>;
  resize(id: number, cols: number, rows: number): Promise<void>;
  close(id: number): Promise<void>;
  /**
   * SSH only: whether the server still answers; one that does not is ended as lost (the
   * `lost` event follows).
   */
  probe?(id: number): Promise<boolean>;
}

/** Pauses or resumes reading the session of share tap `tap` (see `flowControl.ts`). */
export function setTerminalFlow(tap: number, paused: boolean, pending?: number) {
  return invoke<void>("terminal_flow", { tap, paused, pending });
}

function channelFor(onEvent: (event: TerminalEvent) => void) {
  const channel = new Channel<TerminalEvent>();
  channel.onmessage = onEvent;
  return channel;
}

/**
 * The session of share tap `tap` leaves this window (its tab moves to another one): it ends its
 * events with `detached`. Resolves to false when the session no longer runs.
 */
export function detachTerminal(tap: number) {
  return invoke<boolean>("terminal_detach", { tap });
}

/** This window takes the session of share tap `tap`: its tap, what it printed meanwhile, then its events. */
export function attachTerminal(tap: number, onEvent: (event: TerminalEvent) => void) {
  return invoke<void>("terminal_attach", { tap, onEvent: channelFor(onEvent) });
}

function commands(prefix: "pty" | "ssh") {
  return {
    write: (id: number, data: string) => invoke<void>(`${prefix}_write`, { id, data }),
    resize: (id: number, cols: number, rows: number) =>
      invoke<void>(`${prefix}_resize`, { id, cols, rows }),
    close: (id: number) => invoke<void>(`${prefix}_close`, { id }),
  };
}

/** The PTY request of a local target; blank fields are left out so the backend uses its defaults. */
function localRequest({ program, args, cwd }: LocalTarget, cols: number, rows: number, shellIntegration = true) {
  return {
    ...(program?.trim() ? { program: program.trim() } : {}),
    ...(args?.length ? { args } : {}),
    ...(cwd?.trim() ? { cwd: cwd.trim() } : {}),
    cols,
    rows,
    ...(shellIntegration ? {} : { shellIntegration: false }),
  };
}

function localBackend(target: LocalTarget): TerminalBackend {
  return {
    start: ({ cols, rows, shellIntegration }, onEvent) =>
      invoke<number>("pty_spawn", {
        request: localRequest(target, cols, rows, shellIntegration),
        onEvent: channelFor(onEvent),
      }),
    ...commands("pty"),
  };
}

function sshBackend(target: SshTarget): TerminalBackend {
  return {
    start: ({ cols, rows, trustedFingerprint, auth, storage, jumps }, onEvent) =>
      invoke<number>("ssh_connect", {
        request: {
          host: target.host,
          port: target.port,
          username: target.username,
          auth: auth ?? target.auth,
          cols,
          rows,
          trustedFingerprint: trustedFingerprint ?? null,
          jumps: jumps ?? target.jumps ?? [],
        },
        // Left out when none is asked for, so the backend opens the plain shell over TCP as before.
        ...(target.forwardAgent || target.tmuxSession || target.proxyCommand
          ? {
              options: {
                forwardAgent: target.forwardAgent === true,
                tmuxSession: target.tmuxSession ?? null,
                ...(target.proxyCommand ? { proxyCommand: target.proxyCommand } : {}),
              },
            }
          : {}),
        storage: storage ?? target.storage ?? null,
        onEvent: channelFor(onEvent),
      }),
    ...commands("ssh"),
    probe: (id) => invoke<boolean>("ssh_probe", { id }),
  };
}

export function backendFor(target: SessionTarget): TerminalBackend {
  switch (target.type) {
    case "local":
      return localBackend(target);
    case "ssh":
      return sshBackend(target);
    case "serial":
      return serialBackend(target);
    case "telnet":
      return telnetBackend(target);
    case "mosh":
      return moshBackend(target);
    case "shared":
      // A shared pane is drawn by SharedView, never by TerminalView.
      throw new Error("a shared pane has no terminal backend");
    case "rdp":
      // An RDP pane is a remote desktop, never a TerminalView.
      throw new Error("an RDP pane has no terminal backend");
    case "vnc":
      // A VNC pane is a remote desktop too, never a TerminalView.
      throw new Error("a VNC pane has no terminal backend");
  }
}
