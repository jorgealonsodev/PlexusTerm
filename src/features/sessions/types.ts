import { t } from "../../i18n/i18n";
import { shellNameOf } from "../terminal/localShell";

export type SshAuth =
  | { method: "password"; password: string }
  /** `passphraseCommand` prints the key's passphrase (a password manager's command line). */
  | { method: "key"; path: string; passphrase?: string; passphraseCommand?: string }
  | { method: "agent" }
  /** The password saved in the system keyring for this saved session; read by the backend only. */
  | { method: "storedPassword"; sessionId: string }
  /** The password is what `command` prints (a password manager's command line); run by the backend. */
  | { method: "passwordCommand"; command: string };

/** What the backend does with a session's saved password once a login succeeded. */
export type PasswordStorage =
  | { action: "remember"; sessionId: string; label: string }
  | { action: "forget"; sessionId: string };

export interface SshTarget {
  type: "ssh";
  host: string;
  port: number;
  username: string;
  auth: SshAuth;
  /** Applied after a successful login with a typed password. */
  storage?: PasswordStorage;
  /** Jump hosts to go through, outermost first (S14). */
  jumps?: JumpTarget[];
  /** Lets the server use the local SSH agent (`ssh -A`); never given to the jump hosts. */
  forwardAgent?: boolean;
  /** The shell runs in this tmux session, which every reconnection resumes; absent: plain shell. */
  tmuxSession?: string;
  /**
   * Local command whose stdin/stdout carry the connection instead of TCP, like OpenSSH's
   * `ProxyCommand` (`%h`, `%p`, `%r` expanded by the backend); never together with `jumps`.
   */
  proxyCommand?: string;
}

/**
 * One jump host on the way to an SSH target, sent to the backend as is
 * (`jumps` of the Rust `SshTarget`/`ConnectRequest`).
 */
export interface JumpTarget {
  /** Saved session name, shown in errors and prompts. */
  name: string;
  host: string;
  port: number;
  username: string;
  auth: SshAuth;
  /** Fingerprint the user accepted for this hop when it was unknown. */
  trustedFingerprint?: string;
  /** Applied to this hop's saved password after its login succeeded. */
  storage?: PasswordStorage;
}

export type SerialParity = "none" | "odd" | "even";
export type SerialFlow = "none" | "software" | "hardware";

/** Line settings of a serial console (e.g. 115200 8N1). */
export interface SerialSettings {
  /** Device node or port name, e.g. /dev/ttyUSB0 or COM3. */
  path: string;
  baud: number;
  dataBits: 5 | 6 | 7 | 8;
  parity: SerialParity;
  stopBits: 1 | 2;
  flow: SerialFlow;
}

export interface SerialTarget extends SerialSettings {
  type: "serial";
}

/** A Telnet connection (S17.1); Telnet is not encrypted. */
export interface TelnetTarget {
  type: "telnet";
  host: string;
  port: number;
}

/**
 * A Mosh session (S17.2): `ssh` is the login that starts `mosh-server` (with its jump hosts
 * and saved-password handling, like an SSH tab); `serverCommand` replaces the default one.
 */
export interface MoshTarget {
  type: "mosh";
  ssh: SshTarget;
  serverCommand?: string;
}

/**
 * A terminal on this machine. Missing or blank fields keep the defaults: the shell from
 * Settings (or the system's), no arguments, the home directory.
 */
export interface LocalTarget {
  type: "local";
  /** Shell to run: a full path or a name found on PATH. */
  program?: string;
  args?: string[];
  /** Starting directory; a leading `~` is the home directory. */
  cwd?: string;
}

/**
 * A tab shared from another PlexusTerm, opened from its link (PRD-share P3): an untrusted pane.
 * `relayUrl` was read from the link's viewer page and confirmed by the user ("Connect to share on
 * <relayHost>?"). Never saved: the link holds the share's key.
 */
export interface SharedTarget {
  type: "shared";
  url: string;
  relayUrl: string;
  relayHost: string;
}

/** The port an RDP session connects to when it names none. */
export const RDP_DEFAULT_PORT = 3389;

/** How an RDP session opens: in a PlexusTerm tab, or in the system's RDP client. */
export const RDP_MODES = ["embedded", "native"] as const;
export type RdpMode = (typeof RDP_MODES)[number];

/** The connection profile the remote desktop tunes its graphics for; "auto" measures the link. */
export const RDP_PERFORMANCE = ["auto", "lan", "broadband", "low"] as const;
export type RdpPerformance = (typeof RDP_PERFORMANCE)[number];

/** A fixed size of the remote desktop, in pixels. */
export interface RdpSize {
  width: number;
  height: number;
}

/** "fit": the remote desktop follows the pane's size. */
export type RdpResolution = "fit" | RdpSize;

/**
 * A remote desktop (RDP, R1). Never holds a password: it is typed at connect time or read by the
 * backend from the keyring.
 */
export interface RdpTarget {
  type: "rdp";
  host: string;
  port: number;
  username?: string;
  domain?: string;
  /** Connects to the server's console (admin) session. */
  adminSession: boolean;
  resolution: RdpResolution;
  /** Remote scale in percent: 100, 125, 150, 175 or 200. */
  scale: number;
  mode: RdpMode;
  performance: RdpPerformance;
  /** Shares the clipboard with the remote desktop. */
  clipboard: boolean;
  audio: boolean;
  /** Allows TLS without Network Level Authentication (the password is typed on the remote login screen). */
  allowNonNla: boolean;
  /** RD Gateway, passed to the native client only. */
  gateway?: string;
  gatewayUser?: string;
}

/** The port a VNC session connects to when it names none (display 0, VNC R1). */
export const VNC_DEFAULT_PORT = 5900;

/**
 * A remote desktop (VNC, R1). Never holds a password: it is typed at connect time or read by the
 * backend from the keyring. Every field is saved with the session, so a file naming only a host
 * gets the R1 defaults (see `vncFields`).
 */
export interface VncTarget {
  type: "vnc";
  host: string;
  port: number;
  username?: string;
  /** Opens in a PlexusTerm tab, or in the system's VNC client. */
  mode: "embedded" | "native";
  /** Chosen encryption (R5): `auto` picks the strongest the server offers. */
  security: "auto" | "tls" | "ssh-tunnel" | "none";
  /** The saved SSH session the stream runs through (`security: "ssh-tunnel"`); absent otherwise. */
  tunnelVia?: string;
  /** The bandwidth the picture is tuned for (R9); `auto` measures the link. */
  quality: "auto" | "lan" | "broadband" | "low";
  viewOnly: boolean;
  /** Keeps other viewers connected (the RFB shared flag, on by default). */
  sharedSession: boolean;
  clipboard: boolean;
  scaling: "remote" | "fit" | "none";
}

export type SessionTarget = LocalTarget | SshTarget | SerialTarget | TelnetTarget | MoshTarget | SharedTarget | RdpTarget | VncTarget;

/**
 * `[DOMAIN\]user@host[:port]` of an RDP target; the port only when asked for or not the default, and
 * then an IPv6 host in brackets (`[fe80::1]:3390`), so the address reads back the same in quick connect.
 */
export function rdpAddress(target: Pick<RdpTarget, "host" | "port" | "username" | "domain">, withPort = false): string {
  const user = target.username ? `${target.domain ? `${target.domain}\\` : ""}${target.username}@` : "";
  if (!withPort && target.port === RDP_DEFAULT_PORT) return `${user}${target.host}`;
  const host = target.host.includes(":") ? `[${target.host}]` : target.host;
  return `${user}${host}:${target.port}`;
}

/**
 * `host[:port]` of a VNC target; the port only when asked for or not 5900, and then an IPv6 host in
 * brackets (`[fe80::1]:5901`). The display-number form (`host:1`) is what a person types, not how the
 * address is written back.
 */
export function vncAddress(target: Pick<VncTarget, "host" | "port">, withPort = false): string {
  if (!withPort && target.port === VNC_DEFAULT_PORT) return target.host;
  const host = target.host.includes(":") ? `[${target.host}]` : target.host;
  return `${host}:${target.port}`;
}

/** The SSH login of a target: its own for SSH, the one that starts the server for Mosh. */
export function sshLoginOf(target: SessionTarget): SshTarget | null {
  if (target.type === "ssh") return target;
  if (target.type === "mosh") return target.ssh;
  return null;
}

export function targetTitle(target: SessionTarget): string {
  switch (target.type) {
    case "local":
      return target.program?.trim() ? shellNameOf(target.program) : t("sessions.target.local");
    case "serial":
      return `${target.path} @ ${target.baud}`;
    case "telnet":
      return `telnet ${target.host}${target.port === 23 ? "" : `:${target.port}`}`;
    case "mosh":
      return `mosh ${target.ssh.username}@${target.ssh.host}`;
    case "ssh":
      return `${target.username}@${target.host}${target.port === 22 ? "" : `:${target.port}`}`;
    case "shared":
      return t("share.view.tabTitle", { host: target.relayHost });
    case "rdp":
      return `rdp ${rdpAddress(target)}`;
    case "vnc":
      return `vnc ${vncAddress(target)}`;
  }
}
