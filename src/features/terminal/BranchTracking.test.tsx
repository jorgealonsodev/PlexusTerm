// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BranchTracking, trackingText } from "./BranchTracking";

afterEach(cleanup);

describe("trackingText", () => {
  it("shows only the non-zero counts, ahead first", () => {
    expect(trackingText({ ahead: 2, behind: 0 })).toBe("↑2");
    expect(trackingText({ ahead: 0, behind: 3 })).toBe("↓3");
    expect(trackingText({ ahead: 2, behind: 3 })).toBe("↑2 ↓3");
  });

  it("shows nothing level with the upstream or without one", () => {
    expect(trackingText({ ahead: 0, behind: 0 })).toBeNull();
    expect(trackingText(null)).toBeNull();
    expect(trackingText(undefined)).toBeNull();
  });
});

describe("BranchTracking", () => {
  it("shows the counts with a tooltip that explains them", () => {
    render(<BranchTracking tracking={{ ahead: 2, behind: 1 }} />);
    const counts = screen.getByText("↑2 ↓1");
    expect(counts.title).toBe(
      "Commits ahead of the upstream branch (not pushed yet): 2. Commits behind it (not pulled yet): 1. Counted as of the last fetch.",
    );
    expect(counts.getAttribute("aria-label")).toBe(counts.title);
  });

  it("renders nothing at 0/0 or without an upstream", () => {
    const { container, rerender } = render(<BranchTracking tracking={{ ahead: 0, behind: 0 }} />);
    expect(container.innerHTML).toBe("");
    rerender(<BranchTracking tracking={null} />);
    expect(container.innerHTML).toBe("");
  });
});
