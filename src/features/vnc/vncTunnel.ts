/**
 * R5a: the SSH tunnel a VNC session runs through, resolved from the session library into exactly
 * the shape `vnc_connect` takes (`VncTunnel` in `src-tauri/src/vnc/tunnel.rs`): the saved SSH
 * target with its jump hosts, proxy command, the host key the user trusted and the login it uses.
 *
 * Nothing here holds a password of its own: a password login travels as
 * `{ method: "storedPassword", sessionId }`, which the backend reads from the keyring, and a typed
 * one replaces it only for the attempt it was typed for (R5a, R18). The hop numbers are the
 * backend's: 0 is the SSH target itself and n is jump host n, so an SSH error's `hop` patches the
 * same host it named.
 */
import { chainTarget, collectLogins, hopLabel, patchJump } from "../sessions/jumpHosts";
import { isSshSession, resolveChain, type LibrarySession, type SavedSession } from "../sessions/library";
import type { JumpTarget, PasswordStorage, SshAuth, SshTarget, VncTarget } from "../sessions/types";

/** The saved SSH session a VNC tunnel runs through, as `vnc_connect` takes it (`VncTunnel`). */
export interface VncTunnel {
  host: string;
  port: number;
  username: string;
  auth: SshAuth;
  /** Jump hosts to go through, outermost first. */
  jumps?: JumpTarget[];
  /** The saved session's proxy command (`ssh -W %h:%p …`), never with jump hosts. */
  proxyCommand?: string;
  /** The fingerprint the user trusted in R5a's host-key prompt, for the SSH target itself. */
  trustedFingerprint?: string;
  /** What the backend does with the SSH password after a successful login. */
  storage?: PasswordStorage;
}

/** Why a session has no tunnel to open (R5a). */
export const VNC_TUNNEL_STEP = {
  /** The session does not go through a tunnel at all (`security` is not `"ssh-tunnel"`). */
  NOT_TUNNEL: "notTunnel",
  /** `tunnelVia` names no saved SSH session (deleted, or not an SSH one). */
  MISSING: "missing",
  /** The SSH session's own chain of jump hosts cannot be resolved. */
  CHAIN: "chain",
} as const;

export type VncTunnelStepReason = (typeof VNC_TUNNEL_STEP)[keyof typeof VNC_TUNNEL_STEP];

/** The tunnel and the SSH chain it runs through (jump hosts first, the target last). */
export interface ResolvedVncTunnel {
  tunnel: VncTunnel;
  hops: SavedSession[];
}

export type VncTunnelResult =
  | ({ ok: true } & ResolvedVncTunnel)
  | { ok: false; reason: VncTunnelStepReason; message?: string };

/** One hop's answer from a prompt: a host key the user trusted, and a login they typed. */
export interface VncTunnelPatch {
  trustedFingerprint?: string;
  auth?: SshAuth;
  storage?: PasswordStorage;
}

/** The `tunnel` field of `vnc_connect` for `target`, or why there is none (R5a). */
export async function vncTunnelFor(
  sessions: readonly LibrarySession[],
  target: Pick<VncTarget, "security" | "tunnelVia">,
): Promise<VncTunnelResult> {
  if (target.security !== "ssh-tunnel") return { ok: false, reason: VNC_TUNNEL_STEP.NOT_TUNNEL };
  const via = target.tunnelVia?.trim();
  const ssh = via ? sessions.find((session) => session.id === via) : undefined;
  if (!ssh || !isSshSession(ssh)) return { ok: false, reason: VNC_TUNNEL_STEP.MISSING };
  const chain = resolveChain({ sessions: [...sessions] }, ssh);
  if (!chain.ok) return { ok: false, reason: VNC_TUNNEL_STEP.CHAIN, message: chain.error };
  const hops = [...chain.jumps, ssh];
  // Password logins are read from the keyring by the backend; the prompt of R5a asks after the
  // backend says it needs one, so nothing is asked here.
  const logins = await collectLogins(hops);
  if (!logins) return { ok: false, reason: VNC_TUNNEL_STEP.MISSING };
  return { ok: true, tunnel: tunnelOf(chainTarget(hops, logins)), hops };
}

/** The SSH target as the tunnel's wire shape: no `type`, agent forwarding or tmux (R5a). */
function tunnelOf(target: SshTarget): VncTunnel {
  const { type: _type, forwardAgent: _agent, tmuxSession: _tmux, ...tunnel } = target;
  return tunnel;
}

/** The tunnel with one hop patched: `hop` 0 is the SSH target, n is jump host n. */
export function patchVncTunnel(tunnel: VncTunnel, hop: number, patch: VncTunnelPatch): VncTunnel {
  if (hop <= 0) return { ...tunnel, ...patch };
  const jumps = tunnel.jumps;
  if (!jumps || hop > jumps.length) return tunnel;
  return { ...tunnel, jumps: patchJump(jumps, hop - 1, patch) };
}

/** The saved session behind `hop` (0 is the SSH target), for the password prompt's label and storage. */
export function vncTunnelHop(hops: SavedSession[], hop: number): SavedSession | undefined {
  if (hop <= 0) return hops[hops.length - 1];
  return hop < hops.length ? hops[hop - 1] : undefined;
}

/** What a password prompt calls `hop`: "user@host" for the target, its jump-host label otherwise. */
export function vncTunnelHopLabel(hops: SavedSession[], hop: number): string {
  if (hop <= 0) {
    const ssh = hops[hops.length - 1];
    return ssh ? `${ssh.username}@${ssh.host}` : "";
  }
  return hop > 0 && hop < hops.length && hops[hops.length - 1] ? hopLabel(hops, hop - 1) : "";
}
