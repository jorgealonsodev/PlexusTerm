import { useEffect, useRef, useState } from "react";

export interface InlineRenameProps {
  value: string;
  ariaLabel: string;
  onCommit: (next: string) => void;
  onCancel: () => void;
  selectStem?: boolean;
  className?: string;
}

/**
 * Inline text input for renaming an item in place (tree rows, list rows, chips, headers).
 * Commits trimmed changes on Enter or blur (once only); Escape, blank, or unchanged cancels.
 */
export function InlineRename({
  value,
  ariaLabel,
  onCommit,
  onCancel,
  selectStem = false,
  className,
}: InlineRenameProps) {
  const [draft, setDraft] = useState(value);
  const done = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const dot = selectStem ? value.lastIndexOf(".") : -1;
    el.setSelectionRange(0, dot > 0 ? dot : value.length);
  }, []);

  const commit = (raw: string) => {
    if (done.current) return;
    done.current = true;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === value) {
      onCancel();
    } else {
      onCommit(trimmed);
    }
  };

  const cancel = () => {
    if (done.current) return;
    done.current = true;
    onCancel();
  };

  return (
    <input
      ref={inputRef}
      type="text"
      className={className ? `inline-rename ${className}` : "inline-rename"}
      aria-label={ariaLabel}
      value={draft}
      spellCheck={false}
      autoFocus
      onChange={(e) => setDraft(e.currentTarget.value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          commit(e.currentTarget.value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          cancel();
        }
      }}
      onBlur={(e) => commit(e.currentTarget.value)}
    />
  );
}

/** Returns true when focus is inside a real editable field (excluding xterm's hidden textarea). */
function isEditableFocus(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "SELECT") return true;
  if (tag === "TEXTAREA") return !el.classList.contains("xterm-helper-textarea");
  return el.isContentEditable === true || el.getAttribute("contenteditable") === "true" || el.closest('[contenteditable="true"]') !== null;
}

/**
 * Triggers inline rename when the user presses plain F2 while hovering `hovered`,
 * even if a terminal (`xterm-helper-textarea`) currently holds focus.
 */
export function useHoverF2<T>(hovered: T | null, onTrigger: (target: T) => void, enabled = true): void {
  const onTriggerRef = useRef(onTrigger);
  onTriggerRef.current = onTrigger;

  useEffect(() => {
    if (!enabled || hovered === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "F2" || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
      if (isEditableFocus(document.activeElement)) return;
      e.preventDefault();
      e.stopPropagation();
      onTriggerRef.current(hovered);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled, hovered]);
}
