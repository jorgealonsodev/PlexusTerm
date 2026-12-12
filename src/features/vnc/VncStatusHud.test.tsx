// @vitest-environment jsdom
/**
 * V6 (R14): the VNC pane's status HUD. It shows what the session measured — the encoding, the
 * quality mode and level in force, the frames presented per second, the throughput, the round trip
 * and the decode time — the compositor it draws with, and R14's "Server-bound" badge. Anything not
 * measured shows a dash, never a guess.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { VncStatusHud, type VncHudValues } from "./VncStatusHud";

afterEach(cleanup);

const values: VncHudValues = {
  encoding: "tightJpeg",
  quality: "auto",
  level: "high",
  fps: 58.4,
  throughputBps: 1_572_864,
  roundTripMs: 12.3,
  decodeMs: 4.5,
  serverBound: false,
};

describe("the VNC status HUD (R14)", () => {
  it("shows every measurement with its name, and the compositor path", () => {
    const { container } = render(<VncStatusHud values={values} />);
    expect(screen.getByRole("status").getAttribute("aria-label")).toBe("Status");
    const rows = [...container.querySelectorAll("dt")].map((name, i) => [
      name.textContent,
      container.querySelectorAll("dd")[i].textContent,
    ]);
    expect(rows).toEqual([
      ["Encoding", "Tight + JPEG"],
      ["Quality", "Automatic"],
      ["Level", "High"],
      ["Presented fps", "58.4"],
      ["Throughput", "1.5 MB/s"],
      ["Round trip", "12.3 ms"],
      ["Decode", "4.5 ms"],
      ["Compositor", "Main thread (2D canvas)"],
    ]);
    expect(container.querySelector(".vnc-hud__server-bound")).toBeNull();
  });

  it("shows a dash for what was not measured yet", () => {
    const { container } = render(
      <VncStatusHud values={{ ...values, encoding: null, fps: null, throughputBps: null, roundTripMs: null, decodeMs: null }} />,
    );
    expect([...container.querySelectorAll("dd")].map((value) => value.textContent)).toEqual([
      "—",
      "Automatic",
      "High",
      "—",
      "—",
      "—",
      "—",
      "Main thread (2D canvas)",
    ]);
  });

  it("carries R14's Server-bound badge only when the session is server-bound", () => {
    const { container } = render(<VncStatusHud values={{ ...values, serverBound: true }} />);
    expect(container.querySelector(".vnc-hud__server-bound")?.textContent).toBe("Server-bound");
  });

  it("names an encoding this version does not know as its own token", () => {
    const { container } = render(<VncStatusHud values={{ ...values, encoding: "zlibhex" }} />);
    expect(container.querySelectorAll("dd")[0].textContent).toBe("zlibhex");
  });

  it("V11 (R9a): names Open H.264 as decoded with WebCodecs, on the GPU compositor", () => {
    const { container } = render(<VncStatusHud values={{ ...values, encoding: "h264", gpu: true }} />);
    const shown = [...container.querySelectorAll("dd")].map((value) => value.textContent);
    expect(shown[0]).toBe("H.264 (WebCodecs)");
    expect(shown[7]).toBe("GPU (WebGL, WebCodecs)");
  });

  it("V11: keeps the previous encoding's name and the 2D compositor without H.264", () => {
    const { container } = render(<VncStatusHud values={{ ...values, encoding: "zrle", gpu: false }} />);
    const shown = [...container.querySelectorAll("dd")].map((value) => value.textContent);
    expect(shown[0]).toBe("ZRLE");
    expect(shown[7]).toBe("Main thread (2D canvas)");
  });
});
