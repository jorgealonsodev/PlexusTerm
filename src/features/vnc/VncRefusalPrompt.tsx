import { useState } from "react";
import { ShieldAlert } from "lucide-react";
import { useT } from "../../i18n/i18n";

interface SshChoice {
  id: string;
  name: string;
}

interface VncRefusalPromptProps {
  /** `host:port` of the server that refused the clear-text connection. */
  address: string;
  /** The saved SSH sessions a tunnel could run through (R5a). */
  sshSessions: readonly SshChoice[];
  /** "Connect through SSH": the chosen session becomes the tunnel and the connection is retried. */
  onConnectThroughSsh: (sessionId: string) => void;
  /** "Connect without encryption", after the confirmation below (R5). */
  onConnectUnencrypted: () => void;
  /** Opens the session editor, to save an SSH session or change the session's Security. */
  onEditSession?: () => void;
  onCancel: () => void;
}

/**
 * R5's refusal of a clear-text connection to a public peer (`insecurePeer`): the notice, and the
 * three ways forward — an SSH tunnel through a saved session, no encryption after a confirmation,
 * or Cancel. Nothing is chosen or saved without a click, and Cancel connects to nothing.
 */
export function VncRefusalPrompt({
  address,
  sshSessions,
  onConnectThroughSsh,
  onConnectUnencrypted,
  onEditSession,
  onCancel,
}: VncRefusalPromptProps) {
  const t = useT();
  const [chosen, setChosen] = useState(sshSessions[0]?.id ?? "");
  const [confirming, setConfirming] = useState(false);
  const title = confirming ? t("vnc.refusal.confirmTitle") : t("vnc.refusal.title");
  return (
    <div className="overlay" onKeyDown={(e) => e.key === "Escape" && onCancel()} data-vnc-refusal={confirming ? "confirm" : "refused"}>
      <div className="dialog rdp-trust" role="alertdialog" aria-labelledby="vnc-refusal-title">
        <h2 id="vnc-refusal-title" className="rdp-trust__title">
          <ShieldAlert size={18} aria-hidden="true" /> {title}
        </h2>
        <p className="muted">{confirming ? t("vnc.refusal.confirmBody") : t("vnc.refusal.body")}</p>
        <p className="muted" dir="auto">
          {address}
        </p>
        {confirming ? (
          <div className="dialog__actions">
            <button type="button" className="btn" autoFocus onClick={() => setConfirming(false)}>
              {t("vnc.refusal.back")}
            </button>
            <button type="button" className="btn btn--danger" onClick={onConnectUnencrypted}>
              {t("vnc.refusal.confirm")}
            </button>
          </div>
        ) : (
          <>
            {sshSessions.length > 0 ? (
              <label className="field">
                {t("vnc.refusal.sshSession")}
                <select value={chosen} onChange={(e) => setChosen(e.target.value)}>
                  {sshSessions.map((session) => (
                    <option key={session.id} value={session.id}>
                      {session.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <p className="muted">{t("vnc.refusal.sshNone")}</p>
            )}
            <div className="dialog__actions">
              <button type="button" className="btn" autoFocus onClick={onCancel}>
                {t("common.cancel")}
              </button>
              {onEditSession && (
                <button type="button" className="btn" onClick={onEditSession}>
                  {t("vnc.refusal.editSession")}
                </button>
              )}
              <button type="button" className="btn" onClick={() => setConfirming(true)}>
                {t("vnc.refusal.withoutEncryption")}
              </button>
              {sshSessions.length > 0 && (
                <button type="button" className="btn btn--primary" disabled={chosen === ""} onClick={() => onConnectThroughSsh(chosen)}>
                  {t("vnc.refusal.throughSsh")}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
