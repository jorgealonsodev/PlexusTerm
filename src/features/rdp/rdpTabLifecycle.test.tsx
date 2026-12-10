// @vitest-environment jsdom
/**
 * R14a, the lifecycle of an RDP tab in the tab bar: its icon shows connecting (spinner), connected,
 * reconnecting (spinner, attempt in the tooltip), failed (red) and not connected; its menu offers
 * Sign out and Disconnect, only while connected. Terminal tabs keep their marks. RDP tabs join tab
 * groups, tab sets and layout history like other tabs.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { leaf } from "../panes/paneLayout";
import type { RdpTarget } from "../sessions/types";
import { TabBar } from "../tabs/TabBar";
import type { Tab } from "../tabs/tabs";
import { snapshotTabs, serializeTabs, parseTabsDocument, type PersistInput } from "../tabs/tabsPersist";
import { parseTabSets, putTabSet, serializeTabSets } from "../tabs/tabSets";
import { parseLayoutHistory, recordLayout, serializeLayoutHistory, summarizeLayout } from "../tabs/layoutHistory";
import type { RdpTabStatus } from "./rdpSession";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

afterEach(cleanup);

const rdp: RdpTarget = {
  type: "rdp",
  host: "10.0.0.7",
  port: 3389,
  username: "admin",
  domain: "CORP",
  adminSession: false,
  resolution: "fit",
  scale: 100,
  mode: "embedded",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: false,
};
const rdpTab: Tab = { key: "t1", title: "build box", target: rdp, layout: leaf("p1"), focusedPane: "p1", chats: {}, viewers: {} };
const localTab: Tab = { key: "t2", title: "two", target: { type: "local" }, layout: leaf("p2"), focusedPane: "p2", chats: {}, viewers: {} };

function renderBar(status: RdpTabStatus | undefined, extra: Partial<Parameters<typeof TabBar>[0]> = {}) {
  const onRdpSignOut = vi.fn();
  const onRdpDisconnect = vi.fn();
  const result = render(
    <TabBar
      tabs={[rdpTab, localTab]}
      activeKey="t1"
      onActivate={() => {}}
      onNew={() => {}}
      onClose={() => {}}
      rdpStatus={status ? new Map([["t1", status]]) : new Map()}
      onRdpSignOut={onRdpSignOut}
      onRdpDisconnect={onRdpDisconnect}
      {...extra}
    />,
  );
  return { ...result, onRdpSignOut, onRdpDisconnect };
}
const rdpRow = () => screen.getByTitle("build box");
const localRow = () => screen.getByTitle("two");
/** The state mark of a tab's row: its accessible name, and whether it is the spinner or red. */
const mark = (row: HTMLElement) => {
  const icon = row.querySelector<HTMLElement>(".tab__rdp");
  if (!icon) return null;
  return {
    label: icon.getAttribute("aria-label"),
    title: icon.getAttribute("title"),
    spinner: !!icon.querySelector(".tab__busy-ring"),
    failed: icon.classList.contains("tab__rdp--failed"),
  };
};

describe("the icon of an RDP tab (R14a)", () => {
  it("spins while connecting", () => {
    renderBar({ state: "connecting" });
    expect(mark(rdpRow())).toEqual({ label: "Connecting…", title: "Connecting…", spinner: true, failed: false });
  });

  it("shows connected", () => {
    renderBar({ state: "connected" });
    expect(mark(rdpRow())).toEqual({ label: "Connected", title: "Connected", spinner: false, failed: false });
  });

  it("spins while reconnecting, with the attempt number in the tooltip", () => {
    renderBar({ state: "reconnecting", attempt: 3 });
    expect(mark(rdpRow())).toEqual({
      label: "Reconnecting… attempt 3",
      title: "Reconnecting… attempt 3",
      spinner: true,
      failed: false,
    });
  });

  it("turns red when the connection failed", () => {
    renderBar({ state: "failed" });
    expect(mark(rdpRow())).toEqual({ label: "Connection failed", title: "Connection failed", spinner: false, failed: true });
  });

  it("shows not connected after the session ended, and before a restored tab connects", () => {
    renderBar({ state: "closed" });
    expect(mark(rdpRow())).toEqual({ label: "Not connected", title: "Not connected", spinner: false, failed: false });
    cleanup();
    renderBar(undefined);
    expect(mark(rdpRow())?.label).toBe("Not connected");
  });

  it("leaves terminal tabs' marks as they were: no RDP icon, the busy spinner still theirs", () => {
    renderBar({ state: "connecting" }, { busy: new Set(["t2"]) });
    expect(mark(localRow())).toBeNull();
    expect(within(localRow()).getByRole("img", { name: "Working" })).toBeTruthy();
    expect(rdpRow().querySelectorAll(".tab__busy")).toHaveLength(0);
  });
});

describe("Sign out and Disconnect in an RDP tab's menu (R14a)", () => {
  const item = (name: string) => screen.getByRole("menuitem", { name }) as HTMLButtonElement;
  const openMenu = (row: HTMLElement) => fireEvent.contextMenu(row, { clientX: 5, clientY: 5 });

  it("signs out and disconnects a connected tab", () => {
    const { onRdpSignOut, onRdpDisconnect } = renderBar({ state: "connected" });
    openMenu(rdpRow());
    expect(item("Sign out").disabled).toBe(false);
    fireEvent.click(item("Sign out"));
    expect(onRdpSignOut).toHaveBeenCalledWith("t1");
    openMenu(rdpRow());
    expect(item("Disconnect").disabled).toBe(false);
    fireEvent.click(item("Disconnect"));
    expect(onRdpDisconnect).toHaveBeenCalledWith("t1");
  });

  it.each([
    ["connecting", { state: "connecting" }],
    ["reconnecting", { state: "reconnecting", attempt: 2 }],
    ["failed", { state: "failed" }],
    ["not connected", { state: "closed" }],
  ] as [string, RdpTabStatus][])("greys them out while %s, saying why", (_, status) => {
    const { onRdpSignOut, onRdpDisconnect } = renderBar(status);
    openMenu(rdpRow());
    for (const name of ["Sign out", "Disconnect"]) {
      expect([item(name).disabled, item(name).title]).toEqual([true, "The remote desktop is not connected"]);
      fireEvent.click(item(name));
    }
    expect(onRdpSignOut).not.toHaveBeenCalled();
    expect(onRdpDisconnect).not.toHaveBeenCalled();
  });

  it("are offered on RDP tabs only, next to Open in native client", () => {
    renderBar({ state: "connected" }, { onOpenNative: () => {} });
    openMenu(rdpRow());
    const labels = screen.getAllByRole("menuitem").map((i) => i.textContent);
    expect(labels.slice(labels.indexOf("Open in native client"), labels.indexOf("Open in native client") + 3)).toEqual([
      "Open in native client",
      "Sign out",
      "Disconnect",
    ]);
    fireEvent.keyDown(document, { key: "Escape" });
    openMenu(localRow());
    expect(screen.queryByRole("menuitem", { name: "Sign out" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Disconnect" })).toBeNull();
  });
});

describe("RDP tabs in groups, tab sets and layout history (R14a)", () => {
  const grouped: Tab = { ...rdpTab, group: { name: "Servers", color: "#3388ff" } };
  const input: PersistInput = {
    tabs: [grouped, { ...localTab, group: { name: "Servers", color: "#3388ff" } }],
    activeKey: "t1",
    cwdOf: () => null,
    devOf: () => undefined,
    workspaceOf: () => undefined,
  };

  it("keep their group in tabs.json, a tab set and a layout snapshot", () => {
    const doc = snapshotTabs(input);
    expect(doc.tabs[0]).toMatchObject({ source: { target: rdp }, group: { name: "Servers", color: "#3388ff" } });
    expect(parseTabsDocument(serializeTabs(doc))?.tabs[0]).toEqual(doc.tabs[0]);

    const sets = parseTabSets(serializeTabSets(putTabSet([], "Work", doc)));
    expect(sets[0].tabs.tabs[0]).toEqual(doc.tabs[0]);

    const history = parseLayoutHistory(serializeLayoutHistory(recordLayout([], snapshotTabs({ ...input, titleOf: () => "build box" }), 1)!));
    expect(history[0].tabs.tabs[0]).toMatchObject({ source: { target: rdp }, group: { name: "Servers" } });
    expect(summarizeLayout(history[0].tabs, () => null).details[0]).toMatchObject({ title: "build box", group: "Servers" });
  });
});

describe("Send Ctrl+Alt+Del in an RDP tab's menu (R9)", () => {
  const item = (name: string) => screen.getByRole("menuitem", { name }) as HTMLButtonElement;
  const openMenu = (row: HTMLElement) => fireEvent.contextMenu(row, { clientX: 5, clientY: 5 });

  it("sends it to a connected tab, after Disconnect", () => {
    const onRdpCtrlAltDel = vi.fn();
    renderBar({ state: "connected" }, { onRdpCtrlAltDel });
    openMenu(rdpRow());
    const labels = screen.getAllByRole("menuitem").map((i) => i.textContent);
    expect(labels[labels.indexOf("Disconnect") + 1]).toBe("Send Ctrl+Alt+Del");
    fireEvent.click(item("Send Ctrl+Alt+Del"));
    expect(onRdpCtrlAltDel).toHaveBeenCalledWith("t1");
  });

  it("is greyed out while the tab is not connected, and absent on terminal tabs", () => {
    const onRdpCtrlAltDel = vi.fn();
    renderBar({ state: "connecting" }, { onRdpCtrlAltDel });
    openMenu(rdpRow());
    expect([item("Send Ctrl+Alt+Del").disabled, item("Send Ctrl+Alt+Del").title]).toEqual([
      true,
      "The remote desktop is not connected",
    ]);
    fireEvent.click(item("Send Ctrl+Alt+Del"));
    expect(onRdpCtrlAltDel).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    openMenu(localRow());
    expect(screen.queryByRole("menuitem", { name: "Send Ctrl+Alt+Del" })).toBeNull();
  });
});
