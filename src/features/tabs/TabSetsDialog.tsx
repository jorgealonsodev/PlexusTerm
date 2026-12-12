import { useState } from "react";
import { useT } from "../../i18n/i18n";
import { InlineRename, useHoverF2 } from "../common/InlineRename";
import { ContextMenu } from "../menu/ContextMenu";
import type { TabSet } from "./tabSets";

interface TabSetsDialogProps {
  sets: readonly TabSet[];
  onSave: () => void;
  onOpen: (set: TabSet) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (set: TabSet) => void;
  onClose: () => void;
}

/** The saved tab sets (S2): open, rename or delete each one, or save the open tabs as a new one. */
export function TabSetsDialog({ sets, onSave, onOpen, onRename, onDelete, onClose }: TabSetsDialogProps) {
  const t = useT();
  const [renamingName, setRenamingName] = useState<string | null>(null);
  const [hoveredName, setHoveredName] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ set: TabSet; x: number; y: number } | null>(null);
  useHoverF2(hoveredName, (name) => setRenamingName(name), renamingName === null);

  return (
    <div className="overlay" onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <div className="dialog tab-sets" role="dialog" aria-labelledby="tab-sets-title">
        <h2 id="tab-sets-title">{t("app.tabSets.title")}</h2>
        <p className="muted">{t("app.tabSets.help")}</p>
        {sets.length === 0 ? (
          <p className="muted">{t("app.tabSets.empty")}</p>
        ) : (
          <ul className="tab-sets__list">
            {sets.map((set) => {
              const isRenaming = renamingName === set.name;
              return (
                <li
                  key={set.name}
                  className="tab-sets__item"
                  tabIndex={0}
                  onMouseEnter={() => setHoveredName(set.name)}
                  onMouseLeave={() => setHoveredName((prev) => (prev === set.name ? null : prev))}
                  onKeyDown={(e) => {
                    if (e.key === "F2" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
                      e.preventDefault();
                      e.stopPropagation();
                      setRenamingName(set.name);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setMenu({ set, x: e.clientX, y: e.clientY });
                  }}
                >
                  {isRenaming ? (
                    <InlineRename
                      value={set.name}
                      ariaLabel={t("common.rename")}
                      onCommit={(next) => {
                        setRenamingName(null);
                        onRename(set.name, next);
                      }}
                      onCancel={() => setRenamingName(null)}
                    />
                  ) : (
                    <span className="tab-sets__name">{set.name}</span>
                  )}
                  <span className="muted">{t("app.tabSets.tabCount", { count: set.tabs.tabs.length })}</span>
                  <button
                    type="button"
                    className="btn btn--primary"
                    aria-label={t("app.tabSets.openSet", { name: set.name })}
                    onClick={() => onOpen(set)}
                  >
                    {t("common.open")}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    aria-label={t("app.tabSets.renameSet", { name: set.name })}
                    onClick={() => setRenamingName(set.name)}
                  >
                    {t("common.rename")}
                  </button>
                  <button
                    type="button"
                    className="btn btn--danger"
                    aria-label={t("app.tabSets.deleteSet", { name: set.name })}
                    onClick={() => onDelete(set)}
                  >
                    {t("common.delete")}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {menu && (
          <ContextMenu
            x={menu.x}
            y={menu.y}
            items={[
              { label: t("common.open"), onSelect: () => onOpen(menu.set) },
              { label: t("common.rename"), onSelect: () => setRenamingName(menu.set.name) },
              { label: t("common.delete"), onSelect: () => onDelete(menu.set) },
            ]}
            onClose={() => setMenu(null)}
          />
        )}
        <div className="dialog__actions">
          <button type="button" className="btn" onClick={onSave}>
            {t("app.tabSets.saveCurrent")}
          </button>
          <button type="button" className="btn btn--primary" autoFocus onClick={onClose}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </div>
  );
}
