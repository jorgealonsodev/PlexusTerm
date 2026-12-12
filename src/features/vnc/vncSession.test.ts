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
  copyVncScreenshot,
  forgetVncHost,
  isVncError,
  listKnownVncHosts,
  refreshVnc,
  saveVncScreenshot,
  setVncClipboard,
  setVncViewOnly,
  trustVncHost,
  VNC_ERROR,
  VNC_SESSION_END,
  VNC_SESSION_EVENT,
  vncErrorOf,
  vncErrorText,
  vncSessionEndOf,
  vncSessionId,
  type VncTunnel,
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

  it("carries the SSH tunnel the tab resolved (R5a)", async () => {
    const tunnel: VncTunnel = {
      host: "ssh.example",
      port: 22,
      username: "me",
      auth: { method: "storedPassword", sessionId: "s1" },
      trustedFingerprint: "SHA256:abc",
    };
    vi.mocked(invoke).mockResolvedValueOnce({ id: "vnc:t1", video: TICKET });
    await connectVnc({ id: "vnc:t1", target: { ...target, security: "ssh-tunnel", tunnelVia: "s1" }, tunnel });
    expect(invoke).toHaveBeenCalledWith("vnc_connect", {
      request: { id: "vnc:t1", target: { ...target, security: "ssh-tunnel", tunnelVia: "s1" }, tunnel },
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

describe("V9 live session commands (R12, R13, R14b)", () => {
  it("toggles clipboard sharing on a live session", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(true);
    await expect(setVncClipboard("vnc:t1", false)).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith("vnc_set_clipboard", { id: "vnc:t1", enabled: false });
  });

  it("toggles view-only mode on a live session", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(true);
    await expect(setVncViewOnly("vnc:t1", true)).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith("vnc_set_view_only", { id: "vnc:t1", viewOnly: true });
  });

  it("requests a full screen refresh", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(true);
    await expect(refreshVnc("vnc:t1")).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith("vnc_refresh", { id: "vnc:t1" });
  });

  it("saves or copies a screenshot of the live framebuffer", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(true);
    await expect(saveVncScreenshot("vnc:t1", "/tmp/shot.png")).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith("vnc_screenshot_to_file", { id: "vnc:t1", path: "/tmp/shot.png" });

    vi.mocked(invoke).mockResolvedValueOnce(true);
    await expect(copyVncScreenshot("vnc:t1")).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith("vnc_screenshot_to_clipboard", { id: "vnc:t1" });
  });
});

describe("pinned hosts (R5, R6a, R6b)", () => {
  it("trusts a host with the fingerprint and subject the prompt showed", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(true);
    await expect(trustVncHost("10.0.0.5:5901", "AA:BB:CC", "CN=box")).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith("vnc_trust_host", {
      address: "10.0.0.5:5901",
      fingerprint: "AA:BB:CC",
      subject: "CN=box",
    });
  });

  it("forgets a pin by address", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(true);
    await expect(forgetVncHost("10.0.0.5:5901")).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith("vnc_forget_host", { address: "10.0.0.5:5901" });
  });

  it("lists the pinned hosts as the backend stores them", async () => {
    const pinned = [{ address: "10.0.0.5:5901", spkiSha256: "AA:BB", subject: "CN=box", firstSeen: 1765000000 }];
    vi.mocked(invoke).mockResolvedValueOnce(pinned);
    await expect(listKnownVncHosts()).resolves.toEqual(pinned);
    expect(invoke).toHaveBeenCalledWith("vnc_known_hosts");
  });
});

describe("the vnc-session event", () => {
  it("is the backend's event name", () => {
    expect(VNC_SESSION_EVENT).toBe("vnc-session");
  });

  it("reads closed, videoClosed, failed and desktopName events", () => {
    expect(vncSessionEndOf({ id: "vnc:a", kind: "closed" })).toEqual({ id: "vnc:a", kind: VNC_SESSION_END.CLOSED });
    expect(vncSessionEndOf({ id: "vnc:a", kind: "videoClosed" })?.kind).toBe(VNC_SESSION_END.VIDEO_CLOSED);
    expect(
      vncSessionEndOf({ id: "vnc:a", kind: "failed", error: { kind: "connection", reason: "closed" } }),
    ).toEqual({ id: "vnc:a", kind: VNC_SESSION_END.FAILED, error: { kind: "connection", reason: "closed" } });
    expect(vncSessionEndOf({ id: "vnc:a", kind: "desktopName", name: "Ubuntu Desktop" })).toEqual({
      id: "vnc:a",
      kind: VNC_SESSION_END.DESKTOP_NAME,
      name: "Ubuntu Desktop",
    });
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
        "certificateChanged",
        "certificateUnreadable",
        "connection",
        "downgrade",
        "encryptionRequired",
        "insecurePeer",
        "invalidField",
        "knownHosts",
        "passwordRequired",
        "protocol",
        "screenshot",
        "sshAuthFailed",
        "sshHostKey",
        "sshHostKeyChanged",
        "sshTunnel",
        "tls",
        "unavailable",
        "unknownHost",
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

  it("names the authentication the server asks for, RSA-AES included (R6)", () => {
    expect(vncErrorText({ kind: "unsupportedSecurity", requested: "Apple Remote Desktop" })).toBe(
      "This server asks for Apple Remote Desktop authentication, which PlexusTerm does not support. Open it in the native client.",
    );
    const rsaAes = vncErrorText({ kind: "unsupportedSecurity", requested: "RSA-AES 256" });
    expect(rsaAes).toContain("RSA-AES 256");
    expect(rsaAes).toContain("does not support");
  });

  it("explains a certificate that is not pinned yet (R6a)", () => {
    const text = vncErrorText({ kind: "unknownHost", fingerprint: "AA:BB" });
    expect(text).toContain("not known");
  });

  it("shows both fingerprints of a changed certificate (R6b)", () => {
    const text = vncErrorText({ kind: "certificateChanged", old: "AA:BB", new: "CC:DD" });
    expect(text).toContain("AA:BB");
    expect(text).toContain("CC:DD");
  });

  it("warns that a pinned host stopped offering encryption (R5)", () => {
    const text = vncErrorText({ kind: "downgrade" });
    expect(text).toContain("no longer");
    expect(text).toContain("intercepting");
  });

  it("explains a TLS failure, an unreadable certificate and an unreadable pin store", () => {
    expect(vncErrorText({ kind: "tls", reason: "handshake" })).toContain("secure connection");
    expect(vncErrorText({ kind: "certificateUnreadable" })).toContain("cannot be read");
    expect(vncErrorText({ kind: "knownHosts", reason: "unwritable" })).toContain("vnc_known_hosts.json");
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

  it("explains the SSH tunnel and its login failures (R5a)", () => {
    const hostKey = vncErrorText({ kind: "sshHostKey", host: "ssh.example", fingerprint: "SHA256:abc" });
    expect(hostKey).toContain("ssh.example");
    const changed = vncErrorText({ kind: "sshHostKeyChanged", host: "ssh.example", fingerprint: "SHA256:abc" });
    expect(changed).toContain("ssh.example");
    expect(changed).toContain("changed");
    expect(vncErrorText({ kind: "sshAuthFailed" })).toContain("SSH");
    // The panel names the SSH step that failed, and never the SSH backend's own text.
    expect(vncErrorText({ kind: "sshTunnel", reason: "secretMissing" })).toContain("password");
    expect(vncErrorText({ kind: "sshTunnel", reason: "channel" })).toContain("VNC host");
    expect(vncErrorText({ kind: "sshTunnel", reason: "timeout" })).not.toBe(vncErrorText({ kind: "sshTunnel", reason: "channel" }));
    expect(vncErrorText({ kind: "sshTunnel", reason: "zzz" })).toBe(vncErrorText({ kind: "sshTunnel", reason: "failed" }));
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
