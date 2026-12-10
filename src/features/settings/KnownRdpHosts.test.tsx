// @vitest-environment jsdom
/**
 * Settings → Connections → Known RDP hosts (R6, R6b): the pinned certificate key of each host,
 * and Forget, which makes the next connection ask again (R6a). An unreadable list says so instead
 * of showing no pins.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { KnownRdpHosts } from "./KnownRdpHosts";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

afterEach(() => {
  cleanup();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async () => null);
});

const desk = {
  address: "desk.example:3389",
  spkiSha256: "C4:24:86:5A:D2:8F:1F:B8",
  subject: "CN=desk.example",
  firstSeen: 1_700_000_000,
};
const other = { ...desk, address: "win7:3390", subject: "CN=win7" };

function backend(hosts: unknown, forget: (address: string) => unknown = async () => true) {
  const forgotten: string[] = [];
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd === "rdp_known_hosts") return hosts;
    if (cmd === "rdp_forget_host") {
      const address = (args as { address: string }).address;
      forgotten.push(address);
      return forget(address);
    }
    return null;
  });
  return { forgotten };
}

const settle = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

describe("Settings → Known RDP hosts (R6, R6b)", () => {
  it("lists each pinned host with its fingerprint, subject and first trust", async () => {
    backend([desk, other]);
    render(<KnownRdpHosts active />);
    await settle();
    expect(screen.getByText("desk.example:3389")).toBeTruthy();
    // Both pinned hosts share the fingerprint fixture here.
    expect(screen.getAllByText(desk.spkiSha256)).toHaveLength(2);
    expect(screen.getByText(/CN=desk\.example/)).toBeTruthy();
    expect(screen.getByText("win7:3390")).toBeTruthy();
  });

  it("says when no host is trusted yet", async () => {
    backend([]);
    render(<KnownRdpHosts active />);
    await settle();
    expect(screen.getByText("No RDP host is trusted yet.")).toBeTruthy();
  });

  it("forgets a pin, so the next connection asks again (R6a)", async () => {
    const { forgotten } = backend([desk, other]);
    render(<KnownRdpHosts active />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Forget desk.example:3389" }));
    await settle();
    expect(forgotten).toEqual(["desk.example:3389"]);
    expect(screen.queryByText("desk.example:3389")).toBeNull();
    expect(screen.getByText("win7:3390")).toBeTruthy();
    expect(screen.getByText("Forgotten: the next connection asks again.")).toBeTruthy();
  });

  it("says so when the pin could not be forgotten", async () => {
    backend([desk], async () => {
      throw { kind: "knownHosts", reason: "unwritable" };
    });
    render(<KnownRdpHosts active />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Forget desk.example:3389" }));
    await settle();
    expect(screen.getByText("The pin could not be forgotten.")).toBeTruthy();
    expect(screen.getByText("desk.example:3389")).toBeTruthy();
  });

  it("shows a read failure instead of an empty list", async () => {
    backend(null);
    render(<KnownRdpHosts active />);
    await settle();
    expect(screen.getByText("The known RDP hosts could not be read.")).toBeTruthy();
    expect(screen.queryByText("No RDP host is trusted yet.")).toBeNull();
  });

  it("does not ask the backend before it is shown", async () => {
    backend([desk]);
    render(<KnownRdpHosts active={false} />);
    await settle();
    expect(vi.mocked(invoke).mock.calls).toEqual([]);
  });
});
