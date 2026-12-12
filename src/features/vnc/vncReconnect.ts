/**
 * V6 (R14): automatic reconnection after an unexpected network loss, with the schedule RDP already
 * uses (`../rdp/rdpReconnect.ts`: 1, 2, 5, 10 and 30 s, then every 30 s, up to ten attempts). RDP's
 * helpers are reused as they are — this module only names them for VNC and decides what a VNC
 * failure means — so the two panes retry identically and RDP's behaviour does not change.
 *
 * What a VNC session retries is the link going away: a connection that ended while the session was
 * live (`closed`, `aborted`, `timeout`, `failed` — the pane's own Disconnect asks for none of them,
 * `vnc_close` emits nothing), and a host that stopped answering during an attempt. Never retried:
 * a rejected or missing password, an unsupported security type, the clear-text refusal of a public
 * peer, a session that needs encryption, a protocol error, a session the server closed and one the
 * user ended. V7's security decisions are the user's too (R5, R6): an unpinned certificate, a
 * changed one, an unreadable one, an unreadable pin store, a downgraded host and a failed TLS
 * handshake all ask for a choice, so a retry would only answer it with the same refusal. Only a
 * live session's own drop (`connection`) is retried; a `tls` failure ends the attempt it happened
 * in.
 *
 * V8's tunnel decisions are the user's too (R5a): an unknown SSH host key, a changed one, a refused
 * SSH login and a tunnel whose saved SSH session no longer exists all need a click or the session
 * editor, so none of them is retried by itself.
 */
import { RDP_RECONNECT_DELAYS_MS, RDP_RECONNECT_MAX_ATTEMPTS, reconnectDelayMs } from "../rdp/rdpReconnect";
import { VNC_ERROR, VNC_SESSION_END, type VncError, type VncSessionEnd } from "./vncSession";

/** R14's waits, the same as R12's: 1, 2, 5, 10 and 30 s. */
export const VNC_RECONNECT_DELAYS_MS = RDP_RECONNECT_DELAYS_MS;

/** R14: how many attempts one outage gets ("up to 10 attempts"). */
export const VNC_RECONNECT_MAX_ATTEMPTS = RDP_RECONNECT_MAX_ATTEMPTS;

/** How long the tab waits before the next attempt: `attempts` were already made in this outage. */
export function vncReconnectDelayMs(attempts: number): number {
  return reconnectDelayMs(attempts);
}

/**
 * Whether `err` is the network going away under a live connection. A host that refuses the
 * connection answered and nothing listens there, which a retry would only repeat; neither is
 * anything about credentials, encryption or the protocol, which only the user can fix.
 */
export function isVncNetworkLoss(error: VncError | null | undefined): boolean {
  if (!error) return false;
  if (error.kind === VNC_ERROR.CONNECTION) return true;
  return error.kind === VNC_ERROR.UNREACHABLE && error.reason !== "refused";
}

/** Whether a session end is an unexpected loss the tab retries by itself (R14). */
export function isVncReconnectableEnd(end: VncSessionEnd): boolean {
  return end.kind === VNC_SESSION_END.FAILED && isVncNetworkLoss(end.error);
}
