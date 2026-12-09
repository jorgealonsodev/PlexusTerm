// @vitest-environment jsdom
/**
 * The native launcher's password queue (R17, B1): several launches of a client that cannot ask for
 * the password are asked for one at a time, in the order they asked, each retry carrying exactly
 * the password typed for that launch; a launch that needs none goes at once; nothing is kept, so a
 * relaunch asks again; and unmounting settles every launch still waiting.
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
const settle = (ms = 10) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

type Launch = ReturnType<typeof useNativeLauncher>["launch"];

/** Mounts the hook, answering each `rdp_launch_native` request with `answer`. */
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
  return {
    notices,
    launch: (host: string, handlers?: NativeLaunchHandlers) => ref.launch!(target(host), undefined, handlers),
  };
}

/** The launch each password was typed into, in the order the launches were retried. */
const typedPasswords = () =>
  vi
    .mocked(invoke)
    .mock.calls.map(([, args]) => (args as { request: { password?: string; target: RdpTarget } }).request)
    .filter((request) => request.password)
    .map((request) => [request.target.host, request.password]);

const heading = () => screen.getByRole("heading").textContent;

const answer = async (password: string) => {
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: password } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await settle();
};

describe("the native launcher's password queue (B1, R17)", () => {
  it("asks for four launches and one added mid-queue one at a time, each retry with its own password", async () => {
    const { launch } = mount(({ password }) => {
      if (!password) throw { kind: "passwordRequired" };
      return { client: FREERDP, credentials: "passed" };
    });
    let done = 0;
    const launches = ["a", "b", "c", "d"].map((host) => launch(host).then(() => void (done += 1)));

    await settle();
    const asked = [heading()];
    await answer("1");
    asked.push(heading());

    // One more launch asks for a password while the queue is being answered: it goes last.
    launches.push(launch("e").then(() => void (done += 1)));
    await settle();
    expect(heading()).toBe("Password for admin@b");

    await answer("2");
    asked.push(heading());
    await answer("3");
    asked.push(heading());
    await answer("4");
    asked.push(heading());
    await answer("5");
    await act(() => Promise.all(launches));

    expect(asked).toEqual([
      "Password for admin@a",
      "Password for admin@b",
      "Password for admin@c",
      "Password for admin@d",
      "Password for admin@e",
    ]);
    expect(done).toBe(5);
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(typedPasswords()).toEqual([
      ["a", "1"],
      ["b", "2"],
      ["c", "3"],
      ["d", "4"],
      ["e", "5"],
    ]);
  });

  it("settles every launch still waiting when the app goes away", async () => {
    const { launch } = mount(() => {
      throw { kind: "passwordRequired" };
    });
    let done = 0;
    const launches = ["a", "b", "c"].map((host) => launch(host).then(() => void (done += 1)));
    await settle();
    expect(heading()).toBe("Password for admin@a");

    cleanup();
    await act(() => Promise.all(launches));

    expect(done).toBe(3);
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("asks again for a relaunch after a success: the password is never kept", async () => {
    const { launch } = mount(({ password }) => {
      if (!password) throw { kind: "passwordRequired" };
      return { client: FREERDP, credentials: "passed" };
    });
    const first = launch("a");
    await settle();
    await answer("1");
    await act(() => first);
    expect(screen.queryByLabelText("Password")).toBeNull();

    const again = launch("a");
    await settle();
    expect(heading()).toBe("Password for admin@a");
    await answer("2");
    await act(() => again);

    expect(typedPasswords()).toEqual([
      ["a", "1"],
      ["a", "2"],
    ]);
  });

  it("lets a launch that needs no password go at once, while others wait for theirs", async () => {
    const { notices, launch } = mount(({ password, target: { host } }) => {
      if (host !== "c" && !password) throw { kind: "passwordRequired" };
      return { client: FREERDP, credentials: "passed" };
    });
    let cDone = false;
    const launches = [
      launch("a").then(() => undefined),
      launch("b").then(() => undefined),
      launch("c").then(() => void (cDone = true)),
    ];

    await settle();
    expect(cDone).toBe(true);
    expect(notices).toEqual(["Opened in FreeRDP"]);
    expect(heading()).toBe("Password for admin@a");

    await answer("1");
    await answer("2");
    await act(() => Promise.all(launches));

    expect(notices).toEqual(["Opened in FreeRDP", "Opened in FreeRDP", "Opened in FreeRDP"]);
    expect(typedPasswords()).toEqual([
      ["a", "1"],
      ["b", "2"],
    ]);
  });
});
