/**
 * The embedded session's typed errors and their text (PRD slice 7): every backend kind gets a
 * translated sentence, a wrong password gets exactly R6c's sentence, and a reason code the UI does
 * not know still reads as English text instead of a raw string.
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  RDP_BAD_CREDENTIALS,
  RDP_ERROR,
  connectRdp,
  isAccountUnavailable,
  isRdpError,
  knownRdpHosts,
  rdpErrorOf,
  rdpErrorText,
  rdpSavedPasswordFailure,
  rdpSessionEndOf,
  rdpSessionId,
} from "./rdpSession";
import { SAVED_PASSWORD_FAILURE } from "../sessions/passwordFlow";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

afterEach(() => {
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

describe("RDP session errors (slice 7)", () => {
  it("reads a tagged backend error, and anything else as no error", () => {
    expect(rdpErrorOf({ kind: "authFailed" })).toEqual({ kind: "authFailed" });
    expect(rdpErrorOf("boom")).toBeNull();
    expect(rdpErrorOf(null)).toBeNull();
    expect(rdpErrorOf({})).toBeNull();
    expect(isRdpError({ kind: "authFailed" }, RDP_ERROR.AUTH_FAILED)).toBe(true);
    expect(isRdpError({ kind: "other" }, RDP_ERROR.AUTH_FAILED)).toBe(false);
  });

  it("reopens the prompt with R6c's sentence", () => {
    expect(rdpErrorText({ kind: RDP_ERROR.AUTH_FAILED })).toBe("The user name or password is incorrect.");
    expect(RDP_BAD_CREDENTIALS()).toBe("The user name or password is incorrect.");
    expect(rdpSavedPasswordFailure({ kind: RDP_ERROR.AUTH_FAILED })).toBe(SAVED_PASSWORD_FAILURE.REJECTED);
    expect(rdpSavedPasswordFailure({ kind: RDP_ERROR.PASSWORD_REQUIRED })).toBe(SAVED_PASSWORD_FAILURE.MISSING);
    expect(rdpSavedPasswordFailure({ kind: RDP_ERROR.TLS })).toBeNull();
  });

  it("shows both fingerprints of a changed key (R6b)", () => {
    expect(
      rdpErrorText({ kind: RDP_ERROR.CERTIFICATE_CHANGED, old: "AA:BB", new: "CC:DD" }),
    ).toContain("AA:BB");
    expect(rdpErrorText({ kind: RDP_ERROR.CERTIFICATE_CHANGED, old: "AA:BB", new: "CC:DD" })).toContain(
      "CC:DD",
    );
  });

  it("translates a reachability reason and falls back for an unknown one", () => {
    expect(rdpErrorText({ kind: RDP_ERROR.UNREACHABLE, reason: "refused" })).toBe(
      "The server could not be reached: the server refused the connection.",
    );
    expect(rdpErrorText({ kind: RDP_ERROR.UNREACHABLE, reason: "dns" })).toContain("the host could not be found");
    expect(rdpErrorText({ kind: RDP_ERROR.UNREACHABLE, reason: "something-new" })).toContain(
      "the connection failed",
    );
  });

  it("gives every backend kind its own sentence, and an unknown kind the generic one", () => {
    const kinds = [
      RDP_ERROR.INVALID_FIELD,
      RDP_ERROR.PASSWORD_REQUIRED,
      RDP_ERROR.USERNAME_REQUIRED,
      RDP_ERROR.NLA_NOT_AVAILABLE,
      RDP_ERROR.STANDARD_SECURITY_ONLY,
      RDP_ERROR.PROTOCOL,
      RDP_ERROR.TLS,
      RDP_ERROR.CERTIFICATE_UNREADABLE,
      RDP_ERROR.KNOWN_HOSTS,
      RDP_ERROR.ALREADY_OPEN,
      RDP_ERROR.CANCELLED,
    ];
    const texts = kinds.map((kind) => rdpErrorText({ kind }));
    expect(new Set(texts).size).toBe(kinds.length);
    for (const text of texts) expect(text).not.toContain("rdp.");
    expect(rdpErrorText({ kind: "from-a-newer-backend" })).toBe("The remote desktop could not be opened.");
  });

  it("names an account the server refused (R6c), and offers the native client for it", () => {
    const locked = { kind: RDP_ERROR.ACCOUNT_UNAVAILABLE, status: "STATUS_ACCOUNT_LOCKED_OUT" };
    expect(rdpErrorText(locked)).toContain("STATUS_ACCOUNT_LOCKED_OUT");
    expect(isAccountUnavailable(locked)).toBe(true);
    expect(isAccountUnavailable({ kind: RDP_ERROR.AUTH_FAILED })).toBe(false);
  });
});

describe("RDP graphics errors (slice 8)", () => {
  it("names a picture the session could not draw, not the negotiation", () => {
    expect(rdpErrorText({ kind: RDP_ERROR.PROTOCOL, stage: "graphics" })).toBe(
      "The remote desktop sent a picture PlexusTerm cannot draw, so the session was closed.",
    );
    expect(rdpErrorText({ kind: RDP_ERROR.PROTOCOL, stage: "finalize" })).toBe("The RDP negotiation failed.");
  });
});

describe("RDP session ids and the end event", () => {
  it("gives each tab its own id", () => {
    expect(rdpSessionId("pane-1")).not.toBe(rdpSessionId("pane-2"));
    expect(rdpSessionId("pane-1")).toBe("rdp:pane-1");
  });

  it("reads an end event, and ignores another backend's payload", () => {
    expect(rdpSessionEndOf({ kind: "closed", id: "rdp:1" })).toEqual({ kind: "closed", id: "rdp:1" });
    expect(rdpSessionEndOf({ kind: "failed", id: "rdp:1", error: { kind: "tls" } })?.error).toEqual({
      kind: "tls",
    });
    expect(rdpSessionEndOf({ id: "rdp:1" })).toBeNull();
    expect(rdpSessionEndOf("closed")).toBeNull();
  });
});

describe("The video path flag (PRD §8.1, slice 10)", () => {
  const target = { type: "rdp", host: "win.example" } as Parameters<typeof connectRdp>[0]["target"];
  const bodyOf = () => (vi.mocked(invoke).mock.calls[0][1] as { request: Record<string, unknown> }).request;

  it("asks for Path B unless the tab says WebCodecs decodes H.264 (absent means false)", async () => {
    await connectRdp({ id: "rdp:t", target });
    await connectRdp({ id: "rdp:t", target, webCodecsH264: false });
    expect(invoke).toHaveBeenCalledWith("rdp_connect", expect.anything());
    for (const [, args] of vi.mocked(invoke).mock.calls) {
      expect((args as { request: Record<string, unknown> }).request).not.toHaveProperty("webCodecsH264");
    }
  });

  it("carries the tab's WebCodecs report when there is one (Path A)", async () => {
    await connectRdp({ id: "rdp:t", target, webCodecsH264: true });
    expect(bodyOf().webCodecsH264).toBe(true);
  });

  it("PRESERVE: the rest of the request is unchanged", async () => {
    await connectRdp({ id: "rdp:t", target, password: "pw", fit: { width: 800, height: 600, scale: 100 } });
    expect(bodyOf()).toEqual({
      id: "rdp:t",
      target,
      password: "pw",
      fit: { width: 800, height: 600, scale: 100 },
    });
  });
});

describe("Known RDP hosts (R6)", () => {
  const host = {
    address: "desk.example:3389",
    spkiSha256: "AA:BB",
    subject: "CN=desk",
    firstSeen: 1_700_000_000,
  };

  it("reads the list", async () => {
    vi.mocked(invoke).mockImplementation(async () => [host]);
    await expect(knownRdpHosts()).resolves.toEqual([host]);
  });

  it("refuses an answer that is not a list, instead of showing no pins", async () => {
    vi.mocked(invoke).mockImplementation(async () => null);
    await expect(knownRdpHosts()).rejects.toThrow();
    vi.mocked(invoke).mockImplementation(async () => [{ address: 1 }]);
    await expect(knownRdpHosts()).resolves.toEqual([]);
  });
});
