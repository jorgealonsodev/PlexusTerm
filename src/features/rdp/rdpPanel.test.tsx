// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionsPanel } from "../sessions/SessionsPanel";
import { emptyLibrary, libraryReducer, type SavedRdpSession } from "../sessions/library";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

afterEach(cleanup);

const desktop: SavedRdpSession = {
  kind: "rdp",
  id: "r1",
  name: "build box",
  folder: "",
  host: "10.0.0.7",
  port: 3389,
  username: "admin",
  domain: "CORP",
  adminSession: false,
  resolution: "fit",
  mode: "embedded",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: false,
};

function renderPanel() {
  const props = {
    library: libraryReducer(emptyLibrary, { type: "saveSession", session: desktop }),
    status: { state: "ready" as const },
    saveError: null,
    onOpen: vi.fn(),
    onNewSession: vi.fn(),
    onEdit: vi.fn(),
    onDelete: vi.fn(),
    onNewFolder: vi.fn(),
    onDeleteFolder: vi.fn(),
    onImport: vi.fn(),
    onDuplicate: vi.fn(),
    onMove: vi.fn(),
  };
  render(<SessionsPanel {...props} />);
  return props;
}

describe("saved RDP sessions in the sessions panel (R2)", () => {
  it("shows the remote desktop icon and its address, and opens it on double-click", () => {
    const props = renderPanel();
    const row = screen.getByTitle("rdp CORP\\admin@10.0.0.7:3389");
    expect(row.querySelector("svg.tree-row__icon")?.getAttribute("data-kind")).toBe("rdp");
    fireEvent.doubleClick(row);
    expect(props.onOpen).toHaveBeenCalledWith(desktop);
  });

  it("offers Edit like every other session, from its menu and its row (RDP slice 3)", () => {
    const props = renderPanel();
    fireEvent.contextMenu(screen.getByText("build box"), { clientX: 5, clientY: 5 });
    const items = screen.getAllByRole("menuitem").map((item) => item.textContent);
    expect(items).toEqual(["ConnectEnter", "Rename", "Edit…", "Duplicate", "Delete"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit…" }));
    expect(props.onEdit).toHaveBeenCalledWith(desktop);
    fireEvent.click(screen.getByTitle("Edit"));
    expect(props.onEdit).toHaveBeenCalledTimes(2);
    expect(props.onDelete).not.toHaveBeenCalled();
  });
});
