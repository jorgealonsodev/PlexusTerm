/** Remote desktop (VNC) sessions: their form, quick connect, the embedded pane and its errors. */
export const vnc = {
  /** The embedded pane of a VNC tab (V4). Texts it shares with RDP's pane come from `rdp.view`. */
  view: {
    label: "VNC desktop {address}",
    desktop: "VNC remote desktop",
    /** The hidden field that holds the keyboard while the pane has it (R11). */
    keyboard: "VNC desktop keyboard",
    /** V3–V9: the embedded VNC viewer ships as a preview. */
    preview: "Preview",
    previewDetail:
      "The embedded VNC viewer is a preview: encryption, the shared clipboard, quality and scaling controls and the status display arrive in later versions.",
    /** R13: a view-only session sends no input. */
    viewOnly: "View only: this session sends no keyboard or mouse input.",
    closed: "The VNC session ended.",
    disconnected: "Disconnected. The remote desktop keeps running.",
    videoClosed: "The connection that carries the remote desktop's picture closed, so PlexusTerm disconnected.",
  },
  /** Why a VNC connection failed (`VncError` in src-tauri/src/vnc/mod.rs). */
  error: {
    invalidField: "A field of this session is not valid. Edit the session and try again.",
    passwordRequired: "The password is needed to connect.",
    authFailed: "The password is incorrect.",
    authFailedReason: "The password is incorrect. The server said: {reason}",
    unsupportedSecurity:
      "This server asks for {name} authentication, which PlexusTerm does not support. Open it in the native client.",
    insecurePeer:
      "This connection would not be encrypted, and the server is not on a private network, so PlexusTerm did not connect. Connect through an SSH session, or set the session's Security to No encryption if you trust every network in between.",
    encryptionRequired:
      "This session asks for TLS encryption, which PlexusTerm does not offer for VNC yet. Connect through an SSH session, or use Automatic security on a private network.",
    sshTunnelUnavailable: "Connecting to VNC through an SSH session is not available in this version yet.",
    unavailable: "This session needs a feature PlexusTerm does not offer for VNC yet.",
    unreachable: "The server could not be reached: {reason}",
    protocol: "The server sent something PlexusTerm cannot read, so the session ended.",
    connection: "The connection to the server was lost.",
    alreadyOpen: "This remote desktop is already open.",
    cancelled: "The connection was cancelled.",
    video: "The connection that carries the remote desktop's picture could not be opened.",
    generic: "The VNC connection failed.",
  },
  /** R14b: Send keys, from the tab menu and the palette. */
  sendKeys: {
    palette: "Send {keys} to the remote desktop",
    notConnected: "{keys} was not sent: the remote desktop is not connected.",
    viewOnly: "{keys} was not sent: this session is view only.",
  },
  /** A VNC tab's menu, whose entries are shared with RDP's. */
  tab: {
    signOutUnavailable:
      "A VNC session cannot sign out of the remote computer. Use Disconnect, and sign out on the remote desktop itself if you need to.",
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
