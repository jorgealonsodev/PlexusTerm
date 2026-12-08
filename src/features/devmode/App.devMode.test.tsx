// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke, type InvokeArgs } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import App from "../../App";
import { DEFAULT_SETTINGS } from "../settings/settings";
import type { AttentionNotice } from "../terminal/attention";
// @ts-expect-error type error without @types/node package
import { readFileSync } from "node:fs";
// @ts-expect-error type error without @types/node package
import process from "node:process";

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
}

/** The props of the (only) terminal, as last rendered. */
const stub = vi.hoisted(() => ({ props: null as unknown as StubProps }));
/** Stands in for xterm: a local shell (pty 5) whose callbacks the tests call. */
vi.mock("../terminal/TerminalView", () => ({
  TerminalView: function StubTerminal(props: StubProps) {
    stub.props = props;
    useEffect(() => {
      props.onSession?.(5);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="terminal" />;
  },
}));

const entry = (path: string, kind = "file") => ({
  name: path.split("/").pop(),
  path,
  kind,
  size: 1,
  modified: null,
  permissions: null,
  uid: null,
  gid: null,
  user: null,
  group: null,
});

const folders: Record<string, ReturnType<typeof entry>[]> = {
  "/home/me/repo": [entry("/home/me/repo/.git", "dir"), entry("/home/me/repo/src", "dir")],
  "/home/me/repo/src": [entry("/home/me/repo/src/main.ts")],
  "/home/me": [entry("/home/me/repo", "dir")],
  "/tmp": [entry("/tmp/scratch.txt")],
};

let windowFocused = true;
/** `.plexusterm` colours by project folder. */
const projectColors: Record<string, { tabColor: string | null; toolbarColor: string | null }> = {};
const withBackend = (settings: object = {}) =>
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    const path = (args as { path?: string } | undefined)?.path;
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, ...settings });
    if (cmd === "pty_cwd") return "/home/me/repo/src";
    if (cmd === "local_home") return "/home/me";
    if (cmd === "local_list") return folders[path!] ?? [];
    if (cmd === "git_branch_status") return { branch: "main", tracking: null };
    if (cmd === "git_status") return [];
    if (cmd === "project_colors_get") return projectColors[(args as { folder: string }).folder] ?? { tabColor: null, toolbarColor: null };
    return null;
  });

beforeEach(() => {
  windowFocused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => windowFocused);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
  system.showSystemNotification.mockClear();
});

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
const renderApp = async (settings: object = {}) => {
  withBackend(settings);
  render(<App />);
  await screen.findByTestId("terminal");
  await settle();
};
const devButton = () => screen.getByRole("button", { name: /DEV mode/ });
const devOn = () => devButton().getAttribute("aria-pressed") === "true";
const tabBar = () => document.querySelector<HTMLElement>(".tabbar")!;
const run = async (command: string, prompt = "me@box:~/repo/src$ ") => {
  act(() => stub.props.onCommand?.(command, prompt));
  await settle();
};
const listed = (path: string) =>
  vi.mocked(invoke).mock.calls.some(([cmd, args]) => cmd === "local_list" && (args as { path: string }).path === path);

describe("DEV mode (S10, S13)", () => {
  it("leaves the interface as before while no tab is in DEV mode", async () => {
    await renderApp();
    expect(devOn()).toBe(false);
    // The bar under the terminal is there for the DEV button at its right end, without a branch.
    const footer = devButton().closest(".pane-footer")!;
    expect(footer).not.toBeNull();
    expect(footer.lastElementChild).toBe(devButton());
    expect(devButton().getAttribute("aria-label")).toBe("DEV mode: off");
    expect(devButton().classList.contains("pane-footer__dev--on")).toBe(false);
    expect(screen.queryByTitle(/^Git branch: main/)).toBeNull();
    expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === "git_branch_status")).toBe(false);
    // Tabs on top, no DEV mark, flat file lists.
    expect(tabBar().classList.contains("tabbar--column")).toBe(false);
    expect(document.querySelector(".main--dev")).toBeNull();
    expect(within(tabBar()).queryByLabelText("DEV mode")).toBeNull();
    expect(await screen.findByText("main.ts")).toBeTruthy();
    expect(document.querySelector("[role=tree]")).toBeNull();
  });

  it("shows only the DEV option, without the bar, under a terminal with another one below it", async () => {
    await renderApp();
    const footers = () =>
      [...document.querySelectorAll<HTMLElement>(".tab-panes:not([hidden]) .pane[data-pane-id]")].map((pane) => {
        const footer = pane.querySelector(".pane-footer");
        return footer && { bare: footer.classList.contains("pane-footer--bare"), dev: footer.querySelector(".pane-footer__dev") !== null };
      });
    fireEvent.click(screen.getByRole("button", { name: "Split right" }));
    await settle();
    expect(footers()).toEqual([
      { bare: false, dev: true },
      { bare: false, dev: true },
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Split down" }));
    await settle();
    // The focused (right) pane was split: its top half has a terminal below it.
    expect(footers()).toEqual([
      { bare: false, dev: true },
      { bare: true, dev: true },
      { bare: false, dev: true },
    ]);
    const css = readFileSync(`${process.cwd()}/src/App.css`, "utf8") as string;
    expect(css).toMatch(/\.pane-footer--bare\s*\{[^}]*border-top:\s*none[^}]*background:\s*none/);
  });

  it("turned on in one pane of a split tab, shows only that terminal until it is turned off", async () => {
    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Split right" }));
    await settle();
    const panes = () => [...document.querySelectorAll<HTMLElement>(".tab-panes:not([hidden]) .pane[data-pane-id]")];
    const [left, right] = panes();
    const shown = () => panes().filter((p) => !p.hidden);
    fireEvent.mouseDown(right);
    fireEvent.click(within(right).getByRole("button", { name: /DEV mode/ }));
    await settle();
    expect(shown()).toEqual([right]);
    expect(left.isConnected).toBe(true);
    fireEvent.click(within(right).getByRole("button", { name: /DEV mode/ }));
    await settle();
    expect(shown()).toEqual([left, right]);
  });

  it("lists the hidden terminals in the column and shows the one clicked", async () => {
    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Split right" }));
    await settle();
    const panes = () => [...document.querySelectorAll<HTMLElement>(".tab-panes:not([hidden]) .pane[data-pane-id]")];
    const [left, right] = panes();
    const shown = () => panes().filter((p) => !p.hidden);
    fireEvent.mouseDown(right);
    fireEvent.click(within(right).getByRole("button", { name: /DEV mode/ }));
    await settle();
    // One row per terminal, no extra row for the tab.
    const rows = () => [...tabBar().querySelectorAll<HTMLElement>(".tab--row")];
    const names = () => rows().map((r) => r.querySelector(".tab__title")?.textContent);
    const marked = () => rows().map((r) => r.classList.contains("tab--active"));
    expect(names()).toEqual(["Terminal 1", "Terminal 2"]);
    expect(marked()).toEqual([false, true]);
    fireEvent.mouseDown(rows()[0], { button: 0 });
    await settle();
    expect(shown()).toEqual([left]);
    expect(marked()).toEqual([true, false]);
    expect(right.isConnected).toBe(true);
  });

  it("keeps the whole bar under the terminal on screen when DEV mode hides the one below it", async () => {
    await renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Split down" }));
    await settle();
    const [top] = [...document.querySelectorAll<HTMLElement>(".tab-panes:not([hidden]) .pane[data-pane-id]")];
    expect(top.querySelector(".pane-footer")!.classList.contains("pane-footer--bare")).toBe(true);
    fireEvent.mouseDown(top);
    fireEvent.click(within(top).getByRole("button", { name: /DEV mode/ }));
    await settle();
    expect(top.querySelector(".pane-footer")!.classList.contains("pane-footer--bare")).toBe(false);
  });

  it("turns on for each listed CLI and not for other commands", async () => {
    await renderApp();
    for (const command of ["claude-foo", "echo claude", "ls -la"]) {
      await run(command);
      expect(devOn(), command).toBe(false);
    }
    for (const cli of ["claude", "codex", "agy", "opencode", "pi", "gentle-shell"]) {
      await run(cli);
      expect(devOn(), cli).toBe(true);
      act(() => stub.props.onPrompt?.(true));
      await settle();
      expect(devOn(), cli).toBe(false);
    }
  });

  it("follows the commands listed in Settings", async () => {
    await renderApp({ devCommands: ["aider"] });
    await run("claude");
    expect(devOn()).toBe(false);
    await run("aider --model x");
    expect(devOn()).toBe(true);
  });

  it("turns on from a CLI's terminal title when the command was not seen", async () => {
    await renderApp();
    act(() => stub.props.onTitle("✳ Claude Code"));
    await settle();
    expect(devOn()).toBe(true);
  });

  it("turns on by title only when a CLI's title appears, so turning it off by hand sticks", async () => {
    await renderApp();
    act(() => stub.props.onTitle("✳ Claude Code"));
    await settle();
    fireEvent.click(devButton());
    await settle();
    expect(devOn()).toBe(false);
    // Claude Code keeps retitling its terminal while it works.
    act(() => stub.props.onTitle("⠂ Claude Code"));
    act(() => stub.props.onTitle("✳ Claude Code"));
    await settle();
    expect(devOn()).toBe(false);
    // Back at the shell, a later start of the CLI turns it on again.
    act(() => stub.props.onTitle("me@box: ~/repo"));
    act(() => stub.props.onTitle("✳ Claude Code"));
    await settle();
    expect(devOn()).toBe(true);
  });

  it("shows Claude Code's icon in a DEV mode on by hand when the DEV commands leave claude out", async () => {
    await renderApp({ devCommands: ["codex"] });
    act(() => stub.props.onTitle("✳ Claude Code"));
    await settle();
    expect(devOn()).toBe(false);
    fireEvent.click(devButton());
    await settle();
    act(() => stub.props.onTitle("✳ Fix the build"));
    act(() => stub.props.onTitle("✳ Claude Code"));
    await settle();
    expect(within(tabBar()).getByRole("tab").querySelector(".cli-icon--claude")).not.toBeNull();
  });

  it("shows the icon of a CLI started before DEV mode was turned on by hand, after it retitled", async () => {
    await renderApp({ devCommands: ["codex"] });
    await run("claude");
    act(() => stub.props.onTitle("✳ Claude Code"));
    act(() => stub.props.onTitle("⠂ Fix the build"));
    await settle();
    expect(devOn()).toBe(false);
    fireEvent.click(devButton());
    await settle();
    expect(within(tabBar()).getByRole("tab").querySelector(".cli-icon--claude")).not.toBeNull();
  });

  it("knows no CLI when DEV mode is turned on after the CLI ended", async () => {
    await renderApp({ devCommands: ["codex"] });
    await run("claude");
    act(() => stub.props.onTitle("✳ Claude Code"));
    act(() => stub.props.onTitle("me@box: ~/repo"));
    await settle();
    fireEvent.click(devButton());
    await settle();
    expect(devOn()).toBe(true);
    expect(within(tabBar()).getByRole("tab").querySelector(".cli-icon--claude")).toBeNull();
  });

  it("shows the DEV look while on: tab mark, right column with the CLI's icon, branch and VS Code-style lists", async () => {
    await renderApp();
    await run("claude");
    expect(within(tabBar()).getByRole("img", { name: "DEV mode" }).querySelector("svg")).not.toBeNull();
    expect(tabBar().classList.contains("tabbar--column")).toBe(true);
    expect(document.querySelector(".main--dev")).not.toBeNull();
    const row = within(tabBar()).getByRole("tab");
    expect(row.querySelector(".cli-icon--claude")).not.toBeNull();
    await waitFor(() => expect(row.querySelector(".tab__folder")?.textContent).toBe("src"));
    expect(within(row).getByRole("button", { name: /^Close/ })).toBeTruthy();
    const branch = await screen.findByTitle("Git branch: main. Click to switch to another branch");
    expect(branch.closest(".pane-footer")).not.toBeNull();
    await waitFor(() => expect(document.querySelector("[role=tree]")).not.toBeNull());
  });

  it("keeps the tabs in the bar at the top when Settings choose it, without the column's button", async () => {
    await renderApp({ devTabsLayout: "bar" });
    await run("claude");
    expect(devOn()).toBe(true);
    expect(within(tabBar()).getByRole("img", { name: "DEV mode" })).toBeTruthy();
    expect(tabBar().classList.contains("tabbar--column")).toBe(false);
    expect(document.querySelector(".main--dev")).toBeNull();
    expect(screen.queryByRole("button", { name: /DEV tab column/ })).toBeNull();
    await waitFor(() => expect(document.querySelector("[role=tree]")).not.toBeNull());
  });

  describe("going from a DEV tab to a tab without DEV mode, as Settings choose", () => {
    /** Two tabs, the second in DEV mode by hand; then the first one is clicked. */
    const leaveDevTab = async (devOtherTab?: string) => {
      await renderApp(devOtherTab ? { devOtherTab } : {});
      fireEvent.click(within(tabBar()).getByRole("button", { name: "New local terminal" }));
      await settle();
      fireEvent.click(devButton());
      await settle();
      expect(tabBar().classList.contains("tabbar--column")).toBe(true);
      fireEvent.mouseDown(within(tabBar()).getAllByRole("tab")[0], { button: 0 });
      await settle();
      expect(within(tabBar()).getAllByRole("tab")[0].getAttribute("aria-selected")).toBe("true");
    };

    it("goes back to the usual look by default", async () => {
      await leaveDevTab();
      expect(devOn()).toBe(false);
      expect(tabBar().classList.contains("tabbar--column")).toBe(false);
      expect(document.querySelector(".main--dev")).toBeNull();
    });

    it("keeps the DEV look while a DEV tab is open, without turning DEV mode on there", async () => {
      await leaveDevTab("keep");
      expect(devOn()).toBe(false);
      expect(tabBar().classList.contains("tabbar--column")).toBe(true);
      expect(document.querySelector(".main--dev")).not.toBeNull();
      expect(within(within(tabBar()).getAllByRole("tab")[0]).queryByLabelText("DEV mode")).toBeNull();
      // Once no tab is in DEV mode, the usual look comes back.
      fireEvent.mouseDown(within(tabBar()).getAllByRole("tab")[1], { button: 0 });
      await settle();
      fireEvent.click(devButton());
      await settle();
      expect(tabBar().classList.contains("tabbar--column")).toBe(false);
    });

    it("turns DEV mode on in the tab gone to", async () => {
      await leaveDevTab("activate");
      expect(devOn()).toBe(true);
      expect(tabBar().classList.contains("tabbar--column")).toBe(true);
      expect(within(within(tabBar()).getAllByRole("tab")[0]).getByLabelText("DEV mode")).toBeTruthy();
    });

    it("turns DEV mode on only when coming from a DEV tab", async () => {
      await renderApp({ devOtherTab: "activate" });
      fireEvent.click(within(tabBar()).getByRole("button", { name: "New local terminal" }));
      await settle();
      fireEvent.mouseDown(within(tabBar()).getAllByRole("tab")[0], { button: 0 });
      await settle();
      expect(devOn()).toBe(false);
    });
  });

  it("shows a branch switched in another app while the shell waits at its prompt (no CLI running)", async () => {
    await renderApp();
    fireEvent.click(devButton());
    await settle();
    expect(devOn()).toBe(true);
    await screen.findByTitle(/^Git branch: main\./);
    const reads = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) =>
      cmd === "git_branch_status" ? { branch: "master", tracking: null } : cmd === "pty_program_cwd" ? "/home/me/repo/src" : reads(cmd, args as never),
    );
    // No prompt and no focus event: the local terminal is read again on its own.
    await screen.findByTitle(/^Git branch: master\./, undefined, { timeout: 4000 });
  });

  it("turns off when the shell's prompt comes back, not on quiet output inside the CLI", async () => {
    await renderApp();
    await run("claude");
    // Quiet output inside the CLI is not the shell's prompt.
    act(() => stub.props.onPrompt?.(false));
    act(() => stub.props.onOutputQuiet?.("│ > "));
    await settle();
    expect(devOn()).toBe(true);
    act(() => stub.props.onOutputQuiet?.("me@box:~/repo/src$ "));
    await settle();
    expect(devOn()).toBe(false);
    expect(stub.props.onOutputQuiet).toBeUndefined();
    expect(tabBar().classList.contains("tabbar--column")).toBe(false);
    expect(screen.queryByTitle(/^Git branch: main/)).toBeNull();
    expect(document.querySelector("[role=tree]")).toBeNull();
  });

  it("is turned on and off with the button, and a hand-made DEV mode survives the prompt", async () => {
    await renderApp();
    fireEvent.click(devButton());
    await settle();
    expect(devOn()).toBe(true);
    expect(devButton().getAttribute("aria-label")).toBe("DEV mode: on");
    expect(devButton().classList.contains("pane-footer__dev--on")).toBe(true);
    // Still the last item of the bar, now after the branch.
    expect(devButton().closest(".pane-footer")!.lastElementChild).toBe(devButton());
    await run("claude");
    act(() => stub.props.onPrompt?.(true));
    await settle();
    expect(devOn()).toBe(true);
    fireEvent.click(devButton());
    await settle();
    expect(devOn()).toBe(false);
  });

  it("shows the CLI's icon in the column once a CLI starts in a DEV tab turned on by hand", async () => {
    await renderApp();
    fireEvent.click(devButton());
    await settle();
    await run("claude");
    act(() => stub.props.onTitle("✳ Claude Code"));
    await settle();
    const row = within(tabBar()).getAllByRole("tab")[0];
    expect(row.querySelector(".cli-icon--claude")).not.toBeNull();
  });

  it("learns the running CLI again when DEV mode is turned back on by hand while the CLI runs", async () => {
    await renderApp();
    await run("claude");
    act(() => stub.props.onTitle("✳ Claude Code"));
    await settle();
    fireEvent.click(devButton());
    await settle();
    expect(devOn()).toBe(false);
    fireEvent.click(devButton());
    await settle();
    // The CLI keeps the title it had: the row shows its icon at once.
    const row = within(tabBar()).getAllByRole("tab")[0];
    expect(row.querySelector(".cli-icon--claude")).not.toBeNull();
  });

  it("opens the column's new terminal in DEV mode, in the terminal's folder; the + on top still opens a plain one", async () => {
    await renderApp({ localCwd: "/srv/default" });
    fireEvent.click(within(tabBar()).getByRole("button", { name: "New local terminal" }));
    await settle();
    expect(within(tabBar()).getAllByRole("tab")).toHaveLength(2);
    expect(stub.props.target.cwd).toBe("/srv/default");
    expect(devOn()).toBe(false);
    expect(tabBar().classList.contains("tabbar--column")).toBe(false);

    fireEvent.click(devButton());
    await settle();
    // The terminal has moved since DEV mode turned on: the new one starts where it is now.
    act(() => stub.props.onCwd?.("/home/me/repo"));
    fireEvent.click(within(tabBar()).getByRole("button", { name: "New local terminal" }));
    await settle();
    const tabs = within(tabBar()).getAllByRole("tab");
    expect(tabs).toHaveLength(3);
    expect(tabs[2].getAttribute("aria-selected")).toBe("true");
    expect(devOn()).toBe(true);
    expect(tabBar().classList.contains("tabbar--column")).toBe(true);
    expect(within(tabs[2]).getByLabelText("DEV mode")).toBeTruthy();
    expect(stub.props.target.cwd).toBe("/home/me/repo");
  });

  it("opens the + terminal where Settings say: the active terminal's folder out of DEV mode, the starting folder in it", async () => {
    await renderApp({ localCwd: "/srv/default", newTerminalFolder: "terminal", devNewTerminalFolder: "start" });
    act(() => stub.props.onCwd?.("/home/me/repo"));
    fireEvent.click(within(tabBar()).getByRole("button", { name: "New local terminal" }));
    await settle();
    expect(within(tabBar()).getAllByRole("tab")).toHaveLength(2);
    expect(stub.props.target.cwd).toBe("/home/me/repo");
    expect(devOn()).toBe(false);

    fireEvent.click(devButton());
    await settle();
    act(() => stub.props.onCwd?.("/home/me/repo"));
    fireEvent.click(within(tabBar()).getByRole("button", { name: "New local terminal" }));
    await settle();
    expect(within(tabBar()).getAllByRole("tab")).toHaveLength(3);
    expect(stub.props.target.cwd).toBe("/srv/default");
    expect(devOn()).toBe(true);
  });

  it("offers on right-click of + a new terminal in the Settings starting folder, besides the plain one", async () => {
    await renderApp({ localCwd: "/srv/default", newTerminalFolder: "terminal", devNewTerminalFolder: "terminal" });
    const plus = () => within(tabBar()).getByRole("button", { name: "New local terminal" });
    act(() => stub.props.onCwd?.("/home/me/repo"));
    fireEvent.contextMenu(plus(), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "New terminal" }));
    await settle();
    expect(within(tabBar()).getAllByRole("tab")).toHaveLength(2);
    expect(stub.props.target.cwd).toBe("/home/me/repo");

    act(() => stub.props.onCwd?.("/home/me/repo"));
    fireEvent.contextMenu(plus(), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "New terminal in starting folder" }));
    await settle();
    expect(within(tabBar()).getAllByRole("tab")).toHaveLength(3);
    expect(stub.props.target.cwd).toBe("/srv/default");
    expect(devOn()).toBe(false);

    // In DEV mode the starting-folder terminal stays a DEV tab.
    fireEvent.click(devButton());
    await settle();
    act(() => stub.props.onCwd?.("/home/me/repo"));
    fireEvent.contextMenu(plus(), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "New terminal in starting folder" }));
    await settle();
    const tabs = within(tabBar()).getAllByRole("tab");
    expect(tabs).toHaveLength(4);
    expect(stub.props.target.cwd).toBe("/srv/default");
    expect(within(tabs[3]).getByLabelText("DEV mode")).toBeTruthy();
  });

  it("marks a tab as working while its CLI prints, and only while a CLI runs there", async () => {
    await renderApp();
    const working = () => within(tabBar()).queryByRole("img", { name: "Working" });
    act(() => stub.props.onActivity?.(true));
    await settle();
    expect(working()).toBeNull();
    act(() => stub.props.onActivity?.(false));
    await run("claude");
    act(() => stub.props.onActivity?.(true));
    await settle();
    expect(working()).not.toBeNull();
    expect(working()!.closest(".tab--row")).not.toBeNull();
    act(() => stub.props.onActivity?.(false));
    await settle();
    expect(working()).toBeNull();
  });

  it("duplicates a DEV tab into a new DEV tab, and a plain tab into a plain one", async () => {
    await renderApp();
    const duplicate = (index: number) => {
      fireEvent.contextMenu(within(tabBar()).getAllByRole("tab")[index], { clientX: 1, clientY: 1 });
      fireEvent.click(screen.getByText("Duplicate tab"));
    };
    duplicate(0);
    await settle();
    expect(within(tabBar()).getAllByRole("tab")).toHaveLength(2);
    expect(devOn()).toBe(false);

    fireEvent.click(devButton());
    await settle();
    duplicate(1);
    await settle();
    const tabs = within(tabBar()).getAllByRole("tab");
    expect(tabs).toHaveLength(3);
    expect(tabs[2].getAttribute("aria-selected")).toBe("true");
    expect(devOn()).toBe(true);
    expect(within(tabs[2]).getByLabelText("DEV mode")).toBeTruthy();
  });

  it("keeps the folders added to a DEV tab's workspace with that tab", async () => {
    await renderApp();
    await run("claude");
    vi.mocked(open).mockResolvedValueOnce("/tmp");
    fireEvent.click(await screen.findByRole("button", { name: "Add folder" }));
    const added = await screen.findByRole("group", { name: "tmp" });
    expect(await within(added).findByText("scratch.txt")).toBeTruthy();
    // Another tab has its own (empty) workspace; back on the first one, the folder is still there.
    fireEvent.click(within(tabBar()).getByRole("button", { name: "New local terminal" }));
    await settle();
    expect(screen.queryByRole("group", { name: "tmp" })).toBeNull();
    fireEvent.mouseDown(within(tabBar()).getAllByRole("tab")[0], { button: 0 });
    expect(await screen.findByRole("group", { name: "tmp" })).toBeTruthy();
  });

  it("keeps the Explorer on its workspace while Pin Explorer view is on, when another terminal opens", async () => {
    await renderApp();
    await run("claude");
    vi.mocked(open).mockResolvedValueOnce("/tmp");
    fireEvent.click(await screen.findByRole("button", { name: "Add folder" }));
    expect(await screen.findByRole("group", { name: "tmp" })).toBeTruthy();
    const pin = screen.getByRole("checkbox", { name: "Pin Explorer view" }) as HTMLInputElement;
    expect(pin.checked).toBe(false);
    fireEvent.click(pin);
    fireEvent.click(within(tabBar()).getByRole("button", { name: "New local terminal" }));
    await settle();
    expect(within(tabBar()).getAllByRole("tab")[1].getAttribute("aria-selected")).toBe("true");
    // The new terminal is active, the Explorer still shows the pinned tab's workspace.
    expect(screen.getByRole("group", { name: "tmp" })).toBeTruthy();
    expect((screen.getByRole("checkbox", { name: "Pin Explorer view" }) as HTMLInputElement).checked).toBe(true);
    // Unpinned, it shows the active tab again.
    fireEvent.click(screen.getByRole("checkbox", { name: "Pin Explorer view" }));
    await settle();
    expect(screen.queryByRole("group", { name: "tmp" })).toBeNull();
  });

  it("shows the active tab's Explorer again once the pinned tab is closed", async () => {
    await renderApp();
    await run("claude");
    vi.mocked(open).mockResolvedValueOnce("/tmp");
    fireEvent.click(await screen.findByRole("button", { name: "Add folder" }));
    await screen.findByRole("group", { name: "tmp" });
    fireEvent.click(screen.getByRole("checkbox", { name: "Pin Explorer view" }));
    fireEvent.click(within(tabBar()).getByRole("button", { name: "New local terminal" }));
    await settle();
    fireEvent.click(within(within(tabBar()).getAllByRole("tab")[0]).getByRole("button", { name: /Close/ }));
    await settle();
    expect(screen.queryByRole("group", { name: "tmp" })).toBeNull();
  });

  it("opens a folder in a new DEV terminal with Open in Integrated Terminal while in DEV mode", async () => {
    await renderApp();
    fireEvent.click(devButton());
    await settle();
    act(() => stub.props.onCwd?.("/home/me"));
    fireEvent.contextMenu(await screen.findByText("repo"), { clientX: 1, clientY: 1 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in Integrated Terminal" }));
    await settle();
    const tabs = within(tabBar()).getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(stub.props.target.cwd).toBe("/home/me/repo");
    expect(devOn()).toBe(true);
  });

  it("remembers the folders DEV mode was used in and opens one in a new DEV terminal from the Explorer", async () => {
    localStorage.clear();
    await renderApp();
    await run("claude");
    expect(JSON.parse(localStorage.getItem("plexusterm.recentDevFolders")!)).toEqual(["/home/me/repo/src"]);
    cleanup();
    // After a restart the list is still there.
    await renderApp();
    fireEvent.click(devButton());
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Open recent" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "/home/me/repo/src" }));
    await settle();
    const tabs = within(tabBar()).getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(stub.props.target.cwd).toBe("/home/me/repo/src");
    expect(devOn()).toBe(true);
    localStorage.clear();
  });

  it("names the terminal's folder first in the bar under it, before the branch, only in DEV mode and while Settings allow it", async () => {
    await renderApp();
    act(() => stub.props.onCwd?.("/home/me/repo/src"));
    await settle();
    const folder = () => document.querySelector(".pane-footer__folder");
    expect(folder()).toBeNull();
    await run("claude");
    expect(folder()?.textContent).toBe("src");
    expect(folder()?.getAttribute("title")).toBe("/home/me/repo/src");
    // With its icon, at the start of the bar, as the Explorer shows its folder and branch.
    expect(folder()?.querySelector("svg")).not.toBeNull();
    expect(folder()?.parentElement?.firstElementChild).toBe(folder());
    cleanup();
    await renderApp({ devFolderInFooter: false });
    await run("claude");
    expect(folder()).toBeNull();
  });

  it("keeps only as many recent folders as Settings ask", async () => {
    localStorage.setItem("plexusterm.recentDevFolders", JSON.stringify(["/home/me/repo", "/tmp"]));
    await renderApp({ recentFolderLimit: 1 });
    fireEvent.click(devButton());
    await settle();
    expect(JSON.parse(localStorage.getItem("plexusterm.recentDevFolders")!)).toEqual(["/home/me/repo/src"]);
    fireEvent.click(screen.getByRole("button", { name: "Open recent" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["/home/me/repo/src"]);
    localStorage.clear();
  });

  it("folds the DEV tab column to its icons from the button next to Settings, shown only in DEV mode", async () => {
    await renderApp();
    expect(screen.queryByRole("button", { name: "Hide DEV tab column" })).toBeNull();
    fireEvent.click(devButton());
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Hide DEV tab column" }));
    await settle();
    expect(tabBar().classList.contains("tabbar--collapsed")).toBe(true);
    const saved = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "settings_save");
    expect(JSON.parse((saved[saved.length - 1][1] as { contents: string }).contents).devColumnCollapsed).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Show DEV tab column" }));
    await settle();
    expect(tabBar().classList.contains("tabbar--collapsed")).toBe(false);
  });

  it("hides the folded DEV tab column completely when Settings ask, and opens folded as saved", async () => {
    await renderApp({ devColumnCollapsed: true, devColumnHideWhenCollapsed: true });
    fireEvent.click(devButton());
    await settle();
    expect(document.querySelector(".tabbar")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show DEV tab column" }));
    await settle();
    expect(tabBar().classList.contains("tabbar--column")).toBe(true);
  });

  it("opens a workspace file in a new DEV tab: the terminal in its first folder, the others added", async () => {
    await renderApp();
    await run("claude");
    const backend = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) =>
      cmd === "local_read_text"
        ? { path: "/home/me/app.code-workspace", content: '{ "folders": [{ "path": "repo" }, { "path": "/tmp" }] }', truncated: false }
        : backend(cmd, args as Parameters<typeof backend>[1]),
    );
    vi.mocked(open).mockResolvedValueOnce("/home/me/app.code-workspace");
    localStorage.clear();
    fireEvent.click(await screen.findByRole("button", { name: "Open workspace" }));
    await settle();
    expect(JSON.parse(localStorage.getItem("plexusterm.recentDevWorkspaces")!)).toEqual(["/home/me/app.code-workspace"]);
    const tabs = within(tabBar()).getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(stub.props.target.cwd).toBe("/home/me/repo");
    expect(devOn()).toBe(true);
    expect(await screen.findByRole("group", { name: "tmp" })).toBeTruthy();
  });

  /** The backend with a workspace file to read, and the one PlexusTerm was launched with. */
  const withWorkspaceFile = (launchedWith: string | null) => {
    const backend = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "launch_workspace_take") return launchedWith;
      if (cmd === "local_read_text" && (args as { path: string }).path === "/home/me/app.code-workspace")
        return { content: '{ "folders": [{ "path": "repo" }, { "path": "/tmp" }] }' };
      return backend(cmd, args as Parameters<typeof backend>[1]);
    });
  };

  it("starts in DEV mode with the workspace file PlexusTerm was opened with, instead of the usual terminal", async () => {
    localStorage.clear();
    withBackend();
    withWorkspaceFile("/home/me/app.code-workspace");
    render(<App />);
    await screen.findByTestId("terminal");
    await settle();
    expect(within(tabBar()).getAllByRole("tab")).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem("plexusterm.recentDevWorkspaces")!)).toEqual(["/home/me/app.code-workspace"]);
    expect(stub.props.target.cwd).toBe("/home/me/repo");
    expect(devOn()).toBe(true);
    expect(await screen.findByRole("group", { name: "tmp" })).toBeTruthy();
  });

  it("starts with the usual terminal when the workspace file it was opened with lists no folders", async () => {
    withBackend();
    withWorkspaceFile("/home/me/empty.code-workspace");
    render(<App />);
    await screen.findByTestId("terminal");
    await settle();
    expect(within(tabBar()).getAllByRole("tab")).toHaveLength(1);
    expect(stub.props.target.cwd).toBeUndefined();
    expect(devOn()).toBe(false);
  });

  it("starts its terminal in the folder PlexusTerm was opened with (a file manager's action)", async () => {
    withBackend({ localCwd: "/srv/default" });
    const backend = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) =>
      cmd === "launch_folder_take" ? "/home/me/repo" : backend(cmd, args as Parameters<typeof backend>[1]),
    );
    render(<App />);
    await screen.findByTestId("terminal");
    await settle();
    expect(within(tabBar()).getAllByRole("tab")).toHaveLength(1);
    expect(stub.props.target.cwd).toBe("/home/me/repo");
    expect(devOn()).toBe(false);
  });

  it("opens a folder given to a second launch as a new terminal of the running window", async () => {
    await renderApp({ localCwd: "/srv/default" });
    const handler = vi.mocked(listen).mock.calls.find(([event]) => event === "open-folder")?.[1];
    expect(handler).toBeTruthy();
    act(() => handler!({ event: "open-folder", id: 1, payload: "/home/me/repo" }));
    await settle();
    const tabs = within(tabBar()).getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(stub.props.target.cwd).toBe("/home/me/repo");
  });

  it("opens a workspace file given to a second launch as a new DEV tab of the running window", async () => {
    await renderApp();
    withWorkspaceFile(null);
    const handler = vi.mocked(listen).mock.calls.find(([event]) => event === "open-workspace")?.[1];
    expect(handler).toBeTruthy();
    act(() => handler!({ event: "open-workspace", id: 1, payload: "/home/me/app.code-workspace" }));
    await settle();
    const tabs = within(tabBar()).getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(stub.props.target.cwd).toBe("/home/me/repo");
    expect(devOn()).toBe(true);
    expect(await screen.findByRole("group", { name: "tmp" })).toBeTruthy();
  });

  it("lists the workspace files opened last above the recent folders and opens the one chosen again", async () => {
    localStorage.clear();
    await renderApp();
    await run("claude");
    withWorkspaceFile(null);
    const handler = vi.mocked(listen).mock.calls.find(([event]) => event === "open-workspace")?.[1];
    act(() => handler!({ event: "open-workspace", id: 1, payload: "/home/me/app.code-workspace" }));
    await settle();
    expect(JSON.parse(localStorage.getItem("plexusterm.recentDevWorkspaces")!)).toEqual(["/home/me/app.code-workspace"]);
    fireEvent.click(screen.getByRole("button", { name: "Open recent" }));
    const items = screen.getAllByRole("menuitem").map((item) => item.textContent);
    expect(items[0]).toBe("/home/me/app.code-workspace");
    expect(items).toContain("/home/me/repo/src");
    expect(document.querySelectorAll(".context-menu__separator")).toHaveLength(1);
    fireEvent.click(screen.getByRole("menuitem", { name: "/home/me/app.code-workspace" }));
    await settle();
    const tabs = within(tabBar()).getAllByRole("tab");
    expect(tabs).toHaveLength(3);
    expect(tabs[2].getAttribute("aria-selected")).toBe("true");
    expect(stub.props.target.cwd).toBe("/home/me/repo");
    expect(await screen.findByRole("group", { name: "tmp" })).toBeTruthy();
  });

  it("saves a DEV tab's colour in its project's .plexusterm folder, and outside DEV mode nowhere", async () => {
    await renderApp();
    const pick = (name: string) => {
      fireEvent.contextMenu(within(tabBar()).getAllByRole("tab")[0], { clientX: 1, clientY: 1 });
      fireEvent.click(screen.getByRole("menuitem", { name: "Tab colour…" }));
      fireEvent.click(screen.getByRole("menuitem", { name }));
    };
    const saved = () => vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "project_color_set");
    pick("Red");
    await settle();
    expect(saved()).toEqual([]);
    await run("claude");
    pick("Blue");
    await waitFor(() =>
      expect(saved()).toEqual([["project_color_set", { folder: "/home/me/repo/src", kind: "tab", color: "#2e86de" }]]),
    );
    pick("No colour");
    await waitFor(() =>
      expect(saved()[saved().length - 1]).toEqual(["project_color_set", { folder: "/home/me/repo/src", kind: "tab", color: null }]),
    );
  });

  it("gives a tab and the toolbar the colours its project saved when it goes into DEV mode", async () => {
    projectColors["/home/me/repo/src"] = { tabColor: "#16a085", toolbarColor: "#8e44ad" };
    try {
      await renderApp();
      const tab = () => within(tabBar()).getAllByRole("tab")[0];
      const toolbar = () => document.querySelector<HTMLElement>("header.toolbar")!;
      expect(tab().classList.contains("tab--coloured")).toBe(false);
      await run("claude");
      await waitFor(() => expect(tab().style.getPropertyValue("--tab-color")).toBe("#16a085"));
      expect(toolbar().style.getPropertyValue("--toolbar-bg")).toBe("#8e44ad");
      // Back at the shell's prompt DEV mode ends: the window's own toolbar colour (none) is back.
      act(() => stub.props.onPrompt?.(true));
      await settle();
      expect(toolbar().style.getPropertyValue("--toolbar-bg")).toBe("");
    } finally {
      delete projectColors["/home/me/repo/src"];
    }
  });

  it("saves the toolbar colour in the active DEV tab's project, in the same file as the tab's", async () => {
    await renderApp();
    await run("claude");
    fireEvent.contextMenu(document.querySelector("header.toolbar")!, { clientX: 40, clientY: 10 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Purple" }));
    await waitFor(() =>
      expect(vi.mocked(invoke)).toHaveBeenCalledWith("project_color_set", { folder: "/home/me/repo/src", kind: "toolbar", color: "#8e44ad" }),
    );
    expect(document.querySelector<HTMLElement>("header.toolbar")!.style.getPropertyValue("--toolbar-bg")).toBe("#8e44ad");
    // Not the window's own colour: outside the project's tabs the toolbar has none.
    expect(sessionStorage.getItem("plexusterm.toolbarColor")).toBeNull();
  });

  it("is toggled by its shortcut once one is set", async () => {
    await renderApp({ shortcuts: { toggleDevMode: "Ctrl+Shift+Y" } });
    expect(devButton().getAttribute("title")).toContain("Ctrl+Shift+Y");
    act(() => void fireEvent.keyDown(window, { key: "Y", ctrlKey: true, shiftKey: true }));
    await settle();
    expect(devOn()).toBe(true);
    act(() => void fireEvent.keyDown(window, { key: "Y", ctrlKey: true, shiftKey: true }));
    await settle();
    expect(devOn()).toBe(false);
  });

  it("lists the recent folders with its shortcut once one is set, and opens the one chosen", async () => {
    localStorage.clear();
    localStorage.setItem("plexusterm.recentDevFolders", JSON.stringify(["/home/me/repo", "/tmp"]));
    await renderApp({ shortcuts: { recentFolders: "Ctrl+Alt+R" } });
    act(() => void fireEvent.keyDown(window, { key: "r", ctrlKey: true, altKey: true }));
    await settle();
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["/home/me/repo", "/tmp"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "/tmp" }));
    await settle();
    expect(within(tabBar()).getAllByRole("tab")).toHaveLength(2);
    expect(stub.props.target.cwd).toBe("/tmp");
    expect(devOn()).toBe(true);
    localStorage.clear();
  });

  it("folds and opens the DEV tab column with its shortcut once one is set in Settings", async () => {
    await renderApp({ shortcuts: { toggleDevColumn: "Ctrl+Alt+B" } });
    fireEvent.click(devButton());
    await settle();
    expect(screen.getByRole("button", { name: "Hide DEV tab column" }).getAttribute("title")).toBe("Hide DEV tab column (Ctrl+Alt+B)");
    act(() => void fireEvent.keyDown(window, { key: "b", ctrlKey: true, altKey: true }));
    await settle();
    expect(tabBar().classList.contains("tabbar--collapsed")).toBe(true);
    act(() => void fireEvent.keyDown(window, { key: "b", ctrlKey: true, altKey: true }));
    await settle();
    expect(tabBar().classList.contains("tabbar--collapsed")).toBe(false);
  });

  it("opens the Explorer at the folder the tool was opened in and follows the terminal while Follow terminal folder is on", async () => {
    await renderApp();
    await run("claude");
    // Opened in the repository's src folder: the Explorer goes there, not to the repository root.
    await waitFor(() => expect(listed("/home/me/repo/src")).toBe(true));
    expect(await screen.findByText("main.ts")).toBeTruthy();
    expect(listed("/home/me/repo")).toBe(false);
    // The option is there in DEV mode too, on by default: the Explorer goes where the terminal goes.
    const follow = screen.getByRole("checkbox", { name: "Follow terminal folder" }) as HTMLInputElement;
    expect(follow.checked).toBe(true);
    act(() => stub.props.onCwd?.("/tmp"));
    await waitFor(() => expect(listed("/tmp")).toBe(true));
    expect(await screen.findByText("scratch.txt")).toBeTruthy();
    // Off: the Explorer stays where it is.
    fireEvent.click(follow);
    await settle();
    act(() => stub.props.onCwd?.("/opt"));
    await settle();
    expect(listed("/opt")).toBe(false);
  });

  it("keeps the Explorer at the folder the tool was opened in while Follow terminal folder is off", async () => {
    await renderApp();
    fireEvent.click(screen.getByRole("checkbox", { name: "Follow terminal folder" }));
    await settle();
    await run("claude");
    await waitFor(() => expect(listed("/home/me/repo/src")).toBe(true));
    act(() => stub.props.onCwd?.("/tmp"));
    await settle();
    expect(listed("/tmp")).toBe(false);
  });

  it("sends desktop notifications for a DEV tab even when they are off in Settings", async () => {
    await renderApp({ attentionNotifications: false });
    windowFocused = false;
    act(() => stub.props.onAttention?.({ title: null, body: "Claude is waiting" }));
    expect(system.showSystemNotification).not.toHaveBeenCalled();
    await run("claude");
    act(() => stub.props.onAttention?.({ title: null, body: "Claude is waiting" }));
    await waitFor(() => expect(system.showSystemNotification).toHaveBeenCalledTimes(1));
  });

  it("styles the DEV button as plain text pushed to the right edge, a pill only when on", () => {
    const css = readFileSync(`${process.cwd()}/src/App.css`, "utf8") as string;
    const rule = (selector: string) => {
      const start = css.indexOf(`${selector} {`);
      expect(start, selector).toBeGreaterThan(-1);
      return css.slice(start, css.indexOf("}", start));
    };
    const off = rule(".pane-footer__dev");
    expect(off).toContain("margin-inline-start: auto");
    expect(off).toContain("border: none");
    expect(off).toContain("background: transparent");
    expect(off).not.toContain("transition: all");
    expect(rule(".pane-footer__dev--on")).toContain("color: var(--accent)");
  });

  it("remembers the width the tab column is dragged to, and starts with it", async () => {
    await renderApp({ tabColumnWidth: 300 });
    await run("claude");
    expect(tabBar().style.width).toBe("300px");
    vi.spyOn(tabBar(), "getBoundingClientRect").mockReturnValue({ left: 700, right: 1000 } as DOMRect);
    const handle = screen.getByRole("separator", { name: "Resize the tab column" });
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 700 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 600 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 600 });
    await settle();
    expect(tabBar().style.width).toBe("400px");
    const saves = vi
      .mocked(invoke)
      .mock.calls.filter(([cmd]) => cmd === "settings_save")
      .map(([, args]) => JSON.parse((args as { contents: string }).contents));
    expect(saves.slice(-1)[0]).toMatchObject({ tabColumnWidth: 400 });
  });
});

describe("remembering a DEV tab's AI tool when its command is not listed", () => {
  const noClaude = { devCommands: ["codex", "agy", "opencode", "pi", "gentle-shell"] };
  const savedCli = () => {
    const saves = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "tabs_state_save");
    const last = saves[saves.length - 1]?.[1] as { contents: string } | undefined;
    return last ? (JSON.parse(last.contents).tabs[0].dev?.cli ?? null) : "nothing saved";
  };
  const waitSave = () => act(() => new Promise((resolve) => setTimeout(resolve, 1200)));

  it("keeps the tool started after DEV mode was turned on by hand", async () => {
    await renderApp(noClaude);
    fireEvent.click(devButton());
    await settle();
    await run("claude");
    act(() => stub.props.onTitle("✳ Claude Code"));
    await waitSave();
    expect(savedCli()).toBe("claude");
  });

  it("keeps the tool already running when DEV mode is turned on by hand", async () => {
    await renderApp(noClaude);
    await run("claude");
    act(() => stub.props.onTitle("✳ Claude Code"));
    fireEvent.click(devButton());
    await waitSave();
    expect(savedCli()).toBe("claude");
  });

  it("keeps the tool a DEV tab learns from the system when neither its command nor its title name it", async () => {
    await renderApp(noClaude);
    const backend = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: InvokeArgs) =>
      cmd === "pty_foreground_program" ? ((args as { id: number }).id === 5 ? "claude" : null) : backend(cmd, args),
    );
    fireEvent.click(devButton());
    await settle();
    act(() => stub.props.onTitle("✳ Fix the build"));
    // The system's answer arrives after the title.
    await settle();
    await waitSave();
    expect(savedCli()).toBe("claude");
  });

  it("keeps no tool when the system names a program that is not an AI CLI", async () => {
    await renderApp(noClaude);
    const backend = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: InvokeArgs) => (cmd === "pty_foreground_program" ? "vim" : backend(cmd, args)));
    fireEvent.click(devButton());
    await settle();
    act(() => stub.props.onTitle("✳ Fix the build"));
    // The system's answer arrives after the title.
    await settle();
    await waitSave();
    expect(savedCli()).toBeNull();
  });
});
