import { describe, expect, it } from "vitest";
import { TOOLBAR_COLORS } from "../toolbar/toolbarColor";
import { initialTabs, tabsReducer, type Tab, type TabsState } from "./tabs";
import { cleanGroupName, groupRuns, nextGroupColor } from "./tabGroups";

const local = { type: "local" } as const;

/** Tabs tab-1.. opened in order, the first ones put in groups as `groups` says (null: none). */
function withTabs(groups: (string | null)[]): TabsState {
  let state = initialTabs;
  for (const _ of groups) state = tabsReducer(state, { type: "open", target: local });
  groups.forEach((name, i) => {
    if (name) state = { ...state, tabs: state.tabs.map((t, j) => (j === i ? { ...t, group: { name, color: "#2e86de" } } : t)) };
  });
  return state;
}
const order = (s: TabsState) => s.tabs.map((t) => `${t.key}${t.group ? `:${t.group.name}` : ""}`);

describe("cleanGroupName", () => {
  it("trims the name and refuses an empty or too long one", () => {
    expect(cleanGroupName("  proyecto1 ")).toBe("proyecto1");
    expect(cleanGroupName("   ")).toBeNull();
    expect(cleanGroupName("x".repeat(81))).toBeNull();
  });
});

describe("nextGroupColor", () => {
  it("gives the first colour no group uses, and starts over when all are used", () => {
    const tab = (color: string) => ({ group: { name: color, color } }) as Tab;
    expect(nextGroupColor([])).toBe(TOOLBAR_COLORS[0][1]);
    expect(nextGroupColor([tab(TOOLBAR_COLORS[0][1])])).toBe(TOOLBAR_COLORS[1][1]);
    expect(nextGroupColor(TOOLBAR_COLORS.map(([, c]) => tab(c)))).toBe(TOOLBAR_COLORS[0][1]);
  });

  it("follows the order, the single colour or no colour that Settings choose", () => {
    const tab = (color: string) => ({ group: { name: color, color } }) as Tab;
    const order = ["#16a085", "#c0392b"];
    expect(nextGroupColor([], "cycle", order)).toBe("#16a085");
    expect(nextGroupColor([tab("#16a085")], "cycle", order)).toBe("#c0392b");
    expect(nextGroupColor([tab("#16a085"), tab("#c0392b")], "cycle", order)).toBe("#16a085");
    expect(nextGroupColor([tab("#16a085")], "same", order)).toBe("#16a085");
    expect(nextGroupColor([], "none", order)).toBeUndefined();
    expect(nextGroupColor([], "cycle", [])).toBeUndefined();
  });
});

describe("groupRuns", () => {
  it("splits the tabs into groups and ungrouped tabs, in order", () => {
    const { tabs } = withTabs(["a", "a", null, "b"]);
    expect(groupRuns(tabs).map((run) => [run.group?.name ?? null, run.tabs.map((t) => t.key)])).toEqual([
      ["a", ["tab-1", "tab-2"]],
      [null, ["tab-3"]],
      ["b", ["tab-4"]],
    ]);
  });
});

describe("tab groups in the reducer", () => {
  it("puts a tab in a new group with the given name and colour, above the tabs in no group (PLX-36)", () => {
    const state = tabsReducer(withTabs([null, null]), { type: "setGroup", key: "tab-2", name: "proyecto1", color: "#c0392b" });
    expect(state.tabs[0].group).toEqual({ name: "proyecto1", color: "#c0392b" });
    expect(order(state)).toEqual(["tab-2:proyecto1", "tab-1"]);
  });

  it("a new group goes after the existing groups and before the first tab in no group", () => {
    const state = tabsReducer(withTabs(["a", null, "b", null]), { type: "setGroup", key: "tab-4", name: "c" });
    expect(order(state)).toEqual(["tab-1:a", "tab-4:c", "tab-2", "tab-3:b"]);
  });

  it("a tab already above every tab in no group stays where it is when its new group is made", () => {
    const state = tabsReducer(withTabs(["a", null, null]), { type: "setGroup", key: "tab-2", name: "c" });
    expect(order(state)).toEqual(["tab-1:a", "tab-2:c", "tab-3"]);
  });

  it("a grouped tab put in a new group keeps its place above the tabs in no group, never splitting its old group", () => {
    const first = tabsReducer(withTabs(["a", "a", null]), { type: "setGroup", key: "tab-1", name: "c" });
    expect(order(first)).toEqual(["tab-1:c", "tab-2:a", "tab-3"]);
    const middle = tabsReducer(withTabs(["a", "a", "a", null]), { type: "setGroup", key: "tab-2", name: "c" });
    expect(order(middle)).toEqual(["tab-1:a", "tab-3:a", "tab-2:c", "tab-4"]);
  });

  it("adds a tab to an existing group (whatever the case) at its end, with the group's name and colour", () => {
    const state = tabsReducer(withTabs(["Web", null, "Web", null]), { type: "setGroup", key: "tab-4", name: "web", color: "#000000" });
    expect(order(state)).toEqual(["tab-1:Web", "tab-3:Web", "tab-4:Web", "tab-2"]);
    expect(state.tabs[2].group).toEqual({ name: "Web", color: "#2e86de" });
  });

  it("takes a tab out of its group, after the group's other tabs", () => {
    const state = tabsReducer(withTabs(["a", "a", "a"]), { type: "setGroup", key: "tab-1", name: null });
    expect(order(state)).toEqual(["tab-2:a", "tab-3:a", "tab-1"]);
  });

  it("renames a group, refusing the name of another group", () => {
    const renamed = tabsReducer(withTabs(["a", "a", "b"]), { type: "renameGroup", name: "a", to: "proyecto1" });
    expect(order(renamed)).toEqual(["tab-1:proyecto1", "tab-2:proyecto1", "tab-3:b"]);
    const taken = withTabs(["a", "b"]);
    expect(tabsReducer(taken, { type: "renameGroup", name: "a", to: "B" })).toBe(taken);
  });

  it("changes the colour of every tab of a group", () => {
    const state = tabsReducer(withTabs(["a", "a", null]), { type: "setGroupColor", name: "a", color: "#27ae60" });
    expect(state.tabs.map((t) => t.group?.color ?? null)).toEqual(["#27ae60", "#27ae60", null]);
  });

  it("folds and unfolds a group in the DEV column, on every tab of it", () => {
    const folded = tabsReducer(withTabs(["a", "a", null]), { type: "setGroupCollapsed", name: "A", collapsed: true });
    expect(folded.tabs.map((t) => t.group?.collapsed ?? null)).toEqual([true, true, null]);
    const unfolded = tabsReducer(folded, { type: "setGroupCollapsed", name: "a", collapsed: false });
    expect(unfolded.tabs.map((t) => t.group ?? null)).toEqual([{ name: "a", color: "#2e86de" }, { name: "a", color: "#2e86de" }, null]);
    expect(tabsReducer(unfolded, { type: "setGroupCollapsed", name: "a", collapsed: false })).toBe(unfolded);
  });

  it("ungroups every tab of a group, keeping their places", () => {
    const state = tabsReducer(withTabs([null, "a", "a"]), { type: "ungroup", name: "a" });
    expect(order(state)).toEqual(["tab-1", "tab-2", "tab-3"]);
  });

  it("a tab dragged between two tabs of a group joins it; dragged out of it, it leaves", () => {
    const joined = tabsReducer(withTabs(["a", "a", null]), { type: "move", key: "tab-3", to: 1 });
    expect(order(joined)).toEqual(["tab-1:a", "tab-3:a", "tab-2:a"]);
    const left = tabsReducer(withTabs(["a", "a", null, null]), { type: "move", key: "tab-1", to: 3 });
    expect(order(left)).toEqual(["tab-2:a", "tab-3", "tab-4", "tab-1"]);
  });

  it("a tab moved within its group, to its edge, stays in it", () => {
    const state = tabsReducer(withTabs(["a", "a", "a", null]), { type: "move", key: "tab-1", to: 2 });
    expect(order(state)).toEqual(["tab-2:a", "tab-3:a", "tab-1:a", "tab-4"]);
  });

  it("a tab dropped on a group's name joins it as its first tab", () => {
    const state = tabsReducer(withTabs([null, "a", "a"]), { type: "move", key: "tab-1", to: 0, group: "a" });
    expect(order(state)).toEqual(["tab-1:a", "tab-2:a", "tab-3:a"]);
  });

  it("a grouped tab dragged between two tabs of another group joins that group", () => {
    const state = tabsReducer(withTabs(["a", "b", "b"]), { type: "move", key: "tab-1", to: 1 });
    expect(order(state)).toEqual(["tab-2:b", "tab-1:b", "tab-3:b"]);
  });

  it("moves a whole group before another tab, keeping its tabs' order (PLX-38)", () => {
    const state = tabsReducer(withTabs([null, null, "a", "a"]), { type: "moveGroup", name: "A", before: "tab-1" });
    expect(order(state)).toEqual(["tab-3:a", "tab-4:a", "tab-1", "tab-2"]);
  });

  it("moves a whole group to the end", () => {
    const state = tabsReducer(withTabs(["a", "a", null, "b"]), { type: "moveGroup", name: "a", before: null });
    expect(order(state)).toEqual(["tab-3", "tab-4:b", "tab-1:a", "tab-2:a"]);
  });

  it("a group moved before a tab inside another group lands before that whole group, never splitting it", () => {
    const state = tabsReducer(withTabs(["b", "b", "a"]), { type: "moveGroup", name: "a", before: "tab-2" });
    expect(order(state)).toEqual(["tab-3:a", "tab-1:b", "tab-2:b"]);
  });

  it("moving a group to where it already is, or an unknown group or tab, changes nothing", () => {
    const start = withTabs(["a", "a", null]);
    expect(tabsReducer(start, { type: "moveGroup", name: "a", before: "tab-3" })).toBe(start);
    expect(tabsReducer(start, { type: "moveGroup", name: "zzz", before: null })).toBe(start);
    expect(tabsReducer(start, { type: "moveGroup", name: "a", before: "tab-99" })).toBe(start);
    expect(tabsReducer(start, { type: "moveGroup", name: "a", before: "tab-2" })).toBe(start);
  });

  it("a terminal opened in a group joins it at its end (PLX-39)", () => {
    const state = tabsReducer(withTabs(["a", "a", null]), { type: "open", target: local, group: "A" });
    expect(order(state)).toEqual(["tab-1:a", "tab-2:a", "tab-4:a", "tab-3"]);
    expect(state.activeKey).toBe("tab-4");
  });

  it("a terminal opened in a group that is gone opens at the end, in no group", () => {
    const state = tabsReducer(withTabs([null]), { type: "open", target: local, group: "gone" });
    expect(order(state)).toEqual(["tab-1", "tab-2"]);
  });

  it("the copy of a grouped tab goes at the end of the same group", () => {
    const state = tabsReducer(withTabs(["a", null]), { type: "duplicate", key: "tab-1" });
    expect(order(state)).toEqual(["tab-1:a", "tab-3:a", "tab-2"]);
  });
});
