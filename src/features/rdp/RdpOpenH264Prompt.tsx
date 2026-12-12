import { useEffect, useRef, useState } from "react";
import { Video } from "lucide-react";
import { useT } from "../../i18n/i18n";
import { openH264ErrorText, rdpDownloadOpenH264, type OpenH264Status } from "./rdpOpenH264";
import { DIAG_PROTOCOL, diagError, errorFacts } from "./remoteDiag";

interface RdpOpenH264PromptProps {
  /** What the backend reported: the pinned version and Cisco address the download would read. */
  status: OpenH264Status;
  /** The library was downloaded, verified and installed: the caller offers the reconnect. */
  onInstalled: (status: OpenH264Status) => void;
  /** **Not now**: nothing is downloaded, and later sessions do not offer it again (S19b). */
  onDismiss: () => void;
}

/**
 * The explicit consent for Cisco's OpenH264 (S19b, PRD §12): H.264 is patent-encumbered, so
 * PlexusTerm never bundles a decoder and never downloads one by itself. The dialog says why the
 * codec is offered, credits Cisco, names the pinned address and the SHA-256 check, and downloads
 * only when **Download and enable** is clicked. A failure is explained in the user's language and
 * can be retried; **Not now** and Escape (while nothing is downloading) dismiss it.
 */
export function RdpOpenH264Prompt({ status, onInstalled, onDismiss }: RdpOpenH264PromptProps) {
  const t = useT();
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Whether the dialog is still on screen: a download that lands after it is ignored. */
  const live = useRef(true);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const download = async () => {
    if (downloading) return;
    setDownloading(true);
    setError(null);
    try {
      const installed = await rdpDownloadOpenH264();
      if (live.current) onInstalled(installed);
    } catch (err) {
      // S21: the pinned download or its SHA-256 check failed; the URL and the bytes are not logged.
      diagError(DIAG_PROTOCOL.RDP, `OpenH264 was not installed (${errorFacts(DIAG_PROTOCOL.RDP, err)})`);
      if (live.current) setError(openH264ErrorText(err));
    } finally {
      if (live.current) setDownloading(false);
    }
  };

  return (
    <div
      className="overlay"
      // A download under way is not cancelled by a keystroke: the file is half written nowhere else.
      onKeyDown={(e) => e.key === "Escape" && !downloading && onDismiss()}
      data-rdp-openh264-prompt=""
    >
      <div className="dialog rdp-openh264" role="dialog" aria-labelledby="rdp-openh264-title">
        <h2 id="rdp-openh264-title" className="rdp-openh264__title">
          <Video size={18} aria-hidden="true" /> {t("rdp.openH264.title")}
        </h2>
        <p className="muted">{t("rdp.openH264.body")}</p>
        <p className="rdp-openh264__attribution">{t("rdp.openH264.attribution")}</p>
        {status.downloadUrl && (
          <p className="muted rdp-openh264__url" dir="ltr">
            {t("rdp.openH264.source", { url: status.downloadUrl })}
          </p>
        )}
        <p className="muted">{t("rdp.openH264.verify", { version: status.version })}</p>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog__actions">
          <button type="button" className="btn" disabled={downloading} onClick={onDismiss}>
            {t("rdp.openH264.notNow")}
          </button>
          <button type="button" className="btn btn--primary" disabled={downloading} onClick={() => void download()}>
            {downloading
              ? t("rdp.openH264.downloading")
              : error
                ? t("rdp.openH264.retry")
                : t("rdp.openH264.download")}
          </button>
        </div>
      </div>
    </div>
  );
}
