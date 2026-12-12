# PRD: Remote Desktop (RDP) sessions

Status: draft v2 (after five-lens review) · Branch: `feat/rdp` · Date: 2026-12-09

## 1. Summary

PlexusTerm gains RDP as a new session kind, delivered as a **hybrid**:

1. **Embedded**: the remote desktop runs inside a PlexusTerm tab, drawn on a canvas, powered by [IronRDP](https://github.com/Devolutions/IronRDP) (Rust, MIT/Apache-2.0).
2. **Native client**: the same saved session opens in the system's RDP client (`mstsc` on Windows, Thincast or FreeRDP on Linux, Windows App on macOS) when the user wants the best possible smoothness or a feature the embedded client lacks.

The overriding quality bar is **smoothness**: the embedded desktop must feel like a native client on a LAN and stay usable over a WAN.

## 2. Problem and context

PlexusTerm users manage SSH, Telnet, Serial and Mosh hosts in one library, but Windows machines need a separate tool (mstsc, Remmina, MobaXterm). They lose the shared library, the credentials and the tab workflow.

- MobaXterm embeds RDP only on Windows, by hosting the Windows ActiveX RDP control ([Devolutions](https://devolutions.net/blog/rdp-management-showdown-mobaxterm-vs-devolutions-rdm/)). PlexusTerm is cross-platform, so that approach does not carry over.
- Connection managers such as Devolutions RDM and Royal TS let each entry choose embedded or external display, which supports G3. *(From general product knowledge; check against vendor docs before quoting.)*

## 3. Goals

- G1. Open an RDP session from the session library, quick connect and the command palette, like other session kinds.
- G2. Embedded sessions meet the §7 targets on Windows and Linux. macOS is best effort, with no §7 gate until a macOS CI job exists.
- G3. One saved session opens embedded or in the native client. The user sets a per-session default.
- G4. Credentials use the existing keyring (`src-tauri/src/secrets.rs`) and never reach the webview or disk in plain text.
- G5. MobaXterm `.ini` imports keep their RDP sessions instead of skipping them.

## 4. Non-goals (first release)

- VNC: see [vnc-prd.md](vnc-prd.md), which reuses this PRD's transport, rendering, capture and credentials.
- Embedded RD Gateway, RemoteApp, smart cards, USB, printer or drive redirection. Gateway fields are passed to the native client only (§13 Q1).
- An RDP desktop and a terminal in split panes of the same tab. A tab has one target today (`src/features/tabs/tabs.ts:66-70`), and per-pane targets are a separate project.
- Multi-monitor spanning in embedded mode (the native client covers it).
- Recording, logging, sharing or AI context for RDP tabs.
- Kerberos-only environments: CredSSP runs NTLM-only. Those users use the native client.
- Writing remote files to the *OS* clipboard as files (remote → local files are saved through PlexusTerm instead, R10c).
- Dropping SFTP-side paths into an RDP tab (local paths only in the first release).

## 5. Users and scenarios

- **Sysadmin with mixed fleets**: SSH into Linux and RDP into Windows servers, from the same library and tab bar.
- **Developer with a Windows VM**: a long-running desktop in its own tab or window next to terminal tabs.
- **Support on a slow link**: needs a session that stays responsive at reduced quality, and one click to fall back to the native client.

## 6. Functional requirements

Each requirement lists its acceptance criterion (**AC**).

### 6.1 Session model

- R1. New `RdpTarget` in `SessionTarget` (`src/features/sessions/types.ts:117`):
  `{ type: "rdp", host, port, username?, domain?, adminSession, resolution: "fit" | {width,height}, scale, mode: "embedded" | "native", performance: "auto" | "lan" | "broadband" | "low", clipboard, audio, allowNonNla, gateway?, gatewayUser? }`.
  Defaults:
  - `port` 3389, `adminSession` false, `mode` "embedded", `resolution` "fit", `performance` "auto".
  - `clipboard` true (text only, with the §9 limits), `audio` false, `allowNonNla` false.
  - `scale` follows the window's device pixel ratio, rounded to 100/125/150/175/200 %.

  **AC:** a session saved with only a host round-trips with exactly these defaults.
- R2. Every place that branches on session kind or target type handles `rdp`:
  - **Exhaustive switches**, which get an `rdp` case:
    - `targetTitle` (`types.ts:126`).
    - `backendFor` (`terminal/backend.ts:138`). It throws, as `shared` does.
    - `hostKeyOf` (`history/history.ts:29`). It returns `rdp:host:port` and records nothing.
  - **If-chains that fall through to SSH**, which test `isRdpSession` first, because the compiler will not flag them:
    - `sanitizeSession` (`library.ts:156`) and `toTarget` (`library.ts:439`).
    - `sessionsExport.identity` (`sessionsExport.ts:28`) and the `iniImport` identity (`iniImport.ts:143`).
    - `sessionTooltip` and `KIND_ICONS` (`SessionsPanel.tsx:62-77`), and `sessionSync`.
  - **Tab restore:** `sanitizeTarget` (`tabs/tabsPersist.ts:137`) gets an `rdp` case. The "unknown target" test at `tabsPersist.test.ts:260` switches its fixture to `"vnc"`.

  **AC:** one unit test per listed function covers `rdp`.
- R3. The saved-session library, form (`sessionForm.ts`), edit dialog (`SessionEditDialog.tsx`), export, sync and MobaXterm importer (`iniImport.ts`) support the new kind.
  - MobaXterm-encrypted passwords are not imported, and imported redirection flags are dropped.
  - **AC:** the `RDP: 1` skip assertion in `iniImport.test.ts` becomes an imported-session assertion.
- R3a. **Forward-compatible library first.** Today `parseLibrary` rejects the whole library if any session has an unknown kind (`library.ts:358-393`), and sync merges through it (`sessionSync.ts:101`). One machine on the new version would therefore break sync for every older one.
  - Before RDP sessions can be created, a release ships that keeps unknown-kind sessions as opaque entries: it preserves them on save and sync, and hides them in the panel.
  - **AC:** a library containing `{kind:"vnc"}` loads, saves and syncs without losing that entry.
- R3b. Quick connect gets a protocol selector (SSH | RDP). The RDP field accepts `[DOMAIN\]user@host[:port]`.
  - Palette commands: "New RDP connection", "Send Ctrl+Alt+Del", "Release keyboard", "Open in native client", "Toggle RDP HUD".
  - **AC:** the parser is unit-tested, and each palette command appears only when it applies.
- R4. Restored RDP tabs reconnect lazily: only when the tab first becomes visible, and only then ask for a password.
  - **AC:** restoring 5 RDP tabs opens no connection until one is shown.

### 6.2 Embedded session

- R5. The pane renders `RdpView` as a new branch in `App.tsx`'s `renderPane` (next to `SharedView`, `App.tsx:3031`).
  - An RDP tab has exactly one pane. `canSplit` (`App.tsx:871-872`) excludes `rdp`, as it does `shared`. AI chats and file viewers do not attach to it.
  - **AC:** splitting is unavailable on RDP tabs, and only one connection exists per tab.
- R5a. **Guards for terminal-only features.** RDP tabs are excluded from all of these:
  - Find in all tabs (`findAll.ts:159`).
  - Broadcast and multi-exec (`App.tsx:1012-1014`).
  - Macros, AI context and run-from-chat.
  - Recording, logging and ZMODEM.
  - SFTP and the explorer (`App.tsx` SFTP gate), dev mode, sharing, and the diagnostics terminal probes.

  `TabBar.hostOf` (`TabBar.tsx:111-116`) returns the RDP host. Move-to-window (`App.tsx:1406`) is disabled until §13 Q2 ships. "Share tab" is greyed out with "Not available for remote desktops".
  - **AC:** each guard has a test.
- R6. **Connection and certificate trust.** TCP → TLS (`ironrdp-tls`) → NLA/CredSSP (NTLM). After the TLS upgrade and **before** `connect_finalize`, so before any CredSSP token is sent, the backend:
  1. Computes SHA-256 of the server certificate's SubjectPublicKeyInfo.
  2. Checks it against `rdp_known_hosts.json` in the app config dir. Entries are keyed `host:port` and hold `{ spkiSha256, subject, firstSeen }`.
  3. Passes the same SPKI bytes to CredSSP as `server_public_key`, so CredSSP's `pubKeyAuth` binding covers the pinned key.

  If the host is unknown, the backend rejects with the fingerprint. The caller retries with `trustedFingerprint` set to that exact value, the same contract as `ssh_connect` (`ssh/mod.rs:293-330`).
  - **AC:** the integration test shows no CredSSP bytes are written before the pin check.
- R6a. **First connection to an unknown certificate.** A prompt shows the host, the certificate's subject, issuer and validity, the SHA-256 SPKI fingerprint, and whether the certificate is self-signed. Choices: **Trust and connect**, **Connect once**, **Cancel**.
  - **AC:** "Connect once" stores nothing.
- R6b. **Changed certificate.** A changed SPKI is a separate error, `CertificateChanged`, which shows the old and new fingerprints. The connect dialog never accepts it. The user removes the pin in Settings → Known RDP hosts → Forget, then goes through R6a again.
  - Pinning the SPKI rather than the whole certificate means a renewal that keeps the key does not prompt.
  - **AC:** a changed key cannot connect without the explicit Forget.
- R6c. **Wrong credentials.** When NLA rejects the credentials, the password prompt reopens with "The user name or password is incorrect." and nothing is stored.
  - After 3 rejections the tab stops with [Login failed].
  - For a locked, expired or must-change account, the tab shows the server's reason and offers "Open in native client".
  - **AC:** each case has a test against recorded error codes.
- R7. **Graphics.** The EGFX graphics pipeline, plus RemoteFX Progressive, ClearCodec and Planar. Legacy bitmap updates are the fallback for servers without EGFX.
  - Path A (GPU) advertises capability set **V8.1 with AVC420 only**. Every set from V10 on implies AVC444 unless `AVC_DISABLED` is set (`ironrdp-egfx` `client.rs:171-196`), and AVC444 has no viable GPU route (§8.1).
  - Path B (CPU) advertises V10.x and decodes AVC444 through openh264's YUV planes. Until the OpenH264 download of §12 exists, Path B advertises V10.x with `AVC_DISABLED` (and V8.1 without AVC420), so a server never sends H.264 it cannot decode (shipped this way in slice 8).
  - **AC:** the HUD shows the negotiated capability version and codec.
  - **As built (slices 8–15b, `graphics.rs`, `src-tauri/src/rdp/openh264.rs`, `rdpOpenH264.ts`, `RdpOpenH264Prompt.tsx`, `OpenH264Card.tsx`).** Path B asks `openh264::try_load_decoder` for the library in `<app_local_data_dir>/openh264/` when the session starts; `advertised_capabilities(true)` then sends V10.x with AVC420 and AVC444 and the pipeline decodes both, and without it the sets carry `AVC_DISABLED` (V8.1 without AVC420) exactly as slice 8 shipped. Nothing is bundled and nothing is built from source: the library is Cisco's pinned 2.7.0 binary, downloaded only when the user asks (S19, §12) and verified against a pinned SHA-256 before it is renamed into place. A live Path B session offers it in the pane (`Enable H.264…` and `Not now`, without ever downloading by itself); the consent dialog names the pinned `ciscobinary.openh264.org` address and the hash check, shows Cisco's notice, and only its **Download and enable** fetches anything. An install during a session offers **Reconnect**, because the session that was already open advertised AVC disabled; Settings → Connections → **H.264 video (Cisco OpenH264)** shows the installed version (2.7.0) with **Remove** and offers the download on a fresh installation, or says the platform has none. `Not now` is remembered (`localStorage`), so later sessions are quiet while Settings always allows downloading. The pinned version's copy of the binary is also what `openh264-sys2` 0.9's hash allowlist accepts, so a file PlexusTerm installs is one the loader takes.
- R8. **Resolution and DPI.**
  - Remote size = pane CSS size × `devicePixelRatio`. Width and height are clamped to 200–8192 and the width is rounded down to even (`displaycontrol` `client.rs:47-48`).
  - The size is sent with `DesktopScaleFactor` = round(DPR × 100) through `ActiveStage::prepare_resize` once `display_control_ready()` is true. ResetGraphics and Deactivate-Reactivate are handled.
  - Resizing is debounced 300 ms and also triggered when the DPR changes. While a resize is pending, the old frame is scaled rather than blanked.
  - "Fit" scales on the GPU for servers without Display Control.
  - **AC:** dragging the window between a 100 % and a 150 % monitor resizes the remote desktop and keeps its text sharp.
- R9. **Keyboard capture.** Keys are sent as scancodes (layout-independent), with Unicode events for IME composition, including AltGr and dead keys. Mouse, wheel and horizontal wheel are sent too.
  - Focusing the RDP pane captures the keyboard. A badge, "Keyboard captured — Ctrl+Alt+Home releases", shows for 3 s, followed by a small lock icon.
  - While captured, Alt+Tab, Win, Ctrl+Esc and PlexusTerm's palette, tab and pane shortcuts go to the remote.
  - Never captured: the release chord (configurable) and chords the OS reserves (Ctrl+Alt+Del, Linux Ctrl+Alt+F1–F12).
  - Clicking outside the pane also releases. Send Ctrl+Alt+Del is a tab-menu and palette action.
  - **AC:** with capture on, Ctrl+Shift+P reaches the remote. After the release chord, it opens the palette.
- R10. **Shared clipboard.** CLIPRDR through `ironrdp-cliprdr` 0.9, with a `CliprdrBackend` over Tauri's clipboard plugin rather than `ironrdp-cliprdr-native`. It is switchable per session and follows the §9 limits.
  - **Text** (`CF_UNICODETEXT`) works both ways.
  - **Images** (`CF_DIB`/PNG) work both ways, through the clipboard plugin's image read and write.
  - The local clipboard is announced to the remote when the RDP pane gains focus and whenever it changes while focused (a format list only). Its data is sent only when the remote asks for it on paste.
  - **AC:** text and a screenshot copied locally paste into Notepad and Paint on the remote. Text and an image copied remotely paste locally.
  - **As built (slice 13, `src-tauri/src/rdp/clipboard.rs`).** The session attaches the CLIPRDR static channel (`ironrdp-cliprdr`'s `Cliprdr` processor) only when the session's `clipboard` switch is on: off, the channel is not attached, so the server never sees a clipboard. The OS clipboard is read and written by one thread of its own through `tauri-plugin-clipboard-manager` (never on the main thread: the plugin warns that reading it there can deadlock), behind a `SystemClipboard` trait so tests drive it with a fake. The `CliprdrBackend` only queues what the session loop must send (`Cliprdr::initiate_copy`, `submit_format_data`, `initiate_paste`); the loop drains that queue after every PDU and on every clipboard event.
    - **Formats.** Local text is offered as `CF_UNICODETEXT`, a local image as a `CF_DIB` (a 40-byte `BITMAPINFOHEADER`, 32 bits a pixel, `BI_RGB`, bottom-up BGRA: what Notepad, Paint and Word read). From the remote, this side pastes the first format it can show — `CF_UNICODETEXT`, else `CF_DIB`, else `CF_DIBV5`, else a registered format named `PNG` — and asks for nothing else; a response it cannot decode, or that is over the §9 caps, is dropped with a log line that carries only the kind. `CF_DIB` decoding accepts `BI_RGB` 24/32 bits and the standard `BI_BITFIELDS` masks; PNG (8 bits a channel, all colour types except a palette) is decoded with the `png` crate.
    - **When it is announced.** On the channel's initialization, when the pane gains the keyboard, and every 500 ms while the pane has it (the text always; the image every fourth poll, because reading an image costs far more). A format list never carries data. What was just written to this side's clipboard from the remote is remembered (`ironrdp-cliprdr`'s `LoopDetector`, a 2 s window) and never announced back to it.
    - **Focus.** The pane reports the keyboard in a `[u8 5][u8 flags]` message on the video socket (bit 0): the session announces and polls only while it is set. A pane that is not the active tab's, or is scrolled out of view, reports no focus.
    - **§9.** Text from the remote is capped at 16 MiB and images at 8192 a side and 256 MiB decoded; the caps apply in both directions. Clipboard errors — a channel the server never joined, a PDU that does not encode, an unreadable clipboard — are logged by kind and never end the session. `Content`, `Image`, `Intent` and the backend print their shape, never their bytes, so no log line can carry clipboard content.
    - **Files** are slice 13b, below (`R10a`–`R10c`): the channel then also advertises `CB_STREAM_FILECLIP_ENABLED`. Off, or without slice 13b, it advertises no file capability (the server's `CAN_LOCK_CLIPDATA` is downgraded away because this side does not offer it).
- R10a. **Paste local files into the remote.** Files copied in the OS file manager or the PlexusTerm explorer are offered to the remote as `FileGroupDescriptorW`. The remote pulls their contents with `FileContents` range requests, which the backend serves from disk in chunks (`ChunkedFetch`, `ironrdp-cliprdr` `chunked_fetch.rs`). Ctrl+V in a remote Explorer window or on the desktop then copies them.
  - Folders are sent recursively as relative paths.
  - A progress toast shows files, bytes and a Cancel button. Cancelling answers the outstanding requests with failure.
  - **AC:** copying a 2 GB file and a folder of 1,000 small files locally, then pasting in remote Explorer, produces identical files (hash-checked).
  - **As built (slice 13b, `src-tauri/src/rdp/files.rs` + `clipboard.rs`).** With the clipboard shared, the channel advertises `CB_STREAM_FILECLIP_ENABLED`; off, it is not offered at all. The paths are listed once, when they are copied or dropped (`files::collect_local`): absolute local paths only, folders walked recursively into relative `\`-paths (a folder is a `DIRECTORY` descriptor of its own), sorted, symlinks skipped rather than followed, capped at 10,000 files and 10 GB. `initiate_file_copy` sends the list; the crate stores it and answers the remote's `FileGroupDescriptorW` request. Each `FileContents` request the remote sends is served from disk in 512 KiB pieces (`files::FileShare::serve`): only an index of the current offer, only a `RANGE` inside the file's size read now, never more than one chunk and never more than the file still holds (the remote's `cbRequested` is a maximum, MS-RDPECLIP 2.2.5.3, so a request that reaches past the end is answered with the short tail — a failure there aborted a Windows Explorer paste of a file the remote pulled in whole 256 KiB chunks), and a directory, an unknown index, a request of no bytes or a position past the file answers with a failure, which also marks the offer failed so the toast ends instead of waiting for a Cancel. Cancel answers every further request with a failure. Progress (files, bytes) is polled by the tab (`rdp_files_state`), which draws the toast and its Cancel; nothing here logs a path, a name or a byte.
- R10b. **Drag and drop into the remote.** Dropping onto an RDP pane works from the OS file manager (Tauri `onDragDropEvent`, as `SftpPanel.tsx:373` uses) and from the PlexusTerm explorer (`pathDrag.ts`):
  - **Files and folders:** placed on the remote clipboard as in R10a. Once the format list is acknowledged, the pointer moves to the drop point, a left click is sent there, then Ctrl+V. The files land in the Explorer window or on the desktop under the cursor.
  - **Text or a link** dragged from another app: placed on the remote clipboard as text, then pasted the same way.
  - While dragging over the pane, an overlay shows "Drop to copy N files to the remote desktop".
  - The click before Ctrl+V can be turned off in Settings → Connections ("Click the drop point before pasting"; on). With it off, the files paste into the remote window that has focus.
  - Drops are ignored when clipboard sharing is off for the session; the overlay says "Clipboard sharing is off for this connection".
  - SFTP-side paths are refused with "Only local files can be dropped on a remote desktop" (§4).
  - **AC:** dropping 3 files on the remote desktop's free area creates them there. Dropping onto an open remote Explorer folder copies them into that folder.
  - **As built (slice 13b, `RdpView.tsx`).** The pane subscribes to Tauri's `onDragDropEvent` (as the SFTP panel does) and shows the overlay with the number of files while they are over it; the app's own drags (`pathDrag.ts`, the explorer's rows) reach it through a `data-rdp-drop` attribute and a `plexusterm:rdp-drop` event, with the release point the pane recorded. `rdp_copy_files` lists and offers the paths and resolves when the remote answers the format list (3 s at most): only an accepted list sends the click and Ctrl+V, through the tab's ordinary input queue (pointer move, left button down and up, Ctrl+V). A drop is refused with a message when the session does not share its clipboard, and an SFTP session's paths are refused with "Only local files can be dropped on a remote desktop". **The click before Ctrl+V is always sent**: the "Click the drop point before pasting" setting of this requirement is not built yet (it needs Settings → Connections). Text or a link dragged from another application is not handled either. **Unverified:** the whole sequence against a real Windows Explorer or desktop (no Windows host in the test environment; §13 Q7).
- R10c. **Copy remote files out.** When the remote clipboard holds files (`FileGroupDescriptorW`), the tab menu and palette offer **Save copied files…**. It asks for a local folder and downloads the files with `FileContents` requests, showing progress.
  - Pasting into a local PlexusTerm explorer pane does the same into that folder.
  - **AC:** copying a folder in remote Explorer and choosing Save copied files… reproduces it locally (hash-checked).
  - **As built (slice 13b, `files.rs` + `mod.rs` + `App.tsx`/`TabBar.tsx`).** The pane polls its session once a second; when the remote's format list names `FileGroupDescriptorW`, the tab menu and the palette offer **Save copied files…** (and nothing else changes). Choosing it asks for a folder (`@tauri-apps/plugin-dialog`) and calls `rdp_save_files`: the download is the only thing that ever fetches remote files. The remote's file list is asked for with `Cliprdr::initiate_paste` and parsed by the crate, whose own name sanitising is not what protects this side: every name is untrusted input and PlexusTerm checks it again itself (`files::safe_component`, below); this side then sends `FileContents` `SIZE` and `RANGE` requests one file at a time and writes each range as it arrives, bounded at 10 GB per session. Every name is checked again before anything is written: absolute paths, `..`, drive letters, control characters, reserved characters, Windows device names and names over 255 bytes are refused, and the destination is created with `create_new`, so an existing file is never overwritten (`name (1).ext` is used). Folders of the destination are created one component at a time and any that already exists as a symbolic link (or as something that is not a folder) is refused with the name error, so a link left inside the chosen folder cannot take the download outside it (L71). The download stops immediately on Cancel, and the two directions cancel apart: a download's Cancel leaves the file list of a drop (or of a paste in progress) being served, and an offer's Cancel does not touch a running download (L71). A toast that ended in a failure or a cancel stays until it is dismissed. Progress and Cancel are the same toast as R10a; the pane reports the remote's "offers files" state to the tab through `rdpFiles`/`onFilesChange`. **Not built:** pasting into a local PlexusTerm explorer pane, which this requirement also asks for (its drop targets are outside this slice's files).
- R11. **Audio output** through `ironrdp-rdpsnd`, off by default. Deferred until users ask for it (§13 Q3).
- R12. **Reconnect.** On network loss the pane shows [Connection lost] and retries after 1, 2, 5, 10 and 30 s, then every 30 s, up to 10 attempts.
  - The latest `ActiveStageOutput::AutoReconnectCookie` is kept in memory and passed to `ClientConnector::with_auto_reconnect_cookie`. On `AutoReconnectFailed` it falls back to a full login with the stored credentials. A rejected login stops the retries and prompts.
  - Setting: "Reconnect RDP sessions automatically" (on).
  - **AC:** dropping the network for 20 s returns to the same remote session without a prompt.
  - **As built (slice 14, `RdpView.tsx` + `rdpReconnect.ts`).** The backend reports every end as before; a session that ends with a **network loss** — an `unreachable` whose reason is not `refused`, or a `tls` failure under a live session — is not shown as an error: the pane keeps a `lost` phase with the error, the attempts already made and whether one is running, and arms one timer for `reconnectDelayMs(attempt)` (1, 2, 5, 10 s, then 30 s: ten attempts, `RDP_RECONNECT_MAX_ATTEMPTS`). The overlay says "Connection lost" with "Reconnecting in N s (attempt N of 10)" (or "Reconnecting…" while an attempt runs) and offers **Reconnect now** (an immediate attempt) and **Cancel** (stops the sequence, `lostCancelled`, with **Reconnect**). The tab icon shows `reconnecting` with the attempt number (R14a). Each attempt is a full `rdp_connect` with the credentials the session was connected with: `attempt.current` keeps a typed password (in the webview's memory only, never on disk) exactly as the Path A fallback already did, and a session connected with the saved password reconnects with `useSaved`. The counter is reset when the session delivers its desktop again (the size message that starts its frames: a reconnection that never got that far keeps counting, so a server that accepts the login and drops before drawing cannot retry for ever) and when the user starts over with **Reconnect**, so a later outage gets ten attempts again. Never retried: `authFailed`, `passwordRequired`, `usernameRequired`, `unknownHost`, `certificateChanged`, `certificateUnreadable`, `accountUnavailable`, `nlaNotAvailable`, `standardSecurityOnly`, `invalidField`, `alreadyOpen`, `cancelled`, `protocol`, `video`, `knownHosts`, `unreachable`/`refused`, and the ends `closed`, `disconnected`, `signedOut`, `signOutRefused` and `videoClosed`. When ten attempts have failed the pane shows the last error with **Reconnect**. **Not built:** the `AutoReconnectCookie` (ironrdp-session 0.13 exposes no `AutoReconnectCookie` output, so a reconnection is a full login — the AC's "without a prompt" holds through the credentials above, and the remote session is rejoined rather than resumed mid-state), and the "Reconnect RDP sessions automatically" setting (Settings → Connections is outside this slice: the retries are always on and **Cancel** stops them). **Unverified:** a real network drop against a Windows host.
- R13. **Status HUD** (toggleable): connection state, path A or B, capability version and codec, presented fps, decode time, round-trip time, and whether hardware decoding is active.
  - **As built (slice 14, `RdpStatusHud.tsx`, `rdpStats.ts`, `src-tauri/src/rdp/stats.rs`).** Toggled from the RDP tab menu (**Status display**) and the command palette (**Toggle the remote desktop's status display**); it is a chip in the pane's top-left corner that takes no pointer input, and it measures only while it is open. It shows: the connection state (the tab's own words, `reconnecting` included); the path (A or B, what the tab asked for); the EGFX capability version the server confirmed and the codec that last drew — `rdp_stats(id)` reads them from the `Stats` the session shares with its graphics thread, in `capability_version` (`8`, `8.1`, `10`, `10.1`…`10.7`) and `Codec::token` (`avc420`, `avc444`, `clearCodec`, `planar`, `remoteFx`, `alpha`, `uncompressed`, and `legacy` for a desktop drawn from legacy bitmap updates); Path A records them in `path_a.rs` (`confirm`, and the update actually drawn), Path B in its `GraphicsPipelineHandler` (`on_capabilities_confirmed`, `on_bitmap_updated`). The presented fps is counted by the pane (a presentation on Path A, a painted frame message on Path B) and sampled once a second. The decode time is Path A's chunk-to-picture time measured in the compositor (`onDecodeTime`, carried out of the Worker in a `decoded` message) or Path B's per-message decode measured on the graphics thread, both smoothed (`Stats::decode`, one message in five). The round trip is the frame's stamp on its `END_FRAME` to the tab's acknowledgement (P4, one clock, §7), recorded on Path A only; Path B has no acknowledgement to measure and shows a dash, as it does for anything not measured yet. Hardware decoding is asked of the platform (`MediaCapabilities.decodingInfo`'s `powerEfficient`) since WebCodecs does not report it: Path B is always software, Path A is what the platform says (unknown where there is no MediaCapabilities, e.g. some WebKitGTK builds). `rdp_stats` answers `null` for a session that is not live and omits what was not measured. No wire or event contract changed: the values travel on a new command only.
  - **Unverified:** the hardware-acceleration answer on WebView2 and WKWebView (no Windows or macOS machine in the test environment), and that presented fps and decode time match a real host's (§7's rows still need a Windows host).
- R14. Full screen reuses the existing full-screen pane behaviour.
- R14a. **Tab lifecycle.**
  - Closing an RDP tab disconnects without asking, and the remote session stays logged on, as with mstsc. The tab menu offers **Sign out** (logoff) and **Disconnect**.
  - The tab icon shows connecting (spinner), connected, reconnecting (spinner, with the attempt number in the tooltip) and failed (red).
  - After 3 s the pane shows "Waiting for the host… N s (Esc cancels)".
  - RDP tabs join tab groups, tab sets and layout history like other tabs.

### 6.3 Native client

- R15. "Open in native client" appears in the session menu and in the tab menu of a live RDP tab, and can be the per-session default. Starting a native-mode session opens no tab and shows "Opened in &lt;client&gt;".
- R16. **Client discovery**, per OS. The first match wins, and Settings → Connections can override it.
  - Windows: `mstsc.exe`.
  - Linux: `thincast-client`, then `xfreerdp3` / `xfreerdp`, then `remmina`, then the Flatpaks `com.freerdp.FreeRDP` and `org.remmina.Remmina`.
  - macOS: Thincast, then Windows App, which is opened with the `.rdp` file through `open` because it accepts no arguments.

  When nothing is found, the action is disabled with "No RDP client found. Install FreeRDP 3 (`xfreerdp3`) or set a client in Settings → Connections.", and a native-default session opens embedded with a notice.
  - **AC:** discovery is unit-tested with a fake `PATH`.
- R17. **Passing credentials safely.** The password is never written to disk or placed in process arguments.
  - **Windows:** the credential is written with `CredWriteW` (target `TERMSRV/<host>`, `CRED_PERSIST_SESSION`), never with `cmdkey /pass:`, which puts the password in argv. It is deleted with `CredDeleteW` when `mstsc` exits or after 60 s, whichever comes first. Entries PlexusTerm tagged and left behind are removed at the next start.
  - **FreeRDP / Thincast:** launched with `/from-stdin:force`. The password is written to the child's stdin pipe, which is then closed. `/p:` is never emitted, and a test asserts it.
  - **Remmina:** no password is passed; Remmina prompts.
  - **Process launch:** arguments are separate argv items with no shell. Values go only into `/v:`, `/u:` and `/d:`, and are rejected if they contain control characters.
  - **`.rdp` files:**
    - Created with a random name and `O_EXCL` in a per-user directory. On Unix the directory is `0700` and the file `0600`; on Windows it lives under `%LOCALAPPDATA%` with an owner-only ACL.
    - Deleted when the client exits or after 60 s.
    - Only a fixed allow-list of keys is emitted. Every field is validated: no CR/LF, port 1–65535. Drive, printer, smart-card and USB redirection is always written as disabled.

### 6.4 Credentials

- R18. Move `apply_storage` (`ssh/mod.rs:~999`) out of the SSH module into `secrets.rs`, generic over the endpoint string. `ssh_connect` and `rdp_connect` both call it after a successful login. RDP endpoints use the form `rdp:domain\user@host:port`. This is a refactor with no behaviour change, shipped as its own slice.
- R19. `passwordFlow.ts` and `PasswordPrompt.tsx` become generic over `{id, username, host, port}` plus an error predicate, and RDP reuses them.

### 6.5 UI text and docs

- R20. A new `rdp` i18n namespace in all 10 languages (`src/i18n/<lang>/rdp.ts`, added to each `index.ts`). English is the source, and the other languages are type-checked against it.
- R21. Every slice updates `docs/user-guide.md` for what it ships.

## 7. Performance targets ("as smooth as possible")

**Host prerequisite.** Windows caps RDP at 30 fps unless `HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\DWMFRAMEINTERVAL` = 15 (DWORD) and the host is restarted ([Microsoft](https://learn.microsoft.com/en-us/troubleshoot/windows-server/remote/frame-rate-limited-to-30-fps)). Benchmarks record this setting. Without it, the LAN fps target becomes ≥ 28.

Path A targets, for a 1920×1080 session on a Windows Server 2022 or Windows 11 host:

| Metric | LAN (<2 ms RTT) | WAN (50 ms RTT, 20 Mbit/s) |
|---|---|---|
| Presented fps, scrolling a browser or dragging a window | ≥ 50 | ≥ 25 |
| Frame-interval jitter (p95 − median) | ≤ 8 ms | ≤ 12 ms |
| Presented / received frames | ≥ 95 % | ≥ 90 % |
| Input added: DOM `event.timeStamp` → socket write in Rust | ≤ 4 ms p95 | ≤ 4 ms p95 |
| Display added: PDU read → rAF that paints it | ≤ 1 vsync + 8 ms p95 | same |
| Main-thread time per frame in the webview | ≤ 4 ms p95 | ≤ 4 ms p95 |
| CPU (whole app) during full-screen video | ≤ 1.5× the native client on the same machine | — |
| Time to first frame after credentials | ≤ 2 s | ≤ 4 s |

Path B targets on LAN: ≥ 30 fps window drag, ≥ 15 fps full-screen video, main thread ≤ 8 ms p95.

Rust stamps `ts_ns` on each frame and the stamp comes back in the ack, so one clock measures both ends.

Rules that serve these targets:

- P1. **Video transport.** `tauri::ipc::Channel` is not a raw-bytes path for small messages. In tauri 2.12.4 (`ipc/channel.rs:36-38, 302-319`), payloads under 1 KiB become a JSON array inside `webview.eval`, and larger ones cost an `eval` plus an `ipc://` fetch. Most idle-desktop P-frames are under 1 KiB.
  - Slice 9 starts with a **spike** measuring `Channel` against a **per-session loopback WebSocket**, both at 30 Mbit/s with 1–200 KB messages, on all three webviews. The WebSocket version: `127.0.0.1:0`, `tokio-tungstenite` (already a dependency), a one-time token from `rdp_connect`, and `connect-src ws://127.0.0.1:*` in the CSP.
  - The WebSocket is adopted if it is at least 2× better on throughput or p95 latency. Otherwise all PDUs of one frame are batched into one Channel message.
  - Either way, frames are binary `[u8 kind][u32 surface][u64 ts_ns][payload]`, never JSON or base64. Control events (state, errors, HUD) stay on `Channel`.
  - **Spike result (slice 9, 2026-12-10): the WebSocket is adopted.** Measured on WebKitGTK 2.52 (Linux, Xvfb) in a real Tauri 2.12.4 app, binary messages with a send stamp, `Channel` delivered in order as `@tauri-apps/api` does, two runs each:

    | Message | Channel, unpaced | WebSocket, unpaced | Channel p95 at 30 Mbit/s | WebSocket p95 at 30 Mbit/s |
    |---|---|---|---|---|
    | 1 KB | 51 Mbit/s (p95 611–678 ms) | 1000–1820 Mbit/s (p95 0.6–15 ms) | 2.0–2.7 ms | 0.4 ms |
    | 10 KB | 460–480 Mbit/s | 2500–3000 Mbit/s | 0.9 ms | 0.6 ms |
    | 50 KB | 1690–1920 Mbit/s | 4650–5280 Mbit/s | 1.4 ms | 0.8 ms |
    | 200 KB | 1830–2260 Mbit/s | 4590–5100 Mbit/s | 2.2–2.6 ms | 1.7 ms |

    The WebSocket is 2.2–36× better on throughput at every size and 4.6–6× better on p95 latency for small messages, past the 2× bar. WebView2 and WKWebView were not measured (no Windows or macOS machine in the spike); the Channel's fetch path is the same design there. The socket follows the §9 rules below plus a 256-bit single-use token compared in constant time, the app's own `Origin` only, one client per session (the listener closes once the tab is in), and `connect-src ws://127.0.0.1:*` in the CSP. Input and resize requests travel back on it (P5). Frames wait in a 64 MiB queue; past it, pending rectangles are dropped and the whole desktop is sent again once the tab caught up, so a slow tab never grows memory or ends the session. The budget is checked with byte counters, never by reading the queue. On Path A, where a dropped message can break later ones, an overflow drops every paint message (H.264 chunks, decoded rectangles, fills, copies, pastes) and:
    - asks the server for the whole picture at once (Refresh Rect, or Suppress Output off and on; EGFX has no key-frame request of its own), and ends the session with `pathA` if the server offers neither;
    - asks for one picture at a time: while that request is outstanding (the surfaces still wait for their IDRs) a further overflow asks for nothing more, so a tab that stays behind does not turn every frame into a refresh round trip;
    - drops each H.264 surface's chunks until one with an IDR (NAL type 5), as P3 requires, and ends the session with `pathA` (the tab reconnects on Path B) if a surface gets no IDR within 2 s of the request: the first timeout asks once more, the second ends the session;
    - turns every cache store waiting, or sent before the tab is whole again, into an eviction of its slot, which the processor forgets too, so stale pixels are never cached or pasted; an eviction only ever names a slot the tab holds, and a store for a slot that never reached it is dropped instead;
    - keeps only the newest frame end, and ends the session with `pathA` (the tab reconnects on Path B) if more than 64 KiB of kept operations pile up while the tab is stalled;
    - tells the tab with a dropped-frames message (wire kind 6), which slice 11 shows; a chunk dropped while its surface waits for an IDR counts there too.
- P2. **GPU decode, off the main thread.** H.264 is decoded with WebCodecs `VideoDecoder` and painted with WebGL from `VideoFrame`, in a dedicated Worker that owns an `OffscreenCanvas` where supported (WebView2, WebKit 16.4+). The main thread only forwards input.
- P3. **Decode every chunk; drop only at presentation.** H.264 P-frames depend on earlier frames, and `flush()`/`reset()` force the next chunk to be a key frame ([WebCodecs](https://www.w3.org/TR/webcodecs/#dom-videodecoder-flush)).
  - The renderer keeps the newest decoded `VideoFrame` per surface, `close()`s any it replaces, and paints once per `requestAnimationFrame`. It never calls `flush()` or `reset()` in steady state.
  - After configure or an error, chunks are dropped until an IDR arrives (NAL type 5), and a Refresh Rect is requested.
- P4. **Acks drive the server's rate (Path A).** EGFX `FrameAcknowledge` is queued and sent when the frame is presented, through `ActiveStage::encode_dvc_messages`.
  - Frames that are dropped or not presented are acknowledged when they are closed, so the server's window never stalls. `queueDepth` reports the frames waiting to be presented.
  - If `decodeQueueSize > 2`, acks are held back to slow the server.
  - Path B cannot do this: `GraphicsPipelineClient` acks on EndFrame (`client.rs:1928-1951`).
  - **As built (slice 12).** `EndFrame` no longer acknowledges anything on Path A. The frame id and its `ts_ns` stamp go back to the session loop (`pacing.rs`), which acknowledges the frame when the tab reports it **closed** — presented, or replaced by a newer frame before it was shown — in a `[u8 3][u32 frame id][u64 ts_ns]` message on the video socket (`input.rs`). The acknowledgement carries `queueDepth` = the frames still waiting to be presented and `totalFramesDecoded` for the session. Frames the transport itself drops or collapses are acknowledged by the transport (`transport.rs` `Next::Ack`), so a tab that fell behind never stalls the server; a tab whose decoder queue holds more than two pictures holds its reports back and sends them in order as the queue drains. The echoed stamp measures one frame from the session's clock to its presentation with one clock. Rust keeps at most 4096 waiting frames, forgetting the oldest, so a tab that stopped acknowledging cannot grow the session's memory.
- P5. **Network loop off the UI.** On Path B, `GraphicsPipelineClient` runs on its own thread behind a forwarding `DvcClientProcessor` (the pattern at `ironrdp-session` `active_stage.rs:1160-1180`), so H.264 decoding never blocks input or the other channels. Input goes through a queue that coalesces mouse moves, on the same transport as acks: never one `invoke` per event.
- P6. **Hidden tabs.**
  - When a pane is hidden (tab state or IntersectionObserver), painting stops at once. Chunks are still decoded and closed, and acks continue.
  - After 2 s, if the server's General capability allows it, Rust sends `SuppressOutput{desktop_rect: None}` (`ActiveStage::encode_static`). When `document.hidden` is true, every RDP pane suppresses immediately.
  - On show, Rust sends the full-rect SuppressOutput and a Refresh Rect (`request_full_redraw`), and decoding resumes at the next IDR.
  - Verify against Windows Server 2022 that EGFX output really stops.
  - **As built (slice 12).** The tab reports its visibility in a `[u8 4][u8 flags]` message (bit 0 the pane is on screen, bit 1 the whole page is hidden) when its tab's state, its `IntersectionObserver` or `document.hidden` changes. The pane stops painting at once and keeps decoding and acknowledging; a hidden page suppresses the output immediately, a hidden pane after 2 s, and only when the server offered Suppress Output (a server that did not keeps sending, and the tab keeps acknowledging without drawing). Shown again, the session sends the full-rect SuppressOutput, then a Refresh Rect when the server offers one, and the compositor paints what it has and drops H.264 chunks until an IDR. **Still unverified:** that a Windows Server 2022 host really stops EGFX output when asked (PRD §13 Q6; no server in the test environment).
  - **Benchmark (slice 12, headless).** `RDP_BENCHMARK=1 pnpm vitest run src/features/rdp/pathABenchmark.test.ts` measures what the tab owns without a server, on a synthetic 1920×1080 session with four surfaces (fills, a cached scroll, decoded rectangles and one H.264 chunk per surface per frame, 600 frames): 15,009 messages in 2.0 s (**7,235–7,630 messages/s, ~19 MiB/s**) with a **0.010 ms p95** per message through the compositor (state operations 0.004 ms, paints 0.010 ms, H.264 chunks 0.013 ms), one presentation per frame, and one acknowledgement per closed frame; a tab that falls behind 600 frames shows one presentation and still acknowledges all 600. Every other §7 row needs a Windows Server 2022 or Windows 11 host with `DWMFRAMEINTERVAL = 15` and a real webview: presented fps, jitter and presented/received ratios, the input and display latencies measured with the echoed `ts_ns`, main-thread time with a real WebCodecs decode, CPU against the native client, time to first frame, and whether EGFX really stops under Suppress Output. Those are recorded by the same script on such a host, and their results go in the slice 12 PR and the release notes. On this Linux machine WebKitGTK with a stub decoder and a recording WebGL context is what was measured.
- P7. **Path B copies.** Rectangles are BGRA and coalesced per EGFX frame into one message. They are uploaded with `texSubImage2D` straight from the received `ArrayBuffer` into a persistent surface texture: no `ImageData`, at most 3 copies from Rust to the GPU.

## 8. Architecture

```text
┌──────────── Webview (React) ──────────────┐            ┌────────────── Rust (Tauri) ───────────────┐
│ RdpView (main thread: input, overlays)    │            │ RdpManager (id → session, like Telnet)    │
│  └ Worker + OffscreenCanvas (WebGL)       │◀─ binary ──│  session task (tokio)                     │
│     ├ VideoDecoder (WebCodecs, AVC420)    │  transport │   ├ ironrdp-tls → connector → CredSSP     │
│     ├ compositor: surfaces, cache, rects  │  (P1)      │   ├ ironrdp-session ActiveStage           │
│     └ acks, ts echo                       │── input ──▶│   ├ EGFX: Path A processor / Path B thread│
└───────────────────────────────────────────┘            │   ├ cliprdr / displaycontrol / rdpsnd     │
                                                          │   └ known hosts, credentials (secrets.rs) │
                                                          └───────────────────────────────────────────┘
```

- **Commands:** `rdp_connect(request, storage, on_event: Channel<RdpEvent>) -> { id, videoToken? }`, `rdp_close`, `rdp_set_visible`, `rdp_launch_native`, `rdp_forget_host`. Input, resize and acks travel on the video transport (P1). All commands go in `lib.rs`'s `generate_handler!`, and the manager is `.manage`d next to `TelnetManager` (`lib.rs:1446`).
- **Crates** (all resolve together with the current lock, checked on 2026-12-09; rustls 0.23, tokio-rustls 0.26 and rsa stay single): `ironrdp-tls 0.3` (feature `rustls`), `ironrdp-connector 0.12`, `ironrdp-session 0.13`, `ironrdp-tokio 0.12`, `ironrdp-egfx 0.5` (feature `openh264-libloading`), `ironrdp-graphics 0.11`, `ironrdp-input 0.9`, `ironrdp-cliprdr 0.9`, `ironrdp-displaycontrol 0.10`, `ironrdp-rdpsnd 0.11`, `ironrdp-pdu 0.11`, `ironrdp-dvc 0.10`, `ironrdp-svc 0.10`.
  - `ironrdp-tokio` is used **without** its `reqwest*` features. Kerberos is a non-goal, and those features would add a second `reqwest` (0.12) next to the existing 0.13.
  - NTLM-only CredSSP (`kerberos_config: None`) makes no network requests, so a stub `NetworkClient` that returns an error is enough.
  - Do **not** use the `ironrdp 0.17` meta crate: its older sub-crates conflict on `picky`.
  - The lock grows by about 1,000 lines (sspi, picky, winscard on Windows).
- **TLS:** `ironrdp-tls` accepts any certificate. PlexusTerm's pin check (R6) is the only gate. *(Confirm against the `ironrdp-tls` source in slice 7.)*

### 8.1 The H.264 path (key design decision)

What `ironrdp-egfx 0.5` does today, checked in its source:

- `GraphicsPipelineClient::new(handler, h264_decoder)` advertises AVC only when a decoder is supplied. The advertisement is filtered by `supports_yuv420()` and `wait_until_ready()` (`client.rs:1960-1996`).
- Without a decoder, AVC420 frames are skipped (`client.rs:1235-1238`). AVC444 is forwarded to the handler only when the decoder cannot return YUV planes (`client.rs:1098-1106`).
- `H264Decoder` is synchronous: each call returns RGBA or YUV 4:2:0 planes, in stream order. It cannot hand frames to the webview and wait for presentation.

There are two delivery paths, and both are required:

- **Path A: GPU passthrough (primary).** PlexusTerm implements its own EGFX DVC processor, built from public pieces:
  1. ZGFX decompression (`ironrdp_graphics::zgfx`).
  2. `GfxPdu::decode`.
  3. Its own state machine for capabilities, surfaces, cache slots, ResetGraphics and protocol reset.

  - AVC420 bitstreams are normalised with `avc_to_annex_b` and forwarded with their `regionRects`.
  - ClearCodec, Planar and Progressive are decoded in Rust with `ironrdp-graphics` and sent as rectangles.
  - The decoder config is `{codec: "avc1.<from SPS>", optimizeForLatency: true, hardwareAcceleration: "prefer-hardware"}` with no `description`, which means Annex B input.
  - Region rects are blitted per rect from the 16-aligned decoded frame.
  - The PDU router is fuzzed with `cargo-fuzz`.
  - **As built (slice 10, `src-tauri/src/rdp/path_a.rs`; off until slice 11).** The session takes Path A exactly when `rdp_connect`'s request carries `webCodecsH264: true` (the tab's `VideoDecoder.isConfigSupported` result); the frontend sends `false` until the slice 11 decoder exists, so every session is on Path B. Path A advertises V8.1 {`AVC420_ENABLED`, `SMALL_CACHE`} then V8 {`SMALL_CACHE`}. Because the tab holds the H.264 pixels, it also composites: surface, fill, copy and cache operations and frame ends are forwarded as operations, and ClearCodec, Planar, Progressive and uncompressed updates as BGRA rectangles per surface. The wire adds kinds 3 (AVC420 chunk: destination, regions, Annex B), 4 (decoded rectangles for an EGFX surface) and 5 (surface operation), specified in `frames.rs`; Rust keeps only sizes and byte counts to enforce §9 (surfaces ≤ 8192 a side and 256 MiB together, cache within the negotiated 16 MiB / 4,096 slots, H.264 chunks ≤ 16 MiB and 4,096 regions). Slice 10 acknowledged every frame at its `EndFrame` (as Path B); slice 12 moved that to presentation (P4 below). When the queue to the tab overflows, it follows P1's Path A rules (paints dropped, an immediate refresh request, H.264 resumes at an IDR, stale cache stores become evictions, frame ends collapse, kept operations capped at 64 KiB, and wire kind 6 tells the tab; specified in `transport.rs`). One request at a time is made for the whole picture, and a surface that gets no IDR within 2 s of it is asked for once more before the session ends with `pathA` (the tab reconnects on Path B), so a tab is never left stale forever. An eviction always names a cache slot the tab holds; a store the tab never received is dropped without one. The cache is the small cache (4,096 slots, 16 MiB) whatever the server confirms: a confirmed set Path A did not advertise (V10, or V8/V8.1 without `SMALL_CACHE`) ends the session with `pathA`, and a cache store refused for the budget evicts the slot's old tile. Updates decoded in Rust are bounded at 64 MiB of pixels each, and the decompression buffer gives back a large message's capacity. RemoteFX (`CAVIDEO`), the Alpha codec, a scaled output and AVC444 cannot be forwarded, and a message that does not decode or an update to an unknown surface cannot be drawn: the session ends with `protocol`/`pathA`, and the tab connects again with the flag off (Path B). The router has a randomized robustness test and a model test that checks every message against what the tab knows; `cargo-fuzz` is not set up yet. Slice 12 added the presentation-paced acknowledgements and hidden panes of P4 and P6, above (the compositor's cache slots are 1..=4096 on both sides, a WebGL exception while blitting is a decoder failure that falls back to Path B, and the dropped-frames message of kind 6 gates nothing on the tab because Rust already gates each stream it dropped chunks for).
- **Path B: CPU fallback.** `GraphicsPipelineClient` with `OpenH264Decoder` on its own thread (P5). Only damaged rectangles are sent. Path B decodes AVC444 for free, because `OpenH264Decoder` implements `decode_yuv420` (`decode.rs:532`). It is chosen in any of these cases:
  - `VideoDecoder.isConfigSupported` rejects H.264.
  - Path A fails at runtime.
  - Software decoding exceeds 16 ms p95 over 120 frames.
- **AVC444 on the GPU** is a post-release experiment. It needs the raw Y/U/V planes of both views, but `texImage2D(VideoFrame)` delivers color-converted RGB. It is gated on a measured color difference (ΔE) against Path B.

Precedent: IronRDP's own web client decodes EGFX H.264 with WebCodecs ([PR #2551](https://github.com/Devolutions/IronRDP/pull/2551)).

### 8.2 Platform matrix

| Platform | Webview | WebCodecs H.264 | Expected path |
|---|---|---|---|
| Windows | WebView2 (Chromium) | Yes, hardware | A |
| Linux | WebKitGTK | Since 2.44; `prefer-hardware` honoured since 2.48 ([2.44](https://webkitgtk.org/2024/03/27/webkigit-2.44.html), [2.48](https://webkitgtk.org/2025/04/08/webkitgtk-2.48.html)). Needs `gst-libav` or the VA/VA-API GStreamer plugins | A when detected, else B |
| macOS | WKWebView, macOS 13.3+ | Yes (Safari 16.4 WebCodecs) | A, best effort |

## 9. Security

- **Security protocol.** The embedded client always sets `enable_credssp=true` and `enable_standard_rdp_security=false` (`ironrdp-connector` `lib.rs:215-247`). Standard RDP Security is refused, with no override.
  - TLS without NLA is allowed only through the per-session `allowNonNla` flag, with the warning "Without NLA, the server gets your password before it has proven it knows it: with a user name, PlexusTerm sends it automatically over TLS; without one, you type it on the remote login screen. Turn this on only for servers you trust". The certificate pin still applies.
- **Certificate trust:** R6, R6a and R6b. Expired or self-signed certificates are accepted only through the pin.
- **Passwords:**
  - Stored passwords never reach the webview. A typed password travels from the webview to the backend once, in `rdp_connect`, and is not echoed back.
  - In the backend, passwords are held in `zeroize`d buffers and never logged.
  - Saved passwords use the existing keyring service and session-id addressing (`secrets.rs:11`).
- **Native clients:** R17.
- **Untrusted server data:**
  - Surfaces are capped at 8192×8192, and all live surfaces together at 256 MiB. Rectangles outside their surface are rejected. Bytes per PDU and cache slots are bounded (keeping `ironrdp-egfx` limits such as `MAX_CACHE_IMPORT_ENTRIES`).
  - A decoder error or cap violation closes the session with an error and never panics the backend. Messages to the webview are binary and never interpreted as HTML.
- **Clipboard and file transfer:**
  - Local→remote: only the *format list* is announced, and only while the RDP pane is focused. Data is sent only when the remote requests it.
  - Local files are served only for the paths the user copied or dropped in this session. A `FileContents` request for any other index, or for a range beyond a file's size, is refused.
  - Remote→local accepts text (capped at 16 MiB), images (capped at 8192×8192 and 256 MiB decoded) and file lists. Other formats are refused.
  - File names from a remote `FileGroupDescriptorW` are untrusted. Absolute paths, `..`, drive letters, device names (`CON`, `NUL`…), control characters and names over 255 bytes are rejected. Files are written only inside the chosen folder, never overwriting without asking, and a folder of the destination that is already a symbolic link is refused rather than followed, so nothing is written through one (`files::create_folders`).
  - Remote files are downloaded only through R10c (an explicit user action), never automatically when the remote copies.
  - Transfers are capped per session (default 10 GB, configurable), and cancelling stops them immediately.
  - Clipboard contents never reach the AI features unless the user pastes them into a terminal.
- **Input:** `rdp_input` accepts only scancodes and mouse events, for a session id that the calling window owns. Events are dropped while the pane is not focused.
- **Video transport (if the WebSocket wins, P1):** it binds to loopback only, takes a single-use per-session token, and closes when the session ends.
- **Diagnostics:** RDP logging follows `diaglog.rs`. It never records keystrokes, clipboard contents, frame data, passwords or CredSSP/NTLM tokens. IronRDP and sspi `tracing` output is limited to `info` in release builds.

## 10. Delivery plan

Each slice is a reviewable PR of about 400 authored lines, with tests and user-guide changes. Slices 10–11 may go over because they are spec-bound, and their PRs say so.

1. **Forward-compatible library parse** (R3a). About 80 lines; ships in its own release first.
2. `RdpTarget`, library, sanitising, guards (R1, R2, R5a), and the English `rdp` namespace.
3. Session form, edit dialog, panel, quick connect and palette (R3b), plus the other 9 languages.
4. Generic credentials refactor (R18, R19), with no behaviour change.
5. Native launcher: discovery, `.rdp` writer, `CredWriteW` / stdin, tests (R15–R17).
6. MobaXterm import (R3).
7. `RdpManager`: connect, TLS, NLA, certificate pin and prompts, errors, close (R6–R6c, R14a).
8. Path B rendering: legacy graphics and `GraphicsPipelineClient` on its own thread, rectangles, WebGL surface texture (R7, P5, P7).
9. Transport spike and decision (P1), then input, keyboard capture, Ctrl+Alt+Del and resize (R8, R9). **From here the feature ships as "Preview".**
10. Path A EGFX processor in Rust (§8.1).
11. WebCodecs Worker and compositor (P2, P3).
12. Ack pacing and hidden tabs (P4, P6), plus the benchmark run that gates §7. **Built in slice 12:** presentation-paced acknowledgements for Path A (the transport acknowledges what it dropped, the tab holds reports back while its decoders are behind), hidden panes (stop painting at once, keep acknowledging, suppress the output after 2 s or at once for a hidden page, resume with a redraw), the A1–A3 corrections of the slice 11 verifier, and the headless part of the benchmark. What the host alone can show is listed under P6.
13. Shared clipboard: text and images (R10). **Built in slice 13:** the CLIPRDR static channel behind the session's `clipboard` switch (off: not offered), delayed rendering (a format list only, the data on demand), `CF_UNICODETEXT` and `CF_DIB` both ways plus PNG and `CF_DIBV5` from the remote, the pane's focus report on the video socket, the §9 caps, and the loop detection that keeps a remote copy from being announced back to it. Files are slice 13b.
13b. Files: paste into the remote, drag and drop, Save copied files… (R10a–R10c), with progress and cancel. **Built in slice 13b:** `src-tauri/src/rdp/files.rs` (listing, serving, sanitized download, caps), `clipboard.rs` (file intents, capabilities, the acknowledged list), the `rdp_copy_files`/`rdp_files_state`/`rdp_save_files`/`rdp_files_cancel` commands, the pane's drop overlay and the app's drag, the tab menu and palette entry, and 10 languages. Carried clipboard corrections of slice 13 are in the same slice: a 32-bit `BI_RGB` DIB pastes opaque, a `BITMAPV5HEADER`'s `BI_BITFIELDS` masks are validated, an emptied clipboard is announced empty, and a hidden page no longer reports the keyboard.
14. Reconnect and HUD (R12, R13). The "Preview" label is removed. **Built in slice 14:** automatic reconnection with the R12 waits, ten attempts, a countdown with **Reconnect now** and **Cancel**, the attempt counter reset on reaching the desktop and the never-retried list above (`rdpReconnect.ts`, `RdpView.tsx`); the toggleable status HUD (`RdpStatusHud.tsx`, `rdpStats.ts`, `stats.rs`, `rdp_stats`) with the tab menu and palette toggles; no **Preview** chip or i18n text anywhere (the guide and the pane say so instead); and the file-transfer corrections of L71 (a symlinked subfolder of the destination refused, the two cancel directions kept apart, a dismissible finished toast, the crate-sanitising sentence reworded, the dead 32-bit alpha branch removed, and styles for the drop overlay, the transfer toast, the reconnect banner and the HUD).
15. Audio (R11), only if requested.

## 11. Testing and CI

- **Rust:** unit tests in `src-tauri/src/rdp/tests.rs` (sibling `tests.rs` convention), covering:
  - request validation and the pin check order;
  - `.rdp` generation (allow-list, no CR/LF, no password);
  - argv building (never `/p:`) and client discovery;
  - input encoding and EGFX routing to Path A or B;
  - `FileContents` serving (only offered indexes, one chunk per answer, a request past the file's end answered with the short tail, a refused request marking the offer failed) and remote file-name rejection (`..`, absolute paths, drive letters, device names, control characters, names over 255 bytes), with the download's sanitized, conflict-free destinations (`files_transfer` in `tests.rs`);
  - the clipboard: a `CF_DIB` a Windows application reads (header, 32 bits, `BI_RGB`, bottom-up BGRA) and that decodes back, the §9 caps, what is announced (a format list, no data), the text travelling only when the remote asks, the remote's text and image landing on this side's clipboard, a format this side cannot show never being asked for, the remote's own copy not announced back, and the caps of the DIB, PNG and text decoders;
  - frame acknowledgements (`pacing.rs`: one per closed frame, once, with the echoed stamp, the frames still waiting, and a bound on what a tab that stopped acknowledging can hold);
  - the transport acknowledging the frame ends it dropped or collapsed, and the visibility report (suppress at once for a hidden page, after 2 s for a hidden pane, resume and redraw on show, nothing for a server that offers neither);
  - the status HUD's values (`hud` in `tests.rs`): every capability version and codec name, the round trip recorded from a presented frame, Rust's smoothed decode time, Path A recording what it negotiated and drew, Path B's handler recording the same, and `legacy` for a desktop drawn from bitmap updates;
  - the download's destination refusing a symbolic link left inside the chosen folder (`a_symlinked_subfolder_does_not_escape_the_destination`), and the two cancel directions staying apart (`cancelling_a_download_leaves_the_offer_alone`).

  The Path A router is fuzzed.
- **Frontend:** vitest next to the sources, covering:
  - form parsing and target sanitising;
  - every R5a guard;
  - scancode and AltGr mapping;
  - compositor operations against recorded PDU fixtures;
  - IDR detection;
  - drop handling (overlay, refused SFTP paths, clipboard-off case, the click and Ctrl+V after an accepted list, no paste after a refused one) and remote file-name sanitising;
  - the transfer's progress and Cancel, and the "offers files" state that makes Save copied files… available (`rdpFiles.test.ts`, `RdpView.files.test.tsx`);
  - presentation-paced acknowledgements (one per closed frame, held while the decoders are behind) and hidden panes (painting stops, chunks are still decoded and closed, acknowledgements continue, an IDR is awaited on show; a frame waiting when the pane hides is closed exactly once across a rapid hide, show and hide again);
  - the pane's clipboard focus report (on when the pane takes the keyboard, off when it gives it back or its tab goes away);
  - `pathAVerifierProbes.test.ts`: every message of `frames.rs` (kinds 1–6, the ten operations, the limits) encoded byte for byte, read back, with the IDR gate and the `VideoFrame` close checked through the compositor;
  - automatic reconnection (R12): the waits (1, 2, 5, 10 s, then every 30 s), ten attempts and giving up, the count restarting after a reconnection, **Reconnect now**, **Cancel**, the tab's `reconnecting` state, and that credentials, certificates, a refusing host and the ends the user asked for are never retried (`rdpReconnect.test.ts`, `RdpView.reconnect.test.tsx`);
  - the status HUD (R13): what each measurement shows and the dash for what was not measured, the backend values read and compared, hardware detection through MediaCapabilities, the pane drawing and hiding it, and the tab menu and palette toggles (`rdpStats.test.ts`, `RdpView.hud.test.tsx`, `App.rdpHud.test.tsx`, `TabBar.test.tsx`);
  - a finished transfer's toast being dismissed, and no Dismiss while one runs (`RdpView.files.test.tsx`); and the pane carrying no **Preview** label (`RdpView.input.test.tsx`).
- **Performance:** a benchmark script against a Windows VM with `DWMFRAMEINTERVAL` set records every §7 row. Its results go into the slice 12 PR and the release notes. Slice 12 ships the headless part of it (`src/features/rdp/pathABenchmark.test.ts`, run with `RDP_BENCHMARK=1`): the compositor's per-message work, its presentations and its acknowledgements for a synthetic 1080p session; the rows that need the host are listed there and in §7.
- **CI:**
  - `ci.yml` and `release.yml` (Linux amd64 and arm64, Windows) build with `openh264-libloading`. NASM is not needed, because `-bundled` is not used.
  - Deb and rpm packages (`tauri.conf.json`) list the GStreamer H.264 plugins as *recommends*, not hard depends.
  - Re-run `pnpm licenses:generate` and commit the notices for IronRDP, sspi and picky.
  - The slice 7 PR includes `cargo tree -d` to show no new duplicate majors.

## 12. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| The Path A EGFX processor is large and spec-heavy | Slices 10–12 slip | Built from `ironrdp-egfx`'s public PDU types, ZGFX and decoders; fuzzed. Path B keeps the feature usable. |
| WebKitGTK lacks H.264 in WebCodecs, or decodes it in software | Linux users on Path B | Runtime detection with `isConfigSupported` and decode-time monitoring. Plugins documented. Native client one click away. |
| OpenH264 patent coverage applies only when the end user downloads Cisco's binary | Licensing | `openh264-libloading`. On first use, with consent, PlexusTerm downloads Cisco's binary from ciscobinary.openh264.org, and the crate verifies its hash (`decode.rs:389-431`). Never bundled. As built (S19): Path B advertises AVC only after the pinned Cisco 2.7.0 binary was downloaded and its SHA-256 checked (`openh264.rs`), and Settings → Connections and the pane's consent dialog are the only places that download it, only when clicked. |
| `ipc::Channel` overhead | Misses §7 | Spike in slice 9, with the loopback WebSocket as the alternative (P1). |
| Default Windows hosts cap at 30 fps | §7 looks failed | Documented host prerequisite; the benchmark records it. |
| Windows renews its self-signed RDP certificate with a new key | Users re-trust after renewals | SPKI pinning avoids prompts when the key is kept. Verify renewal behaviour in slice 7. |
| IronRDP API churn (pre-1.0 crates) | Upgrade cost | Exact pins, everything isolated under `src-tauri/src/rdp/`. |
| Keyboard edge cases (IME, dead keys, layouts) | Input bugs | Scancode mode plus Unicode events, with dedicated tests. |

## 13. Open questions

1. **RD Gateway:** in year one, gateway fields go to the native client only (`gatewayhostname` in `.rdp`, `/gateway:` in FreeRDP). Embedded support depends on IronRDP's MS-TSGU status, which is not yet verified.
2. **Move RDP tabs to another window:** proposed yes, because the session lives in Rust and moving only rebinds the transport. Disabled until it is built (R5a).
3. **Audio:** proposed to defer until users ask for it.
4. **OpenH264 distribution:** decided: Cisco's binary, downloaded on consent (§12). Slice 8 shipped Path B without it (no AVC advertised). **As built (S19, slice 15b):** the frontend offers the download in a live Path B pane (`Enable H.264…`/`Not now`) and in Settings → Connections (`Download`), and the consent dialog names the pinned `ciscobinary.openh264.org` address and the SHA-256 check; nothing downloads by itself. **Unverified:** a real Windows host switching a live Path B session from no-AVC to AVC after the install and the pane's **Reconnect** (no Windows host in the test environment).
5. **Clipboard default:** on (as mstsc and Remmina do) with the §9 limits. Decided: shared clipboard and drag and drop are required features.
6. **Unverified claims to check before the slices that depend on them:**
   - `ironrdp-tls` accepts any certificate and returns the leaf (slice 7).
   - The exact capability flags that make a Windows host send AVC420 to a V8.1 client (slice 10). Slice 10 advertises V8.1 with `AVC420_ENABLED | SMALL_CACHE`; still unverified against a Windows host (no server in the test environment).
   - Suppress Output really stops EGFX on Server 2022 (slice 12).
   - Whether Termius offers RDP (§2).
7. **Drag and drop:** is the "click the drop point, then Ctrl+V" approach reliable on Windows Server 2016–2025 and Windows 10/11 Explorer? It might select or open an item under the cursor. Verify in slice 13b. The alternative is a temporary redirected drive (RDPDR), which is out of scope today. **Slice 13b ships the approach unverified:** the click and Ctrl+V are sent exactly as specified, but the test environment has no Windows host, so whether Explorer selects an item under the pointer, or the desktop paste lands where the click went, is still to be confirmed on a real host. The setting to turn the click off is not built (see R10b's as-built note).

## 14. References

- IronRDP: <https://github.com/Devolutions/IronRDP>. `ironrdp-egfx` docs: <https://docs.rs/ironrdp-egfx/latest/ironrdp_egfx/>
- IronRDP web client, WebCodecs H.264: <https://github.com/Devolutions/IronRDP/pull/2551>
- IronRDP, H.264/AVC444 default in the client: <https://github.com/Devolutions/IronRDP/pull/2199>
- WebCodecs: <https://www.w3.org/TR/webcodecs/>. AVC registration: <https://www.w3.org/TR/webcodecs-avc-codec-registration/>
- WebKitGTK 2.44 and 2.48: <https://webkitgtk.org/2024/03/27/webkigit-2.44.html>, <https://webkitgtk.org/2025/04/08/webkitgtk-2.48.html>
- Windows RDP 30 fps cap: <https://learn.microsoft.com/en-us/troubleshoot/windows-server/remote/frame-rate-limited-to-30-fps>
- `cmdkey`: <https://learn.microsoft.com/windows-server/administration/windows-commands/cmdkey>
- FreeRDP 3.x command line: <https://github.com/FreeRDP/FreeRDP/wiki/CommandLineInterface-(3.x)>
- MobaXterm embeds the Windows ActiveX RDP control: <https://devolutions.net/blog/rdp-management-showdown-mobaxterm-vs-devolutions-rdm/>
- Thincast client (FreeRDP-based): <https://thincast.com/en/products/client>
