/**
 * The RDP client path of Settings → Connections (R16): its own length limit, so a long client path
 * is kept instead of being emptied by the local shell's 1024-character rule; anything longer than
 * the limit, or not text, falls back, and the rest of the settings are unaffected.
 */
import { describe, expect, it } from "vitest";
import {
  cleanRdpClientPath,
  DEFAULT_SETTINGS,
  fitsRdpClientPath,
  MAX_RDP_CLIENT_PATH_LENGTH,
  parseSettings,
} from "./settings";

/** A path of exactly `length` characters. */
const pathOf = (length: number) => `/${"a".repeat(length - 1)}`;

describe("the RDP client path", () => {
  it("keeps a path of the whole 4096-character limit, trimmed, and the settings around it", () => {
    expect(MAX_RDP_CLIENT_PATH_LENGTH).toBe(4096);
    const path = pathOf(MAX_RDP_CLIENT_PATH_LENGTH);
    expect(fitsRdpClientPath(path)).toBe(true);
    expect(cleanRdpClientPath(`  ${path}  `)).toBe(path);

    const settings = parseSettings(
      JSON.stringify({ ...DEFAULT_SETTINGS, fontSize: 18, theme: "catppuccin-mocha", rdpClientPath: `  ${path}  ` }),
    );
    expect(settings.rdpClientPath).toBe(path);
    expect(settings.fontSize).toBe(18);
    expect(settings.theme).toBe("catppuccin-mocha");
  });

  it("gives the fallback for a longer path, which is not kept", () => {
    const tooLong = pathOf(MAX_RDP_CLIENT_PATH_LENGTH + 1);
    expect(fitsRdpClientPath(tooLong)).toBe(false);
    expect(cleanRdpClientPath(tooLong)).toBe("");
    expect(cleanRdpClientPath(tooLong, "/usr/bin/xfreerdp3")).toBe("/usr/bin/xfreerdp3");

    const settings = parseSettings(
      JSON.stringify({ ...DEFAULT_SETTINGS, fontSize: 18, rdpClientPath: tooLong }),
    );
    expect(settings.rdpClientPath).toBe("");
    expect(settings.fontSize).toBe(18);
  });

  it("gives the fallback for a value that is not text", () => {
    for (const value of [undefined, null, 42, true, {}, ["/usr/bin/xfreerdp3"]]) {
      expect(cleanRdpClientPath(value), String(value)).toBe("");
      expect(cleanRdpClientPath(value, "/usr/bin/xfreerdp3"), String(value)).toBe("/usr/bin/xfreerdp3");
    }
  });

  it("leaves the other settings alone when it falls back", () => {
    const settings = parseSettings(
      JSON.stringify({ ...DEFAULT_SETTINGS, rdpClientPath: null, fontSize: 18, localShell: "bash", theme: "catppuccin-mocha" }),
    );
    expect(settings.rdpClientPath).toBe("");
    expect(settings.fontSize).toBe(18);
    expect(settings.localShell).toBe("bash");
    expect(settings.theme).toBe("catppuccin-mocha");
  });
});
