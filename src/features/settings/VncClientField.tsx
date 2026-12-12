import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useT } from "../../i18n/i18n";
import { HelpTip } from "../sidebar/HelpTip";
import { programsDir } from "../platform/programsDir";
import { usePlatform } from "../platform/usePlatform";
import { isAbsoluteClientPath } from "../rdp/nativeClient";
import { vncErrorOf } from "../vnc/vncSession";
import { vncNativeClientFor, type VncNativeClientInfo } from "../vnc/vncNative";
import { fitsRdpClientPath, MAX_RDP_CLIENT_PATH_LENGTH } from "./settings";

type Check =
  | { state: "unknown" }
  | { state: "checking" }
  | { state: "tooLong" }
  | { state: "found"; client: VncNativeClientInfo }
  | { state: "none" }
  | { state: "relative" }
  | { state: "notFound" }
  | { state: "failed" };

interface VncClientFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** Whether the field is in sight (Settings → Connections): only then is the viewer checked. */
  active: boolean;
}

/** Whether `err` is the backend refusing the path itself (`invalidField` on `clientPath`). */
const isPathRefused = (err: unknown) => {
  const error = vncErrorOf(err);
  return error?.kind === "invalidField" && error.field === "clientPath";
};

/**
 * Settings → Connections → VNC client (V10, R15): an absolute path overriding the VNC viewer found,
 * checked through `vnc_native_client` as it is typed; empty shows the viewer found. The RDP client
 * field's rules, with the VNC viewer's own command.
 */
export function VncClientField({ value, onChange, active }: VncClientFieldProps) {
  const t = useT();
  const platform = usePlatform();
  const [check, setCheck] = useState<Check>({ state: "unknown" });
  const path = value.trim();

  useEffect(() => {
    if (!active) return;
    if (!fitsRdpClientPath(path)) {
      setCheck({ state: "tooLong" });
      return;
    }
    if (path && !isAbsoluteClientPath(path)) {
      setCheck({ state: "relative" });
      return;
    }
    // Until the backend answers, the previous path's result no longer applies.
    setCheck({ state: "checking" });
    let live = true;
    vncNativeClientFor(path)
      .then((client) => live && setCheck(client ? { state: "found", client } : { state: "none" }))
      .catch((err: unknown) => live && setCheck({ state: isPathRefused(err) ? "notFound" : "failed" }));
    return () => {
      live = false;
    };
  }, [active, path]);

  const browse = async () => {
    try {
      const program = await open({ title: t("settings.ssh.chooseVncClient"), multiple: false, directory: false, defaultPath: programsDir(platform) });
      if (typeof program === "string") onChange(program);
    } catch {
      // No file picker (e.g. outside Tauri): the field can still be typed.
    }
  };

  const status = (): { text: string; error: boolean } | null => {
    switch (check.state) {
      case "found":
        return path
          ? { text: t("settings.ssh.rdpClientUses", { client: check.client.label }), error: false }
          : { text: t("settings.ssh.rdpClientFound", { client: check.client.label, path: check.client.path }), error: false };
      case "checking":
        return { text: t("settings.ssh.vncClientChecking"), error: false };
      case "tooLong":
        return { text: t("settings.ssh.rdpClientTooLong", { max: MAX_RDP_CLIENT_PATH_LENGTH }), error: true };
      case "none":
        return { text: t("vnc.native.error.noClient"), error: true };
      case "relative":
        return { text: t("settings.ssh.vncClientRelative"), error: true };
      case "notFound":
        return { text: t("settings.ssh.rdpClientNotFound"), error: true };
      case "failed":
        return { text: t("settings.ssh.vncClientCheckFailed"), error: true };
      default:
        return null;
    }
  };
  const shown = status();

  return (
    <div className="field">
      <label htmlFor="settings-vnc-client">
        <span className="setting-title">
          {t("settings.ssh.vncClient")} <HelpTip text={t("settings.ssh.vncClientHelp")} />
        </span>
      </label>
      <div className="form-row field__picker">
        <input
          id="settings-vnc-client"
          value={value}
          placeholder={t("settings.ssh.rdpClientPlaceholder")}
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
        />
        <button type="button" className="btn" aria-label={t("settings.ssh.chooseVncClient")} onClick={() => void browse()}>
          {t("common.browse")}
        </button>
        <button
          type="button"
          className="btn"
          aria-label={t("settings.ssh.vncClientAuto")}
          disabled={!value}
          onClick={() => onChange("")}
        >
          {t("settings.ssh.rdpClientAuto")}
        </button>
      </div>
      {shown && (
        <span className={shown.error ? "form-error" : "muted"} aria-live="polite" data-vnc-client-status="">
          {shown.text}
        </span>
      )}
    </div>
  );
}
