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
    hostInvalid:
      "The host can only contain letters, digits, dots, hyphens and underscores, and cannot start with a dot or hyphen (or be an IPv6 address)",
    tooLong:
      "The host can have at most 253 characters, and the user name, domain, gateway and gateway user name at most 256 each",
    gatewayInvalid: "Write the gateway as host[:port], with a port from 1 to 65535 (an IPv6 address with a port in brackets)",
    gatewayUserComma: "The gateway user name cannot contain a comma",
    mode: "Open in",
    modeEmbedded: "A PlexusTerm tab",
    modeNative: "The native RDP client",
  },
  /** Opening a session in the system's RDP client (R15–R17). */
  native: {
    open: "Open in native client",
    opened: "Opened in {client}",
    existingCredential:
      "Opened in {client}. It signs in with the credential already saved in Windows for this host, not the password given here.",
    clientPrompts: "Opened in {client}. It asks for the password itself.",
    openedEmbedded: "{name} opened in a PlexusTerm tab. {reason}",
    usernameRequiredEdit: "FreeRDP cannot ask for the user name: set one here, then open the session again.",
    /** The client failed at once and its window closed (`rdp-native-exited`); {setting} is the form's checkbox. */
    exit: {
      closedCode: "{client} closed right away (exit {code}).",
      closedSignal: "{client} closed right away (signal {signal}).",
      nlaRefused:
        "The server may not support Network Level Authentication: if you trust it, turn on “{setting}” in this session.",
      securityRefused: "The server refused the security options the RDP client offered.",
    },
    /** The session field named by an `invalidField` error. */
    fields: {
      host: "host",
      port: "port",
      username: "user name",
      domain: "domain",
      resolution: "resolution",
      scale: "scale",
      performance: "performance profile",
      gateway: "RD Gateway",
      gatewayUser: "gateway user name",
    },
    error: {
      invalidField: "The {field} of this session cannot be given to the RDP client: edit the session to correct it.",
      invalidSetting: "A setting of this session cannot be given to the RDP client: edit the session to correct it.",
      passwordLineBreak: "The password cannot contain a line break.",
      noClient: "No RDP client found. Install FreeRDP 3 (xfreerdp3) or set a client in Settings → Connections.",
      clientNotFound: "The RDP client {path} was not found. Check the path in Settings → Connections.",
      file: "The connection file for the RDP client could not be written: {message}",
      launch: "The RDP client could not be started: {message}",
      credential: "The password could not be handed to Remote Desktop Connection: {message}",
      passwordRequired: "FreeRDP cannot ask for the password: type it when PlexusTerm asks for it.",
      usernameRequired: "FreeRDP cannot ask for the user name: set one in the session.",
      passwordStillRequired: "FreeRDP still has no password for this session. Open the session again to type it.",
      gatewayPasswordRequired: "FreeRDP cannot ask for the gateway password: leave the gateway user name empty to sign in to the gateway as the session's user, or use another RDP client.",
      generic: "The session could not be opened in the RDP client.",
    },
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
