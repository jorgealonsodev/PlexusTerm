/**
 * The video path of an embedded session (PRD §8.1, slice 11): the **one** place that decides
 * whether a tab asks its session for Path A.
 *
 * Path A (GPU) needs two things: WebCodecs H.264 the window can decode (`isConfigSupported` for
 * the codecs the PRD names) and WebGL for the compositor. Everything else — no WebCodecs, no
 * H.264, no WebGL, a refused probe — is Path B, the CPU path of slice 8, which every window has.
 *
 * The probe runs once per window (it costs a decode configuration) and a tab that already fell
 * back from Path A at runtime never asks again (see `RdpView.tsx`).
 */
import { H264_CODECS } from "./h264Decoder";

export { H264_CODECS };

/** Which of the two paths a tab renders with. */
export const VIDEO_PATH = { A: "pathA", B: "pathB" } as const;
export type VideoPath = (typeof VIDEO_PATH)[keyof typeof VIDEO_PATH];

export interface VideoCapability {
  path: VideoPath;
  /** The codec string Path A decodes with; null on Path B. */
  codec: string | null;
}

/** What detection needs of the window; a test supplies its own. */
export interface VideoEnvironment {
  VideoDecoder?: Pick<typeof globalThis.VideoDecoder, "isConfigSupported">;
  /** A canvas made for the probe alone: the pane's canvas must keep its OffscreenCanvas free. */
  createCanvas?: () => { getContext(kind: string): unknown } | null;
  /**
   * A throwaway OffscreenCanvas, or null where the window has none (Path A then draws on its own
   * thread, which `createCanvas` already vouched for).
   */
  createOffscreenCanvas?: () => { getContext(kind: string): unknown } | null;
}

/** The probe's config: Annex B input and low latency, without the hardware hint (§8.1, P2). */
function probeConfig(codec: string) {
  return { codec, optimizeForLatency: true };
}

/** A throwaway canvas with a WebGL context, or null where there is no document (a Worker). */
function defaultCanvas(): { getContext(kind: string): unknown } | null {
  if (typeof document === "undefined") return null;
  try {
    return document.createElement("canvas");
  } catch {
    return null;
  }
}

/** Whether this window can draw with WebGL at all. */
function hasWebgl(environment: VideoEnvironment): boolean {
  if (
    !environment.createCanvas &&
    typeof WebGLRenderingContext === "undefined" &&
    typeof WebGL2RenderingContext === "undefined"
  ) {
    // No WebGL constructors in this window (a test environment, a stripped webview): no context
    // is even asked for.
    return false;
  }
  const canvas = (environment.createCanvas ?? defaultCanvas)();
  if (!canvas) return false;
  try {
    return Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

/** A 1×1 OffscreenCanvas, or null where this window has no OffscreenCanvas. */
function defaultOffscreenCanvas(): { getContext(kind: string): unknown } | null {
  if (typeof OffscreenCanvas === "undefined") return null;
  try {
    return new OffscreenCanvas(1, 1);
  } catch {
    return null;
  }
}

/**
 * Whether the canvas Path A hands to its Worker can be drawn with WebGL. Asked on this thread as a
 * cheap stand-in for the Worker: a webview (WebKitGTK) that gives the window WebGL but none to an
 * OffscreenCanvas would otherwise pick Path A and draw nothing.
 */
function offscreenHasWebgl(environment: VideoEnvironment): boolean {
  let offscreen: { getContext(kind: string): unknown } | null;
  try {
    offscreen = (environment.createOffscreenCanvas ?? defaultOffscreenCanvas)();
  } catch {
    return false;
  }
  // No OffscreenCanvas at all: Path A is drawn on this thread, whose WebGL was already checked.
  if (!offscreen) return true;
  try {
    return Boolean(offscreen.getContext("webgl2") ?? offscreen.getContext("webgl"));
  } catch {
    return false;
  }
}

/**
 * Probes this window without caching: the first codec of {@link H264_CODECS} it accepts decides
 * Path A. A probe that throws is a "no", never an error the session sees.
 */
export async function detectVideoPath(environment: VideoEnvironment = globalThis): Promise<VideoCapability> {
  if (
    !environment.VideoDecoder?.isConfigSupported ||
    !hasWebgl(environment) ||
    !offscreenHasWebgl(environment)
  ) {
    return { path: VIDEO_PATH.B, codec: null };
  }
  for (const codec of H264_CODECS) {
    try {
      const support = await environment.VideoDecoder.isConfigSupported(probeConfig(codec));
      if (support?.supported === true) return { path: VIDEO_PATH.A, codec };
    } catch {
      // A window that refuses to answer this one: try the next, then give up.
    }
  }
  return { path: VIDEO_PATH.B, codec: null };
}

let probed: Promise<VideoCapability> | null = null;

/**
 * This window's capability, probed once: every tab asks this, so two sessions never configure the
 * decoder twice and every tab takes the same decision.
 */
export function videoCapability(environment?: VideoEnvironment): Promise<VideoCapability> {
  probed ??= detectVideoPath(environment).catch(() => ({ path: VIDEO_PATH.B, codec: null }));
  return probed;
}

/** Tabs whose session fell back from Path A: they never ask for it again (see `RdpView.tsx`). */
const fellBack = new Set<string>();

/** Whether this tab already fell back from Path A to Path B. */
export function pathAFellBack(tabKey: string): boolean {
  return fellBack.has(tabKey);
}

/** Remembers for the rest of this tab's life that Path A did not work here. */
export function rememberPathAFallback(tabKey: string): void {
  fellBack.add(tabKey);
}

/** Forgets the probe and the fallbacks: a test starts from a window that has asked nothing. */
export function resetVideoPath(): void {
  probed = null;
  fellBack.clear();
}
