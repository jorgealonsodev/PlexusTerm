/**
 * The tab's control messages besides input and resize requests (`src-tauri/src/rdp/input.rs`,
 * PRD slice 12), sent on the session's video socket (`frameTransport.ts`):
 *
 * ```text
 * ack:        [u8 3][u32 frame id][u64 ts_ns]
 * visibility: [u8 4][u8 flags]   (1 the pane is visible, 2 the whole page is hidden)
 * ```
 *
 * **P4 — acknowledgements.** Every EGFX frame the tab closes is reported once: presented, or
 * replaced by a newer one before it was shown. The stamp is the one its `END_FRAME` message
 * carried, echoed back so one clock measures the session's work and the tab's (§7). Rust holds
 * the frame until the report arrives and acknowledges it to the server, which is what paces the
 * server by presentation; the compositor holds reports back while its decoders are behind
 * (`pathACompositor.ts`).
 *
 * **P6 — visibility.** A hidden pane (its tab is not the active one, or it scrolled out of view)
 * keeps acknowledging but stops painting, and after two seconds the session suppresses the
 * output if the server allows it; a hidden page suppresses at once. Shown again, the session
 * resumes the output and asks for the whole picture.
 */

/** The control message kinds (`input.rs`, little-endian). */
export const CONTROL_MESSAGE = { ACK: 3, VISIBLE: 4 } as const;
export type ControlMessage = (typeof CONTROL_MESSAGE)[keyof typeof CONTROL_MESSAGE];

/** [`CONTROL_MESSAGE.VISIBLE`]: the pane is on screen. */
export const VISIBLE_PANE = 1;
/** [`CONTROL_MESSAGE.VISIBLE`]: the whole page is hidden (`document.hidden`). */
export const VISIBLE_PAGE_HIDDEN = 2;

/** P4: one frame was closed by the tab, shown (`presented`) or not. */
export function ackMessage(frame: number, ts: bigint): ArrayBuffer {
  const message = new ArrayBuffer(13);
  const view = new DataView(message);
  view.setUint8(0, CONTROL_MESSAGE.ACK);
  // The wire's frame id is a u32: a value outside it is not one this session sent.
  view.setUint32(1, frame >>> 0, true);
  view.setBigUint64(5, BigInt.asUintN(64, ts), true);
  return message;
}

/** P6: whether the pane is on screen, and whether the whole page is hidden. */
export function visibilityMessage(visible: boolean, documentHidden: boolean): ArrayBuffer {
  const message = new ArrayBuffer(2);
  const view = new DataView(message);
  view.setUint8(0, CONTROL_MESSAGE.VISIBLE);
  view.setUint8(1, (visible ? VISIBLE_PANE : 0) | (documentHidden ? VISIBLE_PAGE_HIDDEN : 0));
  return message;
}
