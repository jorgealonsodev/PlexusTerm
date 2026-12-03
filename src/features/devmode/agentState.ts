/**
 * Agent states (S2): what the AI CLI of a DEV tab is doing, read from its screen and title with
 * rules per agent, without any setup. `blocked` waits for an approval or an answer, `working` is
 * busy, `done` finished while nobody was looking at it, `idle` waits for a new prompt.
 */

export type AgentState = "blocked" | "working" | "done" | "idle";

/** What a screen alone tells: waiting for the user, working, or nothing sure (null). */
export type ScreenVerdict = "blocked" | "working";

/** Where a rule looks: the terminal's title, or the last `bottom` non-empty rows of the screen. */
interface Rule {
  state: ScreenVerdict;
  /** "title", or the number of non-empty rows read from the bottom of the screen. */
  region: "title" | number;
  /** Every one of these texts (case ignored)... */
  all?: readonly string[];
  /** ...and at least one of these... */
  any?: readonly string[];
  /** ...and this pattern. */
  regex?: RegExp;
}

/** Rows read from the bottom of the screen by default: older text is history, not a live prompt. */
const RECENT = 20;
/** A braille spinner (⠋⠙⠹…) or Claude Code's half-circle spinner at the start of a title. */
const SPINNER_TITLE = /^[⠀-⣿◐-◓] /u;

const claude: readonly Rule[] = [
  {
    state: "blocked",
    region: RECENT,
    any: [
      "do you want to proceed?",
      "do you want to make this edit",
      "do you want to create",
      "waiting for permission",
      "do you want to allow this connection?",
    ],
  },
  { state: "blocked", region: 8, all: ["esc to cancel"], any: ["enter to confirm", "enter to select"] },
  { state: "working", region: "title", regex: SPINNER_TITLE },
  { state: "working", region: 12, any: ["esc to interrupt"] },
];

const codex: readonly Rule[] = [
  { state: "blocked", region: "title", any: ["action required"] },
  {
    state: "blocked",
    region: RECENT,
    any: [
      "allow command?",
      "press enter to confirm or esc to cancel",
      "enter to submit answer",
      "do you trust the contents of this directory",
    ],
  },
  { state: "working", region: "title", regex: /(^| )[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]( |$)/u },
  { state: "working", region: 12, any: ["to interrupt)"] },
];

const opencode: readonly Rule[] = [
  { state: "blocked", region: RECENT, any: ["permission required"] },
  { state: "working", region: RECENT, any: ["esc to interrupt", "esc interrupt", "ctrl+c to interrupt"] },
];

const gemini: readonly Rule[] = [
  {
    state: "blocked",
    region: RECENT,
    any: ["apply this change", "allow execution", "waiting for user confirmation"],
  },
  { state: "working", region: RECENT, any: ["esc to cancel"] },
];

const copilot: readonly Rule[] = [
  { state: "blocked", region: RECENT, any: ["enter to select", "enter to confirm", "enter to submit"], regex: /esc (to )?cancel/i },
  { state: "working", region: RECENT, any: ["esc to cancel", "esc cancel", "esc interrupt"] },
];

const cursor: readonly Rule[] = [
  { state: "blocked", region: 8, all: ["write to this file?"] },
  { state: "blocked", region: RECENT, any: ["run this command?", "skip (esc or n)", "(y) (enter)", "keep (n)"] },
  { state: "working", region: 6, any: ["ctrl+c to stop"] },
];

const amp: readonly Rule[] = [
  { state: "blocked", region: "title", any: ["plugin confirmation needed"] },
  {
    state: "blocked",
    region: RECENT,
    any: ["waiting for approval", "invoke tool", "run this command?", "confirm tool call", "allow editing file:"],
  },
  { state: "working", region: "title", regex: SPINNER_TITLE },
  { state: "working", region: RECENT, any: ["esc to cancel"] },
];

const pi: readonly Rule[] = [
  { state: "working", region: 12, any: ["working..."] },
  { state: "working", region: 12, regex: /^(── )?[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Working( ─+)?$/mu },
];

const antigravity: readonly Rule[] = [
  { state: "blocked", region: 3, all: ["navigate", "tab amend"] },
  { state: "blocked", region: 3, all: ["navigate", "esc skip"] },
  { state: "blocked", region: 8, all: ["do you trust the contents of this project?"] },
  { state: "working", region: 3, regex: /^\s*─{3,}\s*esc to cancel/mu },
  { state: "working", region: 12, regex: /^\s*[⠁-⣿]+\s+\S/mu },
];

/** Prompts most CLIs share, for the agents without rules of their own (and after their own). */
const shared: readonly Rule[] = [
  {
    state: "blocked",
    region: 8,
    any: ["[y/n]", "(y/n)", "do you want to proceed?", "waiting for approval", "allow command?", "waiting for permission"],
  },
  { state: "working", region: "title", regex: SPINNER_TITLE },
  { state: "working", region: 8, any: ["esc to interrupt", "ctrl+c to interrupt"] },
];

/** The rules of each command DEV mode knows; aliases share them. */
const RULES: Readonly<Record<string, readonly Rule[]>> = {
  claude,
  codex,
  opencode,
  gemini,
  copilot,
  "cursor-agent": cursor,
  amp,
  pi,
  "gentle-shell": pi,
  agy: antigravity,
};

/** The last `count` non-empty rows of a screen, lower-cased for the texts. */
const bottomRows = (screen: string, count: number) =>
  screen
    .split("\n")
    .filter((row) => row.trim() !== "")
    .slice(-count)
    .join("\n");

function matches(rule: Rule, screen: string, title: string): boolean {
  const text = rule.region === "title" ? title : bottomRows(screen, rule.region);
  const lower = text.toLowerCase();
  if (rule.all && !rule.all.every((part) => lower.includes(part))) return false;
  if (rule.any && !rule.any.some((part) => lower.includes(part))) return false;
  if (rule.regex && !rule.regex.test(text)) return false;
  return true;
}

/**
 * What the screen and title of `cli` show: blocked, working, or null when no rule is sure. The
 * agent's own rules come first, in order (its blocking prompts before its working marks).
 */
export function detectAgentScreen(cli: string, screen: string, title: string): ScreenVerdict | null {
  for (const rule of [...(RULES[cli] ?? []), ...shared]) if (matches(rule, screen, title)) return rule.state;
  return null;
}

/** What is seen now: a blocking prompt wins, then a working mark or output arriving (`busy`). */
export function observedAgent(verdict: ScreenVerdict | null, busy: boolean): "blocked" | "working" | "idle" {
  if (verdict === "blocked") return "blocked";
  return verdict === "working" || busy ? "working" : "idle";
}

/**
 * The state after an observation: an agent that stops working while nobody looks at it is `done`
 * until it is looked at; anything else is what is seen.
 */
export function nextAgentState(
  previous: AgentState | undefined,
  observed: "blocked" | "working" | "idle",
  lookedAt: boolean,
): AgentState {
  if (observed !== "idle") return observed;
  if (lookedAt) return "idle";
  return previous === "working" || previous === "done" ? "done" : "idle";
}

const URGENCY: Readonly<Record<AgentState, number>> = { blocked: 3, done: 2, working: 1, idle: 0 };

/** The most urgent of some states (a tab group's), or null for none. */
export function mostUrgent(states: Iterable<AgentState>): AgentState | null {
  let best: AgentState | null = null;
  for (const state of states) if (best === null || URGENCY[state] > URGENCY[best]) best = state;
  return best;
}

/** Sorts agents most urgent first, keeping their order within a state. */
export const byUrgency = <T extends { state: AgentState }>(agents: readonly T[]): T[] =>
  agents.map((agent, i) => ({ agent, i })).sort((a, b) => URGENCY[b.agent.state] - URGENCY[a.agent.state] || a.i - b.i).map(({ agent }) => agent);

/**
 * The agent that needs the user next (S3): the first blocked one after the active tab, going round;
 * without any, the first done one. Null when none waits.
 */
export function nextAgentToVisit<T extends { tab: string; state: AgentState }>(agents: readonly T[], activeTab: string | null): T | null {
  const start = agents.findIndex((agent) => agent.tab === activeTab);
  const ordered = start === -1 ? agents : [...agents.slice(start + 1), ...agents.slice(0, start + 1)];
  return ordered.find((agent) => agent.state === "blocked") ?? ordered.find((agent) => agent.state === "done") ?? null;
}
