/**
 * V10 (R15, R16): the native VNC launcher's commands (`vnc_native_client`, `vnc_launch_native`),
 * exactly as `src-tauri/src/vnc/mod.rs` takes them, and what the user is told about their results,
 * their errors and a viewer that closes right away (`vnc-native-exited`).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  isVncNoClient,
  launchVncNative,
  VNC_NATIVE_EXITED_EVENT,
  vncNativeClientFor,
  vncNativeErrorText,
  vncNativeExitText,
  vncNativeLaunchedText,
} from "./vncNative";
import type { VncTarget } from "../sessions/types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

afterEach(() => {
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

const target: VncTarget = {
  type: "vnc",
  host: "10.0.0.5",
  port: 5901,
  mode: "native",
  security: "auto",
  quality: "auto",
  viewOnly: false,
  sharedSession: true,
  clipboard: true,
  scaling: "remote",
};
const TIGER = { kind: "tigerVnc", label: "TigerVNC", path: "/usr/bin/vncviewer", takesPassword: true };
const PIN_NOTE = "PlexusTerm's certificate pinning does not apply to it.";

describe("vnc_native_client (R15)", () => {
  it("asks for the client found when no path is set, and for the one at a path, trimmed", async () => {
    vi.mocked(invoke).mockImplementation(async () => TIGER);
    expect(await vncNativeClientFor("")).toEqual(TIGER);
    expect(await vncNativeClientFor("  /opt/TurboVNC/bin/vncviewer ")).toEqual(TIGER);
    expect(vi.mocked(invoke).mock.calls).toEqual([
      ["vnc_native_client", {}],
      ["vnc_native_client", { clientPath: "/opt/TurboVNC/bin/vncviewer" }],
    ]);
  });

  it("answers null when no client is found", async () => {
    expect(await vncNativeClientFor("")).toBeNull();
  });
});

describe("vnc_launch_native (R15, R16)", () => {
  it("sends the target, the saved session, the client path and the tunnel only when given, never a password", async () => {
    vi.mocked(invoke).mockImplementation(async () => ({ client: TIGER, credentials: "passed" }));
    await launchVncNative({ target });
    const tunnel = { host: "bastion", port: 22, username: "ops", auth: { method: "agent" as const } };
    await launchVncNative({ target, sessionId: "v1", clientPath: " /usr/bin/vncviewer ", tunnel });
    await launchVncNative({ target, sessionId: "v1", clientPath: "   " });
    expect(vi.mocked(invoke).mock.calls).toEqual([
      ["vnc_launch_native", { request: { target } }],
      ["vnc_launch_native", { request: { target, sessionId: "v1", clientPath: "/usr/bin/vncviewer", tunnel } }],
      ["vnc_launch_native", { request: { target, sessionId: "v1" } }],
    ]);
    for (const [, args] of vi.mocked(invoke).mock.calls) expect(JSON.stringify(args)).not.toContain("password\":");
  });

  it("is the R16 event the launching window gets for a viewer that closed right away", () => {
    expect(VNC_NATIVE_EXITED_EVENT).toBe("vnc-native-exited");
  });
});

describe("what a launch tells the user", () => {
  it("says where it opened, whether the viewer asks for the password, and that the pin does not apply", () => {
    expect(vncNativeLaunchedText({ client: TIGER, credentials: "passed" })).toBe(`Opened in TigerVNC. ${PIN_NOTE}`);
    expect(
      vncNativeLaunchedText({ client: { ...TIGER, kind: "remmina", label: "Remmina", takesPassword: false }, credentials: "prompt" }),
    ).toBe(`Opened in Remmina. It asks for the password itself. ${PIN_NOTE}`);
  });

  it("explains every error kind in the user's language, never a raw backend string", () => {
    expect(vncNativeErrorText({ kind: "unavailable", feature: "nativeClient" })).toBe(
      "No VNC client found. Install TigerVNC (vncviewer) or set a client in Settings → Connections.",
    );
    expect(vncNativeErrorText({ kind: "invalidField", field: "clientPath", reason: "notFound" })).toBe(
      "The VNC client set in Settings → Connections cannot be used. Check its path.",
    );
    expect(vncNativeErrorText({ kind: "invalidField", field: "host", reason: "invalid" })).toBe(
      "The host of this session cannot be given to the VNC client: edit the session to correct it.",
    );
    expect(vncNativeErrorText({ kind: "invalidField", field: "username", reason: "leadingDash" })).toBe(
      "The user name of this session cannot be given to the VNC client: edit the session to correct it.",
    );
    expect(vncNativeErrorText({ kind: "invalidField", field: "tunnelVia", reason: "missing" })).toBe(
      "The SSH session for the tunnel of this session cannot be given to the VNC client: edit the session to correct it.",
    );
    expect(vncNativeErrorText({ kind: "invalidField", field: "something", reason: "x" })).toBe(
      "A setting of this session cannot be given to the VNC client: edit the session to correct it.",
    );
    expect(vncNativeErrorText({ kind: "invalidField", field: "password", reason: "control" })).toBe(
      "The saved password contains a control character, so it cannot be given to the VNC client.",
    );
    expect(vncNativeErrorText({ kind: "connection", reason: "launch" })).toBe("The VNC client could not be started.");
    // A viewer that cannot be kept from clear text is not started for a public peer (R5b, R15).
    expect(vncNativeErrorText({ kind: "insecurePeer" })).toBe(
      "This VNC client cannot be made to require encryption, and the server is not on a private network, so PlexusTerm did not open it. Connect through an SSH session, use TigerVNC or TurboVNC, or set the session's Security to No encryption if you trust every network in between.",
    );
    // The tunnel's own failures read as the embedded pane's (R5a).
    expect(vncNativeErrorText({ kind: "sshAuthFailed" })).toBe("The SSH session used for this tunnel refused the login.");
    expect(vncNativeErrorText({ kind: "sshTunnel", reason: "channel" })).toContain("The SSH server could not reach the VNC host.");
    expect(vncNativeErrorText({ kind: "somethingNew", message: "raw text" })).toBe("The session could not be opened in the VNC client.");
    expect(vncNativeErrorText("boom")).toBe("The session could not be opened in the VNC client.");
  });

  it("tells a missing client apart", () => {
    expect(isVncNoClient({ kind: "unavailable", feature: "nativeClient" })).toBe(true);
    expect(isVncNoClient({ kind: "unavailable", feature: "sshTunnel" })).toBe(false);
    expect(isVncNoClient(null)).toBe(false);
  });

  it("says which viewer closed right away, and how", () => {
    expect(vncNativeExitText({ client: "TigerVNC", code: 1, signal: null, seconds: 0.4 })).toBe(
      "TigerVNC closed right away (exit 1).",
    );
    expect(vncNativeExitText({ client: "TurboVNC", code: null, signal: "SIGKILL", seconds: 1 })).toBe(
      "TurboVNC closed right away (signal SIGKILL).",
    );
  });
});
