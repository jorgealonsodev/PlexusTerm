import { useState } from "react";
import { useT } from "../../i18n/i18n";
import { InlineRename, useHoverF2 } from "../common/InlineRename";
import { ContextMenu } from "../menu/ContextMenu";
import type { LibraryStatus } from "../sessions/useSessionLibrary";
import { hotkeyLabel, type Macro, type MacroList } from "./macros";
import { HelpTip } from "../sidebar/HelpTip";

interface MacrosPanelProps {
  list: MacroList;
  status: LibraryStatus;
  saveError: string | null;
  /** False when there is no terminal pane to play into (or a macro is already running). */
  canPlay: boolean;
  onPlay: (macro: Macro) => void;
  onNew: () => void;
  onEdit: (macro: Macro) => void;
  onRename?: (id: string, name: string) => void;
  onDuplicate: (macro: Macro) => void;
  onDelete: (macro: Macro) => void;
  /** The record-macro shortcut named in the empty text; "" when it is unbound. */
  recordShortcut?: string;
}

/** The "Macros" sidebar tab (S16.3). */
export function MacrosPanel(props: MacrosPanelProps) {
  const t = useT();
  const { list, status, saveError, canPlay, recordShortcut = "Ctrl+Shift+R" } = props;
  const [query, setQuery] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ macro: Macro; x: number; y: number } | null>(null);
  const editable = status.state === "ready";
  const canRename = editable && !!props.onRename;
  useHoverF2(hoveredId, (id) => setRenamingId(id), canRename && renamingId === null);
  const needle = query.trim().toLowerCase();
  const shown = list.macros.filter((m) => m.name.toLowerCase().includes(needle));

  return (
    <div className="sidebar__panel">
      <div className="sidebar__header">
        <span>{t("macros.panel.title")}</span>
        {editable && (
          <span className="sidebar__actions">
            <button className="btn btn--small" onClick={props.onNew}>
              {t("macros.panel.new")}
            </button>
          </span>
        )}
      </div>
      {list.macros.length > 0 && (
        <input
          className="sidebar__search"
          placeholder={t("macros.panel.search")}
          aria-label={t("macros.panel.search")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      {status.state === "loading" && <p className="sidebar__note">{t("common.loading")}</p>}
      {status.state === "error" && (
        <p className="sidebar__note form-error">{t("macros.panel.readError", { message: status.message })}</p>
      )}
      {saveError && <p className="sidebar__note form-error">{t("macros.panel.saveError", { error: saveError })}</p>}
      {editable && list.macros.length === 0 && (
        <p className="sidebar__note">{recordShortcut ? t("macros.panel.empty", { shortcut: recordShortcut }) : t("macros.panel.emptyNoShortcut")}</p>
      )}
      {list.macros.length > 0 && shown.length === 0 && <p className="sidebar__note">{t("macros.panel.noMatch")}</p>}
      <ul className="tree">
        {shown.map((macro) => {
          const isRenaming = renamingId === macro.id;
          return (
            <li key={macro.id}>
              <div
                className="tree-row"
                tabIndex={0}
                title={t("macros.panel.steps", { count: macro.steps.length })}
                onMouseEnter={() => setHoveredId(macro.id)}
                onMouseLeave={() => setHoveredId((prev) => (prev === macro.id ? null : prev))}
                onKeyDown={(e) => {
                  if (canRename && e.key === "F2" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
                    e.preventDefault();
                    e.stopPropagation();
                    setRenamingId(macro.id);
                  }
                }}
                onContextMenu={(e) => {
                  if (!editable) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setMenu({ macro, x: e.clientX, y: e.clientY });
                }}
              >
                {isRenaming ? (
                  <InlineRename
                    value={macro.name}
                    ariaLabel={t("common.rename")}
                    onCommit={(next) => {
                      setRenamingId(null);
                      props.onRename?.(macro.id, next);
                    }}
                    onCancel={() => setRenamingId(null)}
                  />
                ) : (
                  <span className="tree-row__label" dir="auto">{macro.name}</span>
                )}
                {macro.hotkey !== undefined && <span className="macro__hotkey">{hotkeyLabel(macro.hotkey)}</span>}
                {editable && (
                  <span className="tree-row__actions">
                    <button title={t("common.edit")} aria-label={t("macros.panel.editNamed", { name: macro.name })} onClick={() => props.onEdit(macro)}>
                      ✎
                    </button>
                    <button
                      title={t("macros.panel.duplicate")}
                      aria-label={t("macros.panel.duplicateNamed", { name: macro.name })}
                      onClick={() => props.onDuplicate(macro)}
                    >
                      ⧉
                    </button>
                    <button
                      title={t("common.delete")}
                      aria-label={t("macros.panel.deleteNamed", { name: macro.name })}
                      onClick={() => props.onDelete(macro)}
                    >
                      🗑
                    </button>
                  </span>
                )}
                <button
                  className="btn btn--small"
                  aria-label={t("macros.panel.playNamed", { name: macro.name })}
                  title={t("macros.panel.play")}
                  disabled={!canPlay}
                  onClick={() => props.onPlay(macro)}
                >
                  ▶
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {menu && editable && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={[
            ...(props.onRename ? [{ label: t("common.rename"), onSelect: () => setRenamingId(menu.macro.id) }] : []),
            { label: t("common.edit"), onSelect: () => props.onEdit(menu.macro) },
            { label: t("common.delete"), onSelect: () => props.onDelete(menu.macro) },
          ]}
          onClose={() => setMenu(null)}
        />
      )}
      <div className="sidebar__help">
        <HelpTip text={t("macros.panel.hint")} />
      </div>
    </div>
  );
}
