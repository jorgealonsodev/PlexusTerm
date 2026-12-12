/**
 * Capability detection (PRD §8.1, slice 11): the one place that decides whether a tab asks its
 * session for Path A. Path A needs WebCodecs H.264 (`isConfigSupported`, Baseline/Main/High) and
 * WebGL for the compositor; every other case, and a tab that already fell back, stays on Path B.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  detectVideoPath,
  H264_CODECS as DETECTED_CODECS,
  pathAFellBack,
  rememberPathAFallback,
  resetVideoPath,
  videoCapability,
  VIDEO_PATH,
  type VideoEnvironment,
} from "./videoPath";
import { H264_CODECS } from "./h264Decoder";

/** A WebCodecs environment accepting `supported` codecs (or throwing, or reporting none). */
function webCodecs(supported: string[], { throws = false } = {}) {
  const configs: unknown[] = [];
  return {
    configs,
    env: {
      VideoDecoder: {
        isConfigSupported: async (config: { codec?: string }) => {
          configs.push(config);
          if (throws) throw new TypeError("no");
          return { supported: supported.includes(config.codec ?? "") };
        },
      },
    } satisfies VideoEnvironment,
  };
}

/** A document that hands out a canvas whose WebGL context exists, or does not. */
function canvas(webgl: boolean) {
  return () => ({ getContext: (kind: string) => (webgl && kind === "webgl" ? {} : null) });
}

beforeEach(() => {
  resetVideoPath();
});

describe("deciding the video path (§8.1, slice 11)", () => {
  it("uses Path A when the window decodes H.264 and has WebGL", async () => {
    const { env, configs } = webCodecs(["avc1.4D401E"]);
    const capability = await detectVideoPath({ ...env, createCanvas: canvas(true) });
    expect(capability).toEqual({ path: VIDEO_PATH.A, codec: "avc1.4D401E" });
    // Baseline is asked first, then Main: the PRD names both, and High.
    expect(configs.map((config) => (config as { codec: string }).codec)).toEqual(["avc1.42E01E", "avc1.4D401E"]);
    expect(DETECTED_CODECS).toBe(H264_CODECS);
  });

  it("probes with the codec alone, so a software decoder is not refused (P2)", async () => {
    const { env, configs } = webCodecs(["avc1.42E01E"]);
    await detectVideoPath({ ...env, createCanvas: canvas(true) });
    expect(configs[0]).toEqual({ codec: "avc1.42E01E", optimizeForLatency: true });
  });

  it("stays on Path B without H.264, without WebGL, without WebCodecs or on an error", async () => {
    const none = webCodecs([]);
    expect((await detectVideoPath({ ...none.env, createCanvas: canvas(true) })).path).toBe(VIDEO_PATH.B);
    const supported = webCodecs(["avc1.42E01E"]);
    expect((await detectVideoPath({ ...supported.env, createCanvas: canvas(false) })).path).toBe(VIDEO_PATH.B);
    expect((await detectVideoPath({ createCanvas: canvas(true) })).path).toBe(VIDEO_PATH.B);
    const failing = webCodecs(["avc1.42E01E"], { throws: true });
    expect((await detectVideoPath({ ...failing.env, createCanvas: canvas(true) })).path).toBe(VIDEO_PATH.B);
  });

  it("decides once for the whole app, and remembers a tab that fell back", async () => {
    const { env, configs } = webCodecs(H264_CODECS.slice());
    const first = videoCapability({ ...env, createCanvas: canvas(true) });
    const second = videoCapability({ ...env, createCanvas: canvas(true) });
    const [capability] = await Promise.all([first, second]);
    expect(capability.path).toBe(VIDEO_PATH.A);
    expect(configs).toHaveLength(1);
    expect(pathAFellBack("tab-1")).toBe(false);
    rememberPathAFallback("tab-1");
    expect(pathAFellBack("tab-1")).toBe(true);
    expect(pathAFellBack("tab-2")).toBe(false);
    resetVideoPath();
    expect(pathAFellBack("tab-1")).toBe(false);
  });

  it("stays on Path B when an OffscreenCanvas cannot get WebGL (the Worker could not draw)", async () => {
    const { env } = webCodecs(["avc1.42E01E"]);
    const kinds: string[] = [];
    const offscreen = (webgl: boolean) => () => ({
      getContext: (kind: string) => {
        kinds.push(kind);
        return webgl && kind === "webgl2" ? {} : null;
      },
    });
    const without = await detectVideoPath({ ...env, createCanvas: canvas(true), createOffscreenCanvas: offscreen(false) });
    expect(without).toEqual({ path: VIDEO_PATH.B, codec: null });
    expect(kinds).toEqual(["webgl2", "webgl"]);
    const withGl = await detectVideoPath({ ...env, createCanvas: canvas(true), createOffscreenCanvas: offscreen(true) });
    expect(withGl).toEqual({ path: VIDEO_PATH.A, codec: "avc1.42E01E" });
    const throwing = () => ({
      getContext: () => {
        throw new Error("no");
      },
    });
    expect((await detectVideoPath({ ...env, createCanvas: canvas(true), createOffscreenCanvas: throwing })).path).toBe(
      VIDEO_PATH.B,
    );
    // A window without OffscreenCanvas draws Path A on its own thread: the main canvas decides.
    const none = await detectVideoPath({ ...env, createCanvas: canvas(true), createOffscreenCanvas: () => null });
    expect(none.path).toBe(VIDEO_PATH.A);
  });

  it("has no WebGL context to probe outside a document (a Worker)", async () => {
    const { env } = webCodecs(H264_CODECS.slice());
    expect((await detectVideoPath(env)).path).toBe(VIDEO_PATH.B);
  });
});
