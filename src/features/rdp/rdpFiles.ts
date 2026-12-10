/**
 * Files on the shared clipboard (PRD slice 13b, R10a–R10c): the backend commands, the drag-and-drop
 * paste of R10b and the progress the pane shows.
 *
 * ```text
 * rdp_copy_files { id, paths } -> { files, bytes, acknowledged }
 * rdp_files_state { id }       -> { remoteFiles, transfer? }
 * rdp_files_cancel { id }      -> boolean
 * rdp_save_files { id, dir }   -> void
 * ```
 *
 * The session serves only the paths offered here, from disk, in chunks (R10a), and downloads the
 * remote's files only when `rdp_save_files` is called (R10c). Nothing here logs a path, a name or
 * a byte of content.
 */
import { invoke } from "@tauri-apps/api/core";
import { t } from "../../i18n/i18n";
import { MOUSE_BUTTON, type InputQueue } from "./inputQueue";
import { scancodeOf, type Scancode } from "./scancodes";

/** The direction of a transfer: local files offered to the remote, or remote files saved locally. */
export const FILE_DIRECTION = { OFFER: "offer", DOWNLOAD: "download" } as const;
export type FileDirection = (typeof FILE_DIRECTION)[keyof typeof FILE_DIRECTION];

/** How the tab asks for the transfer's state, and how often. */
export const FILES_POLL_MS = 1000;

/** The error kinds `rdp_copy_files`, `rdp_save_files` and the transfer's own state report. */
export const FILES_ERROR = {
  NOT_CONNECTED: "notConnected",
  BUSY: "busy",
  NOT_LOCAL: "notLocal",
  MISSING: "missing",
  UNREADABLE: "unreadable",
  TOO_MANY: "tooMany",
  TOO_LARGE: "tooLarge",
  NAME: "name",
  REFUSED: "refused",
} as const;

/** A transfer's progress (R10a: files, bytes and Cancel; R10c the same the other way). */
export interface RdpFilesTransfer {
  direction: string;
  files: number;
  filesDone: number;
  bytes: number;
  bytesDone: number;
  cancelled: boolean;
  failed?: string | null;
}

/** What the pane polls: whether the remote's clipboard holds files, and the transfer's progress. */
export interface RdpFilesState {
  remoteFiles: boolean;
  transfer?: RdpFilesTransfer | null;
}

/** What `rdp_copy_files` reports: how much was offered, and whether the remote took the file list. */
export interface FilesCopied {
  files: number;
  bytes: number;
  acknowledged: boolean;
}

const EMPTY: RdpFilesState = { remoteFiles: false, transfer: null };

const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;

/** A transfer the backend reported, or null when it reported something else. */
export function transferOf(value: unknown): RdpFilesTransfer | null {
  if (typeof value !== "object" || value === null) return null;
  const { direction, files, filesDone, bytes, bytesDone, cancelled, failed } = value as Record<string, unknown>;
  if (typeof direction !== "string") return null;
  return {
    direction,
    files: count(files),
    filesDone: count(filesDone),
    bytes: count(bytes),
    bytesDone: count(bytesDone),
    cancelled: cancelled === true,
    failed: typeof failed === "string" ? failed : null,
  };
}

/** The state the pane polls, normalized (an answer it cannot read is "nothing to transfer"). */
export function filesStateOf(value: unknown): RdpFilesState {
  if (typeof value !== "object" || value === null) return EMPTY;
  const { remoteFiles, transfer } = value as Record<string, unknown>;
  return { remoteFiles: remoteFiles === true, transfer: transferOf(transfer) };
}

/** Whether two polled states say the same (a new object every second must not re-render). */
export function sameFilesState(a: RdpFilesState | null, b: RdpFilesState): boolean {
  if (a === b) return true;
  if (!a || a.remoteFiles !== b.remoteFiles) return false;
  const first = a.transfer ?? null;
  const second = b.transfer ?? null;
  if (first === second) return true;
  if (!first || !second) return false;
  return (
    first.direction === second.direction &&
    first.files === second.files &&
    first.filesDone === second.filesDone &&
    first.bytes === second.bytes &&
    first.bytesDone === second.bytesDone &&
    first.cancelled === second.cancelled &&
    (first.failed ?? null) === (second.failed ?? null)
  );
}

/** Whether a transfer still needs its progress shown (a finished one closes the toast). */
export function transferActive(transfer: RdpFilesTransfer | null | undefined): boolean {
  if (!transfer) return false;
  if (transfer.cancelled || transfer.failed) return true;
  return transfer.filesDone < transfer.files || transfer.bytesDone < transfer.bytes;
}

/** The backend error kind in `err`, or null when it is not one. */
export function filesErrorOf(err: unknown): string | null {
  if (typeof err !== "object" || err === null) return null;
  const kind = (err as { kind?: unknown }).kind;
  return typeof kind === "string" ? kind : null;
}

/** The translated text of a file error; an unknown kind gets the generic one. */
export function filesErrorText(err: unknown): string {
  const kind = filesErrorOf(err);
  switch (kind) {
    case FILES_ERROR.NOT_CONNECTED:
      return t("rdp.files.error.notConnected");
    case FILES_ERROR.BUSY:
      return t("rdp.files.error.busy");
    case FILES_ERROR.NOT_LOCAL:
      return t("rdp.files.error.notLocal");
    case FILES_ERROR.MISSING:
      return t("rdp.files.error.missing");
    case FILES_ERROR.UNREADABLE:
      return t("rdp.files.error.unreadable");
    case FILES_ERROR.TOO_MANY:
      return t("rdp.files.error.tooMany");
    case FILES_ERROR.TOO_LARGE:
      return t("rdp.files.error.tooLarge");
    case FILES_ERROR.NAME:
      return t("rdp.files.error.name");
    case FILES_ERROR.REFUSED:
      return t("rdp.files.error.refused");
    default:
      return t("rdp.files.error.generic");
  }
}

/** The translated reason a transfer stopped (`failed` in the state). */
export function transferFailureText(kind: string | null | undefined): string {
  return filesErrorText(kind ? { kind } : null);
}

/**
 * The event a drop delivered by the app's own drag (`pathDrag.ts`, the explorer's rows) dispatches on
 * the RDP pane that received it: its detail is the `PathDrag`, and the pointer's drop point is the
 * one the pane recorded from the release (`RdpView.tsx`).
 */
export const RDP_DROP_EVENT = "plexusterm:rdp-drop";

/** A byte count as the toast shows it: whole bytes, then one decimal in KB, MB and GB. */
export function formatBytes(bytes: number): string {
  const value = count(bytes);
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(1)} ${units[unit]}`;
}

/** R10a: offers local files and folders to the remote's clipboard. */
export function copyFilesToRemote(id: string, paths: string[]): Promise<FilesCopied> {
  return invoke<FilesCopied>("rdp_copy_files", { id, paths });
}

/** R10c: saves what the remote's clipboard offers into `dir` (an explicit user action only). */
export function saveCopiedFiles(id: string, dir: string): Promise<void> {
  return invoke<void>("rdp_save_files", { id, dir });
}

/** R10a–R10c: the transfer's state and whether the remote's clipboard holds files. */
export async function rdpFilesState(id: string): Promise<RdpFilesState> {
  return filesStateOf(await invoke<unknown>("rdp_files_state", { id }));
}

/** R10a–R10c: cancels the running transfer, at the toast's Cancel button. */
export function cancelFileTransfer(id: string): Promise<boolean> {
  return invoke<boolean>("rdp_files_cancel", { id });
}

/** What {@link pasteDroppedFiles} sends through. */
export type PasteTarget = Pick<InputQueue, "move" | "button" | "press">;

/** The keys of R10b's paste: Ctrl+V, pressed and released in that order. */
export function pasteKeys(): Scancode[] {
  const ctrl = scancodeOf("ControlLeft");
  const v = scancodeOf("KeyV");
  return ctrl && v ? [ctrl, v] : [];
}

/**
 * R10b: places the dropped files in the remote window under the pointer. The pointer is moved to
 * `point` and clicked there (so an Explorer window or the desktop under the cursor takes the focus),
 * then Ctrl+V is pressed: the remote pastes the file list this side just offered.
 */
export function pasteDroppedFiles(target: PasteTarget, point: { x: number; y: number } | null, click = true): void {
  if (click && point) {
    target.move(point.x, point.y);
    target.button(MOUSE_BUTTON.LEFT, point.x, point.y, false);
    target.button(MOUSE_BUTTON.LEFT, point.x, point.y, true);
  }
  const [ctrl, v] = pasteKeys();
  if (!ctrl || !v) return;
  target.press(ctrl.code, ctrl.extended, false);
  target.press(v.code, v.extended, false);
  target.press(v.code, v.extended, true);
  target.press(ctrl.code, ctrl.extended, true);
}
