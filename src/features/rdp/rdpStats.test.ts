/**
 * R13 (PRD slice 14): the status HUD's values. The backend reports what the session settled on
 * (capability version, codec, the frame round trip, Rust's decode time); the pane measures what
 * only it can (presented frames per second, its own decoder) and asks the platform whether the
 * decode is hardware.
 */
import { describe, expect, it, vi } from "vitest";
import {
  DECODING,
  formatMilliseconds,
  formatRate,
  framesPerSecond,
  hardwareDecoding,
  HUD_UNKNOWN,
  sameSessionStats,
  sessionStatsOf,
} from "./rdpStats";

describe("the status HUD's backend values (R13)", () => {
  it("reads what the session measured, and treats a missing field as not measured", () => {
    expect(
      sessionStatsOf({ capabilityVersion: "8.1", codec: "avc420", roundTripMs: 12.3, decodeMs: 4 }),
    ).toEqual({ capabilityVersion: "8.1", codec: "avc420", roundTripMs: 12.3, decodeMs: 4 });
    expect(sessionStatsOf({ codec: "clearCodec" })).toEqual({
      capabilityVersion: null,
      codec: "clearCodec",
      roundTripMs: null,
      decodeMs: null,
    });
  });

  it("is nothing when the session is not live, or the answer is not one", () => {
    expect(sessionStatsOf(null)).toBeNull();
    expect(sessionStatsOf("nonsense")).toBeNull();
    expect(sessionStatsOf(undefined)).toBeNull();
  });

  it("ignores a value of the wrong shape instead of showing it", () => {
    expect(sessionStatsOf({ capabilityVersion: 8, codec: ["x"], roundTripMs: -1, decodeMs: "4" })).toEqual({
      capabilityVersion: null,
      codec: null,
      roundTripMs: null,
      decodeMs: null,
    });
  });

  it("is unchanged by a poll that says the same (the HUD must not re-render every second)", () => {
    const first = sessionStatsOf({ capabilityVersion: "9", codec: "planar", roundTripMs: 3 });
    expect(sameSessionStats(first, sessionStatsOf({ capabilityVersion: "9", codec: "planar", roundTripMs: 3 }))).toBe(true);
    expect(sameSessionStats(first, sessionStatsOf({ capabilityVersion: "9", codec: "avc420", roundTripMs: 3 }))).toBe(false);
    expect(sameSessionStats(null, null)).toBe(true);
    expect(sameSessionStats(null, first)).toBe(false);
  });
});

describe("what the pane measures itself (R13)", () => {
  it("counts presented frames per second", () => {
    expect(framesPerSecond(30, 1000)).toBe(30);
    expect(framesPerSecond(45, 1500)).toBe(30);
    expect(framesPerSecond(0, 1000)).toBe(0);
    expect(framesPerSecond(3, 0)).toBeNull();
    expect(framesPerSecond(3, -5)).toBeNull();
  });

  it("shows a rate and a time, or the dash when nothing was measured", () => {
    expect(formatRate(30)).toBe("30");
    expect(formatRate(29.94)).toBe("29.9");
    expect(formatRate(null)).toBe(HUD_UNKNOWN);
    expect(formatMilliseconds(12.34)).toBe("12.3 ms");
    expect(formatMilliseconds(0)).toBe("0.0 ms");
    expect(formatMilliseconds(null)).toBe(HUD_UNKNOWN);
  });
});

describe("whether the decode is hardware (R13)", () => {
  it("says hardware when the platform calls the decode power efficient", async () => {
    let asked: unknown = null;
    const decodingInfo = vi.fn(async (config: unknown) => {
      asked = config;
      return { supported: true, smooth: true, powerEfficient: true };
    });
    expect(await hardwareDecoding({ mediaCapabilities: { decodingInfo } })).toBe(DECODING.HARDWARE);
    expect(asked).toMatchObject({ type: "file", video: { contentType: expect.stringContaining("video/H264") } });
  });

  it("says software when it does not", async () => {
    const decodingInfo = vi.fn(async () => ({ supported: true, smooth: true, powerEfficient: false }));
    expect(await hardwareDecoding({ mediaCapabilities: { decodingInfo } })).toBe(DECODING.SOFTWARE);
  });

  it("says it does not know without MediaCapabilities, or when the answer is not one", async () => {
    expect(await hardwareDecoding({})).toBe(DECODING.UNKNOWN);
    expect(await hardwareDecoding({ mediaCapabilities: { decodingInfo: () => Promise.reject(new Error("no")) } })).toBe(
      DECODING.UNKNOWN,
    );
    expect(await hardwareDecoding({ mediaCapabilities: { decodingInfo: async () => ({}) } })).toBe(DECODING.UNKNOWN);
  });
});
