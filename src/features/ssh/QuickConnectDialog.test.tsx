// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuickConnectDialog } from "./QuickConnectDialog";

afterEach(cleanup);

describe("QuickConnectDialog", () => {
  const fill = () => {
    fireEvent.change(screen.getByLabelText("Remote host"), { target: { value: "u@h" } });
  };

  it("connects with a plain shell and no agent forwarding by default", () => {
    const onConnect = vi.fn();
    render(<QuickConnectDialog onConnect={onConnect} onCancel={() => {}} />);
    fill();
    fireEvent.click(screen.getByText("Connect"));
    const target = onConnect.mock.calls[0][0];
    expect(target).toMatchObject({ type: "ssh", host: "h", username: "u" });
    expect(target).not.toHaveProperty("forwardAgent");
    expect(target).not.toHaveProperty("tmuxSession");
  });

  it("connects with agent forwarding and the tmux session ticked", () => {
    const onConnect = vi.fn();
    render(<QuickConnectDialog onConnect={onConnect} onCancel={() => {}} />);
    fill();
    fireEvent.click(screen.getByLabelText("Forward SSH agent"));
    fireEvent.click(screen.getByLabelText("Keep the shell in tmux"));
    fireEvent.click(screen.getByText("Connect"));
    expect(onConnect.mock.calls[0][0]).toMatchObject({ forwardAgent: true, tmuxSession: "plexus" });
  });

  it("connects through the proxy command typed", () => {
    const onConnect = vi.fn();
    render(<QuickConnectDialog onConnect={onConnect} onCancel={() => {}} />);
    fill();
    fireEvent.change(screen.getByLabelText(/Proxy command/), { target: { value: "cloudflared access ssh --hostname %h" } });
    fireEvent.click(screen.getByText("Connect"));
    expect(onConnect.mock.calls[0][0]).toMatchObject({ proxyCommand: "cloudflared access ssh --hostname %h" });
  });
});

describe("QuickConnectDialog protocol selector (R3b)", () => {
  const protocol = () => screen.getByLabelText<HTMLSelectElement>("Protocol");
  const chooseRdp = () => fireEvent.change(protocol(), { target: { value: "rdp" } });
  const address = () => screen.getByLabelText<HTMLInputElement>("Address");

  it("starts on SSH and offers SSH, RDP and VNC", () => {
    render(<QuickConnectDialog onConnect={vi.fn()} onCancel={() => {}} />);
    expect(protocol().value).toBe("ssh");
    expect(Array.from(protocol().options).map((o) => [o.value, o.text])).toEqual([
      ["ssh", "SSH"],
      ["rdp", "RDP"],
      ["vnc", "VNC"],
    ]);
    expect(screen.getByRole("heading").textContent).toBe("SSH session");
    expect(screen.queryByLabelText("Address")).toBeNull();
  });

  it("connects to an RDP desktop from [DOMAIN\\]user@host[:port], with the R1 defaults", () => {
    const onConnect = vi.fn();
    render(<QuickConnectDialog onConnect={onConnect} onCancel={() => {}} />);
    chooseRdp();
    expect(screen.getByRole("heading").textContent).toBe("RDP session");
    expect(screen.queryByLabelText("Remote host")).toBeNull();
    expect(address().placeholder).toBe("DOMAIN\\user@host:port");
    expect(document.activeElement).toBe(address());
    fireEvent.change(address(), { target: { value: "CORP\\admin@[2001:db8::5]:3390" } });
    fireEvent.click(screen.getByText("Connect"));
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(onConnect.mock.calls[0][0]).toEqual({
      type: "rdp",
      host: "2001:db8::5",
      port: 3390,
      username: "admin",
      domain: "CORP",
      adminSession: false,
      resolution: "fit",
      scale: 100,
      mode: "embedded",
      performance: "auto",
      clipboard: true,
      audio: false,
      allowNonNla: false,
    });
  });

  it("shows the exact error for an invalid address, connects to nothing and keeps the text", () => {
    const onConnect = vi.fn();
    render(<QuickConnectDialog onConnect={onConnect} onCancel={() => {}} />);
    chooseRdp();
    fireEvent.change(address(), { target: { value: "CORP\\@win" } });
    fireEvent.click(screen.getByText("Connect"));
    expect(screen.getByRole("alert").textContent).toBe("Write the address as [DOMAIN\\]user@host[:port]");
    expect(address().value).toBe("CORP\\@win");
    expect(onConnect).not.toHaveBeenCalled();
  });

  it("refuses a malformed host with the address error and connects to nothing (R3-001)", () => {
    const onConnect = vi.fn();
    render(<QuickConnectDialog onConnect={onConnect} onCancel={() => {}} />);
    chooseRdp();
    for (const text of ["win:33:90", "my host", "fe80::1]:3390"]) {
      fireEvent.change(address(), { target: { value: text } });
      fireEvent.click(screen.getByText("Connect"));
      expect(screen.getByRole("alert").textContent, text).toBe("Write the address as [DOMAIN\\]user@host[:port]");
      expect(address().value).toBe(text);
    }
    expect(onConnect).not.toHaveBeenCalled();
  });

  it("opens on RDP when asked to", () => {
    render(<QuickConnectDialog initialProtocol="rdp" onConnect={vi.fn()} onCancel={() => {}} />);
    expect(protocol().value).toBe("rdp");
    expect(address()).toBeTruthy();
  });

  it("keeps the SSH form as it was when switching back", () => {
    const onConnect = vi.fn();
    render(<QuickConnectDialog onConnect={onConnect} onCancel={() => {}} />);
    fireEvent.change(screen.getByLabelText("Remote host"), { target: { value: "u@h" } });
    chooseRdp();
    fireEvent.change(protocol(), { target: { value: "ssh" } });
    fireEvent.click(screen.getByText("Connect"));
    expect(onConnect.mock.calls[0][0]).toMatchObject({ type: "ssh", host: "h", username: "u" });
  });
});

describe("QuickConnectDialog VNC (S20a)", () => {
  const protocol = () => screen.getByLabelText<HTMLSelectElement>("Protocol");
  const chooseVnc = () => fireEvent.change(protocol(), { target: { value: "vnc" } });
  const address = () => screen.getByLabelText<HTMLInputElement>("Address");

  it("connects to a VNC desktop from the address typed, with the R1 defaults", () => {
    const onConnect = vi.fn();
    render(<QuickConnectDialog onConnect={onConnect} onCancel={() => {}} />);
    chooseVnc();
    expect(screen.getByRole("heading").textContent).toBe("VNC session");
    expect(screen.queryByLabelText("Remote host")).toBeNull();
    expect(address().placeholder).toBe("host, host:1, host::5901 or [::1]:2");
    expect(document.activeElement).toBe(address());
    fireEvent.change(address(), { target: { value: "[::1]:2" } });
    fireEvent.click(screen.getByText("Connect"));
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(onConnect.mock.calls[0][0]).toEqual({
      type: "vnc",
      host: "::1",
      port: 5902,
      mode: "embedded",
      security: "auto",
      quality: "auto",
      viewOnly: false,
      sharedSession: true,
      clipboard: true,
      scaling: "remote",
    });
  });

  it("shows the exact address error, connects to nothing and keeps the text", () => {
    const onConnect = vi.fn();
    render(<QuickConnectDialog onConnect={onConnect} onCancel={() => {}} />);
    chooseVnc();
    for (const text of ["my host", "desk:100", "desk::70000", "[desk]:1"]) {
      fireEvent.change(address(), { target: { value: text } });
      fireEvent.click(screen.getByText("Connect"));
      expect(screen.getByRole("alert").textContent?.trim(), text).not.toBe("");
      expect(address().value).toBe(text);
    }
    expect(onConnect).not.toHaveBeenCalled();
  });

  it("tells the display-number mistake from a port out of range", () => {
    render(<QuickConnectDialog initialProtocol="vnc" onConnect={vi.fn()} onCancel={() => {}} />);
    fireEvent.change(address(), { target: { value: "desk:100" } });
    fireEvent.click(screen.getByText("Connect"));
    expect(screen.getByRole("alert").textContent).toBe("A display number must be from 0 to 99: write host::port for a raw port");
    fireEvent.change(address(), { target: { value: "desk::70000" } });
    fireEvent.click(screen.getByText("Connect"));
    expect(screen.getByRole("alert").textContent).toBe("Port must be a number between 1 and 65535");
  });

  it("opens on VNC when asked to, and keeps the RDP address apart", () => {
    render(<QuickConnectDialog initialProtocol="vnc" onConnect={vi.fn()} onCancel={() => {}} />);
    expect(protocol().value).toBe("vnc");
    fireEvent.change(address(), { target: { value: "desk" } });
    fireEvent.change(protocol(), { target: { value: "rdp" } });
    expect(address().value).toBe("");
  });
});
