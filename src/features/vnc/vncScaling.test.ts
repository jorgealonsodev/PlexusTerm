/**
 * V6 (R10): **Remote** scaling asks the server to resize its desktop to the pane, 300 ms after the
 * pane stops changing. The request travels on the same socket as the input, with RDP's resize
 * framing (`../rdp/inputQueue.ts`), so the backend reads it as one `Control::Resize`.
 */
import { describe, expect, it } from "vitest";
import { InputQueue } from "../rdp/inputQueue";
import { VNC_RESIZE_DEBOUNCE_MS, resizeMessage, vncResizesRemotely } from "./vncScaling";

/** The bytes the input queue's own `resize` puts on the wire. */
function queued(width: number, height: number, scale: number): Uint8Array {
  const sent: Uint8Array[] = [];
  const queue = new InputQueue((message) => sent.push(new Uint8Array(message)));
  queue.resize(width, height, scale);
  return sent[0];
}

describe("the resize request (R10)", () => {
  it("is debounced 300 ms, as the RDP pane's", () => {
    expect(VNC_RESIZE_DEBOUNCE_MS).toBe(300);
  });

  it("frames exactly as the shared input queue does: kind 2, then width, height and scale", () => {
    expect(Array.from(new Uint8Array(resizeMessage(1000, 600, 100)))).toEqual(Array.from(queued(1000, 600, 100)));
    const view = new DataView(resizeMessage(1280, 720, 150));
    expect(view.getUint8(0)).toBe(2);
    expect(view.getUint16(1, true)).toBe(1280);
    expect(view.getUint16(3, true)).toBe(720);
    expect(view.getUint16(5, true)).toBe(150);
  });

  it("asks for a remote resize only in the remote mode", () => {
    expect(vncResizesRemotely("remote")).toBe(true);
    expect(vncResizesRemotely("fit")).toBe(false);
    expect(vncResizesRemotely("none")).toBe(false);
  });
});
