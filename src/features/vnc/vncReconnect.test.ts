/**
 * V6 (R14): automatic reconnection of a VNC session. RDP's retry schedule is reused as it is, and
 * what a retry cannot fix — a rejected password, a refused clear-text connection, an end the user
 * asked for — is never retried.
 */
import { describe, expect, it } from "vitest";
import { RDP_RECONNECT_DELAYS_MS, RDP_RECONNECT_MAX_ATTEMPTS } from "../rdp/rdpReconnect";
import {
  isVncNetworkLoss,
  isVncReconnectableEnd,
  VNC_RECONNECT_DELAYS_MS,
  VNC_RECONNECT_MAX_ATTEMPTS,
  vncReconnectDelayMs,
} from "./vncReconnect";
import { VNC_SESSION_END } from "./vncSession";

describe("the retry schedule (R14)", () => {
  it("is RDP's schedule, unchanged: 1, 2, 5, 10 and 30 s, then every 30 s, ten attempts", () => {
    expect(VNC_RECONNECT_DELAYS_MS).toBe(RDP_RECONNECT_DELAYS_MS);
    expect(VNC_RECONNECT_MAX_ATTEMPTS).toBe(RDP_RECONNECT_MAX_ATTEMPTS);
    expect([0, 1, 2, 3, 4, 5, 9].map(vncReconnectDelayMs)).toEqual([1000, 2000, 5000, 10000, 30000, 30000, 30000]);
    expect(vncReconnectDelayMs(-1)).toBe(1000);
  });
});

describe("what is retried (R14)", () => {
  it("takes a connection that ended under a live session as the network going away", () => {
    for (const reason of ["closed", "aborted", "timeout", "failed"]) {
      expect(isVncNetworkLoss({ kind: "connection", reason })).toBe(true);
    }
    // A host that stopped answering during an attempt is retried; one that refuses the connection
    // answered, and a retry would only repeat it.
    expect(isVncNetworkLoss({ kind: "unreachable", reason: "timeout" })).toBe(true);
    expect(isVncNetworkLoss({ kind: "unreachable", reason: "dns" })).toBe(true);
    expect(isVncNetworkLoss({ kind: "unreachable", reason: "refused" })).toBe(false);
  });

  it("never retries what only the user can fix", () => {
    expect(isVncNetworkLoss(null)).toBe(false);
    expect(isVncNetworkLoss({ kind: "authFailed" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "passwordRequired" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "insecurePeer" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "encryptionRequired" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "unavailable", feature: "sshTunnel" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "unsupportedSecurity", requested: "VeNCrypt" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "protocol", stage: "size" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "invalidField", field: "host" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "alreadyOpen" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "cancelled" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "video" })).toBe(false);
  });

  it("never retries the certificate and encryption decisions of V7 (R5, R6)", () => {
    // Trusting, forgetting and reconfiguring a server are the user's: a retry would answer the
    // prompt with the same refusal.
    expect(isVncNetworkLoss({ kind: "unknownHost", fingerprint: "AA:BB" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "certificateChanged", old: "AA", new: "BB" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "certificateUnreadable" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "knownHosts", reason: "unreadable" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "downgrade" })).toBe(false);
    // A TLS handshake that failed ended the attempt; only a live session's own drop is retried.
    expect(isVncNetworkLoss({ kind: "tls", reason: "handshake" })).toBe(false);
    expect(isVncReconnectableEnd({ kind: VNC_SESSION_END.FAILED, id: "vnc:t", error: { kind: "downgrade" } })).toBe(false);
    expect(
      isVncReconnectableEnd({ kind: VNC_SESSION_END.FAILED, id: "vnc:t", error: { kind: "certificateChanged", old: "AA", new: "BB" } }),
    ).toBe(false);
  });

  it("never retries the SSH tunnel's host key, login or missing session (R5a)", () => {
    // Prompting for a host key or a password is the user's: a retry would answer it with the same
    // refusal. A tunnel that cannot be opened never becomes safe to repeat by itself.
    expect(isVncNetworkLoss({ kind: "sshHostKey", host: "ssh.example", fingerprint: "SHA256:abc" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "sshHostKeyChanged", host: "ssh.example", fingerprint: "SHA256:abc" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "sshAuthFailed" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "sshTunnel", reason: "timeout" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "sshTunnel", reason: "channel" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "sshTunnel", reason: "secretMissing" })).toBe(false);
    expect(isVncNetworkLoss({ kind: "sshTunnel", reason: "missing" })).toBe(false);
    expect(
      isVncReconnectableEnd({ kind: VNC_SESSION_END.FAILED, id: "vnc:t", error: { kind: "sshAuthFailed", hop: 1 } }),
    ).toBe(false);
  });

  it("retries a session that failed on the network, and no other end", () => {
    expect(isVncReconnectableEnd({ kind: VNC_SESSION_END.FAILED, id: "vnc:t", error: { kind: "connection", reason: "closed" } })).toBe(true);
    expect(isVncReconnectableEnd({ kind: VNC_SESSION_END.FAILED, id: "vnc:t", error: { kind: "authFailed" } })).toBe(false);
    // The server ended it, or the tab's own picture socket closed: not the network's doing.
    expect(isVncReconnectableEnd({ kind: VNC_SESSION_END.CLOSED, id: "vnc:t" })).toBe(false);
    expect(isVncReconnectableEnd({ kind: VNC_SESSION_END.VIDEO_CLOSED, id: "vnc:t" })).toBe(false);
  });
});
