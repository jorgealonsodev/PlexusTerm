import type { SshError } from "../ssh/sshErrors";
import { isSshSession, libraryReducer, toTarget, type LibraryAction, type SavedSession, type SessionLibrary } from "./library";
import type { PasswordStorage, SshAuth, SshTarget } from "./types";

/** Where a saved password goes: the saved session that owns it and the login it is for. */
export interface PasswordEndpoint {
  id: string;
  username: string;
  host: string;
  port: number;
}

/** How a login with a saved password failed, when the password prompt can fix it. */
export const SAVED_PASSWORD_FAILURE = {
  /** The server rejected the saved password. */
  REJECTED: "rejected",
  /** No saved password could be used (none saved, unreadable, or saved for another endpoint). */
  MISSING: "missing",
} as const;

export type SavedPasswordFailure = (typeof SAVED_PASSWORD_FAILURE)[keyof typeof SAVED_PASSWORD_FAILURE];

/** A protocol's error predicate: how `err` failed a saved-password login, or null when the prompt cannot fix it. */
export type SavedPasswordErrorPredicate<E> = (err: E) => SavedPasswordFailure | null;

/** Label of the keyring item, as shown by keyring managers (e.g. Seahorse). */
export function secretLabel(target: Omit<PasswordEndpoint, "id">): string {
  return `PlexusTerm: ${target.username}@${target.host}:${target.port}`;
}

/** Target that connects with the password saved in the keyring; the frontend never sees it. */
export function storedPasswordTarget(session: SavedSession): SshTarget {
  return { ...toTarget(session), auth: { method: "storedPassword", sessionId: session.id } };
}

/** Target that connects with a password typed in the prompt. */
export function typedPasswordTarget(
  session: SavedSession,
  password: string,
  storage: PasswordStorage | undefined,
): SshTarget {
  const target = toTarget(session, password);
  return storage ? { ...target, storage } : target;
}

/**
 * What to do with the saved password after a login with a typed one:
 * ticked saves it, unticked forgets a password saved before.
 */
export function storageFor(
  session: PasswordEndpoint,
  /** `undefined` while it is unknown whether a keyring exists: change nothing. */
  remember: boolean | undefined,
  hadSecret: boolean,
): PasswordStorage | undefined {
  if (remember === undefined) return undefined;
  if (remember) return { action: "remember", sessionId: session.id, label: secretLabel(session) };
  return hadSecret ? { action: "forget", sessionId: session.id } : undefined;
}

/** SSH's error predicate: `authFailed` rejected the saved password, `secretMissing` had none to use. */
export function sshSavedPasswordFailure(err: SshError): SavedPasswordFailure | null {
  if (err.kind === "authFailed") return SAVED_PASSWORD_FAILURE.REJECTED;
  if (err.kind === "secretMissing") return SAVED_PASSWORD_FAILURE.MISSING;
  return null;
}

/**
 * True when a login with the saved password (`storedPassword`) failed in a way the prompt can
 * fix, as `failureOf` classifies the protocol's error. A typed password is never asked again.
 */
export function shouldAskAgainWith<E>(
  auth: { method: string },
  err: E,
  failureOf: SavedPasswordErrorPredicate<E>,
): boolean {
  return auth.method === "storedPassword" && failureOf(err) !== null;
}

/**
 * True when `failureOf` says the server rejected the saved password; false when none could be
 * used, which is asked like a first login: unticked, with nothing to forget.
 */
export function savedPasswordRejectedWith<E>(err: E, failureOf: SavedPasswordErrorPredicate<E>): boolean {
  return failureOf(err) === SAVED_PASSWORD_FAILURE.REJECTED;
}

/** True when a login with the saved password failed in a way the prompt can fix. */
export function shouldAskAgain(auth: SshAuth, err: SshError): boolean {
  return shouldAskAgainWith(auth, err, sshSavedPasswordFailure);
}

/**
 * True when the server rejected the saved password (`authFailed`); false when none could be
 * used (`secretMissing`), which is asked like a first login: unticked, with nothing to forget.
 */
export function savedPasswordRejected(err: SshError): boolean {
  return savedPasswordRejectedWith(err, sshSavedPasswordFailure);
}

/** Saved SSH sessions that `action` removes from `library` (their saved passwords go with them). */
export function removedSshSessions(library: SessionLibrary, action: LibraryAction): SavedSession[] {
  const kept = new Set(libraryReducer(library, action).sessions.map((s) => s.id));
  return library.sessions.filter(isSshSession).filter((s) => !kept.has(s.id));
}

/** `user@host:port`, normalized like the endpoint the backend binds a saved password to. */
function endpointOf(session: Omit<PasswordEndpoint, "id">): string {
  return `${session.username.trim()}@${session.host.trim()}:${session.port}`;
}

/**
 * Id whose saved password must be forgotten when `before` is edited into `after`:
 * password auth was dropped, or the password would now go to another host, port or user.
 */
export function secretToForgetOnEdit(before: SavedSession, after: SavedSession | { kind: "serial" }): string | null {
  if (before.auth.method !== "password") return null;
  const next = after as SavedSession;
  const samePasswordEndpoint =
    isSshSession(next) && next.auth.method === "password" && endpointOf(next) === endpointOf(before);
  return samePasswordEndpoint ? null : before.id;
}
