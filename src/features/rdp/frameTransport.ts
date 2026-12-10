/**
 * The video transport (`src-tauri/src/rdp/transport.rs`, PRD P1): the one place the tab's side of
 * it is chosen.
 *
 * Slice 9's spike measured the Tauri `Channel` against a per-session loopback WebSocket and the
 * WebSocket won (2.2–36× the throughput; see docs/rdp-prd.md §7 P1). `rdp_connect` returns a ticket,
 * `{ port, token }`; the pane opens `ws://127.0.0.1:<port>/<token>`, receives the desktop's frame
 * messages on it as `ArrayBuffer`s and sends its input and resize requests back
 * (`inputQueue.ts`), plus its frame acknowledgements and its visibility (`sessionControl.ts`). The
 * backend accepts one client per session, with this token and the app's own origin, and closes the
 * socket when the session ends.
 */
/** Where the session's socket listens (`Ticket` in transport.rs). */
export interface VideoTicket {
  port: number;
  /** 64 hex digits; never logged or shown. */
  token: string;
}

export interface VideoHandlers {
  /** One binary frame message (`frames.rs`). */
  onFrame(message: ArrayBuffer): void;
  /** The socket closed (the session ended, or the connection to it failed). */
  onClose?(): void;
}

/** The tab's end of the socket. */
export interface VideoLink {
  /**
   * Sends a message to the session; held while the socket opens, dropped once it is closing or
   * closed (it never reaches the session then).
   */
  send(message: ArrayBuffer): void;
  close(): void;
}

/**
 * `WebSocket.readyState` values, kept here so a socket made by `create` needs no global
 * `WebSocket` (R3-003).
 */
const CONNECTING = 0;
const OPEN = 1;

/** Messages held while the socket opens; more are dropped (the oldest input is the least useful). */
const MAX_WAITING = 256;

const TOKEN = /^[0-9a-f]{64}$/;

/** Whether `value` is a ticket as `rdp_connect` returns it. */
export function isVideoTicket(value: unknown): value is VideoTicket {
  if (typeof value !== "object" || value === null) return false;
  const { port, token } = value as Record<string, unknown>;
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port > 0 &&
    port <= 0xffff &&
    typeof token === "string" &&
    TOKEN.test(token)
  );
}

/**
 * Opens the session's socket; null when the ticket is malformed (nothing is opened) or there is no
 * WebSocket to open it with.
 */
export function openVideo(
  ticket: VideoTicket,
  handlers: VideoHandlers,
  create: (url: string) => WebSocket = (url) => new WebSocket(url),
): VideoLink | null {
  if (!isVideoTicket(ticket)) return null;
  let socket: WebSocket;
  try {
    socket = create(`ws://127.0.0.1:${ticket.port}/${ticket.token}`);
  } catch {
    return null;
  }
  socket.binaryType = "arraybuffer";
  let waiting: ArrayBuffer[] = [];
  let closed = false;
  socket.onopen = () => {
    for (const message of waiting) socket.send(message);
    waiting = [];
  };
  socket.onmessage = (event: MessageEvent) => {
    if (event.data instanceof ArrayBuffer) handlers.onFrame(event.data);
  };
  socket.onclose = () => {
    closed = true;
    waiting = [];
    handlers.onClose?.();
  };
  return {
    send(message) {
      if (closed) return;
      if (socket.readyState === OPEN) {
        socket.send(message);
        return;
      }
      // Closing or closed: nothing will ever carry it (the pane hears it through `onClose`).
      if (socket.readyState !== CONNECTING) return;
      if (waiting.length >= MAX_WAITING) waiting.shift();
      waiting.push(message);
    },
    close() {
      closed = true;
      waiting = [];
      socket.onclose = null;
      socket.close();
    },
  };
}
