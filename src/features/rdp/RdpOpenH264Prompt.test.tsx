// @vitest-environment jsdom
/**
 * The Cisco OpenH264 consent dialog (S19b, PRD §12): it says why the decoder is offered, credits
 * Cisco, names the pinned address and the hash check, and downloads nothing until **Download and
 * enable** is clicked. **Not now** and Escape dismiss it; a failure is explained and can be retried.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { RdpOpenH264Prompt } from "./RdpOpenH264Prompt";
import type { OpenH264Status } from "./rdpOpenH264";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

const STATUS: OpenH264Status = {
  installed: false,
  supportedPlatform: true,
  version: "2.7.0",
  binaryName: "libopenh264-2.7.0-linux64.8.so",
  downloadUrl: "https://ciscobinary.openh264.org/libopenh264-2.7.0-linux64.8.so.bz2",
};
const INSTALLED: OpenH264Status = { ...STATUS, installed: true };

afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

/** A download the test ends when it wants. */
function held() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const open = (props: Partial<Parameters<typeof RdpOpenH264Prompt>[0]> = {}) => {
  const onInstalled = vi.fn();
  const onDismiss = vi.fn();
  render(<RdpOpenH264Prompt status={STATUS} onInstalled={onInstalled} onDismiss={onDismiss} {...props} />);
  return { onInstalled, onDismiss };
};

const commands = () => vi.mocked(invoke).mock.calls.map(([cmd]) => cmd);

describe("the OpenH264 consent prompt (S19b)", () => {
  it("credits Cisco, names the pinned address and says the hash is checked", () => {
    open();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("OpenH264 Video Codec provided by Cisco Systems, Inc.")).toBeTruthy();
    expect(screen.getByText(/https:\/\/ciscobinary\.openh264\.org\/libopenh264-2\.7\.0-linux64\.8\.so\.bz2/)).toBeTruthy();
    expect(screen.getByText(/SHA-256/)).toBeTruthy();
    // Nothing is fetched just by opening it.
    expect(commands()).toEqual([]);
  });

  it("downloads nothing until Download and enable is clicked, then reports what was installed", async () => {
    vi.mocked(invoke).mockImplementation(async () => INSTALLED);
    const { onInstalled } = open();
    expect(commands()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Download and enable" }));
    await settle();
    expect(commands()).toEqual(["rdp_download_openh264"]);
    expect(onInstalled).toHaveBeenCalledWith(INSTALLED);
  });

  it("disables both actions while the download runs, and says it is downloading", async () => {
    const download = held();
    vi.mocked(invoke).mockImplementation(async () => download.promise);
    const { onDismiss, onInstalled } = open();
    fireEvent.click(screen.getByRole("button", { name: "Download and enable" }));
    await settle();
    expect(screen.getByRole("button", { name: "Downloading…" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Not now" }).hasAttribute("disabled")).toBe(true);
    // Escape is ignored while the download runs: a half-written library is nobody's choice.
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onDismiss).not.toHaveBeenCalled();
    expect(onInstalled).not.toHaveBeenCalled();

    await act(async () => download.resolve(INSTALLED));
    await settle();
    expect(onInstalled).toHaveBeenCalledWith(INSTALLED);
  });

  it("explains a failed download and lets the user try again", async () => {
    let attempt = 0;
    // Only the download counts: a failed one also writes a `diag_log` entry (S21).
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command !== "rdp_download_openh264") return null;
      attempt += 1;
      if (attempt === 1) throw { kind: "network", reason: "timeout" };
      return INSTALLED;
    });
    const { onInstalled } = open();
    fireEvent.click(screen.getByRole("button", { name: "Download and enable" }));
    await settle();
    expect(screen.getByText("The download failed. Check the connection and try again.")).toBeTruthy();
    expect(onInstalled).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(attempt).toBe(2);
    expect(onInstalled).toHaveBeenCalledWith(INSTALLED);
  });

  it("dismisses with Not now, and with Escape when nothing is downloading", () => {
    const { onDismiss } = open();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onDismiss).toHaveBeenCalledTimes(2);
    expect(commands()).toEqual([]);
  });

  it("shows a checksum refusal as its own message, not as a network failure", async () => {
    vi.mocked(invoke).mockImplementation(async () => {
      throw { kind: "checksum" };
    });
    open();
    fireEvent.click(screen.getByRole("button", { name: "Download and enable" }));
    await settle();
    expect(
      screen.getByText("The downloaded library does not match the expected checksum, so nothing was installed."),
    ).toBeTruthy();
  });
});
