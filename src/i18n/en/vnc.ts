/** Remote desktop (VNC) sessions: their form, quick connect, the embedded pane and its errors. */
export const vnc = {
  /** The embedded pane of a VNC tab (V4). Texts it shares with RDP's pane come from `rdp.view`. */
  view: {
    label: "VNC desktop {address}",
    desktop: "VNC remote desktop",
    /** The hidden field that holds the keyboard while the pane has it (R11). */
    keyboard: "VNC desktop keyboard",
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
    unknownHost: "The certificate of this server is not known yet, so PlexusTerm did not connect.",
    certificateChanged:
      "The server's certificate key changed. Expected fingerprint: {old}. Received fingerprint: {new}. PlexusTerm did not connect.",
    certificateUnreadable: "The server's certificate cannot be read, so it cannot be pinned and PlexusTerm did not connect.",
    knownHosts:
      "The list of known VNC hosts cannot be read or written. Fix or remove vnc_known_hosts.json in the PlexusTerm settings folder.",
    downgrade:
      "This server used to offer encryption and no longer does. Someone may be intercepting the connection, so PlexusTerm did not connect.",
    tls: "The secure connection could not be established: the server's TLS settings may be too old, or the connection was cut.",
    insecurePeer:
      "This connection would not be encrypted, and the server is not on a private network, so PlexusTerm did not connect. Connect through an SSH session, or set the session's Security to No encryption if you trust every network in between.",
    encryptionRequired:
      "This session asks for TLS encryption, which PlexusTerm does not offer for VNC yet. Connect through an SSH session, or use Automatic security on a private network.",
    sshTunnelUnavailable: "Connecting to VNC through an SSH session is not available in this version yet.",
    unavailable: "This session needs a feature PlexusTerm does not offer for VNC yet.",
    /** R5a: the tunnel's own failures, named by the SSH step that failed (`sshTunnel`). */
    sshHostKey: "The SSH host {host} is not known yet (fingerprint {fingerprint}), so the VNC connection was not opened.",
    sshHostKeyChanged:
      "The SSH host key of {host} has changed ({fingerprint}), so PlexusTerm refused the tunnel. Check ~/.ssh/known_hosts, or ask whoever runs the SSH server.",
    sshAuthFailed: "The SSH session used for this tunnel refused the login.",
    unreachable: "The server could not be reached: {reason}",
    protocol: "The server sent something PlexusTerm cannot read, so the session ended.",
    connection: "The connection to the server was lost.",
    alreadyOpen: "This remote desktop is already open.",
    cancelled: "The connection was cancelled.",
    screenshot: "The screenshot could not be saved.",
    video: "The connection that carries the remote desktop's picture could not be opened.",
    generic: "The VNC connection failed.",
  },
  /** R5, R6a–R6b: trusting a server's certificate, refusing a changed one and a downgrade. */
  trust: {
    title: "The certificate of {address} is not known yet",
    body: "PlexusTerm remembers the certificate key of every VNC server it connects to. This is the first connection to this one: check the details before trusting it.",
    subject: "Subject",
    issuer: "Issuer",
    validity: "Validity",
    validityRange: "{from} to {to}",
    fingerprint: "SHA-256 fingerprint of the public key",
    selfSigned: "The certificate is self-signed, as the one a VNC server creates for itself.",
    notSelfSigned: "The certificate is issued by another authority.",
    trust: "Trust and connect",
    changedTitle: "The certificate of {address} has changed",
    changedBody:
      "This server presented a different certificate key. Someone may be intercepting the connection, or the certificate was regenerated on purpose. PlexusTerm stores nothing until you choose.",
    expected: "Expected fingerprint",
    received: "Received fingerprint",
    forgetAndTrust: "Forget old key and trust new",
    downgradeTitle: "The server no longer offers encryption",
    downgradeBody:
      "The server {address} used to offer encryption and no longer does. Someone may be intercepting the connection. Forget its pin only if you reconfigured the server yourself.",
    forgetPin: "Forget pin",
  },
  /** R5a: the SSH tunnel and its prompts, shown before a byte of RFB is sent. */
  tunnel: {
    missingDetail: "Choose the saved SSH session the tunnel goes through in the session's settings, then reconnect.",
    edit: "Edit session",
    jumpHop: "jump host {hop}",
    reason: {
      secretMissing: "The SSH session needs its password to open the tunnel.",
      passwordCommand: "The command that prints the SSH password or passphrase gave no password the tunnel could use.",
      timeout: "The SSH connection used for the tunnel timed out.",
      jumps: "The tunnel's SSH jump hosts could not be reached.",
      proxy: "The tunnel's SSH proxy command failed.",
      unreachable: "The SSH server used for the tunnel could not be reached.",
      channel:
        "The SSH server could not reach the VNC host. Check the host and port, which the SSH server resolves, and that the VNC server is running.",
      failed: "The SSH tunnel could not be opened.",
    },
  },
  /** R5: the refusal of a clear-text connection to a public peer, and its ways forward. */
  refusal: {
    title: "This connection would not be encrypted",
    body: "The server is not on a private network, so an unencrypted connection was refused. Anyone on the network could see the screen and everything typed into it.",
    throughSsh: "Connect through SSH",
    sshSession: "SSH session",
    sshNone: "Save an SSH session first, then connect through it.",
    editSession: "Edit session",
    withoutEncryption: "Connect without encryption",
    confirmTitle: "Connect without encryption?",
    confirmBody: "Anyone on the network can see the screen and everything typed into it. Allow it only on a network you trust.",
    confirm: "Connect without encryption",
    back: "Back",
  },
  /** R14b: Send keys, from the tab menu and the palette. */
  sendKeys: {
    palette: "Send {keys} to the remote desktop",
    notConnected: "{keys} was not sent: the remote desktop is not connected.",
    viewOnly: "{keys} was not sent: this session is view only.",
  },
  /**
   * R9, R14: the Quality menu of a live session, from the tab menu and the palette. The levels are
   * the backend's own (`lossless`, `high`, `medium`, `low`), named as a level's number is.
   */
  menu: {
    qualityName: "Quality: {quality}",
    qualityAuto: "Automatic",
    qualityLossless: "Lossless",
    qualityHigh: "High",
    qualityMedium: "Medium",
    qualityLow: "Low",
    /** R10: the Scaling menu names its three modes as the session's form does. */
    scalingName: "Scaling: {scaling}",
    /** R12, R13, R14b: V9 live session menu actions. */
    clipboard: "Shared clipboard",
    clipboardUnavailable: "The server has disabled clipboard sharing.",
    clipboardViewOnly: "Clipboard sharing is paused while in view-only mode.",
    viewOnly: "View only",
    sharedSession: "Shared session (applies on reconnect)",
    sharedSessionNote: "Change this in the session settings; it takes effect on the next connection.",
    refresh: "Refresh screen",
    saveScreenshot: "Save screenshot to file…",
    copyScreenshot: "Copy screenshot to clipboard",
  },
  /** R14: the status HUD of a VNC pane. Texts it shares with RDP's HUD come from `rdp.hud`. */
  hud: {
    encoding: "Encoding",
    encodings: {
      raw: "Raw",
      copyRect: "CopyRect",
      tight: "Tight",
      tightJpeg: "Tight + JPEG",
      zrle: "ZRLE",
      hextile: "Hextile",
      h264: "H.264 (WebCodecs)",
    },
    quality: "Quality",
    level: "Level",
    throughput: "Throughput",
    compositor: "Compositor",
    compositorMain: "Main thread (2D canvas)",
    compositorGpu: "GPU (WebGL, WebCodecs)",
    /** R14: a fast link with slow updates: the server, not the network, holds them back. */
    serverBound: "Server-bound",
  },
  /** R14, R12: dismissible session notices in the VNC pane. */
  notice: {
    serverBound: "The server is slow to send updates. Tips to make it faster",
    /** V11 (R9a): H.264 failed in this tab, which reconnected without it (once). */
    h264Fallback: "H.264 decoding failed in this tab, so it reconnected without H.264.",
    latin1Replaced:
      "This VNC server only supports Latin-1 text in the clipboard; unsupported characters were replaced with '?'.",
    /** A file dropped on the pane: VNC has no file transfer (`docs/vnc-prd.md:46`). */
    fileDrop:
      "VNC cannot transfer files. Use SFTP or SCP over SSH to move files, or the shared clipboard for text and images.",
    dismiss: "Dismiss",
  },
  /** R14b: screenshot status notices. */
  screenshot: {
    saved: "Screenshot saved.",
    copied: "Screenshot copied to clipboard.",
    failed: "The screenshot could not be saved.",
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
  /** V10 (R15, R16): opening a VNC session in the system's VNC viewer. */
  native: {
    opened: "Opened in {client}.",
    clientPrompts: "Opened in {client}. It asks for the password itself.",
    /** R15: the embedded viewer's certificate pin does not reach a native viewer. */
    pinNote: "PlexusTerm's certificate pinning does not apply to it.",
    openedEmbedded: "{name} opened in a PlexusTerm tab. {reason}",
    /** The viewer failed at once and its window closed (`vnc-native-exited`). */
    exit: {
      closedCode: "{client} closed right away (exit {code}).",
      closedSignal: "{client} closed right away (signal {signal}).",
    },
    /** The session field named by an `invalidField` error. */
    fields: {
      host: "host",
      port: "port",
      username: "user name",
      tunnelVia: "SSH session for the tunnel",
    },
    error: {
      noClient: "No VNC client found. Install TigerVNC (vncviewer) or set a client in Settings → Connections.",
      clientPath: "The VNC client set in Settings → Connections cannot be used. Check its path.",
      invalidField: "The {field} of this session cannot be given to the VNC client: edit the session to correct it.",
      invalidSetting: "A setting of this session cannot be given to the VNC client: edit the session to correct it.",
      passwordControl: "The saved password contains a control character, so it cannot be given to the VNC client.",
      launch: "The VNC client could not be started.",
      insecurePeer: "This VNC client cannot be made to require encryption, and the server is not on a private network, so PlexusTerm did not open it. Connect through an SSH session, use TigerVNC or TurboVNC, or set the session's Security to No encryption if you trust every network in between.",
      generic: "The session could not be opened in the VNC client.",
    },
  },
  /** The sessions .ini import (shown in its preview, V10). */
  import: {
    skippedInvalid: "VNC sessions with an invalid address or port",
  },
  palette: {
    newConnection: "New VNC connection",
  },
};
