import { useState, type FormEvent } from "react";
import type { RdpTarget, SshTarget } from "../sessions/types";
import { parseRdpQuickConnect } from "../rdp/rdpForm";
import { DEFAULT_TMUX_SESSION, parseQuickConnect, type QuickConnectForm } from "./quickConnect";
import { checkSetter, fieldSetter, SshFields } from "./SshFields";
import { useT } from "../../i18n/i18n";

/** The protocols quick connect offers (R3b). */
export type QuickConnectProtocol = "ssh" | "rdp";

interface QuickConnectDialogProps {
  /** The protocol shown first (SSH unless given). */
  initialProtocol?: QuickConnectProtocol;
  onConnect: (target: SshTarget | RdpTarget) => void;
  onCancel: () => void;
}

const emptyForm: QuickConnectForm = {
  host: "",
  port: "",
  username: "",
  method: "password",
  password: "",
  keyPath: "~/.ssh/id_ed25519",
  passphrase: "",
  forwardAgent: false,
  tmux: false,
  tmuxSession: DEFAULT_TMUX_SESSION,
  proxyCommand: "",
};

export function QuickConnectDialog({ initialProtocol = "ssh", onConnect, onCancel }: QuickConnectDialogProps) {
  const t = useT();
  const [protocol, setProtocol] = useState<QuickConnectProtocol>(initialProtocol);
  const [form, setForm] = useState(emptyForm);
  /** The RDP address, `[DOMAIN\]user@host[:port]`. */
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const result = protocol === "rdp" ? parseRdpQuickConnect(address) : parseQuickConnect(form);
    if (result.ok) onConnect(result.target);
    else setError(result.error);
  };

  return (
    <div className="overlay" onKeyDown={(e) => e.key === "Escape" && onCancel()}>
      <form className="dialog" onSubmit={submit} aria-labelledby="qc-title">
        <h2 id="qc-title">{protocol === "rdp" ? t("rdp.quickConnect.title") : t("sessions.ssh.title")}</h2>
        <label className="field">
          {t("rdp.quickConnect.protocol")}
          <select
            value={protocol}
            onChange={(e) => {
              setProtocol(e.target.value === "rdp" ? "rdp" : "ssh");
              setError(null);
            }}
          >
            <option value="ssh">SSH</option>
            <option value="rdp">RDP</option>
          </select>
        </label>
        {protocol === "rdp" ? (
          <label className="field">
            {t("rdp.quickConnect.address")}
            <input
              autoFocus
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder={t("rdp.quickConnect.addressPlaceholder")}
              spellCheck={false}
            />
          </label>
        ) : (
          <SshFields
            form={form}
            set={fieldSetter(setForm)}
            check={checkSetter(setForm)}
            withSecrets
            autoFocusHost
          />
        )}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="dialog__actions">
          <button type="button" className="btn" onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button type="submit" className="btn btn--primary">
            {t("common.connect")}
          </button>
        </div>
      </form>
    </div>
  );
}
