import { ShieldAlert, ShieldQuestion } from "lucide-react";
import { useT } from "../../i18n/i18n";
import type { VncCertificateInfo } from "./vncSession";

interface VncTrustPromptProps {
  /** `host:port`, as the pin is stored. */
  address: string;
  certificate: VncCertificateInfo;
  /** `AA:BB:…` over the certificate's SubjectPublicKeyInfo. */
  fingerprint: string;
  /** "Trust and connect": store the pin (R6a). */
  onTrust: () => void;
  onCancel: () => void;
  /** An action is being applied: the buttons wait. */
  busy?: boolean;
}

/**
 * The first connection to a VNC server PlexusTerm has no pin for (R6a): what the certificate says,
 * its SHA-256 SPKI fingerprint and whether it is self-signed. Nothing is accepted without the user's
 * choice; Cancel connects to nothing.
 */
export function VncTrustPrompt({ address, certificate, fingerprint, onTrust, onCancel, busy = false }: VncTrustPromptProps) {
  const t = useT();
  return (
    <div className="overlay" onKeyDown={(e) => e.key === "Escape" && onCancel()} data-vnc-trust="unknown">
      <div className="dialog rdp-trust" role="dialog" aria-labelledby="vnc-trust-title">
        <h2 id="vnc-trust-title" className="rdp-trust__title">
          <ShieldQuestion size={18} aria-hidden="true" /> {t("vnc.trust.title", { address })}
        </h2>
        <p className="muted">{t("vnc.trust.body")}</p>
        <dl className="rdp-trust__facts">
          <dt>{t("vnc.trust.subject")}</dt>
          <dd dir="auto">{certificate.subject}</dd>
          <dt>{t("vnc.trust.issuer")}</dt>
          <dd dir="auto">{certificate.issuer}</dd>
          <dt>{t("vnc.trust.validity")}</dt>
          <dd>
            {t("vnc.trust.validityRange", { from: certificate.notBefore, to: certificate.notAfter })}
          </dd>
          <dt>{t("vnc.trust.fingerprint")}</dt>
          <dd className="rdp-trust__fingerprint" data-vnc-fingerprint="">
            {fingerprint}
          </dd>
        </dl>
        <p className="muted">{certificate.selfSigned ? t("vnc.trust.selfSigned") : t("vnc.trust.notSelfSigned")}</p>
        <div className="dialog__actions">
          <button type="button" className="btn" disabled={busy} onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn btn--primary" disabled={busy} onClick={onTrust}>
            {t("vnc.trust.trust")}
          </button>
        </div>
      </div>
    </div>
  );
}

interface VncCertificateChangedPromptProps {
  address: string;
  /** The fingerprint that was pinned before (R6b). */
  expected: string;
  /** The fingerprint the server presented now. */
  received: string;
  /** "Forget old key and trust new": `vnc_forget_host` and `vnc_trust_host`, then a new connection. */
  onForgetAndTrust: () => void;
  onCancel: () => void;
  busy?: boolean;
}

/**
 * A pinned VNC server presented another key (R6b). Nothing is overwritten by itself: Cancel is the
 * default choice, and the new key is trusted only through the explicit action, which forgets the
 * old pin first.
 */
export function VncCertificateChangedPrompt({
  address,
  expected,
  received,
  onForgetAndTrust,
  onCancel,
  busy = false,
}: VncCertificateChangedPromptProps) {
  const t = useT();
  return (
    <div className="overlay" onKeyDown={(e) => e.key === "Escape" && onCancel()} data-vnc-trust="changed">
      <div className="dialog rdp-trust" role="dialog" aria-labelledby="vnc-trust-changed-title">
        <h2 id="vnc-trust-changed-title" className="rdp-trust__title">
          <ShieldAlert size={18} aria-hidden="true" /> {t("vnc.trust.changedTitle", { address })}
        </h2>
        <p className="form-error">{t("vnc.trust.changedBody")}</p>
        <dl className="rdp-trust__facts">
          <dt>{t("vnc.trust.expected")}</dt>
          <dd className="rdp-trust__fingerprint" data-vnc-expected="">
            {expected}
          </dd>
          <dt>{t("vnc.trust.received")}</dt>
          <dd className="rdp-trust__fingerprint" data-vnc-received="">
            {received}
          </dd>
        </dl>
        <div className="dialog__actions">
          {/* Cancel takes the focus: the safe choice is the default one (R6b). */}
          <button type="button" className="btn" autoFocus disabled={busy} onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={onForgetAndTrust}>
            {t("vnc.trust.forgetAndTrust")}
          </button>
        </div>
      </div>
    </div>
  );
}

interface VncDowngradePromptProps {
  address: string;
  /** "Forget pin": `vnc_forget_host`, then a new connection (R5, R6b). */
  onForget: () => void;
  onCancel: () => void;
  busy?: boolean;
}

/**
 * A host that had a pin no longer offers encryption (R5): the connection is refused, and only an
 * explicit Forget lets it proceed. Cancel leaves the pin in place.
 */
export function VncDowngradePrompt({ address, onForget, onCancel, busy = false }: VncDowngradePromptProps) {
  const t = useT();
  return (
    <div className="overlay" onKeyDown={(e) => e.key === "Escape" && onCancel()} data-vnc-trust="downgrade">
      <div className="dialog rdp-trust" role="dialog" aria-labelledby="vnc-downgrade-title">
        <h2 id="vnc-downgrade-title" className="rdp-trust__title">
          <ShieldAlert size={18} aria-hidden="true" /> {t("vnc.trust.downgradeTitle")}
        </h2>
        <p className="form-error">{t("vnc.trust.downgradeBody", { address })}</p>
        <div className="dialog__actions">
          {/* Cancel takes the focus: the pin is kept unless the user asks otherwise. */}
          <button type="button" className="btn" autoFocus disabled={busy} onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={onForget}>
            {t("vnc.trust.forgetPin")}
          </button>
        </div>
      </div>
    </div>
  );
}
