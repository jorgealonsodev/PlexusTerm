/**
 * Resuming an AI CLI's conversation in a DEV tab restored at startup (or from a tab set): the
 * command typed into its shell once ready. Claude Code's conversations are known by id (their
 * files, see agent_sessions.rs), so each tab gets its own; the other CLIs continue the latest
 * conversation of the folder with their own option.
 */

/** How each CLI resumes: by id when one is known (`{id}`), else the folder's latest conversation. */
const RESUME: Record<string, { byId?: string; latest: string }> = {
  claude: { byId: "claude --resume {id}", latest: "claude --continue" },
  codex: { latest: "codex resume --last" },
  opencode: { latest: "opencode --continue" },
  pi: { latest: "pi --continue" },
  // gentle-shell hands the options it does not know to pi, its own agent home included.
  "gentle-shell": { latest: "gentle-shell --continue" },
  agy: { latest: "agy --continue" },
};

/** CLIs whose conversations are listed by id (agent_sessions). */
export const LISTED_CLIS: readonly string[] = ["claude"];

/** An id typed into a shell: letters, digits, `-` and `_` only. */
const PLAIN_ID = /^[A-Za-z0-9_-]{1,128}$/;

export const canResume = (cli: string) => cli in RESUME;

/** The command that resumes `cli`'s conversation `id` (null: the folder's latest), or null for a CLI it cannot resume. */
export function resumeCommand(cli: string, id: string | null): string | null {
  const how = RESUME[cli];
  if (!how) return null;
  return id && how.byId && PLAIN_ID.test(id) ? how.byId.replace("{id}", id) : how.latest;
}

export interface ResumeEntry {
  /** What the command is for (a pane id). */
  key: string;
  cli: string;
  folder: string;
}

/** A CLI running in a folder, as `assignResumes` takes it in `running`. */
export const runningSlot = (cli: string, folder: string) => `${cli}\n${folder}`;

/**
 * The resume command of each entry, by key. `ids` holds the conversations of each folder, newest
 * first, for the CLIs in LISTED_CLIS: the entries of a folder take them in order, and one left
 * without stays a shell. For the other CLIs, or a folder with no known conversation, only the
 * first entry of a CLI in a folder continues the latest one: two tabs never resume the same.
 * An entry whose CLI already runs in its folder in an open tab (`running`, see `runningSlot`) stays
 * a shell: it would resume that tab's conversation too.
 */
export function assignResumes(
  entries: readonly ResumeEntry[],
  ids: ReadonlyMap<string, readonly string[]>,
  running: ReadonlySet<string> = new Set(),
): Map<string, string> {
  const commands = new Map<string, string>();
  const taken = new Map<string, number>();
  for (const { key, cli, folder } of entries) {
    if (!canResume(cli)) continue;
    const slot = runningSlot(cli, folder);
    if (running.has(slot)) continue;
    const n = taken.get(slot) ?? 0;
    taken.set(slot, n + 1);
    const known = LISTED_CLIS.includes(cli) ? (ids.get(folder) ?? []) : [];
    if (known.length > 0) {
      if (n < known.length) commands.set(key, resumeCommand(cli, known[n])!);
    } else if (n === 0) {
      commands.set(key, resumeCommand(cli, null)!);
    }
  }
  return commands;
}
