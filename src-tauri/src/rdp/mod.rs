//! Remote desktop (RDP) sessions: an embedded session in the tab ([`session`], PRD slice 7, drawn by
//! [`graphics`] from slice 8) and
//! opening a saved session in the system's own RDP client (R15–R17), see [`native`].
//!
//! # Commands
//!
//! - `rdp_connect(request)` → `{ id, storageWarning?, video: { port, token } }`: opens the session.
//!   The tab then opens `ws://127.0.0.1:<port>/<token>` ([`transport`]): the desktop arrives on it
//!   as binary frame messages ([`frames`]) and the tab sends its input and resize requests back
//!   ([`input`]). The request carries the tab's `id`, the target, the pane's size when the session
//!   fits its window (`fit: { width, height, scale }`), an optional typed password or saved
//!   session, the fingerprint the user
//!   accepted (with `trust: "once" | "always"`), where to save a typed password and
//!   `webCodecsH264`: true when the tab's WebCodecs decodes H.264, which puts the session on Path A
//!   ([`graphics::video_path`], [`path_a`]; absent or false: Path B). A failure is a
//!   typed [`session::RdpError`] (an unknown or changed certificate, a rejected password, no NLA,
//!   …); no error carries a password or a server's own text.
//! - `rdp_close(id)`: closes or cancels it; dropping the socket is the disconnect (R14a), and the
//!   remote session stays logged on. Closing a tab uses it, and tells the tab nothing.
//! - `rdp_disconnect(id)`: the tab menu's Disconnect (R14a): the same close, then
//!   `{ id, kind: "disconnected" }` on `rdp-session` so the tab shows it. False when not connected.
//! - `rdp_sign_out(id)`: the tab menu's Sign out (R14a): asks the live session to end (the RDP
//!   Shutdown Request, see [`session::drive`]); the end arrives on `rdp-session` as
//!   `{ id, kind: "signedOut" }`, or `{ id, kind: "signOutRefused" }` when the server kept the
//!   session (denied, or no answer within 5 s) and the connection was closed instead. False when
//!   not connected (or already signing out).
//! - `rdp_known_hosts()` / `rdp_forget_host(address)`: Settings → Known RDP hosts (R6, R6b).
//! - `rdp_stats(id)` → `{ capabilityVersion?, codec?, roundTripMs?, decodeMs? } | null`: what the
//!   live session of `id` measured for the tab's status HUD (R13, [`stats`]). `null` when it is not
//!   live; a value that was not measured yet is absent, never zero. Nothing in it names a host, a
//!   user or a byte of the picture.
//! - `rdp_openh264_status()` → `{ installed, supportedPlatform, version, binaryName?, downloadUrl? }`:
//!   whether the verified Cisco OpenH264 library Path B needs for H.264 is installed, and where it
//!   would come from (S19a, [`openh264`]).
//! - `rdp_download_openh264()`: downloads the pinned Cisco archive of this platform, checks its
//!   SHA-256 and installs it; answers the same status. Only this call downloads anything, and only
//!   the pinned URL is ever fetched: nothing about it comes from the webview.
//! - `rdp_remove_openh264()`: deletes the installed library (never following a symlink) and answers
//!   the same status. The next session advertises AVC disabled again.
//!
//! # Event `rdp-session`
//!
//! [`session::SESSION_EVENT`] is emitted to the window that opened the session when it ends by
//! itself after connecting: `{ id, kind: "closed" }` when the server closed it, or
//! `{ id, kind: "failed", error }` with a typed error. A session the user closed emits nothing
//! (`rdp_close` already told the tab). The tab menu's actions emit `signedOut`,
//! `signOutRefused` and `disconnected` (see above). `{ id, kind: "videoClosed" }` says the
//! tab's video socket closed while the session was alive (a webview reload, or the tab closed
//! it): the session was ended as Disconnect does, so the remote session stays signed in and the
//! tab may connect again with the same id (see [`supervise`]). Every other end is emitted before
//! the backend closes the tab's video socket, so the reason is sent before the close; the tab
//! still lets a specific end replace a `videoClosed` it showed. Listen with
//! `getCurrentWebviewWindow().listen`.
//!
//! # Event `rdp-native-exited`
//!
//! [`NATIVE_EXITED_EVENT`] is emitted to the window that called `rdp_launch_native` when the
//! native client it started exits with a failure (a non-zero exit code, or a signal) within
//! [`native::EARLY_EXIT`] (10 s) of starting: it most likely never connected, although the
//! launch already reported "Opened in <client>". The payload ([`native::EarlyExit`]) is
//!
//! ```text
//! { client: string, code: number | null, signal: string | null, seconds: number,
//!   sessionId?: string }
//! ```
//!
//! `client` is the label `rdp_launch_native` returned, `code` the exit code (`null` when a
//! signal ended it), `signal` the signal's name (`"SIGKILL"`; `null` on an exit code),
//! `seconds` how long it ran (one decimal) and `sessionId` the request's `sessionId`, absent
//! when it had none. It never carries a host, user name or password. Listen with
//! `getCurrentWebviewWindow().listen("rdp-native-exited", …)`.
//!
//! FreeRDP exits with 133 (`XF_EXIT_NEGO_FAILURE`) when the security negotiation fails, e.g.
//! `/sec:nla` against a server that does not offer NLA, which a session without `allowNonNla`
//! refuses: observed on FreeRDP 2.11; FreeRDP 3's clients map the same failure
//! (`FREERDP_ERROR_SECURITY_NEGO_CONNECT_FAILED`) to `NEGO_FAILURE`, the sixth of the exit codes
//! from 128 as in 2.x, so 133 as well (read from the 3.x source, not run). A clean exit, or a failure after 10 s (the
//! session ran), emits nothing; a launch that fails returns its error instead.

pub mod certificate;
pub mod clipboard;
pub mod files;
pub mod frames;
pub mod graphics;
pub mod input;
pub mod known_hosts;
pub mod native;
pub mod openh264;
pub mod pacing;
pub mod path_a;
pub mod session;
pub mod stats;
pub mod transport;
#[cfg(windows)]
mod windows;

#[cfg(test)]
mod tests;

use std::path::PathBuf;

use tauri::{AppHandle, Emitter, Manager, State};

use crate::secrets::SharedSecrets;
use known_hosts::KnownHosts;
use native::{
    CLEANUP_AFTER, ClientOs, CredentialUse, EarlyExit, NativeClientInfo, NativeError,
    NativeLaunchRequest, OnEarlyExit, SystemProbe,
};
use openh264::{OpenH264Error, Status as OpenH264Status};
use session::{
    Attempt, Ended, RdpConnectRequest, RdpConnected, RdpError, RdpManager, SessionEvent,
};
/// The tab's requests that may wait for the session loop; past it the socket stops reading, so
/// the tab's own send buffer holds them.
const CONTROL_QUEUE: usize = 64;

/// How long `rdp_copy_files` waits for the remote to answer the file list it was offered (R10b):
/// the drop's click and Ctrl+V only go when it did.
const COPY_ACK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// The event a launching window gets when its native client fails at once (see the module
/// docs).
pub const NATIVE_EXITED_EVENT: &str = "rdp-native-exited";

/// The folder connection files are written to on this machine.
fn launch_dir(app: &AppHandle) -> Option<PathBuf> {
    native::launch_dir_in(
        ClientOs::CURRENT,
        std::env::var_os("XDG_RUNTIME_DIR"),
        app.path().app_local_data_dir().ok(),
    )
}

/// The folder the verified Cisco OpenH264 library lives in (S19a), or [`OpenH264Error::File`] when
/// the platform has no local data folder.
fn openh264_dir(app: &AppHandle) -> Result<PathBuf, OpenH264Error> {
    app.path()
        .app_local_data_dir()
        .map(|dir| openh264::folder(&dir))
        .map_err(|_| OpenH264Error::File {
            reason: "unusable".to_string(),
        })
}

/// Removes what earlier runs left behind (a crash before the cleanup): connection files and,
/// on Windows, the `TERMSRV/*` credentials PlexusTerm tagged. Runs off the startup path.
pub fn cleanup_at_start(app: &AppHandle) {
    let dir = launch_dir(app);
    std::thread::spawn(move || {
        // Twice the cleanup delay, so another running PlexusTerm's fresh launch is left alone.
        let stale = CLEANUP_AFTER * 2;
        if let Some(dir) = dir {
            native::sweep_stale(&dir, stale);
        }
        #[cfg(windows)]
        windows::delete_leftover_credentials(stale);
    });
}

/// The native client "Open in native client" would use: the one at `clientPath` (Settings →
/// Connections) when set, else the first one discovered (R16). `null` when none is found; an
/// override that does not exist is a `clientNotFound` error.
#[tauri::command]
pub async fn rdp_native_client(
    client_path: Option<String>,
) -> Result<Option<NativeClientInfo>, NativeError> {
    let probe = SystemProbe::current();
    match native::resolve_client(ClientOs::CURRENT, client_path.as_deref(), &probe) {
        Ok(client) => Ok(Some(client.info())),
        Err(NativeError::NoClient) => Ok(None),
        Err(err) => Err(err),
    }
}

/// What `rdp_launch_native` reports: the client that was opened, and what became of the
/// password (see [`CredentialUse`]): `"passed"` (FreeRDP/Thincast on stdin, `mstsc` through
/// PlexusTerm's temporary credential), `"existing"` (`mstsc` signs in with the credential the
/// user saved for this host, which is never overwritten; the password given here was not
/// used, and the UI should say so) or `"prompt"` (nothing was handed over: Remmina, the macOS
/// apps, other clients, Thincast and `sdl-freerdp` without a user name and password, and
/// `mstsc` without a password ask for it themselves). `xfreerdp`, `wlfreerdp` and the FreeRDP
/// Flatpak are never `"prompt"`: they have no dialog of their own, so without a user name and
/// password the launch fails with `usernameRequired` / `passwordRequired` instead.
///
/// A gateway without its own user (or with the session's user, same domain) receives the
/// session's credentials: FreeRDP signs in to it with them. A different gateway user needs
/// its own password, which `xfreerdp`, `wlfreerdp` and the Flatpak cannot ask for: that launch
/// fails with `gatewayPasswordRequired` before anything starts (clients with a dialog ask).
///
/// Unless the session has `allowNonNla`, FreeRDP is restricted to NLA, so the password is
/// never sent to a server that has not proven it knows it (see [`native`]).
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeLaunched {
    pub client: NativeClientInfo,
    pub credentials: CredentialUse,
}

/// Opens an RDP session in the native client (R15–R17). The password is the typed one, else
/// the one saved for `sessionId` when it was saved for this endpoint; it never reaches a file
/// or the client's arguments, and is never returned. A client that fails at once is reported
/// to the calling window with [`NATIVE_EXITED_EVENT`].
#[tauri::command]
pub async fn rdp_launch_native(
    app: AppHandle,
    window: tauri::WebviewWindow,
    request: NativeLaunchRequest,
    secrets: State<'_, SharedSecrets>,
) -> Result<NativeLaunched, NativeError> {
    let NativeLaunchRequest {
        target,
        session_id,
        password,
        client_path,
    } = request;
    let conn = target.validate()?;
    let probe = SystemProbe::current();
    let client = native::resolve_client(ClientOs::CURRENT, client_path.as_deref(), &probe)?;
    // Refusals that do not depend on the password come first, and the keyring (which may show
    // an unlock prompt) is only read when the client can use it.
    let password =
        native::launch_password(&client, &conn, password, session_id.as_deref(), &secrets).await;
    let result = match password {
        Ok(password) => {
            let dir = launch_dir(&app).ok_or_else(|| NativeError::File {
                message: "there is no folder for connection files".into(),
            })?;
            let label = window.label().to_string();
            let on_early_exit: OnEarlyExit = Box::new(move |exit: EarlyExit| {
                let exit = EarlyExit { session_id, ..exit };
                let _ = app.emit_to(label.as_str(), NATIVE_EXITED_EVENT, exit);
            });
            native::launch_notifying(&client, &conn, password, &dir, Some(on_early_exit)).await
        }
        Err(err) => Err(err),
    };
    match &result {
        Ok(_) => crate::diaglog::info(&format!(
            "rdp: {} opened in {}",
            conn.address(),
            client.label
        )),
        Err(err) => crate::diaglog::error(&format!(
            "rdp: {} could not be opened in {} ({err})",
            conn.address(),
            client.label
        )),
    }
    let launched = result?;
    Ok(NativeLaunched {
        client: client.info(),
        credentials: launched.credentials,
    })
}

/// A pinned host as Settings → Known RDP hosts lists it (R6, R6b).
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownRdpHost {
    /// `host:port`, IPv6 in brackets: what `rdp_forget_host` takes back.
    pub address: String,
    pub spki_sha256: String,
    pub subject: String,
    /// Unix seconds.
    pub first_seen: u64,
}

/// `rdp_known_hosts.json` in the app config dir.
fn known_hosts_path(app: &AppHandle) -> Result<PathBuf, RdpError> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join(known_hosts::FILE))
        .map_err(|_| RdpError::KnownHosts {
            reason: "unreadable".to_string(),
        })
}

/// The pinned RDP hosts, sorted by address. An unreadable file is an error: showing an empty list
/// would invite the user to trust every host again.
#[tauri::command]
pub fn rdp_known_hosts(app: AppHandle) -> Result<Vec<KnownRdpHost>, RdpError> {
    let result = known_hosts_list(&app);
    if let Err(err) = &result {
        crate::diaglog::error(&format!(
            "rdp: the known hosts could not be read ({})",
            session::log_code(err)
        ));
    }
    result
}

/// [`rdp_known_hosts`], which writes its failure to the diagnostic log (S21).
fn known_hosts_list(app: &AppHandle) -> Result<Vec<KnownRdpHost>, RdpError> {
    let store = KnownHosts::load(known_hosts_path(app)?).map_err(|_| RdpError::KnownHosts {
        reason: "unreadable".to_string(),
    })?;
    Ok(store
        .list()
        .into_iter()
        .map(|(address, host)| KnownRdpHost {
            address,
            spki_sha256: host.spki_sha256,
            subject: host.subject,
            first_seen: host.first_seen,
        })
        .collect())
}

/// Forgets the pin of `address` (R6b): the next connection asks again (R6a). False when the host
/// was not pinned.
#[tauri::command]
pub fn rdp_forget_host(app: AppHandle, address: String) -> Result<bool, RdpError> {
    let result = forget_host(&app, &address);
    if let Err(err) = &result {
        crate::diaglog::error(&format!(
            "rdp: the pin of {address} could not be forgotten ({})",
            session::log_code(err)
        ));
    }
    result
}

/// [`rdp_forget_host`], which writes its failure to the diagnostic log (S21).
fn forget_host(app: &AppHandle, address: &str) -> Result<bool, RdpError> {
    let path = known_hosts_path(app)?;
    let mut store = KnownHosts::load(&path).map_err(|_| RdpError::KnownHosts {
        reason: "unreadable".to_string(),
    })?;
    let forgotten = store.forget(address).map_err(|_| RdpError::KnownHosts {
        reason: "unwritable".to_string(),
    })?;
    if forgotten {
        crate::diaglog::info(&format!("rdp: pin of {address} forgotten"));
    }
    Ok(forgotten)
}

/// Opens the embedded session of `request` (PRD slice 7). The id is the tab's, so `rdp_close` can
/// cancel the connection while it is still being made. The password is the typed one or the one
/// saved for the session; it is never returned, logged or put in an error.
#[tauri::command]
pub async fn rdp_connect(
    app: AppHandle,
    window: tauri::WebviewWindow,
    request: RdpConnectRequest,
    secrets: State<'_, SharedSecrets>,
    manager: State<'_, RdpManager>,
) -> Result<RdpConnected, RdpError> {
    let id = request.id.clone();
    let path = known_hosts_path(&app)?;
    // A claim, not just the id: only this attempt may publish or remove its slot, so a connect that
    // fails after the tab reconnected cannot take the newer session down.
    let Attempt { generation, cancel } = manager.begin(&id)?;
    let log_id = log_id(&id);
    crate::diaglog::info(&format!(
        "rdp: session {log_id} connecting ({})",
        address_of(&request)
    ));
    // The connect future owns the sockets: dropping it (Escape, or the tab closed) disconnects.
    // R10: the session shares this computer's clipboard only when its own switch is on, and the
    // clipboard plugin is only read from the session's clipboard thread.
    let local =
        Some(Box::new(clipboard::AppClipboard::new(app.clone()))
            as Box<dyn clipboard::SystemClipboard>);
    // S19a: Path B advertises AVC only when this folder holds a verified OpenH264 library. The
    // path comes from the app's own data folder, never from the tab.
    let openh264_dir = openh264_dir(&app).ok();
    let mut connecting = Box::pin(session::connect(
        &request,
        &secrets,
        &path,
        local,
        openh264_dir.as_deref(),
    ));
    let connected = tokio::select! {
        result = &mut connecting => result,
        _ = cancel => Err(RdpError::Cancelled),
    };
    let connected = match connected {
        Ok(connected) => connected,
        Err(err) => {
            manager.take(&id, generation);
            crate::diaglog::error(&format!(
                "rdp: session {log_id} to {} failed ({})",
                address_of(&request),
                session::log_code(&err)
            ));
            return Err(err);
        }
    };
    let warning = connected.storage_warning.clone();
    // R10a–R10c: the app's file commands reach the session's transfers through its slot.
    let files = connected.files.clone();
    // R13: the tab's status HUD reads what the session measured through the same slot.
    let stats = connected.stats.clone();
    // P1: the session's own loopback socket, opened by this window's tab with the ticket.
    let (video, ticket) = match transport::bind(transport::app_origins()).await {
        Ok(bound) => bound,
        Err(_) => {
            manager.take(&id, generation);
            crate::diaglog::error(&format!("rdp: session {log_id} has no video socket"));
            return Err(RdpError::Protocol {
                stage: "transport".to_string(),
            });
        }
    };
    let label = window.label().to_string();
    let task_app = app.clone();
    let task_id = id.clone();
    let task_log_id = log_id.clone();
    let task_generation = generation;
    let (sign_out_tx, sign_out_rx) = tokio::sync::oneshot::channel();
    let queue = transport::FrameQueue::new(transport::FRAME_BUDGET);
    let task = tokio::spawn(async move {
        let releasing = task_app.clone();
        let release_id = task_id.clone();
        supervise(
            move |sink, controls| session::run(connected, sign_out_rx, sink, controls),
            video,
            queue,
            task_id.clone(),
            move || {
                releasing
                    .state::<RdpManager>()
                    .take(&release_id, task_generation)
            },
            move |event| {
                if matches!(event, SessionEvent::VideoClosed { .. }) {
                    crate::diaglog::info(&format!(
                        "rdp: video socket closed, session ended ({task_log_id})"
                    ));
                }
                let _ = task_app.emit_to(label.as_str(), session::SESSION_EVENT, event);
            },
        )
        .await;
    });
    if !manager.publish(
        &id,
        generation,
        task.abort_handle(),
        sign_out_tx,
        files,
        stats,
    ) {
        task.abort();
        return Err(RdpError::Cancelled);
    }
    crate::diaglog::info(&format!(
        "rdp: session {log_id} connected to {}",
        address_of(&request)
    ));
    Ok(RdpConnected {
        id,
        storage_warning: warning,
        video: ticket,
    })
}

/// Runs a live session (`session`, given the frame sink and the tab's requests) next to its
/// video socket (`video`, see [`transport`]) and says how it ended: the event for the tab, or
/// `None` when the session was closed by the user (`release` is false: its slot was already
/// gone, and `rdp_close` told the tab).
///
/// `release` removes the session's own slot from the [`RdpManager`]; `announce` tells the tab
/// how the session ended, after the slot is released and before the socket is closed (R3-001):
/// the tab never sees its socket close before the reason. Whatever ends first ends
/// both: the session closes the socket, and a socket that ends while the session is alive (the
/// tab closed it, a webview reload dropped it, or it never came) drops the session, as
/// Disconnect does, so the remote session stays signed in ([`SessionEvent::VideoClosed`]).
/// Either way the frame queue is closed, which frees the frames waiting in it.
pub(crate) async fn supervise<F, Fut>(
    session: F,
    video: transport::VideoServer,
    queue: std::sync::Arc<transport::FrameQueue>,
    id: String,
    release: impl FnOnce() -> bool,
    announce: impl FnOnce(&SessionEvent),
) -> Option<SessionEvent>
where
    F: FnOnce(
        std::sync::Arc<dyn transport::FrameSink>,
        tokio::sync::mpsc::Receiver<input::Control>,
    ) -> Fut,
    Fut: std::future::Future<Output = Result<Ended, RdpError>>,
{
    let (controls_tx, controls_rx) = tokio::sync::mpsc::channel(CONTROL_QUEUE);
    let socket_queue = queue.clone();
    let log = log_id(&id);
    // The socket runs on its own task, so writing frames never waits for the session loop; the
    // guard aborts it when the session ends or this task is aborted (the tab closed).
    let mut socket = AbortOnDrop(tokio::spawn(async move {
        match video.accept().await {
            Ok(socket) => transport::serve(socket, socket_queue, controls_tx).await,
            Err(_) => crate::diaglog::warn(&format!(
                "rdp: session {log} video socket not accepted (its ticket or origin was refused)"
            )),
        }
    }));
    let sink: std::sync::Arc<dyn transport::FrameSink> = queue.clone();
    let running = session(sink, controls_rx);
    // `None`: the socket ended first; the session future is dropped here, which drops its
    // connection (the remote session stays signed in).
    let result = tokio::select! {
        biased;
        result = running => Some(result),
        _ = &mut socket.0 => None,
    };
    // The slot is released and the tab told how the session ended before its socket closes, so
    // the tab never sees the socket close first (and the `rdp_close` it sends then finds no slot
    // to end before the reason is reported).
    if !release() {
        queue.close();
        return None;
    }
    let event = match result {
        Some(Ok(Ended::ByServer)) => SessionEvent::Closed { id },
        Some(Ok(Ended::SignedOut)) => SessionEvent::SignedOut { id },
        Some(Ok(Ended::SignOutRefused)) => SessionEvent::SignOutRefused { id },
        Some(Err(error)) => {
            // S21: the live session's own failure, with the session's id and the error's codes.
            crate::diaglog::error(&format!(
                "rdp: session {} failed ({})",
                log_id(&id),
                session::log_code(&error)
            ));
            SessionEvent::Failed { id, error }
        }
        None => SessionEvent::VideoClosed { id },
    };
    announce(&event);
    queue.close();
    Some(event)
}

/// Aborts a task when dropped: the session's socket ends with the session.
struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Closes or cancels the session of `id` (R14a: no question, the remote session stays logged on).
#[tauri::command]
pub fn rdp_close(id: String, manager: State<'_, RdpManager>) -> bool {
    let closed = manager.close(&id);
    if closed {
        crate::diaglog::info(&format!("rdp: session {} closed", log_id(&id)));
    }
    closed
}

/// The tab menu's Disconnect (R14a): closes the connection, the remote session stays signed in,
/// and the tab is told (`disconnected`). False when the session was not connected.
#[tauri::command]
pub fn rdp_disconnect(
    app: AppHandle,
    window: tauri::WebviewWindow,
    id: String,
    manager: State<'_, RdpManager>,
) -> bool {
    let disconnected = manager.disconnect(&id, || {
        let event = SessionEvent::Disconnected { id: id.clone() };
        let _ = app.emit_to(window.label(), session::SESSION_EVENT, &event);
    });
    if disconnected {
        crate::diaglog::info(&format!("rdp: session {} disconnected", log_id(&id)));
    } else {
        crate::diaglog::warn(&format!(
            "rdp: session {} was not connected to disconnect",
            log_id(&id)
        ));
    }
    disconnected
}

/// The tab menu's Sign out (R14a): asks the live session to end; its end is reported with
/// `signedOut`. False when the session was not connected.
#[tauri::command]
pub fn rdp_sign_out(id: String, manager: State<'_, RdpManager>) -> bool {
    let asked = manager.sign_out(&id);
    if asked {
        crate::diaglog::info(&format!("rdp: session {} signing out", log_id(&id)));
    } else {
        crate::diaglog::warn(&format!(
            "rdp: session {} was not connected to sign out",
            log_id(&id)
        ));
    }
    asked
}

/// What `rdp_copy_files` reports: how much was offered, and whether the remote accepted the file
/// list (R10b's click and Ctrl+V only go after that).
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesCopied {
    pub files: usize,
    pub bytes: u64,
    pub acknowledged: bool,
}

/// R10a: offers local files and folders to the remote's clipboard, as `FileGroupDescriptorW`. The
/// remote pulls their contents with `FileContents` requests, which the session serves from disk.
/// Only the paths given here are served, and only until the next offer or a cancel (§9).
#[tauri::command]
pub async fn rdp_copy_files(
    manager: State<'_, RdpManager>,
    id: String,
    paths: Vec<String>,
) -> Result<FilesCopied, files::FileFailure> {
    let result = copy_files(&manager, &id, paths).await;
    if let Err(err) = &result {
        crate::diaglog::error(&format!(
            "rdp: session {} could not offer local files ({err:?})",
            log_id(&id)
        ));
    }
    result
}

/// [`rdp_copy_files`], which writes its failure to the diagnostic log (S21). The paths are never
/// logged: only how many files a session could not offer.
async fn copy_files(
    manager: &RdpManager,
    id: &str,
    paths: Vec<String>,
) -> Result<FilesCopied, files::FileFailure> {
    let share = manager.files(id).ok_or(files::FileFailure::NotConnected)?;
    let listed = files::collect_local(&paths)?;
    let count = listed.len();
    let bytes = listed.iter().map(|file| file.size).sum();
    let acknowledged = share.offer(listed);
    // A remote that never answers (its window is inactive, or the channel is not ready) must not
    // hang the drop: without the acknowledgement no click or Ctrl+V is sent.
    let accepted = tokio::time::timeout(COPY_ACK_TIMEOUT, acknowledged)
        .await
        .ok()
        .and_then(|answer| answer.ok())
        .unwrap_or(false);
    crate::diaglog::info(&format!(
        "rdp: session {} offered {count} local files ({bytes} bytes, acknowledged: {accepted})",
        log_id(id)
    ));
    Ok(FilesCopied {
        files: count,
        bytes,
        acknowledged: accepted,
    })
}

/// R13: what the live session of `id` measured for the tab's status HUD: the EGFX capability
/// version and codec the server settled on, the last frame's round trip and Rust's decode time.
/// `null` when the session is not live; a value that was not measured yet is absent.
#[tauri::command]
pub fn rdp_stats(manager: State<'_, RdpManager>, id: String) -> Option<stats::StatsView> {
    manager.stats(&id).map(|stats| stats.view())
}

/// R10a–R10c: how the session's file transfer is going, and whether the remote's clipboard holds
/// files (which is what offers **Save copied files…**).
#[tauri::command]
pub fn rdp_files_state(manager: State<'_, RdpManager>, id: String) -> files::FilesView {
    match manager.files(&id) {
        Some(share) => share.view(),
        None => files::FilesView {
            remote_files: false,
            transfer: None,
        },
    }
}

/// R10a–R10c: cancels the running transfer. Further file requests are answered with a failure, and
/// a download stops at once. False when the session is not live.
#[tauri::command]
pub fn rdp_files_cancel(manager: State<'_, RdpManager>, id: String) -> bool {
    let Some(share) = manager.files(&id) else {
        crate::diaglog::warn(&format!(
            "rdp: session {} has no live session to cancel a transfer",
            log_id(&id)
        ));
        return false;
    };
    share.cancel();
    crate::diaglog::info(&format!("rdp: session {} cancelled its file transfer", log_id(&id)));
    true
}

/// R10c: **Save copied files…**: saves what the remote's clipboard offers into `dir`, with
/// `FileContents` requests, showing progress. Only an explicit call here downloads anything.
#[tauri::command]
pub fn rdp_save_files(
    manager: State<'_, RdpManager>,
    id: String,
    dir: String,
) -> Result<(), files::FileFailure> {
    let result = save_files(&manager, &id, dir);
    if let Err(err) = &result {
        crate::diaglog::error(&format!(
            "rdp: session {} could not save the remote's files ({err:?})",
            log_id(&id)
        ));
    }
    result
}

/// [`rdp_save_files`], which writes its failure to the diagnostic log (S21). The destination is
/// never logged, only that the save was refused.
fn save_files(manager: &RdpManager, id: &str, dir: String) -> Result<(), files::FileFailure> {
    let share = manager.files(id).ok_or(files::FileFailure::NotConnected)?;
    let path = std::path::PathBuf::from(&dir);
    if !path.is_absolute() {
        return Err(files::FileFailure::NotLocal);
    }
    let meta = std::fs::metadata(&path).map_err(|_| files::FileFailure::Missing)?;
    if !meta.is_dir() {
        return Err(files::FileFailure::NotLocal);
    }
    if share.transfer_running() {
        return Err(files::FileFailure::Busy);
    }
    share.request_save(path);
    crate::diaglog::info(&format!(
        "rdp: session {} saving the remote's copied files",
        log_id(id)
    ));
    Ok(())
}

/// S19a: whether the verified Cisco OpenH264 library Path B needs for H.264 is installed, and
/// where it would be downloaded from. Read-only: nothing is fetched or written.
#[tauri::command]
pub fn rdp_openh264_status(app: AppHandle) -> Result<OpenH264Status, OpenH264Error> {
    Ok(openh264::status(&openh264_dir(&app)?))
}

/// S19a: downloads this platform's pinned Cisco archive, verifies its SHA-256 and installs it next
/// to the app's data. Only the pinned URL is fetched, and only archives under the size cap.
#[tauri::command]
pub async fn rdp_download_openh264(app: AppHandle) -> Result<OpenH264Status, OpenH264Error> {
    let dir = openh264_dir(&app)?;
    let status = openh264::download_and_install(&dir).await;
    match &status {
        Ok(status) => crate::diaglog::info(&format!(
            "rdp: OpenH264 {} installed ({})",
            openh264::VERSION,
            status.binary_name.as_deref().unwrap_or("no binary")
        )),
        Err(err) => crate::diaglog::error(&format!("rdp: OpenH264 not installed ({err})")),
    }
    status
}

/// S19a: removes the installed OpenH264 library. A symlink is left alone (whatever it points at is
/// not ours to delete); the next session advertises AVC disabled again.
#[tauri::command]
pub fn rdp_remove_openh264(app: AppHandle) -> Result<OpenH264Status, OpenH264Error> {
    let dir = openh264_dir(&app)?;
    let was_installed = openh264::status(&dir).installed;
    let status = openh264::remove(&dir).inspect_err(|err| {
        crate::diaglog::error(&format!("rdp: OpenH264 not removed ({err})"));
    })?;
    if was_installed {
        crate::diaglog::info("rdp: OpenH264 removed");
    }
    Ok(status)
}

/// The session id as a log line may carry it: the webview chooses it, so control characters never
/// reach the diagnostic log (which other tools read line by line).
fn log_id(id: &str) -> String {
    id.chars()
        .filter(|c| !c.is_control())
        .take(64)
        .collect::<String>()
}

/// The address for a log line: never a password, never the password endpoint.
fn address_of(request: &RdpConnectRequest) -> String {
    match request.target.validate() {
        Ok(conn) => conn.address(),
        Err(_) => "an invalid target".to_string(),
    }
}
