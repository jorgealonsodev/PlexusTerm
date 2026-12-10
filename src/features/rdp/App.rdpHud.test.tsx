// @vitest-environment jsdom
/**
 * R13 (PRD slice 14): the status HUD's toggle from the command palette. It is offered on a remote
 * desktop tab only, and running it shows the pane's HUD; running it again hides it.
 */
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";
import { DEFAULT_SETTINGS } from "../settings/settings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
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
});

const desktop = { kind: "rdp", id: "r1", name: "build box", folder: "", host: "10.0.0.7", username: "admin", domain: "CORP" };
const rdpTab = { source: { sessionId: "r1" }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };
const localTab = { source: { target: { type: "local" } }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

async function start(tabs: unknown[], active = 0) {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "secret_exists") return true;
    if (cmd === "rdp_connect") return { id: "rdp:pane-1", video: { port: 4000, token: "ab".repeat(32) } };
    if (cmd === "rdp_stats") return { capabilityVersion: "8.1", codec: "avc420", roundTripMs: 12.3, decodeMs: 4.2 };
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, restoreTabs: true });
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [desktop] });
    if (cmd === "tabs_state_load") return JSON.stringify({ version: 1, active, tabs });
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
  await settle();
}

/** Opens the palette, types `query` and lists what it offers. */
const options = async (query: string) => {
  await act(() => void fireEvent.keyDown(window, { key: "P", ctrlKey: true, shiftKey: true }));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: query } });
  return screen.queryAllByRole("option").filter((option) => option.textContent?.includes(query));
};

const choose = async (query: string) => {
  await options(query);
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
  await settle();
};

describe("the status HUD's palette command (R13)", () => {
  it("is offered on a remote desktop, and running it shows the HUD, then hides it", async () => {
    await start([rdpTab]);
    expect(document.querySelector(".rdp-hud")).toBeNull();
    await choose("Toggle the remote desktop's status display");
    expect(document.querySelector(".rdp-hud")).toBeTruthy();
    await choose("Toggle the remote desktop's status display");
    expect(document.querySelector(".rdp-hud")).toBeNull();
  });

  it("is not offered on a local terminal", async () => {
    await start([localTab, rdpTab], 0);
    expect(await options("Toggle the remote desktop's status display")).toEqual([]);
  });
});
