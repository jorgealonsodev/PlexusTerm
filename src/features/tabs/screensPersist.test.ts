import { describe, expect, it } from "vitest";
import type { PaneLayout } from "../panes/paneLayout";
import {
  SCREEN_MAX_BYTES,
  SCREEN_MAX_LINES,
  capScreen,
  parseScreensDocument,
  restoredScreenOutput,
  sanitizeScreen,
  screensFor,
  serializeScreens,
  snapshotScreens,
} from "./screensPersist";
import { serializeTabs, type TabsDocument } from "./tabsPersist";

const leaf = (id: string): PaneLayout => ({ kind: "pane", id });
const doc: TabsDocument = {
  version: 1,
  active: 0,
  tabs: [
    {
      source: { target: { type: "local" } },
      layout: { kind: "split", id: "split-pane-2", direction: "row", ratio: 0.5, a: leaf("pane-1"), b: leaf("pane-2") },
      focused: "pane-1",
      panes: {},
    },
  ],
};

describe("sanitizeScreen", () => {
  it("keeps plain text and removes escape sequences and control characters", () => {
    const text = "ok\x1b]52;c;ZXZpbA==\x07 \x1b]0;title\x07\x1b[31mred\x1b[0m\x1bP+q\x1b\\ \x07bell\x00\x08\u009b\r\nnext\ttab";
    expect(sanitizeScreen(text)).toBe("ok red bell\nnext\ttab");
  });

  it("drops lone carriage returns so no line can overwrite another", () => {
    expect(sanitizeScreen("secret\rmasked")).toBe("secretmasked");
  });
});

describe("capScreen", () => {
  it("keeps the last lines only", () => {
    const lines = Array.from({ length: SCREEN_MAX_LINES + 5 }, (_, i) => `line ${i}`);
    const kept = capScreen(lines.join("\n")).split("\n");
    expect(kept).toHaveLength(SCREEN_MAX_LINES);
    expect(kept[0]).toBe("line 5");
    expect(kept[kept.length - 1]).toBe(`line ${SCREEN_MAX_LINES + 4}`);
  });

  it("keeps whole last lines within the byte cap", () => {
    const line = "é".repeat(1000);
    const text = Array.from({ length: 200 }, () => line).join("\n");
    const kept = capScreen(text);
    expect(new TextEncoder().encode(kept).length).toBeLessThanOrEqual(SCREEN_MAX_BYTES);
    expect(kept.split("\n").every((l) => l === line)).toBe(true);
    expect(kept.length).toBeGreaterThan(0);
  });

  it("trims trailing blank lines", () => {
    expect(capScreen("a\nb\n\n\n")).toBe("a\nb");
  });
});

describe("snapshotScreens", () => {
  it("saves the screens of the panes in tabs.json, bound to its exact contents", () => {
    const tabs = serializeTabs(doc);
    const screens = snapshotScreens(tabs, (pane) => (pane === "pane-1" ? "one\x1b]52;c;eA==\x07" : pane === "pane-2" ? "  \n" : null));
    expect(screens).toEqual({ version: 1, tabs, panes: { "pane-1": "one" } });
  });

  it("saves nothing without a tabs.json", () => {
    expect(snapshotScreens(null, () => "x")).toBeNull();
  });
});

describe("parseScreensDocument / screensFor", () => {
  const tabs = serializeTabs(doc);
  const saved = serializeScreens({ version: 1, tabs, panes: { "pane-1": "hello", "pane-9": "x" } });

  it("returns the saved screens when they were taken with this tabs.json", () => {
    expect(screensFor(parseScreensDocument(saved), tabs)).toEqual({ "pane-1": "hello", "pane-9": "x" });
  });

  it("returns none when tabs.json changed since", () => {
    expect(screensFor(parseScreensDocument(saved), `${tabs} `)).toEqual({});
  });

  it("sanitizes and caps what it reads", () => {
    const tampered = JSON.stringify({ version: 1, tabs, panes: { "pane-1": "a\x1b]52;c;eA==\x07b", "pane-2": 3 } });
    expect(screensFor(parseScreensDocument(tampered), tabs)).toEqual({ "pane-1": "ab" });
  });

  it("rejects what is not a screens document", () => {
    expect(parseScreensDocument(null)).toBeNull();
    expect(parseScreensDocument("{")).toBeNull();
    expect(parseScreensDocument(JSON.stringify({ version: 2, tabs, panes: {} }))).toBeNull();
  });
});

describe("restoredScreenOutput", () => {
  it("prints the lines dimmed, then a separator line", () => {
    expect(restoredScreenOutput("a\nb", "— restored —")).toBe("\x1b[2ma\r\nb\r\n\x1b[0m\x1b[2m— restored —\x1b[0m\r\n");
  });

  it("prints nothing for an empty screen", () => {
    expect(restoredScreenOutput("", "— restored —")).toBe("");
  });
});
