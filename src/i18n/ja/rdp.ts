import type { rdp as en } from "../en/rdp";
import type { Messages } from "../types";

/** Remote desktop (RDP) sessions, in Japanese. */
export const rdp: Messages<typeof en> = {
  terminalOnly: "リモート デスクトップでは使用できません",
  view: {
    label: "リモート デスクトップ {address}",
    notYet: "このバージョンでは、リモート デスクトップ接続はまだ使用できません。",
  },
  form: {
    host: "リモートホスト",
    hostPlaceholder: "ホスト、または ドメイン\\ユーザー@ホスト:ポート",
    namePlaceholder: "ドメイン\\ユーザー@ホスト",
    domain: "ドメイン (省略可)",
    resolution: "解像度",
    fit: "ペインに合わせる",
    fixed: "固定サイズ",
    width: "幅",
    height: "高さ",
    scale: "拡大率",
    scaleAuto: "画面に合わせる",
    performance: "パフォーマンス プロファイル",
    performanceAuto: "自動",
    performanceLan: "LAN",
    performanceBroadband: "ブロードバンド",
    performanceLow: "低帯域幅",
    adminSession: "管理者 (コンソール) セッションに接続する",
    clipboard: "クリップボードを共有する",
    allowNonNla: "ネットワーク レベル認証 (NLA) なしのログインを許可する",
    nonNlaWarning: "パスワードはリモートのログイン画面で入力されるため、サーバーは認証の前にパスワードを見ることができます。",
    gateway: "RD ゲートウェイ (ネイティブ クライアントのみ)",
    gatewayUser: "ゲートウェイのユーザー名",
    passwordNote: "パスワードはセッションと一緒に保存されません。接続時に入力を求められます。",
    addressInvalid: "アドレスは [ドメイン\\]ユーザー@ホスト[:ポート] の形式で入力してください",
    controlCharacters: "フィールドにタブや改行などの制御文字を含めることはできません",
    invalidValue: "このバージョンでは保存できない値が設定に含まれています",
    usernameBackslash: "ユーザー名に \\ は使えません。ドメインは [ドメイン] フィールドに入力してください",
    domainInvalid: "ドメインに \\ や @ は使えません",
    sizeRange: "幅と高さは {min} から {max} までの整数で指定してください",
  },
  quickConnect: {
    protocol: "プロトコル",
    title: "RDP セッション",
    address: "アドレス",
    addressPlaceholder: "ドメイン\\ユーザー@ホスト:ポート",
  },
  import: {
    skippedInvalid: "アドレス、ポート、ユーザー名が無効な RDP セッション",
  },
  palette: {
    newConnection: "新しい RDP 接続",
  },
};
