// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { leaf } from "../panes/paneLayout";
import { searchablePanes } from "../search/findAll";
import { chatAction, isTerminalPane, tabsReducer, type Tab, type TabsState } from "../tabs/tabs";
import { TabBar } from "../tabs/TabBar";
import type { RdpTarget } from "../sessions/types";

afterEach(cleanup);

const rdp: RdpTarget = {
  type: "rdp",
  host: "win.example.com",
  port: 3389,
  username: "admin",
  adminSession: false,
  resolution: "fit",
  scale: 100,
  mode: "embedded",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: false,
};
const rdpTab: Tab = { key: "t1", title: "rdp admin@win.example.com", target: rdp, layout: leaf("p1"), focusedPane: "p1", chats: {}, viewers: {} };
const localTab: Tab = { key: "t2", title: "two", target: { type: "local" }, layout: leaf("p2"), focusedPane: "p2", chats: {}, viewers: {} };
const state: TabsState = { tabs: [rdpTab, localTab], activeKey: "t1", nextSeq: 3, nextPaneSeq: 3 };

describe("RDP tabs stay out of terminal-only features (R5a)", () => {
  it("are not searched by Find in all tabs", () => {
    const rows = () => [{ text: "secret on the desktop", wrapped: false }];
    const targetOf = vi.fn((_paneId: string) => ({ rows, reveal: () => {} }));
    const panes = searchablePanes([rdpTab, localTab], targetOf, (id) => id);
    expect(panes.map((p) => p.paneId)).toEqual(["p2"]);
    expect(targetOf).not.toHaveBeenCalledWith("p1");
  });

  it("have no terminal pane, so broadcast and multi-execution never write to them", () => {
    expect(isTerminalPane(rdpTab, "p1")).toBe(false);
    expect(isTerminalPane(localTab, "p2")).toBe(true);
  });

  it("never get an AI chat, so they give no AI context and nothing runs from a chat", () => {
    expect(chatAction(rdpTab)).toEqual({ kind: "unavailable" });
    expect(tabsReducer(state, { type: "openChat", key: "t1", selection: "" })).toBe(state);
    // A terminal tab still gets one.
    expect(tabsReducer(state, { type: "openChat", key: "t2", selection: "" }).tabs[1].chats).toEqual({
      "pane-3": { terminalPaneId: "p2", selection: "" },
    });
  });

  it("never get a recording player or a file viewer, and are never split", () => {
    expect(tabsReducer(state, { type: "openPlayer", key: "t1", path: "/tmp/a.cast" })).toBe(state);
    expect(tabsReducer(state, { type: "openViewer", key: "t1", path: "/tmp/a.txt", origin: { kind: "local" } })).toBe(state);
    expect(tabsReducer(state, { type: "split", key: "t1", direction: "row" })).toBe(state);
    expect(tabsReducer(state, { type: "split", key: "t2", direction: "row" }).tabs[1].layout.kind).toBe("split");
  });

  it("grey out Share and Open in new window in the tab menu, offer the RDP host to copy and no Explorer", () => {
    const onShare = vi.fn();
    const onMoveToWindow = vi.fn();
    const onCopyHost = vi.fn();
    const onShowInExplorer = vi.fn();
    render(
      <TabBar
        tabs={[rdpTab, localTab]}
        activeKey="t1"
        onActivate={() => {}}
        onNew={() => {}}
        onClose={() => {}}
        onShare={onShare}
        onMoveToWindow={onMoveToWindow}
        onCopyHost={onCopyHost}
        onShowInExplorer={onShowInExplorer}
      />,
    );
    fireEvent.contextMenu(screen.getByTitle("rdp admin@win.example.com"), { clientX: 5, clientY: 5 });
    const share = screen.getByRole("menuitem", { name: "Share…" }) as HTMLButtonElement;
    expect(share.disabled).toBe(true);
    expect(share.title).toBe("Not available for remote desktops");
    const move = screen.getByRole("menuitem", { name: "Open in new window" }) as HTMLButtonElement;
    expect(move.disabled).toBe(true);
    expect(move.title).toBe("Not available for remote desktops");
    expect(screen.queryByRole("menuitem", { name: "Show folder in Explorer" })).toBeNull();
    fireEvent.click(share);
    fireEvent.click(move);
    expect(onShare).not.toHaveBeenCalled();
    expect(onMoveToWindow).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy host address (win.example.com)" }));
    expect(onCopyHost).toHaveBeenCalledWith("win.example.com");
  });
});
