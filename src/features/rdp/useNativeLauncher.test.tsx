// @vitest-environment jsdom
/**
 * The native launcher hook (R15–R17): several launches waiting for a password are asked for in
 * turn (none is dropped or left pending), and the texts shown when there is no dialog to point at.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { RdpTarget } from "../sessions/types";
import { useNativeLauncher, type NativeLaunchHandlers } from "./useNativeLauncher";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockReset();
});

const target = (host: string): RdpTarget => ({
  type: "rdp",
  host,
  port: 3389,
  username: "admin",
  adminSession: false,
  resolution: "fit",
  scale: 100,
  mode: "native",
  performance: "auto",
  clipboard: true,
  audio: false,
  allowNonNla: true,
});
const FREERDP = { label: "FreeRDP", path: "/usr/bin/xfreerdp3" };
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 10)));

type Launch = ReturnType<typeof useNativeLauncher>["launch"];

function mount(answer: (request: { password?: string; target: RdpTarget }) => unknown) {
  vi.mocked(invoke).mockImplementation(async (_cmd: string, args?: unknown) =>
    answer((args as { request: { password?: string; target: RdpTarget } }).request),
  );
  const notices: string[] = [];
  const ref: { launch?: Launch } = {};
  function Harness() {
    const launcher = useNativeLauncher("", (text) => notices.push(text));
    ref.launch = launcher.launch;
    return <>{launcher.prompt}</>;
  }
  render(<Harness />);
  return { notices, launch: (host: string, handlers?: NativeLaunchHandlers) => ref.launch!(target(host), undefined, handlers) };
}

const answer = async (password: string) => {
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: password } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await settle();
};

describe("several launches that need a password (B1)", () => {
  it("asks for each in turn and resolves every launch", async () => {
    const { notices, launch } = mount(({ password }) => {
      if (!password) throw { kind: "passwordRequired" };
      return { client: FREERDP, credentials: "passed" };
    });
    let done = 0;
    const all = ["a", "b", "c"].map((host) => launch(host).then(() => void (done += 1)));
    await settle();
    expect(screen.getAllByRole("heading")).toHaveLength(1);
    expect(screen.getByRole("heading").textContent).toBe("Password for admin@a");
    await answer("1");
    expect(screen.getByRole("heading").textContent).toBe("Password for admin@b");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await settle();
    expect(screen.getByRole("heading").textContent).toBe("Password for admin@c");
    await answer("3");
    await act(() => Promise.all(all));
    expect(done).toBe(3);
    expect(screen.queryByLabelText("Password")).toBeNull();
    const typed = vi
      .mocked(invoke)
      .mock.calls.map(([, args]) => (args as { request: { password?: string; target: RdpTarget } }).request)
      .filter((request) => request.password)
      .map((request) => [request.target.host, request.password]);
    expect(typed).toEqual([
      ["a", "1"],
      ["c", "3"],
    ]);
    expect(notices).toEqual(["Opened in FreeRDP", "Opened in FreeRDP"]);
  });

  it("ends launches still waiting as cancelled when the app goes away, so none stays pending", async () => {
    const { notices, launch } = mount(() => {
      throw { kind: "passwordRequired" };
    });
    let done = 0;
    const all = [launch("a").then(() => void (done += 1)), launch("b").then(() => void (done += 1))];
    await settle();
    cleanup();
    await act(() => Promise.all(all));
    expect(done).toBe(2);
    expect(notices).toEqual([]);
  });

  it("settles a refusal that arrives after the app went away, without asking for a password", async () => {
    let refuse!: () => void;
    const slow = new Promise<unknown>((_resolve, reject) => {
      refuse = () => reject({ kind: "passwordRequired" });
    });
    const { notices, launch } = mount(() => slow);
    let done = false;
    const started = launch("a").then(() => void (done = true));
    await settle();
    cleanup();
    await act(async () => {
      refuse();
      await started;
    });
    // No prompt is enqueued for a hook that is gone, and the launch's promise still settles.
    expect(done).toBe(true);
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(notices).toEqual([]);
  });

  it("does not tell the user to type the password when asked after the retry was refused too", async () => {
    const { notices, launch } = mount(() => {
      throw { kind: "passwordRequired" };
    });
    const done = launch("a");
    await settle();
    await answer("x");
    await act(() => done);
    expect(notices).toEqual(["FreeRDP still has no password for this session. Open the session again to type it."]);
  });
});

describe("a client that needs a user name (usernameRequired)", () => {
  it("shows the session-level text, not one pointing 'here', when no dialog opened", async () => {
    const { notices, launch } = mount(() => {
      throw { kind: "usernameRequired" };
    });
    await act(() => launch("a", { onUsernameRequired: () => false }));
    expect(notices).toEqual(["FreeRDP cannot ask for the user name: set one in the session."]);
  });

  it("gives the dialog the text pointing at its user name field when it opens one", async () => {
    const { notices, launch } = mount(() => {
      throw { kind: "usernameRequired" };
    });
    const shown: string[] = [];
    await act(() => launch("a", { onUsernameRequired: (message) => (shown.push(message), true) }));
    expect(shown).toEqual(["FreeRDP cannot ask for the user name: set one here, then open the session again."]);
    expect(notices).toEqual([]);
  });
});
