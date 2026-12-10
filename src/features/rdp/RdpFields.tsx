import type { ChangeEvent } from "react";
import { useT } from "../../i18n/i18n";
import { RDP_SCALES } from "./rdpTarget";
import type { RdpForm } from "./rdpForm";
import type { RdpMode, RdpPerformance } from "../sessions/types";

interface RdpFieldsProps {
  form: RdpForm;
  onChange: (form: RdpForm) => void;
}

type TextField = "host" | "port" | "username" | "domain" | "width" | "height" | "scale" | "gateway" | "gatewayUser";
type Flag = "adminSession" | "clipboard" | "allowNonNla";

const PERFORMANCE_LABELS = {
  auto: "rdp.form.performanceAuto",
  lan: "rdp.form.performanceLan",
  broadband: "rdp.form.performanceBroadband",
  low: "rdp.form.performanceLow",
} as const satisfies Record<RdpPerformance, string>;

const MODE_LABELS = {
  embedded: "rdp.form.modeEmbedded",
  native: "rdp.form.modeNative",
} as const satisfies Record<RdpMode, string>;

/** The settings of a saved RDP session (R1); audio is kept but not shown yet. */
export function RdpFields({ form, onChange }: RdpFieldsProps) {
  const t = useT();
  const text = (field: TextField) => ({
    value: form[field],
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => onChange({ ...form, [field]: e.target.value }),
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
          {t("rdp.form.host")}
          <input {...text("host")} placeholder={t("rdp.form.hostPlaceholder")} spellCheck={false} />
        </label>
        <label className="field field--port">
          {t("common.port")}
          <input {...text("port")} placeholder="3389" inputMode="numeric" />
        </label>
      </div>
      <div className="form-row">
        <label className="field field--grow">
          {t("common.username")}
          <input {...text("username")} autoComplete="username" spellCheck={false} />
        </label>
        <label className="field field--grow">
          {t("rdp.form.domain")}
          <input {...text("domain")} spellCheck={false} />
        </label>
      </div>
      <div className="form-row">
        <label className="field field--grow">
          {t("rdp.form.resolution")}
          <select
            value={form.resolution}
            onChange={(e) => onChange({ ...form, resolution: e.target.value === "fixed" ? "fixed" : "fit" })}
          >
            <option value="fit">{t("rdp.form.fit")}</option>
            <option value="fixed">{t("rdp.form.fixed")}</option>
          </select>
        </label>
        <label className="field field--grow">
          {t("rdp.form.scale")}
          <select {...text("scale")}>
            <option value="">{t("rdp.form.scaleAuto")}</option>
            {RDP_SCALES.map((scale) => (
              <option key={scale} value={String(scale)}>{`${scale} %`}</option>
            ))}
          </select>
        </label>
      </div>
      {form.resolution === "fixed" && (
        <div className="form-row">
          <label className="field field--grow">
            {t("rdp.form.width")}
            <input {...text("width")} placeholder="1920" inputMode="numeric" />
          </label>
          <label className="field field--grow">
            {t("rdp.form.height")}
            <input {...text("height")} placeholder="1080" inputMode="numeric" />
          </label>
        </div>
      )}
      <label className="field">
        {t("rdp.form.mode")}
        <select value={form.mode} onChange={(e) => onChange({ ...form, mode: e.target.value as RdpMode })}>
          {(Object.keys(MODE_LABELS) as RdpMode[]).map((value) => (
            <option key={value} value={value}>
              {t(MODE_LABELS[value])}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        {t("rdp.form.performance")}
        <select
          value={form.performance}
          onChange={(e) => onChange({ ...form, performance: e.target.value as RdpPerformance })}
        >
          {(Object.keys(PERFORMANCE_LABELS) as RdpPerformance[]).map((value) => (
            <option key={value} value={value}>
              {t(PERFORMANCE_LABELS[value])}
            </option>
          ))}
        </select>
      </label>
      <label className="check">
        <input {...flag("adminSession")} />
        {t("rdp.form.adminSession")}
      </label>
      <label className="check">
        <input {...flag("clipboard")} />
        {t("rdp.form.clipboard")}
      </label>
      {form.clipboard && <p className="muted">{t("rdp.form.clipboardDetail")}</p>}
      <label className="check">
        <input {...flag("allowNonNla")} />
        {t("rdp.form.allowNonNla")}
      </label>
      {form.allowNonNla && <p className="form-warning">{t("rdp.form.nonNlaWarning")}</p>}
      <div className="form-row">
        <label className="field field--grow">
          {t("rdp.form.gateway")}
          <input {...text("gateway")} spellCheck={false} />
        </label>
        <label className="field field--grow">
          {t("rdp.form.gatewayUser")}
          <input {...text("gatewayUser")} spellCheck={false} />
        </label>
      </div>
      <p className="muted">{t("rdp.form.passwordNote")}</p>
    </>
  );
}
