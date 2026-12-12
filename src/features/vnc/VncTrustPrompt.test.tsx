// @vitest-environment jsdom
/**
 * V7 (R5, R6a, R6b): the three prompts a VNC pane shows before it trusts a server's certificate.
 * The first-use prompt names the certificate and its SPKI fingerprint, the changed-certificate
 * prompt shows both fingerprints with Cancel as the default, and the downgrade prompt warns that a
 * pinned server stopped offering encryption. Nothing is stored until the user chooses.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VncCertificateInfo } from "./vncSession";
import { VncCertificateChangedPrompt, VncDowngradePrompt, VncTrustPrompt } from "./VncTrustPrompt";

afterEach(cleanup);

const certificate: VncCertificateInfo = {
  subject: "CN=box.example",
  issuer: "CN=box.example",
  notBefore: "2026-01-01",
  notAfter: "2027-01-01",
  selfSigned: true,
};

const handlers = () => ({ onTrust: vi.fn(), onCancel: vi.fn(), onForgetAndTrust: vi.fn(), onForget: vi.fn() });

describe("the first-use certificate prompt (R6a)", () => {
  it("names the address, the certificate and its SPKI fingerprint", () => {
    const { onTrust, onCancel } = handlers();
    render(
      <VncTrustPrompt
        address="10.0.0.5:5901"
        certificate={certificate}
        fingerprint="AA:BB:CC:DD"
        onTrust={onTrust}
        onCancel={onCancel}
      />,
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText(/10\.0\.0\.5:5901/)).toBeTruthy();
    // Subject and issuer of this self-signed certificate are the same name.
    expect(screen.getAllByText("CN=box.example")).toHaveLength(2);
    expect(screen.getByText("2026-01-01 to 2027-01-01")).toBeTruthy();
    expect(screen.getByText("AA:BB:CC:DD")).toBeTruthy();
    expect(screen.getByText(/self-signed/)).toBeTruthy();
    fireEvent.click(screen.getByText("Trust and connect"));
    expect(onTrust).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Cancel"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("says when another authority issued the certificate", () => {
    const { onTrust, onCancel } = handlers();
    render(
      <VncTrustPrompt
        address="10.0.0.5:5901"
        certificate={{ ...certificate, issuer: "CN=Lab CA", selfSigned: false }}
        fingerprint="AA:BB"
        onTrust={onTrust}
        onCancel={onCancel}
      />,
    );
    expect(screen.getByText(/issued by another authority/)).toBeTruthy();
  });
});

describe("the changed-certificate prompt (R6b)", () => {
  it("shows the expected and the received fingerprint, with Cancel as the default", () => {
    const { onForgetAndTrust, onCancel } = handlers();
    render(
      <VncCertificateChangedPrompt
        address="10.0.0.5:5901"
        expected="AA:BB"
        received="CC:DD"
        onForgetAndTrust={onForgetAndTrust}
        onCancel={onCancel}
      />,
    );
    expect(screen.getByText(/has changed/)).toBeTruthy();
    expect(screen.getByText("AA:BB")).toBeTruthy();
    expect(screen.getByText("CC:DD")).toBeTruthy();
    expect(screen.getByText(/stores nothing until you choose/)).toBeTruthy();
    const buttons = screen.getAllByRole("button");
    // Cancel is offered first and takes the focus: the safe choice is the default one.
    expect(buttons[0].textContent).toBe("Cancel");
    expect(buttons[0].hasAttribute("autofocus") || document.activeElement === buttons[0]).toBe(true);
    fireEvent.click(screen.getByText("Forget old key and trust new"));
    expect(onForgetAndTrust).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Cancel"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe("the downgrade prompt (R5)", () => {
  it("warns about interception and offers Forget pin only as an explicit choice", () => {
    const { onForget, onCancel } = handlers();
    render(<VncDowngradePrompt address="10.0.0.5:5901" onForget={onForget} onCancel={onCancel} />);
    expect(screen.getByText(/no longer offers encryption/)).toBeTruthy();
    expect(screen.getByText(/intercepting/)).toBeTruthy();
    expect(screen.getByText(/reconfigured the server/)).toBeTruthy();
    const buttons = screen.getAllByRole("button");
    expect(buttons[0].textContent).toBe("Cancel");
    fireEvent.click(screen.getByText("Forget pin"));
    expect(onForget).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Cancel"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
