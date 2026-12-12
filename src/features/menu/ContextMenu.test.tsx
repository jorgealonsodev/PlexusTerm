// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextMenu } from "./ContextMenu";

afterEach(cleanup);

const setup = (x = 10, y = 20) => {
  const onClose = vi.fn();
  const connect = vi.fn();
  const remove = vi.fn();
  render(
    <ContextMenu
      x={x}
      y={y}
      items={[
        { label: "Connect", onSelect: connect },
        { label: "Edit…", onSelect: vi.fn(), disabled: true },
        { separator: true },
        { label: "Delete", onSelect: remove, danger: true },
      ]}
      onClose={onClose}
    />,
  );
  return { onClose, connect, remove };
};

describe("ContextMenu", () => {
  it("runs the chosen item and closes", () => {
    const { onClose, connect } = setup();
    fireEvent.click(screen.getByRole("menuitem", { name: "Connect" }));
    expect(connect).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows disabled items and separators without running them", () => {
    const { connect } = setup();
    expect((screen.getByRole("menuitem", { name: "Edit…" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByRole("separator")).toHaveLength(1);
    expect(connect).not.toHaveBeenCalled();
  });

  it("focuses the first item and closes on Escape or a click outside", () => {
    const { onClose } = setup();
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Connect" }));
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.mouseDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("opens at the pointer and stays inside the window", () => {
    setup(30, 40);
    expect(screen.getByRole("menu").style.left).toBe("30px");
    expect(screen.getByRole("menu").style.top).toBe("40px");
    cleanup();
    setup(5000, 5000);
    expect(screen.getByRole("menu").style.left).toBe(`${window.innerWidth - 4}px`);
    expect(screen.getByRole("menu").style.top).toBe(`${window.innerHeight - 4}px`);
  });

  it("shows an item's shortcut at its side, announced apart from its name", () => {
    render(<ContextMenu x={0} y={0} items={[{ label: "Copy", shortcut: "Ctrl+Shift+C", onSelect: vi.fn() }]} onClose={vi.fn()} />);
    const item = screen.getByRole("menuitem", { name: "Copy" });
    expect(item.querySelector(".context-menu__shortcut")?.textContent).toBe("Ctrl+Shift+C");
    expect(item.getAttribute("aria-keyshortcuts")).toBe("Ctrl+Shift+C");
  });

  it("shows no shortcut for an item without one", () => {
    setup();
    expect(screen.getByRole("menuitem", { name: "Connect" }).querySelector(".context-menu__shortcut")).toBeNull();
  });

  it("shows an item's icon before its label, hidden from its name; items without one have none", () => {
    render(
      <ContextMenu
        x={0}
        y={0}
        items={[
          { label: "SSH", icon: <svg data-testid="ssh-icon" />, onSelect: vi.fn() },
          { label: "Plain", onSelect: vi.fn() },
        ]}
        onClose={vi.fn()}
      />,
    );
    const item = screen.getByRole("menuitem", { name: "SSH" });
    const icon = item.querySelector(".context-menu__icon");
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(icon?.contains(screen.getByTestId("ssh-icon"))).toBe(true);
    expect(item.firstElementChild).toBe(icon);
    expect(screen.getByRole("menuitem", { name: "Plain" }).querySelector(".context-menu__icon")).toBeNull();
  });

  describe("cascading submenu", () => {
    const setupSubmenu = (x = 10, y = 20) => {
      const onClose = vi.fn();
      const ssh = vi.fn();
      const vnc = vi.fn();
      const other = vi.fn();
      render(
        <ContextMenu
          x={x}
          y={y}
          items={[
            {
              label: "New session here…",
              submenu: [
                { label: "SSH", onSelect: ssh },
                { separator: true },
                { label: "VNC", onSelect: vnc },
              ],
            },
            { label: "Other", onSelect: other },
          ]}
          onClose={onClose}
        />,
      );
      return { onClose, ssh, vnc, other };
    };

    it("keeps submenu closed on mount and opens it on hover, click, or focus", () => {
      const { onClose, ssh } = setupSubmenu();
      const trigger = screen.getByRole("menuitem", { name: "New session here…" });
      expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByRole("menuitem", { name: "SSH" })).toBeNull();

      // Hover opens submenu, hovering sibling closes it.
      fireEvent.mouseEnter(trigger);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(screen.getByRole("menuitem", { name: "SSH" })).toBeTruthy();
      fireEvent.mouseEnter(screen.getByRole("menuitem", { name: "Other" }));
      expect(screen.queryByRole("menuitem", { name: "SSH" })).toBeNull();

      // Click opens submenu without closing the root menu.
      fireEvent.click(trigger);
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByRole("menuitem", { name: "SSH" })).toBeTruthy();

      // Selecting a submenu item runs its handler and closes the menu.
      fireEvent.click(screen.getByRole("menuitem", { name: "SSH" }));
      expect(ssh).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("opens on ArrowRight and closes on ArrowLeft or Escape before closing the root menu", () => {
      const { onClose } = setupSubmenu();
      const trigger = screen.getByRole("menuitem", { name: "New session here…" });

      fireEvent.keyDown(trigger, { key: "ArrowRight" });
      const sshItem = screen.getByRole("menuitem", { name: "SSH" });
      expect(document.activeElement).toBe(sshItem);

      // ArrowLeft closes submenu and restores focus to trigger.
      fireEvent.keyDown(sshItem, { key: "ArrowLeft" });
      expect(screen.queryByRole("menuitem", { name: "SSH" })).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(onClose).not.toHaveBeenCalled();

      // Focus after mount also opens submenu; Escape closes submenu first, then root menu.
      fireEvent.focus(trigger);
      expect(screen.getByRole("menuitem", { name: "SSH" })).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("menuitem", { name: "SSH" })).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("keeps the submenu within viewport bounds", () => {
      setupSubmenu(5000, 5000);
      fireEvent.mouseEnter(screen.getByRole("menuitem", { name: "New session here…" }));
      const menus = screen.getAllByRole("menu");
      expect(menus).toHaveLength(2);
      const submenu = menus[1];
      expect(Number.parseFloat(submenu.style.left)).toBeGreaterThanOrEqual(4);
      expect(Number.parseFloat(submenu.style.left)).toBeLessThanOrEqual(window.innerWidth - 4);
      expect(Number.parseFloat(submenu.style.top)).toBeGreaterThanOrEqual(4);
      expect(Number.parseFloat(submenu.style.top)).toBeLessThanOrEqual(window.innerHeight - 4);
    });
  });
});
