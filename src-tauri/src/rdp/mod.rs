//! Remote desktop (RDP) sessions. Today: opening a saved session in the system's own RDP
//! client (R15–R17), see [`native`].

pub mod native;
#[cfg(windows)]
mod windows;

#[cfg(test)]
mod tests;

use std::path::PathBuf;

use tauri::{AppHandle, Manager, State};

use crate::secrets::SharedSecrets;
use native::{
    CLEANUP_AFTER, ClientOs, CredentialUse, NativeClientInfo, NativeError, NativeLaunchRequest,
    SystemProbe,
};

/// The folder connection files are written to on this machine.
fn launch_dir(app: &AppHandle) -> Option<PathBuf> {
    native::launch_dir_in(
        ClientOs::CURRENT,
        std::env::var_os("XDG_RUNTIME_DIR"),
        app.path().app_local_data_dir().ok(),
    )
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
/// or the client's arguments, and is never returned.
#[tauri::command]
pub async fn rdp_launch_native(
    app: AppHandle,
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
    let password = match password.filter(|p| !p.expose().is_empty()) {
        Some(typed) => Some(typed),
        // The keyring (which may show an unlock prompt) is only read when the client can use it.
        None => match session_id {
            Some(id) if client.takes_password() => {
                native::saved_password(&secrets, &id, &conn).await
            }
            _ => None,
        },
    };
    let dir = launch_dir(&app).ok_or_else(|| NativeError::File {
        message: "there is no folder for connection files".into(),
    })?;
    let result = native::launch(&client, &conn, password, &dir).await;
    match &result {
        Ok(_) => crate::diaglog::info(&format!(
            "rdp: {} opened in {}",
            conn.address(),
            client.label
        )),
        Err(err) => crate::diaglog::warn(&format!(
            "rdp: {} could not be opened in {}: {err}",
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
