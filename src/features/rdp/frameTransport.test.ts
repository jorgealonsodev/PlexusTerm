/**
 * The video transport (P1, slice 9): the session's loopback WebSocket, opened with the ticket
 * `rdp_connect` returns. Binary messages are frames for the painter; the tab's input goes back on
 * the same socket, waiting until it is open.
 */
import { describe, expect, it, vi } from "vitest";
import { isVideoTicket, openVideo, type VideoTicket } from "./frameTransport";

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

  it("never opens a socket for a malformed ticket (L55)", () => {
    FakeSocket.opened.length = 0;
    const bad: unknown[] = [
      null,
      undefined,
      "ws://127.0.0.1:1/x",
      { port: 1 },
      { token: TOKEN },
      { port: "4000", token: TOKEN },
      { port: -1, token: TOKEN },
      { port: 1, token: TOKEN.toUpperCase() },
      { port: 1, token: `${TOKEN}0` },
    ];
    for (const ticket of bad) {
      expect(isVideoTicket(ticket)).toBe(false);
      expect(openVideo(ticket as VideoTicket, { onFrame: () => {} }, create)).toBeNull();
    }
    expect(FakeSocket.opened).toEqual([]);
  });
});

describe("the video socket without a global WebSocket (R3-003)", () => {
  it("holds, sends and drops by the injected socket's own ready state", () => {
    vi.stubGlobal("WebSocket", undefined);
    try {
      FakeSocket.opened.length = 0;
      const link = openVideo({ port: 1, token: TOKEN }, { onFrame: () => {} }, create)!;
      const [socket] = FakeSocket.opened;
      const held = new ArrayBuffer(1);
      link.send(held);
      expect(socket.sent).toEqual([]);
      socket.open();
      const direct = new ArrayBuffer(2);
      link.send(direct);
      expect(socket.sent).toEqual([held, direct]);
      socket.readyState = 2;
      link.send(new ArrayBuffer(3));
      expect(socket.sent).toEqual([held, direct]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the video socket's send buffer (L55)", () => {
  it("drops the oldest held messages past 256, keeping the newest in order", () => {
    FakeSocket.opened.length = 0;
    const link = openVideo({ port: 1, token: TOKEN }, { onFrame: () => {} }, create)!;
    const [socket] = FakeSocket.opened;
    const messages = Array.from({ length: 258 }, (_, i) => new ArrayBuffer(i + 1));
    for (const message of messages) link.send(message);
    socket.open();
    expect(socket.sent).toHaveLength(256);
    expect(socket.sent[0]).toBe(messages[2]);
    expect(socket.sent[255]).toBe(messages[257]);
  });

  it("drops what is sent after the socket closed instead of holding it", () => {
    FakeSocket.opened.length = 0;
    const link = openVideo({ port: 1, token: TOKEN }, { onFrame: () => {} }, create)!;
    const [socket] = FakeSocket.opened;
    socket.readyState = 3;
    socket.onclose?.();
    link.send(new ArrayBuffer(1));
    link.send(new ArrayBuffer(2));
    // Even a socket that (wrongly) opened later gets nothing that was held.
    socket.open();
    expect(socket.sent).toEqual([]);
  });

  it("drops what is sent while the socket is closing", () => {
    FakeSocket.opened.length = 0;
    const link = openVideo({ port: 1, token: TOKEN }, { onFrame: () => {} }, create)!;
    const [socket] = FakeSocket.opened;
    socket.open();
    socket.readyState = 2;
    link.send(new ArrayBuffer(1));
    socket.readyState = 1;
    socket.onopen?.();
    expect(socket.sent).toEqual([]);
  });
});
