import { X } from "lucide-react";
import { useT } from "../../i18n/i18n";
import type { LocalTarget } from "../sessions/types";
import type { TerminalSettings } from "../settings/settings";
import { TerminalView } from "../terminal/TerminalView";

/** The popup terminal shown (or hidden) over the workspace (S7). */
export interface PopupState {
  /** Changes for each popup opened, so a new one never reuses the last one's session. */
  id: number;
  /** What the header shows: the command's name, or "Shell". */
  name: string;
  /** The command line it runs, "" for a plain shell. */
  command: string;
  target: LocalTarget;
  hidden: boolean;
  /** The failing exit status of its process, which stays on screen until the popup is closed. */
  failed: number | null;
}

interface PopupTerminalProps {
  popup: PopupState;
  settings: TerminalSettings;
  /** The key that hides and shows it, for the header's hint; "" when unbound. */
  toggleShortcut: string;
  onExit: (code: number | null) => void;
  onClose: () => void;
}

/**
 * A large terminal over the active tab that leaves its panes as they are, like herdr's popups: it runs
 * a shell or one command and closes when that ends successfully. Hidden, it keeps running.
 */
export function PopupTerminal({ popup, settings, toggleShortcut, onExit, onClose }: PopupTerminalProps) {
  const t = useT();
  return (
    <div className="popup-terminal" hidden={popup.hidden}>
      <div className="popup-terminal__panel" role="dialog" aria-modal="false" aria-label={t("popup.title", { name: popup.name })}>
        <div className="popup-terminal__header">
          <span className="popup-terminal__name" dir="auto" title={popup.command || undefined}>
            {popup.name}
          </span>
          {popup.failed !== null && (
            <span className="popup-terminal__failed" role="status">
              {t("popup.exited", { code: popup.failed })}
            </span>
          )}
          {toggleShortcut && <span className="popup-terminal__hint muted">{t("popup.hideHint", { shortcut: toggleShortcut })}</span>}
          <button
            type="button"
            className="btn btn--icon"
            aria-label={t("popup.close")}
            title={t("popup.close")}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
        <div className="popup-terminal__body">
          <TerminalView
            key={popup.id}
            target={popup.target}
            active={!popup.hidden}
            focused
            onTitle={() => {}}
            onExit={onExit}
            settings={settings}
          />
        </div>
      </div>
    </div>
  );
}
