// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DIALOG_MIN_HEIGHT, DIALOG_MIN_WIDTH, installDialogResize } from "./dialogResize";

/** A centred dialog 400×300 at (100,100), as the overlay lays it out. */
let dialog: HTMLDivElement;
let overlay: HTMLDivElement;
let uninstall: () => void;

const at = (type: string, x: number, y: number, target: Element = dialog, buttons = 1) =>
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons }));

beforeEach(() => {
  overlay = document.createElement("div");
  overlay.className = "overlay";
  dialog = document.createElement("div");
  dialog.className = "dialog";
  const body = document.createElement("p");
  dialog.append(body);
  overlay.append(dialog);
  document.body.append(overlay);
  vi.spyOn(dialog, "getBoundingClientRect").mockReturnValue({ left: 100, top: 100, right: 500, bottom: 400, width: 400, height: 300, x: 100, y: 100, toJSON: () => ({}) });
  Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
  uninstall = installDialogResize(document);
});

afterEach(() => {
  uninstall();
  overlay.remove();
  vi.restoreAllMocks();
});

describe("resizing dialogs from their corners", () => {
  it("grows a dialog dragged by its bottom-right corner, on both sides as it stays centred", () => {
    at("pointerdown", 498, 398);
    at("pointermove", 518, 428);
    expect(dialog.style.width).toBe("440px");
    expect(dialog.style.height).toBe("360px");
    at("pointerup", 518, 428);
    // It scrolls what no longer fits.
    expect(dialog.style.overflow).toBe("auto");
  });

  it("grows a dialog dragged by any of its four corners", () => {
    at("pointerdown", 102, 102);
    at("pointermove", 92, 82);
    expect([dialog.style.width, dialog.style.height]).toEqual(["420px", "340px"]);
    at("pointerup", 92, 82);
    at("pointerdown", 498, 102);
    at("pointermove", 508, 92);
    expect([dialog.style.width, dialog.style.height]).toEqual(["420px", "320px"]);
    at("pointerup", 508, 92);
    at("pointerdown", 102, 398);
    at("pointermove", 92, 408);
    expect([dialog.style.width, dialog.style.height]).toEqual(["420px", "320px"]);
    at("pointerup", 92, 408);
  });

  it("keeps the dialog within the window and above a minimum size", () => {
    at("pointerdown", 498, 398);
    at("pointermove", 2000, 2000);
    expect([dialog.style.width, dialog.style.height]).toEqual(["1168px", "868px"]);
    at("pointermove", 0, 0);
    expect([dialog.style.width, dialog.style.height]).toEqual([`${DIALOG_MIN_WIDTH}px`, `${DIALOG_MIN_HEIGHT}px`]);
    at("pointerup", 0, 0);
  });

  it("leaves the dialog alone when pressed away from its corners, or after the drag ends", () => {
    at("pointerdown", 300, 250);
    at("pointermove", 400, 350);
    expect(dialog.style.width).toBe("");
    at("pointerup", 400, 350);
    at("pointerdown", 498, 398);
    at("pointerup", 498, 398);
    at("pointermove", 600, 600, dialog, 0);
    expect(dialog.style.width).toBe("");
  });

  it("shows a resize cursor over a corner only", () => {
    at("pointermove", 498, 398, dialog, 0);
    expect(dialog.style.cursor).toBe("nwse-resize");
    at("pointermove", 498, 102, dialog, 0);
    expect(dialog.style.cursor).toBe("nesw-resize");
    at("pointermove", 300, 250, dialog, 0);
    expect(dialog.style.cursor).toBe("");
  });

  it("does not let the click that ends a drag reach the overlay, which would close the dialog", () => {
    const closed = vi.fn();
    overlay.addEventListener("click", closed);
    at("pointerdown", 498, 398);
    at("pointermove", 600, 500, overlay);
    at("pointerup", 600, 500, overlay);
    overlay.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(closed).not.toHaveBeenCalled();
    // Later clicks go through.
    overlay.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(closed).toHaveBeenCalledTimes(1);
  });
});
