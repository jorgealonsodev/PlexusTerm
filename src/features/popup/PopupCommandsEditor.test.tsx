// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PopupCommandsEditor } from "./PopupCommandsEditor";
import type { PopupCommand } from "./popupCommands";

afterEach(cleanup);

const lazygit: PopupCommand = { name: "lazygit", command: "lazygit", shortcut: "" };

describe("PopupCommandsEditor (S7)", () => {
  it("adds an empty row and edits a command's name and command line", () => {
    const onChange = vi.fn();
    render(<PopupCommandsEditor commands={[lazygit]} onChange={onChange} overrides={{}} assistantShortcut="Ctrl+Shift+Space" />);
    fireEvent.click(screen.getByRole("button", { name: "Add popup command" }));
    expect(onChange).toHaveBeenLastCalledWith([lazygit, { name: "", command: "", shortcut: "" }]);
    fireEvent.change(screen.getByLabelText("Command line of popup command 1"), { target: { value: "lazygit -p ~/src" } });
    expect(onChange).toHaveBeenLastCalledWith([{ ...lazygit, command: "lazygit -p ~/src" }]);
  });

  it("takes a free shortcut and refuses one an action already uses, saying which", () => {
    const onChange = vi.fn();
    render(<PopupCommandsEditor commands={[lazygit]} onChange={onChange} overrides={{}} assistantShortcut="Ctrl+Shift+Space" />);
    const input = screen.getByLabelText("Shortcut of popup command 1");
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "T", ctrlKey: true, shiftKey: true });
    expect(screen.getByRole("alert").textContent).toBe("Ctrl+Shift+T is already used by “New terminal”.");
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "g", ctrlKey: true, altKey: true });
    expect(onChange).toHaveBeenLastCalledWith([{ ...lazygit, shortcut: "Ctrl+Alt+G" }]);
  });

  it("says why a row cannot be used", () => {
    render(
      <PopupCommandsEditor
        commands={[{ name: "", command: "htop", shortcut: "" }]}
        onChange={() => {}}
        overrides={{}}
        assistantShortcut=""
      />,
    );
    expect(screen.getByRole("alert").textContent).toBe("Give it a name of 1 to 80 characters.");
  });
});
