// @vitest-environment jsdom
/**
 * Cisco's OpenH264 on a live Path B session (S19b, PRD §12): the pane offers it without ever
 * downloading anything by itself, and it offers nothing once the offer was dismissed. Downloading
 * happens only from the consent dialog, and once the library is installed the pane offers to
 * reconnect, so the new session can advertise AVC.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { RdpTarget } from "../sessions/types";
import { RdpView } from "./RdpView";
import {
  clearOpenH264PromptDismissed,
  dismissOpenH264Prompt,
  isOpenH264PromptDismissed,
  type OpenH264Status,
} from "./rdpOpenH264";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("./frameTransport", () => ({ openVideo: () => ({ send: () => {}, close: () => {} }) }));
const listeners = vi.hoisted(() => ({
  registered: [] as { event: string; handler: (event: { payload: unknown }) => void }[],
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.registered.push({ event, handler });
    return () => {};
  }),
}));

const TICKET = { port: 41234, token: "ab".repeat(32) };

const target: RdpTarget = {
  type: "rdp",
  host: "desk.example",
  port: 3389,
  adminSession: false,
  resolution: "fit",
  scale: 100,
  mode: "embedded",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: true,
};

const NOT_INSTALLED: OpenH264Status = {
  installed: false,
  supportedPlatform: true,
  version: "2.7.0",
  binaryName: "libopenh264-2.7.0-linux64.8.so",
  downloadUrl: "https://ciscobinary.openh264.org/libopenh264-2.7.0-linux64.8.so.bz2",
};
const INSTALLED: OpenH264Status = { ...NOT_INSTALLED, installed: true };

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  listeners.registered.length = 0;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
  window.localStorage.clear();
  vi.useRealTimers();
});

/** Answers the pane's commands; `status` is what `rdp_openh264_status` reports. */
function backend(status: OpenH264Status = NOT_INSTALLED) {
  const commands: string[] = [];
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    commands.push(cmd);
    if (cmd === "secret_exists") return false;
    if (cmd === "rdp_connect") return { id: "rdp:pane-1", video: TICKET };
    if (cmd === "rdp_close") return true;
    if (cmd === "rdp_openh264_status") return status;
    if (cmd === "rdp_download_openh264") return INSTALLED;
    return null;
  });
  const calls = (name: string) => commands.filter((cmd) => cmd === name).length;
  return { commands, calls };
}

const settle = async (ms = 20) => act(() => vi.advanceTimersByTimeAsync(ms));

const renderPane = () => render(<RdpView target={target} active tabKey="pane-1" />);

describe("the OpenH264 offer on a Path B session (S19b)", () => {
  it("offers the download without ever downloading by itself, and the dialog is the only way", async () => {
    const { calls } = backend();
    renderPane();
    await settle();
    expect(screen.getByText(/H\.264 video needs Cisco's OpenH264 codec on this CPU path/)).toBeTruthy();
    // Nothing was fetched by the pane: only the status was read.
    expect(calls("rdp_openh264_status")).toBe(1);
    expect(calls("rdp_download_openh264")).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "Enable H.264…" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(calls("rdp_download_openh264")).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "Download and enable" }));
    await settle();
    expect(calls("rdp_download_openh264")).toBe(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      screen.getByText("H.264 (Cisco OpenH264 2.7.0) is installed. Reconnect to use it in this session."),
    ).toBeTruthy();

    // The session was opened before the install, so it never advertised AVC: reconnect uses it.
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await settle();
    expect(calls("rdp_connect")).toBe(2);
  });

  it("offers nothing once the offer was dismissed, and does not even ask the backend", async () => {
    dismissOpenH264Prompt();
    const { calls } = backend();
    renderPane();
    await settle();
    expect(screen.queryByText(/H\.264 video needs Cisco's OpenH264 codec/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Enable H.264…" })).toBeNull();
    expect(calls("rdp_openh264_status")).toBe(0);
    expect(calls("rdp_download_openh264")).toBe(0);
  });

  it("remembers a Not now from the dialog, so later sessions stay quiet", async () => {
    const { calls } = backend();
    renderPane();
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Enable H.264…" }));
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(isOpenH264PromptDismissed()).toBe(true);
    expect(calls("rdp_download_openh264")).toBe(0);
  });

  it("hides the offer with Later, and remembers that too", async () => {
    backend();
    renderPane();
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    await settle();
    expect(screen.queryByRole("button", { name: "Enable H.264…" })).toBeNull();
    expect(isOpenH264PromptDismissed()).toBe(true);
  });

  it("offers nothing on a platform Cisco publishes no binary for", async () => {
    backend({ installed: false, supportedPlatform: false, version: "2.7.0" });
    renderPane();
    await settle();
    expect(screen.queryByRole("button", { name: "Enable H.264…" })).toBeNull();
  });

  it("forgets the dismissal once the library is installed", async () => {
    backend();
    renderPane();
    await settle();
    dismissOpenH264Prompt();
    fireEvent.click(screen.getByRole("button", { name: "Enable H.264…" }));
    fireEvent.click(screen.getByRole("button", { name: "Download and enable" }));
    await settle();
    expect(isOpenH264PromptDismissed()).toBe(false);
    clearOpenH264PromptDismissed();
  });
});
