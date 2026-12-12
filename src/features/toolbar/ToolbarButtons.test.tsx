// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Columns2, Usb } from "lucide-react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolbarButtons, type ToolbarActionSpec, type ToolbarSpecs } from "./ToolbarButtons";
import { DEFAULT_TOOLBAR_LAYOUT, TOOLBAR_ACTIONS, type ToolbarLayout } from "./toolbarLayout";

afterEach(cleanup);

/** A spec for every action, each named after it, so the drawn order reads off the buttons. */
function everyAction(): ToolbarSpecs {
  const specs = {} as ToolbarSpecs;
  for (const id of TOOLBAR_ACTIONS) specs[id] = { label: id, icon: Columns2, onSelect: vi.fn() };
  // Drawn as App draws it: an icon with its own class (App.tsx).
  specs.devColumn = { label: "devColumn", icon: Columns2, onSelect: vi.fn(), className: "toolbar__dev-column", iconOnly: true };
  return specs;
}

/** The bar's buttons, in the order they are drawn, by their tooltip (the spec's label). */
const drawn = () => screen.getAllByRole("button").map((button) => button.getAttribute("title"));

describe("ToolbarButtons", () => {
  it("shows a drop-down item's shortcut beside it (S6)", () => {
    const specs = {
      splitRight: { label: "Split right", shortcut: "Ctrl+Shift+D", icon: Columns2, onSelect: vi.fn() },
      serial: { label: "Serial…", icon: Usb, onSelect: vi.fn() },
    } as Partial<ToolbarSpecs> as ToolbarSpecs;
    render(
      <ToolbarButtons layout={{ bar: [{ kind: "group", id: "g", name: "Group", items: ["splitRight", "serial"] }], hidden: [] }} specs={specs} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Group" }));
    expect(screen.getByRole("menuitem", { name: "Split right" }).getAttribute("aria-keyshortcuts")).toBe("Ctrl+Shift+D");
    expect(screen.getByRole("menuitem", { name: "Split right" }).textContent).toBe("Split rightCtrl+Shift+D");
    expect(screen.getByRole("menuitem", { name: "Serial…" }).hasAttribute("aria-keyshortcuts")).toBe(false);
  });

  // PLX #55: the DEV column's button sits at the bar's end unless the user moves it there.
  describe("the DEV column's button", () => {
    it("is the bar's last button with the default layout", () => {
      render(<ToolbarButtons layout={DEFAULT_TOOLBAR_LAYOUT} specs={everyAction()} />);
      const order = drawn();
      expect(order[order.length - 1]).toBe("devColumn");
      expect(order[order.length - 2]).toBe("vnc");
    });

    it("stays where a saved layout puts it, as the user moved it", () => {
      const layout: ToolbarLayout = {
        bar: [
          { kind: "action", id: "sidebar" },
          { kind: "action", id: "devColumn" },
          { kind: "action", id: "rdp" },
          { kind: "action", id: "vnc" },
        ],
        hidden: [],
      };
      render(<ToolbarButtons layout={layout} specs={everyAction()} />);
      expect(drawn()).toEqual(["sidebar", "devColumn", "rdp", "vnc"]);
    });

    it("keeps the toggle it calls today when it is drawn last", () => {
      const specs = everyAction();
      const toggle = (specs.devColumn as ToolbarActionSpec).onSelect;
      const vnc = (specs.vnc as ToolbarActionSpec).onSelect;
      render(<ToolbarButtons layout={DEFAULT_TOOLBAR_LAYOUT} specs={specs} />);
      const buttons = screen.getAllByRole("button");
      fireEvent.click(buttons[buttons.length - 1]);
      expect(toggle).toHaveBeenCalledTimes(1);
      expect(vnc).not.toHaveBeenCalled();
    });

    it("stays off the bar when the layout hides it or keeps it in a group", () => {
      const hidden: ToolbarLayout = { bar: [{ kind: "action", id: "rdp" }], hidden: ["devColumn"] };
      const { unmount } = render(<ToolbarButtons layout={hidden} specs={everyAction()} />);
      expect(drawn()).toEqual(["rdp"]);
      unmount();
      const inGroup: ToolbarLayout = {
        bar: [
          { kind: "action", id: "rdp" },
          { kind: "group", id: "more", name: "More", items: ["devColumn"] },
        ],
        hidden: [],
      };
      render(<ToolbarButtons layout={inGroup} specs={everyAction()} />);
      expect(drawn()).toEqual(["rdp", "More"]);
    });
  });

  // PLX #55: the bar's last button, the gear App draws right after the bar, and nothing else at that end.
  describe("the header's right end", () => {
    it("puts the DEV column's button immediately before the Settings gear, the gear rightmost", () => {
      const { container } = render(
        <header className="toolbar">
          <button type="button" className="brand-button">
            <img alt="PlexusTerm" />
          </button>
          <ToolbarButtons layout={DEFAULT_TOOLBAR_LAYOUT} specs={everyAction()} />
          <button type="button" className="btn btn--icon toolbar__settings" aria-label="Settings" title="Settings" />
        </header>,
      );
      const header = container.querySelector("header.toolbar")!;
      const children = [...header.children];
      const gear = header.querySelector(".toolbar__settings")!;
      const collapse = header.querySelector(".toolbar__dev-column")!;
      // Drawn: …, the collapse button, the gear.
      expect(drawn().slice(-2)).toEqual(["devColumn", "Settings"]);
      // Nothing sits between them.
      expect(collapse.nextElementSibling).toBe(gear);
      // And nothing sits to the right of the gear.
      expect(children[children.length - 1]).toBe(gear);
      expect(children.slice(children.indexOf(gear) + 1)).toEqual([]);
    });
  });
});
