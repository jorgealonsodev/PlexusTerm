# PRD: Remote Desktop (VNC) sessions

Status: draft v2 (after three-lens review: protocol, performance, security/UX) · Branch: `feat/rdp` · Date: 2026-12-09 · Builds on: [rdp-prd.md](rdp-prd.md)

## 1. Summary

PlexusTerm gains VNC (RFB) as a session kind, embedded in a tab like RDP and reusing the RDP work: the remote-desktop pane, the binary video transport, keyboard capture, the WebGL compositor, the known-hosts prompts, the credentials flow and the native-client launcher.

The quality bar is stricter than "works": **the smoothest VNC client available**. Most VNC clients feel slow for reasons the client controls (§2). This PRD designs each of them out and measures the result against the two fastest open clients, TurboVNC's and TigerVNC's viewers (§2a, §7).

## 2. Why VNC feels slow, and what this client does about it

| Cause of lag | Typical client | This client |
|---|---|---|
| **Pull model:** the client asks for one update (`FramebufferUpdateRequest`) and waits for it before asking again, so the frame rate is capped at 1 / RTT. At 50 ms RTT that is 20 fps at best, minus encode and decode time. | Request → wait → paint → request | **Continuous Updates** (pseudo-encoding −313) with **Fence** (−312): the server pushes updates as the screen changes, with no round trip per frame, and uses fence replies to pace itself to the client. Without them, **pipelined requests**. (R7) |
| **Pointer that follows the network:** the cursor is part of the remote image, so it moves only when a frame comes back. | Remote cursor | **Local cursor** (Cursor With Alpha −314, Cursor −239): the server sends the shape, and the operating system draws it at the local pointer. The pointer has no added latency at all. (R8) |
| **Wrong encoding for the link:** Raw or Hextile on a WAN, or heavy compression on a LAN. | One fixed encoding | **Adaptive Tight + JPEG**, with quality chosen from throughput measured while updates are read (TigerVNC's method), plus TurboVNC's fine-grained quality and subsampling. (R9) |
| **Slow decode or paint on the UI thread:** each rectangle decoded and drawn with `putImageData` on the main thread. | Main-thread decode | Decoding in Rust on a thread pool (JPEG to YUV with libjpeg-turbo, zlib, ZRLE); painting in a Worker with WebGL; one presentation per `requestAnimationFrame`. (P2, P3) |
| **Latency that grows under load:** updates queue in the client when it paints slower than the network delivers. | Unbounded queues | **Back-pressure:** at most two updates in flight to the webview; the rest merge into one damage region in Rust, and fence replies slow the server down. (P6) |
| **Bytes copied many times:** frames turned into JSON or base64 on the way to the webview. | JSON or base64 IPC | The RDP binary transport (rdp-prd P1), one message per update. (P1) |
| **Resizing by scaling only:** a blurry desktop when the window changes size. | Scaled framebuffer | **ExtendedDesktopSize** (−308): the remote desktop is resized to the pane, sharp at any DPI. Servers without it are scaled on the GPU. (R10) |
| **Server side** (screen scanning, no damage tracking, slow encoder). | — | Out of the client's control. The guide recommends fast servers (TurboVNC, TigerVNC, wayvnc), and the HUD says when the server is the bottleneck (R14). |

*Encoding numbers below were checked against the RFB community specification ([rfbproto](https://github.com/rfbproto/rfbproto/blob/master/rfbproto.rst)) on 2026-12-09.*

## 2a. Which VNC performs best today (research, 2026-12-09)

- **TurboVNC** has the strongest benchmark record: Tight encoding tuned with libjpeg-turbo, built for full-screen 3D and video, and measured faster than TigerVNC and RealVNC in its project's studies ([TurboVNC → TigerVNC](https://turbovnc.org/pmwiki/uploads/About/turbototiger.pdf), [VirtualGL/TurboVNC study](https://virtualgl.org/pmwiki/uploads/About/vglperf21.pdf)). These are the project's own measurements, not an independent head-to-head.
- **TigerVNC** is close behind after its viewer optimisations ([tigervnc-devel](https://www.mail-archive.com/tigervnc-devel@lists.sourceforge.net/msg01898.html)), decodes on one thread per CPU (`DecodeManager.cxx`) and defined Continuous Updates, Fence and ExtendedDesktopSize. Its server paces itself with fence round trips (`Congestion.cxx`) and refreshes lossy areas losslessly on its own (`EncodeManager.cxx`). Its viewer decodes H.264 since 1.13; its server does not send it ([vncviewer manual](https://tigervnc.org/doc/vncviewer.html), [TigerVNC#1869](https://github.com/TigerVNC/tigervnc/pull/1869)).
- **wayvnc** (Wayland, wlroots; library neatvnc) sends **Open H.264**, hardware-encoded with `--gpu` ([Phoronix](https://www.phoronix.com/news/WayVNC-0.5-Released)), and implements Fence, Continuous Updates, ExtendedDesktopSize, Extended Clipboard, QEMU Extended Key Event, LED state, RSA-AES and VeNCrypt (neatvnc `include/rfb-proto.h`). PiKVM sends H.264 too.
- **RealVNC**: no confirmed H.264; its viewer defaults to ZRLE. RSA-AES security, which it started, is now in rfbproto and in TigerVNC and wayvnc (R5).

Consequences: TurboVNC's Tight + JPEG and quality controls set the bar for the encodings (R9); TigerVNC's extensions and congestion control set the bar for the protocol (R7, P6); Open H.264 is in scope (R9a), because the RDP WebCodecs path decodes it on the GPU.

## 3. Goals

- G1. Open a VNC session from the session library, quick connect (protocol selector: SSH | RDP | VNC) and the command palette.
- G2. Embedded sessions meet the §7 targets, and match or beat TurboVNC's and TigerVNC's viewers on the same machine and server.
- G3. One saved session opens embedded or in a native VNC client, as RDP does (rdp-prd R15–R16).
- G4. Credentials use the keyring (`secrets.rs`) and never reach the webview, process arguments or disk in plain text.
- G5. MobaXterm `.ini` VNC sessions are imported instead of skipped.
- G6. The connection is never sent in clear text without the user choosing it, and an encrypted host cannot be silently downgraded (§9).

## 4. Non-goals (first release)

- File transfer (RFB has no standard one; TightVNC and UltraVNC extensions differ). Drag and drop of files is RDP-only.
- Audio.
- RealVNC's proprietary encodings and cloud features. RSA-AES security is supported (R5).
- Acting as a VNC server, or reverse ("listening") connections.
- Proxmox's web console tickets (noVNC over WebSocket). Proxmox VMs with a raw `-vnc` display are supported.
- Multi-monitor selection beyond what ExtendedDesktopSize reports as one screen layout.

## 5. Scenarios

- **Linux desktops and VMs** (TigerVNC, TurboVNC, wayvnc, GNOME Remote Desktop, KRfb): the common case.
- **Hypervisor consoles:** QEMU/KVM and libvirt displays, often on a LAN, often without authentication, sometimes with no tablet device (relative mouse, R11).
- **Raspberry Pi and appliances** reached through an SSH host already in the library (R5a).
- **macOS Screen Sharing** (§13 Q2).

## 6. Functional requirements

Each requirement lists its acceptance criterion (**AC**).

### 6.1 Session model

- R1. New `VncTarget` in `SessionTarget` (`src/features/sessions/types.ts:117`):
  `{ type: "vnc", host, port, username?, mode: "embedded" | "native", security: "auto" | "tls" | "ssh-tunnel" | "none", tunnelVia?, quality: "auto" | "lan" | "broadband" | "low", viewOnly, sharedSession, clipboard, scaling: "remote" | "fit" | "none" }`.
  Defaults: `port` 5900, `mode` "embedded", `security` "auto", `quality` "auto", `viewOnly` false, `sharedSession` true, `clipboard` true, `scaling` "remote".
  - Address syntax, as TigerVNC: `host:N` with N < 100 is display N (port 5900 + N); `host::port` is a raw port; IPv6 literals use brackets (`[fe80::1%eth0]:1`).
  - **AC:** a session saved with only a host round-trips with exactly these defaults; `host:1`, `host::5901` and `[::1]:2` reach ports 5901, 5901 and 5902.
- R2. Every place rdp-prd R2 lists handles `vnc` too. Where RDP and VNC behave alike (guards, `canSplit`, the R5a exclusions of rdp-prd), code uses the `isRemoteDesktop(target)` predicate from slice V0; `isVncSession` is used only where they differ. The forward-compatible library parse (rdp-prd R3a) ships first, so older versions keep VNC sessions they do not understand.
  - The `tabsPersist.test.ts` "unknown target" fixture, which rdp-prd moves to `"vnc"`, moves again to a kind that does not exist.
  - **AC:** one unit test per listed function covers `vnc`.
- R3. Session form, edit dialog, panel, export, sync and MobaXterm import support the kind. MobaXterm-obfuscated VNC passwords are not imported.
  - Today the importer maps VNC to type 2 (`src/features/sessions/iniImport.ts:49-55`), while the RDP fixture uses `#91#` (`iniImport.test.ts:15`). The real VNC type code (possibly 128) and field layout are unconfirmed.
  - **AC:** the VNC type code and fields are confirmed from a real MobaXterm export, and a fixture taken from it imports host and port (default 5900). Its SSH-gateway fields become `security: "ssh-tunnel"` only when they match a saved SSH session by host, port and user; otherwise `security: "auto"`, and the import summary counts it as "gateway not linked".
- R4. Restored VNC tabs connect lazily, as RDP tabs do (rdp-prd R4).

### 6.2 Connection and security

- R5. **Security choice** for `security: "auto"`, strongest first:
  1. **VeNCrypt with X.509** (`X509None`, `X509Vnc`, `X509Plain`), certificate pinned by SPKI in `vnc_known_hosts.json` before any credential is sent, with the first-use and changed-certificate prompts of rdp-prd R6a–R6b.
  2. **RSA-AES** (129, then 5; 133 and 13 for the two-step variants), with the server's RSA key pinned on first use in the same file and the same prompts. The unencrypted variants (6, 130) count as no encryption.
  3. **Anonymous TLS** (`TLSNone`, `TLSVnc`): connects with the badge "Encrypted, but the server's identity cannot be verified". `TLSPlain` (password in a TLS session nobody verified) is never chosen by `auto`; it needs `security: "tls"` and a confirmation at each connection. Anonymous TLS needs (EC)DH anonymous key exchange, which TigerVNC's default `TLSVnc` uses and rustls does not support (§13 Q4).
  4. **No encryption** (VNC Authentication or None): allowed only when the connected peer is private (R5b), and announced once per host: "This connection is not encrypted. Anyone on the network can see the screen and what you type." The tab shows an open-lock badge.

  VeNCrypt `Plain` (256) without TLS is never used.
  - **Downgrade protection:** once a host has a pinned certificate or RSA key, a connection to it that offers neither fails with "This server used to offer encryption and no longer does. Someone may be intercepting the connection." It proceeds only after Forget in Settings → Known VNC hosts.
  - **Refusal UX:** a refused clear-text connection shows the notice with **Connect through SSH…** (choose a saved SSH session, sets `tunnelVia`), **Connect without encryption** (sets `security: "none"` after a confirmation) and **Cancel**.
  - **AC:** each branch is covered by an integration test against TigerVNC; a proxy that strips type 19 from a pinned host is refused.
- R5a. **SSH tunnel** (`security: "ssh-tunnel"`, `tunnelVia: <saved SSH session id>`): the RFB stream runs in a `direct-tcpip` channel of the existing SSH backend (`src-tauri/src/ssh/mod.rs:883`, as `tunnels/mod.rs:543` uses), with the saved session's jump hosts, proxy, host-key checks and credentials. The host-key prompt comes before any RFB byte.
  - The VNC host and port are resolved by the SSH server: `localhost:5901` means the SSH host's own loopback, and the form says so.
  - A deleted `tunnelVia` fails with "The SSH session used for this tunnel no longer exists" and opens the edit dialog.
  - It is the recommended setup for servers that offer only VNC Authentication (GNOME Remote Desktop's VNC is unencrypted) and is offered in the form when the host is not private.
  - **AC:** with `tunnelVia` set, no TCP connection reaches the VNC host from this machine; a tunnel through a jump host works.
- R5b. **What counts as private:** the **socket peer address actually connected** (after DNS, never the host name) in 10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, ::1, fe80::/10 or fc00::/7. 100.64/10 (CGNAT, used by carriers and by Tailscale) is not private; Tailscale users use the SSH tunnel or the per-session `security: "none"`. Checking the peer after connecting stops a name that resolves differently later (DNS rebinding). Through an SSH tunnel, the SSH leg is judged, not the VNC host.
  - A private address is not a trusted network (public Wi-Fi uses 192.168/16): hence the once-per-host notice.
  - **AC:** a unit test per range; a host name that resolves to a public address is refused.
- R6. **Authentication types:** None (1), VNC Authentication (2, DES challenge; the form notes that characters after the 8th are ignored), VeNCrypt (19) sub-types, RSA-AES, and Apple's Diffie-Hellman (30) if §13 Q2 says so. Unsupported types fail with "This server asks for <name> authentication, which PlexusTerm does not support. Open it in the native client."
  - Credentials use the generic password flow of rdp-prd R18–R19, with endpoints `vnc:user@host:port`, or `vnc:host:port` without a user name.
  - **AC:** a rejected password reopens the prompt with "The password is incorrect." and stores nothing; after 3 rejections the tab stops with [Login failed] (as rdp-prd R6c). The server's reason (RFB 3.8 `SecurityResult` text, e.g. "Too many security failures") is shown verbatim. A password is never logged.

### 6.3 Embedded session

- R7. **No round trip per frame.**
  - On connect the client sends `SetEncodings` with Continuous Updates and Fence. Fence is confirmed by a `ServerFence`, Continuous Updates by an `EndOfContinuousUpdates`; TigerVNC refuses continuous updates to a client that did not also ask for Fence. When both are confirmed, the client sends `EnableContinuousUpdates` for the framebuffer after the first update.
  - A pixel-format change is sent as `EnableContinuousUpdates(0)`, `SetPixelFormat`, `EnableContinuousUpdates(1)`; the new format applies from the next `EndOfContinuousUpdates`. Encoding and quality changes need no sync, because every rectangle names its encoding.
  - **Server fences** (`Request|BlockBefore`, TigerVNC's RTT pings) are answered by the RFB reader once every earlier rectangle is decoded and handed to the transport, and held back while P6's in-flight limit is reached, so the server, not the client, absorbs the backlog. Replies never wait for `requestAnimationFrame`.
  - **Without Continuous Updates** (LibVNCServer servers such as x11vnc, KRfb and GNOME Remote Desktop, QEMU, macOS): one incremental request is always outstanding, and the next goes out when the first rectangle of an update arrives, while fewer than two updates are in flight (P6).
  - **AC:** on a 50 ms RTT link against TigerVNC, a scrolling page reaches the §7 WAN rate, above 1 / RTT (20 fps).
- R8. **Local cursor.** Cursor With Alpha, then Cursor, then XCursor are requested.
  - Shapes up to 128×128 are applied as a CSS `cursor: url(<PNG data URL>) hotX hotY`, so the operating system draws the pointer with no added latency. Larger shapes use a layer above the canvas, moved on `pointermove`. Shapes over 256×256 are refused (§9) and the remote cursor stays in the image.
  - Without cursor support, the remote cursor stays in the image and a small dot marks the local pointer.
  - **AC:** with 200 ms artificial latency, the pointer is the system cursor with the server's shape (or, for large shapes, follows within one frame).
- R9. **Encodings and quality.**
  - `SetEncodings` order: Open H.264 (R9a), Tight, ZRLE, Hextile, CopyRect, Raw; pseudo-encodings: JPEG quality level, Fine-Grained Quality (−512 + q) and Subsampling (−768 …), compression level, LastRect, DesktopSize, ExtendedDesktopSize, DesktopName (−307), the cursor encodings, Continuous Updates, Fence, QEMU Extended Key Event (−258), QEMU Pointer Motion Change (−257), QEMU LED State (−261), ExtendedMouseButtons (−316), Extended Clipboard and ClipboardAvailability (−318). Servers ignore what they do not know.
  - **Levels.** The compression level is a hint whose meaning differs by server (in TurboVNC, 6 and 7 add interframe comparison), not a zlib level; leaving out the JPEG quality pseudo-encoding turns JPEG off in Tight.
    - **LAN:** fine-grained quality 95, subsampling 1X, JPEG level 9, compression level 1. On ≥ 1 Gbit/s, compression level 0 with Tight Without Zlib (−317), as TurboVNC does.
    - **Broadband:** fine-grained 80, 2X, JPEG level 7, compression level 6.
    - **Low:** fine-grained 30, 4X, JPEG level 4, compression level 7; 8-bit colour below 256 kbit/s, as TigerVNC does.
  - **Auto.** Throughput is measured only while an update is being read (bytes ÷ socket-read time from the update's header to its last rectangle, counting updates over 10 KB, smoothed with EWMA α = 0.25), as TigerVNC does, so idle periods never lower the level. RTT comes from Fence, or from `TCP_INFO` on a direct socket. The level drops one step after two consecutive 2 s windows below its threshold and rises after three windows 20 % above it, at least 6 s between switches. Thresholds start from TigerVNC's (16 Mbit/s, 256 kbit/s) and are tuned in the benchmark.
  - **Lossless refresh.** The client tracks the area received as JPEG. After 1 s with no updates, if the server has not already covered it losslessly (TigerVNC and TurboVNC with `-alr` do), the client sends `SetEncodings` without the JPEG pseudo-encodings and non-incremental requests for that area's bounding boxes only, then restores the previous encodings. Any input cancels a pending refresh.
  - The tab menu and palette offer **Quality: Auto / Best (LAN) / Balanced / Fastest (slow link)**, applied at once and saved to the session.
  - **AC:** each level switch shows in the HUD; an idle desktop stays at its level; the refresh sends only the lossy area (checked in the integration test).
- R9a. **Open H.264** (encoding 50) is listed first in `SetEncodings`; servers without it ignore it. Each rectangle's context (keyed by its position and size) has its own WebCodecs decoder in the RDP Worker (rdp-prd P2, P3), and `ResetContext` / `ResetAllContexts` are applied before decoding. On a decoder error the client drops that context, sends `SetEncodings` without encoding 50 and a non-incremental request for the area, and offers H.264 again after 10 s. The HUD shows "H.264 (hardware)" or "(software)".
  - **AC:** against wayvnc with `--gpu`, a full-screen video plays at the §7 LAN rate with main-thread time ≤ 4 ms p95.
- R10. **Scaling.** `remote`: with ExtendedDesktopSize, the pane size × device pixel ratio is requested with `SetDesktopSize`, debounced 300 ms, as rdp-prd R8. `fit`: the framebuffer is scaled on the GPU, keeping the aspect ratio (also the fallback for `remote`). `none`: 1:1 pixels with scrollbars. Switchable from the tab menu during the session.
  - **AC:** resizing the window against TigerVNC changes the remote resolution; against a fixed-size server, `fit` scales without distortion and `none` scrolls.
- R11. **Keyboard and mouse.**
  - With QEMU Extended Key Event, keys go as scancodes plus keysyms; otherwise as X11 keysyms mapped from `KeyboardEvent.key`, with AltGr and dead keys. With scancodes, QEMU LED State keeps Caps Lock and Num Lock in step. Keyboard capture, the release chord and Ctrl+Alt+Del are shared with RDP (rdp-prd R9).
  - **Pointer moves are sent as soon as they arrive**, on a socket with `TCP_NODELAY` (as `telnet/mod.rs:113`). They are coalesced only under back-pressure: while an input write is still pending, a newer move replaces the queued one. Button and wheel changes are never coalesced, and a button change flushes the pending move first, so drags keep their end point.
  - Wheel and horizontal wheel are buttons 4/5 and 6/7 (press and release); trackpad pixel deltas accumulate into steps. ExtendedMouseButtons adds back and forward. QEMU Pointer Motion Change switches to relative movement (with pointer lock) for VMs without a tablet device.
  - **AC:** with the local and remote layouts both Spanish, `ñ`, `€` (AltGr+E) and `ê` (dead key) type correctly; one wheel notch scrolls one line; DOM event → socket write ≤ 4 ms p95.
- R12. **Clipboard.** Extended Clipboard (pseudo-encoding 0xc0a1e5ce, sent as −1063131698) when the server supports it: the client advertises text with a size of 0, so the server only notifies and the client requests the data on paste; text is UTF-8 with CRLF line ends and a trailing NUL. Otherwise classic Latin-1 `ClientCutText`/`ServerCutText`, with characters outside Latin-1 replaced and a one-time notice. Text only; switchable per session; ClipboardAvailability greys out the toggle while the server cannot exchange it. Privacy rules in §9.
  - **AC:** `日本語` copied on either side pastes on the other with a server that supports Extended Clipboard.
- R13. **View only** sends no input, shows a "View only" badge and can be toggled from the tab menu without reconnecting. **Shared session** sets the ClientInit shared flag (on by default, so other viewers stay connected); it applies at connect time, and the menu says "applies on reconnect". DesktopName, when sent, becomes the tab's title.
- R14. **Lifecycle, HUD and hidden tabs.**
  - Reconnect uses the rdp-prd R12 retry schedule with a full login from the stored credentials (VNC has no reconnect cookie). The setting becomes "Reconnect remote desktop sessions automatically". The tab menu offers **Disconnect** only; closing a tab leaves the remote session running. Tab icon states and full screen as rdp-prd R14, R14a.
  - Hidden tabs: continuous updates are disabled for the area (`EnableContinuousUpdates` with `enable = 0`) and no requests are sent; on show, a non-incremental request redraws the screen.
  - The HUD shows encoding, quality level, presented fps, throughput, RTT, decode time, compositor path (Worker or main thread, hardware or software WebGL) and **"Server-bound"** when RTT is under 20 ms but request-to-update time stays over 150 ms for 5 s. While the HUD is hidden, that condition raises one dismissible notice per session: "The server is slow to send updates. Tips to make it faster", linking to the guide.
- R14b. **Tab menu and palette:** Send Ctrl+Alt+Del, Send keys… (Ctrl+Esc, Alt+F4, Alt+Tab, Win, Ctrl+Alt+F1–F12), Refresh screen (non-incremental request), Save screenshot (PNG of the framebuffer, to a file or the clipboard), View only, Quality, Scaling, Full screen, Open in native client.
  - **AC:** each action has a unit test of the bytes it sends.

### 6.4 Native client

- R15. "Open in native client" as rdp-prd R15. Discovery, first match wins, overridable in Settings → Connections (rdp-prd R16): Windows: TigerVNC `vncviewer.exe`, TurboVNC `vncviewer.exe`, RealVNC `vncviewer.exe`; Linux: TigerVNC `vncviewer`, TurboVNC `vncviewer`, `remmina`; macOS: `open vnc://host:port` (Screen Sharing).
  - **Security carries over:** for `ssh-tunnel`, the launcher starts a local forward on a random 127.0.0.1 port (the existing `tunnels` local forward) for the life of the viewer and points the viewer at it. Otherwise TigerVNC and TurboVNC get `-SecurityTypes` built from the session (X.509 and RSA-AES first; `None,VncAuth` only when R5 would allow them). The embedded certificate pin does not apply to native clients, and the launch dialog says so.
- R16. The password reaches TigerVNC's viewer only in the child's environment (`VNC_PASSWORD`, plus `VNC_USERNAME` for Plain), never in argv or a file: TigerVNC's `-passwd` file uses a fixed public DES key and is effectively plain text. Arguments are separate argv items with no shell; a test asserts that `-passwd` / `-PasswordFile` is never emitted. RealVNC, TurboVNC (until its environment support is confirmed), Remmina and Screen Sharing get no password and prompt.
  - **AC:** no file is created and argv holds no secret (checked with a fake viewer).

### 6.5 UI text and docs

- R17. A `vnc` i18n namespace in the 10 languages; strings shared with RDP move to a `remote` namespace in slice V0.
- R18. Every slice updates `docs/user-guide.md`. The guide has:
  - Server recommendations: TurboVNC, TigerVNC and wayvnc are fast. x11vnc works but scans the screen for changes; if it runs with `-ncache n`, turn it off (`-ncache 0`), or its cache area shows below the desktop.
  - Setup sections for GNOME Remote Desktop (its VNC is unencrypted: use the SSH tunnel), macOS Screen Sharing and QEMU/Proxmox raw VNC displays. *The exact commands and settings are to be verified against current releases when the section is written.* When a connection fails with a recognisable server banner, the error links to the matching section.

## 7. Performance targets

Measured at 1920×1080 against a TurboVNC server and a TigerVNC server (Xvnc) on Linux, compared with each project's own viewer on the same client machine and link; and wayvnc with H.264 for R9a:

| Metric | LAN (<2 ms RTT) | WAN (50 ms RTT, 20 Mbit/s) |
|---|---|---|
| Distinct frames presented per second, scrolling a page | ≥ 50 | ≥ 25 |
| Same, as a share of the TurboVNC and TigerVNC viewers | ≥ 100 % | ≥ 100 % |
| Frame-interval jitter (p95 − median) | ≤ 8 ms | ≤ 12 ms |
| End-to-end latency (server timestamp → captured on screen) | ≤ TurboVNC viewer + 1 vsync | same |
| Pointer added latency | none (system cursor, R8) | none |
| Input added: DOM event → socket write | ≤ 4 ms p95 | ≤ 4 ms p95 |
| Main-thread time per frame in the webview | ≤ 4 ms p95 (≤ 8 ms on the main-thread fallback, P3) | same |
| CPU (whole app) while scrolling | ≤ 1.5× the TurboVNC viewer | — |
| Time to first frame after credentials | ≤ 1 s | ≤ 2 s |

Rules that serve these targets:

- P1. **Transport:** the RDP binary transport decided in rdp-prd P1, with the same header `[u8 kind][u32 surface][u64 ts_ns][payload]` (`surface = 0` for VNC), one message per update. If the loopback WebSocket wins the rdp-prd P1 spike, the Worker opens it itself, so frame bytes never cross the UI thread; the spike measures this as a third variant.
- P2. **Decode in Rust, in parallel.**
  - Tight JPEG rectangles are decoded with `turbojpeg` (libjpeg-turbo, SIMD) to YUV planes and sent as `yuv` ops (1.5 bytes per pixel instead of 4); the Worker uploads the planes and converts to RGB in a shader. Raw, Hextile, ZRLE and Tight's zlib, fill and palette rectangles become BGRA rectangles.
  - Rectangles that do not overlap are decoded on a thread pool (JPEG and fill always; Tight zlib rectangles one stream per thread; ZRLE in order), as TigerVNC's `DecodeManager`.
  - zlib uses `flate2` (already a dependency) with the `zlib-rs` backend, if the spike confirms it is faster.
  - The V2 spike compares this with Rust → BGRA and with Worker `createImageBitmap`, end to end per update including transport bytes, on WebView2 and WebKitGTK.
- P3. **Compositor.**
  - Ops are applied in arrival order; any asynchronous variant applies a rectangle only after all earlier ones.
  - CopyRect copies through a scratch texture (or ping-pongs two framebuffer textures), never reading and writing one texture in one operation; scroll copies overlap.
  - All ops of one update are applied as they arrive; presentation happens once per `requestAnimationFrame` (Worker rAF where available, else a main-thread tick posted to the Worker).
  - Runtime detection: without `OffscreenCanvas` WebGL in a Worker (to check on WebKitGTK), the same compositor runs on the main thread, with the relaxed §7 target.
- P4. **Network loop off the UI:** the RFB reader runs on its own tokio task; Tight's four zlib streams and ZRLE's one live for the whole session.
- P5. **Benchmark.** Inside Xvnc a test client scrolls a fixed page at 60 Hz and draws a frame-number and server-timestamp barcode in a corner. Each viewer (PlexusTerm, TurboVNC's, TigerVNC's) runs on a display captured with `ffmpeg -f x11grab -framerate 120`: distinct barcodes per second give presented fps, barcode time against capture time gives end-to-end latency (same host, same clock). PlexusTerm also logs its `ts_ns` echoes. Decoder throughput is compared without a display by replaying recorded RFB streams (`.fbs`) through PlexusTerm's decoders and TigerVNC's `tests/perf/decperf`. The WAN link is `tc netem delay 25ms rate 20mbit` with a one-BDP queue on both directions. CI renders WebGL in software, so it gates on regressions against PlexusTerm's previous run; the ≥ 100 % comparison runs on a reference machine with a GPU before each release, and its result goes in the release notes.
- P6. **Back-pressure.** At most two updates are in flight between Rust and the Worker; the Worker acks each applied update with its `ts_ns`. While the limit is reached, Rust applies new rectangles to a CPU shadow framebuffer and keeps a damage region; on the next ack it sends the damaged area as one update. Fence replies (R7) and, without continuous updates, new requests wait for the same limit, so the server's congestion control slows to the client's paint rate.

## 8. Architecture

```text
┌──────── Webview (React) ──────────┐              ┌─────────────── Rust (Tauri) ───────────────┐
│ RemoteDesktopView (shared w/ RDP) │              │ VncManager (id → session)                  │
│  ├ CSS cursor, overlays, input    │◀── binary ───│  session task (tokio)                      │
│  └ Worker + OffscreenCanvas       │   transport  │   ├ TCP | VeNCrypt / RSA-AES | SSH channel │
│     ├ rects, yuv, copy (scratch)  │              │   ├ RFB handshake, auth, SetEncodings      │
│     ├ h264 → WebCodecs (RDP)      │── input ────▶│   ├ decoder pool, shadow fb, back-pressure │
│     └ acks, present on rAF        │              │   ├ quality controller, fence replies      │
└───────────────────────────────────┘              │   └ known hosts, credentials (secrets.rs)  │
                                                   └────────────────────────────────────────────┘
```

- **Commands:** `vnc_connect(request, storage, on_event) -> { id, videoToken? }`, `vnc_close`, `vnc_set_visible`, `vnc_launch_native`, `vnc_forget_host`. `vnc_input` accepts events only for a session the calling window owns.
- **RFB implementation:** written in PlexusTerm; the protocol is small and the smoothness features above are what existing crates are least likely to have. A short look at `vnc-rs` goes in the V2 PR description.
- **Shared with RDP:** none of this exists yet (no Worker, WebGL or `OffscreenCanvas` code in `src/` today), and the RDP PRD names everything RDP-only. Slice V0 factors it before VNC starts (§10).

## 9. Security

- VNC Authentication is weak (DES, 8 characters) and unencrypted VNC is common: R5 makes encryption the default, protects pinned hosts from downgrade, allows clear text only to private peers (R5b) and offers the SSH tunnel through sessions the user already has.
- Certificates and RSA keys are pinned before any credential is sent.
- Passwords never reach the webview, argv or disk in plain text (R6, R16).
- **Clipboard privacy:** remote → local text is applied only while the VNC pane is focused or within 1 s of it losing focus (classic `ServerCutText` arrives unsolicited, so a server could otherwise write the clipboard while the user is elsewhere). Local → remote text goes on focus and on change while focused, never while unfocused. Neither direction runs in view-only mode. Clipboard contents never reach the AI features (as rdp-prd §9).
- **Untrusted server data:** framebuffer, `DesktopSize` and `ExtendedDesktopSize` capped at 8192×8192; desktop name ≤ 1 KiB; cursor ≤ 256×256; `ServerCutText` length checked before allocating, text ≤ 16 MiB; Extended Clipboard and zlib output capped per rectangle at w×h×4; Tight palette and JPEG dimensions must match the rectangle; Fence payload ≤ 64 bytes; Bell at most once per second; H.264 and JPEG data passed to decoders only within the declared rectangle. A violation closes the session with an error and never panics the backend. Decoders and the handshake parser are fuzzed (`cargo fuzz`) in CI.
- **Logging** follows `diaglog.rs` and never records keystrokes, clipboard contents, frame data, passwords or DES challenges.

## 10. Delivery plan

VNC starts after RDP slice 9 (transport and input). Each slice is about 400 authored lines with tests and guide changes. The smoothness choices are tested first, before features.

0. **V0** Remote-desktop refactor, no behaviour change: `RdpView` → `RemoteDesktopView` (props: protocol adapter, transport token, capabilities); a Worker op set shared by both protocols (`rects`, `copy`, `yuv`, `h264`, `cursor`, `present`); one frame header; `isRemoteDesktop(target)` replacing the RDP-only checks in rdp-prd R5a guards and `canSplit`; shared strings to the `remote` namespace. If VNC starts before RDP slice 11, V0 also builds the Worker and `OffscreenCanvas` compositor in its shared form, and RDP slice 11 adds WebCodecs to it.
1. **V1** `VncTarget`, address syntax, library, guards, form, quick connect, palette, `vnc` namespace (R1–R4, R17).
2. **V2** RFB core: TCP, handshake, None and VNC Authentication, Raw and CopyRect, pipelining, back-pressure and shadow framebuffer (P6), the barcode benchmark harness (P5), the JPEG placement spike (P2).
3. **V3** Tight with JPEG (as the spike decided), Continuous Updates and Fence, local cursor. Regression gate on. **Ships as "Preview".**
4. **V4** Pointer path (immediate sends, wheel, extended buttons, relative mode), keyboard (Extended Key Event, keysyms, LED state), Send keys (R11, R14b keys).
5. **V5** ZRLE, Hextile, decoder thread pool, `zlib-rs`.
6. **V6** Quality controller, levels, lossless refresh, Quality menu, scaling modes, HUD and "Server-bound" (R9, R10, R14).
7. **V7** VeNCrypt with pinning, RSA-AES, downgrade protection, private-peer rule, refusal UX (R5, R5b, R6).
8. **V8** SSH tunnel (R5a).
9. **V9** Clipboard with privacy rules, view only, shared session, screenshot (R12, R13, R14b).
10. **V10** Native launcher with security carried over, MobaXterm import (R3, R15, R16). The "Preview" label is removed.
11. **V11** Open H.264 through the RDP WebCodecs path (R9a), after RDP slice 11.

Until V7 ships, clear-text connections are limited to private peers (R5b is implemented in V2 for that reason). V7 and V8 may move ahead of V4 if users need encrypted connections early.

### 10a. As built

- **V0 (deferred, L77).** The `RdpView` → `RemoteDesktopView` refactor (about 1.8k lines) was not done, to keep RDP's risk at zero while VNC is a preview. `VncView.tsx` is a pane of its own built on the modules RDP already shares: the loopback WebSocket (`src/features/rdp/frameTransport.ts`), the frame parser (`surfaceUploader.ts`'s `parseFrame`), the input queue and its framing (`inputQueue.ts`, `src-tauri/src/rdp/input.rs`) and keyboard capture (`keyboardCapture.ts`, `scancodes.ts`). Strings both panes use (connecting, waiting, reconnect, keyboard captured) stay in the `rdp` namespace until the refactor moves them to `remote` (R17). `isRemoteDesktop` already covers `vnc` (V1). None of the shared modules changed.
- **V2 (`8bac91a`, `src-tauri/src/vnc/`).** RFB 3.8 over TCP with `TCP_NODELAY`; security `None` and VNC Authentication (DES written here, `des.rs`); `Raw` and `CopyRect` into a CPU shadow framebuffer (`fb.rs`). The private-peer rule (R5b) is checked on the connected socket's peer address before the handshake; `security: "tls"` and `"ssh-tunnel"` are refused (`encryptionRequired`, `unavailable`/`sshTunnel`) rather than downgraded. Frames reach the tab on RDP's transport as `KIND_SIZE` and `KIND_RECTS` with `surface = 0`. P6 is approximated: when the tab falls behind, the transport drops frames and the session re-sends the whole shadow framebuffer once (a resync), with no acknowledgement-paced limit yet. **Not built:** the P5 barcode benchmark and the P2 JPEG placement spike.
- **V3 (`84aeb46`, `f91b742`).** Tight (fill, JPEG, zlib on four persistent streams, palettes, gradient); JPEG is decoded with the pure-Rust `zune-jpeg` to BGRA rectangles (not YUV, see P2). Continuous Updates are enabled only after both `EndOfContinuousUpdates` and a server `Fence` are confirmed, after the first update (R7, L76); fence replies are not yet held back at P6's limit. The local cursor (Cursor With Alpha with a `Raw` inner encoding only, Cursor, XCursor, at most 256×256) is sent as `KIND_CURSOR = 7` in straight RGBA.
- **V4 (backend `ab36247`; pane V4b).** Input uses RDP's framing unchanged (`vnc/input.rs`): pointer moves written at once and coalesced only under socket back-pressure, wheel as buttons 4–7, ExtendedMouseButtons, QEMU Pointer Motion Change (relative moves), QEMU Extended Key Event with XT scancodes, US keysyms otherwise, Unicode events as keysyms, QEMU LED State for Caps and Num Lock; a view-only session drops every event in Rust. `MSG_RESIZE` is ignored until ExtendedDesktopSize (V6). The pane (`VncView.tsx`) connects lazily (R4), asks for a password only when the server needs one (R6: the server's reason shown verbatim, three rejections stop the tab), explains every error in the user's language (the clear-text refusal included), draws `KIND_SIZE`/`KIND_RECTS` on a **2D canvas** (`putImageData`, BGRA swapped to opaque RGBA: the WebGL Worker compositor of P3 is not used yet), scales to the pane for `fit` and `remote` (`remote` falls back to `fit` until V6) and shows 1:1 pixels with scrollbars for `none`. The cursor (`vncCursor.ts`) is a CSS `cursor: url(PNG) x y` up to 128×128, a layer moved on `pointermove` up to 256×256, and hidden for 0×0; the "small dot" of a server without cursor support is not drawn. Keys go as scancodes; because the wire carries no `KeyboardEvent.key`, a key whose character the US keysym table cannot type on it (`ñ`, `€` with AltGr, `ê` after a dead key) goes as Unicode instead, with AltGr's Ctrl/Alt lifted on the remote around it, and the dead key itself sends nothing (`vncKeys.ts`). Send keys (R14b) mirrors `SendKeys`: **Send Ctrl+Alt+Del** in the tab menu and the palette, the other sequences in the palette; a view-only session sends none and says so. The tab's icon follows the pane's state (R14a); the tab menu's **Disconnect** closes the connection and **Sign out** explains that VNC has none (the tab menu is RDP's, shared). The pane reports its visibility (P6) on the socket; the backend does not act on it yet (R14's hidden-tab behaviour is V6). **Not built in V4:** pointer lock for QEMU relative mode (the pane does not learn the mode), the desktop name as the tab's title (R13: `vnc_connect` does not return it; V9), automatic reconnection (R14), the HUD, and Refresh screen, Save screenshot, View only toggle, Quality and Scaling menu entries (R14b, V6/V9). The "Preview" label stays until V10.
- **V5 (ZRLE, Hextile, decoder pool, `zlib-rs`).** `SetEncodings` now names `ZRLE` (16) and `Hextile` (5) after Tight and before `CopyRect` and `Raw`, in R9's order. Both decoders land in `src-tauri/src/vnc/`: `zrle.rs` (RFC 6143 §7.7.6: a 4-byte length and one zlib stream for the whole session, 64 × 64 tiles, Raw/Solid/Packed palette 2–16/Plain RLE/Palette RLE 130–255, CPIXEL per §7.7.6 — three bytes for the negotiated `BGRA32` format, the whole pixel otherwise) and `hextile.rs` (§7.7.4: 16 × 16 tiles, Raw, background/foreground carry-over with the raw and coloured resets, coloured or foreground subrectangles, nibble positions and sizes). §9 holds for both: the announced length is capped by `length_cap` of the rectangle before a byte is buffered (never past 16 MiB); ZRLE's decompression is streamed through an 8 KiB staging buffer so a bomb costs no memory, its total output is capped per rectangle (`decompressed_cap`, w × h × 4 plus a per-tile palette allowance for the negotiated CPIXEL), and output past what the tiles need, or a stream that ends before them, is refused; palette indices, run lengths, subencodings and Hextile's subrectangles and carry-over rules are all checked before a pixel is written. Failures are typed `Protocol` stages (`zrle*`, `hextile*`) logged code-only by `diaglog` (S21). `decode.rs` adds `DecodePool`, the P2 pool: a Tight JPEG is queued on a blocking worker under a semaphore of at most `MAX_WORKERS` (4, or one per CPU) while the reader goes on with the next rectangles, and its pixels are applied in the server's order by `apply_pending`/`apply_ready`, so a later `Raw`, `CopyRect`, `DesktopSize` or zlib rectangle always sees the JPEG before it. Tight's four zlib rectangles and ZRLE's one stay on the reader, because their bytes only mean something after every earlier rectangle (P4), and Hextile has no length prefix to buffer. `zlib-rs` is a direct dependency for ZRLE's stream: enabling it on `flate2` would be a no-op here, since `winscard` (through `sspi`'s smart-card support) enables flate2's C `zlib` backend and flate2 only uses zlib-rs when no C backend is compiled; Tight keeps `flate2`. `Decoders` holds the three states per session (the four Tight streams, ZRLE's one, the pool). The pane needs no change: ZRLE and Hextile rectangles reach it as the same BGRA `KIND_RECTS` messages. **Not built:** no worker decodes Tight zlib or ZRLE rectangles (herding their stream state per worker is not worth the risk yet), and JPEG is still decoded to BGRA rather than YUV (P2's `turbojpeg` option).
- **V6 (quality, scaling, the HUD, "Server-bound" and automatic reconnection; backend `a0e4e14d`).** The backend is R9's four levels and the adaptive controller (`quality.rs`), the `ExtendedDesktopSize`/`SetDesktopSize` handling and the lossless refresh of a quiet desktop (`rfb.rs`, `session.rs`), the hidden-tab pause, and `stats.rs` behind the two commands the tab uses: `vnc_set_quality { id, quality } -> bool` and `vnc_stats { id } -> { encoding?, quality, level, throughputBps?, roundTripMs?, decodeMs?, requestToUpdateMs?, serverBound } | null`. The tab is `src/features/vnc/vncStats.ts` (the five choices, what a saved `lan`/`broadband` level means — `high`/`medium`, as `session.rs` maps them — the labels, the commands and the poll's normalization), `vncScaling.ts` (R10's request, framed exactly as `../rdp/inputQueue.ts` frames `Control::Resize`), `vncReconnect.ts` (R12's own schedule, imported and not copied, and what a VNC failure means) and `VncStatusHud.tsx`, wired in `VncView.tsx`, `TabBar.tsx` and `App.tsx`. **Quality (R9).** A connected VNC tab offers `Quality: Automatic / Lossless / High / Medium / Low` in its tab menu and the palette, the level in force marked `✓`, and the pane sends the choice with `vnc_set_quality` at once, with no reconnect; it sends nothing while the choice is the level the session started at, and sends it again only when the menu changes. **Scaling (R10).** `Remote` asks the server for the pane's size in device pixels (`fitSize`, 300 ms after the pane stops changing, as the RDP pane does) and asks again after a reconnection; a server that never announced `ExtendedDesktopSize` ignores it and the picture is scaled as `Fit` does. `Fit` and `1:1 pixels` never ask. **The HUD (R14).** `VncStatusHud` is RDP's chip (`.rdp-hud`) with the VNC rows — encoding (`Raw`, `CopyRect`, `Tight`, `Tight + JPEG`, `ZRLE`, `Hextile`), the quality mode and the level in force, presented fps, throughput, the fence's round trip, decode time and the compositor this version draws with (the main thread's 2D canvas) — and the **Server-bound** badge. It is toggled from the tab menu and the palette ("Toggle the remote desktop's status display", shared with RDP's). `vnc_stats` is polled once a second while the session is connected, because R14's notice must raise while the HUD is hidden; the frames presented per second are sampled only while it is open. While it is closed, the same condition raises one dismissible notice per session ("The server is slow to send updates. Tips to make it faster"), with **Dismiss**. **Automatic reconnection (R14).** A `connection` end (`closed`, `aborted`, `timeout`, `failed`) and a host that stops answering during an attempt (`unreachable`, any reason but `refused`) are retried with R12's schedule: 1, 2, 5 and 10 s, then every 30 s, up to ten attempts. The pane shows a "Connection lost" banner with "Reconnecting in N s (attempt N of 10)", **Reconnect now** and **Cancel**; a reconnection uses the credentials the session was connected with (a typed password is kept in memory for it and never written anywhere), and the counter goes back to zero once the desktop arrives again. Every failed attempt and the end of the attempts are logged code-only through `remoteDiag`. Never retried: `authFailed`, `passwordRequired`, `unsupportedSecurity`, `insecurePeer`, `encryptionRequired`, `unavailable`, `invalidField`, `protocol`, `alreadyOpen`, `cancelled`, `unreachable`/`refused`, the server's own `closed` end, and the tab menu's Disconnect. **L78a closed.** A VNC tab no longer offers the RDP-only **Sign out** (nor **Open in native client**, whose VNC launcher is V10), and it offers **Disconnect**, **Send Ctrl+Alt+Del**, **Status display**, **Quality** and **Scaling** instead. **Not built:** a level or scaling picked mid-session is not written back to the session (`sessions.json` keeps the saved `quality`/`scaling`, and the next connection starts there), Refresh screen, Save screenshot, the View only toggle and View only/shared-session menus (V9), and the native launcher (V10).
- **V7 (VeNCrypt X.509 with SPKI pinning, downgrade protection, the trust prompts; backend `00f27f14`).** `security.rs` is R5's choice as a pure function of what the server offers, whether the host has a pin, whether the connected socket's peer is private (R5b) and whether the session has a password: VeNCrypt with an X.509 sub-type first (`262 X509Plain`, `261 X509Vnc`, `260 X509None`), then RSA-AES named and refused, then clear text only to a private peer or with `security: "none"`, and never after a pin. `vencrypt.rs` runs the sub-type over rustls with a verifier that accepts any chain but still checks the handshake signature, and the pin is verified **before the first credential byte**: unpinned is `unknownHost` (with the fingerprint and the certificate's fields), a changed key is `certificateChanged` (both fingerprints), an unreadable certificate is `certificateUnreadable`, and a failed handshake is `tls`. `known_hosts.rs` reuses RDP's store with its own file `vnc_known_hosts.json`, and `vnc_known_hosts`, `vnc_trust_host` and `vnc_forget_host` list, store and drop pins; storing a different key without forgetting first is refused. Anonymous TLS is never chosen (rustls has no anonymous key exchange, §13 Q4) and VeNCrypt `Plain` (256) is never used. The pane (`vncSession.ts`, `VncTrustPrompt.tsx`, `VncView.tsx`) mirrors the new errors and shows R6a's first-use prompt (subject, issuer, validity, SPKI fingerprint; **Trust and connect** stores the pin and reconnects, **Cancel** stores nothing and connects to nothing), R6b's changed-certificate prompt (expected and received fingerprints, **Cancel** as the default and **Forget old key and trust new**) and R5's downgrade prompt (**Cancel** keeps the pin, **Forget pin** drops it and reconnects). Because the backend's changed-certificate error carries the two fingerprints only, the changed flow forgets the old pin, then makes one connection attempt that is expected to be refused (`unknownHost`), and pins only if the fingerprint received then is exactly the one the prompt showed; a certificate that changed again in between is shown in full instead of being trusted unseen. Every trust, forget and refusal failure reaches `remoteDiag` by code only: fingerprints, certificate fields, passwords and server text stay out of the log. `vncReconnect.ts` never retries any of these decisions. **Not built in V7:** RSA-AES itself — 5, 13, 129 and 133 are named and refused with `unsupportedSecurity` (no `eax` crate and no offline test server to guess a handshake against), so RSA-AES-only servers need the native client; anonymous TLS; the SSH tunnel (V8); a Settings → Known VNC hosts page (pins are forgotten from the downgrade prompt only, although `vnc_known_hosts` already answers the list); R5's "Connect through SSH…"/"Connect without encryption" buttons on the clear-text refusal (the message explains both settings, and a public peer needs `security: "none"` on the session); and the native client's security carry-over (V10).
- **V8 (SSH tunnel, R5a; backend `4ffcf2b8`).** `src-tauri/src/vnc/tunnel.rs` connects the saved SSH session — its target, jump hosts, proxy command, `known_hosts` policy and credentials — through `ssh::connect_proxied` and then opens a `direct-tcpip` channel to the VNC host, which the SSH server resolves: **no socket of ours reaches the VNC host**, and the host key is checked and the login finished before the channel — and so before the first RFB byte — is opened. The channel is an `rfb::Stream` like the socket it replaces, so the handshake, the decoders and the input path are unchanged; `security::choose` allows clear-text RFB inside the tunnel (R5b judges the SSH leg), a VeNCrypt X.509 server still gets TLS inside it, and `Tunnel` drops the SSH connection and its jump hosts with the session. `vnc_connect`'s request carries `tunnel: { host, port, username, auth, jumps?, proxyCommand?, trustedFingerprint?, storage? }` — the shape `tunnel_start` receives — and the SSH failures become typed `VncError`s that carry no backend text: `sshHostKey { host, fingerprint, hop? }`, `sshHostKeyChanged { host, fingerprint, hop? }`, `sshAuthFailed { hop? }` and `sshTunnel { reason, hop? }` with `secretMissing`, `passwordCommand`, `timeout`, `jumps`, `proxy`, `unreachable`, `channel` or `failed`. The tab is `src/features/vnc/vncTunnel.ts` (the saved SSH session `tunnelVia` names, resolved with its chain — jump hosts first, the target last — its login read by the backend from the keyring, and `patchVncTunnel` for a hop's trusted fingerprint or typed password, 0 being the SSH target as the backend counts it), `VncRefusalPrompt.tsx` and the new phases of `VncView.tsx`; `App.tsx` passes the library, the session editor and the encryption choice the refusal makes. A tunnel whose SSH session (or jump chain) no longer resolves shows "The SSH session used for this tunnel no longer exists", opens the session's editor once and sends nothing to the VNC host; the pane reads the saved session's `security`/`tunnelVia` on each attempt, so a tunnel fixed in the editor takes effect on **Reconnect**. An unknown SSH host key is asked with SSH's own prompt (host, fingerprint, and the jump host when it is one) **before any RFB byte**; **Trust and connect** retries with `trustedFingerprint`, which the backend records in the user's `known_hosts`. A changed key is shown and refused with no trust offered, and `secretMissing`/`sshAuthFailed` ask for the SSH password — labelled with the hop — retrying with `auth: { method: "password" }` and the chosen `storage`. `vncReconnect.ts` never retries any of these, and every failure reaches `remoteDiag` by code only: never a password, a fingerprint or the SSH backend's own text. R5's clear-text refusal now has its buttons: `insecurePeer` opens **Connect through SSH** (a saved SSH session becomes `security: "ssh-tunnel"` + `tunnelVia`, saved to the session and used at once), **Connect without encryption** (a second confirmation, then `security: "none"`) and **Cancel**; with no saved SSH session the notice offers the session editor instead. **Not built in V8:** the native client's local forward for a tunnelled session (V10) and a Settings page for a VNC session's SSH tunnel (the session editor's list is the only place to choose it).

## 11. Testing and CI

- Unit: address parsing, sanitising, the private-peer ranges, every decoder against fixtures captured from TigerVNC, TurboVNC and x11vnc, the quality controller (thresholds, hysteresis, idle periods) from synthetic measurements, the bytes of each menu action, the native-launcher argv and environment.
- Fuzzing: each decoder and the handshake parser.
- Integration (Linux CI): TurboVNC and TigerVNC Xvnc, and wayvnc headless, in containers, connected with each security type, encoding and the SSH tunnel (with a jump host); a downgrade proxy; the P5 benchmark with `tc netem` for the WAN column.
- Manual matrix before removing "Preview": TigerVNC, TurboVNC, wayvnc, GNOME Remote Desktop, KRfb, x11vnc, QEMU/libvirt, macOS Screen Sharing, RealVNC Server.

## 12. Risks

- **Server-bound smoothness:** a slow server caps any client. Mitigated by the HUD's "Server-bound" hint and the guide, not by the client.
- **Extension support varies:** Continuous Updates and Fence come from TigerVNC, wayvnc and (to verify) TurboVNC. LibVNCServer servers (x11vnc, KRfb, GNOME Remote Desktop), QEMU and macOS fall back to pipelining (R7); the WAN target applies to the first group.
- **WebKitGTK:** Worker WebGL and hardware acceleration vary by version and driver; the P3 fallback and the HUD make it visible, and the V2 spike measures it.
- **Anonymous TLS and rustls** (§13 Q4): without it, TigerVNC's default `TLSVnc` cannot connect encrypted.
- **GNOME Remote Desktop** defaults to RDP and its VNC is unencrypted: documented, with the SSH tunnel.

## 13. Open questions

- Q1. Open H.264: besides wayvnc and PiKVM, which servers send it, and does any send 4:4:4 for sharp text?
- Q2. macOS Screen Sharing: it seems to offer VNC Authentication only when "VNC viewers may control screen with password" is on, and otherwise only Apple's types (30 and up). Support Apple's Diffie-Hellman natively, or only through the native launcher?
- Q3. UltraVNC and TightVNC file transfer extensions: a later PRD if users ask?
- Q4. Anonymous TLS: add an OpenSSL-based TLS path for anonymous (EC)DH only (vendored OpenSSL grows the build), or not support anonymous TLS and steer those servers to the SSH tunnel or X.509?

## 14. References

- RFB community protocol specification: <https://github.com/rfbproto/rfbproto/blob/master/rfbproto.rst>
- TigerVNC (Continuous Updates, Fence, congestion control, decoder pool, auto quality): <https://github.com/TigerVNC/tigervnc> (`common/rfb/Congestion.cxx`, `common/rfb/DecodeManager.cxx`, `common/rfb/EncodeManager.cxx`, `vncviewer/CConn.cxx`)
- TurboVNC (Tight + libjpeg-turbo, quality and compression levels, automatic lossless refresh): <https://turbovnc.org/> (`doc/performance.txt`)
- neatvnc / wayvnc (H.264, extensions, RSA-AES): <https://github.com/any1/neatvnc>, <https://www.phoronix.com/news/WayVNC-0.5-Released>
- TigerVNC viewer manual (H.264, `VNC_PASSWORD`): <https://tigervnc.org/doc/vncviewer.html>
- RDP PRD (shared transport, rendering, capture, credentials): [rdp-prd.md](rdp-prd.md)
