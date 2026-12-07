// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";
import { DEFAULT_SETTINGS } from "../settings/settings";
import type { SessionTarget } from "../sessions/types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: () => Promise.resolve(() => {}) }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

/** Every terminal opened: its target and the lines run in it. */
const terminals = vi.hoisted(() => [] as { target: unknown; ran: string[] }[]);
vi.mock("../terminal/TerminalView", () => ({
  TerminalView: function StubTerminal({
    target,
    onSession,
    registerAssistTarget,
    registerMacroTarget,
  }: {
    target: SessionTarget;
    onSession?: (id: number | null) => void;
    registerAssistTarget?: (t: import("../terminal/TerminalView").AssistTarget) => () => void;
    registerMacroTarget?: (t: import("../macros/player").MacroTarget) => () => void;
  }) {
    useEffect(() => {
      const me = { target, ran: [] as string[] };
      terminals.push(me);
      const offMacro = registerMacroTarget?.({ send: () => {}, subscribe: () => () => {}, notice: () => {} });
      const offAssist = registerAssistTarget?.({
        selection: () => "",
        focus: () => {},
        insert: () => {},
        run: (text) => (me.ran.push(text), true),
        lineEmpty: () => true,
      });
      onSession?.(terminals.length);
      return () => {
        offMacro?.();
        offAssist?.();
      };
    }, []); // eslint-disable-line react-hooks/exhaustive-deps
    return <div data-testid="terminal" />;
  },
}));

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

/** A local DEV tab in `cwd`, running `cli` when the app last closed (null: none). */
const devTab = (pane: string, cwd: string, cli: string | null) => ({
  source: { target: { type: "local" } },
  layout: { kind: "pane", id: pane },
  focused: pane,
  panes: { [pane]: { cwd } },
  dev: { pane, ...(cli ? { cli } : {}) },
});

let sessionsAsked: unknown[] = [];
async function start(tabs: object[], settings: object = {}, claudeIds: Record<string, string[]> = {}, tabSets: object[] = []) {
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, ...settings });
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders: [], sessions: [] });
    if (cmd === "tabs_state_load") return JSON.stringify({ version: 1, active: 0, tabs });
    if (cmd === "tab_sets_load") return JSON.stringify({ version: 1, sets: tabSets });
    if (cmd === "agent_sessions") {
      sessionsAsked.push(args);
      const { cli, cwd } = args as { cli: string; cwd: string };
      return cli === "claude" ? (claudeIds[cwd] ?? []) : [];
    }
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
  await settle();
  await settle();
  // The shell is ready once it has been quiet (SHELL_FIRST_OUTPUT_MS).
  await settle(1700);
}
const ran = () => terminals.map((t) => t.ran);

beforeEach(() => {
  terminals.length = 0;
  sessionsAsked = [];
});
afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

describe("resuming AI conversations when tabs are restored", () => {
  it("resumes each restored Claude Code tab's own conversation, newest first, in its folder", async () => {
    await start([devTab("pane-1", "/src/app", "claude"), devTab("pane-2", "/src/app", "claude")], {}, { "/src/app": ["c2", "c1"] });
    expect(ran()).toEqual([["claude --resume c2"], ["claude --resume c1"]]);
    expect(sessionsAsked).toEqual([{ cli: "claude", cwd: "/src/app", limit: 2 }]);
  });

  it("continues the folder's latest conversation of the other CLIs, and of Claude Code without known ones", async () => {
    await start([devTab("pane-1", "/src/app", "codex"), devTab("pane-2", "/src/web", "claude"), devTab("pane-3", "/src/web", "opencode"), devTab("pane-4", "/src/web", "gentle-shell")]);
    expect(ran()).toEqual([["codex resume --last"], ["claude --continue"], ["opencode --continue"], ["gentle-shell --continue"]]);
  });

  it("leaves a DEV tab that was not running a CLI, a CLI it cannot resume and a plain tab as shells", async () => {
    const plain = { source: { target: { type: "local" } }, layout: { kind: "pane", id: "pane-3" }, focused: "pane-3", panes: { "pane-3": { cwd: "/src/app" } } };
    await start([devTab("pane-1", "/src/app", null), devTab("pane-2", "/src/app", "aider"), plain]);
    expect(ran()).toEqual([[], [], []]);
  });

  it("resumes nothing when the setting is off", async () => {
    await start([devTab("pane-1", "/src/app", "claude")], { devResumeAgents: false }, { "/src/app": ["c1"] });
    expect(ran()).toEqual([[]]);
    expect(sessionsAsked).toEqual([]);
  });

  it("leaves alone a tab set's Claude Code tab whose folder already runs Claude Code in an open tab", async () => {
    const set = (cwd: string) => ({ name: cwd, tabs: { version: 1, active: 0, tabs: [devTab("pane-1", cwd, "claude")] } });
    await start([devTab("pane-1", "/src/app", "claude")], {}, { "/src/app": ["c2", "c1"], "/src/web": ["w1"] }, [set("/src/app"), set("/src/web")]);
    expect(ran()).toEqual([["claude --resume c2"]]);
    const open = async (name: string) => {
      fireEvent.click(screen.getByRole("button", { name: "More" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Tab sets…" }));
      const manager = await screen.findByRole("dialog", { name: "Tab sets" });
      fireEvent.click(within(manager).getByRole("button", { name: `Open the tab set “${name}”` }));
      await settle();
      await settle(1700);
    };
    await open("/src/app");
    // Another folder still resumes.
    await open("/src/web");
    expect(ran()).toEqual([["claude --resume c2"], [], ["claude --resume w1"]]);
  });
});
