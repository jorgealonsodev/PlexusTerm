// @vitest-environment jsdom
/**
 * Slice 13b (R10a–R10c): files dropped on an RDP pane, the pointer click plus Ctrl+V of R10b, the
 * transfer's progress with its Cancel, and the state that offers **Save copied files…** (R10c).
 * The backend commands are mocked; what the pane sends is read from its video socket.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { RdpTarget } from "../sessions/types";
import { RdpView } from "./RdpView";
import { RDP_DROP_EVENT, type RdpFilesState } from "./rdpFiles";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

/** The OS drag-and-drop callback the pane subscribed to (onDragDropEvent). */
const drops = vi.hoisted(() => ({
  listener: null as null | ((event: { payload: unknown }) => void),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (listener: (event: { payload: unknown }) => void) => {
      drops.listener = listener;
      return Promise.resolve(() => {
        drops.listener = null;
      });
    },
  }),
}));

const sockets = vi.hoisted(() => ({
  opened: [] as { sent: ArrayBuffer[]; onFrame: (message: ArrayBuffer) => void; closed: boolean }[],
}));
vi.mock("./frameTransport", () => ({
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

const target: RdpTarget = {
  type: "rdp",
  host: "desk.example",
  port: 3389,
  adminSession: false,
  resolution: "fit",
  scale: 100,
  mode: "embedded",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: true,
};

function fakeGl() {
  return new Proxy({ canvas: { width: 0, height: 0 }, getParameter: () => 16384 } as Record<string, unknown>, {
    get: (object, key: string) =>
      key in object ? object[key] : key.toUpperCase() === key ? 1 : () => (key.startsWith("get") ? true : {}),
  });
}

function sizeMessage(width: number, height: number): ArrayBuffer {
  const buffer = new ArrayBuffer(17);
  const view = new DataView(buffer);
  view.setUint8(0, 1);
  view.setUint16(13, width, true);
  view.setUint16(15, height, true);
  return buffer;
}

/** One input event of a batch: `[kind, flags, a, b, c]`. */
function inputEvents(sent: ArrayBuffer[]): number[][] {
  const events: number[][] = [];
  for (const message of sent) {
    const view = new DataView(message);
    if (view.getUint8(0) !== 1) continue;
    const count = view.getUint16(1, true);
    for (let i = 0; i < count; i += 1) {
      const at = 3 + i * 8;
      events.push([
        view.getUint8(at),
        view.getUint8(at + 1),
        view.getUint16(at + 2, true),
        view.getUint16(at + 4, true),
        view.getInt16(at + 6, true),
      ]);
    }
  }
  return events;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => fakeGl() as unknown as RenderingContext);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this instanceof HTMLCanvasElement) return new DOMRect(0, 0, 64, 32);
    return new DOMRect(0, 0, 800, 600);
  });
  vi.stubGlobal("requestAnimationFrame", (paint: () => void) => setTimeout(paint, 0));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(_callback: () => void) {}
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("devicePixelRatio", 1);
});

afterEach(() => {
  cleanup();
  sockets.opened.length = 0;
  drops.listener = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(invoke).mockReset();
});

const settle = () => act(() => vi.advanceTimersByTimeAsync(20));

/** Renders a connected pane showing a 64×32 desktop, with `rdp_files_state` answered by `state`. */
async function connected(state: RdpFilesState | null = null, overrides: Partial<RdpTarget> = {}) {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => {
    if (cmd === "rdp_connect") return { id: "rdp:pane-1", video: TICKET };
    if (cmd === "rdp_files_state") return state;
    return null;
  });
  const view = render(<RdpView target={{ ...target, ...overrides }} active tabKey="pane-1" />);
  await settle();
  const socket = sockets.opened[0];
  act(() => socket.onFrame(sizeMessage(64, 32)));
  await settle();
  return { socket, view };
}

describe("files dropped on the pane (R10b)", () => {
  it("offers them to the remote and, once accepted, clicks the drop point and pastes", async () => {
    const { socket } = await connected();
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "rdp_copy_files") return { files: 2, bytes: 8, acknowledged: true };
      return null;
    });
    expect(drops.listener).not.toBeNull();
    await act(async () => {
      drops.listener!({ payload: { type: "enter", paths: ["/tmp/a", "/tmp/b"], position: { x: 10, y: 6 } } });
    });
    expect(invoke).not.toHaveBeenCalledWith("rdp_copy_files", expect.anything());
    expect(screen.getByText("Drop to copy 2 files to the remote desktop")).toBeTruthy();
    await act(async () => {
      drops.listener!({ payload: { type: "drop", paths: ["/tmp/a", "/tmp/b"], position: { x: 10, y: 6 } } });
    });
    await settle();
    expect(invoke).toHaveBeenCalledWith("rdp_copy_files", { id: "rdp:pane-1", paths: ["/tmp/a", "/tmp/b"] });
    // The pointer moves to the drop point, clicks there, then Ctrl+V goes: the remote pastes.
    const events = inputEvents(socket.sent);
    expect(events).toEqual(
      expect.arrayContaining([
        [3, 0, 10, 6, 0],
        [4, 0, 10, 6, 0],
        [4, 1, 10, 6, 0],
        [1, 0, 0x1d, 0, 0],
        [1, 0, 0x2f, 0, 0],
        [1, 1, 0x2f, 0, 0],
        [1, 1, 0x1d, 0, 0],
      ]),
    );
  });

  it("pastes nothing when the remote did not take the file list, and says why", async () => {
    const { socket } = await connected();
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "rdp_copy_files") return { files: 1, bytes: 4, acknowledged: false };
      return null;
    });
    await act(async () => {
      drops.listener!({ payload: { type: "drop", paths: ["/tmp/a"], position: { x: 10, y: 6 } } });
    });
    await settle();
    expect(inputEvents(socket.sent)).toEqual([]);
    expect(screen.getByText(/did not take the files/i)).toBeTruthy();
  });

  it("refuses a drop when the session does not share its clipboard", async () => {
    await connected(null, { clipboard: false });
    await act(async () => {
      drops.listener!({ payload: { type: "enter", paths: ["/tmp/a"], position: { x: 10, y: 6 } } });
    });
    expect(screen.getByText("Clipboard sharing is off for this connection")).toBeTruthy();
    await act(async () => {
      drops.listener!({ payload: { type: "drop", paths: ["/tmp/a"], position: { x: 10, y: 6 } } });
    });
    await settle();
    expect(invoke).not.toHaveBeenCalledWith("rdp_copy_files", expect.anything());
  });

  it("takes the explorer's local paths and refuses an SFTP session's", async () => {
    const { socket } = await connected();
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "rdp_copy_files") return { files: 1, bytes: 4, acknowledged: true };
      return null;
    });
    const pane = screen.getByLabelText("Remote desktop desk.example");
    await act(async () => {
      pane.dispatchEvent(
        new CustomEvent(RDP_DROP_EVENT, {
          bubbles: true,
          detail: { origin: { kind: "sftp", sessionId: 3 }, paths: [{ path: "/srv/a", isDir: false }] },
        }),
      );
    });
    expect(screen.getByText("Only local files can be dropped on a remote desktop")).toBeTruthy();
    expect(invoke).not.toHaveBeenCalledWith("rdp_copy_files", expect.anything());
    await act(async () => {
      pane.dispatchEvent(
        new CustomEvent(RDP_DROP_EVENT, {
          bubbles: true,
          detail: { origin: { kind: "local" }, paths: [{ path: "/tmp/a", isDir: false }] },
        }),
      );
    });
    await settle();
    expect(invoke).toHaveBeenCalledWith("rdp_copy_files", { id: "rdp:pane-1", paths: ["/tmp/a"] });
    expect(inputEvents(socket.sent)).toEqual(expect.arrayContaining([[1, 0, 0x1d, 0, 0]]));
  });
});

describe("the transfer's progress (R10a–R10c)", () => {
  it("shows files and bytes with a Cancel button that asks the backend to stop", async () => {
    await connected({
      remoteFiles: false,
      transfer: {
        direction: "offer",
        files: 2,
        filesDone: 0,
        bytes: 2048,
        bytesDone: 1024,
        cancelled: false,
        failed: null,
      },
    });
    expect(screen.getByText(/Copying to the remote desktop: 0 of 2 files, 1.0 KB of 2.0 KB/)).toBeTruthy();
    vi.mocked(invoke).mockResolvedValue(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    expect(invoke).toHaveBeenCalledWith("rdp_files_cancel", { id: "rdp:pane-1" });
  });

  it("says a cancelled transfer was cancelled and stops offering Cancel", async () => {
    await connected({
      remoteFiles: false,
      transfer: {
        direction: "download",
        files: 1,
        filesDone: 0,
        bytes: 10,
        bytesDone: 4,
        cancelled: true,
        failed: null,
      },
    });
    expect(screen.getByText("The transfer was cancelled.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it("lets a cancelled or failed transfer be dismissed (L71)", async () => {
    const failed = {
      direction: "download",
      files: 1,
      filesDone: 0,
      bytes: 10,
      bytesDone: 0,
      cancelled: false,
      failed: "refused",
    };
    await connected({ remoteFiles: false, transfer: failed });
    expect(screen.getByText(/The transfer could not finish/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    });
    expect(screen.queryByText(/The transfer could not finish/)).toBeNull();
    // A later transfer is news again: the pane polls its session every second.
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "rdp_files_state" ? { remoteFiles: false, transfer: { ...failed, failed: "tooLarge" } } : null,
    );
    await act(() => vi.advanceTimersByTimeAsync(1100));
    expect(screen.getByText(/The transfer could not finish/)).toBeTruthy();
  });

  it("shows an identical failure again after the dismissed one was retried (S18)", async () => {
    const failed = {
      direction: "download",
      files: 1,
      filesDone: 0,
      bytes: 10,
      bytesDone: 0,
      cancelled: false,
      failed: "refused",
    };
    await connected({ remoteFiles: false, transfer: failed });
    expect(screen.getByText(/The transfer could not finish/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    });
    expect(screen.queryByText(/The transfer could not finish/)).toBeNull();
    // The user retries the same save: the pane polls the new, running transfer.
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "rdp_files_state"
        ? { remoteFiles: false, transfer: { ...failed, failed: null } }
        : null,
    );
    await act(() => vi.advanceTimersByTimeAsync(1100));
    expect(screen.getByText("Saving from the remote desktop: 0 of 1 files, 0 B of 10 B")).toBeTruthy();
    // It fails the same way again: that failure is news again, not swallowed by the dismissal.
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "rdp_files_state" ? { remoteFiles: false, transfer: failed } : null,
    );
    await act(() => vi.advanceTimersByTimeAsync(1100));
    expect(screen.getByText(/The transfer could not finish/)).toBeTruthy();
  });

  it("leaves a running transfer's toast alone: it has no Dismiss (L71)", async () => {
    await connected({
      remoteFiles: false,
      transfer: { direction: "offer", files: 2, filesDone: 0, bytes: 8, bytesDone: 0, cancelled: false, failed: null },
    });
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });
});

describe("the remote's copied files (R10c)", () => {
  it("reports to the tab that Save copied files… applies only while the remote offers files", async () => {
    const onFilesChange = vi.fn();
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "rdp_connect") return { id: "rdp:pane-1", video: TICKET };
      if (cmd === "rdp_files_state") return { remoteFiles: true };
      return null;
    });
    render(<RdpView target={target} active tabKey="pane-1" onFilesChange={onFilesChange} />);
    await settle();
    expect(onFilesChange).toHaveBeenCalledWith({ remoteFiles: true, transfer: null });
    // The remote's clipboard changes: the tab is told it no longer offers files.
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "rdp_connect") return { id: "rdp:pane-1", video: TICKET };
      if (cmd === "rdp_files_state") return { remoteFiles: false };
      return null;
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(onFilesChange).toHaveBeenLastCalledWith({ remoteFiles: false, transfer: null });
  });
});
