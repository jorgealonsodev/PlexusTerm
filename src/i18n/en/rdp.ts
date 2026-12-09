/** Remote desktop (RDP) sessions: their form, quick connect, tabs, and the features they keep out of. */
export const rdp = {
  /** Shown on terminal-only features (Share, Open in new window, macros…) for a remote desktop tab. */
  terminalOnly: "Not available for remote desktops",
  view: {
    label: "Remote desktop {address}",
    notYet: "Remote desktop connections are not available in this version yet.",
  },
  form: {
    host: "Remote host",
    hostPlaceholder: "host or DOMAIN\\user@host:port",
    namePlaceholder: "DOMAIN\\user@host",
    domain: "Domain (optional)",
    resolution: "Resolution",
    fit: "Fit to the pane",
    fixed: "Fixed size",
    width: "Width",
    height: "Height",
    scale: "Scale",
    scaleAuto: "Follow the screen",
    performance: "Performance profile",
    performanceAuto: "Automatic",
    performanceLan: "LAN",
    performanceBroadband: "Broadband",
    performanceLow: "Low bandwidth",
    adminSession: "Connect to the admin (console) session",
    clipboard: "Share the clipboard",
    allowNonNla: "Allow logins without Network Level Authentication",
    nonNlaWarning: "The password is typed on the remote login screen; the server sees it before authenticating you.",
    gateway: "RD Gateway (native client only)",
    gatewayUser: "Gateway user name",
    passwordNote: "The password is never saved with the session: it is asked when you connect.",
    addressInvalid: "Write the address as [DOMAIN\\]user@host[:port]",
    controlCharacters: "The fields cannot contain control characters such as tabs or line breaks",
    invalidValue: "A setting holds a value this version cannot save",
    usernameBackslash: "The user name cannot contain \\: write the domain in the Domain field",
    domainInvalid: "The domain cannot contain \\ or @",
    sizeRange: "Width and height must be whole numbers from {min} to {max}",
  },
  quickConnect: {
    protocol: "Protocol",
    title: "RDP session",
    address: "Address",
    addressPlaceholder: "DOMAIN\\user@host:port",
  },
  /** The sessions .ini import (shown in its preview). */
  import: {
    skippedInvalid: "RDP sessions with an invalid address, port or user name",
  },
  palette: {
    newConnection: "New RDP connection",
  },
};
