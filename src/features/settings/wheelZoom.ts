import {
  stepChatFontSize,
  stepExplorerFontSize,
  stepFontSize,
  stepTabColumnFontSize,
  stepViewerFontSize,
  type FontStep,
  type TerminalSettings,
} from "./settings";

/** What Ctrl+wheel sizes: the text of the terminals, the AI chat, the Explorer or the file viewer it is over. */
export type WheelZoomTarget = "terminal" | "chat" | "explorer" | "viewer" | "tabColumn";

/** The area whose text sizes `element` belongs to, or null when it is in none of them. */
export function zoomTargetOf(element: Element | null): WheelZoomTarget | null {
  if (!element) return null;
  return element.closest(".chat")
    ? "chat"
    : element.closest(".viewer__code, .viewer__markdown")
      ? "viewer"
      : element.closest(".terminal-pane")
        ? "terminal"
        : element.closest(".sidebar__panel.sftp")
          ? "explorer"
          : element.closest(".tabbar--column")
            ? "tabColumn"
            : null;
}

/** The settings change that makes the text of `where` bigger, smaller or back to its default. */
export function zoomed(s: TerminalSettings, where: WheelZoomTarget, step: FontStep): Partial<TerminalSettings> {
  switch (where) {
    case "chat":
      return { chatFontSize: stepChatFontSize(s.chatFontSize, step) };
    case "explorer":
      return { explorerFontSize: stepExplorerFontSize(s.explorerFontSize, step) };
    case "viewer":
      return { viewerFontSize: stepViewerFontSize(s.viewerFontSize, step) };
    case "tabColumn":
      return { tabColumnFontSize: stepTabColumnFontSize(s.tabColumnFontSize, step) };
    case "terminal":
      return { fontSize: stepFontSize(s.fontSize, step) };
  }
}

/** The scroll of one wheel notch, in pixels: a touchpad's small deltas add up to it for one step. */
const NOTCH_PX = 50;

/**
 * Ctrl+wheel over a terminal, the AI chat, the Explorer (and SFTP browser), DEV mode's tab
 * column or a file's text in the file viewer makes its text bigger (wheel up) or smaller (wheel down), like Ctrl+= and Ctrl+-, and keeps
 * the wheel from scrolling it. Returns the detach function.
 */
export function attachWheelZoom(
  target: Window | HTMLElement,
  onStep: (where: WheelZoomTarget, step: FontStep) => void,
): () => void {
  let pending = 0;
  const listener = (event: Event) => {
    const e = event as WheelEvent;
    if (!e.ctrlKey || !(e.target instanceof Element)) return;
    const where = zoomTargetOf(e.target);
    if (!where) return;
    e.preventDefault();
    e.stopPropagation();
    // Lines or pages: each event is a notch. Pixels: a touchpad's small deltas add up to one.
    const px = e.deltaMode === 0 ? e.deltaY : Math.sign(e.deltaY) * NOTCH_PX;
    // A turn the other way starts counting again.
    if (Math.sign(px) !== Math.sign(pending)) pending = 0;
    pending += px;
    if (Math.abs(pending) < NOTCH_PX) return;
    pending = 0;
    onStep(where, px < 0 ? "increase" : "decrease");
  };
  // Capture, before xterm.js scrolls with the wheel; not passive, to cancel it.
  target.addEventListener("wheel", listener, { capture: true, passive: false });
  return () => target.removeEventListener("wheel", listener, { capture: true });
}
