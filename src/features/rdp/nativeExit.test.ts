/**
 * The backend's report of a native client that failed at once (`rdp-native-exited`): what the notice
 * says (T5), and whether it offers to edit the session that refused the security options.
 */
import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "../../i18n/i18n";
import { nativeExitNotice, nativeExitOf, NEGOTIATION_FAILED_EXIT_CODE } from "./nativeExit";

afterEach(() => setLocale("en"));

const SETTING = "Allow logins without Network Level Authentication";
const NLA = `The server may not support Network Level Authentication: if you trust it, turn on “${SETTING}” in this session.`;
/** The payload the backend sends, with `overrides` (native::EarlyExit). */
const sent = (overrides: Record<string, unknown> = {}) => ({
  client: "FreeRDP",
  code: 133,
  signal: null,
  seconds: 0.4,
  ...overrides,
});
const strict = { id: "r1", allowNonNla: false };
const context = (session: { id: string; allowNonNla: boolean } | null, editable = true) => ({ session, editable });

describe("the event's payload (native::EarlyExit)", () => {
  it("reads the client, the exit code or the signal, how long it ran and the session", () => {
    expect(nativeExitOf(sent({ sessionId: "r1" }))).toEqual({
      client: "FreeRDP",
      code: 133,
      signal: null,
      seconds: 0.4,
      sessionId: "r1",
    });
    expect(nativeExitOf(sent({ code: null, signal: "SIGKILL" }))).toEqual({
      client: "FreeRDP",
      code: null,
      signal: "SIGKILL",
      seconds: 0.4,
    });
  });

  it.each([
    [null],
    ["rdp-native-exited"],
    [{}],
    [sent({ client: 5 })],
    [sent({ code: "133" })],
    [sent({ signal: 9 })],
    [sent({ seconds: undefined })],
    // Neither an exit code nor a signal, or both: never shown as one of them.
    [sent({ code: null })],
    [sent({ code: 133, signal: "SIGKILL" })],
  ])("ignores %j", (payload) => expect(nativeExitOf(payload)).toBeNull());

  it("drops a session id that is not text", () => {
    expect(nativeExitOf(sent({ sessionId: 5 }))?.sessionId).toBeUndefined();
  });
});

describe("what the notice says (T5)", () => {
  it("names the client and the exit code", () => {
    expect(nativeExitNotice(nativeExitOf(sent())!, context(null))).toEqual({ text: "FreeRDP closed right away (exit 133)." });
  });

  it("names the signal when one ended it", () => {
    expect(nativeExitNotice(nativeExitOf(sent({ code: null, signal: "SIGKILL" }))!, context(null)).text).toBe(
      "FreeRDP closed right away (signal SIGKILL).",
    );
  });

  it("explains NLA and offers to edit the session when FreeRDP could not negotiate", () => {
    expect(nativeExitNotice(nativeExitOf(sent({ sessionId: "r1" }))!, context(strict))).toEqual({
      text: `FreeRDP closed right away (exit 133). ${NLA}`,
      sessionId: "r1",
    });
  });

  it("keeps the explanation but offers no Edit when the library cannot be edited", () => {
    expect(nativeExitNotice(nativeExitOf(sent())!, context(strict, false))).toEqual({
      text: `FreeRDP closed right away (exit 133). ${NLA}`,
    });
  });

  it("says the server refused the security options when the session allows logins without NLA", () => {
    expect(nativeExitNotice(nativeExitOf(sent())!, context({ id: "r1", allowNonNla: true }))).toEqual({
      text: "FreeRDP closed right away (exit 133). The server refused the security options the RDP client offered.",
    });
  });

  it("guesses nothing about NLA when the launch had no saved session", () => {
    expect(nativeExitNotice(nativeExitOf(sent())!, context(null))).toEqual({ text: "FreeRDP closed right away (exit 133)." });
  });

  it("guesses nothing about another exit code, even with the session known", () => {
    expect(nativeExitNotice(nativeExitOf(sent({ code: 131 }))!, context(strict))).toEqual({
      text: "FreeRDP closed right away (exit 131).",
    });
  });

  it("reads the negotiation failure from FreeRDP's exit-code table (128 + 5)", () => {
    expect(NEGOTIATION_FAILED_EXIT_CODE).toBe(133);
  });

  it("is translated", () => {
    setLocale("es");
    expect(nativeExitNotice(nativeExitOf(sent({ code: null, signal: "SIGKILL" }))!, context(null)).text).toBe(
      "FreeRDP se ha cerrado enseguida (señal SIGKILL).",
    );
    expect(nativeExitNotice(nativeExitOf(sent())!, context({ id: "r1", allowNonNla: true })).text).toBe(
      "FreeRDP se ha cerrado enseguida (código de salida 133). El servidor ha rechazado las opciones de seguridad que ofrecía el cliente RDP.",
    );
  });

  it("names the session setting as the form shows it", () => {
    setLocale("es");
    expect(nativeExitNotice(nativeExitOf(sent())!, context(strict)).text).toContain(
      "«Permitir inicios de sesión sin autenticación a nivel de red (NLA)»",
    );
  });
});
