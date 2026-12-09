import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useT } from "../../i18n/i18n";
import { HelpTip } from "../sidebar/HelpTip";
import { programsDir } from "../platform/programsDir";
import { usePlatform } from "../platform/usePlatform";
import { isAbsoluteClientPath, isNativeError, nativeClientFor, NATIVE_ERROR, type NativeClientInfo } from "../rdp/nativeClient";
import { fitsRdpClientPath, MAX_RDP_CLIENT_PATH_LENGTH } from "./settings";

type Check =
  | { state: "unknown" }
  | { state: "checking" }
  | { state: "tooLong" }
  | { state: "found"; client: NativeClientInfo }
  | { state: "none" }
  | { state: "relative" }
  | { state: "notFound" }
  | { state: "failed" };

interface RdpClientFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** Whether the field is in sight (Settings → Connections): only then is the client checked. */
  active: boolean;
}

/**
 * Settings → Connections → RDP client (R16): an absolute path overriding the client found, checked
 * through `rdp_native_client` as it is typed; empty shows the client found.
 */
export function RdpClientField({ value, onChange, active }: RdpClientFieldProps) {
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
    nativeClientFor(path)
      .then((client) => live && setCheck(client ? { state: "found", client } : { state: "none" }))
      .catch((err: unknown) =>
        live && setCheck({ state: isNativeError(err, NATIVE_ERROR.CLIENT_NOT_FOUND) ? "notFound" : "failed" }),
      );
    return () => {
      live = false;
    };
  }, [active, path]);

  const browse = async () => {
    try {
      const program = await open({ title: t("settings.ssh.chooseRdpClient"), multiple: false, directory: false, defaultPath: programsDir(platform) });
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
        return { text: t("settings.ssh.rdpClientChecking"), error: false };
      case "tooLong":
        return { text: t("settings.ssh.rdpClientTooLong", { max: MAX_RDP_CLIENT_PATH_LENGTH }), error: true };
      case "none":
        return { text: t("rdp.native.error.noClient"), error: true };
      case "relative":
        return { text: t("settings.ssh.rdpClientRelative"), error: true };
      case "notFound":
        return { text: t("settings.ssh.rdpClientNotFound"), error: true };
      case "failed":
        return { text: t("settings.ssh.rdpClientCheckFailed"), error: true };
      default:
        return null;
    }
  };
  const shown = status();

  return (
    <div className="field">
      <label htmlFor="settings-rdp-client">
        <span className="setting-title">
          {t("settings.ssh.rdpClient")} <HelpTip text={t("settings.ssh.rdpClientHelp")} />
        </span>
      </label>
      <div className="form-row field__picker">
        <input
          id="settings-rdp-client"
          value={value}
          placeholder={t("settings.ssh.rdpClientPlaceholder")}
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
        />
        <button type="button" className="btn" aria-label={t("settings.ssh.chooseRdpClient")} onClick={() => void browse()}>
          {t("common.browse")}
        </button>
        <button type="button" className="btn" disabled={!value} onClick={() => onChange("")}>
          {t("settings.ssh.rdpClientAuto")}
        </button>
      </div>
      {shown && (
        <span className={shown.error ? "form-error" : "muted"} aria-live="polite" data-rdp-client-status="">
          {shown.text}
        </span>
      )}
    </div>
  );
}
