import type { popup as en } from "../en/popup";
import type { Messages } from "../types";

export const popup: Messages<typeof en> = {
  title: "ポップアップターミナル: {name}",
  shell: "シェル",
  close: "ポップアップターミナルを閉じる",
  hideHint: "{shortcut} で隠す",
  exited: "コード {code} で終了しました",
  paletteItem: "ポップアップ: {name}",
  settings: {
    group: "ポップアップコマンド",
    help: "lazygit や htop など、現在のタブのペインを変えずにその上のターミナルで開くコマンドです。それぞれこのコンピューター上で、アクティブなローカルターミナルのフォルダー (なければ開始フォルダー) で、コマンドパレット (ポップアップ: 名前) とショートカットから実行されます。コマンドが終わるとポップアップは閉じます。失敗したコマンドは理由を示すため開いたままになります。",
    name: "ポップアップコマンド {n} の名前",
    namePlaceholder: "lazygit",
    command: "ポップアップコマンド {n} のコマンドライン",
    commandPlaceholder: "lazygit",
    shortcut: "ポップアップコマンド {n} のショートカット",
    clearShortcut: "ポップアップコマンド {n} のショートカットを削除",
    remove: "ポップアップコマンド {n} を削除",
    add: "ポップアップコマンドを追加",
    invalidName: "1〜{max} 文字の名前を付けてください。",
    invalidCommand: "コマンドは {max} 文字以内の 1 行で書いてください。",
    shortcutHelp: "ポップアップシェルのショートカットは、何を実行していてもポップアップを隠し、もう一度表示します。隠している間も実行は続きます。コマンド固有のショートカットはそのポップアップに対して同じことを行い、別のポップアップを置き換えます。同時に開けるポップアップは 1 つだけです。",
  },
};
