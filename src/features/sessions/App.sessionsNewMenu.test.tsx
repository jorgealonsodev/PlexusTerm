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

  it("renames a folder inline from its right-click menu without opening a modal", async () => {
    await mount();
    fireEvent.contextMenu(screen.getByText("Lab"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename folder" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const input = await screen.findByRole("textbox", { name: "Rename folder" });
    expect((input as HTMLInputElement).value).toBe("Lab");
    fireEvent.change(input, { target: { value: "Etic" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(lastSaved()?.folders).toEqual(["Etic"]));
    expect(screen.getByText("Etic")).toBeTruthy();
  });

  it("renames a folder inline on hover+F2 without opening a modal", async () => {
    await mount();
    const folderRow = screen.getByText("Lab").closest(".tree-row--folder") as HTMLElement;
    fireEvent.mouseEnter(folderRow);
    fireEvent.keyDown(window, { key: "F2" });
    expect(screen.queryByRole("dialog")).toBeNull();
    const input = await screen.findByRole("textbox", { name: "Rename folder" });
    fireEvent.change(input, { target: { value: "Clients" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(lastSaved()?.folders).toEqual(["Clients"]));
    expect(screen.getByText("Clients")).toBeTruthy();
  });

  it("renames a saved session inline via right-click and hover+F2 without opening a modal", async () => {
    await mount();
    // Create a session first so we can rename it in place.
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "VNC" }));
    fireEvent.change(screen.getByLabelText("Remote host"), { target: { value: "10.0.0.5:1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(lastSaved()?.sessions?.length).toBe(1));
    const initialName = lastSaved().sessions[0].name as string;

    fireEvent.contextMenu(screen.getByText(initialName), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const input = await screen.findByRole("textbox", { name: "Rename" });
    fireEvent.change(input, { target: { value: "Jump VNC" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(lastSaved()?.sessions?.[0]?.name).toBe("Jump VNC"));
    expect(screen.getByText("Jump VNC")).toBeTruthy();

    // Hover + F2 renames it again.
    const sessionRow = screen.getByText("Jump VNC").closest(".tree-row") as HTMLElement;
    fireEvent.mouseEnter(sessionRow);
    fireEvent.keyDown(window, { key: "F2" });
    expect(screen.queryByRole("dialog")).toBeNull();
    const input2 = await screen.findByRole("textbox", { name: "Rename" });
    fireEvent.change(input2, { target: { value: "Main VNC" } });
    fireEvent.keyDown(input2, { key: "Enter" });
    await waitFor(() => expect(lastSaved()?.sessions?.[0]?.name).toBe("Main VNC"));
    expect(screen.getByText("Main VNC")).toBeTruthy();
  });
});
