import { Info, X } from "lucide-react";
import { useT } from "../../i18n/i18n";

interface NativeExitToastProps {
  /** What happened, translated (see `nativeExitNotice`). */
  text: string;
  /** Opens the edit dialog of the session that closed, when the notice has something to change there. */
  onEdit?: () => void;
  onClose: () => void;
}

/**
 * A native client that closed right away (T5): the same floating card as the app's other notices,
 * with an Edit action when the session's own settings can fix it (its `allowNonNla`).
 */
export function NativeExitToast({ text, onEdit, onClose }: NativeExitToastProps) {
  const t = useT();
  return (
    <div className="update-toast notice-toast" role="status" data-rdp-native-exit="">
      <div className="update-toast__head">
        <span className="update-toast__icon" aria-hidden>
          <Info size={16} />
        </span>
        <span className="notice-toast__text">{text}</span>
        <button className="btn btn--icon" aria-label={t("app.notice.dismiss")} title={t("app.notice.dismiss")} onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      {onEdit && (
        <div className="notice__actions">
          <button type="button" className="btn btn--primary" onClick={onEdit}>
            {t("common.edit")}
          </button>
        </div>
      )}
    </div>
  );
}
