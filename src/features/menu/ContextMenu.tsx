import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

/**
 * `swatch`: a colour shown before the label. `keepOpen`: choosing it does not close the menu's
 * owner (it shows something in the menu's place, such as a dialog). `shortcut`: the keys that do
 * the same, shown at the right. `title`: a tooltip (e.g. why the item is disabled). `icon`: shown
 * before the label (e.g. a session type's), left out of its accessible name.
 */
export interface ContextMenuActionItem {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  title?: string;
  danger?: boolean;
  swatch?: string;
  keepOpen?: boolean;
  shortcut?: string;
  icon?: ReactNode;
  submenu?: never;
}

/** An item that opens a cascading submenu of nested items. */
export interface ContextMenuSubmenuItem {
  label: string;
  submenu: ContextMenuItem[];
  disabled?: boolean;
  title?: string;
  danger?: boolean;
  swatch?: string;
  icon?: ReactNode;
  onSelect?: never;
  keepOpen?: never;
  shortcut?: never;
}

export type ContextMenuItem =
  | ContextMenuActionItem
  | ContextMenuSubmenuItem
  | { separator: true };

interface ContextMenuProps {
  /** Pointer position, in viewport coordinates. */
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
  /** Keeps the focus where it was on mouse down (the terminal keeps its selection for Copy). */
  keepFocus?: boolean;
  /** Shown under the items (a colour picker, ...). */
  children?: ReactNode;
}

interface SubmenuPanelProps {
  anchor: HTMLButtonElement;
  items: ContextMenuItem[];
  keepFocus: boolean;
  focusFirst: boolean;
  onCloseAll: () => void;
  onCloseSubmenu: () => void;
}

/** Gap kept between the menu and the window edges. */
const EDGE = 4;

/** Slight overlap between a parent menu and its cascading submenu. */
const SUBMENU_OVERLAP = 2;

/** An item's icon: centred on the label, with the swatch's gap before it. */
const ICON_STYLE = { display: "inline-flex", marginInlineEnd: 8 } as const;

const isSubmenuItem = (item: ContextMenuItem): item is ContextMenuSubmenuItem =>
  "submenu" in item && Array.isArray(item.submenu);

function SubmenuPanel({ anchor, items, keepFocus, focusFirst, onCloseAll, onCloseSubmenu }: SubmenuPanelProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: EDGE, top: EDGE });

  useLayoutEffect(() => {
    const el = ref.current;
    const width = el?.offsetWidth ?? 0;
    const height = el?.offsetHeight ?? 0;
    const rect = anchor.getBoundingClientRect();
    const rightSpace = window.innerWidth - rect.right - EDGE;
    const preferredLeft =
      rightSpace >= width - SUBMENU_OVERLAP
        ? rect.right - SUBMENU_OVERLAP
        : rect.left - width + SUBMENU_OVERLAP;
    setPosition({
      left: Math.max(EDGE, Math.min(preferredLeft, window.innerWidth - width - EDGE)),
      top: Math.max(EDGE, Math.min(rect.top - EDGE, window.innerHeight - height - EDGE)),
    });
  }, [anchor]);

  useEffect(() => {
    if (!focusFirst) return;
    ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [focusFirst]);

  return (
    <div
      ref={ref}
      className="context-menu context-menu--submenu"
      role="menu"
      style={{ left: `${position.left}px`, top: `${position.top}px` }}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          e.stopPropagation();
          onCloseSubmenu();
        }
      }}
    >
      {items.map((item, index) =>
        "separator" in item ? (
          <div key={`sep-${index}`} role="separator" className="context-menu__separator" />
        ) : isSubmenuItem(item) ? null : (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            className={`context-menu__item${item.danger ? " context-menu__item--danger" : ""}`}
            disabled={item.disabled}
            title={item.title}
            aria-label={item.shortcut ? item.label : undefined}
            aria-keyshortcuts={item.shortcut}
            onMouseDown={keepFocus ? (e) => e.preventDefault() : undefined}
            onClick={() => {
              if (!item.keepOpen) onCloseAll();
              item.onSelect();
            }}
          >
            {item.icon && (
              <span className="context-menu__icon" style={ICON_STYLE} aria-hidden="true">
                {item.icon}
              </span>
            )}
            {item.swatch && <span className="context-menu__swatch" style={{ background: item.swatch }} aria-hidden="true" />}
            {item.label}
            {item.shortcut && <kbd className="context-menu__shortcut">{item.shortcut}</kbd>}
          </button>
        ),
      )}
    </div>
  );
}

/** A right-click menu at the pointer, kept inside the window; Escape or a click outside closes it. */
export function ContextMenu({ x, y, items, onClose, keepFocus = false, children }: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const initialFocusRef = useRef(true);
  const suppressNextFocusOpenRef = useRef(false);
  const triggerRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const [position, setPosition] = useState({ left: x, top: y });
  const [openSubmenu, setOpenSubmenu] = useState<{ index: number; focusFirst: boolean } | null>(null);
  const openSubmenuRef = useRef(openSubmenu);
  openSubmenuRef.current = openSubmenu;

  const closeSubmenuAndFocusTrigger = () => {
    const current = openSubmenuRef.current;
    if (!current) return;
    setOpenSubmenu(null);
    suppressNextFocusOpenRef.current = true;
    triggerRefs.current.get(current.index)?.focus();
    suppressNextFocusOpenRef.current = false;
  };

  useLayoutEffect(() => {
    const el = ref.current;
    const width = el?.offsetWidth ?? 0;
    const height = el?.offsetHeight ?? 0;
    setPosition({
      left: Math.max(EDGE, Math.min(x, window.innerWidth - width - EDGE)),
      top: Math.max(EDGE, Math.min(y, window.innerHeight - height - EDGE)),
    });
  }, [x, y]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (openSubmenuRef.current !== null) {
        closeSubmenuAndFocusTrigger();
        return;
      }
      close.current();
    };
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) close.current();
    };
    // Focus the menu so Escape and arrow keys do not reach the shell.
    ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    initialFocusRef.current = false;
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, []);

  const activeSubmenuItem =
    openSubmenu !== null && items[openSubmenu.index] && isSubmenuItem(items[openSubmenu.index])
      ? (items[openSubmenu.index] as ContextMenuSubmenuItem)
      : null;
  const activeAnchor = openSubmenu !== null ? triggerRefs.current.get(openSubmenu.index) ?? null : null;

  return (
    <div
      ref={ref}
      className="context-menu"
      role="menu"
      style={{ left: `${position.left}px`, top: `${position.top}px` }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item, index) =>
        "separator" in item ? (
          <div key={`sep-${index}`} role="separator" className="context-menu__separator" />
        ) : isSubmenuItem(item) ? (
          <button
            key={item.label}
            ref={(el) => {
              if (el) triggerRefs.current.set(index, el);
              else triggerRefs.current.delete(index);
            }}
            type="button"
            role="menuitem"
            className={`context-menu__item context-menu__item--submenu${item.danger ? " context-menu__item--danger" : ""}${openSubmenu?.index === index ? " context-menu__item--open" : ""}`}
            disabled={item.disabled}
            title={item.title}
            aria-label={item.label}
            aria-haspopup="menu"
            aria-expanded={openSubmenu?.index === index}
            onMouseDown={keepFocus ? (e) => e.preventDefault() : undefined}
            onMouseEnter={() => {
              if (!item.disabled) setOpenSubmenu({ index, focusFirst: false });
            }}
            onFocus={() => {
              if (!initialFocusRef.current && !suppressNextFocusOpenRef.current && !item.disabled) {
                setOpenSubmenu({ index, focusFirst: false });
              }
            }}
            onClick={() => {
              if (!item.disabled) setOpenSubmenu({ index, focusFirst: false });
            }}
            onKeyDown={(e) => {
              if (item.disabled) return;
              if (e.key === "ArrowRight" || e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setOpenSubmenu({ index, focusFirst: true });
              } else if (e.key === "ArrowLeft" && openSubmenu?.index === index) {
                e.preventDefault();
                setOpenSubmenu(null);
              }
            }}
          >
            {item.icon && (
              <span className="context-menu__icon" style={ICON_STYLE} aria-hidden="true">
                {item.icon}
              </span>
            )}
            {item.swatch && <span className="context-menu__swatch" style={{ background: item.swatch }} aria-hidden="true" />}
            {item.label}
            <span className="context-menu__chevron" aria-hidden="true">▸</span>
          </button>
        ) : (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            className={`context-menu__item${item.danger ? " context-menu__item--danger" : ""}`}
            disabled={item.disabled}
            title={item.title}
            // Named by its label; its keys are announced apart.
            aria-label={item.shortcut ? item.label : undefined}
            aria-keyshortcuts={item.shortcut}
            onMouseDown={keepFocus ? (e) => e.preventDefault() : undefined}
            onMouseEnter={() => {
              if (openSubmenu !== null) setOpenSubmenu(null);
            }}
            onClick={() => {
              if (!item.keepOpen) onClose();
              item.onSelect();
            }}
          >
            {item.icon && (
              <span className="context-menu__icon" style={ICON_STYLE} aria-hidden="true">
                {item.icon}
              </span>
            )}
            {item.swatch && <span className="context-menu__swatch" style={{ background: item.swatch }} aria-hidden="true" />}
            {item.label}
            {item.shortcut && <kbd className="context-menu__shortcut">{item.shortcut}</kbd>}
          </button>
        ),
      )}
      {activeSubmenuItem && activeAnchor && openSubmenu !== null && (
        <SubmenuPanel
          anchor={activeAnchor}
          items={activeSubmenuItem.submenu}
          keepFocus={keepFocus}
          focusFirst={openSubmenu.focusFirst}
          onCloseAll={onClose}
          onCloseSubmenu={closeSubmenuAndFocusTrigger}
        />
      )}
      {children}
    </div>
  );
}
