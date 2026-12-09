/**
 * Opening an RDP session in the system's client (R15–R17): the exact commands and arguments sent
 * to the backend, and the translated text of every result and error kind (never a raw kind).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { setLocale } from "../../i18n/i18n";
import type { RdpTarget } from "../sessions/types";
import {
  isAbsoluteClientPath,
  launchNative,
  nativeClientFor,
  nativeErrorText,
  nativeLaunchedText,
  nativePasswordFailure,
} from "./nativeClient";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

afterEach(() => {
  vi.mocked(invoke).mockReset();
  setLocale("en");
});

const target: RdpTarget = {
  type: "rdp",
  host: "win",
  port: 3389,
  username: "admin",
  adminSession: false,
  resolution: "fit",
  scale: 100,
  mode: "native",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: false,
};

describe("the native client commands", () => {
  it("asks which client would open, with the override only when one is set", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ label: "FreeRDP", path: "/usr/bin/xfreerdp3" });
    expect(await nativeClientFor("")).toEqual({ label: "FreeRDP", path: "/usr/bin/xfreerdp3" });
    expect(vi.mocked(invoke).mock.calls[0]).toEqual(["rdp_native_client", {}]);
    vi.mocked(invoke).mockResolvedValueOnce(null);
    expect(await nativeClientFor(" /opt/thincast/thincast-client ")).toBeNull();
    expect(vi.mocked(invoke).mock.calls[1]).toEqual(["rdp_native_client", { clientPath: "/opt/thincast/thincast-client" }]);
  });

  it("launches with the target and session, and a password or client path only when given", async () => {
    const launched = { client: { label: "FreeRDP", path: "/usr/bin/xfreerdp3" }, credentials: "passed" };
    vi.mocked(invoke).mockResolvedValue(launched);
    expect(await launchNative({ target, sessionId: "r1", clientPath: "" })).toEqual(launched);
    expect(vi.mocked(invoke).mock.calls[0]).toEqual(["rdp_launch_native", { request: { target, sessionId: "r1" } }]);
    await launchNative({ target, password: "s3cret", clientPath: "/usr/bin/xfreerdp" });
    expect(vi.mocked(invoke).mock.calls[1]).toEqual([
      "rdp_launch_native",
      { request: { target, password: "s3cret", clientPath: "/usr/bin/xfreerdp" } },
    ]);
  });
});

describe("what the user is told after a launch (R15, R17)", () => {
  const client = { label: "Remote Desktop Connection", path: "C:\\Windows\\System32\\mstsc.exe" };
  it("names the client, and says which password it uses", () => {
    expect(nativeLaunchedText({ client, credentials: "passed" }, false)).toBe("Opened in Remote Desktop Connection");
    expect(nativeLaunchedText({ client, credentials: "existing" }, false)).toBe(
      "Opened in Remote Desktop Connection. It signs in with the credential already saved in Windows for this host, not the password given here.",
    );
    expect(nativeLaunchedText({ client, credentials: "prompt" }, false)).toBe(
      "Opened in Remote Desktop Connection. It asks for the password itself.",
    );
  });

  it("is translated", () => {
    setLocale("es");
    expect(nativeLaunchedText({ client, credentials: "passed" }, false)).toBe("Abierto en Remote Desktop Connection");
  });
});

describe("FreeRDP is restricted to NLA unless the session allows logins without it (4497a9f)", () => {
  const NLA_ONLY =
    "It only connects to servers that use NLA: for one without it (xrdp by default, or Windows with NLA turned off), turn on “Allow logins without Network Level Authentication” in the session.";
  const freerdp = (label: string) => ({ client: { label, path: "/usr/bin/x" }, credentials: "passed" as const });

  it.each(["FreeRDP", "FreeRDP (Flatpak)", "Thincast"])("says so after opening in %s when the session requires NLA", (label) => {
    expect(nativeLaunchedText(freerdp(label), false)).toBe(`Opened in ${label}. ${NLA_ONLY}`);
  });

  it("adds it after what the client does with the password", () => {
    const thincast = { client: { label: "Thincast", path: "/opt/thincast/thincast-client" }, credentials: "prompt" as const };
    expect(nativeLaunchedText(thincast, false)).toBe(`Opened in Thincast. It asks for the password itself. ${NLA_ONLY}`);
  });

  it("says nothing of NLA when the session allows logins without it, or for other clients", () => {
    expect(nativeLaunchedText(freerdp("FreeRDP"), true)).toBe("Opened in FreeRDP");
    expect(nativeLaunchedText(freerdp("Remmina"), false)).toBe("Opened in Remmina");
    expect(nativeLaunchedText(freerdp("Remote Desktop Connection"), false)).toBe("Opened in Remote Desktop Connection");
  });

  it("is translated, naming the session setting as the form shows it", () => {
    setLocale("es");
    const text = nativeLaunchedText(freerdp("FreeRDP"), false);
    expect(text).toContain("Permitir inicios de sesión sin autenticación a nivel de red");
    expect(text).not.toContain("NLA turned off");
  });
});

describe("the backend's errors, translated (never a raw kind)", () => {
  const cases: [unknown, string][] = [
    [
      { kind: "noClient" },
      "No RDP client found. Install FreeRDP 3 (xfreerdp3) or set a client in Settings → Connections.",
    ],
    [
      { kind: "clientNotFound", path: "/opt/x/client" },
      "The RDP client /opt/x/client was not found. Check the path in Settings → Connections.",
    ],
    [
      { kind: "invalidField", field: "gatewayUser", reason: "it contains a comma" },
      "The gateway user name of this session cannot be given to the RDP client: edit the session to correct it.",
    ],
    [
      { kind: "invalidField", field: "host", reason: "it is not a host name or address" },
      "The host of this session cannot be given to the RDP client: edit the session to correct it.",
    ],
    [
      { kind: "invalidField", field: "somethingNew", reason: "x" },
      "A setting of this session cannot be given to the RDP client: edit the session to correct it.",
    ],
    [{ kind: "invalidField", field: "password", reason: "it contains a line break" }, "The password cannot contain a line break."],
    [{ kind: "file", message: "disk full" }, "The connection file for the RDP client could not be written: disk full"],
    [{ kind: "launch", message: "permission denied" }, "The RDP client could not be started: permission denied"],
    [
      { kind: "credential", message: "access denied" },
      "The password could not be handed to Remote Desktop Connection: access denied",
    ],
    [{ kind: "passwordRequired" }, "FreeRDP cannot ask for the password: type it when PlexusTerm asks for it."],
    [{ kind: "usernameRequired" }, "FreeRDP cannot ask for the user name: set one in the session."],
    [
      { kind: "gatewayPasswordRequired" },
      "FreeRDP cannot ask for the gateway password: leave the gateway user name empty to sign in to the gateway as the session's user, or use another RDP client.",
    ],
    [{ kind: "brandNewKind", message: "x" }, "The session could not be opened in the RDP client."],
    ["plain failure", "The session could not be opened in the RDP client."],
    [null, "The session could not be opened in the RDP client."],
  ];
  for (const [err, text] of cases) {
    it(`${JSON.stringify(err)}`, () => {
      expect(nativeErrorText(err)).toBe(text);
    });
  }

  // Verifier regression (L31): unknown or malformed errors never show a raw kind or reach a prototype key.
  it.each([[{ kind: "brandNew" }], ["plain string error"], [null], [{ kind: 5 }], [{ kind: "toString" }]])(
    "%j gets the generic text",
    (err) => {
      expect(nativeErrorText(err)).toBe("The session could not be opened in the RDP client.");
    },
  );

  it("an invalid field named __proto__ gets the invalid-setting text", () => {
    expect(nativeErrorText({ kind: "invalidField", field: "__proto__" })).toBe(
      "A setting of this session cannot be given to the RDP client: edit the session to correct it.",
    );
  });

  it("gives gatewayPasswordRequired its own text in every language", () => {
    const english = nativeErrorText({ kind: "gatewayPasswordRequired" });
    for (const locale of ["es", "de", "fr", "pt-BR", "ja", "ko", "zh-CN", "hi", "ar"] as const) {
      setLocale(locale);
      const text = nativeErrorText({ kind: "gatewayPasswordRequired" });
      expect(text, locale).not.toBe(english);
      expect(text, locale).not.toBe(nativeErrorText({ kind: "brandNew" }));
      expect(text, locale).not.toBe(nativeErrorText({ kind: "passwordRequired" }));
    }
  });

  it("is translated", () => {
    setLocale("de");
    expect(nativeErrorText({ kind: "brandNewKind" })).not.toBe("The session could not be opened in the RDP client.");
    expect(nativeErrorText({ kind: "brandNewKind" })).not.toContain("brandNewKind");
  });
});

describe("the password prompt fixes only passwordRequired (generic password flow)", () => {
  it("classifies passwordRequired as a missing password and nothing else", () => {
    expect(nativePasswordFailure({ kind: "passwordRequired" })).toBe("missing");
    expect(nativePasswordFailure({ kind: "usernameRequired" })).toBeNull();
    expect(nativePasswordFailure("x")).toBeNull();
  });
});

describe("the client path override must be absolute (R16)", () => {
  it("accepts Unix, Windows drive and UNC paths only", () => {
    for (const path of ["/usr/bin/xfreerdp3", "C:\\Program Files\\x.exe", "c:/x.exe", "\\\\server\\share\\x.exe"]) {
      expect(isAbsoluteClientPath(path), path).toBe(true);
    }
    for (const path of ["xfreerdp3", "bin/xfreerdp", "C:x.exe", "~/bin/x", ""]) {
      expect(isAbsoluteClientPath(path), path).toBe(false);
    }
  });
});
