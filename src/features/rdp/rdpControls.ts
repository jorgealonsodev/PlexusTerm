/**
 * How the tab menu and the command palette reach a live RDP pane's keyboard (R3b, R9): each pane
 * registers its controls under its session id (`rdpSessionId`) while it is mounted.
 */

export interface RdpPaneControls {
  /**
   * Sends Ctrl+Alt+Del to the remote (the local OS keeps the real chord); false when nothing was
   * sent because the pane has no open session socket.
   */
  sendCtrlAltDel(): boolean;
}

const panes = new Map<string, RdpPaneControls>();

/** Registers a pane's controls; the returned function removes them (only if still its own). */
export function registerRdpPane(id: string, controls: RdpPaneControls): () => void {
  panes.set(id, controls);
  return () => {
    if (panes.get(id) === controls) panes.delete(id);
  };
}

/** Sends Ctrl+Alt+Del to the pane of `id`; false when there is none, or it sent nothing. */
export function sendRdpCtrlAltDel(id: string): boolean {
  return panes.get(id)?.sendCtrlAltDel() ?? false;
}
