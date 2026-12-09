import type { rdp as en } from "../en/rdp";
import type { Messages } from "../types";

/** Remote desktop (RDP) sessions, in Simplified Chinese. */
export const rdp: Messages<typeof en> = {
  terminalOnly: "远程桌面不支持此功能",
  view: {
    label: "远程桌面 {address}",
    notYet: "此版本尚不支持远程桌面连接。",
  },
  form: {
    host: "远程主机",
    hostPlaceholder: "主机或 域\\用户@主机:端口",
    namePlaceholder: "域\\用户@主机",
    domain: "域（可选）",
    resolution: "分辨率",
    fit: "适应窗格",
    fixed: "固定大小",
    width: "宽度",
    height: "高度",
    scale: "缩放",
    scaleAuto: "跟随屏幕",
    performance: "性能配置",
    performanceAuto: "自动",
    performanceLan: "局域网",
    performanceBroadband: "宽带",
    performanceLow: "低带宽",
    adminSession: "连接到管理（控制台）会话",
    clipboard: "共享剪贴板",
    allowNonNla: "允许不使用网络级别身份验证 (NLA) 的登录",
    nonNlaWarning: "密码在远程登录界面中输入；服务器会在验证你的身份之前看到它。",
    gateway: "远程桌面网关（仅限本机客户端）",
    gatewayUser: "网关用户名",
    passwordNote: "密码从不随会话保存：连接时会要求输入。",
    addressInvalid: "请按 [域\\]用户@主机[:端口] 的格式输入地址",
    controlCharacters: "字段不能包含制表符或换行符等控制字符",
    invalidValue: "某项设置的值无法由此版本保存",
    usernameBackslash: "用户名不能包含 \\：请在“域”字段中填写域",
    domainInvalid: "域不能包含 \\ 或 @",
    sizeRange: "宽度和高度必须是 {min} 到 {max} 之间的整数",
  },
  quickConnect: {
    protocol: "协议",
    title: "RDP 会话",
    address: "地址",
    addressPlaceholder: "域\\用户@主机:端口",
  },
  import: {
    skippedInvalid: "地址、端口或用户名无效的 RDP 会话",
  },
  palette: {
    newConnection: "新建 RDP 连接",
  },
};
