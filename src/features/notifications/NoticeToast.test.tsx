// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NoticeToast } from "./NoticeToast";

afterEach(cleanup);

describe("NoticeToast", () => {
  it("shows the notice as a card, like the update notice, with a close button", () => {
    const onClose = vi.fn();
    render(<NoticeToast text="Worktree created in /src/app-wt" onClose={onClose} />);
    const card = screen.getByRole("status");
    expect(card.textContent).toContain("Worktree created in /src/app-wt");
    // The same card as the update notice, not a full-width bar.
    expect(card.classList.contains("update-toast")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
