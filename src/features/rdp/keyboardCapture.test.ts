/**
 * R8, R9: what a key does while the pane has the keyboard, where the pointer is on the remote
 * desktop, the size a fitting session asks for, and the wheel's units.
 */
import { describe, expect, it } from "vitest";
import { fitSize, KEY_ACTION, keyAction, lockStates, toDesktop, WheelAccumulator, type KeyLike } from "./keyboardCapture";

const stroke = (code: string, name: string, mods: Partial<KeyLike> = {}): KeyLike => ({
  code,
  key: name,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...mods,
});

describe("keys while captured (R9)", () => {
  it("forwards the app's own shortcuts and the system keys the window receives", () => {
    expect(keyAction(stroke("KeyP", "P", { ctrlKey: true, shiftKey: true }))).toBe(KEY_ACTION.FORWARD);
    expect(keyAction(stroke("Tab", "Tab", { altKey: true }))).toBe(KEY_ACTION.FORWARD);
    expect(keyAction(stroke("MetaLeft", "Meta", { metaKey: true }))).toBe(KEY_ACTION.FORWARD);
    expect(keyAction(stroke("Escape", "Escape", { ctrlKey: true }))).toBe(KEY_ACTION.FORWARD);
  });

  it("forwards AltGr and dead keys as scancodes: the remote layout composes them", () => {
    expect(keyAction(stroke("AltRight", "AltGraph"))).toBe(KEY_ACTION.FORWARD);
    expect(keyAction(stroke("Digit2", "@", { ctrlKey: true, altKey: true }))).toBe(KEY_ACTION.FORWARD);
    expect(keyAction(stroke("BracketLeft", "Dead"))).toBe(KEY_ACTION.FORWARD);
  });

  it("releases on Ctrl+Alt+Home", () => {
    expect(keyAction(stroke("Home", "Home", { ctrlKey: true, altKey: true }))).toBe(KEY_ACTION.RELEASE);
    expect(keyAction(stroke("Home", "Home", { ctrlKey: true }))).toBe(KEY_ACTION.FORWARD);
  });

  it("never captures what the OS reserves", () => {
    expect(keyAction(stroke("Delete", "Delete", { ctrlKey: true, altKey: true }))).toBe(KEY_ACTION.OS);
    expect(keyAction(stroke("F1", "F1", { ctrlKey: true, altKey: true }))).toBe(KEY_ACTION.OS);
    expect(keyAction(stroke("F12", "F12", { ctrlKey: true, altKey: true }))).toBe(KEY_ACTION.OS);
    expect(keyAction(stroke("F1", "F1", { altKey: true }))).toBe(KEY_ACTION.FORWARD);
  });

  it("leaves IME composition to the input method, and types text without a key as Unicode", () => {
    expect(keyAction(stroke("KeyA", "a", { isComposing: true }))).toBe(KEY_ACTION.IGNORE);
    expect(keyAction(stroke("KeyA", "Process", { keyCode: 229 }))).toBe(KEY_ACTION.IGNORE);
    expect(keyAction(stroke("", "ñ"))).toBe(KEY_ACTION.UNICODE);
    expect(keyAction(stroke("", "Unidentified"))).toBe(KEY_ACTION.IGNORE);
  });

  it("reads the lock keys", () => {
    const states = (on: string[]) => ({ getModifierState: (name: string) => on.includes(name) });
    expect(lockStates(states([]))).toBe(0);
    expect(lockStates(states(["ScrollLock", "NumLock", "CapsLock"]))).toBe(0b0111);
  });
});

describe("the pointer on the remote desktop", () => {
  const box = { left: 10, top: 20, width: 400, height: 300 };
  it("maps a point of the canvas onto the desktop's pixels", () => {
    expect(toDesktop(10, 20, box, { width: 800, height: 600 })).toEqual({ x: 0, y: 0 });
    expect(toDesktop(210, 170, box, { width: 800, height: 600 })).toEqual({ x: 400, y: 300 });
    expect(toDesktop(409.9, 319.9, box, { width: 800, height: 600 })).toEqual({ x: 799, y: 599 });
  });

  it("accounts for the bars when the picture is scaled with its aspect kept", () => {
    // A 800×400 desktop in a 400×300 box: 400×200 tall, with 50 px bars above and below.
    expect(toDesktop(10, 70, box, { width: 800, height: 400 })).toEqual({ x: 0, y: 0 });
    expect(toDesktop(210, 170, box, { width: 800, height: 400 })).toEqual({ x: 400, y: 200 });
    expect(toDesktop(210, 30, box, { width: 800, height: 400 })).toBeNull();
  });

  it("has no position before the desktop has a size", () => {
    expect(toDesktop(50, 50, box, { width: 0, height: 0 })).toBeNull();
  });
});

describe("fitting the pane (R8)", () => {
  it("asks for the pane's size in device pixels with an even width, and the scale", () => {
    expect(fitSize(1000, 600, 1)).toEqual({ width: 1000, height: 600, scale: 100 });
    expect(fitSize(1001.6, 600.4, 1.5)).toEqual({ width: 1502, height: 900, scale: 150 });
    expect(fitSize(1280, 720, 1.25)).toEqual({ width: 1600, height: 900, scale: 125 });
  });

  it("keeps each side within 200 to 8192", () => {
    expect(fitSize(50, 40, 1)).toEqual({ width: 200, height: 200, scale: 100 });
    expect(fitSize(9000, 9000, 2)).toEqual({ width: 8192, height: 8192, scale: 200 });
  });
});

describe("the wheel", () => {
  it("turns pixels, lines and pages into notches of 120, up and right positive", () => {
    const wheel = new WheelAccumulator();
    expect(wheel.take(100, 0)).toBe(-120);
    expect(wheel.take(-3, 1)).toBe(120);
    expect(wheel.take(1, 2)).toBe(-120);
  });

  it("keeps fractions of a notch for the next turn", () => {
    const wheel = new WheelAccumulator();
    expect(wheel.take(0.4, 0)).toBe(0);
    expect(wheel.take(0.4, 0)).toBe(0);
    expect(wheel.take(0.4, 0)).toBe(-1);
  });
});

describe("T9 verifier probes (L55)", () => {
  it("fits a 1001×700 CSS pane at DPR 1.5 as 1500×1050 at 150 %, within 200–8192", () => {
    expect(fitSize(1001, 700, 1.5)).toEqual({ width: 1500, height: 1050, scale: 150 });
    expect(fitSize(100, 100, 1.5)).toEqual({ width: 200, height: 200, scale: 150 });
    expect(fitSize(6000, 6000, 1.5)).toEqual({ width: 8192, height: 8192, scale: 150 });
  });

  it("decides each key as R9 says", () => {
    expect(keyAction(stroke("F2", "F2", { ctrlKey: true, altKey: true }))).toBe(KEY_ACTION.OS);
    expect(keyAction(stroke("Delete", "Delete", { ctrlKey: true, altKey: true }))).toBe(KEY_ACTION.OS);
    expect(keyAction(stroke("Home", "Home"))).toBe(KEY_ACTION.FORWARD);
    expect(keyAction(stroke("Home", "Home", { ctrlKey: true, altKey: true }))).toBe(KEY_ACTION.RELEASE);
    expect(keyAction(stroke("KeyP", "P", { ctrlKey: true, shiftKey: true }))).toBe(KEY_ACTION.FORWARD);
    expect(keyAction(stroke("AltRight", "AltGraph"))).toBe(KEY_ACTION.FORWARD);
    expect(keyAction(stroke("KeyK", "k", { isComposing: true }))).toBe(KEY_ACTION.IGNORE);
    expect(keyAction(stroke("", "Unidentified"))).toBe(KEY_ACTION.IGNORE);
  });

  it("keeps fractions of a wheel notch across events", () => {
    const wheel = new WheelAccumulator();
    expect(wheel.take(50, 0)).toBe(-60);
    expect(wheel.take(0.5, 0)).toBe(0);
    expect(wheel.take(0.5, 0)).toBe(-1);
    expect(wheel.take(-1, 0)).toBe(1);
  });
});
