import { Monitor } from "lucide-react";
import { useT } from "../../i18n/i18n";
import { rdpAddress, type RdpTarget } from "../sessions/types";

/**
 * The pane of a remote desktop tab. Until the embedded client ships (RDP slice 7), it names the
 * desktop and says it cannot connect yet; it never starts a terminal or a connection.
 */
export function RdpView({ target, active }: { target: RdpTarget; active: boolean }) {
  const t = useT();
  return (
    <div className="terminal-pane rdp-pane" hidden={!active} role="status" aria-label={t("rdp.view.label", { address: rdpAddress(target) })}>
      <Monitor size={32} aria-hidden="true" />
      <p className="rdp-pane__address" dir="auto">{rdpAddress(target)}</p>
      <p className="muted">{t("rdp.view.notYet")}</p>
    </div>
  );
}
