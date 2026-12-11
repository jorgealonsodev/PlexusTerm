/**
 * The VNC keyboard (R11, R14b): Send keys sends exactly the sequences `SendKeys` in
 * src-tauri/src/vnc/input.rs defines, and a key whose character the US keysym table cannot type
 * (AltGr, dead keys, `ñ`, `€`, `ê`) goes as Unicode instead of its scancode.
 */
import { afterEach, describe, expect, it } from "vitest";
import { KEY_ACTION } from "../rdp/keyboardCapture";
import {
  registerVncPane,
  SEND_KEYS,
  SEND_KEYS_ACTIONS,
  SEND_RESULT,
  sendKeysEvents,
  sendKeysName,
  sendVncKeys,
  vncKeyAction,
  type SendKeysAction,
} from "./vncKeys";

const key = (code: string, character: string, modifiers: Partial<Record<"ctrlKey" | "altKey" | "shiftKey" | "metaKey", boolean>> = {}) => ({
  code,
  key: character,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...modifiers,
});

/** `SendKeys::events` in input.rs: (scancode, E0) pressed in order, released in reverse. */
const press = (code: number, extended = false) => ({ code, extended, released: false });
const lift = (code: number, extended = false) => ({ code, extended, released: true });
const CTRL = 0x1d;
const ALT = 0x38;

describe("Send keys (R14b)", () => {
  const cases: [SendKeysAction, ReturnType<typeof press>[]][] = [
    [{ kind: SEND_KEYS.CTRL_ALT_DEL }, [press(CTRL), press(ALT), press(0x53, true), lift(0x53, true), lift(ALT), lift(CTRL)]],
    [{ kind: SEND_KEYS.CTRL_ESC }, [press(CTRL), press(0x01), lift(0x01), lift(CTRL)]],
    [{ kind: SEND_KEYS.ALT_F4 }, [press(ALT), press(0x3e), lift(0x3e), lift(ALT)]],
    [{ kind: SEND_KEYS.ALT_TAB }, [press(ALT), press(0x0f), lift(0x0f), lift(ALT)]],
    [{ kind: SEND_KEYS.WIN }, [press(0x5b, true), lift(0x5b, true)]],
    [{ kind: SEND_KEYS.CTRL_ALT_F, number: 1 }, [press(CTRL), press(ALT), press(0x3b), lift(0x3b), lift(ALT), lift(CTRL)]],
    [{ kind: SEND_KEYS.CTRL_ALT_F, number: 10 }, [press(CTRL), press(ALT), press(0x44), lift(0x44), lift(ALT), lift(CTRL)]],
    [{ kind: SEND_KEYS.CTRL_ALT_F, number: 11 }, [press(CTRL), press(ALT), press(0x57), lift(0x57), lift(ALT), lift(CTRL)]],
    [{ kind: SEND_KEYS.CTRL_ALT_F, number: 12 }, [press(CTRL), press(ALT), press(0x58), lift(0x58), lift(ALT), lift(CTRL)]],
  ];
  for (const [action, events] of cases) {
    it(`${sendKeysName(action)} presses in order and releases in reverse`, () => {
      expect(sendKeysEvents(action)).toEqual(events);
    });
  }

  it("sends nothing for a function key outside F1–F12", () => {
    expect(sendKeysEvents({ kind: SEND_KEYS.CTRL_ALT_F, number: 0 })).toEqual([]);
    expect(sendKeysEvents({ kind: SEND_KEYS.CTRL_ALT_F, number: 13 })).toEqual([]);
  });

  it("offers Ctrl+Alt+Del, Ctrl+Esc, Alt+F4, Alt+Tab, Win and Ctrl+Alt+F1–F12", () => {
    expect(SEND_KEYS_ACTIONS.map(sendKeysName)).toEqual([
      "Ctrl+Alt+Del",
      "Ctrl+Esc",
      "Alt+F4",
      "Alt+Tab",
      "Win",
      ...Array.from({ length: 12 }, (_, i) => `Ctrl+Alt+F${i + 1}`),
    ]);
  });
});

describe("the pane registry", () => {
  let unregister: (() => void) | null = null;
  afterEach(() => {
    unregister?.();
    unregister = null;
  });

  it("reaches the pane of a session id, and says when there is none", () => {
    const sent: SendKeysAction[] = [];
    unregister = registerVncPane("vnc:a", {
      sendKeys: (action) => {
        sent.push(action);
        return SEND_RESULT.SENT;
      },
    });
    expect(sendVncKeys("vnc:a", { kind: SEND_KEYS.ALT_F4 })).toBe(SEND_RESULT.SENT);
    expect(sent).toEqual([{ kind: SEND_KEYS.ALT_F4 }]);
    expect(sendVncKeys("vnc:b", { kind: SEND_KEYS.ALT_F4 })).toBe(SEND_RESULT.NOT_CONNECTED);
    unregister();
    unregister = null;
    expect(sendVncKeys("vnc:a", { kind: SEND_KEYS.ALT_F4 })).toBe(SEND_RESULT.NOT_CONNECTED);
  });
});

describe("vncKeyAction (R11)", () => {
  it("sends US-typable characters as scancodes", () => {
    expect(vncKeyAction(key("KeyA", "a"))).toBe(KEY_ACTION.FORWARD);
    expect(vncKeyAction(key("KeyA", "A", { shiftKey: true }))).toBe(KEY_ACTION.FORWARD);
    // Caps Lock: the server applies its own to the letters.
    expect(vncKeyAction(key("KeyA", "A"))).toBe(KEY_ACTION.FORWARD);
    expect(vncKeyAction(key("Digit2", "@", { shiftKey: true }))).toBe(KEY_ACTION.FORWARD);
    expect(vncKeyAction(key("Space", " "))).toBe(KEY_ACTION.FORWARD);
    expect(vncKeyAction(key("KeyC", "c", { ctrlKey: true }))).toBe(KEY_ACTION.FORWARD);
  });

  it("sends keys without a character as scancodes", () => {
    expect(vncKeyAction(key("Enter", "Enter"))).toBe(KEY_ACTION.FORWARD);
    expect(vncKeyAction(key("ShiftLeft", "Shift"))).toBe(KEY_ACTION.FORWARD);
    expect(vncKeyAction(key("AltRight", "AltGraph"))).toBe(KEY_ACTION.FORWARD);
    expect(vncKeyAction(key("Numpad7", "7"))).toBe(KEY_ACTION.FORWARD);
  });

  it("sends ñ, € (AltGr+E) and ê (after a dead key) as Unicode", () => {
    expect(vncKeyAction(key("Semicolon", "ñ"))).toBe(KEY_ACTION.UNICODE);
    expect(vncKeyAction(key("KeyE", "€", { ctrlKey: true, altKey: true }))).toBe(KEY_ACTION.UNICODE);
    expect(vncKeyAction(key("KeyE", "ê"))).toBe(KEY_ACTION.UNICODE);
    // Spanish AltGr+2 is @: US Digit2 without Shift is 2.
    expect(vncKeyAction(key("Digit2", "@", { ctrlKey: true, altKey: true }))).toBe(KEY_ACTION.UNICODE);
    // Spanish Shift+2 is ".
    expect(vncKeyAction(key("Digit2", '"', { shiftKey: true }))).toBe(KEY_ACTION.UNICODE);
  });

  it("sends nothing for the dead key itself: its character comes with the next key", () => {
    expect(vncKeyAction(key("BracketLeft", "Dead"))).toBe(KEY_ACTION.IGNORE);
  });

  it("keeps the release chord and the OS chords of RDP", () => {
    expect(vncKeyAction(key("Home", "Home", { ctrlKey: true, altKey: true }))).toBe(KEY_ACTION.RELEASE);
    expect(vncKeyAction(key("Delete", "Delete", { ctrlKey: true, altKey: true }))).toBe(KEY_ACTION.OS);
    expect(vncKeyAction({ ...key("KeyA", "a"), isComposing: true })).toBe(KEY_ACTION.IGNORE);
  });
});
