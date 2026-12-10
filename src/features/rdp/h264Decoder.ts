/**
 * Path A's H.264 decoder (PRD P2, P3, slice 11): one WebCodecs `VideoDecoder` per EGFX surface,
 * configured for AVC (Annex B, low latency) and fed every chunk the session sends.
 *
 * `flush()` and `reset()` are never called: they make the next chunk after them have to be a key
 * frame, and the session was not asked for one ([WebCodecs](https://www.w3.org/TR/webcodecs/)). A
 * decoder that starts, or that failed, waits for an IDR instead (see `pathACompositor.ts`).
 */

/** The AVC codec strings the tab asks for: Baseline, Main and High, as the PRD names them. */
export const H264_CODECS = ["avc1.42E01E", "avc1.4D401E", "avc1.640028"] as const;

/** What the compositor needs of one decoded picture; a `VideoFrame` satisfies it. */
export interface DecodedFrame {
  readonly displayWidth: number;
  readonly displayHeight: number;
  close(): void;
}

/** One access unit handed to the decoder. */
export interface DecodeChunk {
  type: "key" | "delta";
  timestamp: number;
  data: Uint8Array;
}

export interface DecoderEvents {
  onFrame(frame: DecodedFrame): void;
  onError(): void;
}

/** A configured decoder; `null` from {@link DecoderFactory} when WebCodecs cannot build one. */
export interface DecoderHandle {
  decode(chunk: DecodeChunk): void;
  close(): void;
  /**
   * The pictures waiting to be decoded (WebCodecs' `decodeQueueSize`), when the decoder says: P4
   * holds the frame acknowledgements back while it is over its bound.
   */
  decodeQueueSize?(): number;
}

/** Builds the decoder of one surface; the compositor takes one that can be replaced in tests. */
export type DecoderFactory = (codec: string, events: DecoderEvents) => DecoderHandle | null;

/**
 * The pieces of WebCodecs a decoder needs, so a test can supply its own. The default is the
 * window's own (`globalThis`), which a Worker shares.
 */
export interface DecoderEnvironment {
  VideoDecoder?: typeof globalThis.VideoDecoder;
  EncodedVideoChunk?: typeof globalThis.EncodedVideoChunk;
}

/**
 * Whether Annex B `bytes` hold an IDR slice (NAL unit type 5): a picture a decoder can start from
 * (P3). Reads each NAL unit's header after its start code, never the slice data.
 */
export function annexBHasIdr(bytes: Uint8Array): boolean {
  for (let at = 0; at + 3 < bytes.length; at += 1) {
    if (bytes[at] === 0 && bytes[at + 1] === 0 && bytes[at + 2] === 1) {
      // The NAL unit header's low 5 bits are its type; 5 is an IDR slice.
      if ((bytes[at + 3]! & 0x1f) === 5) return true;
      at += 2;
    }
  }
  return false;
}

/**
 * A decoder configured for `codec`, or null when this window cannot build one. A configuration the
 * window refuses closes it again and is not an error the session must end for: the caller falls
 * back to Path B (PRD §8.1).
 */
export function createH264Decoder(
  codec: string,
  events: DecoderEvents,
  environment: DecoderEnvironment = globalThis,
): DecoderHandle | null {
  const Decoder = environment.VideoDecoder;
  const Chunk = environment.EncodedVideoChunk;
  if (!Decoder || !Chunk) return null;
  let decoder: VideoDecoder | null = null;
  try {
    decoder = new Decoder({
      output: (frame) => events.onFrame(frame),
      error: () => events.onError(),
    });
    // No `description`: the input is Annex B, as the session sends it (§8.1).
    decoder.configure({ codec, optimizeForLatency: true, hardwareAcceleration: "prefer-hardware" });
  } catch {
    try {
      decoder?.close();
    } catch {
      // A decoder that could not be configured has nothing to keep open.
    }
    return null;
  }
  const configured = decoder;
  return {
    decode(chunk: DecodeChunk): void {
      try {
        configured.decode(new Chunk({ type: chunk.type, timestamp: chunk.timestamp, data: chunk.data }));
      } catch {
        // A closed or broken decoder: the session falls back to Path B (P3, §8.1).
        events.onError();
      }
    },
    close(): void {
      try {
        configured.close();
      } catch {
        // Already closed, or the window took it away.
      }
    },
    decodeQueueSize(): number {
      try {
        return configured.decodeQueueSize;
      } catch {
        // A closed decoder holds nothing.
        return 0;
      }
    },
  };
}
