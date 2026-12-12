/**
 * R5a: the saved SSH session a VNC tunnel runs through, resolved from the library into exactly the
 * shape `vnc_connect` takes (`VncTunnel` in `src-tauri/src/vnc/tunnel.rs`): the target with its
 * jump hosts, proxy command, host-key trust and password storage — never a password of its own.
 */
import { describe, expect, it } from "vitest";
import type { LibrarySession, SavedSession } from "../sessions/library";
import { patchVncTunnel, vncTunnelFor, vncTunnelHop } from "./vncTunnel";

const ssh = (over: Partial<SavedSession> = {}): SavedSession => ({
  kind: "ssh",
  id: "s1",
  name: "bastion",
  folder: "",
  host: "ssh.example",
  port: 22,
  username: "me",
  auth: { method: "password" },
  ...over,
});

const target = (over: { security?: "auto" | "tls" | "ssh-tunnel" | "none"; tunnelVia?: string } = {}) => ({
  security: over.security ?? ("ssh-tunnel" as const),
  ...(over.tunnelVia === undefined ? { tunnelVia: "s1" } : { tunnelVia: over.tunnelVia }),
});

const resolved = async (sessions: LibrarySession[], via = "s1") => {
  const result = await vncTunnelFor(sessions, target({ tunnelVia: via }));
  if (!result.ok) throw new Error(`the tunnel was not resolved: ${result.reason}`);
  return result;
};

describe("resolving the tunnel (R5a)", () => {
  it("names the saved SSH session and its login, with the password read by the backend", async () => {
    const { tunnel, hops } = await resolved([ssh()]);
    expect(tunnel).toEqual({
      host: "ssh.example",
      port: 22,
      username: "me",
      auth: { method: "storedPassword", sessionId: "s1" },
    });
    expect(hops.map((hop) => hop.id)).toEqual(["s1"]);
    // Nothing of the saved session's own kind travels: the tunnel is an SSH target, not a session.
    expect(tunnel).not.toHaveProperty("type");
    expect(tunnel).not.toHaveProperty("forwardAgent");
    expect(tunnel).not.toHaveProperty("tmuxSession");
  });

  it("carries the session's proxy command", async () => {
    const { tunnel } = await resolved([ssh({ proxyCommand: "ssh -W %h:%p proxy.example" })]);
    expect(tunnel.proxyCommand).toBe("ssh -W %h:%p proxy.example");
  });

  it("carries a key login unchanged, and each jump host with its own login", async () => {
    const jump = ssh({ id: "j1", name: "edge", host: "edge.example", username: "ops" });
    const host = ssh({ id: "s1", jumpIds: ["j1"], auth: { method: "key", path: "~/.ssh/id_ed25519" } });
    const { tunnel, hops } = await resolved([jump, host]);
    expect(hops.map((hop) => hop.id)).toEqual(["j1", "s1"]);
    expect(tunnel.auth).toEqual({ method: "key", path: "~/.ssh/id_ed25519" });
    expect(tunnel.jumps).toEqual([
      {
        name: "edge",
        host: "edge.example",
        port: 22,
        username: "ops",
        auth: { method: "storedPassword", sessionId: "j1" },
      },
    ]);
  });

  it("is no tunnel at all when the session did not choose one", async () => {
    for (const security of ["auto", "tls", "none"] as const) {
      const result = await vncTunnelFor([ssh()], { security, tunnelVia: "s1" });
      expect(result.ok).toBe(false);
      expect(result.ok ? null : result.reason).toBe("notTunnel");
    }
  });

  it("reports a deleted session as missing", async () => {
    const result = await vncTunnelFor([ssh()], { security: "ssh-tunnel", tunnelVia: "gone" });
    expect(result.ok).toBe(false);
    expect(result.ok ? null : result.reason).toBe("missing");
    // A tunnel can only run through an SSH session.
    const rdp: LibrarySession = { kind: "rdp", id: "r1", name: "desk", folder: "", host: "10.0.0.5", port: 3389, adminSession: false, resolution: "fit", scale: 100, mode: "embedded", performance: "auto", clipboard: true, audio: false, allowNonNla: false };
    expect(await vncTunnelFor([rdp], { security: "ssh-tunnel", tunnelVia: "r1" })).toMatchObject({ ok: false, reason: "missing" });
    expect(await vncTunnelFor([ssh()], { security: "ssh-tunnel" })).toMatchObject({ ok: false, reason: "missing" });
  });

  it("reports a broken jump chain with its own sentence", async () => {
    const result = await vncTunnelFor([ssh({ jumpIds: ["gone"] })], { security: "ssh-tunnel", tunnelVia: "s1" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("chain");
    expect(result.message).toBeTruthy();
  });

  it("names the hop's saved session for the password prompt, 0 being the SSH target", async () => {
    const jump = ssh({ id: "j1", name: "edge", host: "edge.example", username: "ops" });
    const { hops } = await resolved([jump, ssh({ jumpIds: ["j1"] })]);
    expect(vncTunnelHop(hops, 0)?.id).toBe("s1");
    expect(vncTunnelHop(hops, 1)?.id).toBe("j1");
    expect(vncTunnelHop(hops, 2)).toBeUndefined();
  });
});

describe("the prompt's answers (R5a)", () => {
  it("patches a trusted fingerprint and a typed login on the target, keeping the rest", async () => {
    const { tunnel } = await resolved([ssh()]);
    const patched = patchVncTunnel(tunnel, 0, {
      trustedFingerprint: "SHA256:abc",
      auth: { method: "password", password: "typed" },
      storage: { action: "remember", sessionId: "s1", label: "PlexusTerm: me@ssh.example:22" },
    });
    expect(patched).toEqual({
      ...tunnel,
      trustedFingerprint: "SHA256:abc",
      auth: { method: "password", password: "typed" },
      storage: { action: "remember", sessionId: "s1", label: "PlexusTerm: me@ssh.example:22" },
    });
  });

  it("patches jump host n, counting from 1 as the backend's `hop` does", async () => {
    const jump = ssh({ id: "j1", name: "edge", host: "edge.example", username: "ops", auth: { method: "agent" } });
    const { tunnel } = await resolved([jump, ssh({ jumpIds: ["j1"] })]);
    const patched = patchVncTunnel(tunnel, 1, { trustedFingerprint: "SHA256:jump" });
    expect(patched.jumps?.[0].trustedFingerprint).toBe("SHA256:jump");
    expect(patched).not.toHaveProperty("trustedFingerprint");
    expect(patchVncTunnel(patched, 9, { trustedFingerprint: "SHA256:none" })).toEqual(patched);
  });
});
