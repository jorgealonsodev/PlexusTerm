import { useT } from "../../i18n/i18n";
import { GitBadge, gitNameClass } from "./GitBadge";
import type { ChangedFile } from "./gitStatus";
import { EntryIcon, type IconPack } from "./iconPacks";

interface ChangesListProps {
  files: ChangedFile[];
  iconPack: IconPack;
  /** Opens a changed file, by its path relative to the listed folder. */
  onOpen: (path: string) => void;
}

/**
 * The files git sees changed under the listed folder, like VS Code's Source Control list: the
 * name, the folder it is in and its status letter. A click opens the file; a deleted one has
 * nothing to open.
 */
export function ChangesList({ files, iconPack, onOpen }: ChangesListProps) {
  const t = useT();
  if (files.length === 0) return <p className="sidebar__note">{t("sftp.panel.noChanges")}</p>;
  return (
    <ul className="sftp__list sftp__changes" aria-label={t("sftp.panel.changes")}>
      {files.map(({ path, decoration }) => {
        const folder = path.endsWith("/");
        const parts = path.replace(/\/$/, "").split("/");
        const name = parts.pop()!;
        const dir = parts.join("/");
        const open = () => {
          if (!decoration.strike && !folder) onOpen(path);
        };
        return (
          <li
            key={path}
            className="sftp-row"
            title={path}
            tabIndex={0}
            onClick={open}
            onKeyDown={(e) => {
              if (e.key === "Enter") open();
            }}
          >
            <EntryIcon pack={iconPack} name={name} kind={folder ? "dir" : "file"} open={false} />
            <span className={`sftp-row__name${gitNameClass(decoration)}`}>{name}</span>
            {dir && <span className="sftp-change__dir">{dir}</span>}
            <GitBadge decoration={decoration} />
          </li>
        );
      })}
    </ul>
  );
}
