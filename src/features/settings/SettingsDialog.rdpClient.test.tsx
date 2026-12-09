// @vitest-environment jsdom
/**
 * Settings → Connections → RDP client (R16): an absolute path overriding the discovered client,
 * checked through `rdp_native_client`; empty shows the client found. Kept on this computer only.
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

/** What `rdp_native_client` answers for a client path ("" when none is set); throwing is an error. */
const clients = vi.hoisted(() => ({ answer: async (_path: string): Promise<unknown> => null }));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage = (_message: unknown) => {};
  },
  invoke: vi.fn(async (cmd: string, args?: { clientPath?: string }) => {
    if (cmd === "rdp_native_client") return clients.answer(args?.clientPath ?? "");
    if (cmd === "update_check") return { current: "0.1.2", latest: null };
    return null;
  }),
}));

afterEach(() => {
  cleanup();
  clients.answer = async () => null;
  vi.mocked(invoke).mockClear();
});

const NO_CLIENT = "No RDP client found. Install FreeRDP 3 (xfreerdp3) or set a client in Settings → Connections.";
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const probes = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "rdp_native_client");
const status = () => document.querySelector("[data-rdp-client-status]")?.textContent ?? null;

function open(rdpClientPath = "", section: "ssh" | "general" = "ssh") {
  const onSave = vi.fn();
  render(
    <UpdateInstallationProvider>
      <SettingsDialog settings={{ ...DEFAULT_SETTINGS, rdpClientPath }} onSave={onSave} onCancel={() => {}} initialSection={section} />
    </UpdateInstallationProvider>,
  );
  return onSave;
}
const field = () => screen.getByLabelText(/^RDP client/) as HTMLInputElement;

describe("Settings → Connections → RDP client (R16)", () => {
  it("shows the client found when no path is set", async () => {
    clients.answer = async () => ({ label: "FreeRDP", path: "/usr/bin/xfreerdp3" });
    open();
    await settle();
    expect(field().value).toBe("");
    expect(probes()).toEqual([["rdp_native_client", {}]]);
    expect(status()).toBe("Found: FreeRDP (/usr/bin/xfreerdp3)");
  });

  it("says no client was found, with the R16 message", async () => {
    open();
    await settle();
    expect(status()).toBe(NO_CLIENT);
  });

  it("checks a path typed through rdp_native_client and saves it trimmed", async () => {
    clients.answer = async (path) => (path ? { label: "Thincast", path } : { label: "FreeRDP", path: "/usr/bin/xfreerdp3" });
    const onSave = open();
    await settle();
    fireEvent.change(field(), { target: { value: "  /opt/thincast/thincast-client " } });
    await settle();
    expect(probes().slice(-1)[0]).toEqual(["rdp_native_client", { clientPath: "/opt/thincast/thincast-client" }]);
    expect(status()).toBe("Uses Thincast");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ rdpClientPath: "/opt/thincast/thincast-client" }));
  });

  it("says when nothing is at that path (clientNotFound)", async () => {
    clients.answer = async (path) => {
      if (path) throw { kind: "clientNotFound", path };
      return null;
    };
    open("/opt/missing/client");
    await settle();
    expect(probes()).toEqual([["rdp_native_client", { clientPath: "/opt/missing/client" }]]);
    expect(status()).toBe("No program was found at this path.");
  });

  it("refuses a path that is not absolute without asking the backend", async () => {
    open();
    await settle();
    const before = probes().length;
    fireEvent.change(field(), { target: { value: "xfreerdp3" } });
    await settle();
    expect(probes()).toHaveLength(before);
    expect(status()).toBe("Enter the program's full path, such as /usr/bin/xfreerdp3.");
  });

  it("goes back to the client found with Find automatically", async () => {
    clients.answer = async (path) => (path ? { label: "Thincast", path } : { label: "FreeRDP", path: "/usr/bin/xfreerdp3" });
    const onSave = open("/opt/thincast/thincast-client");
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Find automatically" }));
    await settle();
    expect(field().value).toBe("");
    expect(status()).toBe("Found: FreeRDP (/usr/bin/xfreerdp3)");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ rdpClientPath: "" }));
  });

  it("says it is checking while a changed path is checked, not the previous result", async () => {
    clients.answer = async (path) => (path ? new Promise(() => {}) : { label: "FreeRDP", path: "/usr/bin/xfreerdp3" });
    open();
    await settle();
    expect(status()).toBe("Found: FreeRDP (/usr/bin/xfreerdp3)");
    fireEvent.change(field(), { target: { value: "/opt/thincast/thincast-client" } });
    await settle();
    expect(status()).toBe("Checking the RDP client…");
  });

  it("keeps a long valid path (over 1024 characters)", async () => {
    const long = `/opt/${"d/".repeat(700)}xfreerdp3`;
    clients.answer = async (path) => ({ label: "FreeRDP", path });
    const onSave = open();
    await settle();
    fireEvent.change(field(), { target: { value: long } });
    await settle();
    expect(probes().slice(-1)[0]).toEqual(["rdp_native_client", { clientPath: long }]);
    expect(status()).toBe("Uses FreeRDP");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ rdpClientPath: long }));
  });

  it("refuses a path over 4096 characters with a visible status, keeping the saved one", async () => {
    clients.answer = async (path) => ({ label: "FreeRDP", path: path || "/usr/bin/xfreerdp3" });
    const onSave = open("/usr/bin/xfreerdp");
    await settle();
    const before = probes().length;
    fireEvent.change(field(), { target: { value: `/${"x".repeat(4096)}` } });
    await settle();
    expect(probes()).toHaveLength(before);
    expect(status()).toBe("The path can have at most 4096 characters.");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    // Never saved emptied or cut: the saved path stays.
    expect(onSave.mock.calls.map(([saved]) => saved.rdpClientPath).filter((path) => path !== "/usr/bin/xfreerdp")).toEqual([]);
  });

  it("ignores the answer for a path that is no longer the one in the field", async () => {
    let answerSlow!: (client: unknown) => void;
    clients.answer = async (path) =>
      path === "/opt/slow/xfreerdp3" ? new Promise((resolve) => (answerSlow = resolve)) : { label: "Thincast", path };
    open();
    await settle();
    fireEvent.change(field(), { target: { value: "/opt/slow/xfreerdp3" } });
    await settle();
    expect(status()).toBe("Checking the RDP client…");
    fireEvent.change(field(), { target: { value: "/opt/thincast/thincast-client" } });
    await settle();
    expect(status()).toBe("Uses Thincast");
    // The older check's answer arrives late: the `live` guard keeps it from replacing the newer one.
    await act(async () => answerSlow({ label: "FreeRDP", path: "/opt/slow/xfreerdp3" }));
    await settle();
    expect(status()).toBe("Uses Thincast");
  });

  it("asks nothing while Connections is not the open section", async () => {
    open("", "general");
    await settle();
    expect(probes()).toEqual([]);
  });
});

describe("the RDP client path setting", () => {
  it("defaults to empty, reads a trimmed text, and stays on this computer", () => {
    expect(DEFAULT_SETTINGS.rdpClientPath).toBe("");
    expect(parseSettings(JSON.stringify({ rdpClientPath: "  /usr/bin/xfreerdp  " })).rdpClientPath).toBe("/usr/bin/xfreerdp");
    expect(parseSettings(JSON.stringify({ rdpClientPath: 5 })).rdpClientPath).toBe("");
    expect(LOCAL_SETTINGS.has("rdpClientPath")).toBe(true);
  });

  it("keeps a path of up to 4096 characters and drops a longer one (its own rule, not the local shell's 1024)", () => {
    const long = `/${"x".repeat(4095)}`;
    expect(parseSettings(JSON.stringify({ rdpClientPath: `/${"x".repeat(1500)}` })).rdpClientPath).toBe(`/${"x".repeat(1500)}`);
    expect(parseSettings(JSON.stringify({ rdpClientPath: long })).rdpClientPath).toBe(long);
    expect(parseSettings(JSON.stringify({ rdpClientPath: `${long}x` })).rdpClientPath).toBe("");
  });
});
