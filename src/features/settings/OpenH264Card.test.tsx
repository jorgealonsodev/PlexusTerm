// @vitest-environment jsdom
/**
 * Settings → Connections → Cisco OpenH264 (S19b, PRD §12): what is installed, the download that
 * only happens from this card or the pane's consent dialog, and Remove. A platform Cisco publishes
 * no binary for says so instead of offering a download.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { OpenH264Card } from "./OpenH264Card";
import type { OpenH264Status } from "../rdp/rdpOpenH264";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

const NOT_INSTALLED: OpenH264Status = {
  installed: false,
  supportedPlatform: true,
  version: "2.7.0",
  binaryName: "libopenh264-2.7.0-linux64.8.so",
  downloadUrl: "https://ciscobinary.openh264.org/libopenh264-2.7.0-linux64.8.so.bz2",
};
const INSTALLED: OpenH264Status = { ...NOT_INSTALLED, installed: true };
const UNSUPPORTED: OpenH264Status = { installed: false, supportedPlatform: false, version: "2.7.0" };

afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

/** Answers the card's commands; `download` and `remove` are what those calls answer (or throw). */
function backend({
  status,
  download = async () => INSTALLED,
  remove = async () => NOT_INSTALLED,
}: {
  status: OpenH264Status | null;
  download?: () => unknown;
  remove?: () => unknown;
}) {
  const commands: string[] = [];
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    commands.push(cmd);
    if (cmd === "rdp_openh264_status") return status;
    if (cmd === "rdp_download_openh264") return download();
    if (cmd === "rdp_remove_openh264") return remove();
    return null;
  });
  return { commands };
}

describe("Settings → Cisco OpenH264 (S19b)", () => {
  it("offers the download with Cisco's notice and the pinned address when it is not installed", async () => {
    backend({ status: NOT_INSTALLED });
    render(<OpenH264Card active />);
    await settle();
    expect(screen.getByText("OpenH264 Video Codec provided by Cisco Systems, Inc.")).toBeTruthy();
    expect(screen.getByText(/https:\/\/ciscobinary\.openh264\.org\//)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
  });

  it("downloads only when its Download button is clicked, then shows the version and Remove", async () => {
    const { commands } = backend({ status: NOT_INSTALLED });
    render(<OpenH264Card active />);
    await settle();
    expect(commands).toEqual(["rdp_openh264_status"]);

    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    await settle();
    expect(commands).toEqual(["rdp_openh264_status", "rdp_download_openh264"]);
    expect(screen.getByText("Installed: OpenH264 2.7.0")).toBeTruthy();
    expect(screen.getByText("libopenh264-2.7.0-linux64.8.so")).toBeTruthy();
    expect(screen.getByText("OpenH264 2.7.0 is installed. The next remote desktop connection uses it.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
  });

  it("removes an installed library, and goes back to offering the download", async () => {
    const { commands } = backend({ status: INSTALLED });
    render(<OpenH264Card active />);
    await settle();
    expect(screen.getByText("Installed: OpenH264 2.7.0")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await settle();
    expect(commands).toEqual(["rdp_openh264_status", "rdp_remove_openh264"]);
    expect(
      screen.getByText("OpenH264 was removed. The next remote desktop connection stops advertising H.264."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
  });

  it("says a platform Cisco publishes no binary for cannot have one", async () => {
    backend({ status: UNSUPPORTED });
    render(<OpenH264Card active />);
    await settle();
    expect(
      screen.getByText("Cisco OpenH264 is not published for this platform, so the CPU path stays without H.264 video."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
  });

  it("shows a failed download instead of pretending it worked", async () => {
    backend({
      status: NOT_INSTALLED,
      download: async () => {
        throw { kind: "network", reason: "timeout" };
      },
    });
    render(<OpenH264Card active />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    await settle();
    expect(screen.getByText("The download failed. Check the connection and try again.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
  });

  it("shows a failed removal, and keeps the library listed as installed", async () => {
    backend({
      status: INSTALLED,
      remove: async () => {
        throw { kind: "file", reason: "denied" };
      },
    });
    render(<OpenH264Card active />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await settle();
    expect(screen.getByText("The library could not be saved.")).toBeTruthy();
    expect(screen.getByText("Installed: OpenH264 2.7.0")).toBeTruthy();
  });

  it("shows a read failure instead of an empty state", async () => {
    backend({ status: null });
    render(<OpenH264Card active />);
    await settle();
    expect(screen.getByText("The OpenH264 installation could not be read.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
  });

  it("does not ask the backend before the section is shown", async () => {
    const { commands } = backend({ status: NOT_INSTALLED });
    render(<OpenH264Card active={false} />);
    await settle();
    expect(commands).toEqual([]);
  });
});
