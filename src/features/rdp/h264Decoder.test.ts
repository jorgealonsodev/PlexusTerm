/**
 * The H.264 decoder of Path A (PRD P2, P3, slice 11): WebCodecs `VideoDecoder` configured for AVC
 * with Annex B input, an IDR tells the decoder where it may start, and `flush`/`reset` are never
 * called (they would force a key frame the server was not asked for).
 */
import { describe, expect, it, vi } from "vitest";
import { annexBHasIdr, createH264Decoder, H264_CODECS, type DecoderEnvironment, type DecodedFrame } from "./h264Decoder";

/** Annex B bytes starting with a 3- or 4-byte start code and the given NAL unit header. */
function nal(header: number, startCode = [0, 0, 0, 1]): Uint8Array {
  return new Uint8Array([...startCode, header, 0x88, 0x84]);
}

/** A `VideoDecoder` that records what it is asked to do. */
function fakeDecoder({ failConfigure = false, failDecode = false } = {}) {
  const calls = {
    configure: [] as unknown[],
    decode: [] as unknown[],
    close: 0,
    flush: 0,
    reset: 0,
  };
  let error: () => void = () => {};
  let output: (frame: DecodedFrame) => void = () => {};
  class FakeDecoder {
    constructor(init: { output: (frame: DecodedFrame) => void; error: () => void }) {
      output = init.output;
      error = init.error;
    }
    configure(config: unknown) {
      if (failConfigure) throw new TypeError("unsupported");
      calls.configure.push(config);
    }
    decode(chunk: unknown) {
      if (failDecode) throw new TypeError("closed");
      calls.decode.push(chunk);
    }
    close() {
      calls.close += 1;
    }
    flush() {
      calls.flush += 1;
      return Promise.resolve();
    }
    reset() {
      calls.reset += 1;
    }
  }
  const chunks: unknown[] = [];
  class FakeChunk {
    constructor(init: unknown) {
      chunks.push(init);
    }
  }
  const environment = {
    VideoDecoder: FakeDecoder as unknown as typeof globalThis.VideoDecoder,
    EncodedVideoChunk: FakeChunk as unknown as typeof globalThis.EncodedVideoChunk,
  } satisfies DecoderEnvironment;
  return {
    calls,
    chunks,
    environment,
    emitFrame: (frame: DecodedFrame) => output(frame),
    emitError: () => error(),
  };
}

const frame = (): DecodedFrame => ({ displayWidth: 64, displayHeight: 32, close: vi.fn() });

describe("IDR detection (P3)", () => {
  it("finds an IDR slice behind a 3- or 4-byte start code", () => {
    expect(annexBHasIdr(nal(0x65))).toBe(true);
    expect(annexBHasIdr(nal(0x65, [0, 0, 1]))).toBe(true);
    expect(annexBHasIdr(new Uint8Array([0, 0, 1, 0x67, 0, 0, 1, 0x68, 0, 0, 0, 1, 0x65, 1, 2, 3]))).toBe(true);
  });

  it("does not mistake a P-frame, an SPS or random bytes for one", () => {
    expect(annexBHasIdr(nal(0x41))).toBe(false);
    expect(annexBHasIdr(new Uint8Array([0, 0, 1, 0x67, 0x42, 0xe0, 0x1f]))).toBe(false);
    expect(annexBHasIdr(new Uint8Array([]))).toBe(false);
    // 0x25 and 0x45 are IDRs through their low 5 bits (1 and 2 in `nal_ref_idc`); 0x61 is not.
    expect(annexBHasIdr(nal(0x25))).toBe(true);
    expect(annexBHasIdr(nal(0x45))).toBe(true);
    expect(annexBHasIdr(nal(0x61))).toBe(false);
    // A type 9 access unit delimiter (0x09) and a type 7 SPS are not an IDR.
    expect(annexBHasIdr(new Uint8Array([0, 0, 1, 0x41, 0, 0, 1, 0x09]))).toBe(false);
  });
});

describe("the WebCodecs decoder (P2)", () => {
  it("offers Baseline, Main and High as the PRD names them", () => {
    expect(H264_CODECS).toEqual(["avc1.42E01E", "avc1.4D401E", "avc1.640028"]);
  });

  it("configures AVC for Annex B input with low latency (P2, P3)", () => {
    const fake = fakeDecoder();
    const decoder = createH264Decoder("avc1.42E01E", { onFrame: () => {}, onError: () => {} }, fake.environment);
    expect(decoder).not.toBeNull();
    expect(fake.calls.configure).toEqual([
      { codec: "avc1.42E01E", optimizeForLatency: true, hardwareAcceleration: "prefer-hardware" },
    ]);
  });

  it("decodes every chunk it is given, marking key ones, and never flushes or resets (P3)", () => {
    const fake = fakeDecoder();
    const decoder = createH264Decoder("avc1.42E01E", { onFrame: () => {}, onError: () => {} }, fake.environment)!;
    const key = nal(0x65);
    const delta = nal(0x41);
    decoder.decode({ type: "key", timestamp: 1, data: key });
    decoder.decode({ type: "delta", timestamp: 2, data: delta });
    expect(fake.chunks).toHaveLength(2);
    expect(fake.chunks[0]).toMatchObject({ type: "key", timestamp: 1 });
    expect(fake.chunks[1]).toMatchObject({ type: "delta", timestamp: 2 });
    expect((fake.chunks[1] as { data: Uint8Array }).data).toBe(delta);
    expect(fake.calls.flush).toBe(0);
    expect(fake.calls.reset).toBe(0);
  });

  it("hands decoded frames to the compositor and reports a decoder error", () => {
    const fake = fakeDecoder();
    const onFrame = vi.fn();
    const onError = vi.fn();
    createH264Decoder("avc1.42E01E", { onFrame, onError }, fake.environment);
    const picture = frame();
    fake.emitFrame(picture);
    expect(onFrame).toHaveBeenCalledWith(picture);
    fake.emitError();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("closes its decoder, and never throws when the decoder is already gone", () => {
    const fake = fakeDecoder();
    const decoder = createH264Decoder("avc1.4D401E", { onFrame: () => {}, onError: () => {} }, fake.environment)!;
    decoder.close();
    expect(fake.calls.close).toBe(1);
    const broken = fakeDecoder({ failDecode: true });
    const onError = vi.fn();
    const failing = createH264Decoder("avc1.4D401E", { onFrame: () => {}, onError }, broken.environment)!;
    failing.decode({ type: "key", timestamp: 0, data: nal(0x65) });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(() => failing.close()).not.toThrow();
  });

  it("is unavailable without WebCodecs, and when the codec cannot be configured", () => {
    expect(createH264Decoder("avc1.42E01E", { onFrame: () => {}, onError: () => {} }, {})).toBeNull();
    const fake = fakeDecoder({ failConfigure: true });
    expect(createH264Decoder("avc1.42E01E", { onFrame: () => {}, onError: () => {} }, fake.environment)).toBeNull();
    expect(fake.calls.close).toBe(1);
  });
});
