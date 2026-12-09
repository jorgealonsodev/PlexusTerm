// @vitest-environment jsdom
/**
 * Items the palette lists but cannot run (R3b, R16): a disabled item says why in its detail and
 * neither a click nor Enter runs it, so the palette stays open; an enabled item still runs with
 * Enter, closing the palette with its action.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandPalette } from "./CommandPalette";
import type { PaletteItem } from "./paletteItems";

afterEach(cleanup);

const NO_CLIENT = "No RDP client found. Install FreeRDP 3 (xfreerdp3) or set a client in Settings → Connections.";

const disabledItem = (run: () => void): PaletteItem => ({
  id: "openInNativeClient",
  group: "actions",
  label: "Open in native client",
  detail: NO_CLIENT,
  disabled: true,
  run,
});

const enabledItem = (run: () => void): PaletteItem => ({
  id: "openSettings",
  group: "actions",
  label: "Open settings",
  run,
});

/** Renders the palette with these items and types `query`, which narrows it down to them. */
function show(items: PaletteItem[], query: string) {
  const onClose = vi.fn();
  render(<CommandPalette items={items} onClose={onClose} />);
  fireEvent.change(screen.getByRole("combobox"), { target: { value: query } });
  return onClose;
}

describe("a disabled palette item", () => {
  it("is listed with its reason and is run by neither a click nor Enter", () => {
    const run = vi.fn();
    const onClose = show([disabledItem(run), enabledItem(vi.fn())], "native client");
    const option = screen.getByRole("option", { name: /Open in native client/ });
    expect(option.getAttribute("aria-disabled")).toBe("true");
    expect(option.textContent).toContain(NO_CLIENT);

    fireEvent.click(option);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });

    expect(run).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // The palette is still open: nothing was run.
    expect(screen.getByRole("dialog", { name: "Command palette" })).toBeTruthy();
  });

  it("does not keep the other items from running with Enter", () => {
    const run = vi.fn();
    const onClose = show([disabledItem(vi.fn()), enabledItem(run)], "open settings");
    expect(screen.getByRole("option", { name: /Open settings/ }).getAttribute("aria-disabled")).toBeNull();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith(run);
  });
});
