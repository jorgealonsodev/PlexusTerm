// @vitest-environment jsdom
/**
 * The notice of a native client that closed right away (T5): the text, the Edit action that opens
 * the session's edit dialog, and the usual dismiss button, as the app's other notices.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeExitToast } from "./NativeExitToast";

afterEach(cleanup);

const TEXT = "FreeRDP closed right away (exit 133).";

describe("the early-exit notice", () => {
  it("shows the text as a floating card, like the app's other notices, with a close button", () => {
    const onClose = vi.fn();
    render(<NativeExitToast text={TEXT} onClose={onClose} />);
    const card = screen.getByRole("status");
    expect(card.getAttribute("data-rdp-native-exit")).not.toBeNull();
    expect(card.textContent).toContain(TEXT);
    expect(card.classList.contains("update-toast")).toBe(true);
    // No Edit action when there is nothing to edit.
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("offers the Edit action when given one, and closes nothing when it runs", () => {
    const onEdit = vi.fn();
    const onClose = vi.fn();
    render(<NativeExitToast text={TEXT} onEdit={onEdit} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });
});
