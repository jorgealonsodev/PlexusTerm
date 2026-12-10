/**
 * The video transport (P1, slice 9): the session's loopback WebSocket, opened with the ticket
 * `rdp_connect` returns. Binary messages are frames for the painter; the tab's input goes back on
 * the same socket, waiting until it is open.
 */
import { describe, expect, it, vi } from "vitest";
import { openVideo, type VideoTicket } from "./frameTransport";

const TOKEN = "ab".repeat(32);

class FakeSocket {
  static opened: FakeSocket[] = [];
  readyState = 0;
  binaryType = "blob";
  sent: unknown[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.opened.push(this);
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}

const create = (url: string) => new FakeSocket(url) as unknown as WebSocket;

describe("the video socket", () => {
  it("connects to the session's loopback port with its token and hands binary messages to the painter", () => {
    FakeSocket.opened.length = 0;
    const onFrame = vi.fn();
    const link = openVideo({ port: 41234, token: TOKEN }, { onFrame }, create);
    expect(link).not.toBeNull();
    const [socket] = FakeSocket.opened;
    expect(socket.url).toBe(`ws://127.0.0.1:41234/${TOKEN}`);
    expect(socket.binaryType).toBe("arraybuffer");
    const frame = new ArrayBuffer(13);
    socket.onmessage?.({ data: frame });
    socket.onmessage?.({ data: "text" });
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(onFrame).toHaveBeenCalledWith(frame);
  });

  it("holds the tab's messages until the socket is open, then sends them in order", () => {
    FakeSocket.opened.length = 0;
    const link = openVideo({ port: 1, token: TOKEN }, { onFrame: () => {} }, create)!;
    const [socket] = FakeSocket.opened;
    const first = new ArrayBuffer(1);
    const second = new ArrayBuffer(2);
    link.send(first);
    link.send(second);
    expect(socket.sent).toEqual([]);
    socket.open();
    expect(socket.sent).toEqual([first, second]);
    const third = new ArrayBuffer(3);
    link.send(third);
    expect(socket.sent).toEqual([first, second, third]);
  });

  it("closes the socket, and tells the pane when the session's socket closed", () => {
    FakeSocket.opened.length = 0;
    const onClose = vi.fn();
    const link = openVideo({ port: 1, token: TOKEN }, { onFrame: () => {}, onClose }, create)!;
    const [socket] = FakeSocket.opened;
    socket.onclose?.();
    expect(onClose).toHaveBeenCalledTimes(1);
    link.close();
    expect(socket.closed).toBe(true);
    link.send(new ArrayBuffer(1));
    expect(socket.sent).toEqual([]);
  });

  it("refuses a ticket that is not a loopback port and a 256-bit token", () => {
    const bad: VideoTicket[] = [
      { port: 0, token: TOKEN },
      { port: 70000, token: TOKEN },
      { port: 1.5, token: TOKEN },
      { port: 1, token: "short" },
      { port: 1, token: `${TOKEN.slice(1)}/` },
    ];
    for (const ticket of bad) expect(openVideo(ticket, { onFrame: () => {} }, create)).toBeNull();
  });
});
