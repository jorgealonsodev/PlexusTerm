//! R5a's SSH tunnel (`docs/vnc-prd.md` R5a): the RFB stream runs in a `direct-tcpip` channel of a
//! saved SSH session.
//!
//! The mock SSH server here serves the RFB protocol **inside the channel it is asked to open**, and
//! nothing on this machine listens on the VNC host and port the session names. So a session that
//! reaches its first frame through this server cannot have dialled the VNC host itself: it would have
//! had nothing to connect to. That is R5a's acceptance criterion, and the counters this server keeps
//! (`channel opens`, `RFB sessions served`, `connections open`) are the evidence for the rest — a host
//! key that is refused opens no channel and serves no byte, and a closed session leaves no SSH
//! connection behind.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::keys::PublicKey;
use russh::server::{Auth, Msg, Server as _, Session};
use russh::{Channel, ChannelId};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

use crate::rdp::transport::{FRAME_BUDGET, FrameQueue, FrameSink, Next};
use crate::ssh::{ProxiedTarget, SshAuth, SshTarget};
use crate::vnc::VncError;
use crate::vnc::rfb;
use crate::vnc::session::{self, VncConnectRequest, VncSecurity};
use crate::vnc::tunnel::VncTunnel;

use super::{Mock, TEST_TIMEOUT, raw_rect, size_of, update_header};

/// The SSH password the mock server accepts.
const PASSWORD: &str = "secret";

/// The VNC host every test names: it resolves nowhere, so a direct dial would fail before it sent a
/// byte, and the only way to reach an RFB server is the SSH channel.
const VNC_HOST: &str = "vnc.internal";
/// The VNC port every test names: nothing listens on it on this machine.
const VNC_PORT: u16 = 5901;

/// A minimal SSH server: password authentication, and a `direct-tcpip` channel that answers with an
/// RFB session instead of connecting anywhere.
struct TestSshServer {
    addr: SocketAddr,
    host_key: PublicKey,
    /// Every `direct-tcpip` request, as (host, port).
    channels: Arc<Mutex<Vec<(String, u32)>>>,
    /// RFB sessions served on a channel.
    served: Arc<AtomicUsize>,
    /// Channels whose RFB session ended (the client closed it).
    closed: Arc<AtomicUsize>,
    /// Password authentication attempts.
    password_attempts: Arc<AtomicUsize>,
    /// SSH connections currently open.
    open_connections: Arc<AtomicUsize>,
}

impl TestSshServer {
    async fn start() -> Self {
        let host_key = russh::keys::PrivateKey::from(
            russh::keys::ssh_key::private::Ed25519Keypair::from_seed(&[3; 32]),
        );
        let public = host_key.public_key().clone();
        let config = Arc::new(russh::server::Config {
            keys: vec![host_key],
            auth_rejection_time: Duration::ZERO,
            auth_rejection_time_initial: Some(Duration::ZERO),
            ..Default::default()
        });
        let socket = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = socket.local_addr().expect("address");
        let server = Handler {
            channels: Arc::default(),
            served: Arc::default(),
            closed: Arc::default(),
            password_attempts: Arc::default(),
            open_connections: Arc::default(),
            _connection: None,
        };
        let running = TestSshServer {
            addr,
            host_key: public,
            channels: server.channels.clone(),
            served: server.served.clone(),
            closed: server.closed.clone(),
            password_attempts: server.password_attempts.clone(),
            open_connections: server.open_connections.clone(),
        };
        tokio::spawn(async move {
            let mut server = server;
            let _ = server.run_on_socket(config, &socket).await;
        });
        running
    }

    fn channels(&self) -> Vec<(String, u32)> {
        self.channels.lock().expect("channels").clone()
    }

    fn served(&self) -> usize {
        self.served.load(Ordering::SeqCst)
    }

    fn closed(&self) -> usize {
        self.closed.load(Ordering::SeqCst)
    }

    fn password_attempts(&self) -> usize {
        self.password_attempts.load(Ordering::SeqCst)
    }

    fn open_connections(&self) -> usize {
        self.open_connections.load(Ordering::SeqCst)
    }
}

/// Counts a client connection as open until its handler is dropped.
struct ConnectionGuard(Arc<AtomicUsize>);

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Clone)]
struct Handler {
    channels: Arc<Mutex<Vec<(String, u32)>>>,
    served: Arc<AtomicUsize>,
    closed: Arc<AtomicUsize>,
    password_attempts: Arc<AtomicUsize>,
    open_connections: Arc<AtomicUsize>,
    _connection: Option<Arc<ConnectionGuard>>,
}

impl russh::server::Server for Handler {
    type Handler = Self;

    fn new_client(&mut self, _: Option<SocketAddr>) -> Self {
        self.open_connections.fetch_add(1, Ordering::SeqCst);
        Self {
            _connection: Some(Arc::new(ConnectionGuard(self.open_connections.clone()))),
            ..self.clone()
        }
    }
}

impl russh::server::Handler for Handler {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, password: &str) -> Result<Auth, Self::Error> {
        self.password_attempts.fetch_add(1, Ordering::SeqCst);
        Ok(if password == PASSWORD {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: russh::server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.channels
            .lock()
            .expect("channels")
            .push((host_to_connect.to_string(), port_to_connect));
        reply.accept().await;
        let (served, closed) = (self.served.clone(), self.closed.clone());
        tokio::spawn(async move {
            // Counted only when the channel ended because the client closed it: that is R5a's
            // "closing the session closes the tunnel", and a client that sent something else is not
            // counted as having done it.
            if serve_rfb(channel.into_stream(), &served).await {
                closed.fetch_add(1, Ordering::SeqCst);
            }
        });
        Ok(())
    }

    async fn channel_close(
        &mut self,
        _channel: ChannelId,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        Ok(())
    }
}

/// One RFB 3.8 session over `stream`: `None` security, an 8×4 desktop and one `Raw` rectangle, then
/// nothing more until the client closes the channel. It is the mock server of the VNC tests, moved onto
/// the SSH channel. Answers whether the channel ended with the client closing it, and with nothing else
/// sent before that.
async fn serve_rfb<S: AsyncRead + AsyncWrite + Unpin>(stream: S, served: &Arc<AtomicUsize>) -> bool {
    let mut mock = Mock::over(stream);
    mock.send(b"RFB 003.008\n").await;
    assert_eq!(mock.read(12).await, b"RFB 003.008\n");
    mock.send(&[1, rfb::SECURITY_NONE]).await;
    assert_eq!(mock.read(1).await, vec![rfb::SECURITY_NONE]);
    mock.send(&0u32.to_be_bytes()).await;
    mock.client_init_and_requests(8, 4, true).await;
    let pixels = [[1, 2, 3, 0], [4, 5, 6, 0], [7, 8, 9, 0], [10, 11, 12, 0]];
    let mut update = update_header(1);
    update.extend_from_slice(&raw_rect(0, 0, &pixels));
    mock.send(&update).await;
    served.fetch_add(1, Ordering::SeqCst);
    // R7: the next request goes out as soon as the update starts, before its rectangles are painted.
    let (incremental, ..) = mock.expect_request().await;
    assert!(incremental, "the request after the first update is incremental");
    // Nothing else is expected: the client's next byte is the end of the channel, when the session is
    // closed. A timeout without it is not the client closing the tunnel, so it does not count.
    let mut rest = [0u8; 1];
    matches!(
        tokio::time::timeout(Duration::from_secs(2), mock.stream.read(&mut rest)).await,
        Ok(Ok(0)) | Ok(Err(_))
    )
}

/// The request of a tunneled session: `security: "ssh-tunnel"` through `ssh`, to [`VNC_HOST`].
fn request(ssh: &TestSshServer, password: &str) -> VncConnectRequest {
    let mut request = super::request(VNC_PORT);
    request.target.host = VNC_HOST.to_string();
    request.target.security = VncSecurity::SshTunnel;
    request.tunnel = Some(VncTunnel {
        target: ProxiedTarget {
            target: SshTarget {
                host: "127.0.0.1".to_string(),
                port: ssh.addr.port(),
                username: "tester".to_string(),
                auth: SshAuth::Password {
                    password: password.to_string(),
                },
                jumps: Vec::new(),
            },
            proxy_command: None,
        },
        trusted_fingerprint: None,
        storage: None,
    });
    request
}

/// The user's SSH `known_hosts` with `ssh`'s host key already learned, as OpenSSH's own flow leaves it
/// after the user accepted the key.
fn trusting(ssh: &TestSshServer) -> (tempfile::TempDir, std::path::PathBuf) {
    let (dir, path) = super::ssh_known_hosts();
    russh::keys::known_hosts::learn_known_hosts_path(
        "127.0.0.1",
        ssh.addr.port(),
        &ssh.host_key,
        &path,
    )
    .expect("learn the host key");
    (dir, path)
}

/// Collects `count` frames from `queue`, failing the test if they do not arrive in time.
async fn frames(queue: &Arc<FrameQueue>, count: usize) -> Vec<Vec<u8>> {
    let deadline = tokio::time::Instant::now() + TEST_TIMEOUT;
    let mut frames = Vec::new();
    while frames.len() < count {
        match queue.try_next() {
            Some(Next::Frame(frame)) => frames.push(frame),
            _ => tokio::time::sleep(Duration::from_millis(5)).await,
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "{count} frames did not arrive: {frames:?}"
        );
    }
    frames
}

/// Polls until `check` holds, failing the test after [`TEST_TIMEOUT`].
async fn eventually(mut check: impl FnMut() -> bool, what: &str) {
    let deadline = tokio::time::Instant::now() + TEST_TIMEOUT;
    while !check() {
        assert!(tokio::time::Instant::now() < deadline, "{what} did not happen");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// R5a: with `security: "ssh-tunnel"`, the RFB stream runs inside the SSH channel — nothing on this
/// machine listens on the VNC host and port, so a session that reaches its first frame cannot have
/// dialled it — and clear text RFB (`None` here) is accepted inside the tunnel, whose leg SSH already
/// encrypts and authenticated (R5b: the SSH leg is judged, not the VNC host).
#[tokio::test]
async fn the_rfb_stream_runs_inside_the_ssh_channel() {
    let server = TestSshServer::start().await;
    let (_dir, known_hosts) = trusting(&server);
    let (_pins_dir, pins) = super::pin_store();
    let request = request(&server, PASSWORD);

    let connected = session::connect(&request, None, &pins, &known_hosts)
        .await
        .expect("the session runs through the tunnel");
    // R5b: clear text inside the tunnel, judged by the SSH leg and not by the VNC host's address.
    assert_eq!(connected.security(), rfb::Security::None);
    assert_eq!(connected.name(), "mock desktop");
    assert_eq!((connected.width(), connected.height()), (8, 4));

    let queue = FrameQueue::new(FRAME_BUDGET);
    let sink: Arc<dyn FrameSink> = queue.clone();
    // The tab asks for nothing: the receiver's sender is dropped, as `run_session_with` does.
    let (controls, receiver) = mpsc::channel(8);
    drop(controls);
    let running = tokio::spawn(session::run(connected, sink, receiver));

    let frames = frames(&queue, 2).await;
    assert_eq!(size_of(&frames[0]), (8, 4), "KIND_SIZE first");
    let rects = super::rectangles(&frames[1]);
    assert_eq!(rects.len(), 1, "one rectangle");
    // The shadow framebuffer is opaque, so each pixel's alpha reaches the tab as 255 (as in V2).
    assert_eq!(
        rects[0].1,
        vec![1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]
    );

    // R5a: the VNC host and port reached the SSH server as a request, and it — not this machine —
    // resolved them.
    assert_eq!(
        server.channels(),
        vec![(VNC_HOST.to_string(), u32::from(VNC_PORT))]
    );
    assert!(server.served() >= 1, "RFB ran inside the channel");
    // The SSH connection is still there while the session is: it is what carries the stream.
    assert_eq!(server.open_connections(), 1);

    running.abort();
}

/// R5a: a closed session closes the SSH session the tunnel ran in — the aborted task of `vnc_close`
/// included — so no SSH connection or channel is left behind.
#[tokio::test]
async fn closing_the_session_closes_the_ssh_tunnel() {
    let server = TestSshServer::start().await;
    let (_dir, known_hosts) = trusting(&server);
    let (_pins_dir, pins) = super::pin_store();
    let connected = session::connect(&request(&server, PASSWORD), None, &pins, &known_hosts)
        .await
        .expect("connected");

    let queue = FrameQueue::new(FRAME_BUDGET);
    let sink: Arc<dyn FrameSink> = queue.clone();
    let (controls, receiver) = mpsc::channel(8);
    drop(controls);
    let running = tokio::spawn(session::run(connected, sink, receiver));
    // The tunnel is carrying the picture before it is closed.
    let frames = frames(&queue, 2).await;
    assert_eq!(size_of(&frames[0]), (8, 4));
    assert_eq!(server.open_connections(), 1);

    // `vnc_close` aborts the session's task; dropping it must take the tunnel with it.
    running.abort();
    eventually(
        || server.closed() >= 1,
        "the SSH channel ends with the session",
    )
    .await;
    eventually(
        || server.open_connections() == 0,
        "the SSH connection is closed with the session",
    )
    .await;
}

/// R5a: an SSH host key that is not known yet refuses the tunnel — the fingerprint is what the tab's
/// prompt shows — and **no RFB byte is sent**: the check happens before the channel is opened, and even
/// before the login is attempted.
#[tokio::test]
async fn an_unknown_host_key_refuses_before_any_rfb_byte() {
    let server = TestSshServer::start().await;
    // Nothing is learned: the user has never seen this host.
    let (_ssh_dir, known_hosts) = super::ssh_known_hosts();
    let (_pins_dir, pins) = super::pin_store();
    let error = session::connect(&request(&server, PASSWORD), None, &pins, &known_hosts)
        .await
        .err()
        .expect("the tunnel is refused");
    match error {
        VncError::SshHostKey {
            host,
            fingerprint,
            hop,
        } => {
            assert!(host.contains("127.0.0.1"), "the host label: {host}");
            assert!(!fingerprint.is_empty(), "the fingerprint the prompt shows");
            assert_eq!(hop, None, "the target itself, not a jump host");
        }
        other => panic!("expected the SSH host key to be unknown, got {other:?}"),
    }
    assert_eq!(server.channels(), Vec::new(), "no channel was opened");
    assert_eq!(server.served(), 0, "no RFB byte was sent");
    assert_eq!(
        server.password_attempts(),
        0,
        "the host key is checked before any credential"
    );
}

/// R5a: a host key that changed is refused, and nothing is sent through the tunnel.
#[tokio::test]
async fn a_changed_host_key_refuses_the_tunnel() {
    let server = TestSshServer::start().await;
    let (dir, _) = trusting(&server);
    let known_hosts = dir.path().join("known_hosts");
    // The same host and port, recorded with another key: what a replaced server looks like.
    let other = russh::keys::PrivateKey::from(
        russh::keys::ssh_key::private::Ed25519Keypair::from_seed(&[9; 32]),
    );
    russh::keys::known_hosts::learn_known_hosts_path(
        "127.0.0.1",
        server.addr.port(),
        other.public_key(),
        &known_hosts,
    )
    .expect("learn the other key");
    let (_pins_dir, pins) = super::pin_store();

    match session::connect(&request(&server, PASSWORD), None, &pins, &known_hosts)
        .await
        .err()
        .expect("the tunnel is refused")
    {
        VncError::SshHostKeyChanged { host, hop, .. } => {
            assert!(host.contains("127.0.0.1"), "the host label: {host}");
            assert_eq!(hop, None);
        }
        other => panic!("expected a changed host key, got {other:?}"),
    }
    assert_eq!(server.channels(), Vec::new(), "no channel was opened");
    assert_eq!(server.served(), 0, "no RFB byte was sent");
}

/// R5a: a refused SSH login is a typed failure of the tunnel, and the VNC server sees nothing.
#[tokio::test]
async fn a_refused_ssh_login_is_typed() {
    let server = TestSshServer::start().await;
    let (_dir, known_hosts) = trusting(&server);
    let (_pins_dir, pins) = super::pin_store();
    assert_eq!(
        session::connect(&request(&server, "wrong"), None, &pins, &known_hosts)
            .await
            .err(),
        Some(VncError::SshAuthFailed { hop: None })
    );
    assert_eq!(server.channels(), Vec::new(), "no channel was opened");
    assert_eq!(server.served(), 0, "no RFB byte was sent");
}

/// R5a: a target that names the tunnel but brings no SSH session is refused before anything is
/// opened — the tab's `tunnelVia` no longer names a saved session.
#[tokio::test]
async fn a_tunnel_without_an_ssh_session_is_refused() {
    let server = TestSshServer::start().await;
    let (_dir, known_hosts) = trusting(&server);
    let (_pins_dir, pins) = super::pin_store();
    let mut request = request(&server, PASSWORD);
    request.tunnel = None;
    assert_eq!(
        session::connect(&request, None, &pins, &known_hosts)
            .await
            .err(),
        Some(VncError::InvalidField {
            field: "tunnelVia".to_string(),
            reason: "missing".to_string(),
        })
    );
    assert_eq!(server.channels(), Vec::new());
}

/// R5a: the request's tunnel is the saved SSH session's target, proxy command and trusted fingerprint,
/// in the same wire shape `tunnel_start` receives.
#[test]
fn the_request_reads_the_tunnel() {
    let request: VncConnectRequest = serde_json::from_str(
        r#"{
            "id": "vnc-1",
            "target": { "host": "desk.internal", "port": 5901, "security": "ssh-tunnel" },
            "tunnel": {
                "host": "bastion.example",
                "port": 2222,
                "username": "ana",
                "auth": { "method": "password", "password": "secret" },
                "trustedFingerprint": "SHA256:abc",
                "proxyCommand": "ssh -W %h:%p jump",
                "jumps": []
            }
        }"#,
    )
    .expect("the request parses");
    let tunnel = request.tunnel.expect("the tunnel");
    assert_eq!(tunnel.target.target.host, "bastion.example");
    assert_eq!(tunnel.target.target.port, 2222);
    assert_eq!(tunnel.target.target.username, "ana");
    assert_eq!(tunnel.trusted_fingerprint.as_deref(), Some("SHA256:abc"));
    assert_eq!(
        tunnel.target.proxy_command.as_deref(),
        Some("ssh -W %h:%p jump")
    );
}
