// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { LineCells } from "./fileLinks";
import { createImageLinkProvider, findImageTokens, type ImageLinks } from "./imageLinks";

const line = (text: string): LineCells => ({
  cells: [...text].map((chars) => ({ chars, width: chars === "界" ? 2 : 1 })),
});

const provide = (provider: ReturnType<typeof createImageLinkProvider>, y = 1) =>
  new Promise<Parameters<Parameters<typeof provider.provideLinks>[1]>[0]>((done) => provider.provideLinks(y, done));

const images = (found: Record<number, string>) => {
  const calls: string[] = [];
  const links: ImageLinks = {
    resolve: vi.fn(async (n: number) => found[n] ?? null),
    hover: (path) => void calls.push(`hover ${path}`),
    leave: () => void calls.push("leave"),
    open: (path) => void calls.push(`open ${path}`),
  };
  return { links, calls };
};

describe("findImageTokens", () => {
  it("finds every [Image #N] placeholder with its number", () => {
    expect(findImageTokens("> look [Image #1] and [Image #12]")).toEqual([
      { n: 1, start: 7, end: 17 },
      { n: 12, start: 22, end: 33 },
    ]);
  });

  it("ignores text that only looks like one", () => {
    expect(findImageTokens("[Image #] [image #2] Image #3")).toEqual([]);
  });
});

describe("createImageLinkProvider", () => {
  it("links only the placeholders whose image is found, over the cells they cover", async () => {
    const { links } = images({ 2: "/tmp/claude-1/-p/s/images/2.png" });
    const found = await provide(createImageLinkProvider(() => line("界 [Image #1] [Image #2]"), links));
    expect(found).toHaveLength(1);
    // The wide character takes two cells: "[Image #2]" starts at column 15.
    expect(found![0].range).toEqual({ start: { x: 15, y: 1 }, end: { x: 24, y: 1 } });
    expect(found![0].text).toBe("[Image #2]");
  });

  it("gives no links to a line without placeholders, and asks for no file", async () => {
    const { links } = images({});
    expect(await provide(createImageLinkProvider(() => line("plain text"), links))).toBeUndefined();
    expect(links.resolve).not.toHaveBeenCalled();
  });

  it("previews on hover, hides on leave and opens on Ctrl+click only", async () => {
    const { links, calls } = images({ 1: "/i/1.png" });
    const [link] = (await provide(createImageLinkProvider(() => line("[Image #1]"), links)))!;
    link.hover!(new MouseEvent("mousemove"), link.text);
    link.leave!(new MouseEvent("mouseleave"), link.text);
    link.activate(new MouseEvent("click"), link.text);
    link.activate(new MouseEvent("click", { ctrlKey: true }), link.text);
    expect(calls).toEqual(["hover /i/1.png", "leave", "open /i/1.png"]);
  });
});
