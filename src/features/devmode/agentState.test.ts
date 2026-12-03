import { describe, expect, it } from "vitest";
import { detectAgentScreen, mostUrgent, nextAgentState, nextAgentToVisit, observedAgent } from "./agentState";

describe("detectAgentScreen", () => {
  it("sees Claude Code waiting for an approval, and working while it can be interrupted", () => {
    const ask = "Bash command\n  rm -rf build\nDo you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel";
    expect(detectAgentScreen("claude", ask, "✳ Claude Code")).toBe("blocked");
    expect(detectAgentScreen("claude", "✶ Pondering… (12s · esc to interrupt)\n> ", "✳ Claude Code")).toBe("working");
    expect(detectAgentScreen("claude", "> hello\n", "⠂ Fix the bug")).toBe("working");
    expect(detectAgentScreen("claude", "> hello\n", "✳ Claude Code")).toBeNull();
  });

  it("reads each agent's own prompts", () => {
    expect(detectAgentScreen("codex", "", "Action Required - codex")).toBe("blocked");
    expect(detectAgentScreen("codex", "Allow command?\n  ls", "codex")).toBe("blocked");
    expect(detectAgentScreen("opencode", "△ Permission required\n edit file", "opencode")).toBe("blocked");
    expect(detectAgentScreen("gemini", "│ Apply this change?\n│ ● Yes", "gemini")).toBe("blocked");
    expect(detectAgentScreen("gemini", "⠋ Thinking (esc to cancel, 3s)", "gemini")).toBe("working");
    expect(detectAgentScreen("copilot", "Run this?\n enter to select · esc to cancel", "copilot")).toBe("blocked");
    expect(detectAgentScreen("cursor-agent", "Run this command?\n Run (once) (y)  Skip (esc or n)", "cursor")).toBe("blocked");
    expect(detectAgentScreen("cursor-agent", "⬢ Generating\n ctrl+c to stop", "cursor")).toBe("working");
    expect(detectAgentScreen("amp", "Waiting for approval\n invoke tool Bash", "amp")).toBe("blocked");
    expect(detectAgentScreen("pi", "⠋ Working...", "π - proj")).toBe("working");
    expect(detectAgentScreen("agy", "Run ls?\n↑/↓ Navigate · tab Amend · f full diff\nesc to cancel", "agy")).toBe("blocked");
  });

  it("falls back to rules every agent shares, and reads only the bottom of the screen for them", () => {
    expect(detectAgentScreen("aider", "Add file to the chat? (Y)es/(N)o [y/n]", "aider")).toBe("blocked");
    const old = ["Do you want to proceed? [y/n]", ...Array.from({ length: 30 }, (_, i) => `line ${i}`)].join("\n");
    expect(detectAgentScreen("aider", old, "aider")).toBeNull();
  });
});

describe("agent state over time", () => {
  it("observes blocked over working, and output as working", () => {
    expect(observedAgent("blocked", true)).toBe("blocked");
    expect(observedAgent(null, true)).toBe("working");
    expect(observedAgent("working", false)).toBe("working");
    expect(observedAgent(null, false)).toBe("idle");
  });

  it("is done-unseen when it stops working out of sight, until it is looked at", () => {
    expect(nextAgentState("working", "idle", false)).toBe("done");
    expect(nextAgentState("done", "idle", false)).toBe("done");
    expect(nextAgentState("done", "idle", true)).toBe("idle");
    expect(nextAgentState("working", "idle", true)).toBe("idle");
    expect(nextAgentState(undefined, "idle", false)).toBe("idle");
    expect(nextAgentState("done", "working", false)).toBe("working");
    expect(nextAgentState("idle", "blocked", true)).toBe("blocked");
  });

  it("ranks blocked, done, working, idle", () => {
    expect(mostUrgent(["idle", "working", "done"])).toBe("done");
    expect(mostUrgent(["working", "blocked", "done"])).toBe("blocked");
    expect(mostUrgent([])).toBeNull();
  });

  it("visits the next blocked agent after the active tab, then the done ones", () => {
    const agents = [
      { tab: "a", state: "done" as const },
      { tab: "b", state: "blocked" as const },
      { tab: "c", state: "working" as const },
      { tab: "d", state: "blocked" as const },
    ];
    expect(nextAgentToVisit(agents, "b")?.tab).toBe("d");
    expect(nextAgentToVisit(agents, "d")?.tab).toBe("b");
    expect(nextAgentToVisit(agents.filter((a) => a.state !== "blocked"), "c")?.tab).toBe("a");
    expect(nextAgentToVisit([{ tab: "c", state: "working" as const }], null)).toBeNull();
  });
});
