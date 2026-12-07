import { describe, expect, it } from "vitest";
import { assignResumes, canResume, resumeCommand, runningSlot } from "./agentResume";

describe("resumeCommand", () => {
  it("resumes a Claude Code conversation by id, else the folder's latest one", () => {
    expect(resumeCommand("claude", "4467fa18-e47e-4b15-8621-cb075f1c2d9b")).toBe("claude --resume 4467fa18-e47e-4b15-8621-cb075f1c2d9b");
    expect(resumeCommand("claude", null)).toBe("claude --continue");
  });

  it("continues the folder's latest conversation of the other CLIs", () => {
    expect(resumeCommand("codex", null)).toBe("codex resume --last");
    expect(resumeCommand("opencode", null)).toBe("opencode --continue");
    expect(resumeCommand("pi", null)).toBe("pi --continue");
    expect(resumeCommand("agy", null)).toBe("agy --continue");
  });

  it("continues gentle-shell's latest conversation like pi's: gentle-shell hands --continue to pi", () => {
    expect(canResume("gentle-shell")).toBe(true);
    expect(resumeCommand("gentle-shell", null)).toBe("gentle-shell --continue");
    expect(resumeCommand("gentle-shell", "4467fa18-e47e-4b15-8621-cb075f1c2d9b")).toBe("gentle-shell --continue");
  });

  it("has nothing for a CLI it cannot resume, or an id that is not a plain one", () => {
    expect(resumeCommand("aider", null)).toBeNull();
    expect(canResume("aider")).toBe(false);
    expect(resumeCommand("claude", "x; rm -rf ~")).toBe("claude --continue");
  });
});

describe("assignResumes", () => {
  const claude = (key: string, folder = "/src/app") => ({ key, cli: "claude", folder });

  it("gives each Claude tab of a folder its own conversation, newest first", () => {
    const ids = new Map([["/src/app", ["new", "old"]]]);
    expect(assignResumes([claude("a"), claude("b")], ids)).toEqual(
      new Map([
        ["a", "claude --resume new"],
        ["b", "claude --resume old"],
      ]),
    );
  });

  it("leaves a tab as a shell when its folder has no conversation left for it", () => {
    const ids = new Map([["/src/app", ["only"]]]);
    expect(assignResumes([claude("a"), claude("b")], ids)).toEqual(new Map([["a", "claude --resume only"]]));
  });

  it("without known conversations, only the first tab of a CLI in a folder continues the latest one", () => {
    const entries = [claude("a"), claude("b"), { key: "c", cli: "codex", folder: "/src/app" }, { key: "d", cli: "codex", folder: "/src/app" }, claude("e", "/src/other")];
    expect(assignResumes(entries, new Map())).toEqual(
      new Map([
        ["a", "claude --continue"],
        ["c", "codex resume --last"],
        ["e", "claude --continue"],
      ]),
    );
  });

  it("leaves a tab as a shell when its CLI already runs in its folder in an open tab, so two never share a conversation", () => {
    const ids = new Map([["/src/app", ["new", "old"]]]);
    const running = new Set([runningSlot("claude", "/src/app")]);
    expect(assignResumes([claude("a"), claude("b", "/src/other"), { key: "c", cli: "codex", folder: "/src/app" }], ids, running)).toEqual(
      new Map([
        ["b", "claude --continue"],
        ["c", "codex resume --last"],
      ]),
    );
  });

  it("skips CLIs it cannot resume", () => {
    expect(assignResumes([{ key: "a", cli: "aider", folder: "/src/app" }], new Map())).toEqual(new Map());
  });
});
