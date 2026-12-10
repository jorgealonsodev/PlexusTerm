/**
 * R3b, R9: the tab menu and the palette reach a live RDP pane's keyboard (Send Ctrl+Alt+Del,
 * Release keyboard) through its session id.
 */
import { describe, expect, it, vi } from "vitest";
import { rdpKeyboardCaptured, registerRdpPane, releaseRdpKeyboard, sendRdpCtrlAltDel } from "./rdpControls";

describe("the RDP pane controls", () => {
  it("reaches the registered pane, and nothing once it is gone", () => {
    const pane = { sendCtrlAltDel: vi.fn(), releaseKeyboard: vi.fn(), captured: () => true };
    const unregister = registerRdpPane("rdp:a", pane);
    expect(sendRdpCtrlAltDel("rdp:a")).toBe(true);
    expect(pane.sendCtrlAltDel).toHaveBeenCalledTimes(1);
    expect(rdpKeyboardCaptured("rdp:a")).toBe(true);
    expect(releaseRdpKeyboard("rdp:a")).toBe(true);
    expect(pane.releaseKeyboard).toHaveBeenCalledTimes(1);
    expect(sendRdpCtrlAltDel("rdp:b")).toBe(false);
    expect(rdpKeyboardCaptured("rdp:b")).toBe(false);
    unregister();
    expect(sendRdpCtrlAltDel("rdp:a")).toBe(false);
    expect(rdpKeyboardCaptured("rdp:a")).toBe(false);
  });

  it("keeps a newer pane registered when an older one with the same id unregisters", () => {
    const older = { sendCtrlAltDel: vi.fn(), releaseKeyboard: vi.fn(), captured: () => false };
    const newer = { sendCtrlAltDel: vi.fn(), releaseKeyboard: vi.fn(), captured: () => false };
    const dropOlder = registerRdpPane("rdp:a", older);
    const dropNewer = registerRdpPane("rdp:a", newer);
    dropOlder();
    expect(sendRdpCtrlAltDel("rdp:a")).toBe(true);
    expect(newer.sendCtrlAltDel).toHaveBeenCalledTimes(1);
    dropNewer();
  });
});
