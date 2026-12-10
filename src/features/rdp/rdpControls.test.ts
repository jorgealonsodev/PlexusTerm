/**
 * R3b, R9: the tab menu and the palette reach a live RDP pane's keyboard (Send Ctrl+Alt+Del)
 * through its session id, and learn when nothing was sent (L55).
 */
import { describe, expect, it, vi } from "vitest";
import { registerRdpPane, sendRdpCtrlAltDel } from "./rdpControls";

describe("the RDP pane controls", () => {
  it("reaches the registered pane, and nothing once it is gone", () => {
    const pane = { sendCtrlAltDel: vi.fn(() => true) };
    const unregister = registerRdpPane("rdp:a", pane);
    expect(sendRdpCtrlAltDel("rdp:a")).toBe(true);
    expect(pane.sendCtrlAltDel).toHaveBeenCalledTimes(1);
    expect(sendRdpCtrlAltDel("rdp:b")).toBe(false);
    unregister();
    expect(sendRdpCtrlAltDel("rdp:a")).toBe(false);
  });

  it("is false when the pane sent nothing (no socket)", () => {
    const pane = { sendCtrlAltDel: vi.fn(() => false) };
    const unregister = registerRdpPane("rdp:a", pane);
    expect(sendRdpCtrlAltDel("rdp:a")).toBe(false);
    expect(pane.sendCtrlAltDel).toHaveBeenCalledTimes(1);
    unregister();
  });

  it("keeps a newer pane registered when an older one with the same id unregisters", () => {
    const older = { sendCtrlAltDel: vi.fn(() => true) };
    const newer = { sendCtrlAltDel: vi.fn(() => true) };
    const dropOlder = registerRdpPane("rdp:a", older);
    const dropNewer = registerRdpPane("rdp:a", newer);
    dropOlder();
    expect(sendRdpCtrlAltDel("rdp:a")).toBe(true);
    expect(newer.sendCtrlAltDel).toHaveBeenCalledTimes(1);
    dropNewer();
  });
});
