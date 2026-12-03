import { describe, expect, it } from "vitest";
import {
  LAYOUT_HISTORY_VERSION,
  LAYOUT_SNAPSHOT_INTERVAL_MS,
  MAX_LAYOUT_SNAPSHOTS,
  parseLayoutHistory,
  recordLayout,
  removeLayoutSnapshot,
  serializeLayoutHistory,
  summarizeLayout,
  type LayoutSnapshot,
} from "./layoutHistory";
import type { SavedTab, TabsDocument } from "./tabsPersist";

const tab = (id: string, extra: Partial<SavedTab> = {}): SavedTab => ({
  source: { target: { type: "local" } },
  layout: { kind: "pane", id },
  focused: id,
  panes: {},
  ...extra,
});
const doc = (tabs: SavedTab[], active = 0): TabsDocument => ({ version: 1, active, tabs });
const MIN = 60_000;
const T0 = 1_000_000_000_000;

describe("recording the layout", () => {
  it("takes the first snapshot at once", () => {
    expect(recordLayout([], doc([tab("p1")]), T0)).toEqual([{ at: T0, tabs: doc([tab("p1")]) }]);
  });

  it("keeps no snapshot of a window without tabs", () => {
    expect(recordLayout([], doc([]), T0)).toBeNull();
  });

  it("takes no snapshot when only the focus changed", () => {
    const split = tab("p1", {
      layout: { kind: "split", id: "s1", direction: "row", ratio: 0.5, a: { kind: "pane", id: "p1" }, b: { kind: "pane", id: "p2" } },
    });
    const history = recordLayout([], doc([split, tab("p3")], 0), T0)!;
    const refocused = doc([{ ...split, focused: "p2" }, tab("p3")], 1);
    expect(recordLayout(history, refocused, T0 + 60 * MIN)).toBeNull();
  });

  it.each<[string, TabsDocument]>([
    ["a tab is added", doc([tab("p1"), tab("p2")])],
    [
      "a pane is split",
      doc([tab("p1", { layout: { kind: "split", id: "s1", direction: "row", ratio: 0.5, a: { kind: "pane", id: "p1" }, b: { kind: "pane", id: "p2" } } })]),
    ],
    ["the tab joins a group", doc([tab("p1", { group: { name: "Work", color: "#ff0000" } })])],
    ["a pane's folder changes", doc([tab("p1", { panes: { p1: { cwd: "/srv" } } })])],
  ])("takes a snapshot when %s", (_name, changed) => {
    const history = recordLayout([], doc([tab("p1")]), T0)!;
    expect(recordLayout(history, changed, T0 + LAYOUT_SNAPSHOT_INTERVAL_MS)).toEqual([
      { at: T0 + LAYOUT_SNAPSHOT_INTERVAL_MS, tabs: changed },
      ...history,
    ]);
  });

  it("takes no snapshot when only a tab's title changed", () => {
    const first = recordLayout([], doc([tab("p1", { title: "bash" })]), T0)!;
    expect(recordLayout(first, doc([tab("p1", { title: "✳ Claude Code" })]), T0 + 10 * MIN)).toBeNull();
  });

  it("takes at most one snapshot every few minutes", () => {
    const history = recordLayout([], doc([tab("p1")]), T0)!;
    const changed = doc([tab("p1"), tab("p2")]);
    expect(LAYOUT_SNAPSHOT_INTERVAL_MS).toBeGreaterThanOrEqual(2 * MIN);
    expect(recordLayout(history, changed, T0 + LAYOUT_SNAPSHOT_INTERVAL_MS - 1)).toBeNull();
    expect(recordLayout(history, changed, T0 + LAYOUT_SNAPSHOT_INTERVAL_MS)).toHaveLength(2);
  });

  it(`keeps the last ${MAX_LAYOUT_SNAPSHOTS} snapshots, dropping the oldest`, () => {
    let history: LayoutSnapshot[] = [];
    for (let i = 0; i <= MAX_LAYOUT_SNAPSHOTS; i++) {
      const tabs = Array.from({ length: i + 1 }, (_, n) => tab(`p${n}`));
      history = recordLayout(history, doc(tabs), T0 + i * LAYOUT_SNAPSHOT_INTERVAL_MS)!;
    }
    expect(MAX_LAYOUT_SNAPSHOTS).toBe(20);
    expect(history).toHaveLength(MAX_LAYOUT_SNAPSHOTS);
    expect(history[0].tabs.tabs).toHaveLength(MAX_LAYOUT_SNAPSHOTS + 1);
    expect(history[MAX_LAYOUT_SNAPSHOTS - 1].at).toBe(T0 + LAYOUT_SNAPSHOT_INTERVAL_MS);
  });
});

describe("layout history file", () => {
  const history: LayoutSnapshot[] = [
    { at: T0 + 2, tabs: doc([tab("p1"), tab("p2")]) },
    { at: T0 + 1, tabs: doc([tab("p1")]) },
  ];

  it("reads back what it writes", () => {
    expect(parseLayoutHistory(serializeLayoutHistory(history))).toEqual(history);
    expect(JSON.parse(serializeLayoutHistory(history)).version).toBe(LAYOUT_HISTORY_VERSION);
  });

  it.each([
    ["no file", null],
    ["a bad file", "{not json"],
    ["a tab sets file", JSON.stringify({ version: 1, sets: [] })],
    ["another version", JSON.stringify({ version: 2, snapshots: [] })],
  ])("reads %s as no snapshots", (_name, json) => {
    expect(parseLayoutHistory(json)).toEqual([]);
  });

  it("drops bad snapshots and passwords through the tabs.json sanitizer, newest first, at most 20", () => {
    const ssh = {
      source: { target: { type: "ssh", host: "h", port: 22, username: "u", auth: { method: "password", password: "hunter2" } } },
      layout: { kind: "pane", id: "p" },
      focused: "p",
      panes: {},
    };
    const many = Array.from({ length: 25 }, (_, i) => ({ at: T0 + 100 + i, tabs: doc([tab("p1")]) }));
    const json = JSON.stringify({
      version: 1,
      snapshots: [{ at: T0, tabs: { version: 1, active: 0, tabs: [ssh] } }, { at: "x", tabs: doc([tab("p1")]) }, { at: T0 + 1, tabs: "x" }, "junk", ...many],
    });
    const read = parseLayoutHistory(json);
    expect(read).toHaveLength(MAX_LAYOUT_SNAPSHOTS);
    expect(read[0].at).toBe(T0 + 124);
    expect(JSON.stringify(parseLayoutHistory(JSON.stringify({ version: 1, snapshots: [{ at: T0, tabs: { version: 1, active: 0, tabs: [ssh] } }] })))).not.toContain(
      "hunter2",
    );
  });

  it("removes one snapshot by its time", () => {
    expect(removeLayoutSnapshot(history, T0 + 2)).toEqual([history[1]]);
  });
});

describe("summary of a snapshot", () => {
  it("counts the tabs and names their groups and titles", () => {
    const summary = summarizeLayout(
      doc([
        tab("p1", { source: { sessionId: "s1" }, group: { name: "Work", color: "#ff0000" } }),
        tab("p2", { source: { target: { type: "ssh", host: "srv", port: 22, username: "bob", auth: { method: "agent" } } }, group: { name: "Work", color: "#ff0000" } }),
        tab("p3", { source: { sessionId: "gone" }, group: { name: "Ops", color: "#00ff00" } }),
        tab("p4"),
      ]),
      (id) => (id === "s1" ? "Prod" : null),
    );
    expect(summary).toMatchObject({ tabs: 4, groups: ["Work", "Ops"], titles: ["Prod", "bob@srv", "Local shell"] });
  });

  it("describes each tab: its title, group, folders, panes and AI tool", () => {
    const split = { kind: "split", id: "s", direction: "row", ratio: 0.5, a: { kind: "pane", id: "p1" }, b: { kind: "pane", id: "p2" } } as const;
    const { details } = summarizeLayout(
      doc([
        tab("p1", { title: "✳ Fix the build", layout: split, group: { name: "Work" }, panes: { p1: { cwd: "/src/app" }, p2: { cwd: "/src/app" } }, dev: { pane: "p1", cli: "claude" } }),
        tab("p3", { source: { sessionId: "s1" } }),
        tab("p4", { source: { sessionId: "gone" } }),
      ]),
      (id) => (id === "s1" ? "Prod" : null),
    );
    expect(details).toEqual([
      { title: "✳ Fix the build", group: "Work", folders: ["/src/app"], panes: 2, cli: "claude" },
      { title: "Prod", group: null, folders: [], panes: 1, cli: null },
      { title: null, group: null, folders: [], panes: 1, cli: null },
    ]);
  });
});
