// @vitest-environment jsdom
/**
 * What the panes write to the diagnostic log (S21, T19b): the codes of a typed error, the protocol
 * prefix, and nothing else. These tests are the privacy contract — a password, a server's own
 * sentence or a control character must never reach a log line.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  DIAG_PROTOCOL,
  diagConnectFailure,
  diagError,
  diagSessionFailure,
  diagText,
  diagWarn,
  errorFacts,
} from "./remoteDiag";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

const entries = () =>
  vi.mocked(invoke).mock.calls
    .filter(([command]) => command === "diag_log")
    .map(([, args]) => args as { level: string; message: string });

afterEach(() => {
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

describe("the remote desktop's diagnostic entries", () => {
  it("writes the protocol prefix and the level the caller chose", () => {
    diagError(DIAG_PROTOCOL.RDP, "session rdp:1 failed (kind=protocol stage=graphics)");
    diagWarn(DIAG_PROTOCOL.VNC, "video socket closed");
    expect(entries()).toEqual([
      { level: "error", message: "rdp: session rdp:1 failed (kind=protocol stage=graphics)" },
      { level: "warn", message: "vnc: video socket closed" },
    ]);
  });

  it("keeps a typed error's codes, never a payload", () => {
    expect(errorFacts(DIAG_PROTOCOL.RDP, { kind: "protocol", stage: "pathA" })).toBe("kind=protocol stage=pathA");
    expect(errorFacts(DIAG_PROTOCOL.RDP, { kind: "unreachable", reason: "refused" })).toBe(
      "kind=unreachable reason=refused",
    );
    // A field name and a feature code are ours; the certificate is not logged.
    expect(
      errorFacts(DIAG_PROTOCOL.VNC, { kind: "invalidField", field: "host", reason: "empty", fingerprint: "AB:CD" }),
    ).toBe("kind=invalidField field=host reason=empty");
    expect(errorFacts(DIAG_PROTOCOL.RDP, { kind: "unknownHost", fingerprint: "AB:CD" })).toBe("kind=unknownHost");
    expect(errorFacts(DIAG_PROTOCOL.RDP, "boom")).toBe("untyped");
    expect(errorFacts(DIAG_PROTOCOL.RDP, null)).toBe("untyped");
  });

  it("never writes the server's own sentence for a rejected VNC login (R6)", () => {
    const error = { kind: "authFailed", reason: "wrong password hunter2-from-the-server" };
    expect(errorFacts(DIAG_PROTOCOL.VNC, error)).toBe("kind=authFailed");
    // RDP's reasons are its own codes, so they are kept.
    expect(errorFacts(DIAG_PROTOCOL.RDP, { kind: "tls", reason: "handshake" })).toBe("kind=tls reason=handshake");
  });

  it("keeps PlexusTerm's own reason codes for sshTunnel and screenshot (L90, R14b)", () => {
    expect(errorFacts(DIAG_PROTOCOL.VNC, { kind: "sshTunnel", reason: "channel", hop: 1 })).toBe(
      "kind=sshTunnel reason=channel",
    );
    expect(errorFacts(DIAG_PROTOCOL.VNC, { kind: "screenshot", reason: "write" })).toBe(
      "kind=screenshot reason=write",
    );
  });

  it("sanitizes what it writes: one line, no control characters, bounded", () => {
    expect(diagText("a\nb\u0000c")).toBe("a b c");
    expect(diagText("x".repeat(500)).length).toBe(80);
    diagError(DIAG_PROTOCOL.RDP, `host\ris${"\u0007"}bad`);
    expect(entries()).toEqual([{ level: "error", message: "rdp: host is bad" }]);
  });

  it("names the address of a failed connection and the id of a failed session", () => {
    diagConnectFailure(DIAG_PROTOCOL.VNC, "10.0.0.5:5901", { kind: "unreachable", reason: "timeout" });
    diagSessionFailure(DIAG_PROTOCOL.RDP, "rdp:pane-1", { kind: "protocol", stage: "graphics" });
    expect(entries().map((entry) => entry.message)).toEqual([
      "vnc: connection to 10.0.0.5:5901 failed (kind=unreachable reason=timeout)",
      "rdp: session rdp:pane-1 failed (kind=protocol stage=graphics)",
    ]);
  });
});
