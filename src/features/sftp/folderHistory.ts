/**
 * The Back and Forward history of a file panel, as in a file manager: every folder left is kept to
 * go back to, and going to a new folder drops the folders ahead.
 */
export interface FolderHistory {
  back: string[];
  forward: string[];
}

export type FolderMove = "back" | "forward";

/** How many folders Back remembers. */
const LIMIT = 50;

export const emptyHistory: FolderHistory = { back: [], forward: [] };

/** The history once `to` is shown in place of `from` (null: nothing was shown yet). */
export function moved(history: FolderHistory, from: string | null, to: string, move?: FolderMove): FolderHistory {
  if (from === null || from === to) return history;
  if (move === "back") {
    return { back: history.back.slice(0, -1), forward: [...history.forward, from] };
  }
  if (move === "forward") {
    return { back: [...history.back, from].slice(-LIMIT), forward: history.forward.slice(0, -1) };
  }
  return { back: [...history.back, from].slice(-LIMIT), forward: [] };
}

/** The folder Back or Forward goes to, or null when there is none. */
export function target(history: FolderHistory, move: FolderMove): string | null {
  const list = move === "back" ? history.back : history.forward;
  return list.length > 0 ? list[list.length - 1] : null;
}
