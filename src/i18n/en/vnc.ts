/** Remote desktop (VNC) sessions: their form, quick connect, and the pane V1 saves them for. */
export const vnc = {
  /** The pane of a VNC tab, until the embedded viewer arrives (V2–V4). */
  view: {
    placeholder:
      "This VNC session is saved and ready. The pane that shows its picture arrives with the VNC viewer, in a later version.",
  },
  form: {
    host: "Remote host",
    hostPlaceholder: "host, host:1, host::5901 or [::1]:2",
    namePlaceholder: "host, host:1, host::5901 or [::1]:2",
    username: "User name (optional)",
    mode: "Open in",
    modeEmbedded: "A PlexusTerm tab",
    modeNative: "The native VNC client",
    security: "Security",
    securityAuto: "Automatic (the strongest the server offers)",
    securityTls: "TLS",
    securitySshTunnel: "Through an SSH session",
    securityNone: "No encryption",
    securityNoneWarning:
      "Without encryption, anyone on the network can see the screen and everything typed into it. Allow it only on a network you trust.",
    tunnel: "SSH session for the tunnel",
    tunnelNone: "Choose a saved SSH session",
    tunnelDetail:
      "The remote computer reaches its own loopback, so the host above is read from the SSH server, not from this computer.",
    quality: "Quality",
    qualityAuto: "Automatic",
    qualityLan: "Best (LAN)",
    qualityBroadband: "Balanced",
    qualityLow: "Fastest (slow link)",
    scaling: "Scaling",
    scalingRemote: "Resize the remote desktop",
    scalingFit: "Scale to the pane",
    scalingNone: "1:1 pixels",
    viewOnly: "View only (send no keyboard or mouse input)",
    sharedSession: "Keep other viewers connected (shared session)",
    clipboard: "Share the clipboard",
    passwordNote:
      "The password is never saved with the session: it is asked when you connect. VNC authentication only uses its first 8 characters.",
    addressInvalid: "Write the address as host, host:display, host::port or [IPv6]:display",
    displayRange: "A display number must be from 0 to 99: write host::port for a raw port",
    controlCharacters: "The fields cannot contain control characters such as tabs or line breaks",
    invalidValue: "A setting holds a value this version cannot save",
    tunnelRequired: "Choose the saved SSH session the tunnel goes through",
    tunnelMissing: "The SSH session used for this tunnel no longer exists",
  },
  quickConnect: {
    title: "VNC session",
    address: "Address",
    addressPlaceholder: "host, host:1, host::5901 or [::1]:2",
  },
  palette: {
    newConnection: "New VNC connection",
  },
};
