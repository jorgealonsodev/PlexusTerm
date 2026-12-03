/**
 * Every dialog (`.dialog`) can be made bigger or smaller by dragging any of its four corners.
 * One listener on the document serves them all, so no dialog has to opt in. Dialogs sit centred
 * in their overlay, so a dialog grows on both sides: the dragged corner moves twice as far as the
 * width or height changes by half, and stays under the pointer.
 */

/** How close to a corner, in pixels, a press starts a resize. */
export const DIALOG_CORNER = 14;
export const DIALOG_MIN_WIDTH = 280;
export const DIALOG_MIN_HEIGHT = 160;
/** Space kept between a dialog and the window's edges. */
const MARGIN = 32;

type Corner = { x: -1 | 1; y: -1 | 1 };

function cornerAt(dialog: Element, x: number, y: number): Corner | null {
  const r = dialog.getBoundingClientRect();
  const nearX = x - r.left <= DIALOG_CORNER ? -1 : r.right - x <= DIALOG_CORNER ? 1 : 0;
  const nearY = y - r.top <= DIALOG_CORNER ? -1 : r.bottom - y <= DIALOG_CORNER ? 1 : 0;
  if (!nearX || !nearY || x < r.left || x > r.right || y < r.top || y > r.bottom) return null;
  return { x: nearX, y: nearY };
}

const cursorOf = (c: Corner) => (c.x === c.y ? "nwse-resize" : "nesw-resize");
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

/** Starts serving dialog resizing in `doc`; returns what stops it. */
export function installDialogResize(doc: Document): () => void {
  const view = doc.defaultView ?? window;
  let drag: { dialog: HTMLElement; corner: Corner; x: number; y: number; width: number; height: number } | null = null;
  /** The dialog showing a resize cursor. */
  let hovered: HTMLElement | null = null;
  let swallowClick = false;

  const dialogOf = (target: EventTarget | null) => (target instanceof Element ? (target.closest(".dialog") as HTMLElement | null) : null);

  const onDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    const dialog = dialogOf(e.target);
    const corner = dialog && cornerAt(dialog, e.clientX, e.clientY);
    if (!dialog || !corner) return;
    e.preventDefault();
    const r = dialog.getBoundingClientRect();
    drag = { dialog, corner, x: e.clientX, y: e.clientY, width: r.width, height: r.height };
  };

  const onMove = (e: MouseEvent) => {
    if (drag) {
      if ((e.buttons & 1) === 0) return end();
      const { dialog, corner } = drag;
      const width = clamp(drag.width + 2 * corner.x * (e.clientX - drag.x), DIALOG_MIN_WIDTH, view.innerWidth - MARGIN);
      const height = clamp(drag.height + 2 * corner.y * (e.clientY - drag.y), DIALOG_MIN_HEIGHT, view.innerHeight - MARGIN);
      dialog.style.width = `${Math.round(width)}px`;
      dialog.style.height = `${Math.round(height)}px`;
      dialog.style.maxWidth = "none";
      dialog.style.maxHeight = "none";
      dialog.style.minWidth = "0";
      dialog.style.overflow = "auto";
      swallowClick = true;
      e.preventDefault();
      return;
    }
    const dialog = dialogOf(e.target);
    const corner = dialog && cornerAt(dialog, e.clientX, e.clientY);
    if (hovered && hovered !== dialog) hovered.style.cursor = "";
    hovered = dialog;
    if (dialog) dialog.style.cursor = corner ? cursorOf(corner) : "";
  };

  const end = () => {
    drag = null;
    // The click that follows the release would land on the overlay and close the dialog.
    if (swallowClick) view.setTimeout(() => (swallowClick = false), 0);
  };

  const onClick = (e: MouseEvent) => {
    if (!swallowClick) return;
    swallowClick = false;
    e.stopPropagation();
    e.preventDefault();
  };

  doc.addEventListener("pointerdown", onDown, true);
  doc.addEventListener("pointermove", onMove, true);
  doc.addEventListener("pointerup", end, true);
  doc.addEventListener("click", onClick, true);
  return () => {
    doc.removeEventListener("pointerdown", onDown, true);
    doc.removeEventListener("pointermove", onMove, true);
    doc.removeEventListener("pointerup", end, true);
    doc.removeEventListener("click", onClick, true);
  };
}
