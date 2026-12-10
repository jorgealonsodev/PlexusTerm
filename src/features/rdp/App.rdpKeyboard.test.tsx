// @vitest-environment jsdom
/**
 * R3b, R9: the palette's keyboard command for a remote desktop. "Send Ctrl+Alt+Del" is offered on
 * a connected RDP tab and reaches the remote on the session's socket, and says so when nothing
 * could be sent; never on a terminal tab. There is no "Release keyboard" command (L55): while
 * the pane has the keyboard the palette shortcut goes to the remote, and opening the palette
 * releases it anyway.
 */
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";
import { DEFAULT_SETTINGS } from "../settings/settings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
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
/** What the pane sent on its video socket. */
const socket = vi.hoisted(() => ({ sent: [] as ArrayBuffer[] }));
/** Makes the pane controls report that nothing was sent (a pane without its socket). */
const controls = vi.hoisted(() => ({ fail: false }));
vi.mock("./rdpControls", async (original) => {
  const actual = await original<typeof import("./rdpControls")>();
  return { ...actual, sendRdpCtrlAltDel: (id: string) => (controls.fail ? false : actual.sendRdpCtrlAltDel(id)) };
});
vi.mock("./frameTransport", () => ({
  openVideo: () => ({ send: (message: ArrayBuffer) => socket.sent.push(message), close: () => {} }),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  socket.sent.length = 0;
  controls.fail = false;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

const desktop = { kind: "rdp", id: "r1", name: "build box", folder: "", host: "10.0.0.7" };
const rdpTab = { source: { sessionId: "r1" }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };
const localTab = { source: { target: { type: "local" } }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

async function start(tabs: unknown[], active = 0) {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "rdp_connect") return { id: "rdp:test", video: { port: 4000, token: "ab".repeat(32) } };
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, restoreTabs: true });
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [desktop] });
    if (cmd === "tabs_state_load") return JSON.stringify({ version: 1, active, tabs });
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
  await settle();
}

const options = async (query: string) => {
  await act(() => void fireEvent.keyDown(window, { key: "P", ctrlKey: true, shiftKey: true }));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: query } });
  return screen.queryAllByRole("option").filter((option) => option.textContent?.includes(query));
};

/** Every key event the pane sent, as `[flags, scancode]`. */
function keys(): number[][] {
  const out: number[][] = [];
  for (const message of socket.sent) {
    const view = new DataView(message);
    if (view.getUint8(0) !== 1) continue;
    for (let i = 0; i < view.getUint16(1, true); i += 1) {
      const at = 3 + i * 8;
      if (view.getUint8(at) === 1) out.push([view.getUint8(at + 1), view.getUint16(at + 2, true)]);
    }
  }
  return out;
}

describe("the palette's remote keyboard commands (R3b, R9)", () => {
  it("sends Ctrl+Alt+Del to the active, connected RDP tab", async () => {
    await start([rdpTab]);
    await waitFor(() => expect(document.querySelector(".rdp-pane")?.getAttribute("data-rdp-state")).toBe("connected"));
    const [item, ...more] = await options("Send Ctrl+Alt+Del");
    expect(more).toEqual([]);
    expect(item.getAttribute("aria-disabled")).toBeNull();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    await settle();
    expect(keys()).toEqual([
      [0, 0x1d],
      [0, 0x38],
      [2, 0x53],
      [3, 0x53],
      [1, 0x38],
      [1, 0x1d],
    ]);
  });

  it("says so when Ctrl+Alt+Del could not be sent", async () => {
    await start([rdpTab]);
    await waitFor(() => expect(document.querySelector(".rdp-pane")?.getAttribute("data-rdp-state")).toBe("connected"));
    controls.fail = true;
    await options("Send Ctrl+Alt+Del");
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    await settle();
    expect(keys()).toEqual([]);
    expect(await screen.findByText("Ctrl+Alt+Del was not sent: the remote desktop is not connected.")).toBeTruthy();
  });

  it("offers no command on a terminal tab, and never a Release keyboard command", async () => {
    await start([localTab, rdpTab]);
    expect(await options("Send Ctrl+Alt+Del")).toEqual([]);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    expect(await options("Release keyboard")).toEqual([]);
  });

  it("offers no Release keyboard command, even while the pane has the keyboard", async () => {
    await start([rdpTab]);
    await waitFor(() => expect(document.querySelector(".rdp-pane")?.getAttribute("data-rdp-state")).toBe("connected"));
    act(() => (screen.getByLabelText("Remote desktop keyboard") as HTMLTextAreaElement).focus());
    expect(await options("Release keyboard")).toEqual([]);
  });
});
