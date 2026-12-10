/**
 * R12 (PRD slice 14): when a connected session loses the network, the tab retries by itself after
 * 1, 2, 5, 10 and 30 s, then every 30 s, up to 10 attempts. It never retries what a retry cannot
 * fix: rejected credentials, a changed certificate, a host that refuses the connection, or an end
 * the user asked for (Disconnect, Sign out).
 */
import { describe, expect, it } from "vitest";
import {
  isNetworkLoss,
  isReconnectableEnd,
  reconnectDelayMs,
  RDP_RECONNECT_DELAYS_MS,
  RDP_RECONNECT_MAX_ATTEMPTS,
} from "./rdpReconnect";
import { RDP_ERROR } from "./rdpSession";

describe("the automatic reconnection (R12)", () => {
  it("waits 1, 2, 5, 10 and 30 s, then every 30 s, for ten attempts", () => {
    const waits = Array.from({ length: RDP_RECONNECT_MAX_ATTEMPTS }, (_, attempt) => reconnectDelayMs(attempt));
    expect(waits).toEqual([1000, 2000, 5000, 10000, 30000, 30000, 30000, 30000, 30000, 30000]);
    expect(RDP_RECONNECT_DELAYS_MS).toEqual([1000, 2000, 5000, 10000, 30000]);
    expect(RDP_RECONNECT_MAX_ATTEMPTS).toBe(10);
  });

  it("keeps waiting 30 s past the named waits, and past the last attempt", () => {
    expect(reconnectDelayMs(20)).toBe(30000);
    expect(reconnectDelayMs(-1)).toBe(1000);
  });

  it("retries a connection that was lost, whatever took it away", () => {
    for (const reason of ["timeout", "dns", "closed", "failed", "unreachable"]) {
      expect(isNetworkLoss({ kind: RDP_ERROR.UNREACHABLE, reason }), reason).toBe(true);
    }
    expect(isNetworkLoss({ kind: RDP_ERROR.TLS, reason: "closed" })).toBe(true);
  });

  it("never retries a host that refused the connection, credentials or a certificate", () => {
    expect(isNetworkLoss({ kind: RDP_ERROR.UNREACHABLE, reason: "refused" })).toBe(false);
    for (const kind of [
      RDP_ERROR.AUTH_FAILED,
      RDP_ERROR.PASSWORD_REQUIRED,
      RDP_ERROR.USERNAME_REQUIRED,
      RDP_ERROR.CERTIFICATE_CHANGED,
      RDP_ERROR.CERTIFICATE_UNREADABLE,
      RDP_ERROR.UNKNOWN_HOST,
      RDP_ERROR.ACCOUNT_UNAVAILABLE,
      RDP_ERROR.NLA_NOT_AVAILABLE,
      RDP_ERROR.STANDARD_SECURITY_ONLY,
      RDP_ERROR.INVALID_FIELD,
      RDP_ERROR.ALREADY_OPEN,
      RDP_ERROR.CANCELLED,
      RDP_ERROR.PROTOCOL,
      RDP_ERROR.VIDEO,
      RDP_ERROR.KNOWN_HOSTS,
    ]) {
      expect(isNetworkLoss({ kind }), kind).toBe(false);
    }
    expect(isNetworkLoss(null)).toBe(false);
    expect(isNetworkLoss({ kind: "a newer kind" })).toBe(false);
  });

  it("retries a session that failed by itself, and nothing the user asked for", () => {
    expect(isReconnectableEnd({ kind: "failed", error: { kind: RDP_ERROR.UNREACHABLE, reason: "timeout" } })).toBe(true);
    expect(isReconnectableEnd({ kind: "failed", error: { kind: RDP_ERROR.AUTH_FAILED } })).toBe(false);
    expect(isReconnectableEnd({ kind: "failed" })).toBe(false);
    for (const kind of ["closed", "disconnected", "signedOut", "signOutRefused", "videoClosed"]) {
      expect(isReconnectableEnd({ kind }), kind).toBe(false);
    }
  });
});
