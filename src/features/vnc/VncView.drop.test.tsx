// @vitest-environment jsdom
/**
 * Files dropped on a VNC pane: VNC (RFB) has no file transfer, and PlexusTerm does not implement the
 * TightVNC/UltraVNC extensions for it (`docs/vnc-prd.md:46`), so the pane says so instead of staying
 * silent. The drop reaches the pane as RDP's does (`getCurrentWebview().onDragDropEvent`), sends
 * nothing to the session, closes nothing, and says nothing while files are only dragged over it.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { VncTarget } from "../sessions/types";
import { VncView } from "./VncView";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

/** The OS drag-and-drop callback the pane subscribed to (onDragDropEvent). */
const drops = vi.hoisted(() => ({
  listener: null as null | ((event: { payload: unknown }) => void),
  unlistened: 0,
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (listener: (event: { payload: unknown }) => void) => {
      drops.listener = listener;
      return Promise.resolve(() => {
        drops.listener = null;
        drops.unlistened += 1;
      });
    },
  }),
}));

/** Every video socket the pane opened, and what the pane sent on it. */
const sockets = vi.hoisted(() => ({
  opened: [] as { sent: ArrayBuffer[]; onFrame: (message: ArrayBuffer) => void; closed: boolean }[],
}));
vi.mock("../rdp/frameTransport", () => ({
  openVideo: (_ticket: unknown, handlers: { onFrame: (message: ArrayBuffer) => void }) => {
    const socket = { sent: [] as ArrayBuffer[], onFrame: handlers.onFrame, closed: false };
    sockets.opened.push(socket);
    return {
      send: (message: ArrayBuffer) => {
        if (!socket.closed) socket.sent.push(message);
      },
      close: () => {
        socket.closed = true;
      },
    };
  },
}));

const TICKET = { port: 41234, token: "ab".repeat(32) };

const target: VncTarget = {
  type: "vnc",
  host: "10.0.0.5",
  port: 5901,
  mode: "embedded",
  security: "auto",
  quality: "auto",
  viewOnly: false,
  sharedSession: true,
  clipboard: true,
  scaling: "fit",
};

/** The English base text of the notice (`src/i18n/en/vnc.ts`, `vnc.notice.fileDrop`). */
const NOTICE =
  "VNC cannot transfer files. Use SFTP or SCP over SSH to move files, or the shared clipboard for text and images.";

function sizeMessage(width: number, height: number): ArrayBuffer {
  const buffer = new ArrayBuffer(17);
  const view = new DataView(buffer);
  view.setUint8(0, 1);
  view.setUint16(13, width, true);
  view.setUint16(15, height, true);
  return buffer;
}

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => ({ putImageData: vi.fn() }) as unknown as RenderingContext,
  );
  vi.stubGlobal("devicePixelRatio", 1);
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "vnc_connect") return { id: "vnc:tab-1", video: TICKET };
    return null;
  });
});

afterEach(() => {
  cleanup();
  sockets.opened.length = 0;
  drops.listener = null;
  drops.unlistened = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(invoke).mockReset();
});

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

/** A connected pane whose desktop is 100×50, with the pane's and the canvas's boxes laid out. */
async function connected(overrides: Partial<VncTarget> = {}) {
  const view = render(<VncView target={{ ...target, ...overrides }} active tabKey="tab-1" />);
  await settle();
  act(() => sockets.opened[0].onFrame(sizeMessage(100, 50)));
  const canvas = screen.getByLabelText("VNC remote desktop") as HTMLCanvasElement;
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 50));
  const pane = view.container.querySelector(".vnc-pane") as HTMLElement;
  vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 50));
  return { view, canvas, pane };
}

/** One OS drag event as `onDragDropEvent` delivers it: the position is in device pixels. */
function drag(type: "enter" | "over" | "drop" | "leave", paths: string[], position = { x: 10, y: 10 }) {
  act(() => drops.listener?.({ payload: { type, paths, position } }));
}

describe("files dropped on a VNC pane", () => {
  it("says that VNC cannot transfer files, and sends nothing to the session", async () => {
    const { pane } = await connected();
    expect(drops.listener).not.toBeNull();
    const socket = sockets.opened[0];
    const sentBefore = socket.sent.length;
    const callsBefore = vi.mocked(invoke).mock.calls.length;

    drag("drop", ["/home/ana/report.pdf", "/home/ana/photo.png"]);

    expect(screen.getByText(NOTICE)).toBeTruthy();
    // No pointer, click or keyboard event: the session's socket gets no byte for the drop.
    expect(socket.sent).toHaveLength(sentBefore);
    // Nothing was closed, and the session was not altered: no backend command ran at all.
    expect(socket.closed).toBe(false);
    expect(vi.mocked(invoke).mock.calls.slice(callsBefore)).toEqual([]);
    expect(pane.getAttribute("data-vnc-state")).toBe("connected");
  });

  it("says nothing while files are only dragged over the desktop", async () => {
    await connected();
    drag("enter", ["/home/ana/report.pdf"]);
    drag("over", ["/home/ana/report.pdf"]);
    expect(screen.queryByText(NOTICE)).toBeNull();
    drag("leave", []);
    expect(screen.queryByText(NOTICE)).toBeNull();
  });

  it("says nothing for a drop that carries no files (text or a link)", async () => {
    await connected();
    const sentBefore = sockets.opened[0].sent.length;
    const callsBefore = vi.mocked(invoke).mock.calls.length;
    drag("drop", []);
    expect(screen.queryByText(NOTICE)).toBeNull();
    expect(sockets.opened[0].sent).toHaveLength(sentBefore);
    expect(vi.mocked(invoke).mock.calls.slice(callsBefore)).toEqual([]);
  });

  it("says nothing for a drop that lands outside the pane", async () => {
    await connected();
    drag("drop", ["/home/ana/report.pdf"], { x: 4000, y: 4000 });
    expect(screen.queryByText(NOTICE)).toBeNull();
  });

  it("says it in a view-only session too, and still sends nothing (R13)", async () => {
    const { pane } = await connected({ viewOnly: true });
    const socket = sockets.opened[0];
    const sentBefore = socket.sent.length;
    const callsBefore = vi.mocked(invoke).mock.calls.length;

    drag("drop", ["/home/ana/report.pdf"]);

    expect(screen.getByText(NOTICE)).toBeTruthy();
    expect(socket.sent).toHaveLength(sentBefore);
    expect(socket.closed).toBe(false);
    expect(vi.mocked(invoke).mock.calls.slice(callsBefore)).toEqual([]);
    expect(pane.getAttribute("data-vnc-state")).toBe("connected");
    expect(screen.getByText(/View only/)).toBeTruthy();
  });

  it("can be dismissed, and the session keeps running", async () => {
    const { pane } = await connected();
    drag("drop", ["/home/ana/report.pdf"]);
    fireEvent.click(screen.getAllByText("Dismiss")[0]);
    expect(screen.queryByText(NOTICE)).toBeNull();
    expect(pane.getAttribute("data-vnc-state")).toBe("connected");
    expect(sockets.opened[0].closed).toBe(false);
  });

  it("stops listening to OS drops when the pane is gone", async () => {
    const { view } = await connected();
    expect(drops.listener).not.toBeNull();
    view.unmount();
    await settle();
    expect(drops.listener).toBeNull();
    expect(drops.unlistened).toBe(1);
  });
});
