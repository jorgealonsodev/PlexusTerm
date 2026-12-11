/**
 * The VNC session commands and their errors (V4b, R6, §9): the wrappers send exactly the shapes the
 * Rust side reads (`VncConnectRequest`, `vnc_close`), the `vnc-session` event is read defensively,
 * and every error kind becomes a translated sentence, with a generic one for kinds a newer backend
 * may add.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { VncTarget } from "../sessions/types";
import {
  closeVnc,
  connectVnc,
  isVncError,
  VNC_ERROR,
  VNC_SESSION_END,
  VNC_SESSION_EVENT,
  vncErrorOf,
  vncErrorText,
  vncSessionEndOf,
  vncSessionId,
} from "./vncSession";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

afterEach(() => {
  vi.mocked(invoke).mockReset();
});

const target: VncTarget = {
  type: "vnc",
  host: "10.0.0.5",
  port: 5901,
  mode: "embedded",
  security: "auto",
  quality: "auto",
  viewOnly: false,
  sharedSession: true,
  clipboard: true,
  scaling: "remote",
};

const TICKET = { port: 41234, token: "ab".repeat(32) };

describe("vnc_connect and vnc_close", () => {
  it("sends only the fields the request has, under `request`", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ id: "vnc:t1", video: TICKET });
    const connected = await connectVnc({ id: "vnc:t1", target });
    expect(connected).toEqual({ id: "vnc:t1", video: TICKET });
    expect(invoke).toHaveBeenCalledWith("vnc_connect", { request: { id: "vnc:t1", target } });
  });

  it("passes the saved session, a typed password and the storage choice", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ id: "vnc:t1", video: TICKET, storageWarning: "keyring" });
    const storage = { action: "remember" as const, sessionId: "s1", label: "PlexusTerm: @10.0.0.5:5901" };
    const connected = await connectVnc({ id: "vnc:t1", target, sessionId: "s1", password: "pw", storage });
    expect(connected.storageWarning).toBe("keyring");
    expect(invoke).toHaveBeenCalledWith("vnc_connect", {
      request: { id: "vnc:t1", target, sessionId: "s1", password: "pw", storage },
    });
  });

  it("closes by id", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(true);
    await expect(closeVnc("vnc:t1")).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith("vnc_close", { id: "vnc:t1" });
  });

  it("names a tab's session after its key", () => {
    expect(vncSessionId("pane-7")).toBe("vnc:pane-7");
  });
});

describe("the vnc-session event", () => {
  it("is the backend's event name", () => {
    expect(VNC_SESSION_EVENT).toBe("vnc-session");
  });

  it("reads closed, videoClosed and failed ends, the error kept", () => {
    expect(vncSessionEndOf({ id: "vnc:a", kind: "closed" })).toEqual({ id: "vnc:a", kind: VNC_SESSION_END.CLOSED });
    expect(vncSessionEndOf({ id: "vnc:a", kind: "videoClosed" })?.kind).toBe(VNC_SESSION_END.VIDEO_CLOSED);
    expect(
      vncSessionEndOf({ id: "vnc:a", kind: "failed", error: { kind: "connection", reason: "closed" } }),
    ).toEqual({ id: "vnc:a", kind: VNC_SESSION_END.FAILED, error: { kind: "connection", reason: "closed" } });
  });

  it("refuses payloads that are not an end", () => {
    expect(vncSessionEndOf(null)).toBeNull();
    expect(vncSessionEndOf("closed")).toBeNull();
    expect(vncSessionEndOf({ kind: "closed" })).toBeNull();
    expect(vncSessionEndOf({ id: 3, kind: "closed" })).toBeNull();
  });
});

describe("errors", () => {
  it("recognises a tagged error and nothing else", () => {
    expect(vncErrorOf({ kind: "insecurePeer" })).toEqual({ kind: "insecurePeer" });
    expect(vncErrorOf("insecurePeer")).toBeNull();
    expect(vncErrorOf(new Error("x"))).toBeNull();
    expect(isVncError({ kind: "cancelled" }, VNC_ERROR.CANCELLED)).toBe(true);
    expect(isVncError({ kind: "cancelled" }, VNC_ERROR.AUTH_FAILED)).toBe(false);
  });

  it("maps every kind the backend sends (VncError in vnc/mod.rs)", () => {
    expect(Object.values(VNC_ERROR).sort()).toEqual(
      [
        "alreadyOpen",
        "authFailed",
        "cancelled",
        "connection",
        "encryptionRequired",
        "insecurePeer",
        "invalidField",
        "passwordRequired",
        "protocol",
        "unavailable",
        "unreachable",
        "unsupportedSecurity",
        "video",
      ].sort(),
    );
  });

  it("explains the clear-text refusal of a public peer (§9, R5b)", () => {
    const text = vncErrorText({ kind: "insecurePeer" });
    expect(text).toContain("not be encrypted");
    expect(text).toContain("private network");
  });

  it("says the password is incorrect, with the server's reason verbatim when it gave one (R6)", () => {
    expect(vncErrorText({ kind: "authFailed" })).toBe("The password is incorrect.");
    expect(vncErrorText({ kind: "authFailed", reason: "Too many security failures" })).toBe(
      "The password is incorrect. The server said: Too many security failures",
    );
  });

  it("names the authentication the server asks for", () => {
    expect(vncErrorText({ kind: "unsupportedSecurity", requested: "Apple Remote Desktop" })).toBe(
      "This server asks for Apple Remote Desktop authentication, which PlexusTerm does not support. Open it in the native client.",
    );
  });

  it("tells the unreachable reason in words, and an unknown reason generically", () => {
    expect(vncErrorText({ kind: "unreachable", reason: "refused" })).toContain("refused");
    expect(vncErrorText({ kind: "unreachable", reason: "zzz" })).toBe(vncErrorText({ kind: "unreachable", reason: "failed" }));
  });

  it("explains encryption and the SSH tunnel as not available yet", () => {
    expect(vncErrorText({ kind: "encryptionRequired" })).toContain("encryption");
    expect(vncErrorText({ kind: "unavailable", feature: "sshTunnel" })).toContain("SSH");
    expect(vncErrorText({ kind: "unavailable", feature: "other" })).toBe(vncErrorText({ kind: "unavailable" }));
  });

  it("has a sentence for every kind, and the generic one for an unknown kind or no error", () => {
    const generic = vncErrorText({ kind: "somethingNew" });
    expect(generic).toBe("The VNC connection failed.");
    expect(vncErrorText(null)).toBe(generic);
    expect(vncErrorText("raw backend text")).toBe(generic);
    for (const kind of Object.values(VNC_ERROR)) {
      const text = vncErrorText({ kind });
      expect(text, kind).not.toBe(generic);
      expect(text, kind).not.toMatch(/^vnc\./);
    }
  });
});
