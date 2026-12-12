// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { emptyLibrary, libraryReducer, type LibrarySession, type SavedSession } from "./library";
import { SessionsPanel } from "./SessionsPanel";
import { PlatformContext } from "../platform/usePlatform";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const clipboard = vi.hoisted(() => ({ writeText: vi.fn(async () => {}) }));
vi.mock("../terminal/clipboard", () => clipboard);

const web: SavedSession = {
  id: "1",
  name: "web",
  folder: "Prod",
  host: "10.0.0.1",
  port: 22,
  username: "u",
  auth: { method: "agent" },
};
const library = libraryReducer(emptyLibrary, { type: "saveSession", session: web });

/** The panel and a way to render it again with new props (the library after a change). */
function renderControlled(overrides: Partial<Parameters<typeof SessionsPanel>[0]> = {}) {
  const props = {
    library,
    status: { state: "ready" as const },
    saveError: null,
    onOpen: vi.fn(),
    onNewSession: vi.fn(),
    onEdit: vi.fn(),
    onDelete: vi.fn(),
    onNewFolder: vi.fn(),
    onRenameFolder: vi.fn(),
    onRenameSession: vi.fn(),
    onDeleteFolder: vi.fn(),
    onImport: vi.fn(),
    onDuplicate: vi.fn(),
    onMove: vi.fn(),
    ...overrides,
  };
  const view = render(<SessionsPanel {...props} />);
  return { props, rerender: (next: Parameters<typeof SessionsPanel>[0]) => view.rerender(<SessionsPanel {...next} />) };
}

function renderPanel(overrides: Partial<Parameters<typeof SessionsPanel>[0]> = {}) {
  const props = {
    library,
    status: { state: "ready" as const },
    saveError: null,
    onOpen: vi.fn(),
    onNewSession: vi.fn(),
    onEdit: vi.fn(),
    onDelete: vi.fn(),
    onNewFolder: vi.fn(),
    onRenameFolder: vi.fn(),
    onRenameSession: vi.fn(),
    onDeleteFolder: vi.fn(),
    onImport: vi.fn(),
    onDuplicate: vi.fn(),
    onMove: vi.fn(),
    ...overrides,
  };
  render(<SessionsPanel {...props} />);
  return props;
}

afterEach(cleanup);

describe("SessionsPanel", () => {
  it("opens a session on double-click and on Enter", () => {
    const props = renderPanel();
    const row = screen.getByTitle("u@10.0.0.1:22");
    fireEvent.doubleClick(row);
    fireEvent.keyDown(row, { key: "Enter" });
    expect(props.onOpen).toHaveBeenCalledTimes(2);
    expect(props.onOpen).toHaveBeenCalledWith({ ...web, kind: "ssh" });
  });

  it("opens a serial session on double-click; its tooltip shows the device", () => {
    const withSerial = libraryReducer(library, {
      type: "saveSession",
      session: {
        kind: "serial",
        id: "2",
        name: "switch",
        folder: "Prod",
        path: "/dev/ttyUSB0",
        baud: 9600,
        dataBits: 8,
        parity: "none",
        stopBits: 1,
        flow: "none",
      },
    });
    const props = renderPanel({ library: withSerial });
    fireEvent.doubleClick(screen.getByTitle("/dev/ttyUSB0 @ 9600"));
    expect(props.onOpen).toHaveBeenCalledWith(expect.objectContaining({ kind: "serial", id: "2" }));
  });

  it("shows an icon for each session type and for folders", () => {
    const withMore = [
      { kind: "serial" as const, id: "2", name: "switch", folder: "Prod", path: "/dev/ttyUSB0", baud: 9600, dataBits: 8 as const, parity: "none" as const, stopBits: 1 as const, flow: "none" as const },
      { kind: "telnet" as const, id: "3", name: "router", folder: "Prod", host: "10.0.0.9", port: 23 },
      { kind: "local" as const, id: "4", name: "dev shell", folder: "Prod", program: "/usr/bin/fish", cwd: "~/src" },
      { kind: "local" as const, id: "5", name: "plain", folder: "Prod" },
    ].reduce((lib, session) => libraryReducer(lib, { type: "saveSession", session }), library);
    const { container } = render(
      <SessionsPanel
        library={withMore}
        status={{ state: "ready" }}
        saveError={null}
        onOpen={vi.fn()}
        onNewSession={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onNewFolder={vi.fn()}
        onDeleteFolder={vi.fn()}
        onImport={vi.fn()}
        onDuplicate={vi.fn()}
        onMove={vi.fn()}
      />,
    );
    const iconOf = (name: string) =>
      screen.getByText(name).closest(".tree-row")!.querySelector("svg.tree-row__icon")?.getAttribute("data-kind");
    expect(iconOf("web")).toBe("ssh");
    expect(iconOf("switch")).toBe("serial");
    expect(iconOf("router")).toBe("telnet");
    expect(iconOf("dev shell")).toBe("local");
    expect(screen.getByTitle("/usr/bin/fish in ~/src")).toBeTruthy();
    expect(screen.getByTitle("System default shell")).toBeTruthy();
    expect(container.querySelector(".tree-row--folder svg.tree-row__icon")?.getAttribute("data-kind")).toBe("folder");
  });

  it("copies an SSH session as the ssh command that connects to it, with its own key", () => {
    renderPanel();
    fireEvent.contextMenu(screen.getByText("web"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy SSH command" }));
    expect(clipboard.writeText).toHaveBeenLastCalledWith("ssh -p 22 u@10.0.0.1");
    cleanup();
    const keyed: SavedSession = { ...web, id: "2", name: "keyed", port: 2222, auth: { method: "key", path: "~/.ssh/id_work" } };
    renderPanel({ library: libraryReducer(emptyLibrary, { type: "saveSession", session: keyed }) });
    fireEvent.contextMenu(screen.getByText("keyed"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy SSH command" }));
    expect(clipboard.writeText).toHaveBeenLastCalledWith("ssh -p 2222 -i ~/.ssh/id_work u@10.0.0.1");
    cleanup();
    const spaced: SavedSession = { ...keyed, id: "3", name: "spaced", auth: { method: "key", path: "/home/me/my keys/id" } };
    renderPanel({ library: libraryReducer(emptyLibrary, { type: "saveSession", session: spaced }) });
    fireEvent.contextMenu(screen.getByText("spaced"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy SSH command" }));
    expect(clipboard.writeText).toHaveBeenLastCalledWith("ssh -p 2222 -i '/home/me/my keys/id' u@10.0.0.1");
  });

  it("shows Enter beside Connect, the key that connects a selected session (S6)", () => {
    renderPanel();
    fireEvent.contextMenu(screen.getByText("web"), { clientX: 5, clientY: 5 });
    expect(screen.getByRole("menuitem", { name: "Connect" }).getAttribute("aria-keyshortcuts")).toBe("Enter");
    expect(screen.getByRole("menuitem", { name: "Edit…" }).hasAttribute("aria-keyshortcuts")).toBe(false);
  });

  it("opens a session menu on right click: connect, rename, edit, duplicate, delete", () => {
    const props = renderPanel();
    fireEvent.contextMenu(screen.getByText("web"), { clientX: 5, clientY: 5 });
    expect(screen.getAllByRole("menuitem").map((i) => i.getAttribute("aria-label") ?? i.textContent)).toEqual([
      "Connect",
      "Copy SSH command",
      "Rename",
      "Edit…",
      "Duplicate",
      "Delete",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
    expect(props.onDuplicate).toHaveBeenCalledWith(expect.objectContaining({ id: "1" }));
    fireEvent.contextMenu(screen.getByText("web"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Connect" }));
    expect(props.onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "1" }));
    fireEvent.contextMenu(screen.getByText("web"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit…" }));
    expect(props.onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: "1" }));
    fireEvent.contextMenu(screen.getByText("web"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(props.onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: "1" }));
  });

  it("renames a saved session inline via right-click, focused F2, and hover+F2 without a modal", () => {
    const props = renderPanel();
    // Right-click -> Rename enters inline rename mode.
    fireEvent.contextMenu(screen.getByText("web"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const input = screen.getByRole("textbox", { name: "Rename" }) as HTMLInputElement;
    expect(input.value).toBe("web");
    fireEvent.change(input, { target: { value: "web-2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(props.onRenameSession).toHaveBeenCalledWith(expect.objectContaining({ id: "1" }), "web-2");

    // Focused F2 on the session row enters inline rename mode.
    const row = screen.getByTitle("u@10.0.0.1:22");
    row.focus();
    fireEvent.keyDown(row, { key: "F2" });
    const focusedInput = screen.getByRole("textbox", { name: "Rename" });
    fireEvent.change(focusedInput, { target: { value: "web-3" } });
    fireEvent.keyDown(focusedInput, { key: "Enter" });
    expect(props.onRenameSession).toHaveBeenLastCalledWith(expect.objectContaining({ id: "1" }), "web-3");

    // Hover + F2 enters inline rename mode even when the row is not focused.
    fireEvent.mouseEnter(row);
    fireEvent.keyDown(window, { key: "F2" });
    const hoveredInput = screen.getByRole("textbox", { name: "Rename" });
    fireEvent.change(hoveredInput, { target: { value: "web-4" } });
    fireEvent.keyDown(hoveredInput, { key: "Enter" });
    expect(props.onRenameSession).toHaveBeenLastCalledWith(expect.objectContaining({ id: "1" }), "web-4");
  });

  it("opens a folder menu on right click: new session submenu, new folder, connect all, rename, delete", () => {
    const props = renderPanel();
    fireEvent.contextMenu(screen.getByText("Prod"), { clientX: 5, clientY: 5 });
    expect(screen.getAllByRole("menuitem").map((i) => i.getAttribute("aria-label") ?? i.textContent)).toEqual([
      "New session here…",
      "New folder here…",
      "Connect all (1)",
      "Rename folder",
      "Delete folder",
    ]);
    // Hovering "New session here…" opens the cascading submenu with session types.
    fireEvent.mouseEnter(screen.getByRole("menuitem", { name: "New session here…" }));
    expect(screen.getAllByRole("menu")).toHaveLength(2);
    fireEvent.click(screen.getByRole("menuitem", { name: "SSH" }));
    expect(props.onNewSession).toHaveBeenCalledWith("Prod", "ssh");
    fireEvent.contextMenu(screen.getByText("Prod"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "New folder here…" }));
    expect(props.onNewFolder).toHaveBeenCalledWith("Prod");
    fireEvent.contextMenu(screen.getByText("Prod"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Connect all (1)" }));
    expect(props.onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "1" }));
    fireEvent.contextMenu(screen.getByText("Prod"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename folder" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const folderInput = screen.getByRole("textbox", { name: "Rename folder" }) as HTMLInputElement;
    expect(folderInput.value).toBe("Prod");
    fireEvent.change(folderInput, { target: { value: "Clients" } });
    fireEvent.keyDown(folderInput, { key: "Enter" });
    expect(props.onRenameFolder).toHaveBeenCalledWith("Prod", "Clients");
    fireEvent.contextMenu(screen.getByText("Prod"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete folder" }));
    expect(props.onDeleteFolder).toHaveBeenCalledWith("Prod");
  });

  it("renames a folder inline via focused F2 and hover+F2 without a modal", () => {
    const props = renderPanel();
    const folderRow = screen.getByText("Prod").closest(".tree-row--folder") as HTMLElement;
    folderRow.focus();
    fireEvent.keyDown(folderRow, { key: "F2" });
    expect(screen.queryByRole("dialog")).toBeNull();
    const focusedInput = screen.getByRole("textbox", { name: "Rename folder" });
    fireEvent.change(focusedInput, { target: { value: "Stage" } });
    fireEvent.keyDown(focusedInput, { key: "Enter" });
    expect(props.onRenameFolder).toHaveBeenCalledWith("Prod", "Stage");

    fireEvent.mouseEnter(folderRow);
    fireEvent.keyDown(window, { key: "F2" });
    const hoveredInput = screen.getByRole("textbox", { name: "Rename folder" });
    fireEvent.change(hoveredInput, { target: { value: "QA" } });
    fireEvent.keyDown(hoveredInput, { key: "Enter" });
    expect(props.onRenameFolder).toHaveBeenLastCalledWith("Prod", "QA");
  });

  it("offers only Connect and copying in the session menu while the library cannot be edited", () => {
    renderPanel({ status: { state: "error", message: "broken" } });
    fireEvent.contextMenu(screen.getByText("web"), { clientX: 5, clientY: 5 });
    expect(screen.getAllByRole("menuitem").map((i) => i.getAttribute("aria-label") ?? i.textContent)).toEqual(["Connect", "Copy SSH command"]);
  });

  it("collapses a folder when its row is clicked, and keeps it folded the next time it opens", () => {
    renderPanel();
    fireEvent.click(screen.getByText("Prod"));
    expect(screen.queryByText("web")).toBeNull();
    cleanup();
    renderPanel();
    expect(screen.queryByText("web")).toBeNull();
    fireEvent.click(screen.getByText("Prod"));
    cleanup();
    renderPanel();
    expect(screen.getByText("web")).toBeTruthy();
  });

  it("filters sessions by host", () => {
    renderPanel();
    fireEvent.change(screen.getByPlaceholderText("Search sessions"), { target: { value: "nomatch" } });
    expect(screen.getByText("No matches.")).toBeTruthy();
  });

  it("imports new sessions from a sessions .ini file after the preview", async () => {
    const props = renderPanel();
    const ini = "[Bookmarks]\r\nSubRep=Prod\r\nrdp=#1#0%10.0.0.1%3389%\r\nnew=#109#0%10.0.0.2%%root%\r\n";
    vi.mocked(open).mockResolvedValue("/home/u/sessions.ini");
    vi.mocked(invoke).mockResolvedValue(Array.from(new TextEncoder().encode(ini)));
    fireEvent.click(screen.getByRole("button", { name: "Import sessions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "From an .ini file…" }));
    expect(await screen.findByText("1 session to import.")).toBeTruthy();
    fireEvent.click(screen.getByText("Import 1 session"));
    expect(props.onImport).toHaveBeenCalledTimes(1);
    expect(vi.mocked(props.onImport).mock.calls[0][0]).toMatchObject([
      { name: "new", folder: "Imported/Prod", host: "10.0.0.2", port: 22, username: "root", auth: { method: "password" } },
    ]);
    expect(screen.queryByText("Import 1 session")).toBeNull();
  });

  it("exports every session to the file picked, without passwords, and says where", async () => {
    renderPanel();
    vi.mocked(save).mockResolvedValue("/home/u/plexusterm-sessions.json");
    vi.mocked(invoke).mockResolvedValue(null);
    fireEvent.click(screen.getByRole("button", { name: "Export sessions" }));
    expect(await screen.findByText("1 session exported to /home/u/plexusterm-sessions.json.")).toBeTruthy();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "plexusterm-sessions.json" }));
    const [, args] = vi.mocked(invoke).mock.calls.find(([cmd]) => cmd === "save_text_file")!;
    const { path, contents } = args as { path: string; contents: string };
    expect(path).toBe("/home/u/plexusterm-sessions.json");
    expect(JSON.parse(contents)).toEqual({ version: 1, folders: library.folders, sessions: [{ ...web, kind: "ssh" }] });
  });

  it("shows why the export failed, and offers no export without sessions", async () => {
    renderPanel();
    vi.mocked(save).mockResolvedValue("/root/x.json");
    vi.mocked(invoke).mockRejectedValue("permission denied");
    fireEvent.click(screen.getByRole("button", { name: "Export sessions" }));
    expect(await screen.findByText("Could not export the sessions: permission denied")).toBeTruthy();
    cleanup();
    renderPanel({ library: emptyLibrary });
    expect(screen.getByRole("button", { name: "Export sessions" })).toHaveProperty("disabled", true);
  });

  it("imports a PlexusTerm export after the preview", async () => {
    const props = renderPanel({ library: emptyLibrary });
    const exported = JSON.stringify({ version: 1, folders: [], sessions: [web] });
    vi.mocked(open).mockResolvedValue("/home/u/plexusterm-sessions.json");
    vi.mocked(invoke).mockResolvedValue(Array.from(new TextEncoder().encode(exported)));
    fireEvent.click(screen.getByRole("button", { name: "Import sessions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "From a PlexusTerm export (.json)…" }));
    expect(await screen.findByText("1 session to import.")).toBeTruthy();
    fireEvent.click(screen.getByText("Import 1 session"));
    expect(vi.mocked(props.onImport).mock.calls[0][0]).toMatchObject([
      { name: "web", folder: "Imported/Prod", host: "10.0.0.1", username: "u", auth: { method: "agent" } },
    ]);
  });

  it("reads the file picked in the native dialog through the backend", async () => {
    renderPanel();
    vi.mocked(open).mockResolvedValue("/home/u/sessions.ini");
    vi.mocked(invoke).mockResolvedValue([]);
    fireEvent.click(screen.getByRole("button", { name: "Import sessions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "From an .ini file…" }));
    expect(await screen.findByText("No sessions to import.")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("import_read_file", { path: "/home/u/sessions.ini" });
  });

  it("imports the hosts of ~/.ssh/config, keeping key auth and jump hosts", async () => {
    const props = renderPanel();
    const config = "Host bastion\n  HostName 1.2.3.4\n  User admin\n  IdentityFile ~/.ssh/id_b\nHost app\n  ProxyJump bastion\n";
    vi.mocked(invoke).mockImplementation(async (cmd) =>
      cmd === "local_home" ? "/home/u" : Array.from(new TextEncoder().encode(config)),
    );
    fireEvent.click(screen.getByRole("button", { name: "Import sessions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "From ~/.ssh/config" }));
    expect(await screen.findByText("2 sessions to import.")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("import_read_file", { path: "/home/u/.ssh/config" });
    fireEvent.click(screen.getByText("Import 2 sessions"));
    const [bastion, app] = vi.mocked(props.onImport).mock.calls[0][0];
    expect(bastion).toMatchObject({
      name: "bastion",
      folder: "Imported/SSH config",
      host: "1.2.3.4",
      username: "admin",
      auth: { method: "key", path: "~/.ssh/id_b" },
    });
    expect(app).toMatchObject({ name: "app", host: "app", auth: { method: "password" }, jumpIds: [bastion.id] });
  });

  it("shows the read error when ~/.ssh/config cannot be read", async () => {
    renderPanel();
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "local_home") return "/home/u";
      throw "/home/u/.ssh/config: No such file or directory (os error 2)";
    });
    fireEvent.click(screen.getByRole("button", { name: "Import sessions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "From ~/.ssh/config" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "Could not read the file: /home/u/.ssh/config: No such file or directory (os error 2)",
    );
  });

  it("does nothing when the dialog is cancelled", async () => {
    renderPanel();
    vi.mocked(open).mockResolvedValue(null);
    vi.mocked(invoke).mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Import sessions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "From an .ini file…" }));
    await Promise.resolve();
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  describe("dragging a session", () => {
    const other: SavedSession = { ...web, id: "2", name: "db", folder: "", host: "10.0.0.2" };
    const two = libraryReducer(library, { type: "saveSession", session: other });

    /** Presses on `from`, moves the pointer over `over`, and releases it there. */
    function drag(from: Element, over: Element | null, release = true) {
      document.elementFromPoint = () => over;
      fireEvent.pointerDown(from, { button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(window, { clientX: 10, clientY: 40 });
      if (release) fireEvent.pointerUp(window, { clientX: 10, clientY: 40 });
      else fireEvent.keyDown(window, { key: "Escape" });
    }
    const folderRow = (name: string) => screen.getByText(name).closest("li")!;

    it("moves it into the folder it is dropped on, or onto a session inside it", () => {
      const props = renderPanel({ library: two });
      drag(screen.getByTitle("u@10.0.0.2:22"), folderRow("Prod"));
      expect(props.onMove).toHaveBeenCalledWith(expect.objectContaining({ id: "2" }), "Prod");
      drag(screen.getByTitle("u@10.0.0.2:22"), screen.getByTitle("u@10.0.0.1:22"));
      expect(props.onMove).toHaveBeenLastCalledWith(expect.objectContaining({ id: "2" }), "Prod");
    });

    it("moves it to the root when dropped outside any folder", () => {
      const props = renderPanel({ library: two });
      drag(screen.getByTitle("u@10.0.0.1:22"), document.querySelector(".tree--sessions"));
      expect(props.onMove).toHaveBeenCalledWith(expect.objectContaining({ id: "1" }), "");
    });

    it("does nothing in its own folder, after Escape, or on a plain click", () => {
      const props = renderPanel({ library: two });
      drag(screen.getByTitle("u@10.0.0.1:22"), folderRow("Prod"));
      drag(screen.getByTitle("u@10.0.0.2:22"), folderRow("Prod"), false);
      fireEvent.pointerDown(screen.getByTitle("u@10.0.0.2:22"), { button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerUp(window, { clientX: 11, clientY: 10 });
      expect(props.onMove).not.toHaveBeenCalled();
    });
  });

  describe("terminal and remote desktop sections", () => {
    const rdp: LibrarySession = {
      kind: "rdp",
      id: "r1",
      name: "build box",
      folder: "Prod",
      host: "10.0.0.7",
      port: 3389,
      username: "admin",
      domain: "",
      adminSession: false,
      resolution: "fit",
      mode: "embedded",
      performance: "auto",
      clipboard: true,
      audio: false,
      allowNonNla: false,
    };
    const vnc: LibrarySession = {
      kind: "vnc",
      id: "v1",
      name: "vm",
      folder: "",
      host: "10.0.0.5",
      port: 5901,
      mode: "embedded",
      security: "auto",
      quality: "auto",
      viewOnly: false,
      sharedSession: true,
      clipboard: true,
      scaling: "remote",
    };
    const shell: LibrarySession = { kind: "local", id: "l1", name: "shell", folder: "" };
    const mixed = libraryReducer(
      [rdp, vnc, shell].reduce((lib, session) => libraryReducer(lib, { type: "saveSession", session }), library),
      { type: "addFolder", path: "Empty" },
    );
    const section = (name: string) => screen.getByRole("region", { name });
    const rowsOf = (region: HTMLElement) =>
      [...region.querySelectorAll(".tree-row__label")].map((label) => label.textContent);

    afterEach(() => localStorage.clear());

    it("puts terminal sessions under Terminals and RDP/VNC under Remote desktops, a mixed folder in both", () => {
      renderPanel({ library: mixed });
      const terminals = section("Terminals");
      const remote = section("Remote desktops");
      expect(rowsOf(terminals)).toEqual(["Empty", "Prod", "web", "shell"]);
      expect(rowsOf(remote)).toEqual(["Prod", "build box", "vm"]);
      expect(terminals.querySelector(".sessions-section__count")?.textContent).toBe("2");
      expect(remote.querySelector(".sessions-section__count")?.textContent).toBe("2");
      expect(within(terminals).getByText("Terminals")).toBeTruthy();
    });

    it("hides a section without sessions, and both when the library is empty", () => {
      renderPanel();
      expect(section("Terminals")).toBeTruthy();
      expect(screen.queryByRole("region", { name: "Remote desktops" })).toBeNull();
      cleanup();
      renderPanel({ library: libraryReducer(emptyLibrary, { type: "saveSession", session: rdp }) });
      expect(rowsOf(section("Remote desktops"))).toEqual(["Prod", "build box"]);
      expect(screen.queryByRole("region", { name: "Terminals" })).toBeNull();
      cleanup();
      renderPanel({ library: emptyLibrary });
      expect(screen.queryByRole("region")).toBeNull();
      expect(screen.getByText("No saved sessions yet.")).toBeTruthy();
    });

    it("filters both sections with the search box", () => {
      renderPanel({ library: mixed });
      const search = screen.getByPlaceholderText("Search sessions");
      fireEvent.change(search, { target: { value: "10.0.0" } });
      expect(rowsOf(section("Terminals"))).toEqual(["Prod", "web"]);
      expect(rowsOf(section("Remote desktops"))).toEqual(["Prod", "build box", "vm"]);
      fireEvent.change(search, { target: { value: "build" } });
      expect(screen.queryByRole("region", { name: "Terminals" })).toBeNull();
      expect(rowsOf(section("Remote desktops"))).toEqual(["Prod", "build box"]);
      fireEvent.change(search, { target: { value: "nomatch" } });
      expect(screen.queryByRole("region")).toBeNull();
      expect(screen.getByText("No matches.")).toBeTruthy();
    });

    it("folds a section from its heading, and keeps it folded the next time it opens", () => {
      renderPanel({ library: mixed });
      const heading = within(section("Terminals")).getByRole("button", { name: /Terminals/ });
      expect(heading.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(heading);
      expect(heading.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByText("web")).toBeNull();
      expect(screen.getByText("build box")).toBeTruthy();
      cleanup();
      renderPanel({ library: mixed });
      expect(screen.queryByText("web")).toBeNull();
      fireEvent.click(within(section("Terminals")).getByRole("button", { name: /Terminals/ }));
      expect(screen.getByText("web")).toBeTruthy();
    });

    it("folds a mixed folder in one section only, and connects only that section's sessions in it", () => {
      const props = renderPanel({ library: mixed });
      fireEvent.click(within(section("Terminals")).getByText("Prod"));
      expect(screen.queryByText("web")).toBeNull();
      expect(screen.getByText("build box")).toBeTruthy();
      fireEvent.contextMenu(within(section("Remote desktops")).getByText("Prod"), { clientX: 5, clientY: 5 });
      fireEvent.click(screen.getByRole("menuitem", { name: "Connect all (1)" }));
      expect(props.onOpen).toHaveBeenCalledTimes(1);
      expect(props.onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "r1" }));
    });

    it("moves a remote desktop into a folder shown in the Terminals section", () => {
      const props = renderPanel({ library: mixed });
      const target = within(section("Terminals")).getByText("Empty").closest("li");
      document.elementFromPoint = () => target;
      fireEvent.pointerDown(screen.getByText("vm"), { button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(window, { clientX: 10, clientY: 40 });
      fireEvent.pointerUp(window, { clientX: 10, clientY: 40 });
      expect(props.onMove).toHaveBeenCalledWith(expect.objectContaining({ id: "v1" }), "Empty");
    });
  });

  describe("New session and New folder menus", () => {
    afterEach(() => localStorage.clear());

    const TYPES = ["SSH", "Serial", "Telnet", "Mosh", "Local terminal", "RDP", "VNC"];
    const menuNames = () => screen.getAllByRole("menuitem").map((i) => i.textContent);
    const section = (name: string) => screen.queryByRole("region", { name });
    const rowsOf = (name: string) =>
      [...(section(name)?.querySelectorAll(".tree-row__label") ?? [])].map((label) => label.textContent);
    const withFolder = (path: string) => libraryReducer(library, { type: "addFolder", path });

    it("lists the session types with their icons, terminals then remote desktops, and opens the one chosen", () => {
      const props = renderPanel();
      fireEvent.click(screen.getByRole("button", { name: "New session" }));
      expect(menuNames()).toEqual(TYPES);
      const menu = screen.getByRole("menu");
      expect(within(menu).getAllByRole("separator")).toHaveLength(1);
      // The separator sits between Local terminal and RDP.
      expect(menu.querySelector('[role="separator"]')?.previousElementSibling?.textContent).toBe("Local terminal");
      for (const item of screen.getAllByRole("menuitem")) expect(item.querySelector("svg")).toBeTruthy();
      fireEvent.click(screen.getByRole("menuitem", { name: "RDP" }));
      expect(props.onNewSession).toHaveBeenCalledWith("", "rdp");
      expect(screen.queryByRole("menu")).toBeNull();
      for (const [name, kind] of [["Serial", "serial"], ["Telnet", "telnet"], ["Mosh", "mosh"], ["Local terminal", "local"], ["VNC", "vnc"], ["SSH", "ssh"]]) {
        fireEvent.click(screen.getByRole("button", { name: "New session" }));
        fireEvent.click(screen.getByRole("menuitem", { name }));
        expect(props.onNewSession).toHaveBeenLastCalledWith("", kind);
      }
    });

    it("offers no Mosh on Windows", () => {
      render(
        <PlatformContext.Provider value="windows">
          <SessionsPanel
            library={library}
            status={{ state: "ready" }}
            saveError={null}
            onOpen={vi.fn()}
            onNewSession={vi.fn()}
            onEdit={vi.fn()}
            onDelete={vi.fn()}
            onNewFolder={vi.fn()}
            onDeleteFolder={vi.fn()}
            onImport={vi.fn()}
            onDuplicate={vi.fn()}
            onMove={vi.fn()}
          />
        </PlatformContext.Provider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "New session" }));
      expect(menuNames()).toEqual(TYPES.filter((name) => name !== "Mosh"));
    });

    it("offers the session types from a folder's + button, in that folder", () => {
      const props = renderPanel();
      fireEvent.click(screen.getByTitle("New session here"));
      expect(menuNames()).toEqual(TYPES);
      fireEvent.click(screen.getByRole("menuitem", { name: "VNC" }));
      expect(props.onNewSession).toHaveBeenCalledWith("Prod", "vnc");
    });

    it("asks which section a new folder is for", async () => {
      const props = renderPanel({ onNewFolder: vi.fn(async () => "Lab") });
      fireEvent.click(screen.getByRole("button", { name: "New folder" }));
      expect(menuNames()).toEqual(["Terminals folder", "Remote desktops folder"]);
      await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: "Remote desktops folder" })));
      expect(props.onNewFolder).toHaveBeenCalledWith("");
    });

    it("shows an empty folder made for remote desktops only under Remote desktops, also after a reload", async () => {
      const onNewFolder = vi.fn(async () => "Lab");
      renderPanel({ onNewFolder });
      fireEvent.click(screen.getByRole("button", { name: "New folder" }));
      await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: "Remote desktops folder" })));
      cleanup();
      renderPanel({ library: withFolder("Lab") });
      expect(rowsOf("Remote desktops")).toEqual(["Lab"]);
      expect(rowsOf("Terminals")).toEqual(["Prod", "web"]);
      // Its sessions decide once it has some.
      cleanup();
      renderPanel({ library: libraryReducer(withFolder("Lab"), { type: "saveSession", session: { ...web, id: "2", name: "lab box", folder: "Lab" } }) });
      expect(section("Remote desktops")).toBeNull();
      expect(rowsOf("Terminals")).toEqual(["Lab", "lab box", "Prod", "web"]);
    });

    it("keeps an empty folder made for terminals under Terminals, as before", async () => {
      const props = renderPanel({ onNewFolder: vi.fn(async () => "Lab") });
      fireEvent.click(screen.getByRole("button", { name: "New folder" }));
      await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: "Terminals folder" })));
      expect(props.onNewFolder).toHaveBeenCalledWith("");
      cleanup();
      renderPanel({ library: withFolder("Lab") });
      expect(rowsOf("Terminals")).toEqual(["Lab", "Prod", "web"]);
      expect(section("Remote desktops")).toBeNull();
    });

    it("forgets the section of a deleted folder", async () => {
      renderPanel({ onNewFolder: vi.fn(async () => "Lab") });
      fireEvent.click(screen.getByRole("button", { name: "New folder" }));
      await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: "Remote desktops folder" })));
      cleanup();
      // The library without it, once read.
      renderPanel({ library });
      cleanup();
      renderPanel({ library: withFolder("Lab") });
      expect(rowsOf("Terminals")).toEqual(["Lab", "Prod", "web"]);
      expect(section("Remote desktops")).toBeNull();
    });

    it("keeps the remembered section while the library is still loading", async () => {
      renderPanel({ onNewFolder: vi.fn(async () => "Lab") });
      fireEvent.click(screen.getByRole("button", { name: "New folder" }));
      await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: "Remote desktops folder" })));
      cleanup();
      renderPanel({ library: emptyLibrary, status: { state: "loading" } });
      cleanup();
      renderPanel({ library: withFolder("Lab") });
      expect(rowsOf("Remote desktops")).toEqual(["Lab"]);
    });

    it("offers New folder on a section heading, for that section; subfolders follow their section", async () => {
      const rdpLibrary = libraryReducer(library, {
        type: "saveSession",
        session: { kind: "local", id: "l1", name: "shell", folder: "" },
      });
      const onNewFolder = vi.fn(async (parent: string) => (parent ? `${parent}/Sub` : "Lab"));
      const { rerender, props } = renderControlled({ library: rdpLibrary, onNewFolder });
      fireEvent.contextMenu(screen.getByRole("button", { name: /Terminals/ }), { clientX: 5, clientY: 5 });
      expect(menuNames()).toEqual(["New folder…"]);
      // Made from the Terminals heading: stays there.
      await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: "New folder…" })));
      expect(onNewFolder).toHaveBeenLastCalledWith("");
      rerender({ ...props, library: libraryReducer(rdpLibrary, { type: "addFolder", path: "Lab" }) });
      expect(rowsOf("Terminals")).toContain("Lab");
      expect(section("Remote desktops")).toBeNull();
    });

    it("makes a subfolder of a remote desktops folder for remote desktops too", async () => {
      localStorage.clear();
      const onNewFolder = vi.fn(async (parent: string) => (parent ? `${parent}/Sub` : "Lab"));
      const { rerender, props } = renderControlled({ onNewFolder });
      fireEvent.click(screen.getByRole("button", { name: "New folder" }));
      await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: "Remote desktops folder" })));
      const lab = libraryReducer(library, { type: "addFolder", path: "Lab" });
      rerender({ ...props, library: lab });
      fireEvent.contextMenu(within(section("Remote desktops")!).getByRole("button", { name: /Remote desktops/ }), {
        clientX: 5,
        clientY: 5,
      });
      expect(menuNames()).toEqual(["New folder…"]);
      fireEvent.keyDown(document, { key: "Escape" });
      fireEvent.contextMenu(within(section("Remote desktops")!).getByText("Lab"), { clientX: 5, clientY: 5 });
      await act(async () => void fireEvent.click(screen.getByRole("menuitem", { name: "New folder here…" })));
      expect(onNewFolder).toHaveBeenLastCalledWith("Lab");
      rerender({ ...props, library: libraryReducer(lab, { type: "addFolder", path: "Lab/Sub" }) });
      expect(rowsOf("Remote desktops")).toEqual(["Lab", "Sub"]);
      expect(rowsOf("Terminals")).toEqual(["Prod", "web"]);
    });
  });

  it("disables editing and explains why when the file could not be read", () => {
    renderPanel({ status: { state: "error", message: "bad json" } });
    expect(screen.getByText(/Editing is disabled/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New session" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Import sessions" })).toBeNull();
    expect(screen.queryByTitle("Edit")).toBeNull();
  });
});
