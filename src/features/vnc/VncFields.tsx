import type { ChangeEvent } from "react";
import { useT } from "../../i18n/i18n";
import type { AppKey } from "../../i18n/catalogs";
import type { SavedSession } from "../sessions/library";
import type { VncForm } from "./vncForm";
import type { VncMode, VncQuality, VncScaling, VncSecurity } from "./vncTarget";

interface VncFieldsProps {
  form: VncForm;
  onChange: (form: VncForm) => void;
  /** The saved SSH sessions the tunnel may go through (R5a). */
  sessions?: readonly SavedSession[];
}

type TextField = "host" | "port" | "username";
type Flag = "viewOnly" | "sharedSession" | "clipboard";

const SECURITY_LABELS = {
  auto: "vnc.form.securityAuto",
  tls: "vnc.form.securityTls",
  "ssh-tunnel": "vnc.form.securitySshTunnel",
  none: "vnc.form.securityNone",
} as const satisfies Record<VncSecurity, AppKey>;

const MODE_LABELS = {
  embedded: "vnc.form.modeEmbedded",
  native: "vnc.form.modeNative",
} as const satisfies Record<VncMode, AppKey>;

const QUALITY_LABELS = {
  auto: "vnc.form.qualityAuto",
  lan: "vnc.form.qualityLan",
  broadband: "vnc.form.qualityBroadband",
  low: "vnc.form.qualityLow",
} as const satisfies Record<VncQuality, AppKey>;

const SCALING_LABELS = {
  remote: "vnc.form.scalingRemote",
  fit: "vnc.form.scalingFit",
  none: "vnc.form.scalingNone",
} as const satisfies Record<VncScaling, AppKey>;

/** A select of every value of an enumerated setting, labelled from the catalogue. */
function Choice<T extends string>({
  label,
  value,
  labels,
  onChange,
}: {
  label: string;
  value: T;
  labels: Record<T, AppKey>;
  onChange: (value: T) => void;
}) {
  const t = useT();
  return (
    <label className="field">
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value as T)}>
        {(Object.keys(labels) as T[]).map((option) => (
          <option key={option} value={option}>
            {t(labels[option])}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The settings of a saved VNC session (R1): where it connects, how it is encrypted, and its picture. */
export function VncFields({ form, onChange, sessions = [] }: VncFieldsProps) {
  const t = useT();
  const text = (field: TextField) => ({
    value: form[field],
    onChange: (e: ChangeEvent<HTMLInputElement>) => onChange({ ...form, [field]: e.target.value }),
  });
  const flag = (field: Flag) => ({
    type: "checkbox",
    checked: form[field],
    onChange: (e: ChangeEvent<HTMLInputElement>) => onChange({ ...form, [field]: e.target.checked }),
  });
  return (
    <>
      <div className="form-row">
        <label className="field field--grow">
          {t("vnc.form.host")}
          <input {...text("host")} placeholder={t("vnc.form.hostPlaceholder")} spellCheck={false} />
        </label>
        <label className="field field--port">
          {t("common.port")}
          <input {...text("port")} placeholder="5900" inputMode="numeric" />
        </label>
      </div>
      <label className="field">
        {t("vnc.form.username")}
        <input {...text("username")} autoComplete="username" spellCheck={false} />
      </label>
      <Choice
        label={t("vnc.form.mode")}
        value={form.mode}
        labels={MODE_LABELS}
        onChange={(mode) => onChange({ ...form, mode })}
      />
      <Choice
        label={t("vnc.form.security")}
        value={form.security}
        labels={SECURITY_LABELS}
        onChange={(security) => onChange({ ...form, security })}
      />
      {form.security === "ssh-tunnel" && (
        <>
          <label className="field">
            {t("vnc.form.tunnel")}
            <select value={form.tunnelVia} onChange={(e) => onChange({ ...form, tunnelVia: e.target.value })}>
              <option value="">{t("vnc.form.tunnelNone")}</option>
              {sessions.map((session) => (
                <option key={session.id} value={session.id}>
                  {session.name}
                </option>
              ))}
            </select>
          </label>
          <p className="muted">{t("vnc.form.tunnelDetail")}</p>
        </>
      )}
      {form.security === "none" && <p className="form-warning">{t("vnc.form.securityNoneWarning")}</p>}
      <div className="form-row">
        <Choice
          label={t("vnc.form.quality")}
          value={form.quality}
          labels={QUALITY_LABELS}
          onChange={(quality) => onChange({ ...form, quality })}
        />
        <Choice
          label={t("vnc.form.scaling")}
          value={form.scaling}
          labels={SCALING_LABELS}
          onChange={(scaling) => onChange({ ...form, scaling })}
        />
      </div>
      <label className="check">
        <input {...flag("viewOnly")} />
        {t("vnc.form.viewOnly")}
      </label>
      <label className="check">
        <input {...flag("sharedSession")} />
        {t("vnc.form.sharedSession")}
      </label>
      <label className="check">
        <input {...flag("clipboard")} />
        {t("vnc.form.clipboard")}
      </label>
      <p className="muted">{t("vnc.form.passwordNote")}</p>
    </>
  );
}
