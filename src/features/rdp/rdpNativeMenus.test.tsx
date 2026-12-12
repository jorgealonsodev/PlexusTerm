// @vitest-environment jsdom
/**
 * "Open in native client" in the session menu and the tab menu of an RDP tab, disabled with the R16
 * message when no client is found; the Embedded | Native client choice of the RDP form (R15); the
 * edit dialog opened with a message (a launch that needs a user name).
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionsPanel } from "../sessions/SessionsPanel";
import { SessionEditDialog } from "../sessions/SessionEditDialog";
import { emptyLibrary, libraryReducer, type LibrarySession, type SavedRdpSession } from "../sessions/library";
import { leaf } from "../panes/paneLayout";
import type { Tab } from "../tabs/tabs";
import { TabBar } from "../tabs/TabBar";
import type { RdpTarget } from "../sessions/types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

afterEach(cleanup);

const NO_CLIENT = "No RDP client found. Install FreeRDP 3 (xfreerdp3) or set a client in Settings → Connections.";
const OPEN_NATIVE = "Open in native client";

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
const ssh = {
  id: "s1",
  name: "web",
  folder: "",
  host: "web",
  port: 22,
  username: "root",
  auth: { method: "agent" as const },
};

function renderPanel(nativeClientMissing: boolean) {
  let library = libraryReducer(emptyLibrary, { type: "saveSession", session: desktop });
  library = libraryReducer(library, { type: "saveSession", session: ssh as LibrarySession });
  const props = {
    library,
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
    onOpenNative: vi.fn(),
    nativeClientMissing,
  };
  render(<SessionsPanel {...props} />);
  return props;
}

describe("Open in native client in the session menu (R15)", () => {
  it("follows Connect for an RDP session and opens it in the native client", () => {
    const props = renderPanel(false);
    fireEvent.contextMenu(screen.getByText("build box"), { clientX: 5, clientY: 5 });
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "ConnectEnter",
      OPEN_NATIVE,
      "Rename",
      "Edit…",
      "Duplicate",
      "Delete",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: OPEN_NATIVE }));
    expect(props.onOpenNative).toHaveBeenCalledWith(desktop);
    expect(props.onOpen).not.toHaveBeenCalled();
  });

  it("is greyed out with the R16 message when no client is found", () => {
    const props = renderPanel(true);
    fireEvent.contextMenu(screen.getByText("build box"), { clientX: 5, clientY: 5 });
    const item = screen.getByRole("menuitem", { name: OPEN_NATIVE }) as HTMLButtonElement;
    expect(item.disabled).toBe(true);
    expect(item.title).toBe(NO_CLIENT);
    fireEvent.click(item);
    expect(props.onOpenNative).not.toHaveBeenCalled();
  });

  it("is not offered for other sessions (the SSH menu keeps its items)", () => {
    renderPanel(false);
    fireEvent.contextMenu(screen.getByText("web"), { clientX: 5, clientY: 5 });
    expect(screen.queryByRole("menuitem", { name: OPEN_NATIVE })).toBeNull();
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "ConnectEnter",
      "Copy SSH command",
      "Rename",
      "Edit…",
      "Duplicate",
      "Delete",
    ]);
  });
});

const rdp: RdpTarget = { ...desktop, type: "rdp", scale: 100 } as RdpTarget;
delete (rdp as Partial<SavedRdpSession>).kind;
const rdpTab: Tab = { key: "t1", title: "rdp CORP\\admin@10.0.0.7", target: rdp, layout: leaf("p1"), focusedPane: "p1", chats: {}, viewers: {}, savedId: "r1" };
const localTab: Tab = { key: "t2", title: "two", target: { type: "local" }, layout: leaf("p2"), focusedPane: "p2", chats: {}, viewers: {} };

function renderBar(nativeClientMissing: boolean) {
  const onOpenNative = vi.fn();
  render(
    <TabBar
      tabs={[rdpTab, localTab]}
      activeKey="t1"
      onActivate={() => {}}
      onNew={() => {}}
      onClose={() => {}}
      onOpenNative={onOpenNative}
      nativeClientMissing={nativeClientMissing}
    />,
  );
  return onOpenNative;
}

describe("Save copied files… in the tab menu of an RDP tab (R10c)", () => {
  const SAVE = "Save copied files…";

  function renderSaveMenu(files: ReadonlyMap<string, boolean>) {
    const onRdpSaveFiles = vi.fn();
    render(
      <TabBar
        tabs={[rdpTab, localTab]}
        activeKey="t1"
        onActivate={() => {}}
        onNew={() => {}}
        onClose={() => {}}
        rdpStatus={new Map([["t1", { state: "connected" as const }]])}
        rdpFiles={files}
        onRdpSaveFiles={onRdpSaveFiles}
      />,
    );
    return onRdpSaveFiles;
  }

  it("saves the remote's copied files when its clipboard holds them", () => {
    const onRdpSaveFiles = renderSaveMenu(new Map([["t1", true]]));
    fireEvent.contextMenu(screen.getByTitle("rdp CORP\\admin@10.0.0.7"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: SAVE }));
    expect(onRdpSaveFiles).toHaveBeenCalledWith("t1");
  });

  it("is not offered while the remote's clipboard holds no files", () => {
    renderSaveMenu(new Map([["t1", false]]));
    fireEvent.contextMenu(screen.getByTitle("rdp CORP\\admin@10.0.0.7"), { clientX: 5, clientY: 5 });
    expect(screen.queryByRole("menuitem", { name: SAVE })).toBeNull();
  });
});

describe("Open in native client in the tab menu of an RDP tab (R15)", () => {
  it("opens the tab's desktop in the native client", () => {
    const onOpenNative = renderBar(false);
    fireEvent.contextMenu(screen.getByTitle("rdp CORP\\admin@10.0.0.7"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: OPEN_NATIVE }));
    expect(onOpenNative).toHaveBeenCalledWith("t1");
  });

  it("is greyed out with the R16 message when no client is found", () => {
    const onOpenNative = renderBar(true);
    fireEvent.contextMenu(screen.getByTitle("rdp CORP\\admin@10.0.0.7"), { clientX: 5, clientY: 5 });
    const item = screen.getByRole("menuitem", { name: OPEN_NATIVE }) as HTMLButtonElement;
    expect(item.disabled).toBe(true);
    expect(item.title).toBe(NO_CLIENT);
    fireEvent.click(item);
    expect(onOpenNative).not.toHaveBeenCalled();
  });

  it("is not offered on a terminal tab", () => {
    renderBar(false);
    fireEvent.contextMenu(screen.getByTitle("two"), { clientX: 5, clientY: 5 });
    expect(screen.queryByRole("menuitem", { name: OPEN_NATIVE })).toBeNull();
  });
});

describe("the RDP form's connection mode: Embedded | Native client (R15)", () => {
  it("shows the saved mode and saves the one chosen, keeping every other field", () => {
    const onSave = vi.fn();
    render(<SessionEditDialog session={desktop} isNew={false} folders={[]} onSave={onSave} onCancel={() => {}} />);
    const mode = screen.getByLabelText("Open in") as HTMLSelectElement;
    expect(mode.value).toBe("embedded");
    expect(Array.from(mode.options).map((o) => [o.value, o.textContent])).toEqual([
      ["embedded", "A PlexusTerm tab"],
      ["native", "The native RDP client"],
    ]);
    fireEvent.change(mode, { target: { value: "native" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(onSave).toHaveBeenCalledWith({ ...desktop, mode: "native" });
  });

  it("opens with a message when asked (a launch that needs a user name)", () => {
    render(
      <SessionEditDialog
        session={desktop}
        isNew={false}
        folders={[]}
        notice="FreeRDP cannot ask for the user name: set one here, then open the session again."
        onSave={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(screen.getByRole("status").textContent).toBe(
      "FreeRDP cannot ask for the user name: set one here, then open the session again.",
    );
  });
});
