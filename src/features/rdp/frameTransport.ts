/**
 * How a tab receives its desktop frames (`src-tauri/src/rdp/transport.rs`): the one place the
 * video transport is chosen, so slice 9's spike (PRD P1) can replace it.
 *
 * Today a Tauri `Channel` passed to `rdp_connect` as `onFrame`; the backend sends raw bytes, which
 * arrive as `ArrayBuffer`s, in order.
 */
import { Channel } from "@tauri-apps/api/core";

export type FrameChannel = Channel<ArrayBuffer>;

/**
 * A channel that hands every frame message to `onFrame`; anything that is not binary is ignored.
 * Null where there is no Tauri runtime to create one in.
 */
export function openFrameChannel(onFrame: (message: ArrayBuffer) => void): FrameChannel | null {
  try {
    const channel = new Channel<ArrayBuffer>();
    channel.onmessage = (message: unknown) => {
      if (message instanceof ArrayBuffer) onFrame(message);
    };
    return channel;
  } catch {
    return null;
  }
}
