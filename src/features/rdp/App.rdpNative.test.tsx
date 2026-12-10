// @vitest-environment jsdom
/**
 * Opening RDP sessions in the system's client from the app (R15–R17): a native-mode session opens no
 * tab and says where it opened; "Open in native client" in the session and tab menus; the password
 * prompt when the client cannot ask; the edit dialog when it needs a user name; an embedded tab when
 * no client is found; the client path set in Settings → Connections.
 */
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import App from "../../App";
import { DEFAULT_SETTINGS } from "../settings/settings";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
/** The session's video socket (slice 9): an open one, so a connected pane stays connected (L55). */
vi.mock("./frameTransport", () => ({ openVideo: () => ({ send: () => {}, close: () => {} }) }));
/** The listeners the app registers: a test sends an event through its handler and checks the cleanup. */
const listeners = vi.hoisted(() => ({
  registered: [] as { event: string; handler: (event: { payload: unknown }) => void; target?: string; stop: () => void }[],
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void, options?: { target?: string }) => {
    const stop = vi.fn();
    listeners.registered.push({ event, handler, target: options?.target, stop });
    return stop;
  }),
}));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("../terminal/TerminalView", () => ({
  TerminalView: function StubTerminal({ onSession }: { onSession?: (id: number | null) => void }) {
    useEffect(() => {
      onSession?.(5);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <div data-testid="terminal" />;
  },
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  listeners.registered.length = 0;
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

const FREERDP = { label: "FreeRDP", path: "/usr/bin/xfreerdp3" };
const CONNECTED = "Connected. Waiting for the desktop…";
const NO_CLIENT = "No RDP client found. Install FreeRDP 3 (xfreerdp3) or set a client in Settings → Connections.";
/** R15's notice; the NLA explanation belongs to the early-exit notice now (T5). */
const OPENED_FREERDP = "Opened in FreeRDP";

const saved = (mode: "embedded" | "native") => ({
  kind: "rdp",
  id: "r1",
  name: "build box",
  folder: "",
  host: "10.0.0.7",
  username: "admin",
  domain: "CORP",
  mode,
});
/** The target the backend gets for "build box" (R1 defaults; jsdom's pixel ratio of 1 is 100 %). */
const target = (mode: "embedded" | "native") => ({
  type: "rdp",
  host: "10.0.0.7",
  port: 3389,
  username: "admin",
  domain: "CORP",
  adminSession: false,
  resolution: "fit",
  scale: 100,
  mode,
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: false,
});
const rdpTab = { source: { sessionId: "r1" }, layout: { kind: "pane", id: "pane-1" }, focused: "pane-1", panes: {} };

type Launch = (request: Record<string, unknown>) => unknown;

/** Starts with "build box" saved in `mode`; `launch` answers rdp_launch_native (throwing is an error). */
async function start(
  mode: "embedded" | "native",
  launch: Launch,
  options: { client?: unknown; clientPath?: string; tabs?: unknown[]; sessions?: unknown[]; folders?: string[] } = {},
) {
  const { client = FREERDP, clientPath = "", tabs = [], sessions = [saved(mode)], folders = [] } = options;
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === "settings_load") return JSON.stringify({ ...DEFAULT_SETTINGS, restoreTabs: true, rdpClientPath: clientPath });
    if (cmd === "sessions_load") return JSON.stringify({ version: 1, folders, sessions });
    if (cmd === "tabs_state_load") return tabs.length ? JSON.stringify({ version: 1, active: 0, tabs }) : null;
    if (cmd === "secret_exists") return true;
    if (cmd === "rdp_connect") return { id: "rdp:test", video: { port: 4000, token: "ab".repeat(32) } };
    if (cmd === "rdp_native_client") return client;
    if (cmd === "rdp_launch_native") return launch((args as { request: Record<string, unknown> }).request);
    return cmd.endsWith("_list") ? [] : null;
  });
  render(<App />);
  if (tabs[0] === rdpTab) await screen.findByText(CONNECTED);
  await settle();
}

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const calls = (cmd: string) => vi.mocked(invoke).mock.calls.filter(([c]) => c === cmd);
const launches = () => calls("rdp_launch_native").map(([, args]) => args);
const rdpPanes = () => document.querySelectorAll(".rdp-pane").length;
const showSessions = async () => {
  fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));
  return screen.findByTitle("rdp CORP\\admin@10.0.0.7:3389");
};
const notice = () => document.querySelector(".notice-toast__text")?.textContent ?? null;
const passed = (client = FREERDP) => async () => ({ client, credentials: "passed" });
/** The early-exit notice's text (its own card: an opened notice may show beside it). */
const exitNotice = () => document.querySelector("[data-rdp-native-exit] .notice-toast__text")?.textContent ?? null;
/** The handler the app registered for `event`, as this window receives it. */
const listenerFor = (event: string) => listeners.registered.filter((entry) => entry.event === event).slice(-1)[0];
const emitExit = async (payload: unknown) => {
  const entry = listenerFor("rdp-native-exited");
  await act(async () => entry.handler({ payload }));
  await settle();
};

describe("a native-mode RDP session (R15)", () => {
  it("opens in the native client with no tab and says where it opened", async () => {
    await start("native", passed());
    fireEvent.doubleClick(await showSessions());
    await settle();
    expect(launches()).toEqual([{ request: { target: target("native"), sessionId: "r1" } }]);
    expect(rdpPanes()).toBe(0);
    expect(notice()).toBe(OPENED_FREERDP);
  });

  it("says when Windows uses the credential already saved for the host, or when the client asks", async () => {
    const mstsc = { label: "Remote Desktop Connection", path: "C:\\Windows\\System32\\mstsc.exe" };
    await start("native", async () => ({ client: mstsc, credentials: "existing" }));
    fireEvent.doubleClick(await showSessions());
    await settle();
    expect(notice()).toBe(
      "Opened in Remote Desktop Connection. It signs in with the credential already saved in Windows for this host, not the password given here.",
    );
    cleanup();
    await start("native", async () => ({ client: { label: "Remmina", path: "/usr/bin/remmina" }, credentials: "prompt" }));
    fireEvent.doubleClick(await showSessions());
    await settle();
    expect(notice()).toBe("Opened in Remmina. It asks for the password itself.");
  });

  it("passes the client set in Settings → Connections", async () => {
    await start("native", passed(), { clientPath: "/opt/freerdp/xfreerdp3" });
    expect(calls("rdp_native_client").slice(-1)[0]).toEqual(["rdp_native_client", { clientPath: "/opt/freerdp/xfreerdp3" }]);
    fireEvent.doubleClick(await showSessions());
    await settle();
    expect(launches()).toEqual([
      { request: { target: target("native"), sessionId: "r1", clientPath: "/opt/freerdp/xfreerdp3" } },
    ]);
  });

  it("opens embedded with a notice when no client is found (R16)", async () => {
    await start("native", async () => {
      throw { kind: "noClient" };
    }, { client: null });
    fireEvent.doubleClick(await showSessions());
    expect(await screen.findByText(CONNECTED)).toBeTruthy();
    expect(rdpPanes()).toBe(1);
    expect(notice()).toBe(`build box opened in a PlexusTerm tab. ${NO_CLIENT}`);
  });

  it("shows any other error translated, and opens no tab", async () => {
    await start("native", async () => {
      throw { kind: "launch", message: "permission denied" };
    });
    fireEvent.doubleClick(await showSessions());
    await settle();
    expect(notice()).toBe("The RDP client could not be started: permission denied");
    expect(rdpPanes()).toBe(0);
  });
});

describe("a client that cannot ask for the password (passwordRequired)", () => {
  it("asks for it once with the password prompt and retries with it, never offering to save it", async () => {
    let n = 0;
    await start("native", async () => {
      n += 1;
      if (n === 1) throw { kind: "passwordRequired" };
      return { client: FREERDP, credentials: "passed" };
    });
    fireEvent.doubleClick(await showSessions());
    const field = await screen.findByLabelText("Password");
    expect(screen.getByRole("heading", { name: "Password for CORP\\admin@10.0.0.7" })).toBeTruthy();
    expect(screen.queryByLabelText("Save password in the system keyring")).toBeNull();
    fireEvent.change(field, { target: { value: "s3cret" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await settle();
    expect(launches()).toEqual([
      { request: { target: target("native"), sessionId: "r1" } },
      { request: { target: target("native"), sessionId: "r1", password: "s3cret" } },
    ]);
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(notice()).toBe(OPENED_FREERDP);
    // The password went to the backend once, in that launch, and nowhere else (no keyring, no storage).
    const withPassword = vi.mocked(invoke).mock.calls.filter(([, args]) => JSON.stringify(args ?? null).includes("s3cret"));
    expect(withPassword).toEqual([calls("rdp_launch_native")[1]]);
  });

  it("retries only once: a second refusal is shown, not asked again", async () => {
    await start("native", async () => {
      throw { kind: "passwordRequired" };
    });
    fireEvent.doubleClick(await showSessions());
    fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await settle();
    expect(launches()).toHaveLength(2);
    expect(screen.queryByLabelText("Password")).toBeNull();
    // PlexusTerm does not ask again, so the message does not tell the user to type it when asked.
    expect(notice()).toBe("FreeRDP still has no password for this session. Open the session again to type it.");
  });

  it("does nothing more when the prompt is cancelled", async () => {
    await start("native", async () => {
      throw { kind: "passwordRequired" };
    });
    fireEvent.doubleClick(await showSessions());
    await screen.findByLabelText("Password");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await settle();
    expect(launches()).toHaveLength(1);
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(notice()).toBeNull();
  });
});

describe("Connect all on a folder of native sessions that each need a password (B1)", () => {
  const lab = [
    { ...saved("native"), id: "r1", name: "build box", folder: "lab" },
    { ...saved("native"), id: "r2", name: "test box", folder: "lab", host: "10.0.0.8" },
  ];
  const connectAll = async () => {
    fireEvent.click(screen.getByRole("tab", { name: "Sessions" }));
    fireEvent.contextMenu(await screen.findByText("lab"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Connect all (2)" }));
    await settle();
  };
  const answer = async (password: string) => {
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: password } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await settle();
  };
  const needsPassword: Launch = (request) => {
    if (!request.password) throw { kind: "passwordRequired" };
    return { client: FREERDP, credentials: "passed" };
  };
  const hostOf = (args: unknown) => (args as { request: { target: { host: string } } }).request.target.host;
  const typed = () =>
    launches()
      .filter((args) => (args as { request: { password?: string } }).request.password)
      .map((args) => [hostOf(args), (args as { request: { password: string } }).request.password]);

  it("asks for each password in turn and launches each session with its own", async () => {
    await start("native", needsPassword, { sessions: lab, folders: ["lab"] });
    await connectAll();
    expect(screen.getByRole("heading", { name: "Password for CORP\\admin@10.0.0.7" })).toBeTruthy();
    await answer("one");
    expect(screen.getByRole("heading", { name: "Password for CORP\\admin@10.0.0.8" })).toBeTruthy();
    // The second prompt starts empty: the first password is not carried over.
    expect(screen.getByLabelText<HTMLInputElement>("Password").value).toBe("");
    await answer("two");
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(typed()).toEqual([
      ["10.0.0.7", "one"],
      ["10.0.0.8", "two"],
    ]);
    expect(launches()).toHaveLength(4);
    expect(notice()).toBe(OPENED_FREERDP);
  });

  it("still asks for the next one when one prompt is cancelled", async () => {
    await start("native", needsPassword, { sessions: lab, folders: ["lab"] });
    await connectAll();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await settle();
    expect(screen.getByRole("heading", { name: "Password for CORP\\admin@10.0.0.8" })).toBeTruthy();
    await answer("two");
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(typed()).toEqual([["10.0.0.8", "two"]]);
  });
});

describe("a native client that closes right away (T5, rdp-native-exited)", () => {
  const SETTING = "Allow logins without Network Level Authentication";
  const NLA = `The server may not support Network Level Authentication: if you trust it, turn on “${SETTING}” in this session.`;
  /** The backend's payload (native::EarlyExit), with `overrides`. */
  const sent = (overrides: Record<string, unknown> = {}) => ({
    client: "FreeRDP",
    code: 133,
    signal: null,
    seconds: 0.4,
    sessionId: "r1",
    ...overrides,
  });

  it("is heard in this window only, and no longer when the app goes away", async () => {
    await start("native", passed());
    const entry = listenerFor("rdp-native-exited");
    expect(entry.target).toBe("main");
    cleanup();
    expect(entry.stop).toHaveBeenCalled();
  });

  it("says which client closed, why, and points at the session's NLA setting, with an Edit action", async () => {
    await start("native", passed());
    fireEvent.doubleClick(await showSessions());
    await settle();
    // R15 keeps its own notice: the opened one no longer carries the NLA explanation.
    expect(notice()).toBe("Opened in FreeRDP");
    await emitExit(sent());
    expect(exitNotice()).toBe(`FreeRDP closed right away (exit 133). ${NLA}`);
    expect(notice()).toBe("Opened in FreeRDP");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await settle();
    expect(screen.getByRole("heading", { name: "Edit session" })).toBeTruthy();
    // The dialog now says what to change: the notice is gone.
    expect(exitNotice()).toBeNull();
  });

  it("says the server refused the security options when logins without NLA are allowed", async () => {
    await start("native", passed(), { sessions: [{ ...saved("native"), allowNonNla: true }] });
    fireEvent.doubleClick(await showSessions());
    await settle();
    await emitExit(sent());
    expect(exitNotice()).toBe(
      "FreeRDP closed right away (exit 133). The server refused the security options the RDP client offered.",
    );
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });

  it("names a signal, and guesses nothing for another exit code", async () => {
    await start("native", passed());
    await emitExit(sent({ code: null, signal: "SIGKILL" }));
    expect(exitNotice()).toBe("FreeRDP closed right away (signal SIGKILL).");
    await emitExit(sent({ code: 1 }));
    expect(exitNotice()).toBe("FreeRDP closed right away (exit 1).");
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });

  it("offers no Edit action when the launch had no saved session", async () => {
    await start("native", passed());
    await emitExit(sent({ sessionId: undefined }));
    expect(exitNotice()).toBe("FreeRDP closed right away (exit 133).");
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });

  it("shows nothing for a payload it cannot read", async () => {
    await start("native", passed());
    await emitExit({ client: 5 });
    expect(exitNotice()).toBeNull();
  });
});

describe("a client that cannot ask for the user name (usernameRequired)", () => {
  it("opens the session's edit dialog with a message", async () => {
    await start("native", async () => {
      throw { kind: "usernameRequired" };
    });
    fireEvent.doubleClick(await showSessions());
    await settle();
    expect(screen.getByRole("heading", { name: "Edit session" })).toBeTruthy();
    expect(screen.getByText("FreeRDP cannot ask for the user name: set one here, then open the session again.")).toBeTruthy();
    expect(rdpPanes()).toBe(0);
  });
});

describe("Open in native client from the menus (R15)", () => {
  it("opens an embedded-mode session in the native client from its session menu", async () => {
    await start("embedded", passed());
    fireEvent.contextMenu(await showSessions(), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in native client" }));
    await settle();
    expect(launches()).toEqual([{ request: { target: target("embedded"), sessionId: "r1" } }]);
    expect(rdpPanes()).toBe(0);
    expect(notice()).toBe(OPENED_FREERDP);
  });

  it("is greyed out with the R16 message when no client is found", async () => {
    await start("embedded", passed(), { client: null });
    fireEvent.contextMenu(await showSessions(), { clientX: 5, clientY: 5 });
    const item = screen.getByRole("menuitem", { name: "Open in native client" }) as HTMLButtonElement;
    expect([item.disabled, item.title]).toEqual([true, NO_CLIENT]);
  });

  it("opens a live RDP tab's desktop in the native client from its tab menu, keeping the tab", async () => {
    await start("embedded", passed(), { tabs: [rdpTab] });
    fireEvent.contextMenu(document.querySelector(".tabbar [role=tab]")!, { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open in native client" }));
    await settle();
    expect(launches()).toEqual([{ request: { target: target("embedded"), sessionId: "r1" } }]);
    expect(rdpPanes()).toBe(1);
    expect(notice()).toBe(OPENED_FREERDP);
  });
});
