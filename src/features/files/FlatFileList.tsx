import { useRef, useState, type LiHTMLAttributes } from "react";
import { useT } from "../../i18n/i18n";
import { InlineRename, useHoverF2 } from "../common/InlineRename";
import type { SftpEntry } from "../sftp/sftpClient";
import { formatDate, formatSize } from "../sftp/format";
import { EntryIcon, type IconPack } from "./iconPacks";

interface FlatFileListProps {
  entries: SftpEntry[];
  selected: string | null;
  onSelect: (entry: SftpEntry) => void;
  /** Double-click or Enter: enters a folder, opens a file (the list's own "open"). */
  onOpen: (entry: SftpEntry) => void;
  /** The list's own handlers for a row: context menu, drag, middle click. */
  rowProps: (entry: SftpEntry) => LiHTMLAttributes<HTMLLIElement>;
  details: boolean;
  /** The icon pack its rows are drawn with (Settings → Files); Material when missing. */
  iconPack?: IconPack;
  /** Renames an entry in place (F2, hover+F2, context menu, or toolbar). */
  onRename?: (entry: SftpEntry, name: string) => void;
  /** Optional parent-controlled path to start inline rename. */
  renamingPath?: string | null;
  /** Called when inline rename finishes (committed or cancelled). */
  onRenameDone?: () => void;
}

/** The plain list of a folder's entries, outside DEV mode (DEV mode shows a {@link FileTree}). */
export function FlatFileList({
  entries,
  selected,
  onSelect,
  onOpen,
  rowProps,
  details,
  iconPack = "material",
  onRename,
  renamingPath = null,
  onRenameDone,
}: FlatFileListProps) {
  const t = useT();
  const [editing, setEditing] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const activeEditing = onRename ? (editing ?? renamingPath) : null;

  const finishRename = (entry: SftpEntry) => {
    setEditing(null);
    onRenameDone?.();
    rowRefs.current.get(entry.path)?.focus();
  };

  useHoverF2(
    hovered,
    (path) => {
      if (onRename) setEditing(path);
    },
    Boolean(onRename) && activeEditing === null,
  );

  return (
    <ul className="sftp__list">
      {entries.map((entry) => {
        const extra = rowProps(entry);
        return (
          <li
            key={entry.path}
            ref={(el) => {
              if (el) rowRefs.current.set(entry.path, el);
              else rowRefs.current.delete(entry.path);
            }}
            className={`sftp-row${entry.path === selected ? " sftp-row--selected" : ""}`}
            tabIndex={0}
            title={entry.path}
            {...extra}
            onMouseEnter={(e) => {
              extra.onMouseEnter?.(e);
              setHovered(entry.path);
            }}
            onMouseLeave={(e) => {
              extra.onMouseLeave?.(e);
              setHovered((prev) => (prev === entry.path ? null : prev));
            }}
            onClick={() => onSelect(entry)}
            onDoubleClick={() => onOpen(entry)}
            onKeyDown={(e) => {
              if (e.key === "Enter") onOpen(entry);
              else if (e.key === "F2" && onRename) {
                e.preventDefault();
                setEditing(entry.path);
              }
            }}
          >
            <EntryIcon pack={iconPack} name={entry.name} kind={entry.kind} />
            {activeEditing === entry.path ? (
              <InlineRename
                value={entry.name}
                ariaLabel={t("sftp.dialog.renameTo", { name: entry.name })}
                selectStem={entry.kind !== "dir"}
                className="sftp-row__rename"
                onCommit={(next) => {
                  finishRename(entry);
                  onRename?.(entry, next);
                }}
                onCancel={() => finishRename(entry)}
              />
            ) : (
              <span className="sftp-row__name">{entry.name}</span>
            )}
            {details && (
              <>
                <span className="sftp-row__size">{entry.kind === "dir" ? "" : formatSize(entry.size)}</span>
                <span className="sftp-row__date">{entry.modified ? formatDate(entry.modified) : ""}</span>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}
