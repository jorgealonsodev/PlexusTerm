import { describe, expect, it } from "vitest";
import { emptyLibrary, libraryReducer, type LibrarySession, type SavedSession } from "./library";
import {
  SAVED_PASSWORD_FAILURE,
  savedPasswordRejectedWith,
  shouldAskAgainWith,
  sshSavedPasswordFailure,
  type PasswordEndpoint,
  type SavedPasswordErrorPredicate,
  secretToForgetOnEdit,
  removedSshSessions,
  savedPasswordRejected,
  secretLabel,
  shouldAskAgain,
  storageFor,
  storedPasswordTarget,
  typedPasswordTarget,
} from "./passwordFlow";
import type { SshError } from "../ssh/sshErrors";
import type { SshAuth } from "./types";

const web: SavedSession = {
  kind: "ssh",
  id: "s1",
  name: "web",
  folder: "Prod",
  host: "10.0.0.1",
  port: 2222,
  username: "u",
  auth: { method: "password" },
};

describe("secretLabel", () => {
  it("names the session as PlexusTerm: user@host:port", () => {
    expect(secretLabel(web)).toBe("PlexusTerm: u@10.0.0.1:2222");
  });
});

describe("storedPasswordTarget", () => {
  it("connects with a reference to the saved password, never the password itself", () => {
    expect(storedPasswordTarget(web)).toEqual({
      type: "ssh",
      host: "10.0.0.1",
      port: 2222,
      username: "u",
      auth: { method: "storedPassword", sessionId: "s1" },
    });
  });
});

describe("typedPasswordTarget", () => {
  it("connects with the typed password and carries the storage request", () => {
    const storage = { action: "remember" as const, sessionId: "s1", label: "L" };
    expect(typedPasswordTarget(web, "pw", storage)).toEqual({
      type: "ssh",
      host: "10.0.0.1",
      port: 2222,
      username: "u",
      auth: { method: "password", password: "pw" },
      storage,
    });
  });

  it("omits storage when there is nothing to save or forget", () => {
    expect(typedPasswordTarget(web, "pw", undefined)).not.toHaveProperty("storage");
  });
});

describe("storageFor", () => {
  it("leaves a saved password alone when the keyring state is still unknown", () => {
    expect(storageFor(web, undefined, true)).toBeUndefined();
  });

  it("remembers the password when the checkbox is ticked", () => {
    expect(storageFor(web, true, false)).toEqual({
      action: "remember",
      sessionId: "s1",
      label: "PlexusTerm: u@10.0.0.1:2222",
    });
    expect(storageFor(web, true, true)).toMatchObject({ action: "remember" });
  });

  it("forgets a saved password when the checkbox is unticked", () => {
    expect(storageFor(web, false, true)).toEqual({ action: "forget", sessionId: "s1" });
  });

  it("does nothing when unticked and nothing was saved", () => {
    expect(storageFor(web, false, false)).toBeUndefined();
  });
});

describe("shouldAskAgain", () => {
  const stored = { method: "storedPassword" as const, sessionId: "s1" };

  it("asks for the password when the saved one is missing or rejected", () => {
    expect(shouldAskAgain(stored, { kind: "secretMissing" })).toBe(true);
    expect(shouldAskAgain(stored, { kind: "authFailed" })).toBe(true);
  });

  it("does not ask again for other failures", () => {
    expect(shouldAskAgain(stored, { kind: "connection", message: "refused" })).toBe(false);
    expect(
      shouldAskAgain(stored, { kind: "unknownHost", host: "h", fingerprint: "f", otherKnownKeys: [] }),
    ).toBe(false);
  });

  it("never loops on a typed password", () => {
    expect(shouldAskAgain({ method: "password", password: "pw" }, { kind: "authFailed" })).toBe(false);
  });
});

describe("savedPasswordRejected", () => {
  it("is true when the server rejected the saved password", () => {
    expect(savedPasswordRejected({ kind: "authFailed" })).toBe(true);
  });

  it("is false when no saved password could be used (asked like a first login)", () => {
    expect(savedPasswordRejected({ kind: "secretMissing" })).toBe(false);
  });
});

describe("removedSshSessions", () => {
  const serial: LibrarySession = {
    kind: "serial",
    id: "c1",
    name: "console",
    folder: "Prod",
    path: "/dev/ttyUSB0",
    baud: 115200,
    dataBits: 8,
    parity: "none",
    stopBits: 1,
    flow: "none",
  };
  const db: SavedSession = { ...web, id: "s2", name: "db", folder: "Dev" };
  const library = libraryReducer(emptyLibrary, { type: "saveSessions", sessions: [web, db, serial] });

  it("lists the deleted SSH session", () => {
    expect(removedSshSessions(library, { type: "deleteSession", id: "s1" }).map((s) => s.id)).toEqual(["s1"]);
  });

  it("lists every SSH session inside a deleted folder, but no serial session", () => {
    expect(removedSshSessions(library, { type: "deleteFolder", path: "Prod" }).map((s) => s.id)).toEqual(["s1"]);
  });

  it("lists nothing for actions that delete no session", () => {
    expect(removedSshSessions(library, { type: "addFolder", path: "X" })).toEqual([]);
  });
});

describe("secretToForgetOnEdit", () => {
  it("forgets the saved password when a session stops using password authentication", () => {
    expect(secretToForgetOnEdit(web, { ...web, auth: { method: "agent" } })).toBe(web.id);
  });

  it("forgets it when the host, port or username changes", () => {
    expect(secretToForgetOnEdit(web, { ...web, host: "10.0.0.2" })).toBe(web.id);
    expect(secretToForgetOnEdit(web, { ...web, port: 22 })).toBe(web.id);
    expect(secretToForgetOnEdit(web, { ...web, username: "root" })).toBe(web.id);
  });

  it("keeps it while the session still uses a password for the same endpoint, and ignores other sessions", () => {
    expect(secretToForgetOnEdit(web, { ...web, name: "renamed", folder: "Other" })).toBeNull();
    expect(secretToForgetOnEdit(web, { ...web, host: " 10.0.0.1 " })).toBeNull();
    const key: SavedSession = { ...web, auth: { method: "key", path: "/k" } };
    expect(secretToForgetOnEdit(key, { ...key, auth: { method: "agent" } })).toBeNull();
  });
});

describe("generic password flow (any protocol)", () => {
  // A non-SSH protocol with its own errors, as RDP will have.
  type RdpLikeError = { kind: "logonFailure" } | { kind: "noCredentials" } | { kind: "tls"; message: string };
  const rdpFailure: SavedPasswordErrorPredicate<RdpLikeError> = (err) => {
    if (err.kind === "logonFailure") return SAVED_PASSWORD_FAILURE.REJECTED;
    if (err.kind === "noCredentials") return SAVED_PASSWORD_FAILURE.MISSING;
    return null;
  };
  const desk: PasswordEndpoint = { id: "r1", username: "CORP\\alice", host: "desk.example", port: 3389 };
  const stored = { method: "storedPassword", sessionId: "r1" };

  it("asks again when the predicate says the saved password is missing or rejected", () => {
    expect(shouldAskAgainWith(stored, { kind: "logonFailure" }, rdpFailure)).toBe(true);
    expect(shouldAskAgainWith(stored, { kind: "noCredentials" }, rdpFailure)).toBe(true);
    expect(shouldAskAgainWith(stored, { kind: "tls", message: "x" }, rdpFailure)).toBe(false);
  });

  it("never loops on a typed password, whatever the predicate says", () => {
    expect(shouldAskAgainWith({ method: "password" }, { kind: "logonFailure" }, rdpFailure)).toBe(false);
  });

  it("reports a rejection only when the predicate classifies it as rejected", () => {
    expect(savedPasswordRejectedWith({ kind: "logonFailure" }, rdpFailure)).toBe(true);
    expect(savedPasswordRejectedWith({ kind: "noCredentials" }, rdpFailure)).toBe(false);
    expect(savedPasswordRejectedWith({ kind: "tls", message: "x" }, rdpFailure)).toBe(false);
  });

  it("classifies SSH errors like shouldAskAgain and savedPasswordRejected", () => {
    expect(sshSavedPasswordFailure({ kind: "authFailed" })).toBe("rejected");
    expect(sshSavedPasswordFailure({ kind: "secretMissing" })).toBe("missing");
    expect(sshSavedPasswordFailure({ kind: "connection", message: "refused" })).toBeNull();
  });

  it("saves and forgets the password of any {id, username, host, port}", () => {
    expect(storageFor(desk, true, false)).toEqual({
      action: "remember",
      sessionId: "r1",
      label: "PlexusTerm: CORP\\alice@desk.example:3389",
    });
    expect(storageFor(desk, false, true)).toEqual({ action: "forget", sessionId: "r1" });
  });
});

describe("SSH wrappers keep the pre-generic logic (8d30a4f)", () => {
  const errors: SshError[] = [
    { kind: "unknownHost", host: "h", fingerprint: "f", otherKnownKeys: [] },
    { kind: "hostKeyChanged", host: "h", fingerprint: "f", line: 3 },
    { kind: "authFailed" },
    { kind: "secretMissing" },
    { kind: "unknownSession", id: 7 },
    { kind: "connection", message: "refused" },
    // A failed jump host: the old code only looked at the outer kind, so these are never asked again here.
    { kind: "hop", hop: 1, name: "bastion", error: { kind: "authFailed" } },
    { kind: "hop", hop: 1, name: "bastion", error: { kind: "secretMissing" } },
  ];
  const auths: SshAuth[] = [
    { method: "password", password: "pw" },
    { method: "key", path: "/k" },
    { method: "agent" },
    { method: "storedPassword", sessionId: "s1" },
    { method: "passwordCommand", command: "pass show x" },
  ];
  const oldShouldAskAgain = (a: SshAuth, e: SshError) =>
    a.method === "storedPassword" && (e.kind === "secretMissing" || e.kind === "authFailed");
  const oldSavedPasswordRejected = (e: SshError) => e.kind === "authFailed";

  for (const err of errors) {
    const name = err.kind === "hop" ? `hop(${err.error.kind})` : err.kind;
    for (const auth of auths) {
      it(`shouldAskAgain(${auth.method}, ${name})`, () => {
        expect(shouldAskAgain(auth, err)).toBe(oldShouldAskAgain(auth, err));
      });
    }
    it(`savedPasswordRejected(${name})`, () => {
      expect(savedPasswordRejected(err)).toBe(oldSavedPasswordRejected(err));
    });
  }

  it("pins today's hop behaviour: never asked again, never a rejection", () => {
    const stored: SshAuth = { method: "storedPassword", sessionId: "s1" };
    for (const err of errors.filter((e) => e.kind === "hop")) {
      expect(shouldAskAgain(stored, err)).toBe(false);
      expect(savedPasswordRejected(err)).toBe(false);
    }
  });
});
