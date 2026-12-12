// @vitest-environment jsdom
/**
 * V6 (R9, R10, R14): the command palette's entries for a VNC tab. A connected VNC tab offers the
 * five quality levels and the three scaling modes, marking the ones in force; picking one reaches
 * the live session. R13's status display toggle serves VNC too.
 */
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";
import { DEFAULT_SETTINGS } from "../settings/settings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("../rdp/frameTransport", () => ({ openVideo: () => ({ send: () => {}, close: () => {} }) }));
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

const desktop = {
  kind: "vnc",
  id: "v1",
  name: "vm",
  folder: "",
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
const vncTab = { source: { sessionId: "v1" }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

async function start(tabs: unknown[]) {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "secret_exists") return true;
    if (cmd === "vnc_connect") return { id: "vnc:pane-1", video: { port: 4000, token: "ab".repeat(32) } };
    if (cmd === "vnc_stats") return { quality: "auto", level: "medium", serverBound: false };
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, restoreTabs: true });
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [desktop] });
    if (cmd === "tabs_state_load") return JSON.stringify({ version: 1, active: 0, tabs });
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

/** The label the palette shows for an option (its group's name follows it in the row). */
const labelOf = (option: HTMLElement) => option.querySelector(".palette__label")?.textContent ?? "";

const qualityCalls = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "vnc_set_quality");

describe("the VNC tab's palette entries (R9, R10, R14)", () => {
  it("offers the quality levels of a connected session, marking the one in force", async () => {
    await start([vncTab]);
    // The palette ranks what matches, so the levels are compared as a set.
    const offered = (await options("Quality:")).map(labelOf).sort();
    expect(offered).toEqual(
      ["✓ Quality: Automatic", "Quality: Lossless", "Quality: High", "Quality: Medium", "Quality: Low"].sort(),
    );
    await choose("Quality: Lossless");
    expect(qualityCalls()).toEqual([["vnc_set_quality", { id: "vnc:tab-1", quality: "lossless" }]]);
    // The palette now says which level is in force.
    expect(labelOf((await options("Quality: Lossless"))[0])).toBe("✓ Quality: Lossless");
  });

  it("offers the scaling modes of a connected session, and runs the one picked", async () => {
    await start([vncTab]);
    expect((await options("Scaling:")).map(labelOf).sort()).toEqual(
      ["✓ Scaling: Resize the remote desktop", "Scaling: Scale to the pane", "Scaling: 1:1 pixels"].sort(),
    );
    await choose("Scaling: 1:1 pixels");
    // The pane shows 1:1 pixels now: the desktop canvas carries the mode's class.
    expect(document.querySelector(".vnc-pane__desktop--none")).not.toBeNull();
  });

  it("toggles the VNC status display with the same command as an RDP tab's (R14)", async () => {
    await start([vncTab]);
    expect(document.querySelector(".vnc-hud")).toBeNull();
    await choose("Toggle the remote desktop's status display");
    expect(document.querySelector(".vnc-hud")).not.toBeNull();
    await choose("Toggle the remote desktop's status display");
    expect(document.querySelector(".vnc-hud")).toBeNull();
  });

  it("offers no quality while the session is not connected", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, restoreTabs: true });
      if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [desktop] });
      if (cmd === "tabs_state_load") return JSON.stringify({ version: 1, active: 0, tabs: [vncTab] });
      if (cmd === "vnc_connect") throw { kind: "insecurePeer" };
      return cmd.endsWith("_list") ? [] : null;
    });
    render(<App />);
    await settle();
    expect(await options("Quality:")).toEqual([]);
  });

  it("offers V9 palette actions (clipboard, view-only, refresh, screenshots) and updates tab title from desktopName", async () => {
    const { save } = await import("@tauri-apps/plugin-dialog");
    vi.mocked(save).mockResolvedValueOnce("/tmp/vnc-shot.png");
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "secret_exists") return true;
      if (cmd === "vnc_connect") return { id: "vnc:pane-1", desktopName: "Lab VM", video: { port: 4000, token: "ab".repeat(32) } };
      if (cmd === "vnc_stats") {
        return {
          quality: "auto",
          level: "medium",
          serverBound: false,
          clipboardEnabled: true,
          clipboardExtended: true,
          clipboardAvailable: true,
          clipboardLatin1Replaced: false,
        };
      }
      if (cmd === "vnc_set_clipboard" || cmd === "vnc_set_view_only" || cmd === "vnc_refresh") return true;
      if (cmd === "vnc_screenshot_to_file" || cmd === "vnc_screenshot_to_clipboard") return true;
      if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, restoreTabs: true });
      if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [desktop] });
      if (cmd === "tabs_state_load") return JSON.stringify({ version: 1, active: 0, tabs: [vncTab] });
      return cmd.endsWith("_list") ? [] : null;
    });
    render(<App />);
    await settle();

    // DesktopName updates the tab title.
    expect(screen.getByRole("tab", { name: /Lab VM/ })).toBeTruthy();

    await choose("Shared clipboard");
    expect(invoke).toHaveBeenCalledWith("vnc_set_clipboard", { id: "vnc:tab-1", enabled: false });

    await choose("View only");
    expect(invoke).toHaveBeenCalledWith("vnc_set_view_only", { id: "vnc:tab-1", viewOnly: true });

    await choose("Refresh screen");
    expect(invoke).toHaveBeenCalledWith("vnc_refresh", { id: "vnc:tab-1" });

    await choose("Save screenshot to file");
    expect(invoke).toHaveBeenCalledWith("vnc_screenshot_to_file", { id: "vnc:tab-1", path: "/tmp/vnc-shot.png" });

    await choose("Copy screenshot to clipboard");
    expect(invoke).toHaveBeenCalledWith("vnc_screenshot_to_clipboard", { id: "vnc:tab-1" });
  });
});
