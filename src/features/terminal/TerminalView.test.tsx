// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => ({
  start: vi.fn((_options?: unknown, _onEvent?: unknown) => new Promise<number>(() => {})),
  write: vi.fn(() => Promise.resolve()),
  resize: vi.fn(() => Promise.resolve()),
  close: vi.fn(() => Promise.resolve()),
  probe: vi.fn(async (_id: number) => true),
}));

const flow = vi.hoisted(() => ({ setTerminalFlow: vi.fn(async (_tap: number, _paused: boolean, _pending?: number) => {}) }));
/** Moving a pane's session between windows; `attach` keeps the handler it was given. */
const moves = vi.hoisted(() => ({
  detachTerminal: vi.fn(async (_tap: number) => true),
  attachTerminal: vi.fn(async (_tap: number, _onEvent: (event: unknown) => void) => {}),
}));
vi.mock("./backend", () => ({ backendFor: () => backend, setTerminalFlow: flow.setTerminalFlow, ...moves }));
/** While `held`, the fake xterm keeps write callbacks (output not parsed yet) until `release`. */
const parsing = vi.hoisted(() => ({
  held: false,
  queue: [] as (() => void)[],
  release() {
    const callbacks = parsing.queue.splice(0);
    callbacks.forEach((callback) => callback());
  },
}));
const clipboard = vi.hoisted(() => ({ readText: vi.fn(async () => ""), writeText: vi.fn(async () => {}) }));
vi.mock("./clipboard", () => clipboard);
// Only the keyring commands reach `invoke` here (the backend is mocked): a keyring is available.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => true) }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class {} }));
// Error colouring is tested on its own (errorHighlight.test.ts); here only its wiring is checked.
const errors = vi.hoisted(() => ({
  refresh: vi.fn(),
  dispose: vi.fn(),
  enabled: null as null | (() => boolean),
}));
vi.mock("./errorHighlight", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./errorHighlight")>()),
  attachErrorHighlight: (_term: unknown, options: { enabled: () => boolean }) => {
    errors.enabled = options.enabled;
    return { refresh: errors.refresh, dispose: errors.dispose };
  },
}));
// Highlight rules are tested on their own (ruleHighlight.test.ts); here only their actions' wiring.
const ruleEngine = vi.hoisted(() => ({
  onAction: null as null | ((rule: number, action: import("./highlightRules").RuleAction, line: string) => void),
}));
vi.mock("./ruleHighlight", async (importOriginal) => {
  const original = await importOriginal<typeof import("./ruleHighlight")>();
  return {
    ...original,
    attachRuleHighlight: (term: Parameters<typeof original.attachRuleHighlight>[0], options: Parameters<typeof original.attachRuleHighlight>[1]) => {
      ruleEngine.onAction = options.onAction ?? null;
      return original.attachRuleHighlight(term, options);
    },
  };
});
const dialog = vi.hoisted(() => ({
  save: vi.fn(async () => "/tmp/session.log"),
  open: vi.fn(async (_options?: unknown): Promise<string | string[] | null> => null),
}));
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
const opener = vi.hoisted(() => ({ openUrl: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/plugin-opener", () => opener);

/** Every fake xterm created, newest last. */
const terms = vi.hoisted(() => [] as FakeTerminal[]);
interface FakeTerminal {
  linkProviders: import("@xterm/xterm").ILinkProvider[];
  resize(cols: number, rows: number): void;
  options: { fontSize?: number; fontFamily?: string; theme?: { background?: string } };
  unicode: { activeVersion: string };
  keyHandler: (e: Partial<KeyboardEvent>) => boolean;
  paste: ReturnType<typeof vi.fn>;
  modes: { bracketedPasteMode: boolean };
  clear: ReturnType<typeof vi.fn>;
  selectAll: ReturnType<typeof vi.fn>;
  select: ReturnType<typeof vi.fn>;
  clearSelection: ReturnType<typeof vi.fn>;
  scrollToLine: ReturnType<typeof vi.fn>;
  written: string[];
  /** The cursor line on screen; the cursor sits at its end. */
  line: string;
  bufferType: "normal" | "alternate";
  /** What xterm's onData would emit for typed keys. */
  type: (data: string) => void;
  /** Sends an OSC sequence's data to the handler registered for `ident`; false when none is. */
  osc: (ident: number, data: string) => boolean;
  /** Sends a CSI sequence to the handlers registered for its prefix and final byte; false when none handles it. */
  csi: (id: { prefix?: string; final: string }, params?: (number | number[])[]) => boolean;
  /** Sends an ESC sequence (e.g. "c", RIS) to its handlers; false when none handles it. */
  esc: (final: string) => boolean;
  /** Rings the bell (BEL), as xterm's onBell does. */
  bell: () => void;
  /** Addons loaded into the terminal, in order. */
  addons: unknown[];
}

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: { fontSize?: number; fontFamily?: string; theme?: { background?: string } };
    oscHandlers = new Map<number, (data: string) => boolean>();
    unicode = { activeVersion: "6" };
    parser = {
      registerOscHandler: (ident: number, handler: (data: string) => boolean) => {
        this.oscHandlers.set(ident, handler);
        return { dispose: () => this.oscHandlers.delete(ident) };
      },
      registerCsiHandler: (id: { prefix?: string; final: string }, handler: (params: (number | number[])[]) => boolean) => {
        const entry = { key: `${id.prefix ?? ""}${id.final}`, handler };
        this.csiHandlers.push(entry);
        return { dispose: () => void this.csiHandlers.splice(this.csiHandlers.indexOf(entry), 1) };
      },
      registerEscHandler: (id: { final: string }, handler: () => boolean) => {
        const entry = { key: id.final, handler };
        this.escHandlers.push(entry);
        return { dispose: () => void this.escHandlers.splice(this.escHandlers.indexOf(entry), 1) };
      },
    };
    osc(ident: number, data: string) {
      return this.oscHandlers.get(ident)?.(data) ?? false;
    }
    csiHandlers: { key: string; handler: (params: (number | number[])[]) => boolean }[] = [];
    escHandlers: { key: string; handler: () => boolean }[] = [];
    csi(id: { prefix?: string; final: string }, params: (number | number[])[] = [0]) {
      const key = `${id.prefix ?? ""}${id.final}`;
      return this.csiHandlers.filter((e) => e.key === key).some((e) => e.handler(params));
    }
    esc(final: string) {
      return this.escHandlers.filter((e) => e.key === final).some((e) => e.handler());
    }
    bellHandlers: (() => void)[] = [];
    onBell = (handler: () => void) => {
      this.bellHandlers.push(handler);
      return { dispose() {} };
    };
    bell() {
      this.bellHandlers.forEach((handler) => handler());
    }
    keyHandler: (e: unknown) => boolean = () => true;
    paste = vi.fn();
    modes = { bracketedPasteMode: false };
    clear = vi.fn();
    selectAll = vi.fn();
    select = vi.fn();
    clearSelection = vi.fn();
    scrollToLine = vi.fn();
    line = "";
    bufferType = "normal";
    get buffer() {
      const line = this.line;
      const row = {
        isWrapped: false,
        length: line.length,
        getCell: (x: number) => ({
          getChars: () => line[x] ?? "",
          getWidth: () => 1,
          isDim: () => 0,
          isFgPalette: () => false,
          isFgRGB: () => false,
          getFgColor: () => -1,
        }),
        translateToString: (trim?: boolean, start = 0, end?: number) =>
          trim ? line.slice(start, end).trimEnd() : line.slice(start, end),
      };
      const active = {
        type: this.bufferType,
        length: 1,
        cursorX: line.length,
        cursorY: 0,
        baseY: 0,
        viewportY: 0,
        getLine: (i: number) => (i === 0 ? row : undefined),
      };
      return { active, normal: { ...active, type: "normal" } };
    }
    /** Markers (OSC 133 B) on the only row there is. */
    registerMarker() {
      const marker = { line: 0, isDisposed: false, dispose: () => void (marker.isDisposed = true) };
      return marker;
    }
    /** The dot beside a failed command's prompt (commandBlocks.ts). */
    registerDecoration() {
      return { onRender: () => ({ dispose() {} }), dispose() {} };
    }
    dataHandlers: ((data: string) => void)[] = [];
    type(data: string) {
      this.dataHandlers.forEach((handler) => handler(data));
    }
    refreshed: [number, number][] = [];
    refresh(start: number, end: number) {
      this.refreshed.push([start, end]);
    }
    constructor(options: { fontSize?: number; fontFamily?: string; theme?: { background?: string } }) {
      this.options = { ...options };
      terms.push(this as unknown as FakeTerminal);
    }
    addons: unknown[] = [];
    loadAddon(addon: unknown) {
      this.addons.push(addon);
    }
    linkProviders: import("@xterm/xterm").ILinkProvider[] = [];
    registerLinkProvider(provider: import("@xterm/xterm").ILinkProvider) {
      this.linkProviders.push(provider);
      return { dispose: () => {} };
    }
    attachCustomKeyEventHandler(handler: (e: unknown) => boolean) {
      this.keyHandler = handler;
    }
    open() {}
    written: string[] = [];
    write(text: string, callback?: () => void) {
      this.written.push(text);
      if (parsing.held && callback) parsing.queue.push(callback);
      else callback?.();
    }
    focus() {}
    dispose() {}
    hasSelection() {
      return false;
    }
    getSelection() {
      return "";
    }
    onData = (handler: (data: string) => void) => {
      this.dataHandlers.push(handler);
      return { dispose() {} };
    };
    onWriteParsed = () => ({ dispose() {} });
    onCursorMove = () => ({ dispose() {} });
    onScroll = () => ({ dispose() {} });
    resizeHandlers: ((size: { cols: number; rows: number }) => void)[] = [];
    onResize = (handler: (size: { cols: number; rows: number }) => void) => {
      this.resizeHandlers.push(handler);
      return { dispose() {} };
    };
    resize(cols: number, rows: number) {
      this.resizeHandlers.forEach((handler) => handler({ cols, rows }));
    }
    titleHandlers: ((title: string) => void)[] = [];
    onTitleChange = (handler: (title: string) => void) => {
      this.titleHandlers.push(handler);
      return { dispose() {} };
    };
    setTitle(title: string) {
      this.titleHandlers.forEach((handler) => handler(title));
    }
  },
}));
/** How many times a terminal was fitted to its pane. */
const fits = vi.hoisted(() => ({ count: 0 }));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {
      fits.count++;
    }
  },
}));
/** Every fake WebGL renderer created, newest last; `failNext` makes the next one fail to load. */
const webgl = vi.hoisted(() => ({
  addons: [] as { disposed: boolean; loseContext: () => void }[],
  failNext: false,
}));
// A shared pane's snapshots: what was written, cut to the screen when `scrollback` is 0.
vi.mock("@xterm/addon-serialize", () => ({
  SerializeAddon: class {
    serialize(options?: { scrollback?: number }) {
      const term = terms[terms.length - 1];
      const all = term.written.join("");
      return options?.scrollback === 0 ? `SCREEN:${term.line}` : `FULL(${options?.scrollback}):${all}`;
    }
  },
}));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    disposed = false;
    lossHandlers: (() => void)[] = [];
    constructor() {
      if (webgl.failNext) {
        webgl.failNext = false;
        throw new Error("WebGL2 not supported");
      }
      webgl.addons.push(this);
    }
    onContextLoss(handler: () => void) {
      this.lossHandlers.push(handler);
      return { dispose() {} };
    }
    loseContext() {
      this.lossHandlers.forEach((handler) => handler());
    }
    dispose() {
      this.disposed = true;
    }
  },
}));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    findNext() {
      return true;
    }
    findPrevious() {
      return true;
    }
    clearDecorations() {}
  },
}));

import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { forgetWebglProbe } from "./webglProbe";
import { ACTIVITY_QUIET_MS, CONNECT_WAIT_SHOWN_S, FONT_WAIT_MS, SCREEN_READ_MS, TITLE_MS, TerminalView } from "./TerminalView";
import { DEFAULT_SETTINGS } from "../settings/settings";
import { createHistoryStore } from "../history/historyStore";
import { PlatformContext } from "../platform/usePlatform";

const lastTerm = () => terms[terms.length - 1];

/** The callbacks of the ResizeObservers created, newest last, to report a size change by hand. */
const resized: (() => void)[] = [];
globalThis.ResizeObserver = class {
  constructor(callback: () => void) {
    resized.push(callback);
  }
  observe() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  parsing.held = false;
  parsing.queue = [];
});

describe("TerminalView", () => {
  describe("drawing again once shown", () => {
    it("redraws every row when the pane is shown again or resized, as a hidden or moved one lost its drawing", () => {
      render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} />);
      const term = terms[terms.length - 1] as unknown as { refreshed: [number, number][]; rows: number };
      const shown = vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockReturnValue(document.body);
      term.refreshed.length = 0;
      act(() => resized[resized.length - 1]());
      expect(term.refreshed).toEqual([[0, term.rows - 1]]);
      // Hidden (zoom on another pane): nothing to draw.
      shown.mockReturnValue(null);
      act(() => resized[resized.length - 1]());
      expect(term.refreshed).toHaveLength(1);
      shown.mockRestore();
    });
  });

  describe("output flow control", () => {
    const started = async () => {
      let emit: (msg: import("./backend").TerminalEvent) => void = () => {};
      backend.start.mockImplementationOnce((_options, onEvent) => {
        emit = onEvent as typeof emit;
        return Promise.resolve(7);
      });
      const view = render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} />);
      await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
      act(() => emit({ event: "tap", data: 42 }));
      return { emit: (msg: import("./backend").TerminalEvent) => act(() => emit(msg)), view };
    };
    const chunk = "x".repeat(64 * 1024);

    it("pauses the session once while xterm has a large backlog, and resumes it once xterm caught up", async () => {
      const { emit } = await started();
      parsing.held = true;
      for (let i = 0; i < 12; i++) emit({ event: "output", data: chunk });
      // With how much is still to draw: nine chunks crossed the high mark, one is left at the low one.
      expect(flow.setTerminalFlow.mock.calls).toEqual([[42, true, 9 * chunk.length]]);
      act(() => parsing.release());
      expect(flow.setTerminalFlow.mock.calls).toEqual([
        [42, true, 9 * chunk.length],
        [42, false, chunk.length],
      ]);
      // Every chunk still reached the terminal, in order.
      expect(lastTerm().written.filter((text) => text === chunk)).toHaveLength(12);
    });

    it("output xterm keeps up with never pauses the session", async () => {
      const { emit } = await started();
      for (let i = 0; i < 40; i++) emit({ event: "sharedOutput", data: { data: chunk, seq: i + 1 } });
      expect(flow.setTerminalFlow).not.toHaveBeenCalled();
      expect(lastTerm().written.filter((text) => text === chunk)).toHaveLength(40);
    });

    it("resumes a paused session when the pane closes", async () => {
      const { emit, view } = await started();
      parsing.held = true;
      for (let i = 0; i < 12; i++) emit({ event: "output", data: chunk });
      view.unmount();
      expect(flow.setTerminalFlow.mock.calls).toEqual([
        [42, true, 9 * chunk.length],
        [42, false, 12 * chunk.length],
      ]);
    });
  });

  it("opens the backend session once under StrictMode (serial ports allow a single opener)", async () => {
    render(
      <StrictMode>
        <TerminalView
          target={{ type: "serial", path: "/dev/ttyUSB9", baud: 115200, dataBits: 8, parity: "none", stopBits: 1, flow: "none" }}
          active
          onTitle={() => {}}
          onExit={() => {}}
        />
      </StrictMode>,
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(backend.start).toHaveBeenCalledTimes(1);
  });

  it("starts the shell with or without shell integration as the setting says", async () => {
    for (const shellIntegration of [true, false]) {
      backend.start.mockClear();
      const { unmount } = render(
        <TerminalView
          target={{ type: "local" }}
          active
          onTitle={() => {}}
          onExit={() => {}}
          settings={{ ...DEFAULT_SETTINGS, shellIntegration }}
        />,
      );
      await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
      expect(backend.start).toHaveBeenCalledWith(expect.objectContaining({ shellIntegration }), expect.any(Function));
      unmount();
    }
  });

  it("never opens a session when unmounted before the deferred start", async () => {
    const { unmount } = render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} />);
    unmount();
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(backend.start).not.toHaveBeenCalled();
  });

  it("starts the shell once the fonts have loaded, at its final size (no resize while it starts)", async () => {
    let fontsLoaded: () => void = () => {};
    const fonts = Object.assign(new EventTarget(), { ready: new Promise<void>((resolve) => (fontsLoaded = resolve)) });
    Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
    const shown = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetParent")!;
    Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, get: () => document.body });
    try {
      render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} />);
      await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
      expect(backend.start).not.toHaveBeenCalled();
      const fitsBefore = fits.count;
      await act(async () => fontsLoaded());
      await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
      expect(backend.start).toHaveBeenCalledTimes(1);
      expect(fits.count).toBeGreaterThan(fitsBefore);
    } finally {
      delete (document as { fonts?: unknown }).fonts;
      Object.defineProperty(HTMLElement.prototype, "offsetParent", shown);
    }
  });

  it("starts the shell anyway when the fonts take too long", async () => {
    vi.useFakeTimers();
    const fonts = Object.assign(new EventTarget(), { ready: new Promise<void>(() => {}) });
    Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
    try {
      render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} />);
      await act(async () => void vi.advanceTimersByTime(100));
      expect(backend.start).not.toHaveBeenCalled();
      await act(async () => void vi.advanceTimersByTime(FONT_WAIT_MS));
      expect(backend.start).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      delete (document as { fonts?: unknown }).fonts;
    }
  });

  it("passes title changes on at most every TITLE_MS, ending with the latest title", async () => {
    vi.useFakeTimers();
    try {
      const onTitle = vi.fn();
      render(<TerminalView target={{ type: "local" }} active onTitle={onTitle} onExit={() => {}} />);
      const term = terms[terms.length - 1] as unknown as { setTitle: (t: string) => void };
      for (let i = 0; i < 20; i++) term.setTitle(`working ${i}`);
      expect(onTitle).toHaveBeenCalledTimes(1);
      expect(onTitle).toHaveBeenLastCalledWith("working 0");
      await act(async () => void vi.advanceTimersByTime(TITLE_MS));
      expect(onTitle).toHaveBeenCalledTimes(2);
      expect(onTitle).toHaveBeenLastCalledWith("working 19");
      await act(async () => void vi.advanceTimersByTime(TITLE_MS * 3));
      expect(onTitle).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("terminal comfort (S15)", () => {
    // The webview's navigator.clipboard cannot read in WebKitGTK: the app goes through ./clipboard.
    Object.defineProperty(navigator, "clipboard", {
      value: { readText: () => Promise.reject(new Error("denied")), writeText: () => Promise.reject(new Error("denied")) },
      configurable: true,
    });
    const term = () => terms[terms.length - 1];
    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    const renderView = (props: Partial<Parameters<typeof TerminalView>[0]> = {}) =>
      render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} {...props} />);
    const rightClick = (container: HTMLElement, mods: { ctrlKey?: boolean } = {}) => {
      const host = container.querySelector(".terminal-host")!;
      fireEvent.mouseDown(host, { button: 2, ...mods });
      fireEvent.contextMenu(host, { clientX: 5, clientY: 6, ...mods });
    };

    it("measures emoji as two cells, as the programs that draw them do", () => {
      renderView();
      expect(term().unicode.activeVersion).toBe("11");
    });

    it("draws a thin bar cursor, not a block", () => {
      renderView();
      expect(term().options).toMatchObject({ cursorStyle: "bar", cursorWidth: 2 });
    });

    it("starts with the cursor of the settings and follows its changes", () => {
      const view = (settings: typeof DEFAULT_SETTINGS) => (
        <TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} settings={settings} />
      );
      const { rerender } = renderView({ settings: { ...DEFAULT_SETTINGS, cursorShape: "block", cursorBlink: false } });
      expect(term().options).toMatchObject({ cursorStyle: "block", cursorBlink: false });
      rerender(view({ ...DEFAULT_SETTINGS, cursorShape: "underline", cursorBlink: true }));
      expect(term().options).toMatchObject({ cursorStyle: "underline", cursorBlink: true });
      rerender(view(DEFAULT_SETTINGS));
      expect(term().options).toMatchObject({ cursorStyle: "bar", cursorWidth: 2, cursorBlink: true });
    });

    it("colours error lines again when the setting or the scheme changes, and stops on close", () => {
      const view = (settings: typeof DEFAULT_SETTINGS) => (
        <TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} settings={settings} />
      );
      const { rerender, unmount } = render(view(DEFAULT_SETTINGS));
      errors.refresh.mockClear();
      errors.dispose.mockClear();
      expect(errors.enabled?.()).toBe(true);
      rerender(view({ ...DEFAULT_SETTINGS, errorHighlight: false }));
      expect(errors.enabled?.()).toBe(false);
      expect(errors.refresh).toHaveBeenCalledTimes(1);
      rerender(view({ ...DEFAULT_SETTINGS, errorHighlight: false, theme: "nord" }));
      expect(errors.refresh).toHaveBeenCalledTimes(2);
      unmount();
      expect(errors.dispose).toHaveBeenCalledTimes(1);
    });

    it("colours error lines again once, after a window resize settles", () => {
      vi.useFakeTimers();
      try {
        renderView();
        errors.refresh.mockClear();
        term().resize(100, 30);
        term().resize(110, 32);
        term().resize(120, 34);
        expect(errors.refresh).not.toHaveBeenCalled();
        vi.advanceTimersByTime(150);
        expect(errors.refresh).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("enables the proposed API that colours the error lines", () => {
      renderView();
      expect((term().options as { allowProposedApi?: boolean }).allowProposedApi).toBe(true);
    });

    it("starts with the font size of the settings and follows its changes", () => {
      const { rerender } = renderView({ settings: { ...DEFAULT_SETTINGS, fontSize: 18 } });
      expect(term().options.fontSize).toBe(18);
      rerender(
        <TerminalView
          target={{ type: "local" }}
          active
          onTitle={() => {}}
          onExit={() => {}}
          settings={{ ...DEFAULT_SETTINGS, fontSize: 22 }}
        />,
      );
      expect(term().options.fontSize).toBe(22);
    });

    it("starts with the line height of the settings and follows its changes", () => {
      const { rerender } = renderView({ settings: { ...DEFAULT_SETTINGS, lineHeight: 1 } });
      expect(term().options).toMatchObject({ lineHeight: 1 });
      rerender(
        <TerminalView
          target={{ type: "local" }}
          active
          onTitle={() => {}}
          onExit={() => {}}
          settings={{ ...DEFAULT_SETTINGS, lineHeight: 1.25 }}
        />,
      );
      expect(term().options).toMatchObject({ lineHeight: 1.25 });
    });

    it("starts with the font weight of the settings, bold a step heavier, and follows its changes", () => {
      const { rerender } = renderView({ settings: { ...DEFAULT_SETTINGS, fontWeight: 300 } });
      expect(term().options).toMatchObject({ fontWeight: 300, fontWeightBold: 600 });
      rerender(
        <TerminalView
          target={{ type: "local" }}
          active
          onTitle={() => {}}
          onExit={() => {}}
          settings={{ ...DEFAULT_SETTINGS, fontWeight: 500 }}
        />,
      );
      expect(term().options).toMatchObject({ fontWeight: 500, fontWeightBold: 800 });
    });

    it("starts with the colour scheme and font of the settings and follows their changes", () => {
      const view = (settings: typeof DEFAULT_SETTINGS) => (
        <TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} settings={settings} />
      );
      const before = terms.length;
      const { container, rerender } = render(view({ ...DEFAULT_SETTINGS, theme: "nord", fontFamily: "Fira Code" }));
      const host = container.querySelector(".terminal-host") as HTMLElement;
      expect(term().options.theme?.background).toBe("#2e3440");
      expect(term().options.fontFamily).toBe('"Fira Code", monospace');
      expect(host.style.background).toBe("rgb(46, 52, 64)");
      rerender(view({ ...DEFAULT_SETTINGS, theme: "catppuccin-latte" }));
      expect(term().options.theme?.background).toBe("#eff1f5");
      expect(term().options.fontFamily).toBe(DEFAULT_SETTINGS.fontFamily);
      expect(host.style.background).toBe("rgb(239, 241, 245)");
      expect(terms.length - before).toBe(1);
    });

    it("pastes a single line from the clipboard on right click", async () => {
      clipboard.readText.mockResolvedValueOnce("ls -la");
      const { container } = renderView();
      rightClick(container);
      await settle();
      expect(term().paste).toHaveBeenCalledWith("ls -la");
    });

    it("sends an empty paste when the clipboard holds an image, so an AI CLI attaches it", async () => {
      clipboard.readText.mockResolvedValueOnce("");
      const { container } = renderView();
      rightClick(container);
      await settle();
      expect(term().paste).toHaveBeenCalledWith("");
    });

    it("sends an empty paste instead of an error when the clipboard has no text and the program asked for bracketed paste", async () => {
      clipboard.readText.mockRejectedValueOnce("The clipboard contents were not available in the requested format");
      const { container } = renderView();
      term().modes.bracketedPasteMode = true;
      rightClick(container);
      await settle();
      expect(term().paste).toHaveBeenCalledWith("");
      expect(term().written.join("")).not.toContain("Could not read the clipboard.");
    });

    it("still reports an unreadable clipboard at a shell prompt", async () => {
      clipboard.readText.mockRejectedValueOnce("The clipboard contents were not available in the requested format");
      const { container } = renderView();
      rightClick(container);
      await settle();
      expect(term().paste).not.toHaveBeenCalled();
      expect(term().written.join("")).toContain("Could not read the clipboard.");
    });

    it("asks before pasting several lines and can stop asking", async () => {
      clipboard.readText.mockResolvedValueOnce("one\ntwo");
      const onSettingsChange = vi.fn();
      const { container } = renderView({ onSettingsChange });
      rightClick(container);
      expect(await screen.findByText("Paste 2 lines?")).toBeTruthy();
      expect(term().paste).not.toHaveBeenCalled();
      fireEvent.click(screen.getByLabelText("Don't ask again"));
      fireEvent.click(screen.getByRole("button", { name: "Paste" }));
      expect(term().paste).toHaveBeenCalledWith("one\ntwo");
      expect(onSettingsChange).toHaveBeenCalledWith({ confirmMultilinePaste: false });
      expect(screen.queryByText("Paste 2 lines?")).toBeNull();
    });

    it("opens the context menu on right click when right click does not paste, or on Ctrl+right click", async () => {
      const { container } = renderView({ settings: { ...DEFAULT_SETTINGS, rightClickPastes: false } });
      rightClick(container);
      fireEvent.click(screen.getByRole("menuitem", { name: "Clear scrollback" }));
      expect(term().clear).toHaveBeenCalled();
      expect(screen.queryByRole("menu")).toBeNull();
      cleanup();
      const second = renderView();
      rightClick(second.container, { ctrlKey: true });
      fireEvent.click(screen.getByRole("menuitem", { name: "Select all" }));
      expect(term().selectAll).toHaveBeenCalled();
      expect(clipboard.readText).not.toHaveBeenCalled();
    });

    it("opens the menu on right click over selected text even when right click pastes (S7)", async () => {
      const onAskAi = vi.fn();
      const { container } = renderView({ onAskAi });
      const select = (text: string) => {
        const t = term() as unknown as { hasSelection: () => boolean; getSelection: () => string };
        t.hasSelection = () => text !== "";
        t.getSelection = () => text;
      };
      const items = () => screen.getAllByRole("menuitem").map((item) => item.getAttribute("aria-label") ?? item.textContent);
      select("https://example.com/docs");
      rightClick(container);
      expect(clipboard.readText).not.toHaveBeenCalled();
      expect(items().slice(0, 6)).toEqual([
        "Copy",
        "Ask the AI about it",
        "Type at the prompt",
        "Find in terminal",
        "Open link",
        "Paste",
      ]);
      fireEvent.click(screen.getByRole("menuitem", { name: "Open link" }));
      expect(opener.openUrl).toHaveBeenCalledWith("https://example.com/docs");

      select("error: disk full\nsecond line");
      rightClick(container);
      expect(items()).not.toContain("Open link");
      fireEvent.click(screen.getByRole("menuitem", { name: "Ask the AI about it" }));
      expect(onAskAi).toHaveBeenCalledTimes(1);

      rightClick(container);
      fireEvent.click(screen.getByRole("menuitem", { name: "Find in terminal" }));
      expect((screen.getByRole("textbox", { name: "Find in terminal" }) as HTMLInputElement).value).toBe("error: disk full");

      select("make test");
      rightClick(container);
      fireEvent.click(screen.getByRole("menuitem", { name: "Type at the prompt" }));
      expect(term().paste).toHaveBeenCalledWith("make test");

      // Without a selection, right click still pastes; the menu has no selection items.
      select("");
      clipboard.readText.mockResolvedValueOnce("ls");
      rightClick(container);
      await settle();
      expect(term().paste).toHaveBeenLastCalledWith("ls");
      expect(screen.queryByRole("menu")).toBeNull();
    });

    it("right click on a word still pastes when xterm selects the word on right click (macOS)", async () => {
      clipboard.readText.mockClear();
      clipboard.readText.mockResolvedValueOnce("ls");
      const { container } = renderView();
      const host = container.querySelector(".terminal-host")!;
      // xterm's own contextmenu listener selects the word under the pointer before ours runs.
      host.addEventListener("contextmenu", () => {
        const t = term() as unknown as { hasSelection: () => boolean; getSelection: () => string };
        t.hasSelection = () => true;
        t.getSelection = () => "word";
      });
      rightClick(container);
      expect(screen.queryAllByRole("menuitem")).toEqual([]);
      expect(clipboard.readText).toHaveBeenCalled();
    });

    it("has no Ask the AI item without a chat to open", () => {
      const { container } = renderView({ settings: { ...DEFAULT_SETTINGS, rightClickPastes: false } });
      const t = term() as unknown as { hasSelection: () => boolean; getSelection: () => string };
      t.hasSelection = () => true;
      t.getSelection = () => "x";
      rightClick(container);
      expect(screen.queryByRole("menuitem", { name: "Ask the AI about it" })).toBeNull();
      expect(screen.getByRole("menuitem", { name: "Type at the prompt" })).toBeTruthy();
    });

    it("keeps Ctrl+Shift+F from the shell and opens the find bar; Escape closes it", async () => {
      renderView();
      let passed = true;
      act(() => {
        passed = term().keyHandler({ type: "keydown", key: "F", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false });
      });
      expect(passed).toBe(false);
      const input = screen.getByLabelText("Find in terminal");
      fireEvent.keyDown(input, { key: "Escape" });
      expect(screen.queryByLabelText("Find in terminal")).toBeNull();
    });

    it("keeps the assistant shortcut from the shell, following its setting (S3)", () => {
      const { rerender } = renderView();
      const press = (key: string, mods: Partial<KeyboardEvent>) =>
        term().keyHandler({ type: "keydown", key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });
      expect(press(" ", { ctrlKey: true, shiftKey: true })).toBe(false);
      expect(press(" ", { ctrlKey: true })).toBe(true);
      rerender(
        <TerminalView
          target={{ type: "local" }}
          active
          onTitle={() => {}}
          onExit={() => {}}
          settings={{ ...DEFAULT_SETTINGS, assistantShortcut: "Alt+K" }}
        />,
      );
      expect(press("k", { altKey: true })).toBe(false);
      expect(press(" ", { ctrlKey: true, shiftKey: true })).toBe(true);
    });

    it("lets popup command keys through to the window and keeps the others for the shell (S7)", () => {
      renderView({
        settings: { ...DEFAULT_SETTINGS, popupCommands: [{ name: "lazygit", command: "lazygit", shortcut: "Ctrl+Alt+G" }] },
      });
      const press = (key: string, mods: Partial<KeyboardEvent>) =>
        term().keyHandler({ type: "keydown", key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });
      expect(press("g", { ctrlKey: true, altKey: true })).toBe(false);
      expect(press("O", { ctrlKey: true, shiftKey: true })).toBe(false);
      expect(press("h", { ctrlKey: true, altKey: true })).toBe(true);
    });

    it("lets the user's app shortcuts through and keeps the freed default for the shell", () => {
      renderView({ settings: { ...DEFAULT_SETTINGS, shortcuts: { newTerminal: "Alt+N", nextTab: "Ctrl+PageDown" } } });
      const press = (key: string, mods: Partial<KeyboardEvent>) =>
        term().keyHandler({ type: "keydown", key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });
      expect(press("n", { altKey: true })).toBe(false);
      expect(press("PageDown", { ctrlKey: true })).toBe(false);
      expect(press("T", { ctrlKey: true, shiftKey: true })).toBe(true);
      // Default app shortcuts still stay out of the shell.
      expect(press("D", { ctrlKey: true, shiftKey: true })).toBe(false);
    });

    describe("GPU acceleration (WebGL renderer)", () => {
      const view = (gpuAcceleration: boolean) => (
        <TerminalView
          target={{ type: "local" }}
          active
          onTitle={() => {}}
          onExit={() => {}}
          settings={{ ...DEFAULT_SETTINGS, gpuAcceleration }}
        />
      );
      const lastWebgl = () => webgl.addons[webgl.addons.length - 1];

      it("draws with WebGL when it is on, after the terminal is open", () => {
        const before = webgl.addons.length;
        render(view(true));
        expect(webgl.addons.length).toBe(before + 1);
        expect(term().addons).toContain(lastWebgl());
      });

      it("keeps xterm's own renderer when it is off, and switches live both ways", () => {
        const before = webgl.addons.length;
        const { rerender } = render(view(false));
        expect(webgl.addons.length).toBe(before);
        rerender(view(true));
        expect(webgl.addons.length).toBe(before + 1);
        const addon = lastWebgl();
        rerender(view(false));
        expect(addon.disposed).toBe(true);
      });

      it("falls back to xterm's own renderer when the WebGL context is lost", () => {
        render(view(true));
        const addon = lastWebgl();
        addon.loseContext();
        expect(addon.disposed).toBe(true);
      });

      describe("fits the pane again when the cell size may change", () => {
        // jsdom lays nothing out: the pane counts as shown.
        const shown = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetParent")!;
        beforeEach(() => {
          Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, get: () => document.body });
        });
        afterEach(() => {
          Object.defineProperty(HTMLElement.prototype, "offsetParent", shown);
        });

        it("after the renderer changes (WebGL measures cells its own way)", () => {
          const { rerender } = render(view(false));
          const before = fits.count;
          rerender(view(true));
          expect(fits.count).toBeGreaterThan(before);
          const afterOn = fits.count;
          lastWebgl().loseContext();
          expect(fits.count).toBeGreaterThan(afterOn);
        });

        it("once the fonts have loaded", async () => {
          const fonts = new EventTarget() as EventTarget & { ready: Promise<unknown> };
          fonts.ready = Promise.resolve();
          Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
          try {
            render(view(false));
            await act(async () => {});
            const before = fits.count;
            act(() => void fonts.dispatchEvent(new Event("loadingdone")));
            expect(fits.count).toBeGreaterThan(before);
          } finally {
            delete (document as { fonts?: unknown }).fonts;
          }
        });
      });

      it("keeps xterm's own renderer when WebGL is drawn in software (llvmpipe)", () => {
        forgetWebglProbe();
        const gl = {
          getExtension: (name: string) => (name === "WEBGL_debug_renderer_info" ? { UNMASKED_RENDERER_WEBGL: 1 } : null),
          getParameter: () => "llvmpipe (LLVM 15.0.7, 256 bits)",
        };
        const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(gl as never);
        try {
          const before = webgl.addons.length;
          render(view(true));
          expect(webgl.addons.length).toBe(before);
        } finally {
          getContext.mockRestore();
          forgetWebglProbe();
        }
      });

      it("falls back without an error when WebGL cannot start", () => {
        webgl.failNext = true;
        const before = webgl.addons.length;
        expect(() => render(view(true))).not.toThrow();
        expect(webgl.addons.length).toBe(before);
        expect(term()).toBeTruthy();
      });

      it("notes in the diagnostic log when WebGL cannot start or loses its context", () => {
        const logged = () =>
          vi.mocked(invoke).mock.calls.filter(([name]) => name === "diag_log").map(([, args]) => args);
        webgl.failNext = true;
        const { unmount } = render(view(true));
        expect(logged()).toContainEqual({
          level: "warn",
          message: "terminal WebGL renderer failed to start (Error: WebGL2 not supported); xterm's renderer is used",
        });
        unmount();
        render(view(true));
        lastWebgl().loseContext();
        expect(logged()).toContainEqual({
          level: "warn",
          message: "terminal lost its WebGL context (GPU reset or sleep); xterm's renderer takes over",
        });
      });
    });

    describe("attention requests from command-line tools", () => {
      it("reports a bell and the OSC 9, 777 and 99 notifications, with their text", () => {
        const onAttention = vi.fn();
        renderView({ onAttention });
        term().bell();
        expect(onAttention).toHaveBeenLastCalledWith({ title: null, body: null });
        expect(term().osc(9, "\n\nClaude is waiting for your input")).toBe(true);
        expect(onAttention).toHaveBeenLastCalledWith({ title: null, body: "Claude is waiting for your input" });
        expect(term().osc(777, "notify;Claude Code;Task finished")).toBe(true);
        expect(onAttention).toHaveBeenLastCalledWith({ title: "Claude Code", body: "Task finished" });
        term().osc(99, "i=3:d=0:p=title;Codex");
        term().osc(99, "i=3:p=body;Approval needed");
        expect(onAttention).toHaveBeenLastCalledWith({ title: "Codex", body: "Approval needed" });
        expect(onAttention).toHaveBeenCalledTimes(4);
      });

      it("ignores progress reports (OSC 9;4), which Claude Code sends while it works", () => {
        const onAttention = vi.fn();
        renderView({ onAttention });
        term().osc(9, "4;3;");
        term().osc(9, "4;1;40");
        expect(onAttention).not.toHaveBeenCalled();
      });

      it("reads the folder Windows shells report through OSC 9;9, and asks for no attention", () => {
        const onCwd = vi.fn();
        const onAttention = vi.fn();
        const onPrompt = vi.fn();
        renderView({ onCwd, onAttention, onPrompt });
        term().osc(9, '9;"C:\\Users\\me\\project"');
        expect(onCwd).toHaveBeenLastCalledWith("C:\\Users\\me\\project");
        term().osc(9, "9;D:\\work");
        expect(onCwd).toHaveBeenLastCalledWith("D:\\work");
        expect(onAttention).not.toHaveBeenCalled();
        expect(onPrompt).toHaveBeenCalled();
      });

      it("ignores the folder a running program reports, and takes the shell's at its prompt", () => {
        const onCwd = vi.fn();
        renderView({ onCwd });
        // gentle-shell, an AI tool, reported its own folder while it ran (the Explorer jumped there).
        term().osc(133, "A");
        term().osc(133, "B");
        term().osc(133, "C");
        term().osc(7, "file://host/home/me/.gentle-shell/gentle-ai");
        term().osc(9, "9;C:\\Users\\me\\tool");
        expect(onCwd).not.toHaveBeenCalled();
        // Back at the prompt, the shell's own report counts.
        term().osc(133, "D;0");
        term().osc(7, "file://host/home/me/project");
        term().osc(133, "A");
        expect(onCwd).toHaveBeenCalledTimes(1);
        expect(onCwd).toHaveBeenCalledWith("/home/me/project");
      });

      it("still keeps the folder reported through OSC 7", () => {
        const onCwd = vi.fn();
        renderView({ onCwd });
        term().osc(7, "file://host/home/me/project");
        expect(onCwd).toHaveBeenCalledWith("/home/me/project");
      });
    });

    describe("prompt signal (git branch refresh)", () => {
      it("signals the prompt when the shell reports its folder (OSC 7) or marks a prompt (OSC 133)", () => {
        const onPrompt = vi.fn();
        renderView({ onPrompt });
        term().osc(7, "file://host/home/me");
        term().osc(7, "file://host/home/me");
        expect(onPrompt).toHaveBeenCalledTimes(2);
        term().osc(133, "A");
        term().osc(133, "D;0");
        expect(onPrompt).toHaveBeenCalledTimes(4);
        // Command start / output start marks are not a prompt.
        term().osc(133, "B");
        term().osc(133, "C");
        expect(onPrompt).toHaveBeenCalledTimes(4);
      });

      it("without shell integration, signals once the output of a command sent with Enter goes quiet", async () => {
        vi.useFakeTimers();
        try {
          const onPrompt = vi.fn();
          let emit: (msg: { event: "output"; data: string }) => void = () => {};
          backend.start.mockImplementationOnce((_options, onEvent) => {
            emit = onEvent as typeof emit;
            return Promise.resolve(7);
          });
          renderView({ onPrompt });
          await act(() => vi.advanceTimersByTimeAsync(10));
          // Output without a command (a banner) is no prompt.
          act(() => emit({ event: "output", data: "Welcome\r\n$ " }));
          await act(() => vi.advanceTimersByTimeAsync(2000));
          expect(onPrompt).not.toHaveBeenCalled();
          act(() => term().type("git checkout -b topic\r"));
          act(() => emit({ event: "output", data: "Switched to a new branch 'topic'\r\n" }));
          await act(() => vi.advanceTimersByTimeAsync(100));
          act(() => emit({ event: "output", data: "$ " }));
          await act(() => vi.advanceTimersByTimeAsync(2000));
          expect(onPrompt).toHaveBeenCalledTimes(1);
        } finally {
          vi.useRealTimers();
        }
      });
    });

    describe("DEV mode signals (S10)", () => {
      it("tells whether the prompt came from a shell mark or from quiet output", async () => {
        vi.useFakeTimers();
        try {
          const onPrompt = vi.fn();
          let emit: (msg: { event: "output"; data: string }) => void = () => {};
          backend.start.mockImplementationOnce((_options, onEvent) => {
            emit = onEvent as typeof emit;
            return Promise.resolve(7);
          });
          renderView({ onPrompt });
          await act(() => vi.advanceTimersByTimeAsync(10));
          term().osc(133, "A");
          expect(onPrompt).toHaveBeenLastCalledWith(true);
          act(() => term().type("ls\r"));
          act(() => emit({ event: "output", data: "a b\r\n$ " }));
          await act(() => vi.advanceTimersByTimeAsync(1000));
          expect(onPrompt).toHaveBeenLastCalledWith(false);
        } finally {
          vi.useRealTimers();
        }
      });

      it("reports each command sent with Enter with the prompt it was typed after", async () => {
        const onCommand = vi.fn();
        await renderView({ onCommand });
        act(() => void (term().line = "me@box:~/proj$ "));
        act(() => term().type("claude"));
        act(() => void (term().line = "me@box:~/proj$ claude"));
        act(() => term().type("\r"));
        expect(onCommand).toHaveBeenCalledWith("claude", "me@box:~/proj$ ");
      });

      it("reads the command off the screen when it came from history or completion", async () => {
        const onCommand = vi.fn();
        await renderView({ onCommand });
        act(() => void (term().line = "me@box:~/proj$ "));
        // Up arrow: the shell writes a recalled command the typed-line tracker cannot follow.
        act(() => term().type("\x1b[A"));
        act(() => void (term().line = "me@box:~/proj$ codex"));
        act(() => term().type("\r"));
        expect(onCommand).toHaveBeenCalledWith("codex", "me@box:~/proj$ ");
        // Tab completion.
        onCommand.mockClear();
        act(() => void (term().line = "me@box:~/proj$ "));
        act(() => term().type("cod\t"));
        act(() => void (term().line = "me@box:~/proj$ codex "));
        act(() => term().type("\r"));
        expect(onCommand).toHaveBeenCalledWith("codex", "me@box:~/proj$ ");
      });

      it("reports no command typed at a password prompt", async () => {
        const onCommand = vi.fn();
        await renderView({ onCommand });
        act(() => void (term().line = "[sudo] password for jorge: "));
        act(() => term().type("claude\r"));
        expect(onCommand).not.toHaveBeenCalled();
      });

      it("reports the text before the cursor whenever output goes quiet, only when asked", async () => {
        vi.useFakeTimers();
        try {
          const onOutputQuiet = vi.fn();
          let emit: (msg: { event: "output"; data: string }) => void = () => {};
          backend.start.mockImplementationOnce((_options, onEvent) => {
            emit = onEvent as typeof emit;
            return Promise.resolve(7);
          });
          const { rerender } = render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} />);
          await act(() => vi.advanceTimersByTimeAsync(10));
          act(() => emit({ event: "output", data: "x" }));
          await act(() => vi.advanceTimersByTimeAsync(1000));
          rerender(
            <TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} onOutputQuiet={onOutputQuiet} />,
          );
          act(() => void (term().line = "me@box:~/proj$ "));
          act(() => emit({ event: "output", data: "me@box:~/proj$ " }));
          await act(() => vi.advanceTimersByTimeAsync(100));
          expect(onOutputQuiet).not.toHaveBeenCalled();
          await act(() => vi.advanceTimersByTimeAsync(1000));
          expect(onOutputQuiet).toHaveBeenCalledTimes(1);
          expect(onOutputQuiet).toHaveBeenCalledWith("me@box:~/proj$ ");
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it("reports when its output starts and when it stops for a while, not the echo of what is typed", async () => {
      vi.useFakeTimers();
      try {
        const onActivity = vi.fn();
        let emit: (msg: { event: "output"; data: string }) => void = () => {};
        backend.start.mockImplementationOnce((_options, onEvent) => {
          emit = onEvent as typeof emit;
          return Promise.resolve(7);
        });
        render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} onActivity={onActivity} />);
        await act(() => vi.advanceTimersByTimeAsync(10));
        // The echo of a key is not the program working.
        act(() => term().type("a"));
        act(() => emit({ event: "output", data: "a" }));
        expect(onActivity).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(500));
        // Output nobody typed for: working, once, until it stops for ACTIVITY_QUIET_MS.
        act(() => emit({ event: "output", data: "⠂ Thinking" }));
        await act(() => vi.advanceTimersByTimeAsync(800));
        act(() => emit({ event: "output", data: "⠐ Thinking" }));
        expect(onActivity.mock.calls).toEqual([[true]]);
        await act(() => vi.advanceTimersByTimeAsync(ACTIVITY_QUIET_MS - 100));
        expect(onActivity.mock.calls).toEqual([[true]]);
        await act(() => vi.advanceTimersByTimeAsync(200));
        expect(onActivity.mock.calls).toEqual([[true], [false]]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("reads its screen for agent states a while after output arrives, once per burst (S2)", async () => {
      vi.useFakeTimers();
      try {
        const onScreen = vi.fn();
        let emit: (msg: { event: "output"; data: string }) => void = () => {};
        backend.start.mockImplementationOnce((_options, onEvent) => {
          emit = onEvent as typeof emit;
          return Promise.resolve(7);
        });
        render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} onScreen={onScreen} />);
        await act(() => vi.advanceTimersByTimeAsync(10));
        act(() => {
          term().line = "Do you want to proceed?";
          emit({ event: "output", data: "Do you" });
          emit({ event: "output", data: " want to proceed?" });
        });
        expect(onScreen).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(SCREEN_READ_MS));
        expect(onScreen.mock.calls).toEqual([["Do you want to proceed?"]]);
        await act(() => vi.advanceTimersByTimeAsync(SCREEN_READ_MS * 4));
        expect(onScreen).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    describe("Shift+Enter in AI command-line tools", () => {
      const press = (key: string, mods: Partial<KeyboardEvent> = {}, type = "keydown") =>
        term().keyHandler({ type, key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });
      const connected = async (settings = DEFAULT_SETTINGS) => {
        backend.start.mockImplementationOnce(() => Promise.resolve(7));
        const view = renderView({ settings });
        await settle();
        return view;
      };

      it("sends a line feed (Ctrl+J), the new-line key of Claude Code, Codex, Gemini CLI and OpenCode", async () => {
        const onInput = vi.fn();
        backend.start.mockImplementationOnce(() => Promise.resolve(7));
        renderView({ onInput });
        await settle();
        let passed = true;
        act(() => {
          passed = press("Enter", { shiftKey: true });
        });
        expect(passed).toBe(false);
        expect(backend.write).toHaveBeenCalledTimes(1);
        expect(backend.write).toHaveBeenCalledWith(7, "\n");
        // Like typing: multi-execution and macros see it too.
        expect(onInput).toHaveBeenCalledWith("\n");
        // keypress / keyup of the same key are kept from xterm without sending again.
        expect(press("Enter", { shiftKey: true }, "keypress")).toBe(false);
        expect(press("Enter", { shiftKey: true }, "keyup")).toBe(false);
        expect(backend.write).toHaveBeenCalledTimes(1);
      });

      it("leaves Enter, Ctrl+Enter, Alt+Enter and Ctrl+Shift+Enter to xterm unchanged", async () => {
        await connected();
        for (const mods of [{}, { ctrlKey: true }, { altKey: true }, { ctrlKey: true, shiftKey: true }, { metaKey: true, shiftKey: true }]) {
          expect(press("Enter", mods)).toBe(true);
        }
        expect(backend.write).not.toHaveBeenCalled();
      });

      it("sends Enter's carriage return like before when the setting is off", async () => {
        await connected({ ...DEFAULT_SETTINGS, shiftEnterNewline: false });
        expect(press("Enter", { shiftKey: true })).toBe(true);
        expect(backend.write).not.toHaveBeenCalled();
      });

      it("leaves a key being composed by an input method alone", async () => {
        await connected();
        expect(press("Enter", { shiftKey: true, isComposing: true })).toBe(true);
        expect(backend.write).not.toHaveBeenCalled();
      });
    });

    describe("the kitty keyboard protocol, for AI command-line tools (S7)", () => {
      const press = (key: string, mods: Partial<KeyboardEvent> = {}, type = "keydown") =>
        term().keyHandler({ type, key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });
      const connected = async (props: Partial<Parameters<typeof TerminalView>[0]> = {}) => {
        backend.start.mockImplementationOnce(() => Promise.resolve(7));
        const view = renderView(props);
        await settle();
        return view;
      };
      const query = () => term().csi({ prefix: "?", final: "u" });
      const push = (flags: number) => term().csi({ prefix: ">", final: "u" }, [flags]);
      /** Turns the protocol on the way Claude Code does: push flag 1. */
      const turnOn = () => act(() => void push(1));

      it("answers a query with the current flags, to the session only (no macro, no multi-execution)", async () => {
        const onInput = vi.fn();
        await connected({ onInput });
        expect(query()).toBe(true);
        expect(backend.write).toHaveBeenLastCalledWith(7, "\x1b[?0u");
        expect(push(0b11)).toBe(true);
        query();
        // Only flag 1 (disambiguate escape codes) is supported.
        expect(backend.write).toHaveBeenLastCalledWith(7, "\x1b[?1u");
        expect(onInput).not.toHaveBeenCalled();
      });

      it("pops (CSI < u) and sets (CSI = flags ; mode u) the flags", async () => {
        await connected();
        push(1);
        expect(term().csi({ prefix: "<", final: "u" })).toBe(true);
        query();
        expect(backend.write).toHaveBeenLastCalledWith(7, "\x1b[?0u");
        expect(term().csi({ prefix: "=", final: "u" }, [1, 1])).toBe(true);
        query();
        expect(backend.write).toHaveBeenLastCalledWith(7, "\x1b[?1u");
        term().csi({ prefix: "=", final: "u" }, [1, 3]);
        query();
        expect(backend.write).toHaveBeenLastCalledWith(7, "\x1b[?0u");
      });

      it("sends Alt+letter and Ctrl+Shift+letter as CSI u once on, as pi reads them, and ESC a / Ctrl+A while off", async () => {
        await connected();
        expect(press("a", { altKey: true, code: "KeyA" })).toBe(true);
        expect(press("A", { ctrlKey: true, shiftKey: true, code: "KeyA" })).toBe(true);
        turnOn();
        expect(press("a", { altKey: true, code: "KeyA" })).toBe(false);
        expect(backend.write).toHaveBeenLastCalledWith(7, "\x1b[97;3u");
        expect(press("A", { ctrlKey: true, shiftKey: true, code: "KeyA" })).toBe(false);
        expect(backend.write).toHaveBeenLastCalledWith(7, "\x1b[97;6u");
        // Application shortcuts still win (Ctrl+Shift+T opens a terminal).
        backend.write.mockClear();
        press("T", { ctrlKey: true, shiftKey: true, code: "KeyT" });
        expect(backend.write).not.toHaveBeenCalled();
      });

      it("keeps the alternate screen's flags apart from the main screen's", async () => {
        await connected();
        term().bufferType = "alternate";
        turnOn();
        expect(press("Enter", { ctrlKey: true })).toBe(false);
        expect(backend.write).toHaveBeenLastCalledWith(7, "\x1b[13;5u");
        term().bufferType = "normal";
        backend.write.mockClear();
        expect(press("Enter", { ctrlKey: true })).toBe(true);
        query();
        expect(backend.write).toHaveBeenLastCalledWith(7, "\x1b[?0u");
      });

      it("starts every visit to the alternate screen without flags, so a program that died leaves none", async () => {
        await connected();
        term().bufferType = "alternate";
        turnOn();
        // The program exits without turning the protocol off; vim opens the alternate screen next.
        term().bufferType = "normal";
        press("a");
        term().bufferType = "alternate";
        backend.write.mockClear();
        expect(press("Escape")).toBe(true);
        query();
        expect(backend.write).toHaveBeenLastCalledWith(7, "\x1b[?0u");
      });

      it("forgets the flags on a terminal reset (RIS) and lets xterm reset too", async () => {
        await connected();
        turnOn();
        expect(term().esc("c")).toBe(false);
        query();
        expect(backend.write).toHaveBeenLastCalledWith(7, "\x1b[?0u");
      });

      it("sends Ctrl+Enter as CSI 13;5u and Shift+Enter as CSI 13;2u, typed like any key", async () => {
        const onInput = vi.fn();
        await connected({ onInput });
        turnOn();
        let passed = true;
        act(() => {
          passed = press("Enter", { ctrlKey: true });
        });
        expect(passed).toBe(false);
        expect(backend.write).toHaveBeenLastCalledWith(7, "\x1b[13;5u");
        expect(onInput).toHaveBeenLastCalledWith("\x1b[13;5u");
        // Its keypress and keyup are kept from xterm without sending again.
        expect(press("Enter", { ctrlKey: true }, "keypress")).toBe(false);
        expect(press("Enter", { ctrlKey: true }, "keyup")).toBe(false);
        expect(backend.write).toHaveBeenCalledTimes(1);
        // Shift+Enter is the program's own key now, not the line feed of the setting.
        act(() => void press("Enter", { shiftKey: true }));
        expect(backend.write).toHaveBeenLastCalledWith(7, "\x1b[13;2u");
      });

      it("sends Alt+Enter, Ctrl+Backspace, Escape and Shift+Tab as CSI u; plain Enter stays xterm's", async () => {
        await connected();
        turnOn();
        const sends = (key: string, mods: Partial<KeyboardEvent>, sequence: string) => {
          act(() => void press(key, mods));
          expect(backend.write).toHaveBeenLastCalledWith(7, sequence);
        };
        sends("Enter", { altKey: true }, "\x1b[13;3u");
        sends("Backspace", { ctrlKey: true }, "\x1b[127;5u");
        sends("Escape", {}, "\x1b[27u");
        sends("Tab", { shiftKey: true }, "\x1b[9;2u");
        backend.write.mockClear();
        for (const k of ["Enter", "Tab", "Backspace", "a"]) expect(press(k)).toBe(true);
        expect(backend.write).not.toHaveBeenCalled();
      });

      it("with the protocol off (every shell), keys are xterm's as before, Shift+Enter's line feed included", async () => {
        await connected();
        for (const [k, mods] of [
          ["Enter", { ctrlKey: true }],
          ["Enter", { altKey: true }],
          ["Backspace", { ctrlKey: true }],
          ["Escape", {}],
          ["Tab", { shiftKey: true }],
        ] as const) {
          expect(press(k, mods)).toBe(true);
        }
        expect(backend.write).not.toHaveBeenCalled();
        act(() => void press("Enter", { shiftKey: true }));
        expect(backend.write).toHaveBeenLastCalledWith(7, "\n");
      });

      it("leaves the application's shortcuts to the application", async () => {
        await connected({ settings: { ...DEFAULT_SETTINGS, shortcuts: { selectAll: "Ctrl+Enter" } } });
        turnOn();
        act(() => void press("Enter", { ctrlKey: true }));
        expect(term().selectAll).toHaveBeenCalled();
        expect(backend.write).not.toHaveBeenCalled();
      });

      it("leaves a key being composed by an input method alone", async () => {
        await connected();
        turnOn();
        expect(press("Enter", { ctrlKey: true, isComposing: true })).toBe(true);
        expect(press("Escape", { isComposing: true })).toBe(true);
        expect(backend.write).not.toHaveBeenCalled();
      });
    });

    it("runs the pane actions bound by the user: select all and clear", () => {
      renderView({ settings: { ...DEFAULT_SETTINGS, shortcuts: { selectAll: "Alt+A", clear: "Alt+L" } } });
      const press = (key: string, mods: Partial<KeyboardEvent>) =>
        term().keyHandler({ type: "keydown", key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });
      act(() => void press("a", { altKey: true }));
      expect(term().selectAll).toHaveBeenCalled();
      act(() => void press("l", { altKey: true }));
      expect(term().clear).toHaveBeenCalled();
    });

    it("copies a command's output from the menu or its shortcut once the shell marks its commands", async () => {
      clipboard.writeText.mockClear();
      const { container } = renderView({ settings: { ...DEFAULT_SETTINGS, shortcuts: { copyCommandOutput: "Alt+O" } } });
      const items = () => screen.getAllByRole("menuitem").map((item) => item.getAttribute("aria-label") ?? item.textContent);
      const press = (key: string, mods: Partial<KeyboardEvent>) =>
        term().keyHandler({ type: "keydown", key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });
      rightClick(container, { ctrlKey: true });
      expect(items()).not.toContain("Copy command output");
      fireEvent.keyDown(screen.getAllByRole("menuitem")[0], { key: "Escape" });
      act(() => void press("o", { altKey: true }));
      expect(clipboard.writeText).not.toHaveBeenCalled();

      act(() => {
        term().osc(133, "A");
        term().osc(133, "B");
        term().osc(133, "C");
        term().line = "hello";
        term().osc(133, "D;0");
      });
      rightClick(container, { ctrlKey: true });
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy command output" }));
      expect(clipboard.writeText).toHaveBeenLastCalledWith("hello");
      clipboard.writeText.mockClear();
      act(() => void press("o", { altKey: true }));
      expect(clipboard.writeText).toHaveBeenCalledWith("hello");
    });

    it("moves between failed commands with their bound keys, and leaves the keys to the program while none failed", () => {
      renderView({ settings: { ...DEFAULT_SETTINGS, shortcuts: { previousFailedCommand: "Alt+F" } } });
      const press = () =>
        term().keyHandler({ type: "keydown", key: "f", ctrlKey: false, shiftKey: false, altKey: true, metaKey: false });
      act(() => {
        term().osc(133, "A");
        term().osc(133, "C");
        term().osc(133, "D;0");
      });
      expect(press()).toBe(true);
      act(() => {
        term().osc(133, "A");
        term().osc(133, "C");
        term().osc(133, "D;2");
      });
      expect(press()).toBe(false);
    });

    it("takes Ctrl+Shift+Up and Ctrl+Shift+Down to move between prompts only while the shell marks them", () => {
      renderView();
      const press = (key: string) =>
        term().keyHandler({ type: "keydown", key, ctrlKey: true, shiftKey: true, altKey: false, metaKey: false });
      // No marks (a remote shell, integration off): the keys reach the program.
      expect(press("ArrowUp")).toBe(true);
      expect(press("ArrowDown")).toBe(true);
      act(() => void term().osc(133, "A"));
      expect(press("ArrowUp")).toBe(false);
      expect(press("ArrowDown")).toBe(false);
      // A full-screen program (vim, tmux) keeps them.
      term().bufferType = "alternate";
      expect(press("ArrowUp")).toBe(true);
    });

    it("says when a command the shell marks ran past the threshold, with its exit and duration", () => {
      const onAttention = vi.fn();
      let now = 0;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      try {
        renderView({ onAttention, settings: { ...DEFAULT_SETTINGS, commandNotifySeconds: 10 } });
        const run = (command: string, seconds: number, exit: number) =>
          act(() => {
            term().osc(133, "A");
            term().line = "$ ";
            term().osc(133, "B");
            term().type(command);
            // The shell echoes it: with the marks, Enter takes the command line from the screen.
            term().line = `$ ${command}`;
            term().type("\r");
            term().osc(133, "C");
            now += seconds * 1000;
            term().osc(133, `D;${exit}`);
          });
        run("ls", 2, 0);
        expect(onAttention).not.toHaveBeenCalled();
        run("make", 15, 2);
        expect(onAttention).toHaveBeenLastCalledWith({ title: "Command failed (exit 2)", body: "make · 15 s" });
        run("npm test", 134, 0);
        expect(onAttention).toHaveBeenLastCalledWith({ title: "Command finished", body: "npm test · 2 min 14 s" });
        expect(onAttention).toHaveBeenCalledTimes(2);
      } finally {
        clock.mockRestore();
      }
    });

    it("says nothing about long commands when the threshold is 0", () => {
      const onAttention = vi.fn();
      let now = 0;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      try {
        renderView({ onAttention, settings: { ...DEFAULT_SETTINGS, commandNotifySeconds: 0 } });
        act(() => {
          term().osc(133, "C");
          now += 600_000;
          term().osc(133, "D;0");
        });
        expect(onAttention).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    });

    it("hands the assistant the pane's selection and a way to focus it back (S3)", () => {
      let assist: { selection: () => string; focus: () => void } | null = null;
      const unregister = vi.fn();
      const { unmount } = renderView({
        registerAssistTarget: (target) => {
          assist = target;
          return unregister;
        },
      });
      expect(assist!.selection()).toBe("");
      const t = term() as unknown as { hasSelection: () => boolean; getSelection: () => string; focus: () => void };
      t.hasSelection = () => true;
      t.getSelection = () => "error: permission denied";
      t.focus = vi.fn();
      expect(assist!.selection()).toBe("error: permission denied");
      assist!.focus();
      expect(t.focus).toHaveBeenCalled();
      unmount();
      expect(unregister).toHaveBeenCalled();
    });

    it("hands Find in all tabs its buffer rows and a way to select a match in them (S3)", () => {
      let find: import("../search/findAll").FindTarget | null = null;
      const unregister = vi.fn();
      const { unmount } = renderView({
        registerFindTarget: (target) => {
          find = target;
          return unregister;
        },
      });
      const t = term();
      t.line = "say hello world";
      expect(find!.rows()).toEqual([{ text: "say hello world", wrapped: false }]);
      const focus = vi.fn();
      (t as unknown as { focus: () => void }).focus = focus;
      find!.reveal(0, 4, 5);
      expect(t.select).toHaveBeenCalledWith(4, 0, 5);
      // The row is on screen already: no scrolling.
      expect(t.scrollToLine).not.toHaveBeenCalled();
      expect(focus).toHaveBeenCalled();
      // Nothing is typed or sent to the session.
      expect(backend.write).not.toHaveBeenCalled();
      unmount();
      expect(unregister).toHaveBeenCalled();
    });

    it("links the paths it prints to the files its fileLinks find, opened with Ctrl+click", async () => {
      const first = { resolve: vi.fn(async () => null), open: vi.fn() };
      const { rerender } = renderView({ fileLinks: first });
      await settle();
      const t = term();
      t.line = "Wrote docs/PRD.md";
      const links = () =>
        new Promise<import("@xterm/xterm").ILink[] | undefined>((done) => t.linkProviders[0].provideLinks(1, done));
      expect(await links()).toBeUndefined();
      // The latest fileLinks are used, without a new terminal.
      const latest = { resolve: vi.fn(async (text: string) => `/work/${text}`), open: vi.fn() };
      rerender(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} fileLinks={latest} />);
      const [link] = (await links())!;
      expect(latest.resolve).toHaveBeenCalledWith("docs/PRD.md");
      link.activate(new MouseEvent("click", { ctrlKey: true }), link.text);
      expect(latest.open).toHaveBeenCalledWith("/work/docs/PRD.md");
      // A local terminal's two providers (file paths and pasted images), none added by the rerender.
      expect(t.linkProviders).toHaveLength(2);
    });

    /** Logs one bold line with `logTimestamps` and returns what was appended to the file. */
    const logOneLine = async (logTimestamps: boolean) => {
      // A pane closed by an earlier test may still be flushing its log.
      await settle();
      vi.mocked(invoke).mockClear();
      let emit: (msg: { event: string; data: unknown }) => void = () => {};
      backend.start.mockImplementationOnce((_options, onEvent) => {
        emit = onEvent as typeof emit;
        return Promise.resolve(7);
      });
      const onLogging = vi.fn();
      const { container, unmount } = renderView({
        settings: { ...DEFAULT_SETTINGS, rightClickPastes: false, logTimestamps },
        onLogging,
      });
      await settle();
      rightClick(container);
      fireEvent.click(screen.getByRole("menuitem", { name: "Log to file…" }));
      await vi.waitFor(() => expect(onLogging).toHaveBeenCalledWith("/tmp/session.log"));
      act(() => emit({ event: "output", data: "\x1b[1mbold\x1b[0m\r\n" }));
      unmount(); // closing the pane flushes the log
      let contents = "";
      await vi.waitFor(() => {
        const call = vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "append_text_file").pop();
        expect(call).toBeTruthy();
        contents = (call![1] as { path: string; contents: string }).contents;
      });
      return contents;
    };

    it("logs received output to the chosen file without escape sequences", async () => {
      expect(await logOneLine(false)).toBe("bold\n");
    });

    it("starts each logged line with its date and time when Settings ask for it (the default)", async () => {
      expect(DEFAULT_SETTINGS.logTimestamps).toBe(true);
      expect(await logOneLine(true)).toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] bold\n$/);
    });

    describe("session recording (S6)", () => {
      /** Starts recording a pane from its menu; returns how to send it output and read the file. */
      const record = async () => {
        // A pane closed by an earlier test may still be flushing.
        await settle();
        vi.mocked(invoke).mockClear();
        vi.mocked(save).mockClear();
        vi.mocked(save).mockResolvedValueOnce("/tmp/rec.cast");
        let emit: (msg: { event: string; data: unknown }) => void = () => {};
        backend.start.mockImplementationOnce((_options, onEvent) => {
          emit = onEvent as typeof emit;
          return Promise.resolve(7);
        });
        const view = renderView({ settings: { ...DEFAULT_SETTINGS, rightClickPastes: false } });
        await settle();
        rightClick(view.container);
        fireEvent.click(screen.getByRole("menuitem", { name: "Record session…" }));
        await vi.waitFor(() => expect(screen.getByRole("button", { name: "Stop recording" })).toBeTruthy());
        /** The file's lines so far: the header, then the events. */
        const lines = () =>
          vi
            .mocked(invoke)
            .mock.calls.filter(([cmd, args]) =>
              (cmd === "save_text_file" || cmd === "append_text_file") && (args as { path: string }).path === "/tmp/rec.cast",
            )
            .map(([cmd, args]) => [cmd, (args as { contents: string }).contents] as const);
        const events = () =>
          lines()
            .map(([, contents]) => contents)
            .join("")
            .split("\n")
            .filter((line) => line !== "")
            .slice(1)
            .map((line) => JSON.parse(line) as [number, string, string]);
        return { ...view, emit: (data: string) => act(() => emit({ event: "output", data })), lines, events };
      };
      const stopFromMenu = (container: HTMLElement) => {
        rightClick(container);
        fireEvent.click(screen.getByRole("menuitem", { name: "Stop recording" }));
      };

      it("records the output and resizes with their times to an asciicast file named after its start", async () => {
        const { container, emit, lines, events } = await record();
        expect(vi.mocked(save).mock.calls[0][0]).toMatchObject({
          defaultPath: expect.stringMatching(/^session-\d{8}-\d{6}\.cast$/),
          filters: [{ name: "asciicast", extensions: ["cast"] }],
        });
        emit("hello\r\n");
        act(() => term().resize(100, 30));
        stopFromMenu(container);
        await vi.waitFor(() => expect(events()).toHaveLength(2));
        const [header] = lines();
        expect(header[0]).toBe("save_text_file");
        expect(JSON.parse(header[1].split("\n")[0])).toMatchObject({ version: 2, width: 80, height: 24, env: { TERM: "xterm-256color" } });
        const [output, resize] = events();
        expect(output.slice(1)).toEqual(["o", "hello\r\n"]);
        expect(resize.slice(1)).toEqual(["r", "100x30"]);
        expect(resize[0]).toBeGreaterThanOrEqual(output[0]);
        expect(screen.queryByRole("button", { name: "Stop recording" })).toBeNull();
      });

      it("never records what is typed", async () => {
        const { container, emit, events } = await record();
        act(() => term().type("secret\r"));
        expect(backend.write).toHaveBeenCalledWith(7, "secret\r");
        emit("$ ");
        stopFromMenu(container);
        await vi.waitFor(() => expect(events()).toHaveLength(1));
        expect(events()[0].slice(1)).toEqual(["o", "$ "]);
      });

      it("stops from the recording mark under the terminal", async () => {
        const { emit, events } = await record();
        emit("done");
        fireEvent.click(screen.getByRole("button", { name: "Stop recording" }));
        await vi.waitFor(() => expect(events()).toHaveLength(1));
        expect(screen.queryByRole("button", { name: "Stop recording" })).toBeNull();
      });

      it("writes what it still holds when the pane closes", async () => {
        const { emit, events, unmount } = await record();
        emit("bye\r\n");
        unmount();
        await vi.waitFor(() => expect(events()).toHaveLength(1));
        expect(events()[0].slice(1)).toEqual(["o", "bye\r\n"]);
      });

      it("keeps logging to a text file alongside a recording", async () => {
        const { container, emit, events } = await record();
        rightClick(container);
        fireEvent.click(screen.getByRole("menuitem", { name: "Log to file…" }));
        await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
        await settle();
        emit("both\r\n");
        stopFromMenu(container);
        await vi.waitFor(() => expect(events()).toHaveLength(1));
        rightClick(container);
        fireEvent.click(screen.getByRole("menuitem", { name: "Stop logging" }));
        await vi.waitFor(() =>
          expect(vi.mocked(invoke)).toHaveBeenCalledWith("append_text_file", { path: "/tmp/session.log", contents: expect.stringContaining("both") }),
        );
      });
    });
  });

  describe("copy mode and quick select (S7)", () => {
    const term = () => lastTerm();
    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    const renderView = (props: Partial<Parameters<typeof TerminalView>[0]> = {}) =>
      render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} {...props} />);
    const press = (key: string, mods: Partial<KeyboardEvent> = {}, type = "keydown") => {
      let passed = true;
      act(() => {
        passed = term().keyHandler({ type, key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });
      });
      return passed;
    };
    const ctrlShift = (key: string) => press(key, { ctrlKey: true, shiftKey: true });
    const cursor = () => document.querySelector(".copy-mode__cursor");
    const connected = async (props: Partial<Parameters<typeof TerminalView>[0]> = {}) => {
      backend.start.mockImplementationOnce(() => Promise.resolve(7));
      const view = renderView(props);
      await settle();
      return view;
    };

    it("Ctrl+Shift+X starts a cursor on the terminal's cursor, with a COPY badge", async () => {
      await connected();
      term().line = "$ ls -la";
      expect(ctrlShift("X")).toBe(false);
      expect(screen.getByRole("status").textContent).toContain("COPY");
      expect(cursor()?.getAttribute("data-col")).toBe("8");
      expect(cursor()?.getAttribute("data-row")).toBe("0");
    });

    it("moves the cursor with the arrows and h/j/k/l, words and line ends", async () => {
      await connected();
      term().line = "$ ls -la";
      ctrlShift("X");
      press("h");
      press("ArrowLeft");
      expect(cursor()?.getAttribute("data-col")).toBe("6");
      press("b");
      expect(cursor()?.getAttribute("data-col")).toBe("5");
      press("0");
      expect(cursor()?.getAttribute("data-col")).toBe("0");
      press("w");
      expect(cursor()?.getAttribute("data-col")).toBe("2");
      press("$", { shiftKey: true });
      expect(cursor()?.getAttribute("data-col")).toBe("7");
      press("l");
      expect(cursor()?.getAttribute("data-col")).toBe("8");
    });

    it("selects with v and copies the selection with y, then leaves", async () => {
      await connected();
      term().line = "$ ls -la";
      ctrlShift("X");
      press("0");
      press("w");
      press("v");
      press("l");
      expect(term().select).toHaveBeenLastCalledWith(2, 0, 2);
      (term() as unknown as { getSelection: () => string }).getSelection = () => "ls";
      press("y");
      expect(clipboard.writeText).toHaveBeenCalledWith("ls");
      expect(cursor()).toBeNull();
      expect(screen.getByRole("status").textContent).toBe("Copied");
    });

    it("copies with Enter too, and leaves without copying on Esc or q", async () => {
      await connected();
      term().line = "abc";
      (term() as unknown as { getSelection: () => string }).getSelection = () => "c";
      ctrlShift("X");
      press("Escape");
      expect(cursor()).toBeNull();
      ctrlShift("X");
      press("q");
      expect(cursor()).toBeNull();
      expect(clipboard.writeText).not.toHaveBeenCalled();
      expect(term().clearSelection).toHaveBeenCalled();
      ctrlShift("X");
      press("h");
      press("v");
      press("Enter");
      expect(clipboard.writeText).toHaveBeenCalledWith("c");
      expect(cursor()).toBeNull();
    });

    it("keeps every key from the shell while it is on, pastes included", async () => {
      const { container } = await connected();
      term().line = "abc";
      ctrlShift("X");
      for (const key of ["a", "i", "Enter", "Escape"]) {
        // Enter copies and Esc leaves: start again so every key is pressed in copy mode.
        if (!cursor()) ctrlShift("X");
        expect(press(key)).toBe(false);
        expect(press(key, {}, "keypress")).toBe(false);
      }
      ctrlShift("X");
      expect(press("c", { ctrlKey: true })).toBe(false);
      const paste = new Event("paste", { bubbles: true }) as Event & { clipboardData: unknown };
      paste.clipboardData = { getData: () => "rm -rf /" };
      act(() => void container.querySelector(".terminal-host")!.dispatchEvent(paste));
      expect(term().paste).not.toHaveBeenCalled();
      expect(backend.write).not.toHaveBeenCalled();
      // Leaving gives the keys back.
      press("Escape");
      expect(press("a")).toBe(true);
    });

    it("Ctrl+Shift+Q labels the URLs and paths on screen; a label copies its text", async () => {
      await connected();
      term().line = "see https://example.com/a and docs/PRD.md";
      expect(ctrlShift("Q")).toBe(false);
      const labels = () => [...document.querySelectorAll(".quick-select__label")].map((label) => label.textContent);
      expect(labels()).toEqual(["a", "s"]);
      expect(press("s")).toBe(false);
      expect(clipboard.writeText).toHaveBeenCalledWith("docs/PRD.md");
      expect(labels()).toEqual([]);
      expect(screen.getByRole("status").textContent).toBe("Copied");
      expect(backend.write).not.toHaveBeenCalled();
    });

    it("Shift+label opens a URL in the browser and a path as Ctrl+click does", async () => {
      const fileLinks = { resolve: vi.fn(async (text: string) => `/work/${text}`), open: vi.fn() };
      await connected({ fileLinks });
      term().line = "see https://example.com/a and docs/PRD.md";
      ctrlShift("Q");
      press("A", { shiftKey: true });
      expect(opener.openUrl).toHaveBeenCalledWith("https://example.com/a");
      ctrlShift("Q");
      press("S", { shiftKey: true });
      await settle();
      expect(fileLinks.resolve).toHaveBeenCalledWith("docs/PRD.md");
      expect(fileLinks.open).toHaveBeenCalledWith("/work/docs/PRD.md");
      expect(clipboard.writeText).not.toHaveBeenCalled();
    });

    it("leaves quick select with Esc, and says so when nothing on screen can be selected", async () => {
      await connected();
      term().line = "4a1b2c3 fixed it";
      ctrlShift("Q");
      press("Escape");
      expect(document.querySelectorAll(".quick-select__label")).toHaveLength(0);
      expect(press("a")).toBe(true);
      term().line = "nothing here";
      ctrlShift("Q");
      expect(screen.getByRole("status").textContent).toBe("Nothing to select on screen");
      expect(press("a")).toBe(true);
    });

    it("starts from the command palette and from shortcuts the user moved", async () => {
      let run: ((shortcut: import("../panes/shortcuts").Shortcut) => void) | null = null;
      await connected({
        settings: { ...DEFAULT_SETTINGS, shortcuts: { copyMode: "Alt+C" } },
        registerPaneShortcuts: (handler) => {
          run = handler;
          return () => {};
        },
      });
      term().line = "abc";
      expect(ctrlShift("X")).toBe(true);
      expect(cursor()).toBeNull();
      press("c", { altKey: true });
      expect(cursor()).not.toBeNull();
      press("Escape");
      act(() => run!({ type: "copyMode" }));
      expect(cursor()).not.toBeNull();
    });
  });

  describe("Telnet (S17.1)", () => {
    const target = { type: "telnet" as const, host: "switch.lan", port: 23 };

    it("warns that Telnet is not encrypted before connecting", async () => {
      render(<TerminalView target={target} active onTitle={() => {}} onExit={() => {}} />);
      await vi.waitFor(() => expect(backend.start).toHaveBeenCalledTimes(1));
      const written = lastTerm().written;
      expect(written[0]).toBe("\x1b[33mTelnet is not encrypted.\x1b[0m\r\n");
      expect(written[1]).toBe("Connecting to switch.lan:23...\r\n");
    });

    it("shows connection errors without asking for a password", async () => {
      backend.start.mockImplementationOnce(() =>
        Promise.reject({ kind: "connection", message: "cannot connect to switch.lan:23: refused" }),
      );
      render(<TerminalView target={target} active onTitle={() => {}} onExit={() => {}} />);
      await vi.waitFor(() =>
        expect(lastTerm().written).toContain("\x1b[31mcannot connect to switch.lan:23: refused\x1b[0m\r\n"),
      );
      expect(screen.queryByLabelText("Password")).toBeNull();
    });
  });

  describe("Mosh (S17.2)", () => {
    const target = {
      type: "mosh" as const,
      ssh: {
        type: "ssh" as const,
        host: "10.0.0.1",
        port: 22,
        username: "u",
        auth: { method: "storedPassword" as const, sessionId: "s1" },
      },
    };

    it("says it starts the server over SSH", async () => {
      render(<TerminalView target={target} active onTitle={() => {}} onExit={() => {}} />);
      await vi.waitFor(() => expect(backend.start).toHaveBeenCalledTimes(1));
      expect(lastTerm().written[0]).toBe("Starting mosh-server on u@10.0.0.1 over SSH...\r\n");
    });

    it("asks for the SSH password when the saved one is rejected, then retries with it", async () => {
      backend.start.mockImplementationOnce(() => Promise.reject({ kind: "authFailed" }));
      render(<TerminalView target={target} active onTitle={() => {}} onExit={() => {}} />);
      const box = await screen.findByLabelText<HTMLInputElement>("Save password in the system keyring");
      expect(box.checked).toBe(true);
      await vi.waitFor(() => expect(box.disabled).toBe(false));
      fireEvent.change(screen.getByLabelText("Password"), { target: { value: "new" } });
      fireEvent.click(screen.getByText("Connect"));
      await vi.waitFor(() => expect(backend.start).toHaveBeenCalledTimes(2));
      expect(backend.start.mock.calls[1][0]).toMatchObject({
        auth: { method: "password", password: "new" },
        storage: { action: "remember", sessionId: "s1", label: "PlexusTerm: u@10.0.0.1:22" },
      });
    });

    it("keeps the pane open when mosh-client fails, and closes it on a clean exit", async () => {
      const onExit = vi.fn();
      let emit: (event: unknown) => void = () => {};
      backend.start.mockImplementation((_options, onEvent) => {
        emit = onEvent as (event: unknown) => void;
        return Promise.resolve(3);
      });
      render(<TerminalView target={target} active onTitle={() => {}} onExit={onExit} />);
      await vi.waitFor(() => expect(backend.start).toHaveBeenCalledTimes(1));
      await act(async () => emit({ event: "exit", data: 1 }));
      expect(onExit).not.toHaveBeenCalled();
      expect(lastTerm().written.slice(-1)[0]).toBe(
        "\r\n[mosh-client exited with code 1. Close this tab or open the session again.]\r\n",
      );
      cleanup();
      render(<TerminalView target={target} active onTitle={() => {}} onExit={onExit} />);
      await vi.waitFor(() => expect(backend.start).toHaveBeenCalledTimes(2));
      await act(async () => emit({ event: "exit", data: 0 }));
      expect(onExit).toHaveBeenCalledWith(0);
      backend.start.mockReset();
      backend.start.mockImplementation(() => new Promise<number>(() => {}));
    });
  });

  describe("reconnecting a dropped SSH session (S1)", () => {
    type Emit = (msg: import("./backend").TerminalEvent) => void;
    const agent = { type: "ssh" as const, host: "10.0.0.1", port: 22, username: "u", auth: { method: "agent" as const } };
    const saved = { ...agent, auth: { method: "storedPassword" as const, sessionId: "s1" } };
    /** Every backend start, oldest first, answered by the test. */
    let starts: { emit: Emit; resolve: (id: number) => void; reject: (err: unknown) => void }[] = [];
    const unreachable = { kind: "connection", message: "network is unreachable" };

    beforeEach(() => {
      vi.useFakeTimers();
      starts = [];
      backend.start.mockImplementation(
        (_options, onEvent) =>
          new Promise<number>((resolve, reject) => starts.push({ emit: onEvent as Emit, resolve, reject })),
      );
    });
    afterEach(() => {
      vi.useRealTimers();
      backend.start.mockReset();
      backend.start.mockImplementation(() => new Promise<number>(() => {}));
    });

    const advance = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
    const text = () => lastTerm().written.join("");

    /** Renders the pane and lets its first start begin (it is answered by the caller). */
    async function mount(target: import("../sessions/types").SessionTarget = agent, autoReconnect = true) {
      const onExit = vi.fn();
      const onSession = vi.fn();
      render(
        <TerminalView
          target={target}
          active
          onTitle={() => {}}
          onExit={onExit}
          onSession={onSession}
          settings={{ ...DEFAULT_SETTINGS, sshAutoReconnect: autoReconnect }}
        />,
      );
      await advance(FONT_WAIT_MS + 10);
      return { onExit, onSession };
    }
    async function connected(target?: import("../sessions/types").SessionTarget, autoReconnect = true) {
      const view = await mount(target, autoReconnect);
      await act(async () => starts[0].resolve(7));
      return view;
    }
    const lose = (i = starts.length - 1) => act(async () => starts[i].emit({ event: "lost" }));
    /** What the pane wrote since the connection last dropped. */
    const sinceLastDrop = () => text().slice(text().lastIndexOf("[Connection lost]"));
    const reject = (err: unknown, i = starts.length - 1) => act(async () => starts[i].reject(err));

    it("keeps the pane after a drop, says when it retries, and reconnects with the same login", async () => {
      const { onExit, onSession } = await connected();
      await lose();
      expect(onExit).not.toHaveBeenCalled();
      expect(onSession).toHaveBeenLastCalledWith(null);
      expect(backend.close).toHaveBeenCalledWith(7);
      expect(text()).toContain("[Connection lost]");
      expect(text()).toContain("Reconnecting… attempt 1 of 10 in 1 s (Ctrl+C cancels)");

      await advance(999);
      expect(starts).toHaveLength(1);
      await advance(1);
      expect(starts).toHaveLength(2);
      expect(backend.start.mock.calls[1][0]).toEqual(backend.start.mock.calls[0][0]);
      expect(text()).toContain("Reconnecting to u@10.0.0.1 (attempt 1 of 10)...");

      await act(async () => starts[1].resolve(8));
      expect(onSession).toHaveBeenLastCalledWith(8);
      act(() => lastTerm().type("ls"));
      expect(backend.write).toHaveBeenCalledWith(8, "ls");
      // Connected again: the waits are over.
      const before = starts.length;
      await advance(120_000);
      expect(starts).toHaveLength(before);
    });

    it("forgets the kitty keyboard flags of the old session when it reconnects (S7)", async () => {
      await connected();
      act(() => void lastTerm().csi({ prefix: ">", final: "u" }, [1]));
      await lose();
      await advance(1000);
      await act(async () => starts[1].resolve(8));
      lastTerm().csi({ prefix: "?", final: "u" });
      expect(backend.write).toHaveBeenLastCalledWith(8, "\x1b[?0u");
    });

    it("reconnects with the password typed in the pane, never prompting again", async () => {
      await mount(saved);
      await reject({ kind: "authFailed" });
      fireEvent.change(screen.getByLabelText("Password"), { target: { value: "typed" } });
      fireEvent.click(screen.getByText("Connect"));
      await act(async () => starts[1].resolve(7));
      await lose();
      await advance(1000);
      expect(starts).toHaveLength(3);
      expect(backend.start.mock.calls[2][0]).toMatchObject({ auth: { method: "password", password: "typed" } });
      expect(screen.queryByLabelText("Password")).toBeNull();
    });

    it("backs off 1, 2, 5, 10 and 30 s between failed attempts, gives up after 10, and Enter tries again", async () => {
      await connected();
      await lose();
      for (const [i, seconds] of [1, 2, 5, 10, 30, 30, 30, 30, 30, 30].entries()) {
        expect(text()).toContain(`attempt ${i + 1} of 10 in ${seconds} s`);
        await advance(seconds * 1000 - 1);
        expect(starts).toHaveLength(i + 1);
        await advance(1);
        expect(starts).toHaveLength(i + 2);
        await reject(unreachable);
      }
      expect(text()).toContain("[Could not reconnect after 10 attempts. Press Enter to try again.]");
      await advance(600_000);
      expect(starts).toHaveLength(11);
      act(() => lastTerm().type("\r"));
      expect(starts).toHaveLength(12);
    });

    it("tries at once when the network comes back or the window regains focus", async () => {
      await connected();
      await lose();
      await advance(1000);
      await reject(unreachable);
      act(() => void window.dispatchEvent(new Event("online")));
      expect(starts).toHaveLength(3);
      await reject(unreachable);
      act(() => void window.dispatchEvent(new Event("focus")));
      expect(starts).toHaveLength(4);
      await reject(unreachable);
      // The waits cut short do not fire later on top of the next one (10 s now).
      await advance(9999);
      expect(starts).toHaveLength(4);
      await advance(1);
      expect(starts).toHaveLength(5);
    });

    it("a connection that drops again soon after reconnecting keeps counting its attempts", async () => {
      await connected();
      await lose();
      await advance(1000);
      await act(async () => starts[1].resolve(8));
      // Dropped again within 30 s: the next wait is the second one, not a new first.
      await advance(5_000);
      await lose();
      expect(sinceLastDrop()).toContain("attempt 2 of 10 in 2 s");
      // A host that keeps accepting and dropping gives up like one that never answers.
      for (let attempt = 2; attempt <= 10; attempt++) {
        await advance(30_000);
        await act(async () => starts[starts.length - 1].resolve(10 + attempt));
        await lose();
      }
      expect(text()).toContain("[Could not reconnect after 10 attempts. Press Enter to try again.]");
      const before = starts.length;
      await advance(600_000);
      expect(starts).toHaveLength(before);
    });

    it("a connection that stayed up for 30 s starts its attempts from the first again", async () => {
      await connected();
      await lose();
      await advance(1000);
      await act(async () => starts[1].resolve(8));
      await advance(30_000);
      await lose();
      expect(sinceLastDrop()).toContain("attempt 1 of 10 in 1 s");
    });

    it("turning the option off while waiting stops the attempts, and Enter still reconnects", async () => {
      const onExit = vi.fn();
      const props = { target: agent, active: true, onTitle: () => {}, onExit };
      const { rerender } = render(<TerminalView {...props} settings={{ ...DEFAULT_SETTINGS, sshAutoReconnect: true }} />);
      await advance(FONT_WAIT_MS + 10);
      await act(async () => starts[0].resolve(7));
      await lose();
      rerender(<TerminalView {...props} settings={{ ...DEFAULT_SETTINGS, sshAutoReconnect: false }} />);
      await advance(1000);
      expect(starts).toHaveLength(1);
      expect(text()).toContain("[Reconnection cancelled. Press Enter to reconnect.]");
      act(() => void window.dispatchEvent(new Event("online")));
      expect(starts).toHaveLength(1);
      act(() => lastTerm().type("\r"));
      expect(starts).toHaveLength(2);
      expect(onExit).not.toHaveBeenCalled();
    });

    it("checks a live connection at once when the network comes back, and at most every 10 s on focus", async () => {
      await connected();
      act(() => void window.dispatchEvent(new Event("online")));
      expect(backend.probe).toHaveBeenCalledTimes(1);
      expect(backend.probe).toHaveBeenLastCalledWith(7);
      act(() => void window.dispatchEvent(new Event("online")));
      expect(backend.probe).toHaveBeenCalledTimes(2);
      act(() => void window.dispatchEvent(new Event("focus")));
      expect(backend.probe).toHaveBeenCalledTimes(2);
      await advance(10_000);
      act(() => void window.dispatchEvent(new Event("focus")));
      expect(backend.probe).toHaveBeenCalledTimes(3);
      // The backend ends a session that did not answer as lost: the pane reconnects as usual.
      await lose();
      expect(text()).toContain("[Connection lost]");
    });

    it("checks no connection of a local pane, nor one while it waits to reconnect", async () => {
      await connected();
      await lose();
      backend.probe.mockClear();
      act(() => void window.dispatchEvent(new Event("online")));
      expect(backend.probe).not.toHaveBeenCalled();
    });

    it("Ctrl+C stops reconnecting, and Enter then starts again", async () => {
      await connected();
      await lose();
      act(() => lastTerm().type("\x03"));
      expect(text()).toContain("[Reconnection cancelled. Press Enter to reconnect.]");
      await advance(600_000);
      expect(starts).toHaveLength(1);
      act(() => void window.dispatchEvent(new Event("online")));
      expect(starts).toHaveLength(1);
      act(() => lastTerm().type("\r"));
      expect(starts).toHaveLength(2);
    });

    it("Ctrl+C during an attempt abandons it, closing a connection that opens later", async () => {
      const { onSession } = await connected();
      await lose();
      await advance(1000);
      act(() => lastTerm().type("\x03"));
      expect(text()).toContain("[Reconnection cancelled. Press Enter to reconnect.]");
      await act(async () => starts[1].resolve(9));
      expect(backend.close).toHaveBeenCalledWith(9);
      expect(onSession).not.toHaveBeenCalledWith(9);
      await advance(600_000);
      expect(starts).toHaveLength(2);
    });

    it("a rejected login stops reconnecting and asks for the password as usual", async () => {
      await connected(saved);
      await lose();
      await advance(1000);
      await reject({ kind: "authFailed" });
      expect(screen.getByLabelText("Password")).toBeTruthy();
      await advance(600_000);
      expect(starts).toHaveLength(2);
    });

    it("a failing password command shows its error in red, stops reconnecting and never prompts (S5)", async () => {
      const fromCommand = { ...agent, auth: { method: "passwordCommand" as const, command: "bw get password db" } };
      const failed = { kind: "passwordCommand", purpose: "password", failure: "exit", code: 1, stderr: "You are not logged in." };
      await connected(fromCommand);
      await lose();
      await advance(1000);
      await reject(failed);
      expect(sinceLastDrop()).toContain(
        "\x1b[31mThe password command failed with exit code 1.\r\nYou are not logged in.\x1b[0m",
      );
      expect(screen.queryByLabelText("Password")).toBeNull();
      await advance(600_000);
      expect(starts).toHaveLength(2);
    });

    it("a password rejected after a password command is shown, and no prompt opens (S5)", async () => {
      await mount({ ...agent, auth: { method: "passwordCommand" as const, command: "pass show db" } });
      await reject({ kind: "authFailed" });
      expect(text()).toContain("\x1b[31mAuthentication failed.\x1b[0m");
      expect(screen.queryByLabelText("Password")).toBeNull();
      await advance(600_000);
      expect(starts).toHaveLength(1);
    });

    it("a clean end of the shell still closes the pane", async () => {
      const { onExit } = await connected();
      await act(async () => starts[0].emit({ event: "exit", data: null }));
      expect(onExit).toHaveBeenCalledWith(null);
      await advance(600_000);
      expect(starts).toHaveLength(1);
    });

    it("with the setting off, a drop closes the pane as before", async () => {
      const { onExit } = await connected(agent, false);
      await lose();
      expect(onExit).toHaveBeenCalledWith(null);
      expect(text()).not.toContain("Reconnecting");
      await advance(600_000);
      expect(starts).toHaveLength(1);
    });

    it("leaves how Telnet and serial sessions end as they were", async () => {
      const telnet = await connected({ type: "telnet", host: "switch.lan", port: 23 });
      await act(async () => starts[0].emit({ event: "exit", data: null }));
      expect(telnet.onExit).toHaveBeenCalledWith(null);
      cleanup();
      starts = [];
      const serial = await connected({
        type: "serial",
        path: "/dev/ttyUSB9",
        baud: 115200,
        dataBits: 8,
        parity: "none",
        stopBits: 1,
        flow: "none",
      });
      await act(async () => starts[0].emit({ event: "exit", data: null }));
      expect(serial.onExit).not.toHaveBeenCalled();
      expect(text()).toContain("[Session ended. Close this tab or open the port again.]");
      await advance(600_000);
      expect(starts).toHaveLength(1);
    });
  });

  describe("while a host does not answer", () => {
    const target = { type: "ssh" as const, host: "10.9.9.9", port: 22, username: "u", auth: { method: "agent" as const } };

    it("counts the seconds after a moment, and Ctrl+C cancels the connection, closing it if it opens later", async () => {
      vi.useFakeTimers();
      try {
        let open: (id: number) => void = () => {};
        backend.start.mockImplementationOnce(() => new Promise<number>((resolve) => (open = resolve)));
        const onSession = vi.fn();
        render(<TerminalView target={target} active onTitle={() => {}} onExit={() => {}} onSession={onSession} />);
        await act(async () => void vi.advanceTimersByTime(FONT_WAIT_MS + 10));
        expect(backend.start).toHaveBeenCalledTimes(1);
        const text = () => lastTerm().written.join("");
        await act(async () => void vi.advanceTimersByTime(2000));
        expect(text()).not.toContain("Waiting for the host");
        await act(async () => void vi.advanceTimersByTime((CONNECT_WAIT_SHOWN_S - 1) * 1000));
        expect(text()).toContain(`Waiting for the host… ${CONNECT_WAIT_SHOWN_S} s (Ctrl+C cancels)`);

        // Other keys are not sent anywhere; Ctrl+C cancels.
        act(() => lastTerm().type("ls"));
        expect(backend.write).not.toHaveBeenCalled();
        act(() => lastTerm().type("\x03"));
        expect(text()).toContain("[Connection cancelled]");
        const before = text();
        await act(async () => void vi.advanceTimersByTime(5000));
        expect(text()).toBe(before);

        // The connection opening after all is closed at once and never becomes the pane's session.
        await act(async () => open(42));
        expect(backend.close).toHaveBeenCalledWith(42);
        expect(onSession).not.toHaveBeenCalledWith(42);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("with a saved password", () => {
    const target = {
      type: "ssh" as const,
      host: "10.0.0.1",
      port: 22,
      username: "u",
      auth: { method: "storedPassword" as const, sessionId: "s1" },
    };
    const SAVE = "Save password in the system keyring";

    async function rejectFirstStartWith(err: unknown) {
      backend.start.mockImplementationOnce(() => Promise.reject(err));
      render(<TerminalView target={target} active onTitle={() => {}} onExit={() => {}} />);
      return screen.findByLabelText<HTMLInputElement>(SAVE);
    }

    it("asks for the password with the checkbox ticked when it is rejected, then retries with it", async () => {
      const box = await rejectFirstStartWith({ kind: "authFailed" });
      expect(box.checked).toBe(true);
      await vi.waitFor(() => expect(box.disabled).toBe(false));
      fireEvent.change(screen.getByLabelText("Password"), { target: { value: "new" } });
      fireEvent.click(screen.getByText("Connect"));
      await vi.waitFor(() => expect(backend.start).toHaveBeenCalledTimes(2));
      expect(backend.start.mock.calls[1][0]).toMatchObject({
        auth: { method: "password", password: "new" },
        storage: { action: "remember", sessionId: "s1", label: "PlexusTerm: u@10.0.0.1:22" },
      });
    });

    it("forgets the saved password when the checkbox is unticked after it was rejected", async () => {
      const box = await rejectFirstStartWith({ kind: "authFailed" });
      await vi.waitFor(() => expect(box.disabled).toBe(false));
      fireEvent.click(box);
      fireEvent.change(screen.getByLabelText("Password"), { target: { value: "new" } });
      fireEvent.click(screen.getByText("Connect"));
      await vi.waitFor(() => expect(backend.start).toHaveBeenCalledTimes(2));
      expect(backend.start.mock.calls[1][0]).toMatchObject({ storage: { action: "forget", sessionId: "s1" } });
    });

    it("connects first and asks only when no password is saved, unticked like a first login", async () => {
      const box = await rejectFirstStartWith({ kind: "secretMissing" });
      expect(backend.start).toHaveBeenCalledTimes(1);
      expect(backend.start.mock.calls[0][0]).not.toHaveProperty("auth");
      expect(box.checked).toBe(false);
      await vi.waitFor(() => expect(box.disabled).toBe(false));
      fireEvent.change(screen.getByLabelText("Password"), { target: { value: "new" } });
      fireEvent.click(screen.getByText("Connect"));
      await vi.waitFor(() => expect(backend.start).toHaveBeenCalledTimes(2));
      const retry = backend.start.mock.calls[1][0] as { auth: unknown; storage?: unknown };
      expect(retry.auth).toEqual({ method: "password", password: "new" });
      expect(retry.storage).toBeUndefined();
      // A first password login is not an error: no red "No saved password" line.
      expect(terms[terms.length - 1].written.join("")).not.toContain("No saved password");
    });

    it("does not prompt for other failures", async () => {
      backend.start.mockImplementationOnce(() => Promise.reject({ kind: "connection", message: "refused" }));
      render(<TerminalView target={target} active onTitle={() => {}} onExit={() => {}} />);
      await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
      expect(screen.queryByLabelText("Password")).toBeNull();
    });
  });

  describe("through a jump host", () => {
    const fingerprint = "SHA256:jump";
    const target = (auth: { method: "agent" } | { method: "storedPassword"; sessionId: string }) => ({
      type: "ssh" as const,
      host: "10.0.0.1",
      port: 22,
      username: "u",
      auth: { method: "agent" as const },
      jumps: [{ name: "bastion", host: "10.0.0.9", port: 22, username: "j", auth }],
    });

    it("asks to trust an unknown jump host, naming it, and retries with that hop's fingerprint", async () => {
      backend.start.mockImplementationOnce(() =>
        Promise.reject({
          kind: "hop",
          hop: 1,
          name: "bastion",
          error: { kind: "unknownHost", host: "10.0.0.9", fingerprint, otherKnownKeys: [] },
        }),
      );
      render(<TerminalView target={target({ method: "agent" })} active onTitle={() => {}} onExit={() => {}} />);
      await screen.findByText("Unknown jump host");
      expect(screen.getByText(/bastion — jump host 1 of 1/)).toBeTruthy();
      fireEvent.click(screen.getByText("Trust and connect"));
      await vi.waitFor(() => expect(backend.start).toHaveBeenCalledTimes(2));
      const options = backend.start.mock.calls[1][0] as { trustedFingerprint?: string; jumps: unknown[] };
      expect(options.trustedFingerprint).toBeUndefined();
      expect(options.jumps).toEqual([{ ...target({ method: "agent" }).jumps[0], trustedFingerprint: fingerprint }]);
    });

    it("asks for a jump host password its saved one failed, and retries with it for that hop only", async () => {
      backend.start.mockImplementationOnce(() =>
        Promise.reject({ kind: "hop", hop: 1, name: "bastion", error: { kind: "authFailed" } }),
      );
      const t = target({ method: "storedPassword", sessionId: "j1" });
      render(<TerminalView target={t} active onTitle={() => {}} onExit={() => {}} />);
      await screen.findByText("Password for bastion — jump host 1 of 1");
      const box = screen.getByLabelText<HTMLInputElement>("Save password in the system keyring");
      await vi.waitFor(() => expect(box.disabled).toBe(false));
      fireEvent.change(screen.getByLabelText("Password"), { target: { value: "jpw" } });
      fireEvent.click(screen.getByText("Connect"));
      await vi.waitFor(() => expect(backend.start).toHaveBeenCalledTimes(2));
      const options = backend.start.mock.calls[1][0] as { auth?: unknown; jumps: unknown[] };
      expect(options.auth).toBeUndefined();
      expect(options.jumps).toEqual([
        {
          ...t.jumps[0],
          auth: { method: "password", password: "jpw" },
          storage: { action: "remember", sessionId: "j1", label: "PlexusTerm: j@10.0.0.9:22" },
        },
      ]);
    });
  });

  describe("inline suggestions (S1)", () => {
    const term = () => lastTerm();
    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    const ghost = (container: HTMLElement) => container.querySelector(".terminal-ghost")?.textContent ?? null;
    const historyWith = (...commands: string[]) =>
      createHistoryStore({
        load: async () =>
          JSON.stringify({ version: 1, hosts: { local: commands.map((command, i) => ({ command, count: 1, last: i + 1 })) } }),
        save: async () => {},
      });
    /** The ghost is drawn at the next frame: frames run when the test says so. */
    let frames: FrameRequestCallback[] = [];
    beforeEach(() => {
      frames = [];
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
      vi.stubGlobal("cancelAnimationFrame", () => {});
    });
    afterEach(() => vi.unstubAllGlobals());
    const nextFrame = () =>
      act(() => {
        const due = frames;
        frames = [];
        due.forEach((callback) => callback(0));
      });
    /** Types `data` at a prompt, the shell echoing it on the cursor line, and lets a frame go by. */
    const typeAt = (prompt: string, data: string) => {
      act(() => {
        term().line = prompt + data;
        term().type(data);
      });
      nextFrame();
    };
    const key = (k: string, mods: { ctrlKey?: boolean } = {}) => {
      let passed = true;
      act(() => {
        passed = term().keyHandler({ type: "keydown", key: k, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });
      });
      return passed;
    };
    const renderView = async (props: Partial<Parameters<typeof TerminalView>[0]> = {}) => {
      backend.start.mockImplementationOnce(() => Promise.resolve(7));
      const view = render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} {...props} />);
      await settle();
      return view;
    };

    it("draws the rest of a known command after the typed prefix and accepts it with Right Arrow, like typing", async () => {
      const onInput = vi.fn();
      const history = historyWith("git status");
      const { container } = await renderView({ history, onInput });
      typeAt("$ ", "git st");
      expect(ghost(container)).toBe("atus");
      expect(key("ArrowRight")).toBe(false);
      expect(backend.write).toHaveBeenLastCalledWith(7, "atus");
      expect(onInput).toHaveBeenLastCalledWith("atus");
      act(() => void (term().line = "$ git status"));
      act(() => term().type("\r"));
      expect(history.recent("local", 1)).toEqual(["git status"]);
    });

    it("draws the ghost once per frame, and never accepts the previous one before it is drawn", async () => {
      const { container } = await renderView({ history: historyWith("git status") });
      typeAt("$ ", "git st");
      expect(ghost(container)).toBe("atus");
      // The next key and its echo arrive before the frame: → still has nothing to accept.
      act(() => {
        term().line = "$ git sta";
        term().type("a");
      });
      backend.write.mockClear();
      expect(key("ArrowRight")).toBe(true);
      expect(backend.write).not.toHaveBeenCalled();
      expect(frames).toHaveLength(1);
      nextFrame();
      expect(ghost(container)).toBe("tus");
    });

    it("completes a path from the files of the shell's folder when the history has nothing", async () => {
      const list = vi.fn(async (folder: string) =>
        folder === "/home/u"
          ? [
              { name: "notes", kind: "dir" as const },
              { name: "deploy.sh", kind: "file" as const },
            ]
          : [],
      );
      const paths = { list, home: async () => "/home/u", cwd: async () => "/home/u" };
      const { container } = await renderView({ history: historyWith("git status"), paths });
      typeAt("$ ", "cd n");
      await settle();
      nextFrame();
      expect(ghost(container)).toBe("otes/");
      expect(key("ArrowRight")).toBe(false);
      expect(backend.write).toHaveBeenLastCalledWith(7, "otes/");
      act(() => {
        term().line = "$ cd notes/";
        term().type("\r");
      });
      // The history still comes first.
      typeAt("$ ", "git st");
      await settle();
      nextFrame();
      expect(ghost(container)).toBe("atus");
      // A command name is looked up in PATH, not in the folder.
      list.mockClear();
      act(() => term().type("\u0015"));
      typeAt("$ ", "dep");
      await settle();
      nextFrame();
      expect(list).not.toHaveBeenCalled();
      expect(ghost(container)).toBeNull();
    });

    it("accepts the whole suggestion with End and one word with Ctrl+Right", async () => {
      const { container } = await renderView({ history: historyWith("docker compose up -d") });
      typeAt("$ ", "dock");
      expect(key("ArrowRight", { ctrlKey: true })).toBe(false);
      expect(backend.write).toHaveBeenLastCalledWith(7, "er");
      // The shell echoes the accepted word.
      typeAt("$ docker", "");
      expect(ghost(container)).toBe(" compose up -d");
      expect(key("End")).toBe(false);
      expect(backend.write).toHaveBeenLastCalledWith(7, " compose up -d");
    });

    it("leaves Tab and other keys to the shell and pauses suggestions after Tab", async () => {
      const { container } = await renderView({ history: historyWith("git status") });
      typeAt("$ ", "git st");
      expect(key("Tab")).toBe(true);
      expect(key("a")).toBe(true);
      act(() => term().type("\t"));
      nextFrame();
      expect(ghost(container)).toBeNull();
      // Right Arrow without a suggestion reaches the shell.
      expect(key("ArrowRight")).toBe(true);
    });

    describe("with the shell's marks (OSC 133)", () => {
      /** A prompt the screen-reading guesses do not recognise, between the shell's A and B marks. */
      const promptWithMark = (prompt: string) =>
        act(() => {
          term().osc(133, "A");
          term().line = prompt;
          term().osc(133, "B");
        });

      it("ignores a B mark that no prompt mark came before, or that comes while a command runs", async () => {
        const history = historyWith();
        await renderView({ history });
        for (const before of [[], ["A", "C"]]) {
          act(() => before.forEach((mark) => term().osc(133, mark)));
          act(() => {
            term().line = "~/src main ";
            term().osc(133, "B");
          });
          act(() => {
            term().line = "~/src main git checkout";
            term().type("\t");
          });
          act(() => term().type("\r"));
        }
        expect(history.recent("local", 5)).toEqual([]);
      });

      it("records the exact line on screen after Tab completed it", async () => {
        const history = historyWith();
        await renderView({ history });
        promptWithMark("~/src main ");
        typeAt("~/src main ", "git ch");
        act(() => {
          term().line = "~/src main git checkout";
          term().type("\t");
        });
        act(() => term().type("\r"));
        expect(history.recent("local", 5)).toEqual(["git checkout"]);
      });

      it("keeps suggesting after Tab, from the line on screen", async () => {
        const { container } = await renderView({ history: historyWith("git checkout main") });
        promptWithMark("~/src main ");
        typeAt("~/src main ", "git ch");
        act(() => {
          term().line = "~/src main git checkout";
          term().type("\t");
        });
        nextFrame();
        nextFrame();
        expect(ghost(container)).toBe(" main");
      });

      it("tells an empty line from the marks, whatever the prompt looks like", async () => {
        let assist: { lineEmpty?: () => boolean } | null = null;
        await renderView({ registerAssistTarget: (target) => ((assist = target), () => {}) });
        promptWithMark("~/src main ");
        expect(assist!.lineEmpty!()).toBe(true);
        act(() => {
          term().line = "~/src main git status";
          term().type("\x1b[A");
        });
        expect(assist!.lineEmpty!()).toBe(false);
        // Ctrl+U empties the recalled line: without a prompt sign only the marks can tell.
        act(() => {
          term().line = "~/src main ";
          term().type("\x15");
        });
        expect(assist!.lineEmpty!()).toBe(true);
        // The command runs: the line is no longer the one typed at the prompt.
        act(() => term().osc(133, "C"));
        act(() => void (term().line = "~/src main "));
        expect(assist!.lineEmpty!()).toBe(false);
      });
    });

    it("hides suggestions when they are turned off or the cursor is not at the end of the typed text", async () => {
      const { container, rerender } = await renderView({ history: historyWith("git status") });
      act(() => void (term().line = "$ "));
      act(() => term().type("git st")); // not echoed (yet)
      expect(ghost(container)).toBeNull();
      typeAt("$ git st", "");
      act(() => term().type(""));
      expect(ghost(container)).toBe("atus");
      rerender(
        <TerminalView
          target={{ type: "local" }}
          active
          onTitle={() => {}}
          onExit={() => {}}
          history={historyWith("git status")}
          settings={{ ...DEFAULT_SETTINGS, inlineSuggestions: false }}
        />,
      );
      expect(ghost(container)).toBeNull();
    });

    it("records commands sent with Enter, except lines starting with a space", async () => {
      const history = historyWith();
      await renderView({ history });
      typeAt("$ ", "uptime");
      act(() => term().type("\r"));
      typeAt("$ ", " export TOKEN=x");
      act(() => term().type("\r"));
      expect(history.recent("local", 5)).toEqual(["uptime"]);
    });

    it("records a command inserted from the AI chat once it is sent with Enter, never broadcasting it", async () => {
      const history = historyWith();
      const onInput = vi.fn();
      let assist: { insert: (text: string) => void } | null = null;
      await renderView({
        history,
        onInput,
        registerAssistTarget: (target) => {
          assist = target;
          return () => {};
        },
      });
      act(() => void (term().line = "$ "));
      act(() => assist!.insert("du -sh * | sort -h"));
      expect(backend.write).toHaveBeenLastCalledWith(7, "du -sh * | sort -h");
      expect(onInput).not.toHaveBeenCalled();
      expect(history.recent("local", 5)).toEqual([]);
      act(() => term().type("\r"));
      expect(history.recent("local", 5)).toEqual(["du -sh * | sort -h"]);
    });

    it("runs the last failed command again with its bound key, only at the prompt", async () => {
      const history = historyWith();
      await renderView({ history, settings: { ...DEFAULT_SETTINGS, shortcuts: { rerunFailedCommand: "Alt+R" } } });
      const press = () =>
        act(() => void term().keyHandler({ type: "keydown", key: "r", ctrlKey: false, shiftKey: false, altKey: true, metaKey: false }));
      act(() => {
        term().osc(133, "A");
        term().line = "$ ";
        term().osc(133, "B");
      });
      typeAt("$ ", "make");
      act(() => {
        term().type("\r");
        term().osc(133, "C");
      });
      // While it runs, the key does nothing.
      press();
      expect(backend.write).not.toHaveBeenLastCalledWith(7, expect.stringContaining("make\r"));
      act(() => {
        term().osc(133, "D;2");
        term().osc(133, "A");
      });
      backend.write.mockClear();
      press();
      expect(backend.write).toHaveBeenLastCalledWith(7, "\x05\x15make\r");
    });

    it("runs a command from the AI chat: clears what was typed, sends it with Enter and records it", async () => {
      const history = historyWith();
      const onInput = vi.fn();
      let assist: { run: (text: string) => boolean } | null = null;
      await renderView({ history, onInput, registerAssistTarget: (target) => ((assist = target), () => {}) });
      typeAt("$ ", "half typ");
      act(() => term().type("\t")); // the line is no longer known
      let ran = false;
      act(() => void (ran = assist!.run("uptime")));
      expect(ran).toBe(true);
      expect(backend.write).toHaveBeenLastCalledWith(7, "\x05\x15uptime\r");
      expect(history.recent("local", 5)).toEqual(["uptime"]);
      // Only the user's own typing reached onInput (multi-execution, macros).
      expect(onInput).toHaveBeenCalledTimes(2);
    });

    it("clears the line with Ctrl+End and Ctrl+Home before running a command in a local Windows shell", async () => {
      const history = historyWith();
      let assist: { run: (text: string) => boolean } | null = null;
      backend.start.mockImplementationOnce(() => Promise.resolve(7));
      render(
        <PlatformContext.Provider value="windows">
          <TerminalView
            target={{ type: "local" }}
            active
            onTitle={() => {}}
            onExit={() => {}}
            history={history}
            registerAssistTarget={(target) => ((assist = target), () => {})}
          />
        </PlatformContext.Provider>,
      );
      await settle();
      act(() => void assist!.run('Select-String -Path * -Pattern "192.168.2"'));
      expect(backend.write).toHaveBeenLastCalledWith(7, '\x1b[1;5F\x1b[1;5HSelect-String -Path * -Pattern "192.168.2"\r');
      expect(history.recent("local", 5)).toEqual(['Select-String -Path * -Pattern "192.168.2"']);
    });

    it("refuses to run a command at a password prompt or in a full-screen program", async () => {
      const history = historyWith();
      let assist: { run: (text: string) => boolean } | null = null;
      await renderView({ history, registerAssistTarget: (target) => ((assist = target), () => {}) });
      backend.write.mockClear();
      act(() => void (term().line = "[sudo] password for jorge: "));
      expect(assist!.run("uptime")).toBe(false);
      act(() => void (term().line = "$ "));
      act(() => void (term().bufferType = "alternate"));
      expect(assist!.run("uptime")).toBe(false);
      expect(backend.write).not.toHaveBeenCalled();
      expect(history.recent("local", 5)).toEqual([]);
    });

    it("tells whether the command line is empty, for drops (S4)", async () => {
      let assist: { lineEmpty?: () => boolean } | null = null;
      await renderView({ registerAssistTarget: (target) => ((assist = target), () => {}) });
      act(() => void (term().line = "$ "));
      expect(assist!.lineEmpty!()).toBe(true);
      typeAt("$ ", "ls");
      expect(assist!.lineEmpty!()).toBe(false);
      typeAt("$ ", "\r");
      act(() => void (term().line = "$ "));
      expect(assist!.lineEmpty!()).toBe(true);
      act(() => void (term().line = "[sudo] password for jorge: "));
      expect(assist!.lineEmpty!()).toBe(false);
      act(() => void (term().line = "$ "));
      act(() => void (term().bufferType = "alternate"));
      expect(assist!.lineEmpty!()).toBe(false);
    });

    it("reads an uncertain line from the screen: empty after Ctrl+L or arrows, not after a recalled command", async () => {
      let assist: { lineEmpty?: () => boolean } | null = null;
      await renderView({ registerAssistTarget: (target) => ((assist = target), () => {}) });
      /** A key that changes nothing visible, the screen showing `screen` afterwards. */
      const press = (data: string, screen: string) =>
        act(() => {
          term().line = screen;
          term().type(data);
        });
      press("\x0c", "me@box:~$ "); // Ctrl+L: the screen is cleared, the line stays empty
      expect(assist!.lineEmpty!()).toBe(true);
      press("\x1b[D", "me@box:~$ "); // Left on an empty line
      expect(assist!.lineEmpty!()).toBe(true);
      press("\x1b[A", "me@box:~$ git status"); // Up recalls a command
      expect(assist!.lineEmpty!()).toBe(false);
    });

    it("gives the text the terminal shows, without the line typed at a password prompt", async () => {
      let assist: { screen?: (maxRows: number) => string } | null = null;
      await renderView({ registerAssistTarget: (target) => ((assist = target), () => {}) });
      act(() => void (term().line = "me@box:~$ ls"));
      expect(assist!.screen!(1000)).toBe("me@box:~$ ls\n");
      act(() => void (term().line = "[sudo] password for jorge: "));
      expect(assist!.screen!(1000)).toBe("");
    });

    it("refuses to run a command with line breaks or control characters", async () => {
      let assist: { run: (text: string) => boolean } | null = null;
      await renderView({ registerAssistTarget: (target) => ((assist = target), () => {}) });
      act(() => void (term().line = "$ "));
      backend.write.mockClear();
      for (const text of ["ls\nrm -rf ~", "ls\r", "vim\x1b:!id\r", "a\x03b", "x\u2028y", "\x9b2J"]) {
        expect(assist!.run(text), JSON.stringify(text)).toBe(false);
      }
      expect(backend.write).not.toHaveBeenCalled();
    });

    it("never records nor suggests at a password prompt", async () => {
      const history = historyWith("hunter2-is-not-a-command");
      const { container } = await renderView({ history });
      act(() => void (term().line = "[sudo] password for jorge: "));
      act(() => term().type("hunter2"));
      expect(ghost(container)).toBeNull();
      act(() => term().type("\r"));
      expect(history.recent("local", 5)).toEqual(["hunter2-is-not-a-command"]);
    });

    it("never records nor suggests in full-screen programs", async () => {
      const history = historyWith("git status");
      const { container } = await renderView({ history });
      act(() => void (term().bufferType = "alternate"));
      typeAt("", "git st");
      expect(ghost(container)).toBeNull();
      act(() => term().type(":wq\r"));
      expect(history.recent("local", 5)).toEqual(["git status"]);
    });

    it("does not record commands other panes broadcast to this one", async () => {
      const history = historyWith();
      let write: (data: string) => void = () => {};
      await renderView({ history, registerWriter: (w) => ((write = w), () => {}) });
      act(() => write("uptime\r"));
      expect(backend.write).toHaveBeenLastCalledWith(7, "uptime\r");
      expect(history.recent("local", 5)).toEqual([]);
    });

    describe("AI completion seam", () => {
      afterEach(() => vi.useRealTimers());
      const aiOn = { ...DEFAULT_SETTINGS, aiSuggestions: true, aiHistoryContext: 2 };

      it("asks the AI only when the history has nothing, after a pause, and shows its answer", async () => {
        vi.useFakeTimers();
        const aiSuggest = vi.fn(async ({ line }: { line: string }) => `${line} -o wide`);
        backend.start.mockImplementationOnce(() => Promise.resolve(7));
        const history = historyWith("ls -la", "kubectl apply -f x.yaml");
        const { container } = render(
          <TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} history={history} settings={aiOn} aiSuggest={aiSuggest} />,
        );
        await act(() => vi.advanceTimersByTimeAsync(10));
        typeAt("$ ", "ls");
        await act(() => vi.advanceTimersByTimeAsync(1000));
        expect(aiSuggest).not.toHaveBeenCalled();
        act(() => term().type("\x15"));
        typeAt("$ ", "kubectl get p");
        await act(() => vi.advanceTimersByTimeAsync(200));
        typeAt("$ kubectl get p", "o");
        await act(() => vi.advanceTimersByTimeAsync(399));
        expect(aiSuggest).not.toHaveBeenCalled();
        await act(() => vi.advanceTimersByTimeAsync(1));
        expect(aiSuggest).toHaveBeenCalledTimes(1);
        expect(aiSuggest).toHaveBeenCalledWith({
          line: "kubectl get po",
          hostKey: "local",
          cwd: null,
          history: ["ls -la", "kubectl apply -f x.yaml"],
        });
        // The answer arrives, then the next frame (faked with the timers here) draws it.
        await act(() => vi.advanceTimersByTimeAsync(16));
        expect(ghost(container)).toBe(" -o wide");
      });

      it("never sends nor records what is typed at a password prompt in another language", async () => {
        vi.useFakeTimers();
        const aiSuggest = vi.fn(async ({ line }: { line: string }) => `${line}x`);
        backend.start.mockImplementationOnce(() => Promise.resolve(7));
        const history = historyWith();
        render(
          <TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} history={history} settings={aiOn} aiSuggest={aiSuggest} />,
        );
        await act(() => vi.advanceTimersByTimeAsync(10));
        for (const prompt of ["[sudo] contraseña para jorge: ", "[sudo] jorge 的密码："]) {
          act(() => void (term().line = prompt));
          act(() => term().type("hunter2"));
          await act(() => vi.advanceTimersByTimeAsync(1000));
          act(() => term().type("\r"));
        }
        expect(aiSuggest).not.toHaveBeenCalled();
        expect(history.recent("local", 5)).toEqual([]);
      });

      it("never sends a line typed with a leading space (kept out of history) to the AI", async () => {
        vi.useFakeTimers();
        const aiSuggest = vi.fn(async ({ line }: { line: string }) => `${line}x`);
        backend.start.mockImplementationOnce(() => Promise.resolve(7));
        render(
          <TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} history={historyWith()} settings={aiOn} aiSuggest={aiSuggest} />,
        );
        await act(() => vi.advanceTimersByTimeAsync(10));
        typeAt("$ ", " export TOKEN=abc");
        await act(() => vi.advanceTimersByTimeAsync(1000));
        expect(aiSuggest).not.toHaveBeenCalled();
      });

      it("ignores an answer that arrives after the line changed, and never asks when AI suggestions are off", async () => {
        vi.useFakeTimers();
        let answer: (text: string) => void = () => {};
        const aiSuggest = vi.fn(() => new Promise<string | null>((resolve) => (answer = resolve)));
        backend.start.mockImplementationOnce(() => Promise.resolve(7));
        const { container, rerender } = render(
          <TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} history={historyWith()} settings={aiOn} aiSuggest={aiSuggest} />,
        );
        await act(() => vi.advanceTimersByTimeAsync(10));
        typeAt("$ ", "terraform pl");
        await act(() => vi.advanceTimersByTimeAsync(400));
        typeAt("$ terraform pl", "a");
        await act(async () => answer("terraform plan -out=tf.plan"));
        expect(ghost(container)).toBeNull();
        rerender(
          <TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} settings={DEFAULT_SETTINGS} aiSuggest={aiSuggest} />,
        );
        aiSuggest.mockClear();
        typeAt("$ terraform pla", "n");
        await act(() => vi.advanceTimersByTimeAsync(1000));
        expect(aiSuggest).not.toHaveBeenCalled();
      });
    });
  });

  describe("moving to another window", () => {
    const running = async () => {
      let emit: (event: unknown) => void = () => {};
      backend.start.mockImplementation((_options, onEvent) => {
        emit = onEvent as (event: unknown) => void;
        return Promise.resolve(5);
      });
      let detach: import("./TerminalView").PaneDetach | null = null;
      const onSession = vi.fn();
      const view = render(
        <TerminalView
          target={{ type: "local" }}
          active
          onTitle={() => {}}
          onExit={() => {}}
          onSession={onSession}
          registerDetach={(d) => ((detach = d), () => {})}
        />,
      );
      await vi.waitFor(() => expect(onSession).toHaveBeenCalledWith(5));
      return { emit: (event: unknown) => act(async () => emit(event)), detach: () => detach!(), view };
    };

    it("lets its session go with what it showed, once the last event before the move came, and does not end it", async () => {
      moves.detachTerminal.mockClear();
      const { emit, detach, view } = await running();
      await emit({ event: "tap", data: 42 });
      await emit({ event: "output", data: "hello" });
      const moved = detach();
      await vi.waitFor(() => expect(moves.detachTerminal).toHaveBeenCalledWith(42));
      // Output already on its way to this window still belongs to it.
      await emit({ event: "output", data: " world" });
      await emit({ event: "detached" });
      const result = await moved;
      expect(result?.adoption).toEqual({ sessionId: 5, tap: 42, content: expect.stringContaining("hello world") });
      backend.close.mockClear();
      view.unmount();
      expect(backend.close).not.toHaveBeenCalled();
    });

    it("takes its session back when the move fails, and ends it again when closed", async () => {
      moves.attachTerminal.mockClear();
      const { emit, detach, view } = await running();
      await emit({ event: "tap", data: 8 });
      const moved = detach();
      await vi.waitFor(() => expect(moves.detachTerminal).toHaveBeenCalledWith(8));
      await emit({ event: "detached" });
      (await moved)!.undo();
      expect(moves.attachTerminal).toHaveBeenCalledWith(8, expect.any(Function));
      backend.close.mockClear();
      view.unmount();
      expect(backend.close).toHaveBeenCalledWith(5);
    });

    it("has nothing to move while its session is not running", async () => {
      moves.detachTerminal.mockClear();
      let detach: import("./TerminalView").PaneDetach | null = null;
      render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} registerDetach={(d) => ((detach = d), () => {})} />);
      await vi.waitFor(() => expect(backend.start).toHaveBeenCalled());
      await expect(detach!()).resolves.toBeNull();
      expect(moves.detachTerminal).not.toHaveBeenCalled();
    });

    it("prints what the pane showed last session, dimmed and marked, before its new shell starts", async () => {
      let writtenAtStart = "";
      backend.start.mockImplementationOnce(() => {
        writtenAtStart = lastTerm().written.join("");
        return new Promise<number>(() => {});
      });
      render(
        <TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} restoredScreen={"old line\x1b]52;c;eA==\x07"} />,
      );
      await vi.waitFor(() => expect(writtenAtStart).not.toBe(""));
      expect(writtenAtStart).toContain("\x1b[2mold line\r\n\x1b[0m");
      expect(writtenAtStart).toContain("— restored from last session —");
      expect(writtenAtStart).not.toContain("]52;");
    });

    it("prints nothing of a last session when there is none (regression)", async () => {
      let writtenAtStart: string | null = null;
      backend.start.mockImplementationOnce(() => {
        writtenAtStart = lastTerm().written.join("");
        return new Promise<number>(() => {});
      });
      render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} />);
      await vi.waitFor(() => expect(writtenAtStart).not.toBeNull());
      expect(writtenAtStart).not.toContain("restored from last session");
    });

    it("takes a session moved from another window instead of starting one, showing what it showed there", async () => {
      backend.start.mockClear();
      backend.resize.mockClear();
      moves.attachTerminal.mockClear();
      const onSession = vi.fn();
      render(
        <TerminalView
          target={{ type: "local" }}
          active
          onTitle={() => {}}
          onExit={() => {}}
          onSession={onSession}
          adopt={{ sessionId: 7, tap: 9, content: "BEFORE THE MOVE" }}
        />,
      );
      await vi.waitFor(() => expect(moves.attachTerminal).toHaveBeenCalledWith(9, expect.any(Function)));
      expect(backend.start).not.toHaveBeenCalled();
      expect(onSession).toHaveBeenCalledWith(7);
      expect(lastTerm().written.join("")).toContain("BEFORE THE MOVE");
      expect(backend.resize).toHaveBeenCalledWith(7, expect.any(Number), expect.any(Number));
      const onEvent = moves.attachTerminal.mock.calls[0][1];
      await act(async () => onEvent({ event: "output", data: "after the move" }));
      expect(lastTerm().written.join("")).toContain("after the move");
    });
  });

  describe("terminal sharing", () => {
    const shared = async () => {
      let emit: (event: unknown) => void = () => {};
      backend.start.mockImplementation((_options, onEvent) => {
        emit = onEvent as (event: unknown) => void;
        return Promise.resolve(5);
      });
      let pane: import("../share/sharePane").SharePane | null = null;
      const onExit = vi.fn();
      render(
        <TerminalView
          target={{ type: "local" }}
          active
          onTitle={() => {}}
          onExit={onExit}
          registerSharePane={(p) => ((pane = p), () => {})}
        />,
      );
      await vi.waitFor(() => expect(backend.start).toHaveBeenCalled());
      return { emit: (event: unknown) => act(async () => emit(event)), pane: () => pane!, onExit };
    };

    it("learns its tap and output numbers without taking them for the end of the session", async () => {
      const { emit, pane, onExit } = await shared();
      expect(pane().tap()).toBeNull();
      await emit({ event: "tap", data: 42 });
      await emit({ event: "sharedOutput", data: { data: "hello", seq: 3 } });
      expect(onExit).not.toHaveBeenCalled();
      expect(pane().tap()).toBe(42);
      expect(lastTerm().written).toContain("hello");
      expect(lastTerm().written).not.toContain("42");
    });

    it("serializes the screen and the chosen history, saying which output they cover", async () => {
      const { emit, pane } = await shared();
      await emit({ event: "tap", data: 1 });
      await emit({ event: "sharedOutput", data: { data: "abc", seq: 7 } });
      lastTerm().line = "$ ";
      await expect(pane().snapshot(1000)).resolves.toEqual({
        coversSeq: 7,
        screen: "SCREEN:$ ",
        full: expect.stringMatching(/^FULL\(1000\):.*abc/),
      });
      await expect(pane().snapshot("screen")).resolves.toEqual({ coversSeq: 7, screen: null, full: "SCREEN:$ " });
    });

    it("types a viewer's keys into the session without reporting or recording them as the user's", async () => {
      const onInput = vi.fn();
      const onCommand = vi.fn();
      let pane: import("../share/sharePane").SharePane | null = null;
      backend.start.mockImplementation(() => Promise.resolve(9));
      render(
        <TerminalView
          target={{ type: "local" }}
          active
          onTitle={() => {}}
          onExit={() => {}}
          onInput={onInput}
          onCommand={onCommand}
          registerSharePane={(p) => ((pane = p), () => {})}
        />,
      );
      await vi.waitFor(() => expect(backend.start).toHaveBeenCalled());
      await act(async () => {});
      const before = pane!.sharerTypedAt();
      pane!.inject("ls\r");
      expect(backend.write).toHaveBeenCalledWith(9, "ls\r");
      expect(onInput).not.toHaveBeenCalled();
      expect(onCommand).not.toHaveBeenCalled();
      expect(pane!.sharerTypedAt()).toBe(before);
      lastTerm().type("x");
      expect(pane!.sharerTypedAt()).toBeGreaterThan(before);
    });
  });

  describe("highlight rule actions (S3)", () => {
    const sentData = () => (backend.write.mock.calls as unknown as [number, string][]).map(([, data]) => data);
    const connect = async (props: Partial<import("react").ComponentProps<typeof TerminalView>> = {}) => {
      let emit: (msg: import("./backend").TerminalEvent) => void = () => {};
      backend.start.mockImplementationOnce((_options, onEvent) => {
        emit = onEvent as typeof emit;
        return Promise.resolve(7);
      });
      const onInput = vi.fn();
      render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} onInput={onInput} {...props} />);
      await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
      return { onInput, emit: (msg: import("./backend").TerminalEvent) => act(() => emit(msg)) };
    };

    it("types a send-text action into its own pane only, with \\n as Enter", async () => {
      const { onInput } = await connect();
      act(() => ruleEngine.onAction!(0, { kind: "send", text: "y\\n" }, "Overwrite? [y/N]"));
      expect(sentData()).toEqual(["y\r"]);
      // Never handed to multi-execution (or the macro recorder).
      expect(onInput).not.toHaveBeenCalled();
    });

    it("plays a play-macro action into its own pane, and skips a macro that no longer exists", async () => {
      const macro: import("../macros/macros").Macro = { id: "m1", name: "Deploy", steps: [{ kind: "send", text: "deploy\\r" }] };
      const triggerMacro = vi.fn((id: string) => (id === "m1" ? macro : undefined));
      const { onInput } = await connect({ triggerMacro });
      await act(async () => ruleEngine.onAction!(0, { kind: "macro", macroId: "gone" }, "line"));
      expect(sentData()).toEqual([]);
      await act(async () => ruleEngine.onAction!(0, { kind: "macro", macroId: "m1" }, "line"));
      expect(sentData()).toEqual(["deploy\r"]);
      expect(onInput).not.toHaveBeenCalled();
      expect(triggerMacro.mock.calls.map(([id]) => id)).toEqual(["gone", "m1"]);
    });

    it("sends nothing before the session is open", async () => {
      backend.start.mockImplementationOnce(() => new Promise<number>(() => {}));
      render(<TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={() => {}} />);
      await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
      act(() => ruleEngine.onAction!(0, { kind: "send", text: "y" }, "line"));
      expect(sentData()).toEqual([]);
    });
  });
});

describe("ZMODEM transfers", () => {
  const started = async (settings = DEFAULT_SETTINGS) => {
    let emit: (msg: import("./backend").TerminalEvent) => void = () => {};
    backend.start.mockImplementationOnce((_options, onEvent) => {
      emit = onEvent as typeof emit;
      return Promise.resolve(7);
    });
    const onExit = vi.fn();
    const view = render(
      <TerminalView target={{ type: "local" }} active onTitle={() => {}} onExit={onExit} settings={settings} />,
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    act(() => emit({ event: "tap", data: 42 }));
    return { emit: (msg: import("./backend").TerminalEvent) => act(() => emit(msg)), onExit, view };
  };
  const calls = (command: string) => vi.mocked(invoke).mock.calls.filter(([name]) => name === command);

  it("asks for a folder when sz starts and receives into it, without ending the session", async () => {
    dialog.open.mockResolvedValueOnce("/home/me/Downloads/in");
    const { emit, onExit } = await started();
    emit({ event: "zmodem", data: { phase: "offer", direction: "receive" } });
    await vi.waitFor(() => expect(calls("zmodem_receive")).toEqual([["zmodem_receive", { tap: 42, folder: "/home/me/Downloads/in" }]]));
    expect(dialog.open).toHaveBeenCalledWith(expect.objectContaining({ directory: true, multiple: false, title: "Save the files sz sends in" }));
    expect(onExit).not.toHaveBeenCalled();
  });

  it("asks for files when rz starts and sends them", async () => {
    dialog.open.mockResolvedValueOnce(["/a/one.bin", "/a/two.txt"]);
    const { emit } = await started();
    emit({ event: "zmodem", data: { phase: "offer", direction: "send" } });
    await vi.waitFor(() =>
      expect(calls("zmodem_send")).toEqual([["zmodem_send", { tap: 42, paths: ["/a/one.bin", "/a/two.txt"] }]]),
    );
    expect(dialog.open).toHaveBeenCalledWith(expect.objectContaining({ directory: false, multiple: true }));
  });

  it("declines the transfer when the picker is closed", async () => {
    dialog.open.mockResolvedValueOnce(null);
    const { emit } = await started();
    emit({ event: "zmodem", data: { phase: "offer", direction: "receive" } });
    await vi.waitFor(() => expect(calls("zmodem_cancel")).toEqual([["zmodem_cancel", { tap: 42 }]]));
    expect(calls("zmodem_receive")).toEqual([]);
  });

  it("shows the progress with Cancel, then the result", async () => {
    const { emit } = await started();
    emit({ event: "zmodem", data: { phase: "progress", direction: "receive", file: "report.bin", bytes: 512, total: 2048 } });
    expect(screen.getByRole("status").textContent).toContain("Receiving report.bin · 512 B of 2.0 KB");
    expect((screen.getByRole("progressbar") as HTMLProgressElement).value).toBe(25);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(calls("zmodem_cancel")).toEqual([["zmodem_cancel", { tap: 42 }]]));
    emit({ event: "zmodem", data: { phase: "done", direction: "receive", files: ["/home/me/in/report.bin"] } });
    expect(screen.getByRole("status").textContent).toContain("Received 1 file into /home/me/in");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("declines the transfer and says why when it cannot start", async () => {
    dialog.open.mockResolvedValueOnce(["/gone.bin"]);
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === "zmodem_send") throw "could not open /gone.bin: No such file or directory";
      return true;
    });
    try {
      const { emit } = await started();
      emit({ event: "zmodem", data: { phase: "offer", direction: "send" } });
      await vi.waitFor(() => expect(calls("zmodem_cancel")).toEqual([["zmodem_cancel", { tap: 42 }]]));
      expect(screen.getByRole("status").textContent).toContain("Transfer failed: could not open /gone.bin");
    } finally {
      vi.mocked(invoke).mockImplementation(async () => true);
    }
  });

  it("shows why a transfer failed", async () => {
    const { emit } = await started();
    emit({ event: "zmodem", data: { phase: "failed", direction: "send", message: "the other end cancelled the transfer", files: [] } });
    expect(screen.getByRole("status").textContent).toContain("Transfer failed: the other end cancelled the transfer");
  });

  it("tells the backend whether ZMODEM is on, as the setting changes", async () => {
    const { view } = await started();
    expect(calls("zmodem_enabled").slice(-1)[0]).toEqual(["zmodem_enabled", { enabled: true }]);
    view.rerender(
      <TerminalView
        target={{ type: "local" }}
        active
        onTitle={() => {}}
        onExit={() => {}}
        settings={{ ...DEFAULT_SETTINGS, zmodem: false }}
      />,
    );
    expect(calls("zmodem_enabled").slice(-1)[0]).toEqual(["zmodem_enabled", { enabled: false }]);
  });
});
