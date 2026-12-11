import { useEffect, useState } from "react";
import { useT } from "../../i18n/i18n";
import {
  openH264ErrorText,
  rdpDownloadOpenH264,
  rdpOpenH264Status,
  rdpRemoveOpenH264,
  type OpenH264Status,
} from "../rdp/rdpOpenH264";

type State =
  | { kind: "loading" }
  | { kind: "ready"; status: OpenH264Status }
  | { kind: "error" };

interface OpenH264CardProps {
  /** Whether the card is in sight (Settings → Connections): only then is it read. */
  active: boolean;
}

/**
 * Settings → Connections → Cisco OpenH264 (S19b, PRD §12): whether the decoder Path B needs for
 * H.264 is installed, the download that is the only way to get it, and Remove, which stops the
 * next session from advertising AVC. H.264 is patent-encumbered, so PlexusTerm never bundles the
 * decoder: this card and the pane's consent dialog are the only places that download it, and
 * these buttons are the only things that call the download.
 */
export function OpenH264Card({ active }: OpenH264CardProps) {
  const t = useT();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  /** What the last download or removal said, and what it failed with. */
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    let live = true;
    setState({ kind: "loading" });
    rdpOpenH264Status()
      .then((status) => live && setState({ kind: "ready", status }))
      .catch(() => live && setState({ kind: "error" }));
    return () => {
      live = false;
    };
  }, [active]);

  /** A download or a removal: the answer is the new status, and a refusal is shown as it is. */
  const run = async (action: () => Promise<OpenH264Status>, done: (status: OpenH264Status) => string) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const status = await action();
      setState({ kind: "ready", status });
      setNotice(done(status));
    } catch (err) {
      setError(openH264ErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  const status = state.kind === "ready" ? state.status : null;

  return (
    <div className="field openh264-card" data-rdp-openh264-card="">
      {state.kind === "loading" && <p className="muted">{t("rdp.openH264.settings.loading")}</p>}
      {state.kind === "error" && <p className="form-error">{t("rdp.openH264.settings.loadFailed")}</p>}
      {status && !status.supportedPlatform && <p className="muted">{t("rdp.openH264.settings.unsupported")}</p>}
      {status && status.supportedPlatform && !status.installed && (
        <>
          <p className="muted">{t("rdp.openH264.settings.notInstalled")}</p>
          <p className="rdp-openh264__attribution">{t("rdp.openH264.attribution")}</p>
          {status.downloadUrl && (
            <p className="muted rdp-openh264__url" dir="ltr">
              {t("rdp.openH264.source", { url: status.downloadUrl })}
            </p>
          )}
          <div className="form-row">
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void run(rdpDownloadOpenH264, (next) => t("rdp.openH264.settings.downloaded", { version: next.version }))}
            >
              {busy ? t("rdp.openH264.downloading") : t("rdp.openH264.settings.download")}
            </button>
          </div>
        </>
      )}
      {status && status.supportedPlatform && status.installed && (
        <>
          <p className="muted">{t("rdp.openH264.settings.installed", { version: status.version })}</p>
          {status.binaryName && (
            <code className="rdp-openh264__binary" dir="ltr">
              {status.binaryName}
            </code>
          )}
          <div className="form-row">
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void run(rdpRemoveOpenH264, () => t("rdp.openH264.settings.removed"))}
            >
              {busy ? t("rdp.openH264.settings.removing") : t("rdp.openH264.settings.remove")}
            </button>
          </div>
        </>
      )}
      {notice && (
        <span className="muted" role="status" data-rdp-openh264-status="">
          {notice}
        </span>
      )}
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}
