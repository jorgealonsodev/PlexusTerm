//! R5a: the SSH tunnel a VNC session runs in.
//!
//! `security: "ssh-tunnel"` means the RFB stream is a `direct-tcpip` channel of a saved SSH session,
//! opened exactly as `tunnels/mod.rs` opens a local forward's connections: the SSH backend connects
//! (through the session's jump hosts or its proxy command), applies its `known_hosts` policy,
//! authenticates with the session's own credentials or agent and then opens the channel. Two things
//! follow, and both are R5a's acceptance criterion:
//!
//! - **No TCP connection ever reaches the VNC host from this machine.** [`open`] is the only path a
//!   tunneled session takes, and it dials the SSH server, never the VNC host: `(vnc.host, vnc.port)`
//!   is a request the SSH server resolves on its own side, so `localhost:5901` there means the SSH
//!   host's loopback.
//! - **The host-key check happens before the first RFB byte.** The SSH handshake verifies the host
//!   key ([`crate::ssh`]'s `known_hosts` policy) and authenticates before the channel is opened, and
//!   the channel is opened before the RFB handshake starts, so an unknown or changed host key ends
//!   the connection with no byte of RFB sent anywhere.
//!
//! The stream the channel yields is a [`Stream`] like the TCP connection it replaces, so everything
//! above it — the RFB handshake, the decoders, the input path — is unchanged. Because SSH already
//! encrypts the leg that leaves this machine, clear text RFB (`None`, VNC Authentication) inside the
//! tunnel is allowed by [`super::security::choose`] (R5b: the SSH leg is judged, not the VNC host),
//! while a server that offers VeNCrypt with X.509 still gets TLS inside the tunnel.
//!
//! Closing the session closes the tunnel: [`Tunnel`] carries the guard that disconnects the SSH
//! connection and its jump hosts when the session drops it, whether the server closed the session,
//! it failed, or the tab closed it (a cancelled `vnc_connect`, an aborted session task).
//!
//! Every failure is a typed [`VncError`]: a host key the tab can prompt for ([`VncError::SshHostKey`],
//! the fingerprint is what its prompt shows), a changed key, a refused login, or a fixed reason code.
//! The SSH backend's own text never travels — it names hosts and files — and no error, log line or
//! `Debug` output carries a password or a passphrase.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::oneshot;

use crate::secrets::{NoStore, SharedSecrets};
use crate::ssh::{
    Chain, ConnectContext, Connection, KEEPALIVE, PasswordStorage, ProxiedTarget, STORAGE_TIMEOUT,
    SshError, connect_proxied, disconnect_jumps,
};
use crate::vnc::VncError;
use crate::vnc::rfb::Stream;

/// How long the polite part of closing the tunnel may take (cancel the channel, disconnect), as
/// `tunnels::STOP_TIMEOUT`.
const STOP_TIMEOUT: Duration = Duration::from_secs(5);

/// The saved SSH session R5a's tunnel runs through: the target with its jump hosts, the proxy command
/// its session may have, and the host key the user may have trusted.
///
/// It is the shape `tunnel_start` receives (`ProxiedTarget` plus the trust and storage fields), because
/// it is the same session: the tab resolves the target's `tunnelVia` to the SSH session it names and
/// hands it over with the request. A `tunnelVia` that no longer exists never reaches this module.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VncTunnel {
    #[serde(flatten)]
    pub target: ProxiedTarget,
    /// The fingerprint the user trusted in the SSH session's own host-key prompt, if they did.
    #[serde(default)]
    pub trusted_fingerprint: Option<String>,
    /// What to do with the SSH password after a successful login, as `tunnel_start` asks.
    #[serde(default)]
    pub storage: Option<PasswordStorage>,
}

/// Opens R5a's tunnel: connects to `ssh`'s session — its jump hosts, proxy command, host-key policy
/// and credentials — through `known_hosts` (the user's SSH one, never the VNC pins), and opens a
/// `direct-tcpip` channel to the VNC host, which the SSH server resolves.
///
/// The channel is the RFB stream; the SSH connection it runs in is the returned [`Tunnel`], which
/// stays open as long as the session holds it. `secrets` is the keyring the SSH login may read a saved
/// password from (or write a typed one to); a test passes `None`.
pub async fn open(
    ssh: &VncTunnel,
    secrets: Option<&SharedSecrets>,
    known_hosts: &Path,
    (host, port): (&str, u16),
) -> Result<(Box<dyn Stream>, Tunnel), VncError> {
    // Nothing is read from or written to a keyring when there is none (tests).
    let no_store: SharedSecrets = Arc::new(NoStore);
    let chain = connect_proxied(
        ssh.target.target.clone(),
        ssh.target.proxy_command.clone(),
        ssh.trusted_fingerprint.clone(),
        ssh.storage.clone(),
        ConnectContext {
            known_hosts,
            // The app's own agent, as an SSH tab or a tunnel uses it.
            agent_socket: None,
            secrets: secrets.unwrap_or(&no_store),
            storage_timeout: STORAGE_TIMEOUT,
            keepalive_interval: KEEPALIVE,
        },
        // A VNC tunnel opens its channel itself: no `forwarded-tcpip` channel is wanted.
        None,
    )
    .await
    .map_err(failure)?;
    let Chain {
        connection,
        jumps,
        warnings,
    } = chain;
    if !warnings.is_empty() {
        // Keyring warnings only say that a secret was not saved; they carry no secret.
        crate::diaglog::warn(&format!(
            "vnc: the tunnel's SSH session reported {} keyring warning(s)",
            warnings.len()
        ));
    }
    // R5a: the channel is opened to the VNC host **as the SSH server resolves it**, and the failure
    // is the server refusing or not reaching it — never a socket of ours.
    let channel = match connection
        .channel_open_direct_tcpip(host.to_string(), u32::from(port), "127.0.0.1", 0)
        .await
    {
        Ok(channel) => channel,
        Err(_) => {
            // The session is not opened: close what was, instead of leaving it to the socket.
            let _ = connection
                .disconnect(russh::Disconnect::ByApplication, "", "en")
                .await;
            disconnect_jumps(&jumps).await;
            return Err(VncError::SshTunnel {
                reason: "channel".to_string(),
                hop: None,
            });
        }
    };
    Ok((Box::new(channel.into_stream()), guard(connection, jumps)))
}

/// The SSH connection a session's tunnel runs in.
///
/// Dropping it disconnects the SSH connection and every jump host below it, in the background (a drop
/// cannot wait), so a closed session leaves no SSH task or socket behind; the channel itself is closed
/// when the session's stream is dropped.
pub struct Tunnel {
    /// Dropped with the session: that drop is what tells the guard to disconnect.
    _stop: oneshot::Sender<()>,
}

/// Holds the SSH connection open while the session holds the tunnel, and closes it — with its jump
/// hosts — once the session drops it.
fn guard(connection: Connection, jumps: Vec<Connection>) -> Tunnel {
    let (stop, stopped) = oneshot::channel();
    tokio::spawn(async move {
        // Resolves when the session drops the tunnel, which drops the sender.
        let _ = stopped.await;
        let polite = async {
            let _ = connection
                .disconnect(russh::Disconnect::ByApplication, "", "en")
                .await;
            disconnect_jumps(&jumps).await;
        };
        let _ = tokio::time::timeout(STOP_TIMEOUT, polite).await;
    });
    Tunnel { _stop: stop }
}

/// [`SshError`] as the tab reads it, with the 1-based jump host it happened at, if any.
fn failure(err: SshError) -> VncError {
    match err {
        SshError::Hop { hop, error, .. } => with_hop(*error, Some(hop)),
        other => with_hop(other, None),
    }
}

/// The typed failure of one SSH hop, without the SSH backend's own text (S21: it names hosts, files
/// and proxy commands, and it is never logged or shown).
fn with_hop(err: SshError, hop: Option<usize>) -> VncError {
    match err {
        // R5a: a host key the tab prompts for — the fingerprint it shows and then hands back as
        // `tunnel.trustedFingerprint`.
        SshError::UnknownHost {
            host, fingerprint, ..
        } => VncError::SshHostKey {
            host,
            fingerprint,
            hop,
        },
        SshError::HostKeyChanged {
            host, fingerprint, ..
        } => VncError::SshHostKeyChanged {
            host,
            fingerprint,
            hop,
        },
        SshError::AuthFailed => VncError::SshAuthFailed { hop },
        SshError::SecretMissing => reason("secretMissing", hop),
        SshError::PasswordCommand { .. } => reason("passwordCommand", hop),
        SshError::Connection { message } => reason(connection_reason(&message), hop),
        // `SshError::Hop` holds at most one level of nesting, so this cannot recurse further.
        SshError::Hop { hop: inner, error, .. } => with_hop(*error, Some(inner)),
        SshError::UnknownSession { .. } => reason("failed", hop),
    }
}

/// A fixed reason code for the tab, with the hop it happened at.
fn reason(code: &str, hop: Option<usize>) -> VncError {
    VncError::SshTunnel {
        reason: code.to_string(),
        hop,
    }
}

/// The reason code of an SSH connection failure, read from the text the SSH backend built. Only the
/// code travels: the text itself names hosts and proxy commands.
fn connection_reason(message: &str) -> &'static str {
    if message.contains("timed out") {
        "timeout"
    } else if message.contains("jump hosts") {
        "jumps"
    } else if message.contains("proxy command") {
        "proxy"
    } else if message.contains("cannot reach") {
        "unreachable"
    } else {
        "failed"
    }
}
