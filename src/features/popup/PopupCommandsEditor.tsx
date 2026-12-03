import { useState, type KeyboardEvent } from "react";
import { Plus, Trash2, X } from "lucide-react";
import { useT } from "../../i18n/i18n";
import { shortcutConflict, type ShortcutOverrides } from "../panes/shortcuts";
import { isValidShortcut, shortcutFromEvent } from "../settings/shortcutCapture";
import { HelpTip } from "../sidebar/HelpTip";
import {
  MAX_POPUP_COMMAND_LENGTH,
  MAX_POPUP_COMMANDS,
  MAX_POPUP_NAME_LENGTH,
  popupCommandError,
  type PopupCommand,
} from "./popupCommands";

interface PopupCommandsEditorProps {
  commands: PopupCommand[];
  onChange: (commands: PopupCommand[]) => void;
  /** The shortcut overrides being edited: a command may not take an action's combination. */
  overrides: ShortcutOverrides;
  assistantShortcut: string;
}

/**
 * The popup commands (S7), one row each: name, command line and shortcut. A row left incomplete is
 * dropped when Settings close; a shortcut something else already uses is refused, saying what.
 */
export function PopupCommandsEditor({ commands, onChange, overrides, assistantShortcut }: PopupCommandsEditorProps) {
  const t = useT();
  const [capturing, setCapturing] = useState<number | null>(null);
  const [refusal, setRefusal] = useState<{ index: number; text: string } | null>(null);
  const change = (index: number, patch: Partial<PopupCommand>) =>
    onChange(commands.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)));

  /** Why `shortcut` cannot be given to row `index`, or null when it is free. */
  const conflictOf = (index: number, shortcut: string): string | null => {
    if (!isValidShortcut(shortcut)) return t("settings.shortcuts.invalid");
    const other = commands.findIndex((entry, i) => i !== index && entry.shortcut === shortcut);
    if (other >= 0) return t("settings.shortcuts.taken", { shortcut, action: commands[other].name });
    if (shortcut === assistantShortcut) {
      return t("settings.shortcuts.taken", { shortcut, action: t("settings.shortcuts.actions.assistant") });
    }
    const conflict = shortcutConflict(shortcut, overrides);
    if (conflict === null) return null;
    const action =
      conflict.kind === "action"
        ? t(`settings.shortcuts.actions.${conflict.action}`)
        : conflict.kind === "reserved"
          ? t(`settings.shortcuts.fixed.${conflict.use}`)
          : t("settings.shortcuts.actions.assistant");
    return t("settings.shortcuts.taken", { shortcut, action });
  };

  const onShortcutKey = (index: number, e: KeyboardEvent<HTMLInputElement>) => {
    if (capturing !== index) return;
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey;
    if (plain && e.key === "Tab") return;
    e.preventDefault();
    e.stopPropagation();
    if (plain && e.key === "Escape") {
      setCapturing(null);
      setRefusal(null);
      return;
    }
    const shortcut = shortcutFromEvent(e);
    if (shortcut === null) return;
    const refused = conflictOf(index, shortcut);
    if (refused) return setRefusal({ index, text: refused });
    setRefusal(null);
    setCapturing(null);
    change(index, { shortcut });
  };

  return (
    <div className="rules">
      <p className="muted rules__intro">{t("popup.settings.help")}</p>
      {commands.map((entry, index) => {
        const n = index + 1;
        const touched = entry.name.trim() !== "" || entry.command.trim() !== "";
        const error = touched ? popupCommandError(entry) : null;
        return (
          <div className="rules__rule" key={index}>
            <div className="rules__row">
              <input
                className="popup-commands__name"
                aria-label={t("popup.settings.name", { n })}
                placeholder={t("popup.settings.namePlaceholder")}
                maxLength={MAX_POPUP_NAME_LENGTH}
                value={entry.name}
                aria-invalid={error === "name"}
                onChange={(e) => change(index, { name: e.target.value })}
              />
              <input
                className="rules__pattern"
                aria-label={t("popup.settings.command", { n })}
                placeholder={t("popup.settings.commandPlaceholder")}
                spellCheck={false}
                autoCapitalize="off"
                maxLength={MAX_POPUP_COMMAND_LENGTH}
                value={entry.command}
                aria-invalid={error === "command"}
                onChange={(e) => change(index, { command: e.target.value })}
              />
              <input
                aria-label={t("popup.settings.shortcut", { n })}
                className={capturing === index ? "shortcut-capture shortcut-capture--active" : "shortcut-capture"}
                readOnly
                value={entry.shortcut}
                placeholder={t("settings.shortcuts.notSet")}
                onFocus={() => setCapturing(index)}
                onClick={() => setCapturing(index)}
                onBlur={() => {
                  setCapturing(null);
                  setRefusal(null);
                }}
                onKeyDown={(e) => onShortcutKey(index, e)}
              />
              {entry.shortcut && (
                <button
                  type="button"
                  className="btn btn--icon"
                  aria-label={t("popup.settings.clearShortcut", { n })}
                  title={t("popup.settings.clearShortcut", { n })}
                  onClick={() => change(index, { shortcut: "" })}
                >
                  <X size={14} />
                </button>
              )}
              <button
                type="button"
                className="btn btn--icon"
                aria-label={t("popup.settings.remove", { n })}
                title={t("popup.settings.remove", { n })}
                onClick={() => onChange(commands.filter((_, i) => i !== index))}
              >
                <Trash2 size={14} />
              </button>
            </div>
            {capturing === index && refusal?.index !== index && (
              <span className="muted shortcuts__note">{t("settings.shortcuts.capturing")}</span>
            )}
            {refusal?.index === index && (
              <span className="form-error" role="alert">
                {refusal.text}
              </span>
            )}
            {error && (
              <span className="form-error" role="alert">
                {error === "name"
                  ? t("popup.settings.invalidName", { max: MAX_POPUP_NAME_LENGTH })
                  : t("popup.settings.invalidCommand", { max: MAX_POPUP_COMMAND_LENGTH })}
              </span>
            )}
          </div>
        );
      })}
      <div className="rules__row">
        <button
          type="button"
          className="btn btn--icon"
          disabled={commands.length >= MAX_POPUP_COMMANDS}
          onClick={() => onChange([...commands, { name: "", command: "", shortcut: "" }])}
        >
          <Plus size={14} />
          {t("popup.settings.add")}
        </button>
        <HelpTip text={t("popup.settings.shortcutHelp")} />
      </div>
    </div>
  );
}
