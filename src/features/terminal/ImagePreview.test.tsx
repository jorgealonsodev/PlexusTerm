// @vitest-environment jsdom
import { render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ImagePreview } from "./ImagePreview";

describe("ImagePreview", () => {
  it("shows the image read from its file next to the pointer", async () => {
    URL.createObjectURL = vi.fn(() => "blob:image");
    URL.revokeObjectURL = vi.fn();
    const read = vi.fn(async () => new ArrayBuffer(4));
    const { container } = render(<ImagePreview at={{ path: "/i/1.png", x: 10, y: 20 }} read={read} />);
    await waitFor(() => expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:image"));
    expect(read).toHaveBeenCalledWith("/i/1.png");
    const box = container.querySelector<HTMLElement>(".image-preview")!;
    expect([box.style.left, box.style.top]).toEqual(["22px", "32px"]);
  });

  it("shows nothing when the image cannot be read", async () => {
    const read = vi.fn(async () => Promise.reject(new Error("gone")));
    const { container } = render(<ImagePreview at={{ path: "/i/9.png", x: 0, y: 0 }} read={read} />);
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(container.querySelector(".image-preview")).toBeNull();
  });
});
