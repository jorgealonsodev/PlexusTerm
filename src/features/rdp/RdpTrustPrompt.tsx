import { ShieldQuestion } from "lucide-react";
import { useT } from "../../i18n/i18n";
import type { RdpCertificateInfo } from "./rdpSession";

interface RdpTrustPromptProps {
  /** `host:port`, as the pin is stored. */
  address: string;
  certificate: RdpCertificateInfo;
  fingerprint: string;
  /** "Trust and connect": store the pin (R6a). */
  onTrust: () => void;
  /** "Connect once": store nothing (R6a). */
  onOnce: () => void;
  onCancel: () => void;
}

/**
 * The first connection to a host PlexusTerm has no pin for (R6a): what the certificate says, its
 * SHA-256 SPKI fingerprint, and whether it is self-signed. Nothing is accepted without one of the
 * two trust choices; Cancel connects to nothing.
 */
export function RdpTrustPrompt({ address, certificate, fingerprint, onTrust, onOnce, onCancel }: RdpTrustPromptProps) {
  const t = useT();
  return (
    <div className="overlay" onKeyDown={(e) => e.key === "Escape" && onCancel()} data-rdp-trust="">
      <div className="dialog rdp-trust" role="dialog" aria-labelledby="rdp-trust-title">
        <h2 id="rdp-trust-title" className="rdp-trust__title">
          <ShieldQuestion size={18} aria-hidden="true" /> {t("rdp.trust.title", { address })}
        </h2>
        <p className="muted">{t("rdp.trust.body")}</p>
        <dl className="rdp-trust__facts">
          <dt>{t("rdp.trust.subject")}</dt>
          <dd dir="auto">{certificate.subject}</dd>
          <dt>{t("rdp.trust.issuer")}</dt>
          <dd dir="auto">{certificate.issuer}</dd>
          <dt>{t("rdp.trust.validity")}</dt>
          <dd>
            {t("rdp.trust.validityRange", { from: certificate.notBefore, to: certificate.notAfter })}
          </dd>
          <dt>{t("rdp.trust.fingerprint")}</dt>
          <dd className="rdp-trust__fingerprint" data-rdp-fingerprint="">
            {fingerprint}
          </dd>
        </dl>
        <p className="muted">{certificate.selfSigned ? t("rdp.trust.selfSigned") : t("rdp.trust.notSelfSigned")}</p>
        <div className="dialog__actions">
          <button type="button" className="btn" onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn" onClick={onOnce}>
            {t("rdp.trust.once")}
          </button>
          <button type="button" className="btn btn--primary" onClick={onTrust}>
            {t("rdp.trust.always")}
          </button>
        </div>
      </div>
    </div>
  );
}
