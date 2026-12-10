/**
 * R12 (PRD slice 14): automatic reconnection after an unexpected network loss.
 *
 * A connected session that loses the network is not gone: the remote session is still signed in,
 * so the tab retries by itself, waiting a little longer each time (1, 2, 5, 10 and 30 s, then
 * every 30 s) up to {@link RDP_RECONNECT_MAX_ATTEMPTS}. It never retries what retrying cannot fix:
 * rejected credentials, a certificate, a host that refuses the connection, or an end the user asked
 * for (Disconnect, Sign out). The attempt counter is reset when a reconnection reaches the remote
 * desktop again, so a later outage starts from the first wait.
 */
import { RDP_ERROR, RDP_SESSION_END, type RdpError } from "./rdpSession";

/** R12's waits, before the first attempt and every one after it. */
export const RDP_RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000, 30000] as const;

/** Past the named waits, a session waits this long between attempts (R12: "then every 30 s"). */
export const RDP_RECONNECT_MAX_DELAY_MS = 30000;

/** R12: how many attempts one outage gets ("up to 10 attempts"). */
export const RDP_RECONNECT_MAX_ATTEMPTS = 10;

/**
 * How long the tab waits before attempt number `attempts` + 1: the attempts already made in this
 * outage (0 is the wait before the first one).
 */
export function reconnectDelayMs(attempts: number): number {
  const index = Math.max(0, Math.trunc(attempts));
  return RDP_RECONNECT_DELAYS_MS[index] ?? RDP_RECONNECT_MAX_DELAY_MS;
}

/**
 * Whether `err` is the network going away under a live connection. `refused` is not: the host
 * answered and nothing listens there (a wrong host, or a server that is down), which a retry would
 * only repeat; neither is anything about credentials, certificates or the security negotiation,
 * which only the user can fix.
 */
export function isNetworkLoss(err: RdpError | null | undefined): boolean {
  if (!err) return false;
  if (err.kind === RDP_ERROR.UNREACHABLE) return err.reason !== "refused";
  // A TLS connection that fails under a live session was cut; a pin is checked before it starts.
  return err.kind === RDP_ERROR.TLS;
}

/** Whether a session end is an unexpected loss the tab retries by itself (R12). */
export function isReconnectableEnd(end: { kind: string; error?: RdpError }): boolean {
  return end.kind === RDP_SESSION_END.FAILED && isNetworkLoss(end.error);
}
