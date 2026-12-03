import type { popup as en } from "../en/popup";
import type { Messages } from "../types";

export const popup: Messages<typeof en> = {
  title: "弹出终端：{name}",
  shell: "Shell",
  close: "关闭弹出终端",
  hideHint: "{shortcut} 隐藏它",
  exited: "已退出，代码 {code}",
  paletteItem: "弹出：{name}",
  settings: {
    group: "弹出命令",
    help: "在当前标签页上方的终端中打开、且不改变其窗格的命令，例如 lazygit 或 htop。每个命令都在这台电脑上运行，位于当前本地终端的文件夹（否则为起始文件夹），可从命令面板（弹出：名称）或其快捷键运行。命令结束时弹出终端关闭；失败的命令会保持打开以显示原因。",
    name: "弹出命令 {n} 的名称",
    namePlaceholder: "lazygit",
    command: "弹出命令 {n} 的命令行",
    commandPlaceholder: "lazygit",
    shortcut: "弹出命令 {n} 的快捷键",
    clearShortcut: "移除弹出命令 {n} 的快捷键",
    remove: "移除弹出命令 {n}",
    add: "添加弹出命令",
    invalidName: "请输入 1 到 {max} 个字符的名称。",
    invalidCommand: "请将命令写在一行内，最多 {max} 个字符。",
    shortcutHelp: "弹出 Shell 的快捷键会隐藏弹出终端并再次显示它，无论其中运行什么：隐藏时它继续运行。命令自己的快捷键对其弹出终端执行相同操作，并替换另一个弹出终端。同一时间只能打开一个弹出终端。",
  },
};
