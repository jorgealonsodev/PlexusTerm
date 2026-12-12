// @vitest-environment jsdom
/**
 * Settings → Connections → VNC client (V10, R15): an absolute path overriding the VNC viewer found,
 * checked through `vnc_native_client`; empty shows the viewer found. Kept on this computer only, as
 * the RDP client's path is.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { SettingsDialog } from "./SettingsDialog";
import { DEFAULT_SETTINGS, parseSettings } from "./settings";
import { LOCAL_SETTINGS } from "./settingsSync";
import { UpdateInstallationProvider } from "../updates/UpdateInstallation";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("./fontCatalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./fontCatalog")>()),
  detectInstalledFonts: () => ["Consolas"],
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(async () => {}) }));

/** What `vnc_native_client` answers for a client path ("" when none is set); throwing is an error. */
const clients = vi.hoisted(() => ({ answer: async (_path: string): Promise<unknown> => null }));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage = (_message: unknown) => {};
  },
  invoke: vi.fn(async (cmd: string, args?: { clientPath?: string }) => {
    if (cmd === "vnc_native_client") return clients.answer(args?.clientPath ?? "");
    if (cmd === "update_check") return { current: "0.1.2", latest: null };
    return null;
  }),
}));

afterEach(() => {
  cleanup();
  clients.answer = async () => null;
  vi.mocked(invoke).mockClear();
});

const TIGER = { kind: "tigerVnc", label: "TigerVNC", path: "/usr/bin/vncviewer", takesPassword: true };
const NO_CLIENT = "No VNC client found. Install TigerVNC (vncviewer) or set a client in Settings → Connections.";
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const probes = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "vnc_native_client");
const status = () => document.querySelector("[data-vnc-client-status]")?.textContent ?? null;

function open(vncClientPath = "", section: "ssh" | "general" = "ssh") {
  const onSave = vi.fn();
  render(
    <UpdateInstallationProvider>
      <SettingsDialog settings={{ ...DEFAULT_SETTINGS, vncClientPath }} onSave={onSave} onCancel={() => {}} initialSection={section} />
    </UpdateInstallationProvider>,
  );
  return onSave;
}
const field = () => screen.getByLabelText(/^VNC client/) as HTMLInputElement;

describe("Settings → Connections → VNC client (R15)", () => {
  it("shows the viewer found when no path is set", async () => {
    clients.answer = async () => TIGER;
    open();
    await settle();
    expect(field().value).toBe("");
    expect(probes()).toEqual([["vnc_native_client", {}]]);
    expect(status()).toBe("Found: TigerVNC (/usr/bin/vncviewer)");
  });

  it("says no viewer was found", async () => {
    open();
    await settle();
    expect(status()).toBe(NO_CLIENT);
  });

  it("checks a typed path through vnc_native_client and saves it trimmed", async () => {
    clients.answer = async (path) => (path ? { ...TIGER, kind: "turboVnc", label: "TurboVNC", path } : TIGER);
    const onSave = open();
    await settle();
    fireEvent.change(field(), { target: { value: "  /opt/TurboVNC/bin/vncviewer " } });
    await settle();
    expect(probes().slice(-1)[0]).toEqual(["vnc_native_client", { clientPath: "/opt/TurboVNC/bin/vncviewer" }]);
    expect(status()).toBe("Uses TurboVNC");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ vncClientPath: "/opt/TurboVNC/bin/vncviewer" }));
  });

  it("says when nothing usable is at that path (invalidField clientPath)", async () => {
    clients.answer = async (path) => {
      if (path) throw { kind: "invalidField", field: "clientPath", reason: "notFound" };
      return null;
    };
    open("/opt/missing/vncviewer");
    await settle();
    expect(probes()).toEqual([["vnc_native_client", { clientPath: "/opt/missing/vncviewer" }]]);
    expect(status()).toBe("No program was found at this path.");
  });

  it("refuses a path that is not absolute without asking the backend", async () => {
    open();
    await settle();
    const before = probes().length;
    fireEvent.change(field(), { target: { value: "vncviewer" } });
    await settle();
    expect(probes()).toHaveLength(before);
    expect(status()).toBe("Enter the program's full path, such as /usr/bin/vncviewer.");
  });

  it("leaves the RDP client path as it is", async () => {
    clients.answer = async () => TIGER;
    const onSave = open();
    await settle();
    fireEvent.change(field(), { target: { value: "/usr/bin/vncviewer" } });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ vncClientPath: "/usr/bin/vncviewer", rdpClientPath: "" }));
  });

  it("asks nothing while Connections is not the open section", async () => {
    open("", "general");
    await settle();
    expect(probes()).toEqual([]);
  });
});

describe("the VNC client path setting", () => {
  it("defaults to empty, reads a trimmed text, drops a path over 4096 characters, and stays on this computer", () => {
    expect(DEFAULT_SETTINGS.vncClientPath).toBe("");
    expect(parseSettings(JSON.stringify({ vncClientPath: "  /usr/bin/vncviewer  " })).vncClientPath).toBe("/usr/bin/vncviewer");
    expect(parseSettings(JSON.stringify({ vncClientPath: 5 })).vncClientPath).toBe("");
    expect(parseSettings(JSON.stringify({ vncClientPath: `/${"x".repeat(4096)}` })).vncClientPath).toBe("");
    expect(LOCAL_SETTINGS.has("vncClientPath")).toBe(true);
  });
});
