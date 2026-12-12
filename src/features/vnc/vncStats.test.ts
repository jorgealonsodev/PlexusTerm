/**
 * V6 (R9, R10, R14): the values the VNC tab menu and the status HUD are built from — the quality
 * levels `vnc_set_quality` takes, what a session saved as its quality means, what `vnc_stats`
 * answers, and how the HUD names them.
 */
import { describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { AppKey } from "../../i18n/catalogs";
import { t } from "../../i18n/i18n";
import {
  formatThroughput,
  sameVncStats,
  sessionStatsOf,
  setVncQuality,
  VNC_HUD_POLL_MS,
  VNC_QUALITY,
  VNC_QUALITY_CHOICES,
  qualityLabel,
  qualityTextKey,
  scalingLabel,
  scalingTextKey,
  vncQualityFromSaved,
  vncSessionStats,
} from "./vncStats";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

describe("the quality levels (R9)", () => {
  it("offers the backend's five choices, in the menu's order", () => {
    expect(VNC_QUALITY_CHOICES).toEqual(["auto", "lossless", "high", "medium", "low"]);
    expect(Object.values(VNC_QUALITY)).toEqual(["auto", "lossless", "high", "medium", "low"]);
  });

  it("reads what a session saved as the level the session starts with", () => {
    expect(vncQualityFromSaved("auto")).toBe(VNC_QUALITY.AUTO);
    // The form's names for the levels, as the backend maps them (session.rs).
    expect(vncQualityFromSaved("lan")).toBe(VNC_QUALITY.HIGH);
    expect(vncQualityFromSaved("broadband")).toBe(VNC_QUALITY.MEDIUM);
    expect(vncQualityFromSaved("low")).toBe(VNC_QUALITY.LOW);
    expect(vncQualityFromSaved(undefined)).toBe(VNC_QUALITY.AUTO);
    // A value a newer version wrote is not one this version knows: it measures the link instead.
    expect(vncQualityFromSaved("ultra" as never)).toBe(VNC_QUALITY.AUTO);
  });

  it("names each choice in the user's language, marking the one in force", () => {
    expect(qualityTextKey(VNC_QUALITY.LOSSLESS)).toBe<AppKey>("vnc.menu.qualityLossless");
    expect(qualityLabel(t, VNC_QUALITY.LOSSLESS, VNC_QUALITY.AUTO)).toBe("Quality: Lossless");
    expect(qualityLabel(t, VNC_QUALITY.AUTO, VNC_QUALITY.AUTO)).toBe("✓ Quality: Automatic");
  });

  it("names each scaling the same way", () => {
    expect(scalingTextKey("remote")).toBe<AppKey>("vnc.form.scalingRemote");
    expect(scalingLabel(t, "fit", "remote")).toBe("Scaling: Scale to the pane");
    expect(scalingLabel(t, "remote", "remote")).toBe("✓ Scaling: Resize the remote desktop");
  });

  it("sends the choice to the live session (R9)", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(true);
    await expect(setVncQuality("vnc:tab-1", VNC_QUALITY.HIGH)).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith("vnc_set_quality", { id: "vnc:tab-1", quality: "high" });
    vi.mocked(invoke).mockResolvedValueOnce(false);
    await expect(setVncQuality("vnc:tab-1", VNC_QUALITY.AUTO)).resolves.toBe(false);
  });
});

describe("what the session measured (R14)", () => {
  it("reads every value of a full answer", () => {
    expect(
      sessionStatsOf({
        encoding: "tightJpeg",
        quality: "auto",
        level: "high",
        throughputBps: 1_500_000.5,
        roundTripMs: 12.3,
        decodeMs: 4.5,
        requestToUpdateMs: 210.4,
        serverBound: true,
        clipboardEnabled: true,
        clipboardExtended: true,
        clipboardAvailable: false,
        clipboardLatin1Replaced: true,
      }),
    ).toEqual({
      encoding: "tightJpeg",
      quality: "auto",
      level: "high",
      throughputBps: 1_500_000.5,
      roundTripMs: 12.3,
      decodeMs: 4.5,
      requestToUpdateMs: 210.4,
      serverBound: true,
      clipboardEnabled: true,
      clipboardExtended: true,
      clipboardAvailable: false,
      clipboardLatin1Replaced: true,
    });
  });

  it("leaves what was not measured out, and answers null for a session that is not live", () => {
    expect(sessionStatsOf({ quality: "lossless", level: "lossless", serverBound: false })).toEqual({
      encoding: null,
      quality: "lossless",
      level: "lossless",
      throughputBps: null,
      roundTripMs: null,
      decodeMs: null,
      requestToUpdateMs: null,
      serverBound: false,
      clipboardEnabled: false,
      clipboardExtended: false,
      clipboardAvailable: true,
      clipboardLatin1Replaced: false,
    });
    expect(sessionStatsOf(null)).toBeNull();
    expect(sessionStatsOf("nope")).toBeNull();
    // A value that is not a measurement is not one: never zero, never a guess.
    expect(sessionStatsOf({ roundTripMs: -1, decodeMs: "4" })?.roundTripMs).toBeNull();
    expect(sessionStatsOf({ decodeMs: Number.NaN })?.decodeMs).toBeNull();
  });

  it("tells two polls apart by their values, not by the object", () => {
    const one = sessionStatsOf({ quality: "auto", level: "high", serverBound: false, clipboardAvailable: true });
    expect(sameVncStats(one, sessionStatsOf({ quality: "auto", level: "high", serverBound: false, clipboardAvailable: true }))).toBe(true);
    expect(sameVncStats(one, sessionStatsOf({ quality: "auto", level: "low", serverBound: false, clipboardAvailable: true }))).toBe(false);
    expect(sameVncStats(one, sessionStatsOf({ quality: "auto", level: "high", serverBound: false, clipboardAvailable: false }))).toBe(false);
    expect(sameVncStats(one, sessionStatsOf({ quality: "auto", level: "high", serverBound: false, clipboardLatin1Replaced: true }))).toBe(false);
    expect(sameVncStats(one, null)).toBe(false);
    expect(sameVncStats(null, null)).toBe(true);
  });

  it("asks the session through `vnc_stats`, once a second while the HUD is open", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ quality: "auto", level: "medium", serverBound: true });
    await expect(vncSessionStats("vnc:tab-1")).resolves.toMatchObject({ level: "medium", serverBound: true });
    expect(invoke).toHaveBeenCalledWith("vnc_stats", { id: "vnc:tab-1" });
    expect(VNC_HUD_POLL_MS).toBe(1000);
  });

  it("shows a throughput in the units it is measured in", () => {
    expect(formatThroughput(1_572_864)).toBe("1.5 MB/s");
    expect(formatThroughput(0)).toBe("0 B/s");
    expect(formatThroughput(null)).toBe("—");
  });
});
