// @vitest-environment jsdom
/** The Sessions panel's "+" menu: each session type opens the New session form with that type chosen. */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string) =>
    command === "sessions_load" ? JSON.stringify({ version: 1, folders: ["Lab"], sessions: [] }) : null,
  ),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("../terminal/TerminalView", () => ({ TerminalView: () => <div data-testid="terminal" /> }));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

/** The library the app last saved, parsed. */
const lastSaved = () => {
  const calls = vi.mocked(invoke).mock.calls.filter(([command]) => command === "sessions_save");
  const args = calls[calls.length - 1]?.[1] as { contents: string } | undefined;
  return args ? JSON.parse(args.contents) : null;
};

const mount = async () => {
  render(<App />);
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  await waitFor(() => expect(screen.getByRole("button", { name: "New session" })).toBeTruthy());
};

describe("App: the Sessions panel's New session menu", () => {
  it.each([
    ["SSH", "ssh"],
    ["Serial", "serial"],
    ["Telnet", "telnet"],
    ["Mosh", "mosh"],
    ["Local terminal", "local"],
    ["RDP", "rdp"],
    ["VNC", "vnc"],
  ])("%s opens the New session form with that type chosen", async (item, kind) => {
    await mount();
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    fireEvent.click(screen.getByRole("menuitem", { name: item }));
    expect(screen.getByRole("heading", { name: "New session" })).toBeTruthy();
    expect((screen.getByLabelText("Session type") as HTMLSelectElement).value).toBe(kind);
    expect((screen.getByLabelText("Folder") as HTMLInputElement).value).toBe("");
  });

  it.each([
    ["RDP", "rdp", "192.168.25.5"],
    ["VNC", "vnc", "10.0.0.5:1"],
  ])("%s keeps its defaults and saves without opening it", async (item, kind, host) => {
    await mount();
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    fireEvent.click(screen.getByRole("menuitem", { name: item }));
    fireEvent.change(screen.getByLabelText("Remote host"), { target: { value: host } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(lastSaved()?.sessions?.length).toBe(1));
    expect(lastSaved().sessions[0]).toMatchObject({ kind, folder: "" });
    expect(vi.mocked(invoke).mock.calls.some(([c]) => c === `${kind}_connect`)).toBe(false);
  });

  it("opens the chosen type in the right-clicked folder from the cascading submenu", async () => {
    await mount();
    fireEvent.contextMenu(screen.getByText("Lab"), { clientX: 5, clientY: 5 });
    fireEvent.mouseEnter(screen.getByRole("menuitem", { name: "New session here…" }));
    expect(screen.getAllByRole("menu")).toHaveLength(2);
    fireEvent.click(screen.getByRole("menuitem", { name: "VNC" }));
    expect((screen.getByLabelText("Session type") as HTMLSelectElement).value).toBe("vnc");
    expect((screen.getByLabelText("Folder") as HTMLInputElement).value).toBe("Lab");
  });

  it("renames a folder from its right-click menu with the prompt prefilled with its leaf name", async () => {
    await mount();
    fireEvent.contextMenu(screen.getByText("Lab"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename folder" }));
    const input = await screen.findByDisplayValue("Lab");
    fireEvent.change(input, { target: { value: "Etic" } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(lastSaved()?.folders).toEqual(["Etic"]));
    expect(screen.getByText("Etic")).toBeTruthy();
  });
});
