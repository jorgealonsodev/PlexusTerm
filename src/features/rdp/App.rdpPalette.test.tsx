// @vitest-environment jsdom
/**
 * "Open in native client" in the palette (R3b, R15, R16): offered once, only on a remote desktop
 * tab; Enter opens the saved session in the system's client and keeps the tab; with no client it is
 * greyed out with the R16 message and launches nothing, while the palette's other RDP command keeps
 * working.
 */
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { open as pickFile } from "@tauri-apps/plugin-dialog";
import App from "../../App";
import { DEFAULT_SETTINGS } from "../settings/settings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
/** The session's video socket (slice 9): an open one, so a connected pane stays connected (L55). */
vi.mock("./frameTransport", () => ({ openVideo: () => ({ send: () => {}, close: () => {} }) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
/** Stands in for xterm: a terminal whose session starts at once. */
vi.mock("../terminal/TerminalView", () => ({
  TerminalView: function StubTerminal({ onSession }: { onSession?: (id: number | null) => void }) {
    useEffect(() => {
      onSession?.(5);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="terminal" />;
  },
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
  vi.mocked(pickFile).mockReset();
});

const desktop = { kind: "rdp", id: "r1", name: "build box", folder: "", host: "10.0.0.7", username: "admin", domain: "CORP" };
const rdpTab = { source: { sessionId: "r1" }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };
const localTab = { source: { target: { type: "local" } }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };
const FREERDP = { label: "FreeRDP", path: "/usr/bin/xfreerdp3" };
const NO_CLIENT = "No RDP client found. Install FreeRDP 3 (xfreerdp3) or set a client in Settings → Connections.";

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const calls = (cmd: string) => vi.mocked(invoke).mock.calls.filter(([c]) => c === cmd);

/** Starts with the saved RDP session "build box" and these tabs restored from tabs.json, this client found. */
async function start(tabs: unknown[], active = 0, client: unknown = null) {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "secret_exists") return true;
    if (cmd === "rdp_connect") return { id: "rdp:test", video: { port: 4000, token: "ab".repeat(32) } };
    if (cmd === "rdp_native_client") return client;
    if (cmd === "rdp_launch_native") return { client: FREERDP, credentials: "passed" };
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, restoreTabs: true });
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [desktop] });
    if (cmd === "tabs_state_load") return tabs.length ? JSON.stringify({ version: 1, active, tabs }) : null;
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
  // The tab connects only when it is shown (R4): the pane is there either way.
  if (tabs[active] === rdpTab) await screen.findByRole("status", { name: /^Remote desktop / });
  await settle();
}

/** Opens the palette, types `query` and lists the options it shows. */
const options = async (query: string) => {
  await act(() => void fireEvent.keyDown(window, { key: "P", ctrlKey: true, shiftKey: true }));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: query } });
  return screen.queryAllByRole("option").filter((option) => option.textContent?.includes(query));
};

/** Opens the palette, types `query` and runs the first item with Enter. */
const choose = async (query: string) => {
  await options(query);
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
  await settle();
};

const tabTitles = () => [...document.querySelectorAll(".tabbar [role=tab]")].map((tab) => tab.textContent);

describe("Open in native client in the palette (R3b, R15, R16)", () => {
  it("is offered once on an active RDP tab, and Enter opens the saved session there, keeping the tab", async () => {
    await start([rdpTab], 0, FREERDP);
    const [item, ...more] = await options("Open in native client");
    expect(more).toEqual([]);
    expect(item.getAttribute("aria-disabled")).toBeNull();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    await settle();
    const launched = calls("rdp_launch_native").map(
      ([, args]) => args as { request: { sessionId?: string; target: { host: string } } },
    );
    expect(launched.map(({ request }) => [request.sessionId, request.target.host])).toEqual([["r1", "10.0.0.7"]]);
    // The RDP tab stays: one pane, its title still there.
    expect(document.querySelectorAll(".rdp-pane")).toHaveLength(1);
    expect(tabTitles()[0]).toContain("rdp CORP\\admin@10.0.0.7");
  });

  it("is not offered when the active tab is a local terminal", async () => {
    await start([localTab, rdpTab], 0, FREERDP);
    expect(await options("Open in native client")).toEqual([]);
    expect(calls("rdp_launch_native")).toEqual([]);
  });

  it("is greyed out with the R16 message when no client is found, and Enter or a click launches nothing", async () => {
    await start([rdpTab], 0, null);
    const [item] = await options("Open in native client");
    await waitFor(() => expect(item.getAttribute("aria-disabled")).toBe("true"));
    expect(item.querySelector(".palette__detail")?.textContent?.trim()).toBe(NO_CLIENT);

    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    fireEvent.click(item);
    await settle();

    expect(calls("rdp_launch_native")).toEqual([]);
    // The palette stays open: nothing was run.
    expect(screen.getByRole("combobox")).toBeTruthy();
  });

  it("offers Save copied files… only while the remote clipboard holds files (R10c)", async () => {
    // The pane polls its session; this one says the remote's clipboard holds files.
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "rdp_files_state") return { remoteFiles: true };
      if (cmd === "rdp_save_files") return null;
      if (cmd === "secret_exists") return true;
      if (cmd === "rdp_connect") return { id: "rdp:test", video: { port: 4000, token: "ab".repeat(32) } };
      if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, restoreTabs: true });
      if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [desktop] });
      if (cmd === "tabs_state_load") return JSON.stringify({ version: 1, active: 0, tabs: [rdpTab] });
      return cmd.endsWith("_list") ? [] : null;
    });
    render(<App />);
    await screen.findByRole("status", { name: /^Remote desktop / });
    await settle();
    vi.mocked(pickFile).mockResolvedValue("/tmp/out");
    await choose("Save copied files…");
    expect(pickFile).toHaveBeenCalledWith(expect.objectContaining({ directory: true }));
    expect(calls("rdp_save_files")).toEqual([["rdp_save_files", { id: "rdp:tab-1", dir: "/tmp/out" }]]);
  });

  it("still lets New RDP connection open quick connect on RDP when no client is found", async () => {
    await start([rdpTab], 0, null);
    await choose("New RDP connection");
    const protocol = await screen.findByLabelText<HTMLSelectElement>("Protocol");
    expect(protocol.value).toBe("rdp");
    expect(screen.getByLabelText("Address")).toBeTruthy();
    expect(calls("rdp_launch_native")).toEqual([]);
  });
});
