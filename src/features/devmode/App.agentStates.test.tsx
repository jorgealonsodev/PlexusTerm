// @vitest-environment jsdom
import { useEffect, useRef } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";
import { DEFAULT_SETTINGS } from "../settings/settings";
import type { AttentionNotice } from "../terminal/attention";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
const system = vi.hoisted(() => ({ showSystemNotification: vi.fn(async () => {}) }));
vi.mock("../notifications/systemNotification", () => system);

interface StubProps {
  target: { type: string; cwd?: string };
  onSession?: (id: number | null) => void;
  onCwd?: (path: string) => void;
  onTitle: (title: string) => void;
  onPrompt?: (mark: boolean) => void;
  onCommand?: (command: string, prompt: string) => void;
  onOutputQuiet?: (row: string) => void;
  onActivity?: (busy: boolean) => void;
  onAttention?: (notice: AttentionNotice) => void;
  onScreen?: (screen: string) => void;
}

/** The props of every terminal, in the order they opened, as last rendered. */
const stub = vi.hoisted(() => ({ all: [] as StubProps[] }));
const sounds = vi.hoisted(() => ({ playAgentSound: vi.fn() }));
vi.mock("../notifications/agentSounds", () => sounds);
/** Stands in for xterm: a local shell (pty 5) whose callbacks the tests call. */
vi.mock("../terminal/TerminalView", () => ({
  TerminalView: function StubTerminal(props: StubProps) {
    const index = useRef(-1);
    if (index.current < 0) index.current = stub.all.push(props) - 1;
    else stub.all[index.current] = props;
    useEffect(() => {
      props.onSession?.(5);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="terminal" />;
  },
}));

let windowFocused = true;
const withBackend = (settings: object = {}) =>
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, ...settings });
    if (cmd === "pty_cwd") return "/home/me/repo";
    if (cmd === "local_home") return "/home/me";
    if (cmd === "git_branch") return "main";
    if (cmd === "local_list" || cmd === "git_status") return [];
    if (cmd === "project_colors_get") return { tabColor: null, toolbarColor: null };
    return null;
  });

beforeEach(() => {
  windowFocused = true;
  stub.all = [];
  vi.spyOn(document, "hasFocus").mockImplementation(() => windowFocused);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
  sounds.playAgentSound.mockClear();
});

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const renderApp = async (settings: object = {}) => {
  withBackend(settings);
  render(<App />);
  await screen.findByTestId("terminal");
  await settle();
};
const tabBar = () => document.querySelector<HTMLElement>(".tabbar")!;
const tabs = () => within(tabBar()).getAllByRole("tab");
const term = (n = 0) => stub.all[n];
const run = async (command: string, n = 0) => {
  act(() => term(n).onCommand?.(command, "me@box:~/repo$ "));
  await settle();
};
const showScreen = async (text: string, n = 0) => {
  act(() => term(n).onScreen?.(text));
  await settle();
};
const blur = () => {
  windowFocused = false;
  act(() => void window.dispatchEvent(new Event("blur")));
};
const focusWindow = () => {
  windowFocused = true;
  act(() => void window.dispatchEvent(new Event("focus")));
};
const key = (init: KeyboardEventInit) => act(() => void fireEvent.keyDown(window, init));
const ASK = "Bash command\n  rm -rf build\nDo you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel";

describe("agent states in DEV mode (S2)", () => {
  it("reads only a DEV tab running an AI CLI, and shows when it waits for you", async () => {
    await renderApp();
    expect(term().onScreen).toBeUndefined();
    await run("claude");
    await showScreen(ASK);
    expect(within(tabs()[0]).getByRole("img", { name: "Waiting for you" })).toBeTruthy();
    await showScreen("> \n");
    expect(within(tabs()[0]).queryByRole("img", { name: "Waiting for you" })).toBeNull();
  });

  it("marks an agent that finished out of sight until it is looked at, with sounds when they are on (S11)", async () => {
    await renderApp({ agentSounds: true });
    await run("claude");
    blur();
    act(() => term().onActivity?.(true));
    await settle();
    expect(within(tabs()[0]).getByRole("img", { name: "Working" })).toBeTruthy();
    act(() => term().onActivity?.(false));
    await settle();
    expect(within(tabs()[0]).getByRole("img", { name: "Finished, not seen yet" })).toBeTruthy();
    expect(sounds.playAgentSound).toHaveBeenCalledWith("done");
    await showScreen(ASK);
    expect(sounds.playAgentSound).toHaveBeenLastCalledWith("blocked");
    await showScreen("> \n");
    focusWindow();
    await settle();
    expect(within(tabs()[0]).queryByRole("img", { name: "Finished, not seen yet" })).toBeNull();
  });

  it("plays no sound with the setting off, its default", async () => {
    await renderApp();
    await run("claude");
    blur();
    act(() => term().onActivity?.(true));
    act(() => term().onActivity?.(false));
    await showScreen(ASK);
    expect(sounds.playAgentSound).not.toHaveBeenCalled();
  });
});

describe("going to the agents that need you (S3, S12)", () => {
  const twoAgents = async () => {
    await renderApp();
    await run("claude");
    fireEvent.click(within(tabBar()).getByRole("button", { name: "New local terminal" }));
    await settle();
    await run("codex", 1);
    expect(tabs()[1].getAttribute("aria-selected")).toBe("true");
  };

  it("jumps to the blocked agent with Ctrl+Shift+J, and says so when none waits", async () => {
    await twoAgents();
    key({ key: "J", ctrlKey: true, shiftKey: true });
    await settle();
    expect(screen.getByText("No agent needs you now.")).toBeTruthy();
    await showScreen(ASK, 0);
    key({ key: "J", ctrlKey: true, shiftKey: true });
    await settle();
    expect(tabs()[0].getAttribute("aria-selected")).toBe("true");
  });

  it("lists every agent with its state, most urgent first, filtered by what is typed", async () => {
    await twoAgents();
    await showScreen(ASK, 0);
    fireEvent.keyDown(window, { key: "P", ctrlKey: true, shiftKey: true });
    await settle();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "List agents" } });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    await settle();
    const list = screen.getByRole("dialog", { name: "Agents" });
    const rows = within(list).getAllByRole("option");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("Waiting for you");
    expect(rows[0].textContent).toContain("Claude Code");
    expect(rows[1].textContent).toContain("Idle");
    fireEvent.change(within(list).getByRole("combobox"), { target: { value: "waiting" } });
    expect(within(list).getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(within(list).getByRole("combobox"), { key: "Enter" });
    await settle();
    expect(tabs()[0].getAttribute("aria-selected")).toBe("true");
  });
});
