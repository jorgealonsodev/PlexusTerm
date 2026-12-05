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

  it("shows the image up to 720x540 in a large window", async () => {
    Object.assign(window, { innerWidth: 1920, innerHeight: 1080 });
    URL.createObjectURL = vi.fn(() => "blob:image");
    const { container } = render(<ImagePreview at={{ path: "/i/1.png", x: 10, y: 20 }} read={async () => new ArrayBuffer(4)} />);
    const img = await waitFor(() => {
      const found = container.querySelector("img");
      expect(found).not.toBeNull();
      return found!;
    });
    expect([img.style.maxWidth, img.style.maxHeight]).toEqual(["720px", "540px"]);
  });

  it("keeps the image inside a small window", async () => {
    Object.assign(window, { innerWidth: 500, innerHeight: 400 });
    URL.createObjectURL = vi.fn(() => "blob:image");
    const { container } = render(<ImagePreview at={{ path: "/i/1.png", x: 10, y: 20 }} read={async () => new ArrayBuffer(4)} />);
    const img = await waitFor(() => {
      const found = container.querySelector("img");
      expect(found).not.toBeNull();
      return found!;
    });
    expect([img.style.maxWidth, img.style.maxHeight]).toEqual(["466px", "366px"]);
    const box = container.querySelector<HTMLElement>(".image-preview")!;
    expect([box.style.left, box.style.top]).toEqual(["22px", "12px"]);
  });

  it("shows nothing when the image cannot be read", async () => {
    const read = vi.fn(async () => Promise.reject(new Error("gone")));
    const { container } = render(<ImagePreview at={{ path: "/i/9.png", x: 0, y: 0 }} read={read} />);
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(container.querySelector(".image-preview")).toBeNull();
  });
});
