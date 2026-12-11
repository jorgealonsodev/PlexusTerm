// @vitest-environment jsdom
/**
 * Cisco's OpenH264 for Path B (S19b, PRD §12): the backend commands that report, download and
 * remove it, the fixed error kinds they answer, and the preference that keeps a dismissed offer
 * from coming back in later sessions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  clearOpenH264PromptDismissed,
  dismissOpenH264Prompt,
  isOpenH264PromptDismissed,
  openH264ErrorOf,
  openH264ErrorText,
  rdpDownloadOpenH264,
  rdpOpenH264Status,
  rdpRemoveOpenH264,
} from "./rdpOpenH264";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

/** What `rdp_openh264_status` answers on a platform Cisco publishes a binary for. */
const NOT_INSTALLED = {
  installed: false,
  supportedPlatform: true,
  version: "2.7.0",
  binaryName: "libopenh264-2.7.0-linux64.8.so",
  downloadUrl: "https://ciscobinary.openh264.org/libopenh264-2.7.0-linux64.8.so.bz2",
};
const INSTALLED = { ...NOT_INSTALLED, installed: true };

const commands = () => vi.mocked(invoke).mock.calls.map(([cmd]) => cmd);

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
  window.localStorage.clear();
});

describe("rdpOpenH264 (S19b)", () => {
  it("reads the status through rdp_openh264_status, keeping every field", async () => {
    vi.mocked(invoke).mockImplementation(async () => NOT_INSTALLED);
    const status = await rdpOpenH264Status();
    expect(commands()).toEqual(["rdp_openh264_status"]);
    expect(status).toEqual(NOT_INSTALLED);
  });

  it("keeps an unsupported platform, which has no binary and no address", async () => {
    vi.mocked(invoke).mockImplementation(async () => ({
      installed: false,
      supportedPlatform: false,
      version: "2.7.0",
    }));
    const status = await rdpOpenH264Status();
    expect(status.supportedPlatform).toBe(false);
    expect(status.installed).toBe(false);
    expect(status.downloadUrl).toBeUndefined();
  });

  it("refuses an answer that is not a status, instead of reading it as 'not installed'", async () => {
    vi.mocked(invoke).mockImplementation(async () => null);
    await expect(rdpOpenH264Status()).rejects.toThrow();
  });

  it("downloads only through rdp_download_openh264, and answers what was installed", async () => {
    vi.mocked(invoke).mockImplementation(async () => INSTALLED);
    const status = await rdpDownloadOpenH264();
    expect(commands()).toEqual(["rdp_download_openh264"]);
    expect(status).toEqual(INSTALLED);
  });

  it("removes through rdp_remove_openh264, and answers what is left", async () => {
    vi.mocked(invoke).mockImplementation(async () => NOT_INSTALLED);
    const status = await rdpRemoveOpenH264();
    expect(commands()).toEqual(["rdp_remove_openh264"]);
    expect(status.installed).toBe(false);
  });

  it("names the fixed error kinds the backend answers", () => {
    expect(openH264ErrorOf({ kind: "checksum" })).toBe("checksum");
    expect(openH264ErrorOf({ kind: "network", reason: "timeout" })).toBe("network");
    expect(openH264ErrorOf("nope")).toBeNull();
  });

  it("turns each error kind into its own message, and anything else into the generic one", () => {
    expect(openH264ErrorText({ kind: "checksum" })).toBe(
      "The downloaded library does not match the expected checksum, so nothing was installed.",
    );
    expect(openH264ErrorText({ kind: "network", reason: "timeout" })).toBe(
      "The download failed. Check the connection and try again.",
    );
    expect(openH264ErrorText({ kind: "unsupportedPlatform" })).toBe(
      "Cisco OpenH264 is not published for this platform.",
    );
    expect(openH264ErrorText({ kind: "somethingNew" })).toBe("Cisco OpenH264 could not be installed.");
    expect(openH264ErrorText(null)).toBe("Cisco OpenH264 could not be installed.");
  });

  it("remembers a dismissed offer, and forgets it when asked (S19b)", () => {
    expect(isOpenH264PromptDismissed()).toBe(false);
    dismissOpenH264Prompt();
    expect(isOpenH264PromptDismissed()).toBe(true);
    clearOpenH264PromptDismissed();
    expect(isOpenH264PromptDismissed()).toBe(false);
  });
});
