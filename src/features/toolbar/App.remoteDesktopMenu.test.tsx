// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../../App";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("../terminal/TerminalView", () => ({ TerminalView: () => <div data-testid="terminal" /> }));

afterEach(cleanup);

describe("App toolbar: RDP and VNC in the More menu", () => {
  it.each([
    ["RDP…", "RDP session", "rdp"],
    ["VNC…", "VNC session", "vnc"],
  ])("%s opens quick connect with its protocol chosen", (item, title, protocol) => {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: item }));
    expect(screen.getByRole("heading", { name: title })).toBeTruthy();
    expect((screen.getByLabelText("Protocol") as HTMLSelectElement).value).toBe(protocol);
  });
});
