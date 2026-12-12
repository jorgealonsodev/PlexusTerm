/**
 * V6 (R10): **Remote** scaling. With `ExtendedDesktopSize`, the pane asks the session to resize the
 * remote desktop to its own size in device pixels, 300 ms after the pane stops changing — the same
 * debounce and the same request the RDP pane sends (rdp-prd R8). The bytes are the ones RDP's input
 * queue writes (`../rdp/inputQueue.ts`):
 *
 * ```text
 * resize: [u8 2][u16 width][u16 height][u16 scale %]
 * ```
 *
 * They go on the session's video socket, so the backend reads one `Control::Resize` (vnc/input.rs)
 * and turns it into `SetDesktopSize` when the server announced it (vnc/session.rs). `fit` and `none`
 * never ask: the picture is scaled by the compositor, or shown 1:1 with scrollbars.
 */
import type { VncScaling } from "./vncTarget";

/** How long the pane's size must hold before the remote desktop is resized (R10, as RDP's R8). */
export const VNC_RESIZE_DEBOUNCE_MS = 300;

/** R10: only the remote mode resizes the server's desktop; the other two only draw it. */
export function vncResizesRemotely(scaling: VncScaling): boolean {
  return scaling === "remote";
}

const RESIZE = 2;

/** `u16` as the input queue frames one: whole, never negative, never past 0xffff. */
const u16 = (value: number) => Math.min(0xffff, Math.max(0, Math.round(value)));

/** One resize request, framed exactly as `InputQueue.resize` frames it. */
export function resizeMessage(width: number, height: number, scale: number): ArrayBuffer {
  const message = new ArrayBuffer(7);
  const view = new DataView(message);
  view.setUint8(0, RESIZE);
  view.setUint16(1, u16(width), true);
  view.setUint16(3, u16(height), true);
  view.setUint16(5, u16(scale), true);
  return message;
}
