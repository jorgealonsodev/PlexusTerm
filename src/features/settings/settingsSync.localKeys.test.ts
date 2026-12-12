/**
 * This computer's own settings never travel through the settings sync (R16, L33): a forged stamp
 * for any of them, from this computer's state or from another computer's file, is dropped from the
 * merged state and from the shared file, while the local value stays and shared settings keep
 * syncing.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, parseSettings, type TerminalSettings } from "./settings";
import {
  emptySettingsSyncState,
  LOCAL_SETTINGS,
  mergeSettingsSync,
  noteLocalSettings,
  parseSettingsSyncDoc,
  serializeSettingsSyncDoc,
  type SettingStamp,
  type SettingsSyncState,
} from "./settingsSync";

/** A usable value for each of this computer's own settings, each different from its default. */
const LOCAL_PATCH: Readonly<Record<string, unknown>> = {
  syncFolder: "/local/sync",
  settingsSyncFolder: "/local/settings-sync",
  rdpClientPath: "/usr/bin/xfreerdp3",
  vncClientPath: "/usr/bin/vncviewer",
  textEditor: "gedit",
  localShell: "bash",
  localShellArgs: "-l",
  localCwd: "~/work",
  diagnosticLogDir: "/tmp/plexusterm-logs",
  gpuAcceleration: false,
  sidebarCollapsed: true,
  sidebarWidth: 320,
  tabColumnWidth: 220,
  devColumnCollapsed: true,
  dropDownShortcut: "Ctrl+Alt+F12",
  dropDownHeight: 70,
  restoreScreens: true,
};

/** Settings as they are stored: through the same checks as settings.json. */
const stored = (patch: Partial<TerminalSettings>): TerminalSettings =>
  parseSettings(JSON.stringify({ ...DEFAULT_SETTINGS, ...patch }));

const localSettings = stored(LOCAL_PATCH as Partial<TerminalSettings>);

/** A newer stamp than any local one, holding a value different from the local setting's. */
const forge = (value: unknown): unknown =>
  typeof value === "boolean" ? !value : typeof value === "number" ? value + 7 : `${String(value)}-forged`;

const forgedStamp = (key: string): SettingStamp => ({ at: 900, value: JSON.stringify(forge(LOCAL_PATCH[key])) });
const forgedState = (key: string): SettingsSyncState => ({ version: 1, settings: { [key]: forgedStamp(key) } });
/** The newer remote setting that must still apply next to a forged local one. */
const newerFontSize: SettingStamp = { at: 900, value: "20" };
const sharedKeys = (state: SettingsSyncState) =>
  (JSON.parse(serializeSettingsSyncDoc(state)).settings ?? {}) as Record<string, unknown>;
/** A setting by name, including the ones this computer keeps to itself. */
const settingOf = (value: TerminalSettings, key: string): unknown =>
  (value as unknown as Record<string, unknown>)[key];

describe("the settings sync and this computer's own settings", () => {
  it("never notes one of them, whatever its value", () => {
    const noted = noteLocalSettings(localSettings, emptySettingsSyncState, 100);
    for (const key of LOCAL_SETTINGS) expect(noted.settings[key], key).toBeUndefined();
  });

  it("drops a forged stamp of one of them from this computer's own state", () => {
    for (const key of LOCAL_SETTINGS) {
      const merged = mergeSettingsSync(localSettings, forgedState(key), null);
      expect(merged.state.settings[key], key).toBeUndefined();
      expect(sharedKeys(merged.state)[key], key).toBeUndefined();
      expect(settingOf(merged.settings, key), key).toEqual(settingOf(localSettings, key));
    }
  });

  it("drops a forged stamp of one of them from another computer's file, keeping the local value", () => {
    for (const key of LOCAL_SETTINGS) {
      const remote: SettingsSyncState = {
        version: 1,
        settings: { ...forgedState(key).settings, fontSize: newerFontSize },
      };
      const merged = mergeSettingsSync(localSettings, emptySettingsSyncState, remote);
      expect(merged.state.settings[key], key).toBeUndefined();
      expect(sharedKeys(merged.state)[key], key).toBeUndefined();
      expect(settingOf(merged.settings, key), key).toEqual(settingOf(localSettings, key));
      // The newer shared setting still comes through.
      expect(merged.settings.fontSize, key).toBe(20);
      expect(merged.state.settings.fontSize, key).toEqual(newerFontSize);
    }
  });

  it("drops one of them from a remote file when the file is read", () => {
    for (const key of LOCAL_SETTINGS) {
      const doc = JSON.stringify({
        format: "plexusterm-settings",
        version: 1,
        settings: {
          [key]: { at: forgedStamp(key).at, value: forge(LOCAL_PATCH[key]) },
          fontSize: { at: newerFontSize.at, value: 20 },
        },
      });
      const remote = parseSettingsSyncDoc(doc)!;
      expect(remote.settings[key], key).toBeUndefined();
      expect(remote.settings.fontSize, key).toEqual(newerFontSize);
    }
  });
});
