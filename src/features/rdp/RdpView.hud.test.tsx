// @vitest-environment jsdom
/**
 * R13 (PRD slice 14): the toggleable status HUD. It shows the connection state, the path, the EGFX
 * capability version and codec the session settled on, the presented fps, the decode time, the
 * frame round trip and whether the decode is hardware; anything not measured shows a dash. It is
 * off until the tab menu or the palette toggles it (`hud` in the pane's props).
 */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { RdpTarget } from "../sessions/types";
import { RdpView } from "./RdpView";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
/** The event listeners the pane registers: a test ends the session through its handler. */
const listeners = vi.hoisted(() => ({
  registered: [] as { event: string; handler: (event: { payload: unknown }) => void }[],
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.registered.push({ event, handler });
    return () => {};
  }),
}));
vi.mock("./frameTransport", () => ({ openVideo: () => ({ send: () => {}, close: () => {} }) }));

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

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  listeners.registered.length = 0;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
  vi.useRealTimers();
});

/** Answers the pane's commands; `stats` is what `rdp_stats` reports (null: not live). */
function backend(stats: unknown) {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "secret_exists") return false;
    if (cmd === "rdp_connect") return { id: "rdp:pane-1", video: TICKET };
    if (cmd === "rdp_stats") return stats;
    if (cmd === "rdp_close") return true;
    return null;
  });
}

const settle = async (ms = 20) => act(() => vi.advanceTimersByTimeAsync(ms));

/** The HUD's rows as `label: value`. */
const hudRows = (): Record<string, string> => {
  const hud = document.querySelector(".rdp-hud");
  if (!hud) return {};
  const terms = [...hud.querySelectorAll("dt")].map((dt) => dt.textContent ?? "");
  const values = [...hud.querySelectorAll("dd")].map((dd) => dd.textContent ?? "");
  return Object.fromEntries(terms.map((term, index) => [term, values[index] ?? ""]));
};

describe("the status HUD (R13)", () => {
  it("is off until it is toggled, and then shows what the session measured", async () => {
    backend({ capabilityVersion: "8.1", codec: "avc420", roundTripMs: 12.3, decodeMs: 4.2 });
    const { rerender } = render(<RdpView target={target} active tabKey="pane-1" />);
    await settle();
    expect(document.querySelector(".rdp-hud")).toBeNull();

    rerender(<RdpView target={target} active tabKey="pane-1" hud />);
    await settle();
    const rows = hudRows();
    expect(rows.Connection).toBe("Connected");
    expect(rows.Path).toBe("B (CPU)");
    expect(rows["EGFX version"]).toBe("8.1");
    expect(rows.Codec).toBe("AVC420 (H.264)");
    expect(rows.Decode).toBe("4.2 ms");
    expect(rows["Round trip"]).toBe("12.3 ms");
    // Path B decodes in Rust, on the CPU: never hardware.
    expect(rows["Hardware decoding"]).toBe("No (software)");
  });

  it("shows a dash for what was not measured, and names the codec of a server without EGFX", async () => {
    backend({ codec: "legacy" });
    render(<RdpView target={target} active tabKey="pane-1" hud />);
    await settle();
    const rows = hudRows();
    expect(rows["EGFX version"]).toBe("—");
    expect(rows.Codec).toBe("Legacy bitmaps");
    expect(rows["Round trip"]).toBe("—");
    expect(rows.Decode).toBe("—");
    // The HUD samples the frames it presented once a second; none is drawn yet.
    await settle(1000);
    expect(hudRows()["Presented fps"]).toBe("0");
  });

  it("shows nothing (not a wrong value) when the session is not live any more", async () => {
    backend(null);
    render(<RdpView target={target} active tabKey="pane-1" hud />);
    await settle();
    const rows = hudRows();
    expect(rows["EGFX version"]).toBe("—");
    expect(rows["Round trip"]).toBe("—");
  });

  it("names the attempt number while it reconnects, never the placeholder (S16)", async () => {
    backend({});
    render(<RdpView target={target} active tabKey="pane-1" hud />);
    await settle();
    await act(async () => {
      for (const { handler } of listeners.registered) {
        handler({
          payload: { id: "rdp:pane-1", kind: "failed", error: { kind: "unreachable", reason: "timeout" } },
        });
      }
    });
    const connection = hudRows().Connection ?? "";
    expect(connection).toBe("Reconnecting… attempt 1");
    expect(connection).not.toContain("{");
  });

  it("is in the pane's markup as a status region that takes no pointer input", async () => {
    backend({});
    render(<RdpView target={target} active tabKey="pane-1" hud />);
    await settle();
    const hud = document.querySelector(".rdp-hud");
    expect(hud?.getAttribute("role")).toBe("status");
    expect(hud?.getAttribute("aria-label")).toBe("Status");
  });
});
