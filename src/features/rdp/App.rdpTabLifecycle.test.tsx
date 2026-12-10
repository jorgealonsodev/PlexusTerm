// @vitest-environment jsdom
/**
 * R14a in the app: an RDP tab's icon follows its pane's connection, and the tab menu's Sign out and
 * Disconnect reach the backend for that tab's session (`rdp_sign_out`, `rdp_disconnect`); the end
 * the backend reports shows in the pane and the icon.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";
import { DEFAULT_SETTINGS } from "../settings/settings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
/** The session's video socket (slice 9): an open one, so a connected pane stays connected (L55). */
vi.mock("./frameTransport", () => ({ openVideo: () => ({ send: () => {}, close: () => {} }) }));
/** The event listeners the app registers: a test sends an event through their handlers. */
const listeners = vi.hoisted(() => ({
  registered: [] as { event: string; handler: (event: { payload: unknown }) => void }[],
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.registered.push({ event, handler });
    return () => {};
  }),
}));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("../terminal/TerminalView", () => ({ TerminalView: () => <div data-testid="terminal" /> }));

afterEach(() => {
  cleanup();
  localStorage.clear();
  listeners.registered.length = 0;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

const desktop = { kind: "rdp", id: "r1", name: "build box", folder: "", host: "10.0.0.7", username: "admin", domain: "CORP" };
const rdpTab = { source: { sessionId: "r1" }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };
const CONNECTED = "Connected. Waiting for the desktop…";
const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const calls = (cmd: string) => vi.mocked(invoke).mock.calls.filter(([c]) => c === cmd).map(([, args]) => args);

/** Starts with the saved RDP session "build box" restored in a tab, which connects with its saved password. */
async function start() {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "secret_exists") return true;
    if (cmd === "rdp_connect") return { id: "rdp:test", video: { port: 4000, token: "ab".repeat(32) } };
    if (cmd === "rdp_sign_out" || cmd === "rdp_disconnect") return true;
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, restoreTabs: true });
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [desktop] });
    if (cmd === "tabs_state_load") return JSON.stringify({ version: 1, active: 0, tabs: [rdpTab] });
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
  expect(await screen.findByText(CONNECTED)).toBeTruthy();
  await settle();
}
const tabRow = () => document.querySelector<HTMLElement>(".tabbar [role=tab]")!;
const tabIcon = () => tabRow().querySelector(".tab__rdp")?.getAttribute("aria-label");
/** The id the pane connected with: the session the menu's actions must name. */
const sessionId = () => (calls("rdp_connect")[0] as { request: { id: string } }).request.id;
const menuItem = async (name: string) => {
  fireEvent.contextMenu(tabRow(), { clientX: 5, clientY: 5 });
  return (await screen.findByRole("menuitem", { name })) as HTMLButtonElement;
};
const sessionEvent = (payload: unknown) =>
  act(() => listeners.registered.filter((l) => l.event === "rdp-session").forEach((l) => l.handler({ payload })));

describe("an RDP tab's lifecycle in the app (R14a)", () => {
  it("shows the connection in the tab's icon", async () => {
    await start();
    expect(tabIcon()).toBe("Connected");
  });

  it("signs out the tab's session from its menu, then shows it ended", async () => {
    await start();
    fireEvent.click(await menuItem("Sign out"));
    await settle();
    expect(calls("rdp_sign_out")).toEqual([{ id: sessionId() }]);
    expect(calls("rdp_disconnect")).toEqual([]);
    sessionEvent({ kind: "signedOut", id: sessionId() });
    expect(await screen.findByText("Signed out.")).toBeTruthy();
    expect(tabIcon()).toBe("Not connected");
    expect((await menuItem("Sign out")).disabled).toBe(true);
  });

  it("disconnects the tab's session from its menu, keeping the tab", async () => {
    await start();
    fireEvent.click(await menuItem("Disconnect"));
    await settle();
    expect(calls("rdp_disconnect")).toEqual([{ id: sessionId() }]);
    expect(calls("rdp_sign_out")).toEqual([]);
    sessionEvent({ kind: "disconnected", id: sessionId() });
    expect(await screen.findByText("Disconnected. The remote session is still signed in.")).toBeTruthy();
    expect(document.querySelectorAll(".tabbar [role=tab]")).toHaveLength(1);
    expect(tabIcon()).toBe("Not connected");
    expect((await menuItem("Disconnect")).disabled).toBe(true);
  });
});
