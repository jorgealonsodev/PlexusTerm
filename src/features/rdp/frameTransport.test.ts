/**
 * The frame transport (slice 8, P1): a Tauri channel whose binary messages reach the painter, and
 * nothing else does.
 */
import { describe, expect, it, vi } from "vitest";

const created = vi.hoisted(() => ({ channels: [] as { onmessage?: (message: unknown) => void }[] }));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage?: (message: unknown) => void;
    constructor() {
      created.channels.push(this);
    }
  },
}));

import { openFrameChannel } from "./frameTransport";

describe("the frame channel", () => {
  it("hands binary messages to the painter and ignores anything else", () => {
    const onFrame = vi.fn();
    const channel = openFrameChannel(onFrame);
    expect(channel).not.toBeNull();
    const [raw] = created.channels;
    const frame = new ArrayBuffer(13);
    raw.onmessage?.(frame);
    raw.onmessage?.([1, 2, 3]);
    raw.onmessage?.("text");
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(onFrame).toHaveBeenCalledWith(frame);
  });
});
