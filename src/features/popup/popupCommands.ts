import { shortcutConflict, type KeyLike, type ShortcutOverrides } from "../panes/shortcuts";
import type { Platform } from "../platform/usePlatform";
import type { Shells } from "../platform/useShells";
import type { LocalTarget } from "../sessions/types";
import { isValidShortcut, matchesShortcut } from "../settings/shortcutCapture";
import { localTargetOf, shellNameOf } from "../terminal/localShell";

/**
 * A command the user runs in the popup terminal (S7): a terminal over the current tab that does not
 * change its layout, like herdr's popup keys. `shortcut` is "" when it is run from the palette only.
 */
export interface PopupCommand {
  name: string;
  /** One command line, run by the local shell (`sh -c`, `pwsh -Command`, `cmd /C`). */
  command: string;
  shortcut: string;
}

export const MAX_POPUP_COMMANDS = 30;
export const MAX_POPUP_NAME_LENGTH = 80;
export const MAX_POPUP_COMMAND_LENGTH = 1000;

/** What is wrong with a row being edited: its name, its command, or nothing (null). */
export function popupCommandError(entry: Pick<PopupCommand, "name" | "command">): "name" | "command" | null {
  const name = entry.name.trim();
  if (name.length === 0 || name.length > MAX_POPUP_NAME_LENGTH) return "name";
  const command = entry.command.trim();
  if (command.length === 0 || command.length > MAX_POPUP_COMMAND_LENGTH || /[\r\n]/.test(entry.command)) return "command";
  return null;
}

/**
 * The usable popup commands of `value`: names of 1-80 characters and one-line commands, trimmed.
 * A shortcut that is not valid, or that an action, a fixed key, the assistant or an earlier command
 * already answers to, is cleared (the command stays, run from the palette).
 */
export function cleanPopupCommands(value: unknown, overrides: ShortcutOverrides, assistantShortcut: string): PopupCommand[] {
  if (!Array.isArray(value)) return [];
  const kept: PopupCommand[] = [];
  for (const item of value) {
    if (kept.length >= MAX_POPUP_COMMANDS) break;
    if (typeof item !== "object" || item === null) continue;
    const { name, command, shortcut } = item as Record<string, unknown>;
    if (typeof name !== "string" || typeof command !== "string") continue;
    if (popupCommandError({ name, command }) !== null) continue;
    const wanted = typeof shortcut === "string" ? shortcut : "";
    const free =
      wanted !== "" &&
      isValidShortcut(wanted) &&
      wanted !== assistantShortcut &&
      shortcutConflict(wanted, overrides) === null &&
      !kept.some((other) => other.shortcut === wanted);
    kept.push({ name: name.trim(), command: command.trim(), shortcut: free ? wanted : "" });
  }
  return kept;
}

/** The popup command bound to the key event, or null. */
export function popupCommandFor(e: KeyLike, commands: readonly PopupCommand[]): PopupCommand | null {
  return commands.find((c) => c.shortcut !== "" && matchesShortcut(e, c.shortcut)) ?? null;
}

/** The arguments that make `shell` run `command` once and exit with its status. */
function runArgs(shell: string, command: string): string[] {
  const name = shell.toLowerCase();
  if (name === "pwsh" || name === "powershell") return ["-NoLogo", "-Command", command];
  if (name === "cmd") return ["/C", command];
  return ["-c", command];
}

/**
 * The local terminal the popup opens: the shell from Settings (or the system's) in `cwd`, or, with a
 * command, that shell running only the command. The shell's own arguments are left out then: they may
 * start an interactive session that would never run it.
 */
export function popupTarget(
  command: string,
  settings: { localShell: string; localShellArgs: string },
  shells: Shells | null,
  platform: Platform,
  cwd: string | null,
): LocalTarget {
  const at = cwd ? { cwd } : {};
  if (command.trim() === "") return localTargetOf({ ...settings, localCwd: cwd ?? "" });
  const program =
    settings.localShell.trim() || shells?.default.program || (platform === "windows" ? "cmd.exe" : "/bin/sh");
  return { type: "local", program, args: runArgs(shellNameOf(program), command.trim()), ...at };
}
