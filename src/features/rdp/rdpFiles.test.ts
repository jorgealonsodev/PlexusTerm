/**
 * Slice 13b (R10a–R10c): the file transfer commands, the progress the toast shows, and the pointer
 * click plus Ctrl+V a drop sends (`rdpFiles.ts`).
 */
import { describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  cancelFileTransfer,
  copyFilesToRemote,
  FILES_ERROR,
  filesErrorOf,
  filesErrorText,
  filesStateOf,
  formatBytes,
  pasteDroppedFiles,
  pasteKeys,
  rdpFilesState,
  sameFilesState,
  saveCopiedFiles,
  transferActive,
  transferFailureText,
  transferOf,
} from "./rdpFiles";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

describe("the file transfer commands (R10a–R10c)", () => {
  it("offers local paths, polls the state, saves into a folder and cancels", async () => {
    vi.mocked(invoke).mockResolvedValue({ files: 2, bytes: 8, acknowledged: true });
    await expect(copyFilesToRemote("rdp:t1", ["/tmp/a", "/tmp/b"])).resolves.toEqual({
      files: 2,
      bytes: 8,
      acknowledged: true,
    });
    expect(invoke).toHaveBeenCalledWith("rdp_copy_files", { id: "rdp:t1", paths: ["/tmp/a", "/tmp/b"] });
    vi.mocked(invoke).mockResolvedValue(undefined);
    await saveCopiedFiles("rdp:t1", "/tmp/out");
    expect(invoke).toHaveBeenCalledWith("rdp_save_files", { id: "rdp:t1", dir: "/tmp/out" });
    vi.mocked(invoke).mockResolvedValue(true);
    await expect(cancelFileTransfer("rdp:t1")).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith("rdp_files_cancel", { id: "rdp:t1" });
  });

  it("reads the state the pane polls, and treats an answer it cannot read as nothing to transfer", async () => {
    vi.mocked(invoke).mockResolvedValue({
      remoteFiles: true,
      transfer: { direction: "download", files: 3, filesDone: 1, bytes: 100, bytesDone: 40, cancelled: false },
    });
    await expect(rdpFilesState("rdp:t1")).resolves.toEqual({
      remoteFiles: true,
      transfer: { direction: "download", files: 3, filesDone: 1, bytes: 100, bytesDone: 40, cancelled: false, failed: null },
    });
    expect(invoke).toHaveBeenCalledWith("rdp_files_state", { id: "rdp:t1" });
    expect(filesStateOf(null)).toEqual({ remoteFiles: false, transfer: null });
    expect(filesStateOf({ remoteFiles: "yes" })).toEqual({ remoteFiles: false, transfer: null });
    expect(transferOf({ direction: "offer" })).toEqual({
      direction: "offer",
      files: 0,
      filesDone: 0,
      bytes: 0,
      bytesDone: 0,
      cancelled: false,
      failed: null,
    });
    expect(transferOf({ files: 1 })).toBeNull();
    // Negative or non-finite numbers are not progress.
    expect(transferOf({ direction: "offer", files: -2, bytes: Number.NaN })?.files).toBe(0);
  });
});

describe("the transfer's progress (R10a: files, bytes and Cancel)", () => {
  it("keeps the toast while there is something to move, and after a cancel or a failure", () => {
    const transfer = {
      direction: "offer",
      files: 2,
      filesDone: 0,
      bytes: 8,
      bytesDone: 0,
      cancelled: false,
      failed: null,
    };
    expect(transferActive(transfer)).toBe(true);
    expect(transferActive({ ...transfer, files: 0, bytes: 0 })).toBe(false);
    expect(transferActive({ ...transfer, cancelled: true })).toBe(true);
    expect(transferActive({ ...transfer, failed: "too-large" })).toBe(true);
    expect(transferActive(null)).toBe(false);
  });

  it("treats two polls that say the same as equal, so the pane does not render every second", () => {
    const state = {
      remoteFiles: true,
      transfer: {
        direction: "offer",
        files: 1,
        filesDone: 0,
        bytes: 4,
        bytesDone: 2,
        cancelled: false,
        failed: null,
      },
    };
    expect(sameFilesState(null, { remoteFiles: false })).toBe(false);
    expect(sameFilesState({ remoteFiles: true, transfer: null }, state)).toBe(false);
    expect(sameFilesState(state, { ...state, transfer: { ...state.transfer } })).toBe(true);
    expect(sameFilesState(state, { ...state, transfer: { ...state.transfer, bytesDone: 3 } })).toBe(false);
    expect(sameFilesState(state, { ...state, remoteFiles: false })).toBe(false);
  });

  it("shows bytes in the unit a person reads", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(999)).toBe("999 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe("3.0 GB");
  });
});

describe("the file errors", () => {
  it("translates every kind, and an unknown one never shows a raw string", () => {
    expect(filesErrorOf({ kind: "name" })).toBe("name");
    expect(filesErrorOf("name")).toBeNull();
    expect(filesErrorOf({})).toBeNull();
    expect(filesErrorText({ kind: FILES_ERROR.TOO_LARGE })).toMatch(/larger/i);
    expect(filesErrorText({ kind: FILES_ERROR.NOT_LOCAL })).toMatch(/local/i);
    expect(filesErrorText({ kind: "something-new" })).toMatch(/file transfer failed/i);
    expect(transferFailureText("name")).toMatch(/name/i);
    expect(transferFailureText(null)).toMatch(/file transfer failed/i);
  });
});

describe("the drop's paste (R10b)", () => {
  it("presses and releases Ctrl+V in that order", () => {
    const keys = pasteKeys();
    expect(keys.map((key) => key.code)).toEqual([0x1d, 0x2f]);
  });

  it("moves the pointer to the drop point, clicks there, then pastes", () => {
    const target = { move: vi.fn(), button: vi.fn(), press: vi.fn() };
    pasteDroppedFiles(target, { x: 120, y: 40 });
    expect(target.move).toHaveBeenCalledWith(120, 40);
    expect(target.button.mock.calls).toEqual([
      [0, 120, 40, false],
      [0, 120, 40, true],
    ]);
    expect(target.press.mock.calls).toEqual([
      [0x1d, false, false],
      [0x2f, false, false],
      [0x2f, false, true],
      [0x1d, false, true],
    ]);
    // The move and the click come before the chord.
    expect(target.move.mock.invocationCallOrder[0]).toBeLessThan(target.press.mock.invocationCallOrder[0]);
  });

  it("only pastes when there is no point, and only pastes when the click is off", () => {
    const noPoint = { move: vi.fn(), button: vi.fn(), press: vi.fn() };
    pasteDroppedFiles(noPoint, null);
    expect(noPoint.move).not.toHaveBeenCalled();
    expect(noPoint.button).not.toHaveBeenCalled();
    expect(noPoint.press).toHaveBeenCalledTimes(4);
    const noClick = { move: vi.fn(), button: vi.fn(), press: vi.fn() };
    pasteDroppedFiles(noClick, { x: 1, y: 2 }, false);
    expect(noClick.button).not.toHaveBeenCalled();
    expect(noClick.press).toHaveBeenCalledTimes(4);
  });
});
