import type { ILink, ILinkProvider } from "@xterm/xterm";
import { lineText, type LineCells } from "./fileLinks";

/** An `[Image #N]` placeholder an AI CLI (Claude Code) prints for a pasted image. */
export interface ImageToken {
  n: number;
  /** Index of its first character in the line's text. */
  start: number;
  /** Index after its last character. */
  end: number;
}

const TOKEN = /\[Image #(\d+)\]/g;

/** The `[Image #N]` placeholders of a line's text, in order. */
export function findImageTokens(text: string): ImageToken[] {
  return [...text.matchAll(TOKEN)].map((m) => ({ n: Number(m[1]), start: m.index, end: m.index + m[0].length }));
}

export interface ImageLinks {
  /** The file of pasted image `n`, or null when it cannot be found. */
  resolve: (n: number) => Promise<string | null>;
  /** The pointer is over the placeholder of `path`, at `event`'s position. */
  hover: (path: string, event: MouseEvent) => void;
  /** The pointer left it. */
  leave: () => void;
  /** Ctrl+click (Cmd+click on macOS): opens the image. */
  open: (path: string) => void;
}

/** Links over the `[Image #N]` placeholders of a line whose image file is found: hovered, it is previewed. */
export function createImageLinkProvider(lineAt: (y: number) => LineCells | null, images: ImageLinks): ILinkProvider {
  return {
    provideLinks(y, callback) {
      const line = lineAt(y);
      if (!line) return callback(undefined);
      const { text, columns } = lineText(line);
      const tokens = findImageTokens(text);
      if (tokens.length === 0) return callback(undefined);
      void Promise.all(
        tokens.map(async (token): Promise<ILink | null> => {
          const path = await images.resolve(token.n).catch(() => null);
          if (path === null) return null;
          return {
            text: text.slice(token.start, token.end),
            range: { start: { x: columns[token.start], y }, end: { x: columns[token.end - 1], y } },
            decorations: { underline: true, pointerCursor: true },
            hover: (event) => images.hover(path, event),
            leave: () => images.leave(),
            activate: (event) => {
              if (event.ctrlKey || event.metaKey) images.open(path);
            },
          };
        }),
      ).then((links) => {
        const found = links.filter((link): link is ILink => link !== null);
        callback(found.length > 0 ? found : undefined);
      });
    },
  };
}
