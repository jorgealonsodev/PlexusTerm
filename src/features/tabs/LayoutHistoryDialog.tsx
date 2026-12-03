import { useState } from "react";
import { useT } from "../../i18n/i18n";
import type { LayoutSnapshot, LayoutSummary } from "./layoutHistory";

interface LayoutHistoryDialogProps {
  /** Newest first. */
  snapshots: readonly LayoutSnapshot[];
  summarize: (snapshot: LayoutSnapshot) => LayoutSummary;
  onOpen: (snapshot: LayoutSnapshot) => void;
  /** Opens only the snapshot's tab at `index`. */
  onOpenTab: (snapshot: LayoutSnapshot, index: number) => void;
  onDelete: (snapshot: LayoutSnapshot) => void;
  onClear: () => void;
  onClose: () => void;
}

/** How many titles a snapshot shows before "…". */
const SHOWN_TITLES = 3;

/** When a snapshot was taken, as shown in the list and in its buttons' names. */
export const snapshotTime = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });

/** The layout history (S14): open a past layout of the tabs, delete one, or clear them all. */
export function LayoutHistoryDialog({ snapshots, summarize, onOpen, onOpenTab, onDelete, onClear, onClose }: LayoutHistoryDialogProps) {
  const t = useT();
  /** The snapshot whose tabs are shown, by its time. */
  const [viewed, setViewed] = useState<number | null>(null);
  return (
    <div className="overlay" onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <div className="dialog tab-sets layout-history" role="dialog" aria-labelledby="layout-history-title">
        <h2 id="layout-history-title">{t("app.layoutHistory.title")}</h2>
        <p className="muted">{t("app.layoutHistory.help")}</p>
        {snapshots.length === 0 ? (
          <p className="muted">{t("app.layoutHistory.empty")}</p>
        ) : (
          <ul className="tab-sets__list">
            {snapshots.map((snapshot) => {
              const time = snapshotTime(snapshot.at);
              const { tabs, groups, titles, details: tabDetails } = summarize(snapshot);
              const open = viewed === snapshot.at;
              const shown = titles.slice(0, SHOWN_TITLES).join(", ") + (titles.length > SHOWN_TITLES ? ", …" : "");
              const details = [
                t("app.tabSets.tabCount", { count: tabs }),
                ...(groups.length ? [t("app.layoutHistory.groups", { names: groups.join(", ") })] : []),
                ...(shown ? [shown] : []),
              ];
              return (
                <li key={snapshot.at} className="tab-sets__item">
                  <span className="tab-sets__name">{time}</span>
                  <span className="muted layout-history__summary">{details.join(" · ")}</span>
                  <button
                    type="button"
                    className="btn"
                    aria-expanded={open}
                    aria-label={t("app.layoutHistory.viewSnapshot", { time })}
                    onClick={() => setViewed(open ? null : snapshot.at)}
                  >
                    {t("app.layoutHistory.view")}
                  </button>
                  <button
                    type="button"
                    className="btn btn--primary"
                    aria-label={t("app.layoutHistory.openSnapshot", { time })}
                    onClick={() => onOpen(snapshot)}
                  >
                    {t("common.open")}
                  </button>
                  <button
                    type="button"
                    className="btn btn--danger"
                    aria-label={t("app.layoutHistory.deleteSnapshot", { time })}
                    onClick={() => onDelete(snapshot)}
                  >
                    {t("common.delete")}
                  </button>
                  {open && (
                    <ul className="layout-history__tabs" aria-label={t("app.layoutHistory.tabsOf", { time })}>
                      {tabDetails.map((tab, i) => {
                        const title = tab.title ?? t("app.layoutHistory.deletedSession");
                        // A folder the title already shows (a shell's "user@host: folder") is not repeated.
                        const more = [
                          ...(tab.group ? [tab.group] : []),
                          ...tab.folders.filter((folder) => !title.includes(folder)),
                          ...(tab.panes > 1 ? [t("app.layoutHistory.panes", { count: tab.panes })] : []),
                          ...(tab.cli ? [tab.cli] : []),
                        ].join(" · ");
                        return (
                          <li
                            key={i}
                            tabIndex={0}
                            title={t("app.layoutHistory.openTabHint")}
                            onDoubleClick={() => onOpenTab(snapshot, i)}
                            onKeyDown={(e) => e.key === "Enter" && onOpenTab(snapshot, i)}
                          >
                            <span className="layout-history__tab-title">
                              {title}
                            </span>
                            {more && (
                              <span className="muted layout-history__tab-more">
                                {more}
                              </span>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <div className="dialog__actions">
          <button type="button" className="btn btn--danger" disabled={snapshots.length === 0} onClick={onClear}>
            {t("app.layoutHistory.clear")}
          </button>
          <button type="button" className="btn btn--primary" autoFocus onClick={onClose}>
            {t("common.close")}
          </button>
        </div>
      </div>
    </div>
  );
}
