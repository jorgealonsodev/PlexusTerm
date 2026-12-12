/**
 * What a remote desktop pane writes to the diagnostic log (`useDiagnosticLog.ts`, S21): the
 * failures of its session, of its picture and of its input, one line each and prefixed with the
 * protocol (`rdp:` or `vnc:`).
 *
 * Everything here is deliberately narrow, because the log outlives the session and other tools read
 * it line by line: an error is kept as its fixed codes only — `kind`, `stage`, `field`, `feature`
 * and a `reason` that is known to be one of PlexusTerm's own (`refused`, `timeout`, `dns`…) — and
 * never a password, a token (a video socket's ticket is never named), a clipboard's text or image,
 * a key, a copied file or the server's own sentence for a rejected login (R6's VNC reason is shown
 * in the tab, not written here). Hosts and addresses are sanitized: one line, no control
 * characters, bounded.
 */

import { diagnosticEntry } from "../diagnostics/useDiagnosticLog";

/** The levels the backend's `diag_log` accepts. */
export const DIAG_LEVEL = {
  INFO: "info",
  WARN: "warn",
  ERROR: "error",
} as const;

export type DiagLevel = (typeof DIAG_LEVEL)[keyof typeof DIAG_LEVEL];

/** The prefix of every entry a pane writes, so the log says which protocol failed. */
export const DIAG_PROTOCOL = {
  RDP: "rdp",
  VNC: "vnc",
} as const;

export type DiagProtocol = (typeof DIAG_PROTOCOL)[keyof typeof DIAG_PROTOCOL];

/** The part of a tagged backend error a log line may carry (`RdpError`, `VncError`, `FileFailure`). */
export interface RemoteError {
  kind: string;
  stage?: string;
  reason?: string;
  field?: string;
  feature?: string;
}

/** A single code, a field name or an address: long enough, never a payload. */
const MAX_FACT = 80;
/** A whole entry: the backend keeps 2000, and this keeps a line readable. */
const MAX_MESSAGE = 300;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g;

/**
 * The error kinds whose `reason` is a code of PlexusTerm's own. VNC's `authFailed` is left out on
 * purpose: its `reason` is the server's own text (R6), untrusted and never logged.
 */
const OWN_REASON_KINDS: ReadonlySet<string> = new Set([
  "unreachable",
  "connection",
  "invalidField",
  "knownHosts",
  "tls",
  "sshTunnel",
  "screenshot",
]);

/** A value a log line may carry: control characters become spaces, and it stays bounded. */
export const diagText = (value: string, max = MAX_FACT) => value.replace(CONTROL_CHARS, " ").slice(0, max);

/** The tagged error in `error`, or null when it is not one. */
export function remoteErrorOf(error: unknown): RemoteError | null {
  if (typeof error !== "object" || error === null) return null;
  const { kind } = error as { kind?: unknown };
  return typeof kind === "string" ? (error as RemoteError) : null;
}

/**
 * An error as the log keeps it: `kind=unreachable reason=refused`, `kind=protocol stage=graphics`,
 * or `untyped` for anything that is not a tagged backend error.
 */
export function errorFacts(protocol: DiagProtocol, error: unknown): string {
  const tagged = remoteErrorOf(error);
  if (!tagged) return "untyped";
  const facts = [`kind=${diagText(tagged.kind)}`];
  if (tagged.stage) facts.push(`stage=${diagText(tagged.stage)}`);
  if (tagged.field) facts.push(`field=${diagText(tagged.field)}`);
  if (tagged.feature) facts.push(`feature=${diagText(tagged.feature)}`);
  // Only a reason that is one of our own codes: never a server's sentence.
  if (tagged.reason && (protocol === DIAG_PROTOCOL.RDP || OWN_REASON_KINDS.has(tagged.kind))) {
    facts.push(`reason=${diagText(tagged.reason)}`);
  }
  return facts.join(" ");
}

/** One error entry of `protocol`: a failure the user could see, kept by its codes. */
export function diagError(protocol: DiagProtocol, message: string) {
  diagnosticEntry(DIAG_LEVEL.ERROR, `${protocol}: ${diagText(message, MAX_MESSAGE)}`);
}

/** One warning of `protocol`: something degraded that the pane recovered from. */
export function diagWarn(protocol: DiagProtocol, message: string) {
  diagnosticEntry(DIAG_LEVEL.WARN, `${protocol}: ${diagText(message, MAX_MESSAGE)}`);
}

/** `rdp: connection to desk.example:3389 failed (kind=unreachable reason=refused)`. */
export function diagConnectFailure(protocol: DiagProtocol, address: string, error: unknown) {
  diagError(protocol, `connection to ${diagText(address)} failed (${errorFacts(protocol, error)})`);
}

/** `rdp: session rdp:pane-1 ended (kind=protocol stage=graphics)`. */
export function diagSessionFailure(protocol: DiagProtocol, id: string, error: unknown) {
  diagError(protocol, `session ${diagText(id)} failed (${errorFacts(protocol, error)})`);
}
