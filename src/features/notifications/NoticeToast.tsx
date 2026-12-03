import { Info, X } from "lucide-react";
import { useT } from "../../i18n/i18n";

/** A short notice of the app (a worktree created, nothing to replay…), as a floating card like the update notice. */
export function NoticeToast({ text, onClose }: { text: string; onClose: () => void }) {
  const t = useT();
  return (
    <div className="update-toast notice-toast" role="status">
      <div className="update-toast__head">
        <span className="update-toast__icon" aria-hidden>
          <Info size={16} />
        </span>
        <span className="notice-toast__text">{text}</span>
        <button className="btn btn--icon" aria-label={t("app.notice.dismiss")} title={t("app.notice.dismiss")} onClick={onClose}>
          <X size={14} />
        </button>
      </div>
    </div>
  );
}
