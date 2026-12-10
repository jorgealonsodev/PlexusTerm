/**
 * R9: keys are sent as scancodes (layout-independent), named by `KeyboardEvent.code`, with the
 * extended (E0) flag of the right-hand and navigation keys and the E1 prefix of Pause.
 */
import { describe, expect, it } from "vitest";
import { CTRL_ALT_DEL, scancodeOf } from "./scancodes";

describe("scancodes", () => {
  it("maps the main block to set-1 scancodes whatever the layout", () => {
    expect(scancodeOf("KeyA")).toEqual({ code: 0x1e, extended: false });
    expect(scancodeOf("KeyQ")).toEqual({ code: 0x10, extended: false });
    expect(scancodeOf("Digit1")).toEqual({ code: 0x02, extended: false });
    expect(scancodeOf("Escape")).toEqual({ code: 0x01, extended: false });
    expect(scancodeOf("Backquote")).toEqual({ code: 0x29, extended: false });
    expect(scancodeOf("IntlBackslash")).toEqual({ code: 0x56, extended: false });
    expect(scancodeOf("F1")).toEqual({ code: 0x3b, extended: false });
    expect(scancodeOf("F12")).toEqual({ code: 0x58, extended: false });
  });

  it("marks the extended keys", () => {
    expect(scancodeOf("ControlRight")).toEqual({ code: 0x1d, extended: true });
    // AltGr is the right Alt: the remote layout turns it into AltGr.
    expect(scancodeOf("AltRight")).toEqual({ code: 0x38, extended: true });
    expect(scancodeOf("ArrowUp")).toEqual({ code: 0x48, extended: true });
    expect(scancodeOf("Delete")).toEqual({ code: 0x53, extended: true });
    expect(scancodeOf("NumpadEnter")).toEqual({ code: 0x1c, extended: true });
    expect(scancodeOf("NumpadDivide")).toEqual({ code: 0x35, extended: true });
    expect(scancodeOf("MetaLeft")).toEqual({ code: 0x5b, extended: true });
    expect(scancodeOf("ContextMenu")).toEqual({ code: 0x5d, extended: true });
    expect(scancodeOf("PrintScreen")).toEqual({ code: 0x37, extended: true });
    // The keypad keeps its own codes: Numpad7 is Home only with Num Lock off, on the remote.
    expect(scancodeOf("Numpad7")).toEqual({ code: 0x47, extended: false });
    expect(scancodeOf("NumLock")).toEqual({ code: 0x45, extended: false });
  });

  it("sends Pause with the E1 prefix", () => {
    expect(scancodeOf("Pause")).toEqual({ code: 0x1d, extended: false, extended1: true });
  });

  it("knows nothing of codes that are not keys of a PC keyboard", () => {
    expect(scancodeOf("")).toBeNull();
    expect(scancodeOf("Unidentified")).toBeNull();
    expect(scancodeOf("toString")).toBeNull();
  });

  it("spells Ctrl+Alt+Del as the PC keyboard does", () => {
    expect(CTRL_ALT_DEL).toEqual([
      { code: 0x1d, extended: false },
      { code: 0x38, extended: false },
      { code: 0x53, extended: true },
    ]);
  });
});
