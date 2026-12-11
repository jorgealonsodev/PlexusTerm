import { t } from "../../i18n/i18n";
import { emptyMoshForm, type MoshForm } from "../mosh/mosh";
import { emptyTelnetForm, parseTelnetForm, type TelnetForm } from "../telnet/telnetForm";
import { defaultSerialForm, formFromSettings, parseSerialForm, type SerialForm } from "../serial/serialSettings";
import { DEFAULT_TMUX_SESSION, parseQuickConnect, type QuickConnectForm } from "../ssh/quickConnect";
import { joinArgs, shellNameOf, splitArgs } from "../terminal/localShell";
import { emptyRdpForm, parseRdpForm, rdpFormFrom, type RdpForm } from "../rdp/rdpForm";
import { emptyVncForm, parseVncForm, vncFormFrom, type VncForm } from "../vnc/vncForm";
import { rdpAddress, vncAddress } from "./types";
import {
  isLocalSession,
  isMoshSession,
  isRdpSession,
  isSerialSession,
  isVncSession,
  isSshSession,
  isTelnetSession,
  MAX_JUMPS,
  normalizeFolder,
  resolveChain,
  type LibrarySession,
  type SavedAuth,
  type SavedSession,
  type SessionLibrary,
} from "./library";

export type SessionKind = "ssh" | "serial" | "telnet" | "mosh" | "local" | "rdp" | "vnc";

/** A local terminal's shell ("" = system default), arguments as typed and starting directory. */
export interface LocalForm {
  program: string;
  args: string;
  cwd: string;
}

export const emptyLocalForm: LocalForm = { program: "", args: "", cwd: "" };

export interface SessionForm extends QuickConnectForm {
  kind: SessionKind;
  name: string;
  folder: string;
  serial: SerialForm;
  telnet: TelnetForm;
  mosh: MoshForm;
  local: LocalForm;
  rdp: RdpForm;
  vnc: VncForm;
  /** SSH only: ids of the saved sessions to go through, outermost first. */
  jumpIds?: string[];
}

export type SessionFormResult = { ok: true; session: LibrarySession } | { ok: false; error: string };

/** Validates the edit form; secrets (password, passphrase) are never kept. */
/** `library`, when given, lets the whole jump chain be checked (cycles through other sessions). */
export function parseSessionForm(
  form: SessionForm,
  id: string,
  library?: Pick<SessionLibrary, "sessions">,
): SessionFormResult {
  const folder = normalizeFolder(form.folder);
  if (form.kind === "serial") {
    const parsed = parseSerialForm(form.serial);
    if (!parsed.ok) return parsed;
    const settings = parsed.settings;
    return {
      ok: true,
      session: { kind: "serial", id, name: form.name.trim() || settings.path, folder, ...settings },
    };
  }
  if (form.kind === "telnet") {
    const parsed = parseTelnetForm(form.telnet);
    if (!parsed.ok) return parsed;
    const { host, port } = parsed;
    return { ok: true, session: { kind: "telnet", id, name: form.name.trim() || host, folder, host, port } };
  }
  if (form.kind === "local") {
    const program = form.local.program.trim();
    const args = program ? splitArgs(form.local.args) : [];
    const cwd = form.local.cwd.trim();
    return {
      ok: true,
      session: {
        kind: "local",
        id,
        name: form.name.trim() || (program ? shellNameOf(program) : t("sessions.target.local")),
        folder,
        ...(program ? { program } : {}),
        ...(args.length ? { args } : {}),
        ...(cwd ? { cwd } : {}),
      },
    };
  }
  if (form.kind === "rdp") {
    const parsed = parseRdpForm(form.rdp);
    if (!parsed.ok) return parsed;
    const fields = parsed.fields;
    return { ok: true, session: { kind: "rdp", id, name: form.name.trim() || rdpAddress(fields), folder, ...fields } };
  }
  if (form.kind === "vnc") {
    const parsed = parseVncForm(form.vnc);
    if (!parsed.ok) return parsed;
    const fields = parsed.fields;
    // A tunnel goes through a saved SSH session (R5a); a deleted one is refused, never saved.
    if (fields.tunnelVia !== undefined && library && !library.sessions.some((s) => s.id === fields.tunnelVia && isSshSession(s))) {
      return { ok: false, error: t("vnc.form.tunnelMissing") };
    }
    return { ok: true, session: { kind: "vnc", id, name: form.name.trim() || vncAddress(fields), folder, ...fields } };
  }
  if (form.kind === "mosh") {
    const sshSessionId = form.mosh.sshSessionId;
    const ssh = library?.sessions.find((s) => s.id === sshSessionId);
    if (!sshSessionId || (library && (!ssh || !isSshSession(ssh)))) {
      return { ok: false, error: t("sessions.form.moshSessionRequired") };
    }
    const serverCommand = form.mosh.serverCommand.trim();
    return {
      ok: true,
      session: {
        kind: "mosh",
        id,
        name: form.name.trim() || (ssh ? `${ssh.name} (mosh)` : "Mosh"),
        folder,
        sshSessionId,
        ...(serverCommand ? { serverCommand } : {}),
      },
    };
  }

  const parsed = parseQuickConnect(form);
  if (!parsed.ok) return parsed;
  const jumpIds = form.jumpIds ?? [];
  if (jumpIds.length > MAX_JUMPS) return { ok: false, error: t("sessions.form.tooManyJumps", { max: MAX_JUMPS }) };
  if (new Set(jumpIds).size !== jumpIds.length) return { ok: false, error: t("sessions.form.jumpTwice") };
  if (jumpIds.includes(id)) return { ok: false, error: t("sessions.form.ownJump") };
  const { host, port, username, auth, forwardAgent, tmuxSession, proxyCommand } = parsed.target;
  if (proxyCommand && jumpIds.length) return { ok: false, error: t("sessions.form.proxyWithJumps") };

  // Typed secrets (password, passphrase) are dropped; commands that print them are kept.
  const saved: SavedAuth =
    auth.method === "key"
      ? { method: "key", path: auth.path, ...(auth.passphraseCommand ? { passphraseCommand: auth.passphraseCommand } : {}) }
      : auth.method === "passwordCommand"
        ? { method: "passwordCommand", command: auth.command }
        : { method: auth.method === "agent" ? "agent" : "password" };

  const session: SavedSession = {
    kind: "ssh",
    id,
    name: form.name.trim() || `${username}@${host}`,
    folder,
    host,
    port,
    username,
    auth: saved,
    ...(jumpIds.length ? { jumpIds: [...jumpIds] } : {}),
    ...(forwardAgent ? { forwardAgent: true } : {}),
    ...(tmuxSession ? { tmuxSession } : {}),
    ...(proxyCommand ? { proxyCommand } : {}),
  };
  if (library && jumpIds.length) {
    // Check the chain as it will be once saved, so loops through other sessions are caught now.
    const sessions = [...library.sessions.filter((s) => s.id !== id), session];
    const chain = resolveChain({ sessions }, session);
    if (!chain.ok) return { ok: false, error: chain.error };
  }
  return { ok: true, session };
}

const emptySsh: QuickConnectForm = {
  host: "",
  port: "",
  username: "",
  method: "password",
  password: "",
  keyPath: "~/.ssh/id_ed25519",
  passphrase: "",
  forwardAgent: false,
  tmux: false,
  tmuxSession: DEFAULT_TMUX_SESSION,
  proxyCommand: "",
};

/**
 * The edit form of a saved session. A name that was made from the address (left empty, such as
 * `user@host`) stays empty, so it follows a changed host instead of keeping the old address.
 */
export function formFromSession(session: LibrarySession, library?: Pick<SessionLibrary, "sessions">): SessionForm {
  const form = formWithName(session);
  const automatic = parseSessionForm({ ...form, name: "" }, session.id, library);
  return automatic.ok && automatic.session.name === session.name ? { ...form, name: "" } : form;
}

function formWithName(session: LibrarySession): SessionForm {
  const common = {
    name: session.name,
    folder: session.folder,
    telnet: emptyTelnetForm,
    mosh: emptyMoshForm,
    local: emptyLocalForm,
    rdp: emptyRdpForm,
    vnc: emptyVncForm,
  };
  // Before SSH: a remote desktop has a host too, and would otherwise be read (and saved back) as SSH.
  if (isRdpSession(session)) {
    return { ...emptySsh, ...common, kind: "rdp", serial: defaultSerialForm, rdp: rdpFormFrom(session) };
  }
  if (isVncSession(session)) {
    return { ...emptySsh, ...common, kind: "vnc", serial: defaultSerialForm, vnc: vncFormFrom(session) };
  }
  if (isLocalSession(session)) {
    const local = { program: session.program ?? "", args: joinArgs(session.args ?? []), cwd: session.cwd ?? "" };
    return { ...emptySsh, ...common, kind: "local", serial: defaultSerialForm, local };
  }
  if (isSerialSession(session)) {
    return { ...emptySsh, ...common, kind: "serial", serial: formFromSettings(session) };
  }
  if (isTelnetSession(session)) {
    const telnet = { host: session.host, port: session.port === 23 ? "" : String(session.port) };
    return { ...emptySsh, ...common, kind: "telnet", serial: defaultSerialForm, telnet };
  }
  if (isMoshSession(session)) {
    const mosh = { sshSessionId: session.sshSessionId, serverCommand: session.serverCommand ?? "" };
    return { ...emptySsh, ...common, kind: "mosh", serial: defaultSerialForm, mosh };
  }
  // Besides the type: a session of a kind with no form that reaches here past it (an entry of a newer
  // version cast on the way) is refused loudly, never read as SSH and saved back as one.
  if (!isSshSession(session)) {
    throw new Error(`no edit form for ${String((session as { kind?: unknown }).kind)} sessions`);
  }
  return {
    ...common,
    kind: "ssh",
    host: session.host,
    port: session.port === 22 ? "" : String(session.port),
    username: session.username,
    method: session.auth.method,
    password: "",
    passwordCommand: session.auth.method === "passwordCommand" ? session.auth.command : "",
    keyPath: session.auth.method === "key" ? session.auth.path : "~/.ssh/id_ed25519",
    passphrase: "",
    passphraseCommand: session.auth.method === "key" ? (session.auth.passphraseCommand ?? "") : "",
    forwardAgent: session.forwardAgent === true,
    tmux: session.tmuxSession !== undefined,
    tmuxSession: session.tmuxSession ?? DEFAULT_TMUX_SESSION,
    proxyCommand: session.proxyCommand ?? "",
    serial: defaultSerialForm,
    jumpIds: session.jumpIds ?? [],
  };
}
