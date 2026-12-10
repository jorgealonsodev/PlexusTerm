/**
 * The Path A Worker (PRD P2, slice 11): its whole entry point. It owns the pane's
 * `OffscreenCanvas` and the compositor, so decoding and compositing never block the main thread,
 * which only forwards the session's messages (`pathARenderer.ts`).
 */
import { createVideoWorker } from "./workerHost";

/** The Worker's own scope, without pulling the WebWorker types into a DOM project. */
const scope = globalThis as unknown as {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
};

const host = createVideoWorker((message) => {
  // The compositor's replies are tiny control messages: sizes, presentations, errors.
  scope.postMessage(message);
});

scope.onmessage = (event) => {
  host.onMessage(event.data);
};
