import { describe, expect, it } from "vitest";
import {
  MAX_POPUP_COMMAND_LENGTH,
  MAX_POPUP_COMMANDS,
  MAX_POPUP_NAME_LENGTH,
  cleanPopupCommands,
  popupCommandError,
  popupCommandFor,
  popupTarget,
} from "./popupCommands";

const key = (k: string, mods: { ctrl?: boolean; shift?: boolean; alt?: boolean } = {}) => ({
  key: k,
  ctrlKey: mods.ctrl ?? false,
  shiftKey: mods.shift ?? false,
  altKey: mods.alt ?? false,
  metaKey: false,
});

describe("cleanPopupCommands", () => {
  it("keeps valid commands, trimmed, with their shortcut", () => {
    expect(
      cleanPopupCommands([{ name: "  lazygit ", command: " lazygit ", shortcut: "Ctrl+Alt+G" }], {}, "Ctrl+Shift+Space"),
    ).toEqual([{ name: "lazygit", command: "lazygit", shortcut: "Ctrl+Alt+G" }]);
  });

  it("drops entries whose name is empty or longer than 80 characters", () => {
    const long = "x".repeat(MAX_POPUP_NAME_LENGTH + 1);
    const ok = "y".repeat(MAX_POPUP_NAME_LENGTH);
    expect(
      cleanPopupCommands(
        [
          { name: " ", command: "htop" },
          { name: long, command: "htop" },
          { name: ok, command: "htop" },
        ],
        {},
        "",
      ),
    ).toEqual([{ name: ok, command: "htop", shortcut: "" }]);
  });

  it("drops commands that span several lines, are empty or are too long", () => {
    expect(
      cleanPopupCommands(
        [
          { name: "a", command: "ls\nrm -rf x" },
          { name: "b", command: "ls\r" },
          { name: "c", command: "   " },
          { name: "d", command: "x".repeat(MAX_POPUP_COMMAND_LENGTH + 1) },
          { name: "e", command: "x".repeat(MAX_POPUP_COMMAND_LENGTH) },
        ],
        {},
        "",
      ).map((c) => c.name),
    ).toEqual(["e"]);
  });

  it("clears a shortcut that is invalid or taken by an action, a fixed key, the assistant or an earlier command", () => {
    const cleaned = cleanPopupCommands(
      [
        { name: "a", command: "a", shortcut: "K" },
        { name: "b", command: "b", shortcut: "Ctrl+Shift+T" },
        { name: "c", command: "c", shortcut: "Ctrl+Alt+1" },
        { name: "d", command: "d", shortcut: "Ctrl+Shift+Space" },
        { name: "e", command: "e", shortcut: "Ctrl+Alt+H" },
        { name: "f", command: "f", shortcut: "Ctrl+Alt+H" },
        { name: "g", command: "g", shortcut: "Ctrl+Shift+O" },
      ],
      {},
      "Ctrl+Shift+Space",
    );
    expect(cleaned.map((c) => c.shortcut)).toEqual(["", "", "", "", "Ctrl+Alt+H", "", ""]);
  });

  it("frees a default combination the user moved away from an action", () => {
    const [entry] = cleanPopupCommands([{ name: "a", command: "a", shortcut: "Ctrl+Shift+T" }], { newTerminal: "Ctrl+Alt+N" }, "");
    expect(entry.shortcut).toBe("Ctrl+Shift+T");
  });

  it("ignores what is not a list of commands and keeps at most the maximum", () => {
    expect(cleanPopupCommands("lazygit", {}, "")).toEqual([]);
    expect(cleanPopupCommands([null, 3, { name: 1, command: "x" }], {}, "")).toEqual([]);
    const many = Array.from({ length: MAX_POPUP_COMMANDS + 5 }, (_, i) => ({ name: `c${i}`, command: "true" }));
    expect(cleanPopupCommands(many, {}, "")).toHaveLength(MAX_POPUP_COMMANDS);
  });
});

describe("popupCommandError", () => {
  it("names what is wrong with a row being edited", () => {
    expect(popupCommandError({ name: "", command: "htop" })).toBe("name");
    expect(popupCommandError({ name: "top", command: "" })).toBe("command");
    expect(popupCommandError({ name: "top", command: "a\nb" })).toBe("command");
    expect(popupCommandError({ name: "top", command: "htop" })).toBeNull();
  });
});

describe("popupCommandFor", () => {
  const commands = [
    { name: "lazygit", command: "lazygit", shortcut: "Ctrl+Alt+G" },
    { name: "htop", command: "htop", shortcut: "" },
  ];
  it("finds the command bound to a key", () => {
    expect(popupCommandFor(key("g", { ctrl: true, alt: true }), commands)).toBe(commands[0]);
    expect(popupCommandFor(key("h", { ctrl: true, alt: true }), commands)).toBeNull();
    expect(popupCommandFor(key("g"), commands)).toBeNull();
  });
});

describe("popupTarget", () => {
  const plain = { localShell: "", localShellArgs: "" };
  it("opens the shell from Settings in the folder given when there is no command", () => {
    expect(popupTarget("", { localShell: "/usr/bin/fish", localShellArgs: "-l" }, null, "linux", "/src/app")).toEqual({
      type: "local",
      program: "/usr/bin/fish",
      args: ["-l"],
      cwd: "/src/app",
    });
    expect(popupTarget("", plain, null, "linux", null)).toEqual({ type: "local" });
  });

  it("runs a command through the shell from Settings, else the system default", () => {
    expect(popupTarget("lazygit", { localShell: "/bin/zsh", localShellArgs: "-l" }, null, "linux", "/src")).toEqual({
      type: "local",
      program: "/bin/zsh",
      args: ["-c", "lazygit"],
      cwd: "/src",
    });
    const shells = { default: { name: "bash", program: "/bin/bash" }, available: [] };
    expect(popupTarget("htop", plain, shells, "linux", null)).toEqual({ type: "local", program: "/bin/bash", args: ["-c", "htop"] });
    expect(popupTarget("htop", plain, null, "macos", null)).toEqual({ type: "local", program: "/bin/sh", args: ["-c", "htop"] });
  });

  it("uses each Windows shell's own way of running one command", () => {
    const pwsh = { default: { name: "pwsh", program: "C:\\pwsh.exe" }, available: [] };
    expect(popupTarget("lazygit", plain, pwsh, "windows", "C:\\src")).toEqual({
      type: "local",
      program: "C:\\pwsh.exe",
      args: ["-NoLogo", "-Command", "lazygit"],
      cwd: "C:\\src",
    });
    expect(popupTarget("dir", { localShell: "cmd.exe", localShellArgs: "" }, null, "windows", null)).toEqual({
      type: "local",
      program: "cmd.exe",
      args: ["/C", "dir"],
    });
    expect(popupTarget("dir", plain, null, "windows", null)).toEqual({ type: "local", program: "cmd.exe", args: ["/C", "dir"] });
  });
});
