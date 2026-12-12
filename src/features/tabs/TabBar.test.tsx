// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TabBar } from "./TabBar";
import { leaf } from "../panes/paneLayout";

afterEach(cleanup);

const tab = (key: string, title: string) => ({
  key,
  title,
  target: { type: "local" as const },
  layout: leaf(`${key}-p1`),
  focusedPane: `${key}-p1`,
  chats: {},
});

describe("TabBar", () => {
  it("offers Disconnect instead of Share on a tab that watches another PlexusTerm's share", () => {
    const onClose = vi.fn();
    const onShare = vi.fn();
    const watching = {
      ...tab("t1", "Shared · relay.example.com"),
      target: { type: "shared" as const, url: "https://view.example.com/s/a#b", relayUrl: "wss://relay.example.com", relayHost: "relay.example.com" },
    };
    render(<TabBar tabs={[watching, tab("t2", "two")]} activeKey="t1" onActivate={() => {}} onNew={() => {}} onClose={onClose} onShare={onShare} />);
    fireEvent.contextMenu(screen.getByTitle("Shared · relay.example.com"), { clientX: 5, clientY: 5 });
    expect(screen.queryByRole("menuitem", { name: "Share…" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect" }));
    expect(onClose).toHaveBeenCalledWith("t1");
    // An ordinary tab still offers Share.
    fireEvent.contextMenu(screen.getByTitle("two"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Share…" }));
    expect(onShare).toHaveBeenCalledWith("t2");
  });

  it("offers Open in new window, except on a tab that watches a share, and not while the tab is shared", () => {
    const onMoveToWindow = vi.fn();
    const watching = {
      ...tab("t3", "Shared · relay.example.com"),
      target: { type: "shared" as const, url: "https://view.example.com/s/a#b", relayUrl: "wss://relay.example.com", relayHost: "relay.example.com" },
    };
    render(
      <TabBar
        tabs={[tab("t1", "one"), tab("t2", "two"), watching]}
        activeKey="t1"
        onActivate={() => {}}
        onNew={() => {}}
        onClose={() => {}}
        onMoveToWindow={onMoveToWindow}
        shared={new Map([["t2", 1]])}
      />,
    );
    fireEvent.contextMenu(screen.getByTitle("one"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in new window" }));
    expect(onMoveToWindow).toHaveBeenCalledWith("t1");
    fireEvent.contextMenu(screen.getByTitle("two"), { clientX: 5, clientY: 5 });
    expect((screen.getByRole("menuitem", { name: "Open in new window" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.contextMenu(screen.getByTitle("Shared · relay.example.com"), { clientX: 5, clientY: 5 });
    expect(screen.queryByRole("menuitem", { name: "Open in new window" })).toBeNull();
  });

  it("marks the tabs whose output is logged to a file", () => {
    render(
      <TabBar
        tabs={[tab("t1", "one"), tab("t2", "two")]}
        activeKey="t1"
        logging={new Set(["t2"])}
        onActivate={() => {}}
        onClose={() => {}}
        onNew={() => {}}
      />,
    );
    const marks = screen.getAllByLabelText("Logging to file");
    expect(marks).toHaveLength(1);
    expect(marks[0].closest("[role=tab]")?.textContent).toContain("two");
  });


  it("marks the tabs that need attention", () => {
    render(
      <TabBar
        tabs={[tab("t1", "one"), tab("t2", "two")]}
        activeKey="t1"
        attention={new Set(["t2"])}
        onActivate={() => {}}
        onClose={() => {}}
        onNew={() => {}}
      />,
    );
    const marks = screen.getAllByRole("img", { name: "Needs attention" });
    expect(marks).toHaveLength(1);
    expect(marks[0].closest("[role=tab]")?.textContent).toContain("two");
    expect(marks[0].closest("[role=tab]")?.className).toContain("tab--attention");
  });

  it("in DEV mode's column, names the tabs after one the tabs below it", () => {
    const onCloseRight = vi.fn();
    render(
      <TabBar
        tabs={[tab("t1", "one"), tab("t2", "two")]}
        activeKey="t1"
        column
        onActivate={() => {}}
        onNew={() => {}}
        onClose={() => {}}
        onCloseRight={onCloseRight}
      />,
    );
    fireEvent.contextMenu(screen.getByTitle("one"), { clientX: 5, clientY: 5 });
    expect(screen.queryByRole("menuitem", { name: "Close tabs to the right" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Close tabs below" }));
    expect(onCloseRight).toHaveBeenCalledWith("t1");
  });

  it("groups the tab menu by purpose, most used first, parted by lines", () => {
    const none = () => {};
    render(
      <TabBar
        tabs={[{ ...tab("t1", "one"), target: { type: "local" } } as never, tab("t2", "two")]}
        activeKey="t1"
        onActivate={none}
        onNew={none}
        onClose={none}
        onCloseOthers={none}
        onCloseRight={none}
        onCloseAll={none}
        onDuplicate={none}
        onMoveToWindow={none}
        onColor={none}
        onGroup={none}
        onShowInExplorer={none}
        onShare={none}
      />,
    );
    fireEvent.contextMenu(screen.getByTitle("one"), { clientX: 5, clientY: 5 });
    const entries = [...screen.getByRole("menu").querySelectorAll('[role="menuitem"], [role="separator"]')].map((el) =>
      el.getAttribute("role") === "separator" ? "---" : el.textContent,
    );
    expect(entries).toEqual([
      "Duplicate tab",
      "Open in new window",
      "---",
      "Tab colour…",
      "Add to group…",
      "---",
      "Show folder in Explorer",
      "Share…",
      "---",
      "Close tab",
      "Close other tabs",
      "Close tabs to the right",
      "Close all tabs",
    ]);
  });

  it("offers duplicate, close, close others, close to the right and duplicate on right click", () => {
    const handlers = {
      onClose: vi.fn(),
      onCloseOthers: vi.fn(),
      onCloseRight: vi.fn(),
      onCloseAll: vi.fn(),
      onDuplicate: vi.fn(),
    };
    render(
      <TabBar
        tabs={[tab("t1", "one"), tab("t2", "two"), tab("t3", "three")]}
        activeKey="t1"
        onActivate={() => {}}
        onNew={() => {}}
        {...handlers}
      />,
    );
    const menuOn = (title: string) => fireEvent.contextMenu(screen.getByTitle(title), { clientX: 5, clientY: 5 });
    menuOn("two");
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual([
      "Duplicate tab",
      "Close tab",
      "Close other tabs",
      "Close tabs to the right",
      "Close all tabs",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Close other tabs" }));
    expect(handlers.onCloseOthers).toHaveBeenCalledWith("t2");
    menuOn("three");
    expect((screen.getByRole("menuitem", { name: "Close tabs to the right" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate tab" }));
    expect(handlers.onDuplicate).toHaveBeenCalledWith("t3");
    menuOn("one");
    fireEvent.click(screen.getByRole("menuitem", { name: "Close tab" }));
    expect(handlers.onClose).toHaveBeenCalledWith("t1");
    menuOn("one");
    fireEvent.click(screen.getByRole("menuitem", { name: "Close tabs to the right" }));
    expect(handlers.onCloseRight).toHaveBeenCalledWith("t1");
    menuOn("one");
    fireEvent.click(screen.getByRole("menuitem", { name: "Close all tabs" }));
    expect(handlers.onCloseAll).toHaveBeenCalledTimes(1);
  });

  it("shows the folder of local and SSH tabs in the Explorer, and offers nothing for others", () => {
    const onShowInExplorer = vi.fn();
    const ssh = { ...tab("t1", "web"), target: { type: "ssh" as const, host: "10.244.208.224", port: 22, username: "u", auth: { method: "agent" as const } } };
    const telnet = { ...tab("t2", "router"), target: { type: "telnet" as const, host: "192.168.1.1", port: 23 } };
    render(
      <TabBar
        tabs={[ssh, telnet, tab("t3", "local")]}
        activeKey="t1"
        onActivate={() => {}}
        onClose={() => {}}
        onNew={() => {}}
        onShowInExplorer={onShowInExplorer}
      />,
    );
    const menuOn = (title: string) => fireEvent.contextMenu(screen.getByTitle(title), { clientX: 5, clientY: 5 });
    menuOn("local");
    fireEvent.click(screen.getByRole("menuitem", { name: "Show folder in Explorer" }));
    expect(onShowInExplorer).toHaveBeenCalledWith("t3");
    menuOn("web");
    fireEvent.click(screen.getByRole("menuitem", { name: "Show folder in Explorer" }));
    expect(onShowInExplorer).toHaveBeenCalledWith("t1");
    menuOn("router");
    expect(screen.queryByRole("menuitem", { name: "Show folder in Explorer" })).toBeNull();
  });

  it("copies the host address of SSH, Telnet and Mosh tabs, and offers nothing to copy for others", () => {
    const onCopyHost = vi.fn();
    const ssh = { ...tab("t1", "web"), target: { type: "ssh" as const, host: "10.244.208.224", port: 22, username: "u", auth: { method: "agent" as const } } };
    const telnet = { ...tab("t2", "router"), target: { type: "telnet" as const, host: "192.168.1.1", port: 23 } };
    render(
      <TabBar tabs={[ssh, telnet, tab("t3", "local")]} activeKey="t1" onActivate={() => {}} onClose={() => {}} onNew={() => {}} onCopyHost={onCopyHost} />,
    );
    fireEvent.contextMenu(screen.getByTitle("web"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy host address (10.244.208.224)" }));
    expect(onCopyHost).toHaveBeenCalledWith("10.244.208.224");
    fireEvent.contextMenu(screen.getByTitle("router"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy host address (192.168.1.1)" }));
    expect(onCopyHost).toHaveBeenLastCalledWith("192.168.1.1");
    fireEvent.contextMenu(screen.getByTitle("local"), { clientX: 5, clientY: 5 });
    expect(screen.queryByRole("menuitem", { name: /Copy host address/ })).toBeNull();
  });

  it("marks the tabs in DEV mode (S10)", () => {
    render(
      <TabBar
        tabs={[tab("t1", "one"), tab("t2", "two")]}
        activeKey="t1"
        dev={new Set(["t2"])}
        onActivate={() => {}}
        onClose={() => {}}
        onNew={() => {}}
      />,
    );
    const marks = screen.getAllByRole("img", { name: "DEV mode" });
    expect(marks).toHaveLength(1);
    expect(marks[0].closest("[role=tab]")?.textContent).toContain("two");
    // The same icon as the DEV button, not text.
    expect(marks[0].querySelector("svg")).not.toBeNull();
    expect(marks[0].textContent).toBe("");
  });

  it("stays a row of tabs on top unless asked for the column (S13)", () => {
    const { container } = render(
      <TabBar tabs={[tab("t1", "one")]} activeKey="t1" onActivate={() => {}} onClose={() => {}} onNew={() => {}} />,
    );
    expect(container.querySelector(".tabbar")?.classList.contains("tabbar--column")).toBe(false);
    expect(container.querySelector(".cli-icon")).toBeNull();
    expect(screen.getByRole("tablist").getAttribute("aria-orientation")).toBeNull();
  });

  describe("DEV tab column (S13)", () => {
    it("shows a tab that hides terminals as one row per terminal, the one on screen as the tab", () => {
      const onShowPane = vi.fn();
      const onActivate = vi.fn();
      const onClosePane = vi.fn();
      const onClose = vi.fn();
      const { container } = render(
        <TabBar
          tabs={[tab("t1", "one"), tab("t2", "two")]}
          activeKey="t1"
          column
          dev={new Set(["t1"])}
          hiddenPanes={
            new Map([
              [
                "t1",
                [
                  { id: "t1-p1", title: "Terminal 1", folder: null, shown: false },
                  { id: "t1-p2", title: "me@box: ~/api", folder: "api", shown: true },
                  { id: "t1-p3", title: "Terminal 3", folder: null, shown: false },
                ],
              ],
            ])
          }
          onShowPane={onShowPane}
          onClosePane={onClosePane}
          onActivate={onActivate}
          onClose={onClose}
          onNew={() => {}}
        />,
      );
      // Three terminals, three rows (no extra row for the tab), then the other tab.
      const rows = [...container.querySelectorAll<HTMLElement>(".tab--row")];
      expect(rows.map((r) => r.querySelector(".tab__title")?.textContent)).toEqual(["Terminal 1", "me@box: ~/api", "Terminal 3", "two"]);
      expect(rows.map((r) => r.classList.contains("tab--active"))).toEqual([false, true, false, false]);
      expect(screen.getAllByRole("tab").map((r) => r.querySelector(".tab__title")?.textContent)).toEqual(["me@box: ~/api", "two"]);
      expect(rows[1].querySelector(".tab__folder")?.textContent).toBe("api");
      expect(within(rows[1]).getByLabelText("DEV mode")).toBeTruthy();
      expect(within(rows[0]).queryByLabelText("DEV mode")).toBeNull();
      fireEvent.mouseDown(rows[1], { button: 0 });
      expect(onShowPane).not.toHaveBeenCalled();
      fireEvent.mouseDown(rows[2], { button: 0 });
      expect(onShowPane).toHaveBeenCalledWith("t1", "t1-p3");
      expect(onActivate).toHaveBeenCalledWith("t1");
      fireEvent.click(within(rows[0]).getByRole("button", { name: "Close Terminal 1" }));
      fireEvent.click(within(rows[1]).getByRole("button", { name: "Close me@box: ~/api" }));
      expect(onClosePane.mock.calls).toEqual([
        ["t1", "t1-p1"],
        ["t1", "t1-p2"],
      ]);
      expect(onClose).not.toHaveBeenCalled();
    });

    it("lists no hidden terminals outside the column", () => {
      render(
        <TabBar
          tabs={[tab("t1", "one")]}
          activeKey="t1"
          hiddenPanes={new Map([["t1", [{ id: "t1-p2", title: "Terminal 2", folder: null, shown: false }]]])}
          onShowPane={() => {}}
          onActivate={() => {}}
          onClose={() => {}}
          onNew={() => {}}
        />,
      );
      expect(screen.queryByText("Terminal 2")).toBeNull();
    });

    const details = new Map([
      ["t1", { cli: "claude", folder: "plexusterm" }],
      ["t2", { cli: "codex", folder: "api" }],
      ["t3", { cli: null, folder: null }],
    ]);
    const renderColumn = (props: Partial<Parameters<typeof TabBar>[0]> = {}) =>
      render(
        <TabBar
          tabs={[tab("t1", "one"), tab("t2", "two"), tab("t3", "three")]}
          activeKey="t2"
          column
          details={details}
          onActivate={() => {}}
          onClose={() => {}}
          onNew={() => {}}
          {...props}
        />,
      );

    it("lists one row per tab with its CLI's icon, title and project folder", () => {
      const { container } = renderColumn();
      expect(container.querySelector(".tabbar--column")).not.toBeNull();
      expect(screen.getByRole("tablist").getAttribute("aria-orientation")).toBe("vertical");
      const rows = screen.getAllByRole("tab");
      expect(rows).toHaveLength(3);
      expect(rows[0].querySelector(".cli-icon--claude")).not.toBeNull();
      expect(rows[0].querySelector(".tab__folder")?.textContent).toBe("plexusterm");
      expect(rows[1].querySelector(".cli-icon--codex")).not.toBeNull();
      expect(rows[2].querySelector(".cli-icon--terminal")).not.toBeNull();
      expect(rows[2].querySelector(".tab__folder")).toBeNull();
      expect(rows[0].textContent).toContain("one");
    });

    it("drops the CLI's own mark from the title when its icon is shown", () => {
      render(
        <TabBar
          tabs={[tab("t1", "π - daily-work"), tab("t2", "✳ Claude Code"), tab("t3", "π - notes"), tab("t4", "π"), tab("t5", "π - work")]}
          activeKey="t1"
          column
          details={new Map([
            ["t1", { cli: "pi", folder: "daily-work" }],
            ["t2", { cli: "claude", folder: "app" }],
            ["t3", { cli: null, folder: null }],
            ["t4", { cli: "gentle-shell", folder: "app" }],
            ["t5", { cli: "gentle-shell", folder: "app" }],
          ])}
          onActivate={() => {}}
          onClose={() => {}}
          onNew={() => {}}
        />,
      );
      const rows = screen.getAllByRole("tab");
      const title = (row: HTMLElement) => row.querySelector(".tab__title")?.textContent ?? null;
      // A title that only names the CLI is left out: the icon says it, the folder follows.
      expect(rows.map(title)).toEqual(["daily-work", null, "π - notes", null, "work"]);
      expect(rows[1].querySelector(".cli-icon--claude")).not.toBeNull();
      expect(rows[1].querySelector(".tab__folder")?.textContent).toBe("app");
      // The tooltip and the close button still name the tab.
      expect(within(rows[1]).getByRole("button", { name: /✳ Claude Code/ })).toBeTruthy();
    });

    it("marks the active row and activates a row on click", () => {
      const onActivate = vi.fn();
      renderColumn({ onActivate });
      const rows = screen.getAllByRole("tab");
      expect(rows.map((r) => r.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);
      expect(rows[1].classList.contains("tab--active")).toBe(true);
      fireEvent.mouseDown(rows[0], { button: 0 });
      expect(onActivate).toHaveBeenCalledWith("t1");
    });

    it("closes a tab with the button at the end of its row and with a middle click", () => {
      const onClose = vi.fn();
      renderColumn({ onClose });
      const rows = screen.getAllByRole("tab");
      const close = screen.getByRole("button", { name: "Close one" });
      expect(rows[0].lastElementChild).toBe(close);
      fireEvent.click(close);
      expect(onClose).toHaveBeenCalledWith("t1");
      fireEvent.mouseDown(rows[2], { button: 1 });
      expect(onClose).toHaveBeenCalledWith("t3");
    });

    it("keeps the attention and logging marks and the right-click menu", () => {
      renderColumn({ attention: new Set(["t1"]), logging: new Set(["t3"]), onDuplicate: () => {} });
      expect(screen.getByLabelText("Needs attention").closest("[role=tab]")?.textContent).toContain("one");
      expect(screen.getByLabelText("Logging to file").closest("[role=tab]")?.textContent).toContain("three");
      fireEvent.contextMenu(screen.getAllByRole("tab")[1], { clientX: 1, clientY: 1 });
      expect(screen.getByText("Duplicate tab")).toBeTruthy();
    });
  });

  describe("folded DEV tab column", () => {
    it("shows only each row's icon, keeps the title as its tooltip, and still activates and opens tabs", () => {
      const onActivate = vi.fn();
      const onNew = vi.fn();
      const { container } = render(
        <TabBar
          tabs={[tab("t1", "one"), tab("t2", "two")]}
          activeKey="t1"
          column
          collapsed
          columnWidth={300}
          details={new Map([["t1", { cli: "claude", folder: "app" }]])}
          onActivate={onActivate}
          onClose={() => {}}
          onNew={onNew}
        />,
      );
      const bar = screen.getByRole("tablist");
      expect(bar.classList.contains("tabbar--collapsed")).toBe(true);
      expect(bar.style.width).toBe("");
      const rows = screen.getAllByRole("tab");
      expect(rows.map((r) => r.getAttribute("title"))).toEqual(["one", "two"]);
      expect(container.querySelectorAll(".tab__title, .tab__folder, .tab__close")).toHaveLength(0);
      expect(container.querySelectorAll(".cli-icon")).toHaveLength(2);
      expect(screen.queryByRole("separator")).toBeNull();
      fireEvent.mouseDown(rows[1], { button: 0 });
      expect(onActivate).toHaveBeenCalledWith("t2");
      fireEvent.click(screen.getByRole("button", { name: "New local terminal" }));
      expect(onNew).toHaveBeenCalled();
    });
  });

  describe("resizable DEV tab column", () => {
    const columnAt = (right: number) =>
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        left: right - 220,
        right,
        top: 0,
        bottom: 300,
        width: 220,
        height: 300,
        x: right - 220,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect);
    const renderResizable = (props: Partial<Parameters<typeof TabBar>[0]> = {}) =>
      render(
        <TabBar
          tabs={[tab("t1", "one")]}
          activeKey="t1"
          column
          onActivate={() => {}}
          onClose={() => {}}
          onNew={() => {}}
          {...props}
        />,
      );
    const handle = () => screen.getByRole("separator", { name: "Resize the tab column" });
    const list = () => screen.getByRole("tablist");

    afterEach(() => vi.restoreAllMocks());

    it("drags its left edge to a new width, within 140..480 px, saved when the drag ends", () => {
      columnAt(1000);
      const onColumnWidthChange = vi.fn();
      renderResizable({ onColumnWidthChange });
      expect(list().style.width).toBe("");
      fireEvent.pointerDown(handle(), { pointerId: 1, clientX: 780 });
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 700 });
      expect(list().style.width).toBe("300px");
      expect(onColumnWidthChange).not.toHaveBeenCalled();
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 100 });
      expect(list().style.width).toBe("480px");
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 990 });
      expect(list().style.width).toBe("140px");
      fireEvent.pointerUp(window, { pointerId: 1, clientX: 990 });
      expect(onColumnWidthChange).toHaveBeenCalledWith(140);
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 500 });
      expect(onColumnWidthChange).toHaveBeenCalledTimes(1);
    });

    it("starts at the remembered width and goes back to the default on a double-click", () => {
      const onColumnWidthChange = vi.fn();
      renderResizable({ columnWidth: 320, onColumnWidthChange });
      expect(list().style.width).toBe("320px");
      fireEvent.doubleClick(handle());
      expect(onColumnWidthChange).toHaveBeenCalledWith(null);
    });

    it("has no handle on the top tab bar", () => {
      render(<TabBar tabs={[tab("t1", "one")]} activeKey="t1" onActivate={() => {}} onClose={() => {}} onNew={() => {}} />);
      expect(screen.queryByRole("separator")).toBeNull();
    });
  });
});

describe("dragging tabs", () => {
  /** Lays the tab rows out side by side (or stacked in the column), 100 px each. */
  const layOut = (column = false) => {
    screen.getAllByRole("tab").forEach((el, i) => {
      const start = i * 100;
      el.getBoundingClientRect = () =>
        (column
          ? { left: 0, right: 200, top: start, bottom: start + 100, width: 200, height: 100, x: 0, y: start }
          : { left: start, right: start + 100, top: 0, bottom: 30, width: 100, height: 30, x: start, y: 0 }) as DOMRect;
    });
  };
  const bar = (props: Partial<Parameters<typeof TabBar>[0]> = {}) => (
    <TabBar
      tabs={[tab("t1", "one"), tab("t2", "two"), tab("t3", "three")]}
      activeKey="t1"
      onActivate={() => {}}
      onClose={() => {}}
      onNew={() => {}}
      {...props}
    />
  );

  it("moves a tab dragged along the bar to where it is dropped, marking the place meanwhile", () => {
    const onMove = vi.fn();
    render(bar({ onMove }));
    layOut();
    const [one] = screen.getAllByRole("tab");
    fireEvent.pointerDown(one, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 260, clientY: 10, pointerId: 1 });
    expect(one.classList.contains("tab--dragging")).toBe(true);
    expect(document.querySelector(".tab--drop-after")?.textContent).toContain("three");
    fireEvent.pointerUp(window, { clientX: 260, clientY: 10, pointerId: 1 });
    expect(onMove).toHaveBeenCalledWith("t1", 2);
    expect(document.querySelector(".tab--dragging, .tab--drop-before, .tab--drop-after")).toBeNull();
  });

  it("moves a tab up the DEV column", () => {
    const onMove = vi.fn();
    render(bar({ onMove, column: true }));
    layOut(true);
    const three = screen.getAllByRole("tab")[2];
    fireEvent.pointerDown(three, { button: 0, clientX: 50, clientY: 250, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 50, clientY: 40, pointerId: 1 });
    expect(document.querySelector(".tab--drop-before")?.textContent).toContain("one");
    fireEvent.pointerUp(window, { clientX: 50, clientY: 40, pointerId: 1 });
    expect(onMove).toHaveBeenCalledWith("t3", 0);
  });

  it("leaves a click a click, and a drop back in place moves nothing", () => {
    const onMove = vi.fn();
    const onActivate = vi.fn();
    render(bar({ onMove, onActivate }));
    layOut();
    const two = screen.getAllByRole("tab")[1];
    fireEvent.pointerDown(two, { button: 0, clientX: 150, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 153, clientY: 11, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 153, clientY: 11, pointerId: 1 });
    fireEvent.pointerDown(two, { button: 0, clientX: 150, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 170, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 170, clientY: 10, pointerId: 1 });
    expect(onMove).not.toHaveBeenCalled();
    // The close button never starts a drag.
    fireEvent.pointerDown(screen.getAllByRole("button", { name: /^Close/ })[0], { button: 0, clientX: 90, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 290, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 290, clientY: 10, pointerId: 1 });
    expect(onMove).not.toHaveBeenCalled();
  });
});

describe("tab colours", () => {
  const coloured = [{ ...tab("t1", "one"), color: "#c0392b" }, tab("t2", "two")];

  it("picks a tab's colour from its menu, and clears it", () => {
    const onColor = vi.fn();
    render(<TabBar tabs={coloured} activeKey="t1" onActivate={() => {}} onClose={() => {}} onNew={() => {}} onColor={onColor} />);
    fireEvent.contextMenu(screen.getAllByRole("tab")[1], { clientX: 1, clientY: 1 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Tab colour…" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Blue" }));
    expect(onColor).toHaveBeenCalledWith("t2", "#2e86de");
    fireEvent.contextMenu(screen.getAllByRole("tab")[0], { clientX: 1, clientY: 1 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Tab colour…" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "No colour" }));
    expect(onColor).toHaveBeenCalledWith("t1", null);
  });

  it("shows the colour on the tab on top and on the DEV row", () => {
    const { unmount } = render(<TabBar tabs={coloured} activeKey="t2" onActivate={() => {}} onClose={() => {}} onNew={() => {}} />);
    const [one, two] = screen.getAllByRole("tab");
    expect(one.style.getPropertyValue("--tab-color")).toBe("#c0392b");
    expect(one.classList.contains("tab--coloured")).toBe(true);
    expect(two.classList.contains("tab--coloured")).toBe(false);
    unmount();
    render(<TabBar tabs={coloured} activeKey="t2" column onActivate={() => {}} onClose={() => {}} onNew={() => {}} />);
    expect(screen.getAllByRole("tab")[0].classList.contains("tab--coloured")).toBe(true);
  });

  it("offers no colour item without a handler", () => {
    render(<TabBar tabs={coloured} activeKey="t1" onActivate={() => {}} onClose={() => {}} onNew={() => {}} />);
    fireEvent.contextMenu(screen.getAllByRole("tab")[0], { clientX: 1, clientY: 1 });
    expect(screen.queryByRole("menuitem", { name: "Tab colour…" })).toBeNull();
  });
});


describe("tab groups", () => {
  const blue = { name: "proyecto1", color: "#2e86de" };
  const grouped = [tab("t1", "one"), { ...tab("t2", "two"), group: blue }, { ...tab("t3", "three"), group: blue }];
  const noop = () => {};
  const folded = [grouped[0], ...grouped.slice(1).map((t) => ({ ...t, group: { ...blue, collapsed: true } }))];

  it("folds a group in the DEV column with a click on its name: its tabs hide, the name counts them", () => {
    const toggled: string[] = [];
    const agents = new Map([["t3", "blocked" as const]]);
    render(<TabBar tabs={folded} activeKey="t1" column agents={agents} onToggleGroup={(name) => toggled.push(name)} onActivate={noop} onClose={noop} onNew={noop} />);
    expect(screen.getAllByRole("tab").map((row) => row.dataset.tabKey)).toEqual(["t1"]);
    const name = screen.getByRole("button", { name: "Group: proyecto1" });
    expect(name.getAttribute("aria-expanded")).toBe("false");
    expect(name.querySelector(".tab-group__count")?.textContent).toBe("2");
    // A folded group still says what its agents need.
    expect(within(name).getByRole("img", { name: "Waiting for you" })).toBeTruthy();
    fireEvent.click(name);
    expect(toggled).toEqual(["proyecto1"]);
  });

  it("hides the active tab of a folded group too, its name marked as holding it", () => {
    render(<TabBar tabs={folded} activeKey="t3" column onToggleGroup={noop} onActivate={noop} onClose={noop} onNew={noop} />);
    expect(screen.getAllByRole("tab").map((row) => row.dataset.tabKey)).toEqual(["t1"]);
    expect(screen.getByRole("button", { name: "Group: proyecto1" }).classList.contains("tab-group--active")).toBe(true);
    cleanup();
    render(<TabBar tabs={folded} activeKey="t1" column onToggleGroup={noop} onActivate={noop} onClose={noop} onNew={noop} />);
    expect(screen.getByRole("button", { name: "Group: proyecto1" }).classList.contains("tab-group--active")).toBe(false);
  });

  it("shows every tab of an unfolded group, and of any group in the bar at the top", () => {
    render(<TabBar tabs={grouped} activeKey="t1" column onToggleGroup={noop} onActivate={noop} onClose={noop} onNew={noop} />);
    expect(screen.getByRole("button", { name: "Group: proyecto1" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    cleanup();
    render(<TabBar tabs={folded} activeKey="t1" onToggleGroup={noop} onActivate={noop} onClose={noop} onNew={noop} />);
    expect(screen.getAllByRole("tab")).toHaveLength(3);
  });

  it("shows each agent's state on its tab and the most urgent one on its group's name (S2, S3)", () => {
    const agents = new Map([
      ["t1", "blocked" as const],
      ["t2", "working" as const],
      ["t3", "done" as const],
    ]);
    render(<TabBar tabs={grouped} activeKey="t1" agents={agents} onActivate={noop} onClose={noop} onNew={noop} />);
    expect(within(screen.getByTitle("one")).getByRole("img", { name: "Waiting for you" })).toBeTruthy();
    expect(within(screen.getByTitle("two")).getByRole("img", { name: "Working" })).toBeTruthy();
    expect(within(screen.getByTitle("three")).getByRole("img", { name: "Finished, not seen yet" })).toBeTruthy();
    // The group holds a working agent and a finished one: the finished one is more urgent.
    const group = screen.getByTitle("Group: proyecto1");
    expect(within(group).getByRole("img", { name: "Finished, not seen yet" })).toBeTruthy();
    expect(within(group).queryByRole("img", { name: "Working" })).toBeNull();
  });

  it("keeps the busy spinner of a tab whose agent state is not known", () => {
    render(<TabBar tabs={grouped} activeKey="t1" busy={new Set(["t1"])} onActivate={noop} onClose={noop} onNew={noop} />);
    expect(within(screen.getByTitle("one")).getByRole("img", { name: "Working" })).toBeTruthy();
    expect(within(screen.getByTitle("Group: proyecto1")).queryByRole("img")).toBeNull();
  });

  it("draws the working spinner as a centred SVG ring on the tab and on the group's name", () => {
    const agents = new Map([["t2", "working" as const]]);
    render(<TabBar tabs={grouped} activeKey="t1" agents={agents} onActivate={noop} onClose={noop} onNew={noop} />);
    const onTab = within(screen.getByTitle("two")).getByRole("img", { name: "Working" });
    const onGroup = within(screen.getByTitle("Group: proyecto1")).getByRole("img", { name: "Working" });
    expect(onTab.classList.contains("tab__busy")).toBe(true);
    expect(onGroup.classList.contains("tab-group__agent")).toBe(true);
    expect(onGroup.classList.contains("tab-group__agent--working")).toBe(true);
    for (const mark of [onTab, onGroup]) {
      expect(mark.getAttribute("title")).toBe("Working");
      const ring = mark.querySelector("svg.tab__busy-ring");
      expect(ring?.getAttribute("aria-hidden")).toBe("true");
      const circles = [...mark.querySelectorAll("svg > circle")];
      expect(circles).toHaveLength(2);
      for (const circle of circles) {
        expect(circle.getAttribute("cx")).toBe(circle.getAttribute("cy"));
        expect(circle.getAttribute("r")).toBe(circles[0].getAttribute("r"));
      }
    }
  });

  it("shows the group's name, in its colour, before its tabs, in the bar and in the column", () => {
    const { container, unmount } = render(<TabBar tabs={grouped} activeKey="t1" onActivate={noop} onClose={noop} onNew={noop} />);
    const label = screen.getByTitle("Group: proyecto1");
    expect(label.textContent).toBe("proyecto1");
    expect(label.style.getPropertyValue("--group-color")).toBe("#2e86de");
    const order = [...container.querySelector(".tabbar")!.children].map((el) => el.textContent?.replace("×", ""));
    expect(order.slice(0, 4)).toEqual(["one", "proyecto1", "two", "three"]);
    const [one, two] = screen.getAllByRole("tab");
    expect(one.classList.contains("tab--grouped")).toBe(false);
    expect(two.classList.contains("tab--grouped")).toBe(true);
    expect(two.style.getPropertyValue("--group-color")).toBe("#2e86de");
    unmount();
    render(<TabBar tabs={grouped} activeKey="t1" column onActivate={noop} onClose={noop} onNew={noop} />);
    expect(screen.getByTitle("Group: proyecto1").classList.contains("tab-group--row")).toBe(true);
  });

  it("puts a tab in a group, or takes it out, from the tab's menu", () => {
    const onGroup = vi.fn();
    const onLeaveGroup = vi.fn();
    render(<TabBar tabs={grouped} activeKey="t1" onActivate={noop} onClose={noop} onNew={noop} onGroup={onGroup} onLeaveGroup={onLeaveGroup} />);
    fireEvent.contextMenu(screen.getAllByRole("tab")[0], { clientX: 1, clientY: 1 });
    expect(screen.queryByRole("menuitem", { name: "Remove from group" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Add to group…" }));
    expect(onGroup).toHaveBeenCalledWith("t1");
    fireEvent.contextMenu(screen.getAllByRole("tab")[1], { clientX: 1, clientY: 1 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from group" }));
    expect(onLeaveGroup).toHaveBeenCalledWith("t2");
  });

  it("renames, colours and ungroups a group from the menu of its name", () => {
    const onRenameGroup = vi.fn();
    const onGroupColor = vi.fn();
    const onUngroup = vi.fn();
    render(
      <TabBar
        tabs={grouped}
        activeKey="t1"
        onActivate={noop}
        onClose={noop}
        onNew={noop}
        onRenameGroup={onRenameGroup}
        onGroupColor={onGroupColor}
        onUngroup={onUngroup}
      />,
    );
    const open = () => fireEvent.contextMenu(screen.getByTitle("Group: proyecto1"), { clientX: 1, clientY: 1 });
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename group…" }));
    const input = screen.getByRole("textbox", { name: "Rename group…" }) as HTMLInputElement;
    expect(input.value).toBe("proyecto1");
    fireEvent.change(input, { target: { value: "backend" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onRenameGroup).toHaveBeenCalledWith("proyecto1", "backend");
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Group colour…" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Green" }));
    expect(onGroupColor).toHaveBeenCalledWith("proyecto1", "#27ae60");
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Ungroup" }));
    expect(onUngroup).toHaveBeenCalledWith("proyecto1");
  });

  it("renames a group inline with F2 when hovered or focused in horizontal bar and DEV column", () => {
    const onRenameGroup = vi.fn();
    render(
      <TabBar
        tabs={grouped}
        activeKey="t1"
        onActivate={noop}
        onClose={noop}
        onNew={noop}
        onRenameGroup={onRenameGroup}
      />,
    );
    const chip = screen.getByTitle("Group: proyecto1");
    // Hover + F2
    fireEvent.mouseEnter(chip);
    fireEvent.keyDown(window, { key: "F2" });
    const hoverInput = screen.getByRole("textbox", { name: "Rename group…" }) as HTMLInputElement;
    expect(hoverInput.value).toBe("proyecto1");
    fireEvent.keyDown(hoverInput, { key: "Escape" });
    expect(onRenameGroup).not.toHaveBeenCalled();
    fireEvent.mouseLeave(chip);

    // Focus + F2
    chip.focus();
    fireEvent.keyDown(chip, { key: "F2" });
    const focusInput = screen.getByRole("textbox", { name: "Rename group…" }) as HTMLInputElement;
    fireEvent.change(focusInput, { target: { value: "frontend" } });
    fireEvent.keyDown(focusInput, { key: "Enter" });
    expect(onRenameGroup).toHaveBeenCalledWith("proyecto1", "frontend");

    // DEV vertical column hover + F2
    cleanup();
    onRenameGroup.mockClear();
    render(
      <TabBar
        tabs={grouped}
        activeKey="t1"
        column
        onActivate={noop}
        onClose={noop}
        onNew={noop}
        onToggleGroup={noop}
        onRenameGroup={onRenameGroup}
      />,
    );
    const header = screen.getByTitle("Group: proyecto1");
    fireEvent.mouseEnter(header);
    fireEvent.keyDown(window, { key: "F2" });
    const colInput = screen.getByRole("textbox", { name: "Rename group…" }) as HTMLInputElement;
    fireEvent.change(colInput, { target: { value: "dev-group" } });
    fireEvent.keyDown(colInput, { key: "Enter" });
    expect(onRenameGroup).toHaveBeenCalledWith("proyecto1", "dev-group");
  });

  it("a tab dropped on a group's name joins the group", () => {
    const onMove = vi.fn();
    render(<TabBar tabs={grouped} activeKey="t1" onActivate={noop} onClose={noop} onNew={noop} onMove={onMove} />);
    screen.getAllByRole("tab").forEach((el, i) => {
      const start = i === 0 ? 0 : 100 + i * 100;
      el.getBoundingClientRect = () => ({ left: start, right: start + 100, top: 0, bottom: 30, width: 100, height: 30, x: start, y: 0 }) as DOMRect;
    });
    const label = screen.getByTitle("Group: proyecto1");
    label.getBoundingClientRect = () => ({ left: 100, right: 200, top: 0, bottom: 30, width: 100, height: 30, x: 100, y: 0 }) as DOMRect;
    const one = screen.getAllByRole("tab")[0];
    fireEvent.pointerDown(one, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 150, clientY: 10, pointerId: 1 });
    expect(label.classList.contains("tab-group--drop")).toBe(true);
    fireEvent.pointerUp(window, { clientX: 150, clientY: 10, pointerId: 1 });
    expect(onMove).toHaveBeenCalledWith("t1", 0, "proyecto1");
  });

  it("the + at the end of a group's name opens a terminal in the group, with the menu of the bar's + (PLX-39)", () => {
    const onNewInGroup = vi.fn();
    const onNew = vi.fn();
    render(<TabBar tabs={grouped} activeKey="t1" onActivate={noop} onClose={noop} onNew={onNew} onNewAtStart={noop} onNewInGroup={onNewInGroup} />);
    const plus = screen.getByRole("button", { name: "New terminal in group proyecto1" });
    expect(screen.getByTitle("Group: proyecto1").contains(plus)).toBe(true);
    fireEvent.click(plus);
    expect(onNewInGroup).toHaveBeenLastCalledWith("proyecto1", false);
    fireEvent.contextMenu(plus, { clientX: 5, clientY: 5 });
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["New terminal", "New terminal in starting folder"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "New terminal in starting folder" }));
    expect(onNewInGroup).toHaveBeenLastCalledWith("proyecto1", true);
    expect(onNew).not.toHaveBeenCalled();
  });

  it("the group's + neither folds the group in the DEV column nor starts dragging it", () => {
    const onNewInGroup = vi.fn();
    const onToggleGroup = vi.fn();
    const onMoveGroup = vi.fn();
    render(
      <TabBar
        tabs={grouped}
        activeKey="t1"
        column
        onActivate={noop}
        onClose={noop}
        onNew={noop}
        onNewInGroup={onNewInGroup}
        onToggleGroup={onToggleGroup}
        onMoveGroup={onMoveGroup}
      />,
    );
    const plus = screen.getByRole("button", { name: "New terminal in group proyecto1" });
    fireEvent.pointerDown(plus, { button: 0, clientX: 50, clientY: 150, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 50, clientY: 20, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 50, clientY: 20, pointerId: 1 });
    fireEvent.click(plus);
    fireEvent.keyDown(plus, { key: "Enter" });
    expect(onNewInGroup).toHaveBeenCalledWith("proyecto1", false);
    expect(onToggleGroup).not.toHaveBeenCalled();
    expect(onMoveGroup).not.toHaveBeenCalled();
  });

  it("without onNewInGroup a group's name has no +", () => {
    render(<TabBar tabs={grouped} activeKey="t1" onActivate={noop} onClose={noop} onNew={noop} />);
    expect(screen.queryByRole("button", { name: /New terminal in group/ })).toBeNull();
  });

  /** Lays out `els` side by side (or stacked in the column), each `size` px, in the given order. */
  const place = (els: HTMLElement[], column = false, size = 100) =>
    els.forEach((el, i) => {
      const start = i * size;
      el.getBoundingClientRect = () =>
        (column
          ? { left: 0, right: 200, top: start, bottom: start + size, width: 200, height: size, x: 0, y: start }
          : { left: start, right: start + size, top: 0, bottom: 30, width: size, height: 30, x: start, y: 0 }) as DOMRect;
    });

  it("drags a whole group by its name to before another tab, marking the place meanwhile (PLX-38)", () => {
    const onMoveGroup = vi.fn();
    const onMove = vi.fn();
    render(<TabBar tabs={grouped} activeKey="t1" onActivate={noop} onClose={noop} onNew={noop} onMove={onMove} onMoveGroup={onMoveGroup} />);
    const label = screen.getByTitle("Group: proyecto1");
    const [one, two, three] = screen.getAllByRole("tab");
    place([one, label, two, three]);
    fireEvent.pointerDown(label, { button: 0, clientX: 150, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 20, clientY: 10, pointerId: 1 });
    expect(label.classList.contains("tab-group--dragging")).toBe(true);
    expect(two.classList.contains("tab--dragging")).toBe(true);
    expect(one.classList.contains("tab--drop-before")).toBe(true);
    fireEvent.pointerUp(window, { clientX: 20, clientY: 10, pointerId: 1 });
    expect(onMoveGroup).toHaveBeenCalledWith("proyecto1", "t1");
    expect(onMove).not.toHaveBeenCalled();
    expect(document.querySelector(".tab-group--dragging, .tab--dragging, .tab--drop-before, .tab--drop-after")).toBeNull();
  });

  it("drags a group to the end of the bar, and a drop back in place or a short press moves nothing", () => {
    const onMoveGroup = vi.fn();
    const first = [{ ...tab("t1", "one"), group: blue }, { ...tab("t2", "two"), group: blue }, tab("t3", "three")];
    render(<TabBar tabs={first} activeKey="t3" onActivate={noop} onClose={noop} onNew={noop} onMoveGroup={onMoveGroup} />);
    const label = screen.getByTitle("Group: proyecto1");
    const [one, two, three] = screen.getAllByRole("tab");
    place([label, one, two, three]);
    fireEvent.pointerDown(label, { button: 0, clientX: 50, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 53, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 53, clientY: 10, pointerId: 1 });
    fireEvent.pointerDown(label, { button: 0, clientX: 50, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 120, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 120, clientY: 10, pointerId: 1 });
    expect(onMoveGroup).not.toHaveBeenCalled();
    fireEvent.pointerDown(label, { button: 0, clientX: 50, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 390, clientY: 10, pointerId: 1 });
    expect(three.classList.contains("tab--drop-after")).toBe(true);
    fireEvent.pointerUp(window, { clientX: 390, clientY: 10, pointerId: 1 });
    expect(onMoveGroup).toHaveBeenCalledWith("proyecto1", null);
  });

  it("in the DEV column, dragging a folded group's name moves it without folding or unfolding it; a click still does", () => {
    const onMoveGroup = vi.fn();
    const onToggleGroup = vi.fn();
    render(
      <TabBar tabs={folded} activeKey="t1" column onActivate={noop} onClose={noop} onNew={noop} onMoveGroup={onMoveGroup} onToggleGroup={onToggleGroup} />,
    );
    const label = screen.getByRole("button", { name: "Group: proyecto1" });
    const [one] = screen.getAllByRole("tab");
    place([one, label], true);
    fireEvent.pointerDown(label, { button: 0, clientX: 50, clientY: 150, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 50, clientY: 20, pointerId: 1 });
    expect(one.classList.contains("tab--drop-before")).toBe(true);
    fireEvent.pointerUp(window, { clientX: 50, clientY: 20, pointerId: 1 });
    fireEvent.click(label);
    expect(onMoveGroup).toHaveBeenCalledWith("proyecto1", "t1");
    expect(onToggleGroup).not.toHaveBeenCalled();
    fireEvent.click(label);
    expect(onToggleGroup).toHaveBeenCalledWith("proyecto1");
  });
});

describe("new terminal menu", () => {
  const plus = () => screen.getByRole("button", { name: "New local terminal" });

  it("opens a menu on right-click of + with both new terminal options", () => {
    render(<TabBar tabs={[tab("t1", "one")]} activeKey="t1" onActivate={() => {}} onClose={() => {}} onNew={() => {}} onNewAtStart={() => {}} />);
    fireEvent.contextMenu(plus(), { clientX: 5, clientY: 5 });
    const items = screen.getAllByRole("menuitem").map((item) => item.textContent);
    expect(items).toEqual(["New terminal", "New terminal in starting folder"]);
  });

  it("runs onNew from its New terminal item and closes the menu", () => {
    const onNew = vi.fn();
    const onNewAtStart = vi.fn();
    render(<TabBar tabs={[tab("t1", "one")]} activeKey="t1" onActivate={() => {}} onClose={() => {}} onNew={onNew} onNewAtStart={onNewAtStart} />);
    fireEvent.contextMenu(plus(), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "New terminal" }));
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onNewAtStart).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("runs onNewAtStart from its New terminal in starting folder item", () => {
    const onNew = vi.fn();
    const onNewAtStart = vi.fn();
    render(<TabBar tabs={[tab("t1", "one")]} activeKey="t1" onActivate={() => {}} onClose={() => {}} onNew={onNew} onNewAtStart={onNewAtStart} />);
    fireEvent.contextMenu(plus(), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "New terminal in starting folder" }));
    expect(onNewAtStart).toHaveBeenCalledTimes(1);
    expect(onNew).not.toHaveBeenCalled();
  });

  it("still opens a new terminal on a plain click of +", () => {
    const onNew = vi.fn();
    render(<TabBar tabs={[tab("t1", "one")]} activeKey="t1" onActivate={() => {}} onClose={() => {}} onNew={onNew} onNewAtStart={() => {}} />);
    fireEvent.click(plus());
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("the status HUD in a remote desktop's menu (R13)", () => {
  const desktop = {
    ...tab("t1", "rdp CORP\\admin@desk.example"),
    target: {
      type: "rdp" as const,
      host: "desk.example",
      port: 3389,
      adminSession: false,
      resolution: "fit" as const,
      scale: 100,
      mode: "embedded" as const,
      performance: "auto" as const,
      clipboard: true,
      audio: false,
      allowNonNla: false,
    },
  };

  it("offers the toggle on a remote desktop and runs it", () => {
    const onRdpToggleHud = vi.fn();
    render(
      <TabBar
        tabs={[desktop]}
        activeKey="t1"
        onActivate={() => {}}
        onNew={() => {}}
        onClose={() => {}}
        rdpHud={new Set<string>()}
        onRdpToggleHud={onRdpToggleHud}
      />,
    );
    fireEvent.contextMenu(screen.getByTitle("rdp CORP\\admin@desk.example"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Status display" }));
    expect(onRdpToggleHud).toHaveBeenCalledWith("t1");
  });

  it("is not offered on a terminal", () => {
    render(
      <TabBar tabs={[tab("t2", "one")]} activeKey="t2" onActivate={() => {}} onNew={() => {}} onClose={() => {}} onRdpToggleHud={() => {}} />,
    );
    fireEvent.contextMenu(screen.getByTitle("one"), { clientX: 5, clientY: 5 });
    expect(screen.queryByRole("menuitem", { name: "Status display" })).toBeNull();
  });
});

describe("a VNC tab's menu (R9, R10, R14)", () => {
  const vncTarget = {
    type: "vnc" as const,
    host: "10.0.0.5",
    port: 5901,
    mode: "embedded" as const,
    security: "auto" as const,
    quality: "auto" as const,
    viewOnly: false,
    sharedSession: true,
    clipboard: true,
    scaling: "remote" as const,
  };
  const vncTab = { ...tab("t1", "vnc 10.0.0.5:5901"), target: vncTarget };
  const connected = new Map([["t1", { state: "connected" as const }]]);

  it("offers Open in native client (V10), greyed out with the VNC message when no VNC client is found", () => {
    const onOpenNative = vi.fn();
    const { rerender } = render(
      <TabBar
        tabs={[vncTab]}
        activeKey="t1"
        onActivate={() => {}}
        onNew={() => {}}
        onClose={() => {}}
        onOpenNative={onOpenNative}
        nativeClientMissing
      />,
    );
    fireEvent.contextMenu(screen.getByTitle("vnc 10.0.0.5:5901"), { clientX: 5, clientY: 5 });
    // The RDP client is not the VNC one: a missing RDP client does not grey it out.
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in native client" }));
    expect(onOpenNative).toHaveBeenCalledWith("t1");
    rerender(
      <TabBar
        tabs={[vncTab]}
        activeKey="t1"
        onActivate={() => {}}
        onNew={() => {}}
        onClose={() => {}}
        onOpenNative={onOpenNative}
        vncNativeClientMissing
      />,
    );
    fireEvent.contextMenu(screen.getByTitle("vnc 10.0.0.5:5901"), { clientX: 5, clientY: 5 });
    const item = screen.getByRole("menuitem", { name: "Open in native client" });
    expect(item.getAttribute("title")).toBe(
      "No VNC client found. Install TigerVNC (vncviewer) or set a client in Settings → Connections.",
    );
    expect((item as HTMLButtonElement).disabled).toBe(true);
  });

  it("hides Sign out, and offers Disconnect, Send Ctrl+Alt+Del and the status display", () => {
    const onRdpSignOut = vi.fn();
    const onRdpDisconnect = vi.fn();
    const onRdpCtrlAltDel = vi.fn();
    const onRdpToggleHud = vi.fn();
    render(
      <TabBar
        tabs={[vncTab]}
        activeKey="t1"
        onActivate={() => {}}
        onNew={() => {}}
        onClose={() => {}}
        rdpStatus={connected}
        rdpHud={new Set<string>()}
        onRdpSignOut={onRdpSignOut}
        onRdpDisconnect={onRdpDisconnect}
        onRdpCtrlAltDel={onRdpCtrlAltDel}
        onRdpToggleHud={onRdpToggleHud}
      />,
    );
    fireEvent.contextMenu(screen.getByTitle("vnc 10.0.0.5:5901"), { clientX: 5, clientY: 5 });
    expect(screen.queryByRole("menuitem", { name: "Sign out" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect" }));
    expect(onRdpDisconnect).toHaveBeenCalledWith("t1");
    fireEvent.contextMenu(screen.getByTitle("vnc 10.0.0.5:5901"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Send Ctrl+Alt+Del" }));
    expect(onRdpCtrlAltDel).toHaveBeenCalledWith("t1");
    fireEvent.contextMenu(screen.getByTitle("vnc 10.0.0.5:5901"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Status display" }));
    expect(onRdpToggleHud).toHaveBeenCalledWith("t1");
    expect(onRdpSignOut).not.toHaveBeenCalled();
  });

  it("offers the quality levels and the scaling modes mid-session, marking the ones in force", () => {
    const onVncQuality = vi.fn();
    const onVncScaling = vi.fn();
    render(
      <TabBar
        tabs={[vncTab]}
        activeKey="t1"
        onActivate={() => {}}
        onNew={() => {}}
        onClose={() => {}}
        rdpStatus={connected}
        vncView={new Map([["t1", { quality: "medium" as const, scaling: "fit" as const }]])}
        onVncQuality={onVncQuality}
        onVncScaling={onVncScaling}
      />,
    );
    const menu = () => fireEvent.contextMenu(screen.getByTitle("vnc 10.0.0.5:5901"), { clientX: 5, clientY: 5 });
    menu();
    const labels = screen.getAllByRole("menuitem").map((item) => item.textContent);
    for (const label of [
      "Quality: Automatic",
      "Quality: Lossless",
      "Quality: High",
      "✓ Quality: Medium",
      "Quality: Low",
      "✓ Scaling: Scale to the pane",
    ]) {
      expect(labels).toContain(label);
    }
    // The level and the mode in force are marked; the saved ones are not.
    expect(screen.getByRole("menuitem", { name: "✓ Quality: Medium" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "✓ Scaling: Scale to the pane" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Quality: Lossless" }));
    expect(onVncQuality).toHaveBeenCalledWith("t1", "lossless");
    menu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Scaling: 1:1 pixels" }));
    expect(onVncScaling).toHaveBeenCalledWith("t1", "none");
  });

  it("offers neither Quality nor Scaling while the session is not connected", () => {
    render(
      <TabBar
        tabs={[vncTab]}
        activeKey="t1"
        onActivate={() => {}}
        onNew={() => {}}
        onClose={() => {}}
        rdpStatus={new Map([["t1", { state: "closed" as const }]])}
        vncView={new Map()}
        onVncQuality={() => {}}
        onVncScaling={() => {}}
      />,
    );
    fireEvent.contextMenu(screen.getByTitle("vnc 10.0.0.5:5901"), { clientX: 5, clientY: 5 });
    expect(screen.queryByRole("menuitem", { name: /Quality:/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Scaling:/ })).toBeNull();
  });

  it("gives an RDP tab no VNC menu entries, and keeps its Sign out", () => {
    const rdp = {
      ...tab("t2", "rdp CORP\\admin@desk.example"),
      target: {
        type: "rdp" as const,
        host: "desk.example",
        port: 3389,
        adminSession: false,
        resolution: "fit" as const,
        scale: 100,
        mode: "embedded" as const,
        performance: "auto" as const,
        clipboard: true,
        audio: false,
        allowNonNla: false,
      },
    };
    render(
      <TabBar
        tabs={[rdp]}
        activeKey="t2"
        onActivate={() => {}}
        onNew={() => {}}
        onClose={() => {}}
        rdpStatus={new Map([["t2", { state: "connected" as const }]])}
        vncView={new Map([["t2", { quality: "low" as const, scaling: "fit" as const }]])}
        onVncQuality={() => {}}
        onVncScaling={() => {}}
        onRdpSignOut={() => {}}
      />,
    );
    fireEvent.contextMenu(screen.getByTitle("rdp CORP\\admin@desk.example"), { clientX: 5, clientY: 5 });
    expect(screen.getByRole("menuitem", { name: "Sign out" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /Quality:/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Scaling:/ })).toBeNull();
  });

  it("offers V9 clipboard, view-only, shared session, refresh and screenshot items on a VNC tab", () => {
    const onVncToggleClipboard = vi.fn();
    const onVncToggleViewOnly = vi.fn();
    const onVncRefresh = vi.fn();
    const onVncSaveScreenshot = vi.fn();
    const onVncCopyScreenshot = vi.fn();
    const { rerender } = render(
      <TabBar
        tabs={[vncTab]}
        activeKey="t1"
        onActivate={() => {}}
        onNew={() => {}}
        onClose={() => {}}
        rdpStatus={new Map([["t1", { state: "connected" as const }]])}
        vncView={
          new Map([
            [
              "t1",
              {
                quality: "auto" as const,
                scaling: "fit" as const,
                viewOnly: false,
                clipboard: true,
                clipboardAvailable: true,
              },
            ],
          ])
        }
        onVncToggleClipboard={onVncToggleClipboard}
        onVncToggleViewOnly={onVncToggleViewOnly}
        onVncRefresh={onVncRefresh}
        onVncSaveScreenshot={onVncSaveScreenshot}
        onVncCopyScreenshot={onVncCopyScreenshot}
      />,
    );
    const open = () => fireEvent.contextMenu(screen.getByTitle("vnc 10.0.0.5:5901"), { clientX: 5, clientY: 5 });
    open();
    const sharedItem = screen.getByRole("menuitem", { name: "✓ Shared session (applies on reconnect)" });
    expect((sharedItem as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("menuitem", { name: "✓ Shared clipboard" }));
    expect(onVncToggleClipboard).toHaveBeenCalledWith("t1");
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "View only" }));
    expect(onVncToggleViewOnly).toHaveBeenCalledWith("t1");
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Refresh screen" }));
    expect(onVncRefresh).toHaveBeenCalledWith("t1");
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Save screenshot to file…" }));
    expect(onVncSaveScreenshot).toHaveBeenCalledWith("t1");
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy screenshot to clipboard" }));
    expect(onVncCopyScreenshot).toHaveBeenCalledWith("t1");

    // When clipboardAvailable is false, Shared clipboard is disabled with explanatory tooltip.
    rerender(
      <TabBar
        tabs={[vncTab]}
        activeKey="t1"
        onActivate={() => {}}
        onNew={() => {}}
        onClose={() => {}}
        rdpStatus={new Map([["t1", { state: "connected" as const }]])}
        vncView={
          new Map([
            [
              "t1",
              {
                quality: "auto" as const,
                scaling: "fit" as const,
                viewOnly: false,
                clipboard: true,
                clipboardAvailable: false,
              },
            ],
          ])
        }
        onVncToggleClipboard={onVncToggleClipboard}
        onVncToggleViewOnly={onVncToggleViewOnly}
      />,
    );
    open();
    const unavailableClip = screen.getByRole("menuitem", { name: "Shared clipboard" }) as HTMLButtonElement;
    expect(unavailableClip.disabled).toBe(true);
    expect(unavailableClip.title).toContain("disabled clipboard");
  });
});

describe("Full screen in a remote desktop's menu (T27)", () => {
  const rdpTab = {
    ...tab("t1", "rdp desk.example"),
    target: {
      type: "rdp" as const,
      host: "desk.example",
      port: 3389,
      adminSession: false,
      resolution: "fit" as const,
      scale: 100,
      mode: "embedded" as const,
      performance: "auto" as const,
      clipboard: true,
      audio: false,
      allowNonNla: false,
    },
  };
  const vncTab = {
    ...tab("t2", "vnc 10.0.0.5:5901"),
    target: {
      type: "vnc" as const,
      host: "10.0.0.5",
      port: 5901,
      mode: "embedded" as const,
      security: "auto" as const,
      quality: "auto" as const,
      viewOnly: false,
      sharedSession: true,
      clipboard: true,
      scaling: "remote" as const,
    },
  };
  const bar = (status: Map<string, { state: "connected" | "closed" }>, onRdpFullScreen: (key: string) => void) => (
    <TabBar
      tabs={[rdpTab, vncTab, tab("t3", "shell")]}
      activeKey="t1"
      onActivate={() => {}}
      onNew={() => {}}
      onClose={() => {}}
      rdpStatus={status}
      onRdpFullScreen={onRdpFullScreen}
    />
  );

  it("offers Full screen on connected RDP and VNC tabs and runs it", () => {
    const onRdpFullScreen = vi.fn();
    render(bar(new Map([["t1", { state: "connected" }], ["t2", { state: "connected" }]]), onRdpFullScreen));
    fireEvent.contextMenu(screen.getByTitle("rdp desk.example"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Full screen" }));
    expect(onRdpFullScreen).toHaveBeenCalledWith("t1");
    fireEvent.contextMenu(screen.getByTitle("vnc 10.0.0.5:5901"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Full screen" }));
    expect(onRdpFullScreen).toHaveBeenLastCalledWith("t2");
  });

  it("greys it out while not connected, and never offers it on a terminal", () => {
    const onRdpFullScreen = vi.fn();
    render(bar(new Map([["t1", { state: "closed" }]]), onRdpFullScreen));
    fireEvent.contextMenu(screen.getByTitle("rdp desk.example"), { clientX: 5, clientY: 5 });
    const item = screen.getByRole("menuitem", { name: "Full screen" }) as HTMLButtonElement;
    expect(item.disabled).toBe(true);
    expect(item.title).toBe("The remote desktop is not connected");
    fireEvent.click(item);
    expect(onRdpFullScreen).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.contextMenu(screen.getByTitle("shell"), { clientX: 5, clientY: 5 });
    expect(screen.queryByRole("menuitem", { name: "Full screen" })).toBeNull();
  });
});

describe("a remote desktop tab's Full screen button and keyboard lock (nothing over the desktop)", () => {
  const rdpTab = {
    ...tab("t1", "rdp desk.example"),
    target: {
      type: "rdp" as const,
      host: "desk.example",
      port: 3389,
      adminSession: false,
      resolution: "fit" as const,
      scale: 100,
      mode: "embedded" as const,
      performance: "auto" as const,
      clipboard: true,
      audio: false,
      allowNonNla: false,
    },
  };
  const vncTab = {
    ...tab("t2", "vnc 10.0.0.5:5901"),
    target: {
      type: "vnc" as const,
      host: "10.0.0.5",
      port: 5901,
      mode: "embedded" as const,
      security: "auto" as const,
      quality: "auto" as const,
      viewOnly: false,
      sharedSession: true,
      clipboard: true,
      scaling: "remote" as const,
    },
  };
  const bar = (
    status: Map<string, { state: "connected" | "closed" }>,
    onRdpFullScreen: (key: string) => void,
    captured: ReadonlySet<string> = new Set(),
    onClose: (key: string) => void = () => {},
  ) => (
    <TabBar
      tabs={[rdpTab, vncTab, tab("t3", "shell")]}
      activeKey="t1"
      onActivate={() => {}}
      onNew={() => {}}
      onClose={onClose}
      rdpStatus={status}
      rdpCaptured={captured}
      onRdpFullScreen={onRdpFullScreen}
    />
  );
  const tabOf = (title: string) => screen.getByTitle(title);

  it("shows Full screen on connected RDP and VNC tabs, before the close button, and runs it", () => {
    const onRdpFullScreen = vi.fn();
    const onClose = vi.fn();
    render(bar(new Map([["t1", { state: "connected" }], ["t2", { state: "connected" }]]), onRdpFullScreen, new Set(), onClose));
    const rdp = within(tabOf("rdp desk.example")).getByRole("button", { name: "Full screen" });
    expect(rdp.title).toBe("Full screen (Ctrl+Alt+Enter)");
    // Placed right before the tab's ×.
    expect(rdp.nextElementSibling?.classList.contains("tab__close")).toBe(true);
    fireEvent.click(rdp);
    expect(onRdpFullScreen).toHaveBeenCalledWith("t1");
    fireEvent.click(within(tabOf("vnc 10.0.0.5:5901")).getByRole("button", { name: "Full screen" }));
    expect(onRdpFullScreen).toHaveBeenLastCalledWith("t2");
    expect(onRdpFullScreen).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();
    // A terminal never has one.
    expect(within(tabOf("shell")).queryByRole("button", { name: "Full screen" })).toBeNull();
  });

  it("hides Full screen while the remote desktop is not connected", () => {
    render(bar(new Map([["t1", { state: "closed" }]]), vi.fn()));
    expect(within(tabOf("rdp desk.example")).queryByRole("button", { name: "Full screen" })).toBeNull();
    expect(within(tabOf("vnc 10.0.0.5:5901")).queryByRole("button", { name: "Full screen" })).toBeNull();
  });

  it("shows a lock on a tab while its pane has the keyboard, and hides it on release", () => {
    const status = new Map([["t1", { state: "connected" as const }], ["t2", { state: "connected" as const }]]);
    const view = render(bar(status, vi.fn(), new Set(["t1"])));
    const lock = within(tabOf("rdp desk.example")).getByRole("img", { name: "Keyboard captured — Ctrl+Alt+Home to release" });
    expect(lock.title).toBe("Keyboard captured — Ctrl+Alt+Home to release");
    expect(within(tabOf("vnc 10.0.0.5:5901")).queryByRole("img", { name: /Keyboard captured/ })).toBeNull();
    view.rerender(bar(status, vi.fn(), new Set()));
    expect(screen.queryByRole("img", { name: /Keyboard captured/ })).toBeNull();
  });
});
