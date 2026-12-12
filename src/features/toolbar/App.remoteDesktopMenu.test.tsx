// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string) =>
    command === "sessions_load" ? JSON.stringify({ version: 1, folders: [], sessions: [] }) : null,
  ),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("../terminal/TerminalView", () => ({ TerminalView: () => <div data-testid="terminal" /> }));

afterEach(cleanup);

/** The library the app last saved, parsed. */
const lastSaved = () => {
  const calls = vi.mocked(invoke).mock.calls.filter(([command]) => command === "sessions_save");
  const args = calls[calls.length - 1]?.[1] as { contents: string } | undefined;
  return args ? JSON.parse(args.contents) : null;
};

describe("App toolbar: RDP and VNC in the More menu", () => {
  it.each([
    ["RDP…", "rdp", "192.168.25.5"],
    ["VNC…", "vnc", "10.0.0.5:1"],
  ])("%s opens the full session form and saves the session to the library", async (item, kind, host) => {
    render(<App />);
    await vi.waitFor(() => expect(vi.mocked(invoke).mock.calls.some(([c]) => c === "sessions_load")).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: item }));
    expect(screen.getByRole("heading", { name: "New session" })).toBeTruthy();
    expect((screen.getByLabelText("Session type") as HTMLSelectElement).value).toBe(kind);
    fireEvent.change(screen.getByLabelText("Remote host"), { target: { value: host } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(lastSaved()?.sessions?.length).toBe(1));
    expect(lastSaved().sessions[0]).toMatchObject({ kind });
  });
});
