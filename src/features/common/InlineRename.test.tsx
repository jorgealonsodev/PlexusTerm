// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InlineRename, useHoverF2 } from "./InlineRename";

afterEach(cleanup);

describe("InlineRename", () => {
  it("renders a focused text input with all text selected by default", () => {
    render(
      <InlineRename
        value="archive.tar.gz"
        ariaLabel="Rename item"
        onCommit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Rename item" }) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("archive.tar.gz");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("archive.tar.gz".length);
    expect(input.className).toContain("inline-rename");
    expect(input.getAttribute("spellcheck")).toBe("false");
  });

  it("selects only the stem before the last dot when selectStem is true", () => {
    render(
      <InlineRename
        value="report.final.txt"
        ariaLabel="Rename file"
        selectStem
        onCommit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Rename file" }) as HTMLInputElement;
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("report.final".length);
  });

  it("selects the full name when selectStem is true on a dotfile or name without extension", () => {
    render(
      <InlineRename
        value=".gitignore"
        ariaLabel="Rename dotfile"
        selectStem
        onCommit={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Rename dotfile" }) as HTMLInputElement;
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(".gitignore".length);
  });

  it("commits trimmed value on Enter and does not double-fire on subsequent blur", () => {
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    render(
      <InlineRename
        value="old"
        ariaLabel="Rename item"
        onCommit={onCommit}
        onCancel={onCancel}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Rename item" });
    fireEvent.change(input, { target: { value: "  new name  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith("new name");
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("cancels on Escape and does not commit on subsequent blur", () => {
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    render(
      <InlineRename
        value="old"
        ariaLabel="Rename item"
        onCommit={onCommit}
        onCancel={onCancel}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Rename item" });
    fireEvent.change(input, { target: { value: "new" } });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.blur(input);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("cancels when value is blank or unchanged", () => {
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    render(
      <InlineRename
        value="same"
        ariaLabel="Rename item"
        onCommit={onCommit}
        onCancel={onCancel}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Rename item" });
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();

    cleanup();
    const onCommit2 = vi.fn();
    const onCancel2 = vi.fn();
    render(
      <InlineRename
        value="same"
        ariaLabel="Rename item"
        onCommit={onCommit2}
        onCancel={onCancel2}
      />,
    );
    fireEvent.blur(screen.getByRole("textbox", { name: "Rename item" }));
    expect(onCancel2).toHaveBeenCalledTimes(1);
    expect(onCommit2).not.toHaveBeenCalled();
  });

  it("commits on blur when value changed", () => {
    const onCommit = vi.fn();
    render(
      <InlineRename
        value="old"
        ariaLabel="Rename item"
        onCommit={onCommit}
        onCancel={vi.fn()}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Rename item" });
    fireEvent.change(input, { target: { value: "renamed" } });
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith("renamed");
  });

  it("stops click, double-click, pointerDown, and keyDown propagation to parent rows", () => {
    const onClick = vi.fn();
    const onDoubleClick = vi.fn();
    const onPointerDown = vi.fn();
    const onKeyDown = vi.fn();
    render(
      <div
        onClick={onClick}
        onDoubleClick={onDoubleClick}
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
      >
        <InlineRename
          value="old"
          ariaLabel="Rename item"
          onCommit={vi.fn()}
          onCancel={vi.fn()}
        />
      </div>,
    );
    const input = screen.getByRole("textbox", { name: "Rename item" });
    fireEvent.click(input);
    fireEvent.doubleClick(input);
    fireEvent.pointerDown(input);
    fireEvent.keyDown(input, { key: "a" });
    expect(onClick).not.toHaveBeenCalled();
    expect(onDoubleClick).not.toHaveBeenCalled();
    expect(onPointerDown).not.toHaveBeenCalled();
    expect(onKeyDown).not.toHaveBeenCalled();
  });
});

function HoverHarness({
  hovered,
  onTrigger,
  enabled = true,
}: {
  hovered: string | null;
  onTrigger: (target: string) => void;
  enabled?: boolean;
}) {
  useHoverF2(hovered, onTrigger, enabled);
  return (
    <div>
      <input aria-label="Regular input" />
      <select aria-label="Regular select" />
      <textarea aria-label="Regular textarea" />
      <textarea aria-label="Terminal textarea" className="xterm-helper-textarea" />
      <div aria-label="Editable div" contentEditable="true" tabIndex={0} />
    </div>
  );
}

describe("useHoverF2", () => {
  it("triggers on F2 when hovered and enabled, ignoring modifier combinations", () => {
    const onTrigger = vi.fn();
    render(<HoverHarness hovered="item-1" onTrigger={onTrigger} />);
    fireEvent.keyDown(window, { key: "F2", ctrlKey: true });
    fireEvent.keyDown(window, { key: "F2", shiftKey: true });
    fireEvent.keyDown(window, { key: "F2", altKey: true });
    fireEvent.keyDown(window, { key: "F2", metaKey: true });
    expect(onTrigger).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "F2" });
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith("item-1");
  });

  it("does not trigger when disabled or hovered is null", () => {
    const onTrigger = vi.fn();
    const { rerender } = render(<HoverHarness hovered={null} onTrigger={onTrigger} />);
    fireEvent.keyDown(window, { key: "F2" });
    expect(onTrigger).not.toHaveBeenCalled();

    rerender(<HoverHarness hovered="item-1" onTrigger={onTrigger} enabled={false} />);
    fireEvent.keyDown(window, { key: "F2" });
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("skips when an input, select, regular textarea, or contenteditable has focus", () => {
    const onTrigger = vi.fn();
    render(<HoverHarness hovered="item-1" onTrigger={onTrigger} />);
    for (const label of ["Regular input", "Regular select", "Regular textarea", "Editable div"]) {
      screen.getByLabelText(label).focus();
      fireEvent.keyDown(window, { key: "F2" });
    }
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it("still triggers when an xterm-helper-textarea has focus", () => {
    const onTrigger = vi.fn();
    render(<HoverHarness hovered="item-1" onTrigger={onTrigger} />);
    screen.getByLabelText("Terminal textarea").focus();
    fireEvent.keyDown(window, { key: "F2" });
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith("item-1");
  });
});
