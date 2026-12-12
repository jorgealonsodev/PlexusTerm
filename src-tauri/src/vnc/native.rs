//! Native VNC client discovery and launcher with security carry-over (`docs/vnc-prd.md` R15–R16).
//!
//! Discovery goes through [`VncProbe`] so every OS's priority order and viewer classification is
//! tested deterministically without invoking real system viewers.
//!
//! Security and credential rules:
//! - Target fields (host, port, username, password) and override paths are validated strictly
//!   before spawning to prevent option injection or control-character smuggling.
//! - Passwords NEVER reach `argv` or disk (`-passwd` and `-PasswordFile` are NEVER emitted).
//! - Only TigerVNC receives `VNC_PASSWORD` (and `VNC_USERNAME` when set) in the child environment;
//!   all other viewers (TurboVNC, RealVNC, Remmina, macOS Screen Sharing, generic overrides)
//!   receive no password and prompt the user themselves.
//! - For `security: "ssh-tunnel"`, a local loopback TCP forward (`127.0.0.1:0`) is bound and
//!   forwarded over the saved SSH session's `direct-tcpip` channel for the life of the viewer:
//!   TigerVNC/TurboVNC close it when they exit; a launcher that may hand off and exit at once
//!   (`open vnc://`, `remmina -c`, RealVNC, generic) leaves it open while it has a connection,
//!   closing after the last one, or after [`HANDOFF_IDLE_TIMEOUT`] when none came.
//! - For non-tunnelled sessions on TigerVNC/TurboVNC, `-SecurityTypes` enforces R5/R5b (encrypted
//!   types first; clear-text `VncAuth,None` and the unencrypted `RA2ne` omitted for
//!   `tls`/`vencrypt` and for `auto` against non-private peers).
//! - Viewers that cannot be given `-SecurityTypes` are refused ([`VncError::InsecurePeer`]) for
//!   `auto`/`tls`/`vencrypt` unless the host is private; `none` and `ssh-tunnel` are allowed.

use std::ffi::OsString;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio::task::JoinSet;
use zeroize::Zeroizing;

use crate::rdp::native::{ClientOs, OnEarlyExit, Password, early_exit};
use crate::secrets::{self, NoStore, SharedSecrets};
use crate::ssh::{
    Chain, ConnectContext, Connection, KEEPALIVE, STORAGE_TIMEOUT, SshError, connect_proxied,
    disconnect_jumps,
};
use crate::vnc::VncError;
use crate::vnc::rfb;
use crate::vnc::session::{VncSecurity, VncTarget};
use crate::vnc::tunnel::VncTunnel;

/// Event emitted to the launching window when a native VNC viewer exits quickly with a failure.
pub const NATIVE_EXITED_EVENT: &str = "vnc-native-exited";

/// Maximum DNS host length.
const MAX_HOST: usize = 253;
/// Maximum username length.
const MAX_TEXT: usize = 256;
/// Timeout for probing a viewer's `--version` / `-help` output.
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// Maximum bytes read from a viewer's probe output.
const PROBE_OUTPUT_LIMIT: usize = 4096;
/// Timeout for DNS resolution when checking R5b private-peer status for `auto`.
const RESOLVE_TIMEOUT: Duration = Duration::from_secs(5);
/// Timeout for polite SSH disconnect when the native viewer exits.
const STOP_TIMEOUT: Duration = Duration::from_secs(5);
/// Retry budget for transient Unix `ETXTBSY` on freshly written scripts.
const SPAWN_RETRIES: u32 = 20;
const SPAWN_RETRY_DELAY: Duration = Duration::from_millis(25);

/// Well-known Windows installation paths in R15 priority order.
const WINDOWS_TIGERVNC_PATHS: &[&str] = &[
    r"C:\Program Files\TigerVNC\vncviewer.exe",
    r"C:\Program Files (x86)\TigerVNC\vncviewer.exe",
];
const WINDOWS_TURBOVNC_PATHS: &[&str] = &[
    r"C:\Program Files\TurboVNC\vncviewer.exe",
    r"C:\Program Files (x86)\TurboVNC\vncviewer.exe",
];
const WINDOWS_REALVNC_PATHS: &[&str] = &[
    r"C:\Program Files\RealVNC\VNC Viewer\vncviewer.exe",
    r"C:\Program Files (x86)\RealVNC\VNC Viewer\vncviewer.exe",
];

/// Well-known Linux TurboVNC installation path outside standard `PATH`.
const LINUX_TURBOVNC_PATHS: &[&str] = &["/opt/TurboVNC/bin/vncviewer"];

/// Encrypted security types for TigerVNC/TurboVNC when clear text is disallowed (`tls`/`vencrypt`).
///
/// TigerVNC's `RA2ne` (RSA-AES without encryption of the stream) counts as no encryption (R5), so
/// it is never listed where clear text is refused.
const SECURITY_TYPES_ENCRYPTED_ONLY: &str =
    "X509Plain,X509Vnc,X509None,RA2,TLSPlain,TLSVnc,TLSNone";

/// Encrypted security types for `auto` against a non-private peer (never `None`, `VncAuth` or the
/// unencrypted `RA2ne`).
const SECURITY_TYPES_AUTO_PUBLIC: &str = "X509Plain,X509Vnc,X509None,RA2,TLSVnc,TLSNone";

/// Security types when clear text is permitted (`auto` against a private peer, or `none`):
/// encrypted types are still listed first so encryption is preferred whenever offered; the
/// unencrypted `RA2ne` sits with the clear-text types after them.
const SECURITY_TYPES_WITH_CLEARTEXT: &str =
    "X509Plain,X509Vnc,X509None,RA2,TLSVnc,TLSNone,RA2ne,VncAuth,None";

/// How long a forward started for a launcher that hands off and exits at once (`open vnc://`,
/// `remmina -c`) waits for its first connection after the launcher exited (R15).
pub const HANDOFF_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

/// The native VNC viewer family.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum VncClientKind {
    TigerVnc,
    TurboVnc,
    RealVnc,
    Remmina,
    ScreenSharing,
    Generic,
}

/// How the native VNC viewer is started.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VncLauncher {
    Program(PathBuf),
    /// macOS Screen Sharing via `/usr/bin/open vnc://host:port`.
    OpenUrl,
}

/// A discovered or user-configured native VNC client.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeVncClient {
    pub kind: VncClientKind,
    pub label: String,
    pub launcher: VncLauncher,
}

/// Native VNC client metadata returned to the frontend.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeVncClientInfo {
    pub kind: VncClientKind,
    pub label: String,
    pub path: String,
    pub takes_password: bool,
}

impl NativeVncClient {
    fn new(kind: VncClientKind, label: impl Into<String>, launcher: VncLauncher) -> Self {
        Self {
            kind,
            label: label.into(),
            launcher,
        }
    }

    /// Only TigerVNC receives `VNC_PASSWORD` in the child environment (R16).
    /// All other clients receive no password and prompt the user themselves.
    pub fn takes_password(&self) -> bool {
        self.kind == VncClientKind::TigerVnc
    }

    /// Whether the viewer is given `-SecurityTypes`, so it can be kept from falling back to clear
    /// text (TigerVNC and TurboVNC started directly). Every other viewer chooses its own security.
    pub fn takes_security_types(&self) -> bool {
        matches!(self.launcher, VncLauncher::Program(_))
            && matches!(self.kind, VncClientKind::TigerVnc | VncClientKind::TurboVnc)
    }

    /// Whether the launched process may hand the connection to another process and exit at once
    /// (`open vnc://` to Screen Sharing, `remmina -c` to a running Remmina, or a viewer PlexusTerm
    /// does not know). Its SSH forward then lives by its connections, not by the process (R15).
    fn may_hand_off(&self) -> bool {
        !self.takes_security_types()
    }

    pub fn info(&self) -> NativeVncClientInfo {
        let path = match &self.launcher {
            VncLauncher::Program(path) => path.display().to_string(),
            VncLauncher::OpenUrl => "/usr/bin/open".to_string(),
        };
        NativeVncClientInfo {
            kind: self.kind,
            label: self.label.clone(),
            path,
            takes_password: self.takes_password(),
        }
    }
}

/// Injectable filesystem/process probe for deterministic discovery unit tests.
pub trait VncProbe: Send + Sync {
    /// Finds an executable named `name` on `PATH`.
    fn program(&self, name: &str) -> Option<PathBuf>;
    /// Checks whether a well-known absolute candidate path exists and is executable.
    fn candidate_path(&self, path: &Path) -> Option<PathBuf>;
    /// Runs the executable with version/help flags to distinguish TigerVNC, TurboVNC, and RealVNC.
    fn inspect_output(&self, path: &Path) -> Option<String>;
}

/// Real system probe backed by `PATH`, filesystem metadata, and bounded version/help inspection.
pub struct SystemVncProbe {
    search_path: OsString,
}

impl SystemVncProbe {
    pub fn current() -> Self {
        let search_path = std::env::var_os("PATH").unwrap_or_default();
        Self { search_path }
    }
}

impl VncProbe for SystemVncProbe {
    fn program(&self, name: &str) -> Option<PathBuf> {
        crate::platform::find_program(name, &self.search_path)
    }

    fn candidate_path(&self, path: &Path) -> Option<PathBuf> {
        (path.is_file() && is_executable(path)).then(|| path.to_path_buf())
    }

    fn inspect_output(&self, path: &Path) -> Option<String> {
        probe_viewer_output(path, "--version").or_else(|| probe_viewer_output(path, "-help"))
    }
}

/// Runs `path` with a single flag and reads up to [`PROBE_OUTPUT_LIMIT`] bytes from stdout/stderr
/// within [`PROBE_TIMEOUT`]. Never runs through a shell.
fn probe_viewer_output(path: &Path, flag: &str) -> Option<String> {
    let mut child = std::process::Command::new(path)
        .arg(flag)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + PROBE_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(15));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut combined = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        let mut limited = stdout.by_ref().take(PROBE_OUTPUT_LIMIT as u64);
        let _ = limited.read_to_end(&mut combined);
    }
    if combined.len() < PROBE_OUTPUT_LIMIT
        && let Some(mut stderr) = child.stderr.take()
    {
        let remaining = (PROBE_OUTPUT_LIMIT - combined.len()) as u64;
        let mut limited = stderr.by_ref().take(remaining);
        let _ = limited.read_to_end(&mut combined);
    }
    let text = String::from_utf8_lossy(&combined).trim().to_string();
    (!text.is_empty()).then_some(text)
}

/// Classifies a VNC viewer binary from its path and optional version/help output.
///
/// Fails closed to [`VncClientKind::Generic`] when unrecognized so `VNC_PASSWORD` is never passed
/// to an unverified executable.
pub fn classify_viewer(path: &Path, probe_output: Option<&str>) -> VncClientKind {
    let lower_path = path.to_string_lossy().to_lowercase();
    let lower_name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let stem = lower_name.strip_suffix(".exe").unwrap_or(&lower_name);

    if stem.contains("remmina") {
        return VncClientKind::Remmina;
    }
    if stem.contains("tigervnc") || lower_path.contains("tigervnc") {
        return VncClientKind::TigerVnc;
    }
    if stem.contains("turbovnc") || lower_path.contains("turbovnc") {
        return VncClientKind::TurboVnc;
    }
    if stem.contains("realvnc") || lower_path.contains("realvnc") {
        return VncClientKind::RealVnc;
    }
    if let Some(output) = probe_output {
        let lower_out = output.to_lowercase();
        if lower_out.contains("tigervnc") {
            return VncClientKind::TigerVnc;
        }
        if lower_out.contains("turbovnc") {
            return VncClientKind::TurboVnc;
        }
        if lower_out.contains("realvnc") {
            return VncClientKind::RealVnc;
        }
    }
    VncClientKind::Generic
}

fn label_for_kind(kind: VncClientKind, path: &Path) -> String {
    match kind {
        VncClientKind::TigerVnc => "TigerVNC".to_string(),
        VncClientKind::TurboVnc => "TurboVNC".to_string(),
        VncClientKind::RealVnc => "RealVNC".to_string(),
        VncClientKind::Remmina => "Remmina".to_string(),
        VncClientKind::ScreenSharing => "Screen Sharing".to_string(),
        VncClientKind::Generic => path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| "VNC Viewer".to_string()),
    }
}

fn classify_program(path: PathBuf, probe: &dyn VncProbe) -> NativeVncClient {
    let initial = classify_viewer(&path, None);
    let kind = if initial == VncClientKind::Generic {
        let output = probe.inspect_output(&path);
        classify_viewer(&path, output.as_deref())
    } else {
        initial
    };
    let label = label_for_kind(kind, &path);
    NativeVncClient::new(kind, label, VncLauncher::Program(path))
}

/// Discovers the highest-priority installed native VNC client on `os` (R15).
pub fn discover(os: ClientOs, probe: &dyn VncProbe) -> Option<NativeVncClient> {
    match os {
        ClientOs::Windows => {
            let path_viewer = probe
                .program("vncviewer.exe")
                .map(|p| classify_program(p, probe));
            if let Some(ref c) = path_viewer
                && c.kind == VncClientKind::TigerVnc
            {
                return path_viewer;
            }
            for candidate in WINDOWS_TIGERVNC_PATHS {
                if let Some(path) = probe.candidate_path(Path::new(candidate)) {
                    return Some(NativeVncClient::new(
                        VncClientKind::TigerVnc,
                        "TigerVNC",
                        VncLauncher::Program(path),
                    ));
                }
            }
            if let Some(ref c) = path_viewer
                && c.kind == VncClientKind::TurboVnc
            {
                return path_viewer;
            }
            for candidate in WINDOWS_TURBOVNC_PATHS {
                if let Some(path) = probe.candidate_path(Path::new(candidate)) {
                    return Some(NativeVncClient::new(
                        VncClientKind::TurboVnc,
                        "TurboVNC",
                        VncLauncher::Program(path),
                    ));
                }
            }
            if let Some(ref c) = path_viewer
                && c.kind == VncClientKind::RealVnc
            {
                return path_viewer;
            }
            for candidate in WINDOWS_REALVNC_PATHS {
                if let Some(path) = probe.candidate_path(Path::new(candidate)) {
                    return Some(NativeVncClient::new(
                        VncClientKind::RealVnc,
                        "RealVNC",
                        VncLauncher::Program(path),
                    ));
                }
            }
            path_viewer
        }
        ClientOs::Linux => {
            let path_viewer = probe
                .program("vncviewer")
                .map(|p| classify_program(p, probe));
            if let Some(ref c) = path_viewer
                && c.kind == VncClientKind::TigerVnc
            {
                return path_viewer;
            }
            if let Some(ref c) = path_viewer
                && c.kind == VncClientKind::TurboVnc
            {
                return path_viewer;
            }
            for candidate in LINUX_TURBOVNC_PATHS {
                if let Some(path) = probe.candidate_path(Path::new(candidate)) {
                    return Some(NativeVncClient::new(
                        VncClientKind::TurboVnc,
                        "TurboVNC",
                        VncLauncher::Program(path),
                    ));
                }
            }
            if let Some(path) = probe.program("remmina") {
                return Some(NativeVncClient::new(
                    VncClientKind::Remmina,
                    "Remmina",
                    VncLauncher::Program(path),
                ));
            }
            path_viewer
        }
        ClientOs::MacOs => {
            let open_available = probe.program("open").is_some()
                || probe.candidate_path(Path::new("/usr/bin/open")).is_some();
            open_available.then(|| {
                NativeVncClient::new(
                    VncClientKind::ScreenSharing,
                    "Screen Sharing",
                    VncLauncher::OpenUrl,
                )
            })
        }
    }
}

/// Control characters, including Unicode line/paragraph separators.
fn is_control(c: char) -> bool {
    c.is_control() || c == '\u{2028}' || c == '\u{2029}'
}

fn invalid_field(field: &str, reason: &str) -> VncError {
    VncError::InvalidField {
        field: field.to_string(),
        reason: reason.to_string(),
    }
}

fn is_executable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        path.is_file()
    }
}

/// Validates a user-configured override path and classifies the viewer.
fn client_from_override(path: &str, probe: &dyn VncProbe) -> Result<NativeVncClient, VncError> {
    if path.chars().any(is_control) {
        return Err(invalid_field("clientPath", "control"));
    }
    let candidate = PathBuf::from(path);
    if !candidate.is_absolute() {
        return Err(invalid_field("clientPath", "notAbsolute"));
    }
    if !candidate.is_file() {
        return Err(invalid_field("clientPath", "notFound"));
    }
    if !is_executable(&candidate) {
        return Err(invalid_field("clientPath", "notExecutable"));
    }
    Ok(classify_program(candidate, probe))
}

/// Resolves the native VNC client: validates `override_path` when non-blank, otherwise runs
/// OS discovery. Returns `Ok(None)` when no client is installed and no override was configured.
pub fn resolve_client(
    os: ClientOs,
    override_path: Option<&str>,
    probe: &dyn VncProbe,
) -> Result<Option<NativeVncClient>, VncError> {
    match override_path.map(str::trim).filter(|p| !p.is_empty()) {
        Some(path) => client_from_override(path, probe).map(Some),
        None => Ok(discover(os, probe)),
    }
}

/// A validated host: DNS name / IPv4 address, or bare IPv6 address.
#[derive(Debug, Clone, PartialEq, Eq)]
enum ValidatedHost {
    Name(String),
    V6(String),
}

impl ValidatedHost {
    fn bare(&self) -> &str {
        match self {
            Self::Name(name) => name,
            Self::V6(addr) => addr,
        }
    }

    fn bracketed(&self) -> String {
        match self {
            Self::Name(name) => name.clone(),
            Self::V6(addr) => format!("[{addr}]"),
        }
    }
}

fn parse_host(value: &str) -> Result<ValidatedHost, VncError> {
    if value.is_empty() {
        return Err(invalid_field("host", "empty"));
    }
    if value.chars().any(is_control) {
        return Err(invalid_field("host", "control"));
    }
    let bare = value
        .strip_prefix('[')
        .and_then(|v| v.strip_suffix(']'))
        .unwrap_or(value);
    if bare.contains(':') {
        return bare
            .parse::<Ipv6Addr>()
            .map(|_| ValidatedHost::V6(bare.to_string()))
            .map_err(|_| invalid_field("host", "invalid"));
    }
    let allowed = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_');
    if bare.len() > MAX_HOST
        || bare != value
        || bare.starts_with(['-', '.'])
        || !bare.chars().all(allowed)
    {
        return Err(invalid_field("host", "invalid"));
    }
    Ok(ValidatedHost::Name(bare.to_string()))
}

/// A VNC target whose every field has been validated against option injection and control chars.
#[derive(Debug, Clone)]
pub struct ValidatedVncTarget {
    host: ValidatedHost,
    pub port: u16,
    pub username: Option<String>,
    pub security: VncSecurity,
    pub shared_session: bool,
    pub view_only: bool,
}

impl ValidatedVncTarget {
    pub fn validate(target: &VncTarget) -> Result<Self, VncError> {
        let host = parse_host(&target.host)?;
        if target.port == 0 {
            return Err(invalid_field("port", "range"));
        }
        let username = match target.username.as_deref().filter(|u| !u.is_empty()) {
            None => None,
            Some(user) => {
                if user.chars().any(is_control) {
                    return Err(invalid_field("username", "control"));
                }
                if user.starts_with('-') {
                    return Err(invalid_field("username", "leadingDash"));
                }
                if user.chars().count() > MAX_TEXT {
                    return Err(invalid_field("username", "tooLong"));
                }
                Some(user.to_string())
            }
        };
        Ok(Self {
            host,
            port: target.port,
            username,
            security: target.security,
            shared_session: target.shared_session,
            view_only: target.view_only,
        })
    }

    pub fn host(&self) -> &str {
        self.host.bare()
    }

    pub fn address(&self) -> String {
        format!("{}:{}", self.host.bracketed(), self.port)
    }
}

/// Builds the `-SecurityTypes` value for TigerVNC/TurboVNC per R5/R5b/R15.
///
/// - `SshTunnel`: `None` (SSH encrypts the leg; viewer connects to the local loopback forward).
/// - `Tls` / `Vencrypt`: encrypted types ONLY — NEVER `None` or `VncAuth`.
/// - `Auto`: encrypted types first; `VncAuth,None` appended ONLY when `peer_is_private` is true.
/// - `None`: encrypted types first, then `VncAuth,None`.
pub fn security_types_arg(security: VncSecurity, peer_is_private: bool) -> Option<&'static str> {
    match security {
        VncSecurity::SshTunnel => None,
        VncSecurity::Tls | VncSecurity::Vencrypt => Some(SECURITY_TYPES_ENCRYPTED_ONLY),
        VncSecurity::Auto => Some(if peer_is_private {
            SECURITY_TYPES_WITH_CLEARTEXT
        } else {
            SECURITY_TYPES_AUTO_PUBLIC
        }),
        VncSecurity::None => Some(SECURITY_TYPES_WITH_CLEARTEXT),
    }
}

/// Whether the credentials were handed over in child env or the native client will prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum VncCredentialUse {
    Passed,
    Prompt,
}

/// Request payload for `vnc_launch_native`.
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeVncLaunchRequest {
    pub target: VncTarget,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub password: Option<Password>,
    #[serde(default)]
    pub client_path: Option<String>,
    #[serde(default)]
    pub tunnel: Option<VncTunnel>,
}

/// Result payload of `vnc_launch_native`.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeVncLaunched {
    pub client: NativeVncClientInfo,
    pub credentials: VncCredentialUse,
}

/// Pure launch specification (program, argv, child env) constructed before spawning.
pub struct NativeVncLaunchPlan {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub env: Vec<(String, Zeroizing<String>)>,
    pub credentials: VncCredentialUse,
}

impl NativeVncLaunchPlan {
    fn build_command(&self) -> tokio::process::Command {
        let mut command = tokio::process::Command::new(&self.program);
        command.args(&self.args);
        // Defence in depth: strip ambient VNC credential env vars so non-TigerVNC viewers
        // never inherit credentials from the parent process environment.
        command.env_remove("VNC_PASSWORD");
        command.env_remove("VNC_USERNAME");
        for (key, value) in &self.env {
            command.env(key, value.as_str());
        }
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        command
    }
}

fn format_viewer_endpoint(host: &str, port: u16, double_colon_below_100: bool) -> String {
    let host_part = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    if double_colon_below_100 && port < 100 {
        format!("{host_part}::{port}")
    } else {
        format!("{host_part}:{port}")
    }
}

fn format_vnc_url(host: &str, port: u16) -> String {
    let host_part = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    format!("vnc://{host_part}:{port}")
}

/// Builds the pure [`NativeVncLaunchPlan`] for `client` and `target`.
///
/// Guarantees:
/// - `-passwd` and `-PasswordFile` are NEVER emitted.
/// - Passwords NEVER appear in `args`.
/// - `VNC_PASSWORD` (and `VNC_USERNAME`) are ONLY placed in `env` for [`VncClientKind::TigerVnc`].
/// - A viewer that cannot be given `-SecurityTypes` is refused with [`VncError::InsecurePeer`] for
///   `auto`, `tls` and `vencrypt` unless `peer_is_private`: it could fall back to clear text to a
///   public peer, which R5b forbids. `none` (the user's choice) and `ssh-tunnel` are allowed.
pub fn plan_launch(
    client: &NativeVncClient,
    target: &ValidatedVncTarget,
    endpoint_override: Option<(&str, u16)>,
    peer_is_private: bool,
    password: Option<Password>,
) -> Result<NativeVncLaunchPlan, VncError> {
    let (host, port) = match endpoint_override {
        Some((h, p)) => (h, p),
        None => (target.host(), target.port),
    };

    if !client.takes_security_types()
        && matches!(
            target.security,
            VncSecurity::Auto | VncSecurity::Tls | VncSecurity::Vencrypt
        )
        && !peer_is_private
    {
        return Err(VncError::InsecurePeer);
    }

    let mut env = Vec::new();
    let mut credentials = VncCredentialUse::Prompt;

    if client.takes_password() {
        if let Some(pw) = password.filter(|p| !p.expose().is_empty()) {
            let exposed = pw.expose();
            if exposed.chars().any(is_control) {
                return Err(invalid_field("password", "control"));
            }
            env.push((
                "VNC_PASSWORD".to_string(),
                Zeroizing::new(exposed.to_string()),
            ));
            credentials = VncCredentialUse::Passed;
        }
        if let Some(ref user) = target.username {
            env.push(("VNC_USERNAME".to_string(), Zeroizing::new(user.clone())));
        }
    }

    let (program, args) = match (&client.launcher, client.kind) {
        (VncLauncher::OpenUrl, _) => (
            PathBuf::from("/usr/bin/open"),
            vec![OsString::from(format_vnc_url(host, port))],
        ),
        (VncLauncher::Program(path), VncClientKind::TigerVnc | VncClientKind::TurboVnc) => {
            let mut args = Vec::new();
            if let Some(types) = security_types_arg(target.security, peer_is_private) {
                args.push(OsString::from("-SecurityTypes"));
                args.push(OsString::from(types));
            }
            if target.view_only {
                args.push(OsString::from("-ViewOnly"));
            }
            if target.shared_session {
                args.push(OsString::from("-Shared"));
            }
            args.push(OsString::from(format_viewer_endpoint(host, port, true)));
            (path.clone(), args)
        }
        (VncLauncher::Program(path), VncClientKind::Remmina) => (
            path.clone(),
            vec![
                OsString::from("-c"),
                OsString::from(format_vnc_url(host, port)),
            ],
        ),
        (VncLauncher::Program(path), VncClientKind::RealVnc | VncClientKind::Generic) => (
            path.clone(),
            vec![OsString::from(format_viewer_endpoint(host, port, false))],
        ),
        (VncLauncher::Program(path), VncClientKind::ScreenSharing) => (
            path.clone(),
            vec![OsString::from(format_vnc_url(host, port))],
        ),
    };

    Ok(NativeVncLaunchPlan {
        program,
        args,
        env,
        credentials,
    })
}

/// Checks whether `host` resolves exclusively to R5b private addresses. Fails closed (`false`) on
/// DNS failure or if any resolved IP is public.
async fn is_private_host(host: &str, port: u16) -> bool {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return rfb::is_private_peer(ip);
    }
    let Ok(Ok(addrs)) =
        tokio::time::timeout(RESOLVE_TIMEOUT, tokio::net::lookup_host((host, port))).await
    else {
        return false;
    };
    let mut saw_any = false;
    for addr in addrs {
        saw_any = true;
        if !rfb::is_private_peer(addr.ip()) {
            return false;
        }
    }
    saw_any
}

/// Retrieves the password for launch: typed password wins over keyring, and keyring is only read
/// when `client.takes_password()` is true (TigerVNC).
async fn resolve_launch_password(
    client: &NativeVncClient,
    raw_target: &VncTarget,
    typed: Option<Password>,
    session_id: Option<&str>,
    secrets: Option<&SharedSecrets>,
) -> Option<Password> {
    if !client.takes_password() {
        return None;
    }
    if let Some(pw) = typed.filter(|p| !p.expose().is_empty()) {
        return Some(pw);
    }
    let (Some(secrets), Some(id)) = (secrets, session_id) else {
        return None;
    };
    let endpoint = raw_target.password_endpoint();
    let id = id.to_string();
    let stored = secrets::run(secrets, move |s| s.get(&id))
        .await
        .ok()
        .flatten()
        .map(Zeroizing::new)?;
    secrets::saved_password_for(&stored, &endpoint).map(Password::from)
}

/// Maps an [`SshError`] into a typed, code-only [`VncError`] (mirroring `vnc::tunnel`).
fn ssh_failure(err: SshError) -> VncError {
    match err {
        SshError::Hop { hop, error, .. } => ssh_with_hop(*error, Some(hop)),
        other => ssh_with_hop(other, None),
    }
}

fn ssh_with_hop(err: SshError, hop: Option<usize>) -> VncError {
    match err {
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
        SshError::SecretMissing => VncError::SshTunnel {
            reason: "secretMissing".to_string(),
            hop,
        },
        SshError::PasswordCommand { .. } => VncError::SshTunnel {
            reason: "passwordCommand".to_string(),
            hop,
        },
        SshError::Connection { message } => {
            let code = if message.contains("timed out") {
                "timeout"
            } else if message.contains("jump hosts") {
                "jumps"
            } else if message.contains("proxy command") {
                "proxy"
            } else if message.contains("cannot reach") {
                "unreachable"
            } else {
                "failed"
            };
            VncError::SshTunnel {
                reason: code.to_string(),
                hop,
            }
        }
        SshError::Hop {
            hop: inner, error, ..
        } => ssh_with_hop(*error, Some(inner)),
        SshError::UnknownSession { .. } => VncError::SshTunnel {
            reason: "failed".to_string(),
            hop,
        },
    }
}

/// Active local loopback TCP forward over an SSH connection, tied to a native viewer's lifetime.
///
/// While the viewer process runs, the forward stays open. For a launcher that hands off and exits
/// ([`NativeVncClient::may_hand_off`]), [`LocalSshForward::release_and_wait`] then keeps it open
/// while it has a connection: it closes when the last one ends, or after `idle` when none was ever
/// accepted. Otherwise [`LocalSshForward::shutdown`] closes it when the viewer exits.
struct LocalSshForward {
    local_port: u16,
    stop: Option<oneshot::Sender<()>>,
    release: Option<oneshot::Sender<()>>,
    done: Option<tokio::task::JoinHandle<()>>,
}

impl LocalSshForward {
    async fn start(
        ssh: &VncTunnel,
        secrets: Option<&SharedSecrets>,
        known_hosts: &Path,
        dest_host: String,
        dest_port: u16,
        idle: Duration,
    ) -> Result<Self, VncError> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|_| VncError::SshTunnel {
                reason: "failed".to_string(),
                hop: None,
            })?;
        let local_port = listener
            .local_addr()
            .map_err(|_| VncError::SshTunnel {
                reason: "failed".to_string(),
                hop: None,
            })?
            .port();

        let no_store: SharedSecrets = Arc::new(NoStore);
        let chain = connect_proxied(
            ssh.target.target.clone(),
            ssh.target.proxy_command.clone(),
            ssh.trusted_fingerprint.clone(),
            ssh.storage.clone(),
            ConnectContext {
                known_hosts,
                agent_socket: None,
                secrets: secrets.unwrap_or(&no_store),
                storage_timeout: STORAGE_TIMEOUT,
                keepalive_interval: KEEPALIVE,
            },
            None,
        )
        .await
        .map_err(ssh_failure)?;

        let Chain {
            connection,
            jumps,
            warnings,
        } = chain;
        if !warnings.is_empty() {
            crate::diaglog::warn(&format!(
                "vnc: native tunnel SSH session reported {} keyring warning(s)",
                warnings.len()
            ));
        }

        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        let (release_tx, mut release_rx) = oneshot::channel::<()>();
        let connection = Arc::new(connection);
        let done = tokio::spawn(async move {
            let mut connections = JoinSet::new();
            let mut released = false;
            let mut accepted_any = false;
            let mut idle_deadline: Option<tokio::time::Instant> = None;
            loop {
                if released && accepted_any && connections.is_empty() {
                    break;
                }
                let idle_expired = async {
                    match idle_deadline {
                        Some(deadline) => tokio::time::sleep_until(deadline).await,
                        None => std::future::pending().await,
                    }
                };
                tokio::select! {
                    biased;
                    _ = &mut stop_rx => break,
                    _ = &mut release_rx, if !released => {
                        released = true;
                        if !accepted_any {
                            idle_deadline = tokio::time::Instant::now().checked_add(idle);
                        }
                    }
                    () = idle_expired => break,
                    accepted = listener.accept() => {
                        let Ok((tcp, peer)) = accepted else {
                            tokio::time::sleep(Duration::from_millis(50)).await;
                            continue;
                        };
                        accepted_any = true;
                        idle_deadline = None;
                        let conn = Arc::clone(&connection);
                        let host = dest_host.clone();
                        connections.spawn(async move {
                            let _ = forward_one(conn, tcp, peer, host, dest_port).await;
                        });
                    }
                    Some(_) = connections.join_next(), if !connections.is_empty() => {}
                }
            }
            drop(listener);
            connections.abort_all();
            while connections.join_next().await.is_some() {}
            let polite = async {
                let _ = connection
                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                    .await;
                disconnect_jumps(&jumps).await;
            };
            let _ = tokio::time::timeout(STOP_TIMEOUT, polite).await;
        });

        Ok(Self {
            local_port,
            stop: Some(stop_tx),
            release: Some(release_tx),
            done: Some(done),
        })
    }

    /// The launcher process exited after handing off: the forward now lives by its connections
    /// (closing after the last one, or after the idle timeout when none came). Waits until it closed.
    async fn release_and_wait(mut self) {
        if let Some(release) = self.release.take() {
            let _ = release.send(());
        }
        if let Some(done) = self.done.take() {
            let _ = done.await;
        }
    }

    async fn shutdown(mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        if let Some(done) = self.done.take() {
            let _ = done.await;
        }
    }
}

impl Drop for LocalSshForward {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
    }
}

async fn forward_one(
    connection: Arc<Connection>,
    mut tcp: TcpStream,
    peer: std::net::SocketAddr,
    dest_host: String,
    dest_port: u16,
) -> Result<(), russh::Error> {
    let channel = connection
        .channel_open_direct_tcpip(
            dest_host,
            u32::from(dest_port),
            peer.ip().to_string(),
            u32::from(peer.port()),
        )
        .await?;
    let mut stream = channel.into_stream();
    let _ = tokio::io::copy_bidirectional(&mut stream, &mut tcp).await;
    Ok(())
}

fn is_text_busy(err: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        err.raw_os_error() == Some(libc::ETXTBSY)
    }
    #[cfg(not(unix))]
    {
        let _ = err;
        false
    }
}

async fn spawn_retrying(
    command: &mut tokio::process::Command,
) -> std::io::Result<tokio::process::Child> {
    let mut attempt = 0;
    loop {
        match command.spawn() {
            Err(err) if is_text_busy(&err) && attempt < SPAWN_RETRIES => {
                attempt += 1;
                tokio::time::sleep(SPAWN_RETRY_DELAY).await;
            }
            result => return result,
        }
    }
}

/// Supervises the spawned native viewer: reports early non-zero exits via `diaglog` (code-only)
/// and `on_early_exit`, and ends any local SSH forward. A viewer that runs for its session
/// (TigerVNC, TurboVNC) closes the forward when it exits; a launcher that may have handed off
/// (`hand_off`) and exited successfully leaves the forward to its connections (R15).
async fn supervise_child(
    mut child: tokio::process::Child,
    forward: Option<LocalSshForward>,
    hand_off: bool,
    label: String,
    on_early_exit: Option<OnEarlyExit>,
) {
    let started = Instant::now();
    let status = child.wait().await.ok();
    let succeeded = status.is_some_and(|s| s.success());
    let forward_task = forward.map(|forward| {
        tokio::spawn(async move {
            if hand_off && succeeded {
                forward.release_and_wait().await;
            } else {
                forward.shutdown().await;
            }
        })
    });
    report_exit(status, started, &label, on_early_exit);
    if let Some(task) = forward_task {
        let _ = task.await;
    }
}

fn report_exit(
    status: Option<std::process::ExitStatus>,
    started: Instant,
    label: &str,
    on_early_exit: Option<OnEarlyExit>,
) {
    let Some(status) = status else {
        return;
    };
    let elapsed = started.elapsed();
    if let Some(exit) = early_exit(label, status, elapsed) {
        let how = match exit.code {
            Some(code) => format!("exit code {code}"),
            None => exit
                .signal
                .as_deref()
                .map(|s| format!("signal {s}"))
                .unwrap_or_else(|| "signal".to_string()),
        };
        crate::diaglog::error(&format!(
            "vnc: native client {label} exited after {:.1} s with {how}",
            exit.seconds
        ));
        if let Some(notify) = on_early_exit {
            notify(exit);
        }
    }
}

/// Launches the native VNC viewer for `target`, starting an ephemeral loopback SSH forward when
/// `target.security == VncSecurity::SshTunnel` and cleaning it up when the viewer is done with it.
#[allow(clippy::too_many_arguments)]
pub async fn launch_native(
    client: &NativeVncClient,
    target: &ValidatedVncTarget,
    raw_target: &VncTarget,
    password: Option<Password>,
    session_id: Option<&str>,
    secrets: Option<&SharedSecrets>,
    tunnel: Option<&VncTunnel>,
    ssh_known_hosts: &Path,
    on_early_exit: Option<OnEarlyExit>,
) -> Result<NativeVncLaunched, VncError> {
    launch_native_with_idle_timeout(
        client,
        target,
        raw_target,
        password,
        session_id,
        secrets,
        tunnel,
        ssh_known_hosts,
        on_early_exit,
        HANDOFF_IDLE_TIMEOUT,
    )
    .await
}

/// [`launch_native`] with the hand-off forward's idle timeout injectable (tests use a short one).
#[allow(clippy::too_many_arguments)]
pub async fn launch_native_with_idle_timeout(
    client: &NativeVncClient,
    target: &ValidatedVncTarget,
    raw_target: &VncTarget,
    password: Option<Password>,
    session_id: Option<&str>,
    secrets: Option<&SharedSecrets>,
    tunnel: Option<&VncTunnel>,
    ssh_known_hosts: &Path,
    on_early_exit: Option<OnEarlyExit>,
    handoff_idle: Duration,
) -> Result<NativeVncLaunched, VncError> {
    // R5b: judged before any SSH connection or process starts. TigerVNC/TurboVNC need it only for
    // `auto`; a viewer without `-SecurityTypes` needs it for every encrypted choice.
    let needs_peer = match target.security {
        VncSecurity::Auto => true,
        VncSecurity::Tls | VncSecurity::Vencrypt => !client.takes_security_types(),
        VncSecurity::None | VncSecurity::SshTunnel => false,
    };
    let peer_is_private = if needs_peer {
        is_private_host(target.host(), target.port).await
    } else {
        false
    };
    if needs_peer && !peer_is_private && !client.takes_security_types() {
        return Err(VncError::InsecurePeer);
    }

    let forward = if target.security == VncSecurity::SshTunnel {
        let ssh = tunnel.ok_or_else(|| invalid_field("tunnelVia", "missing"))?;
        Some(
            LocalSshForward::start(
                ssh,
                secrets,
                ssh_known_hosts,
                target.host().to_string(),
                target.port,
                handoff_idle,
            )
            .await?,
        )
    } else {
        None
    };

    let resolved_password =
        resolve_launch_password(client, raw_target, password, session_id, secrets).await;

    let endpoint_override = forward.as_ref().map(|f| ("127.0.0.1", f.local_port));
    let plan = match plan_launch(
        client,
        target,
        endpoint_override,
        peer_is_private,
        resolved_password,
    ) {
        Ok(plan) => plan,
        Err(err) => {
            if let Some(forward) = forward {
                forward.shutdown().await;
            }
            return Err(err);
        }
    };

    let mut command = plan.build_command();
    let child = match spawn_retrying(&mut command).await {
        Ok(child) => child,
        Err(_) => {
            if let Some(forward) = forward {
                forward.shutdown().await;
            }
            return Err(VncError::Connection {
                reason: "launch".to_string(),
            });
        }
    };

    let label = client.label.clone();
    tokio::spawn(supervise_child(
        child,
        forward,
        client.may_hand_off(),
        label,
        on_early_exit,
    ));

    Ok(NativeVncLaunched {
        client: client.info(),
        credentials: plan.credentials,
    })
}
