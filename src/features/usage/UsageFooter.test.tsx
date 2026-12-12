// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { UsageFooter } from "./UsageFooter";
import { providersFor, resetUsageCache, type Usage } from "./aiUsage";
import { DEFAULT_SETTINGS } from "../settings/settings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const mockedInvoke = vi.mocked(invoke);

const CODEX: Usage = {
  windows: [
    { kind: "fiveHour", percent: 3, resetsAt: 1_792_695_835, limited: false, group: null },
    { kind: "weekly", percent: 85, resetsAt: 1_793_082_826, limited: false, group: null },
  ],
};

beforeEach(() => {
  mockedInvoke.mockReset();
  resetUsageCache();
});
afterEach(cleanup);

describe("providersFor", () => {
  it("follows the CLI running in the terminal on Auto", () => {
    expect(providersFor(["auto"], "claude")).toEqual(["claude"]);
    expect(providersFor(["auto"], "codex")).toEqual(["codex"]);
    expect(providersFor(["auto"], "opencode")).toEqual(["opencodeGo"]);
    expect(providersFor(["auto"], "agy")).toEqual(["agy"]);
    expect(providersFor(["auto"], "pi")).toEqual([]);
    expect(providersFor(["auto"], null)).toEqual([]);
  });

  it("shows every ticked provider whatever runs in the terminal, each once, in a fixed order", () => {
    expect(providersFor(["codex"], null)).toEqual(["codex"]);
    expect(providersFor(["opencodeGo", "claude"], "codex")).toEqual(["claude", "opencodeGo"]);
    expect(providersFor(["auto", "claude", "agy"], "claude")).toEqual(["claude", "agy"]);
    expect(providersFor(["auto", "agy"], "codex")).toEqual(["codex", "agy"]);
    expect(providersFor([], "claude")).toEqual([]);
  });
});

describe("UsageFooter", () => {
  it("shows no plan at all with the settings of a first open, and keeps its off icon", () => {
    const providers = providersFor(DEFAULT_SETTINGS.aiUsageProviders, "claude");
    render(
      <UsageFooter providers={providers} sources={DEFAULT_SETTINGS.aiUsageProviders} active onChange={vi.fn()} />,
    );
    expect(providers).toEqual([]);
    expect(document.querySelectorAll("[class*='cli-icon--']")).toHaveLength(0);
    const button = screen.getByRole("button", { name: "AI usage is off. Click to show it again" });
    expect(button.className).toContain("usage-footer--off");
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("shows the 5-hour and weekly windows, read once for every bar showing the provider", async () => {
    mockedInvoke.mockImplementation(async (command: string) => (command === "usage_codex" ? CODEX : null));
    render(
      <>
        <UsageFooter providers={["codex"]} sources={["auto"]} active onChange={vi.fn()} />
        <UsageFooter providers={["codex"]} sources={["auto"]} active onChange={vi.fn()} />
      </>,
    );
    expect(await screen.findAllByText("5h 3%")).toHaveLength(2);
    expect(screen.getAllByText("7d 85%")[0].className).toContain("usage-footer__window--high");
    expect(mockedInvoke.mock.calls.filter(([command]) => command === "usage_codex")).toHaveLength(1);
    expect(screen.getAllByRole("button")[0].getAttribute("aria-label")).toContain("Codex plan usage");
  });

  it("opens a card with every window's bar, percentage and reset when the pointer rests on it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: 1_792_690_000_000 });
    try {
      mockedInvoke.mockImplementation(async (command: string) => (command === "usage_codex" ? CODEX : null));
      render(<UsageFooter providers={["codex"]} sources={["auto"]} active onChange={vi.fn()} />);
      const button = await screen.findByRole("button");
      await screen.findByText("5h 3%");
      expect(button.title).toBe("");
      fireEvent.mouseEnter(button);
      const card = await screen.findByRole("tooltip");
      expect(card.textContent).toContain("Codex plan usage");
      expect(card.textContent).toContain("5-hour window");
      expect(card.textContent).toContain("Resets in 1 h 37 min");
      const bars = card.querySelectorAll<HTMLElement>(".usage-card__fill");
      expect([...bars].map((bar) => bar.style.width)).toEqual(["3%", "85%"]);
      expect(bars[1].className).toContain("usage-card__fill--high");
      fireEvent.mouseLeave(button);
      await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
      // The keyboard opens it too.
      fireEvent.focus(button);
      expect(await screen.findByRole("tooltip")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the fullest model group of each window and every group in the tooltip", async () => {
    const agy: Usage = {
      windows: [
        { kind: "fiveHour", percent: 0, resetsAt: null, limited: false, group: "Gemini Models" },
        { kind: "fiveHour", percent: 90, resetsAt: null, limited: false, group: "Claude and GPT models" },
        { kind: "weekly", percent: 25, resetsAt: null, limited: false, group: "Gemini Models" },
      ],
    };
    mockedInvoke.mockImplementation(async (command: string) => (command === "usage_agy" ? agy : null));
    render(<UsageFooter providers={["agy"]} sources={["auto"]} active onChange={vi.fn()} />);
    expect(await screen.findByText("5h 90%")).toBeTruthy();
    expect(screen.getByText("7d 25%")).toBeTruthy();
    expect(screen.queryByText("5h 0%")).toBeNull();
    fireEvent.mouseEnter(screen.getByRole("button"));
    const card = await screen.findByRole("tooltip");
    expect(card.textContent).toContain("Gemini Models · 5-hour window0%");
    expect(card.textContent).toContain("Claude and GPT models · 5-hour window90%");
  });

  it("is not read while the bar is off screen", () => {
    render(<UsageFooter providers={["codex"]} sources={["auto"]} active={false} onChange={vi.fn()} />);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("explains a failed read in the tooltip", async () => {
    mockedInvoke.mockImplementation(async (command: string) => {
      if (command === "ai_opencode_go_usage") throw { kind: "noKey", message: "No OpenCode Go API key is saved." };
      return null;
    });
    render(<UsageFooter providers={["opencodeGo"]} sources={["auto"]} active onChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole("button").getAttribute("aria-label")).toContain("No OpenCode Go API key is saved."));
    fireEvent.mouseEnter(screen.getByRole("button"));
    expect((await screen.findByRole("tooltip")).textContent).toContain("No OpenCode Go API key is saved.");
  });

  it("shows one usage after another, each with its icon and its own card", async () => {
    const claude: Usage = { windows: [{ kind: "fiveHour", percent: 40, resetsAt: null, limited: false, group: null }] };
    mockedInvoke.mockImplementation(async (command: string) => (command === "usage_codex" ? CODEX : command === "usage_claude" ? claude : null));
    render(<UsageFooter providers={["claude", "codex"]} sources={["claude", "codex"]} active onChange={vi.fn()} />);
    expect(await screen.findByText("5h 40%")).toBeTruthy();
    expect(await screen.findByText("5h 3%")).toBeTruthy();
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((b) => b.getAttribute("aria-label")?.split(".")[0])).toEqual(["Claude Code plan usage", "Codex plan usage"]);
    expect(buttons[0].querySelector(".cli-icon--claude")).not.toBeNull();
    fireEvent.mouseEnter(buttons[1]);
    expect((await screen.findByRole("tooltip")).textContent).toContain("Codex plan usage");
  });

  it("ticks and unticks the usages to show from its menu, which stays open", async () => {
    mockedInvoke.mockImplementation(async (command: string) => (command === "usage_codex" ? CODEX : null));
    const onChange = vi.fn();
    const { rerender } = render(<UsageFooter providers={["codex"]} sources={["auto", "codex"]} active onChange={onChange} />);
    fireEvent.click(screen.getByRole("button"));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "✓ Auto (the CLI running in the terminal)",
      "Claude Code",
      "✓ Codex",
      "Antigravity",
      "OpenCode Go",
      "Refresh now",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "OpenCode Go" }));
    expect(onChange).toHaveBeenLastCalledWith(["auto", "codex", "opencodeGo"]);
    rerender(<UsageFooter providers={["codex", "opencodeGo"]} sources={["auto", "codex", "opencodeGo"]} active onChange={onChange} />);
    // Still open, with the new tick, to change another one.
    fireEvent.click(screen.getByRole("menuitem", { name: "✓ Auto (the CLI running in the terminal)" }));
    expect(onChange).toHaveBeenLastCalledWith(["codex", "opencodeGo"]);
  });

  it("refreshes every usage shown with Refresh now", async () => {
    mockedInvoke.mockImplementation(async () => CODEX);
    render(<UsageFooter providers={["claude", "codex"]} sources={["claude", "codex"]} active onChange={vi.fn()} />);
    await screen.findAllByText("5h 3%");
    mockedInvoke.mockClear();
    fireEvent.click(screen.getAllByRole("button")[0]);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Refresh now" }));
    await waitFor(() => expect(mockedInvoke.mock.calls.map(([command]) => command).sort()).toEqual(["usage_claude", "usage_codex"]));
  });

  it("on Auto with no AI CLI in the terminal, keeps an icon whose menu ticks more usages", async () => {
    const onChange = vi.fn();
    render(<UsageFooter providers={[]} sources={["auto"]} active onChange={onChange} />);
    const button = screen.getByRole("button", { name: "No AI command-line tool runs in this terminal. Click to choose which usages to show" });
    expect(button.className).not.toContain("usage-footer--off");
    expect(mockedInvoke).not.toHaveBeenCalled();
    fireEvent.click(button);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Codex" }));
    expect(onChange).toHaveBeenCalledWith(["auto", "codex"]);
  });

  it("opens its menu outside the bar, so the bar's items keep their places", async () => {
    mockedInvoke.mockResolvedValue({ windows: [] });
    const { container } = render(
      <div>
        <UsageFooter providers={["claude"]} sources={["claude"]} active onChange={vi.fn()} />
        <button type="button" className="pane-footer__dev">DEV</button>
      </div>,
    );
    const bar = container.firstElementChild as HTMLElement;
    fireEvent.click(bar.querySelector(".usage-footer") as HTMLElement);
    await screen.findByRole("menuitem", { name: "Codex" });
    expect(bar.querySelector(".usage-footer")?.nextElementSibling?.className).toBe("pane-footer__dev");
  });

  it("with nothing ticked, keeps an off icon that reads nothing and whose menu ticks one again", async () => {
    const onChange = vi.fn();
    render(<UsageFooter providers={[]} sources={[]} active onChange={onChange} />);
    const button = screen.getByRole("button", { name: "AI usage is off. Click to show it again" });
    expect(button.className).toContain("usage-footer--off");
    expect(screen.queryByText(/5h/)).toBeNull();
    expect(mockedInvoke).not.toHaveBeenCalled();
    fireEvent.click(button);
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Auto (the CLI running in the terminal)",
      "Claude Code",
      "Codex",
      "Antigravity",
      "OpenCode Go",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Claude Code" }));
    expect(onChange).toHaveBeenCalledWith(["claude"]);
  });
});
