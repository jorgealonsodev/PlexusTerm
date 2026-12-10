import { useEffect, useState } from "react";
import { useT } from "../../i18n/i18n";
import { forgetRdpHost, knownRdpHosts, type KnownRdpHost } from "../rdp/rdpSession";

type State =
  | { kind: "loading" }
  | { kind: "ready"; hosts: KnownRdpHost[] }
  | { kind: "error" };

interface KnownRdpHostsProps {
  /** Whether the list is in sight (Settings → Connections): only then is it read. */
  active: boolean;
}

/**
 * Settings → Connections → Known RDP hosts (R6, R6b): the pinned certificate key of each host and
 * Forget, which makes the next connection ask again (R6a). A changed key is never accepted from
 * the connect dialog, only after forgetting it here.
 */
export function KnownRdpHosts({ active }: KnownRdpHostsProps) {
  const t = useT();
  const [state, setState] = useState<State>({ kind: "loading" });
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    let live = true;
    setState({ kind: "loading" });
    knownRdpHosts()
      .then((hosts) => live && setState({ kind: "ready", hosts }))
      .catch(() => live && setState({ kind: "error" }));
    return () => {
      live = false;
    };
  }, [active]);

  const forget = async (address: string) => {
    try {
      await forgetRdpHost(address);
      setState((current) =>
        current.kind === "ready"
          ? { kind: "ready", hosts: current.hosts.filter((host) => host.address !== address) }
          : current,
      );
      setStatus(t("rdp.knownHosts.forgotten"));
    } catch {
      setStatus(t("rdp.knownHosts.forgetFailed"));
    }
  };

  return (
    <div className="field known-hosts" data-rdp-known-hosts="">
      <p className="muted">{t("rdp.knownHosts.help")}</p>
      {state.kind === "loading" && <p className="muted">{t("rdp.knownHosts.title")}</p>}
      {state.kind === "error" && <p className="form-error">{t("rdp.knownHosts.loadFailed")}</p>}
      {state.kind === "ready" && state.hosts.length === 0 && (
        <p className="muted" data-rdp-known-hosts-empty="">
          {t("rdp.knownHosts.empty")}
        </p>
      )}
      {state.kind === "ready" && state.hosts.length > 0 && (
        <ul className="known-hosts__list">
          {state.hosts.map((host) => (
            <li key={host.address} className="known-hosts__host">
              <div className="known-hosts__text">
                <span className="known-hosts__address" dir="auto">
                  {host.address}
                </span>
                <span className="known-hosts__fingerprint" title={t("rdp.knownHosts.fingerprint")}>
                  {host.spkiSha256}
                </span>
                <span className="muted">
                  {host.subject} · {t("rdp.knownHosts.firstSeen")}{" "}
                  {new Date(host.firstSeen * 1000).toLocaleDateString()}
                </span>
              </div>
              <button
                type="button"
                className="btn"
                aria-label={`${t("rdp.knownHosts.forget")} ${host.address}`}
                onClick={() => void forget(host.address)}
              >
                {t("rdp.knownHosts.forget")}
              </button>
            </li>
          ))}
        </ul>
      )}
      {status && (
        <span className="muted" role="status" data-rdp-known-hosts-status="">
          {status}
        </span>
      )}
    </div>
  );
}
