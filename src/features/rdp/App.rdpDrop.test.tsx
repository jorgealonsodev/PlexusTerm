// @vitest-environment jsdom
/**
 * Slice 13b (R10b): a file drag from the PlexusTerm explorer delivered on an RDP pane reaches that
 * pane (the app routes it by the pane's `data-rdp-pane`), which offers the paths to the remote
 * desktop; and an SFTP session's paths are refused.
 */
import { useEffect } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";
import { deliverDrop } from "../drop/pathDrag";
import { DEFAULT_SETTINGS } from "../settings/settings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("./frameTransport", () => ({ openVideo: () => ({ send: () => {}, close: () => {} }) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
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
});

const desktop = { kind: "rdp", id: "r1", name: "build box", folder: "", host: "10.0.0.7", username: "admin", domain: "CORP" };
const rdpTab = { source: { sessionId: "r1" }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };
const settle = (ms = 30) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const calls = (cmd: string) => vi.mocked(invoke).mock.calls.filter(([c]) => c === cmd);

/** Restores the saved RDP session, this window showing its tab, connected. */
async function start() {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "secret_exists") return true;
    if (cmd === "rdp_connect") return { id: "rdp:test", video: { port: 4000, token: "ab".repeat(32) } };
    if (cmd === "rdp_copy_files") return { files: 1, bytes: 4, acknowledged: true };
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, restoreTabs: true });
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [desktop] });
    if (cmd === "tabs_state_load") return JSON.stringify({ version: 1, active: 0, tabs: [rdpTab] });
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
  await screen.findByRole("status", { name: /^Remote desktop / });
  await settle();
}

describe("a file drag delivered on an RDP pane (R10b)", () => {
  it("offers the explorer's local paths to the remote desktop", async () => {
    await start();
    const pane = screen.getByRole("status", { name: /^Remote desktop / }).closest("[data-drop-pane]");
    expect(pane).toBeTruthy();
    await act(async () => {
      deliverDrop({ origin: { kind: "local" }, paths: [{ path: "/tmp/notes.txt", isDir: false }] }, pane);
    });
    await settle();
    expect(calls("rdp_copy_files")).toEqual([
      ["rdp_copy_files", { id: "rdp:tab-1", paths: ["/tmp/notes.txt"] }],
    ]);
  });

  it("refuses an SFTP session's paths with the R10b message", async () => {
    await start();
    const pane = screen.getByRole("status", { name: /^Remote desktop / }).closest("[data-drop-pane]");
    await act(async () => {
      deliverDrop({ origin: { kind: "sftp", sessionId: 3 }, paths: [{ path: "/srv/notes.txt", isDir: false }] }, pane);
    });
    await settle();
    expect(screen.getByText("Only local files can be dropped on a remote desktop")).toBeTruthy();
    expect(calls("rdp_copy_files")).toEqual([]);
  });
});
