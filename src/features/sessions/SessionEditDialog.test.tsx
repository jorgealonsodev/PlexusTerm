// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { LibrarySession, SavedRdpSession, SavedSession, SavedVncSession } from "./library";
import { PlatformContext } from "../platform/usePlatform";
import { SessionEditDialog } from "./SessionEditDialog";
import { setLocale } from "../../i18n/i18n";
import { ShellsContext } from "../platform/useShells";
import { open } from "@tauri-apps/plugin-dialog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const mockedInvoke = vi.mocked(invoke);

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const web: SavedSession = {
  kind: "ssh",
  id: "s1",
  name: "web",
  folder: "",
  host: "10.0.0.1",
  port: 22,
  username: "u",
  auth: { method: "password" },
};

const FORGET = "Forget saved password";

function renderDialog(session: SavedSession, isNew = false) {
  render(<SessionEditDialog session={session} isNew={isNew} folders={[]} onSave={() => {}} onCancel={() => {}} />);
}

/** Lets the dialog's keyring query settle. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 10)));

beforeEach(() => mockedInvoke.mockReset());
afterEach(cleanup);

describe("SessionEditDialog saved password", () => {
  it("offers to forget a saved password and deletes it from the keyring", async () => {
    mockedInvoke.mockImplementation(async (command: string) => (command === "secret_exists" ? true : undefined));
    renderDialog(web);
    fireEvent.click(await screen.findByText(FORGET));
    expect(mockedInvoke).toHaveBeenCalledWith("secret_exists", { sessionId: "s1" });
    expect(mockedInvoke).toHaveBeenCalledWith("secret_delete", { sessionId: "s1" });
    await screen.findByText("Saved password forgotten.");
    expect(screen.queryByText(FORGET)).toBeNull();
  });

  it("shows why forgetting failed", async () => {
    mockedInvoke.mockResolvedValueOnce(true); // secret_exists
    mockedInvoke.mockRejectedValueOnce({ kind: "keyring", message: "the keyring is locked" }); // secret_delete
    renderDialog(web);
    fireEvent.click(await screen.findByText(FORGET));
    await screen.findByText(/the keyring is locked/);
  });

  it("does not offer it when nothing is saved", async () => {
    mockedInvoke.mockResolvedValue(false);
    renderDialog(web);
    await settle();
    expect(screen.queryByText(FORGET)).toBeNull();
  });

  it("does not query the keyring for a new session", async () => {
    renderDialog(web, true);
    await settle();
    expect(mockedInvoke).not.toHaveBeenCalled();
  });
});

describe("SessionEditDialog jump hosts", () => {
  const gw = (id: string, name: string): SavedSession => ({ ...web, id, name, auth: { method: "agent" } });
  const candidates = [web, gw("a", "alpha"), gw("b", "beta"), gw("c", "gamma"), gw("d", "delta")];

  function renderWithJumps(session: SavedSession) {
    const onSave = vi.fn();
    render(
      <SessionEditDialog
        session={session}
        isNew={false}
        folders={[]}
        jumpCandidates={candidates}
        onSave={onSave}
        onCancel={() => {}}
      />,
    );
    return onSave;
  }

  const add = (name: string) => {
    fireEvent.change(screen.getByLabelText("Add jump host"), {
      target: { value: candidates.find((c) => c.name === name)!.id },
    });
    fireEvent.click(screen.getByText("Add"));
  };

  it("adds, reorders and removes jump hosts, and saves them in order", async () => {
    mockedInvoke.mockResolvedValue(false);
    const onSave = renderWithJumps(web);
    // The session itself is not offered.
    const options = Array.from(screen.getByLabelText<HTMLSelectElement>("Add jump host").options).map((o) => o.text);
    expect(options).not.toContain("web");
    add("alpha");
    add("beta");
    add("gamma");
    fireEvent.click(screen.getByLabelText("Move gamma up"));
    fireEvent.click(screen.getByLabelText("Remove alpha"));
    fireEvent.click(screen.getByText("Save"));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ jumpIds: ["c", "b"] }));
  });

  it("offers at most 3 jump hosts", async () => {
    mockedInvoke.mockResolvedValue(false);
    renderWithJumps({ ...web, jumpIds: ["a", "b", "c"] });
    expect(screen.getByLabelText<HTMLSelectElement>("Add jump host").disabled).toBe(true);
    expect(screen.getByText("Add").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByLabelText("Move alpha down"));
    expect(screen.getAllByRole("listitem").map((li) => li.querySelector(".jump-hosts__name")?.textContent)).toEqual([
      "beta",
      "alpha",
      "gamma",
    ]);
  });

  it("refuses to save jump hosts together with a proxy command", async () => {
    mockedInvoke.mockResolvedValue(false);
    const onSave = renderWithJumps({ ...web, jumpIds: ["a"] });
    fireEvent.change(screen.getByLabelText(/Proxy command/), { target: { value: "nc %h %p" } });
    fireEvent.click(screen.getByText("Save"));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe("Use either jump hosts or a proxy command, not both");
    fireEvent.click(screen.getByLabelText("Remove alpha"));
    fireEvent.click(screen.getByText("Save"));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ proxyCommand: "nc %h %p" }));
    expect(onSave.mock.calls[0][0]).not.toHaveProperty("jumpIds");
  });

  it("shows jump hosts that no longer exist so they can be removed", async () => {
    mockedInvoke.mockResolvedValue(false);
    const onSave = renderWithJumps({ ...web, jumpIds: ["gone", "a"] });
    expect(screen.getByText("(deleted session)")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Remove (deleted session)"));
    fireEvent.click(screen.getByText("Save"));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ jumpIds: ["a"] }));
  });
});

describe("SessionEditDialog Telnet and Mosh (S17.3)", () => {
  function renderKinds(session: LibrarySession, isNew: boolean) {
    const onSave = vi.fn();
    render(
      <SessionEditDialog
        session={session}
        isNew={isNew}
        folders={[]}
        jumpCandidates={[web]}
        onSave={onSave}
        onCancel={() => {}}
      />,
    );
    return onSave;
  }

  it("offers every session type", () => {
    renderKinds(web, true);
    const options = Array.from(screen.getByLabelText<HTMLSelectElement>("Session type").options).map((o) => o.text);
    expect(options).toEqual(["SSH", "Serial", "Telnet", "Mosh", "RDP", "VNC", "Local terminal"]);
  });

  it("does not offer Mosh on Windows, except to keep an existing Mosh session (S18.3)", () => {
    const kinds = () =>
      Array.from(screen.getByLabelText<HTMLSelectElement>("Session type").options).map((o) => o.text);
    const renderOn = (session: LibrarySession, isNew: boolean) =>
      render(
        <PlatformContext.Provider value="windows">
          <SessionEditDialog session={session} isNew={isNew} folders={[]} jumpCandidates={[web]} onSave={vi.fn()} onCancel={() => {}} />
        </PlatformContext.Provider>,
      );
    renderOn(web, true);
    expect(kinds()).toEqual(["SSH", "Serial", "Telnet", "RDP", "VNC", "Local terminal"]);
    cleanup();
    renderOn({ kind: "mosh", id: "m", name: "m", folder: "", sshSessionId: "s1" }, false);
    expect(kinds()).toEqual(["SSH", "Serial", "Telnet", "Mosh", "RDP", "VNC", "Local terminal"]);
  });

  it("saves a Telnet session", () => {
    const onSave = renderKinds({ ...web, id: "new" }, true);
    fireEvent.change(screen.getByLabelText("Session type"), { target: { value: "telnet" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "switch" } });
    fireEvent.change(screen.getByLabelText("Host"), { target: { value: "switch.lan" } });
    fireEvent.click(screen.getByText("Save"));
    expect(onSave).toHaveBeenCalledWith({ kind: "telnet", id: "new", name: "switch", folder: "", host: "switch.lan", port: 23 });
  });

  it("saves a Mosh session over a saved SSH session", () => {
    const onSave = renderKinds({ ...web, id: "new" }, true);
    fireEvent.change(screen.getByLabelText("Session type"), { target: { value: "mosh" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("SSH session"), { target: { value: "s1" } });
    fireEvent.click(screen.getByText("Save"));
    expect(onSave).toHaveBeenCalledWith({ kind: "mosh", id: "new", name: "web (mosh)", folder: "", sshSessionId: "s1" });
  });

  it("never queries the keyring for Telnet or Mosh sessions", async () => {
    renderKinds({ kind: "telnet", id: "t", name: "t", folder: "", host: "h", port: 23 }, false);
    cleanup();
    renderKinds({ kind: "mosh", id: "m", name: "m", folder: "", sshSessionId: "s1" }, false);
    await settle();
    expect(mockedInvoke).not.toHaveBeenCalled();
  });
});

describe("SessionEditDialog local terminal (local shells S4)", () => {
  it("saves a local session with its shell, arguments and starting directory", () => {
    const onSave = vi.fn();
    render(
      <ShellsContext.Provider value={{ default: { name: "bash", program: "/bin/bash" }, available: [{ name: "zsh", program: "/usr/bin/zsh" }] }}>
        <SessionEditDialog session={{ ...web, id: "new" }} isNew folders={[]} onSave={onSave} onCancel={() => {}} />
      </ShellsContext.Provider>,
    );
    fireEvent.change(screen.getByLabelText("Session type"), { target: { value: "local" } });
    expect(screen.queryByLabelText("Host")).toBeNull();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Dev" } });
    fireEvent.change(screen.getByLabelText("Shell"), { target: { value: "/usr/bin/zsh" } });
    fireEvent.change(screen.getByLabelText("Arguments"), { target: { value: "-l" } });
    fireEvent.change(screen.getByLabelText("Starting directory"), { target: { value: "~/src" } });
    fireEvent.click(screen.getByText("Save"));
    expect(onSave).toHaveBeenCalledWith({ kind: "local", id: "new", name: "Dev", folder: "", program: "/usr/bin/zsh", args: ["-l"], cwd: "~/src" });
  });

  it("chooses the starting directory with Browse…", async () => {
    vi.mocked(open).mockResolvedValueOnce("/home/me/projects");
    render(<SessionEditDialog session={{ kind: "local", id: "l", name: "Dev", folder: "" }} isNew={false} folders={[]} onSave={vi.fn()} onCancel={() => {}} />);
    expect((screen.getByLabelText("Session type") as HTMLSelectElement).value).toBe("local");
    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await act(() => Promise.resolve());
    expect((screen.getByLabelText("Starting directory") as HTMLInputElement).value).toBe("/home/me/projects");
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ directory: true, multiple: false }));
  });
});

describe("SessionEditDialog SSH options", () => {
  function renderSaving(session: SavedSession) {
    const onSave = vi.fn();
    render(<SessionEditDialog session={session} isNew={false} folders={[]} onSave={onSave} onCancel={() => {}} />);
    return onSave;
  }

  it("saves agent forwarding and the tmux session ticked in the dialog", () => {
    mockedInvoke.mockResolvedValue(false);
    const onSave = renderSaving(web);
    expect(screen.queryByLabelText("tmux session name")).toBeNull();
    fireEvent.click(screen.getByLabelText("Forward SSH agent"));
    fireEvent.click(screen.getByLabelText("Keep the shell in tmux"));
    expect(screen.getByLabelText<HTMLInputElement>("tmux session name").value).toBe("plexus");
    fireEvent.change(screen.getByLabelText("tmux session name"), { target: { value: "work" } });
    fireEvent.click(screen.getByText("Save"));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ forwardAgent: true, tmuxSession: "work" }));
  });

  it("shows the options of a saved session and saves them off when unticked", () => {
    mockedInvoke.mockResolvedValue(false);
    const onSave = renderSaving({ ...web, forwardAgent: true, tmuxSession: "work" });
    expect(screen.getByLabelText<HTMLInputElement>("Forward SSH agent").checked).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>("tmux session name").value).toBe("work");
    fireEvent.click(screen.getByLabelText("Forward SSH agent"));
    fireEvent.click(screen.getByLabelText("Keep the shell in tmux"));
    fireEvent.click(screen.getByText("Save"));
    const saved = onSave.mock.calls[0][0];
    expect(saved).not.toHaveProperty("forwardAgent");
    expect(saved).not.toHaveProperty("tmuxSession");
  });

  it("refuses an invalid tmux session name with a field error", () => {
    mockedInvoke.mockResolvedValue(false);
    const onSave = renderSaving(web);
    fireEvent.click(screen.getByLabelText("Keep the shell in tmux"));
    fireEvent.change(screen.getByLabelText("tmux session name"), { target: { value: "my work" } });
    fireEvent.click(screen.getByText("Save"));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe(
      "The tmux session name may only use letters, digits, dots, underscores and dashes (64 at most)",
    );
  });
});

describe("SessionEditDialog RDP (R1, R3)", () => {
  const desktop: SavedRdpSession = {
    kind: "rdp",
    id: "r1",
    name: "build box",
    folder: "Lab",
    host: "10.0.0.7",
    port: 3390,
    username: "admin",
    domain: "CORP",
    adminSession: false,
    resolution: { width: 1280, height: 800 },
    mode: "native",
    performance: "auto",
    clipboard: true,
    audio: true,
    allowNonNla: false,
    gateway: "gw.example.com",
  };
  const NLA_WARNING = "Without NLA, the server gets your password before it has proven it knows it: with a user name, PlexusTerm sends it automatically over TLS; without one, you type it on the remote login screen. Turn this on only for servers you trust.";

  function renderRdp(session: LibrarySession, isNew: boolean) {
    const onSave = vi.fn();
    render(<SessionEditDialog session={session} isNew={isNew} folders={[]} onSave={onSave} onCancel={() => {}} />);
    return onSave;
  }
  const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label);

  it("creates an RDP session from the address typed, with the R1 defaults", () => {
    const onSave = renderRdp({ ...web, id: "new", name: "" }, true);
    fireEvent.change(screen.getByLabelText("Session type"), { target: { value: "rdp" } });
    expect(field("Name").placeholder).toBe("DOMAIN\\user@host");
    fireEvent.change(field("Remote host"), { target: { value: "CORP\\admin@win.corp.local:3390" } });
    fireEvent.click(screen.getByText("Save"));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(onSave.mock.calls[0][0])).toBe(
      '{"kind":"rdp","id":"new","name":"CORP\\\\admin@win.corp.local:3390","folder":"","host":"win.corp.local",' +
        '"port":3390,"username":"admin","domain":"CORP","adminSession":false,"resolution":"fit","mode":"embedded",' +
        '"performance":"auto","clipboard":true,"audio":false,"allowNonNla":false}',
    );
  });

  it("saves every setting it shows", () => {
    const onSave = renderRdp({ ...web, id: "new", name: "" }, true);
    fireEvent.change(screen.getByLabelText("Session type"), { target: { value: "rdp" } });
    fireEvent.change(field("Name"), { target: { value: "console" } });
    fireEvent.change(field("Remote host"), { target: { value: "fe80::1" } });
    fireEvent.change(field("Port"), { target: { value: "4000" } });
    fireEvent.change(field("Username"), { target: { value: "admin" } });
    fireEvent.change(field("Domain (optional)"), { target: { value: "LAB" } });
    fireEvent.change(field("Resolution"), { target: { value: "fixed" } });
    fireEvent.change(field("Width"), { target: { value: "1920" } });
    fireEvent.change(field("Height"), { target: { value: "1080" } });
    fireEvent.change(field("Scale"), { target: { value: "175" } });
    fireEvent.change(field("Performance profile"), { target: { value: "broadband" } });
    fireEvent.click(field("Connect to the admin (console) session"));
    fireEvent.click(field("Share the clipboard"));
    expect(screen.queryByText(NLA_WARNING)).toBeNull();
    fireEvent.click(field("Allow logins without Network Level Authentication"));
    expect(screen.getByText(NLA_WARNING)).toBeTruthy();
    fireEvent.change(field("RD Gateway (native client only)"), { target: { value: "gw" } });
    fireEvent.change(field("Gateway user name"), { target: { value: "LAB\\gw" } });
    fireEvent.click(screen.getByText("Save"));
    expect(onSave.mock.calls[0][0]).toEqual({
      kind: "rdp",
      id: "new",
      name: "console",
      folder: "",
      host: "fe80::1",
      port: 4000,
      username: "admin",
      domain: "LAB",
      adminSession: true,
      resolution: { width: 1920, height: 1080 },
      scale: 175,
      mode: "embedded",
      performance: "broadband",
      clipboard: false,
      audio: false,
      allowNonNla: true,
      gateway: "gw",
      gatewayUser: "LAB\\gw",
    });
  });

  it("shows the exact error, saves nothing and keeps what was typed", () => {
    const onSave = renderRdp({ ...web, id: "new", name: "" }, true);
    fireEvent.change(screen.getByLabelText("Session type"), { target: { value: "rdp" } });
    fireEvent.change(field("Remote host"), { target: { value: "win:0" } });
    fireEvent.click(screen.getByText("Save"));
    expect(screen.getByRole("alert").textContent).toBe("Port must be a number between 1 and 65535");
    fireEvent.change(field("Remote host"), { target: { value: "win" } });
    fireEvent.change(field("Resolution"), { target: { value: "fixed" } });
    fireEvent.change(field("Width"), { target: { value: "100" } });
    fireEvent.click(screen.getByText("Save"));
    expect(screen.getByRole("alert").textContent).toBe("Width and height must be whole numbers from 200 to 8192");
    expect([field("Remote host").value, field("Width").value]).toEqual(["win", "100"]);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("refuses a domain without a user name with the address error, and saves nothing (R3-002)", () => {
    const onSave = renderRdp({ ...web, id: "new", name: "" }, true);
    fireEvent.change(screen.getByLabelText("Session type"), { target: { value: "rdp" } });
    fireEvent.change(field("Remote host"), { target: { value: "win" } });
    fireEvent.change(field("Domain (optional)"), { target: { value: "CORP" } });
    fireEvent.click(screen.getByText("Save"));
    expect(screen.getByRole("alert").textContent).toBe("Write the address as [DOMAIN\\]user@host[:port]");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("translates the RDP name placeholder (R2-003)", () => {
    setLocale("es");
    try {
      renderRdp({ ...web, id: "new", name: "" }, true);
      fireEvent.change(screen.getByLabelText("Tipo de sesión"), { target: { value: "rdp" } });
      expect(field("Nombre").placeholder).toBe("DOMINIO\\usuario@host");
    } finally {
      setLocale("en");
    }
  });

  it("edits a saved RDP session, keeping the settings it does not show, and asks the keyring nothing", async () => {
    const onSave = renderRdp(desktop, false);
    await settle();
    expect(screen.getByRole("heading").textContent).toBe("Edit session");
    expect(screen.getByLabelText<HTMLSelectElement>("Session type").value).toBe("rdp");
    expect([field("Name").value, field("Folder").value, field("Remote host").value, field("Port").value]).toEqual([
      "build box",
      "Lab",
      "10.0.0.7",
      "3390",
    ]);
    expect([field("Username").value, field("Domain (optional)").value, field("Width").value, field("Height").value]).toEqual([
      "admin",
      "CORP",
      "1280",
      "800",
    ]);
    expect(field("Scale").value).toBe("");
    fireEvent.change(field("Performance profile"), { target: { value: "low" } });
    fireEvent.click(screen.getByText("Save"));
    expect(onSave.mock.calls[0][0]).toEqual({ ...desktop, performance: "low" });
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(screen.queryByText(FORGET)).toBeNull();
  });
});

describe("SessionEditDialog VNC (S20a)", () => {
  const desk: SavedVncSession = {
    kind: "vnc",
    id: "v1",
    name: "build desk",
    folder: "Lab",
    host: "10.0.0.5",
    port: 5901,
    username: "ana",
    mode: "embedded",
    security: "auto",
    quality: "auto",
    viewOnly: false,
    sharedSession: true,
    clipboard: true,
    scaling: "remote",
  };
  const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label);
  function renderVnc(session: LibrarySession, isNew: boolean) {
    const onSave = vi.fn();
    render(
      <SessionEditDialog
        session={session}
        isNew={isNew}
        folders={[]}
        jumpCandidates={[web]}
        onSave={onSave}
        onCancel={() => {}}
      />,
    );
    return onSave;
  }

  it("creates a VNC session from the address typed, with the R1 defaults", () => {
    const onSave = renderVnc({ ...web, id: "new", name: "" }, true);
    fireEvent.change(screen.getByLabelText("Session type"), { target: { value: "vnc" } });
    expect(field("Name").placeholder).toBe("host, host:1, host::5901 or [::1]:2");
    fireEvent.change(field("Remote host"), { target: { value: "desk:1" } });
    fireEvent.click(screen.getByText("Save"));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0]).toEqual({
      kind: "vnc",
      id: "new",
      name: "desk:5901",
      folder: "",
      host: "desk",
      port: 5901,
      mode: "embedded",
      security: "auto",
      quality: "auto",
      viewOnly: false,
      sharedSession: true,
      clipboard: true,
      scaling: "remote",
    });
  });

  it("shows and saves the settings of a saved VNC session, and asks the keyring nothing", async () => {
    const onSave = renderVnc(desk, false);
    await settle();
    expect(screen.getByLabelText<HTMLSelectElement>("Session type").value).toBe("vnc");
    expect([field("Name").value, field("Folder").value, field("Remote host").value, field("Port").value]).toEqual([
      "build desk",
      "Lab",
      "10.0.0.5",
      "5901",
    ]);
    fireEvent.change(field("Scaling"), { target: { value: "none" } });
    fireEvent.change(field("Quality"), { target: { value: "low" } });
    fireEvent.click(field("View only (send no keyboard or mouse input)"));
    fireEvent.click(screen.getByText("Save"));
    expect(onSave.mock.calls[0][0]).toEqual({ ...desk, scaling: "none", quality: "low", viewOnly: true });
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("offers the saved SSH sessions for the tunnel, and needs one when it is chosen", () => {
    const onSave = renderVnc({ ...web, id: "new", name: "" }, true);
    fireEvent.change(screen.getByLabelText("Session type"), { target: { value: "vnc" } });
    fireEvent.change(field("Remote host"), { target: { value: "desk" } });
    fireEvent.change(field("Security"), { target: { value: "ssh-tunnel" } });
    fireEvent.click(screen.getByText("Save"));
    expect(screen.getByRole("alert").textContent).toBe("Choose the saved SSH session the tunnel goes through");
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(field("SSH session for the tunnel"), { target: { value: "s1" } });
    fireEvent.click(screen.getByText("Save"));
    expect(onSave.mock.calls[0][0]).toMatchObject({ kind: "vnc", security: "ssh-tunnel", tunnelVia: "s1" });
  });

  it("warns that an unencrypted connection is visible on the network", () => {
    renderVnc({ ...web, id: "new", name: "" }, true);
    fireEvent.change(screen.getByLabelText("Session type"), { target: { value: "vnc" } });
    expect(screen.queryByText(/anyone on the network/i)).toBeNull();
    fireEvent.change(field("Security"), { target: { value: "none" } });
    expect(screen.getByText(/anyone on the network/i)).toBeTruthy();
  });
});
