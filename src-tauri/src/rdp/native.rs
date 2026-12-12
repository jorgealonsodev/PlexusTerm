//! Opening an RDP session in the system's own client (R15–R17).
//!
//! The pieces are pure where they can be, so they are tested on any OS: discovery goes through
//! a [`Probe`], the `.rdp` text and the client's argv are built from a validated
//! [`Connection`], and only [`launch`] touches the filesystem and starts a process.
//!
//! Passwords never reach a file or an argument: FreeRDP and Thincast read theirs from stdin
//! (`/from-stdin:force`), `mstsc` gets a session-only Windows credential that is deleted again,
//! and every other client prompts for it itself. FreeRDP clients known to have a credential
//! dialog of their own (Thincast, `sdl-freerdp`, `wfreerdp`, MacFreeRDP; see
//! [`NativeClient::prompts_for_credentials`]) also start without one and ask.
//!
//! FreeRDP trusts a server's certificate the first time and refuses it if it later changes
//! (`/cert:tofu` on 3.x, `/cert-tofu` on 2.x): the question it would ask reads the closed
//! stdin, so a changed certificate is never accepted.
//!
//! Trusting the first certificate is only safe if the password cannot be sent before the
//! server has proven it knows it: unless the session allows it (`allowNonNla`), FreeRDP is
//! restricted to NLA (`/sec:nla`, the same spelling in 2.x and 3.x), so a first-connection
//! attacker who answers "TLS only" makes FreeRDP abort the negotiation instead of sending the
//! password inside TLS. With `allowNonNla` TLS without NLA is allowed too, never standard RDP
//! security (PRD §9): FreeRDP 2 gets `-sec-rdp`, FreeRDP 3 `/sec:rdp:off` (3.x has no
//! `-sec-rdp`; 2.11.5 rejects `/sec:rdp:off` as an unknown security option, so it is never
//! sent to a 2.x), and a FreeRDP whose version is unknown stays on `/sec:nla`. There is exactly
//! one security option in every case.
//! `mstsc` has no `.rdp` key that requires NLA (servers enforce it): its file enables CredSSP
//! (`enablecredsspsupport:i:1`), so NLA is used whenever the server offers it, and sets
//! `authentication level:i:2`, so `mstsc` warns and waits for the user before it goes on with a
//! server whose identity it cannot verify, which a downgraded first connection is.
//!
//! A gateway is signed in to with the session's credentials when it has no gateway user, or
//! the session's own user (same domain): FreeRDP is given no gateway user and reuses them. A
//! different gateway user needs its own password, which FreeRDP cannot ask for, so such a
//! launch is refused ([`NativeError::GatewayPasswordRequired`]); the session's password is
//! never handed to another account.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use zeroize::Zeroizing;

use crate::secrets::{self, SharedSecrets};

/// How long a `.rdp` file (and a Windows credential) outlives the launch when the client is
/// still running: the client has read them by then.
pub const CLEANUP_AFTER: Duration = Duration::from_secs(60);

/// Prefix and suffix of every connection file PlexusTerm writes.
const FILE_PREFIX: &str = "plexusterm-";
const FILE_SUFFIX: &str = ".rdp";
/// Random characters in a connection file's name.
const FILE_RANDOM_CHARS: usize = 16;

/// The longest host, user, domain or gateway accepted.
const MAX_TEXT: usize = 256;
/// The longest DNS name.
const MAX_HOST: usize = 253;
/// The remote desktop's smallest and largest side (R8).
const MIN_SIDE: i64 = 200;
const MAX_SIDE: i64 = 8192;
/// The remote scales offered, in percent (R1).
const SCALES: [i64; 5] = [100, 125, 150, 175, 200];
const DEFAULT_PORT: i64 = 3389;

/// Every key a `.rdp` file may contain, in the order they are written. Passwords
/// (`password 51:b:`, `gatewaypassword`) are never among them.
pub const RDP_KEYS: &[&str] = &[
    "full address",
    "username",
    "domain",
    "administrative session",
    "screen mode id",
    "dynamic resolution",
    "desktopwidth",
    "desktopheight",
    "desktopscalefactor",
    "connection type",
    "networkautodetect",
    "redirectclipboard",
    "audiomode",
    "gatewayhostname",
    "gatewayusagemethod",
    "gatewayprofileusagemethod",
    "gatewayusername",
    "enablecredsspsupport",
    "authentication level",
    "prompt for credentials",
    "redirectdrives",
    "redirectprinters",
    "redirectsmartcards",
    "redirectcomports",
    "redirectposdevices",
    "drivestoredirect",
    "devicestoredirect",
    "usbdevicestoredirect",
    "camerastoredirect",
];

#[derive(Debug, thiserror::Error, serde::Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum NativeError {
    /// A session field the client cannot be given safely; `field` uses the session's names.
    #[error("The {field} is not valid: {reason}.")]
    InvalidField {
        field: &'static str,
        reason: &'static str,
    },
    #[error(
        "No RDP client found. Install FreeRDP 3 (xfreerdp3) or set a client in Settings → Connections."
    )]
    NoClient,
    /// The client set in Settings → Connections is not an existing absolute path.
    #[error("The RDP client {path} was not found.")]
    ClientNotFound { path: String },
    #[error("The connection file could not be written: {message}")]
    File { message: String },
    #[error("The RDP client could not be started: {message}")]
    Launch { message: String },
    #[error("The password could not be handed to Remote Desktop Connection: {message}")]
    Credential { message: String },
    /// FreeRDP clients not known to have a dialog of their own (`xfreerdp`, `wlfreerdp`, the
    /// Flatpak, any other build; see [`NativeClient::prompts_for_credentials`]) only have a
    /// terminal prompt, and their stdin is a closed pipe: without a password the launch is
    /// refused, not started.
    #[error("FreeRDP cannot ask for the password: type it, or save it for this session.")]
    PasswordRequired,
    /// Those clients cannot ask for a user name either.
    #[error("FreeRDP cannot ask for the user name: set one in the session.")]
    UsernameRequired,
    /// Those clients, with a gateway user other than the session's: the gateway would need its
    /// own password, which they cannot ask for (and the session's is never sent instead).
    #[error(
        "FreeRDP cannot ask for the gateway password: leave the gateway user empty to sign in to the gateway as the session's user, or use another RDP client."
    )]
    GatewayPasswordRequired,
}

/// FreeRDP's major version: the gateway options are spelled differently in 2.x and 3.x, and
/// each refuses the other's spelling. The certificate option also differs: 3.x dropped 2.x's
/// `/cert-tofu`, while 2.x before 2.11 does not know 3.x's `/cert:tofu` (2.11 takes both).
/// `/sec:nla` is the same in both; turning standard RDP security off is not (`-sec-rdp` on
/// 2.x, `/sec:rdp:off` on 3.x).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FreeRdpMajor {
    V2,
    V3,
    /// The version could not be told: 3.x options (the version PlexusTerm recommends; a 2.x
    /// either understands them or refuses to start), except that an `allowNonNla` session
    /// stays restricted to NLA, since 3.x's `/sec:rdp:off` would make a 2.x refuse to start.
    Unknown,
}

/// How long `--version` may take before the client's version counts as unknown.
pub const VERSION_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a check that got no answer (timed out, or the program could not be started) is
/// remembered. Short: long enough that a burst of launches ("Connect all") waits for a client
/// that does not answer `--version` once, not once per session; short enough that a slow
/// start (a cold disk, a busy machine) does not pin the fallback options for long. A definite
/// answer (a version, or output that ended without one) is kept until the client changes.
pub const FAILED_VERSION_TTL: Duration = Duration::from_secs(30);
/// The most `--version` output read.
const VERSION_OUTPUT_LIMIT: usize = 4096;

impl FreeRdpMajor {
    /// What the program's file name says: `xfreerdp3`, `sdl-freerdp3` and `wlfreerdp3` are
    /// 3.x. Other names (`xfreerdp` is 2.x or 3.x depending on the distribution) say nothing.
    pub fn from_program_name(path: &Path) -> Option<Self> {
        let name = path.file_name()?.to_str()?.to_lowercase();
        let stem = name.strip_suffix(".exe").unwrap_or(&name);
        (stem.contains("freerdp") && stem.ends_with('3')).then_some(Self::V3)
    }

    /// What `--version` printed: `This is FreeRDP version 3.5.1 (...)`. (Launches read the
    /// output as it arrives, through [`Self::from_version_text`].)
    #[cfg(test)]
    pub fn from_version_output(text: &str) -> Option<Self> {
        Self::from_version_text(text, true)
    }

    /// [`Self::from_version_output`] on output read so far: unless `ended`, the major version
    /// counts only once something follows its digits (`2` may still become `20`).
    fn from_version_text(text: &str, ended: bool) -> Option<Self> {
        let (_, rest) = text.split_once("FreeRDP version ")?;
        let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
        if !ended && digits.len() == rest.len() {
            return None;
        }
        match digits.parse::<u32>().ok()? {
            2 => Some(Self::V2),
            major if major >= 3 => Some(Self::V3),
            _ => None,
        }
    }
}

/// What a client's installation looks like now, so an upgrade is noticed: a program's
/// modification time, or the commit each Flatpak installation has deployed for the app.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Installed {
    Modified(Option<SystemTime>),
    Deployed(Vec<Option<PathBuf>>),
}

/// Detected versions, per program, its arguments (the Flatpak app) and installation.
type VersionKey = (PathBuf, Vec<String>, Installed);

/// A detection's result.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Detected {
    /// A definite answer: the version read, or [`FreeRdpMajor::Unknown`] when the output ended
    /// without one. Kept until the client changes.
    Major(FreeRdpMajor),
    /// No answer, at this instant: the check timed out or the program could not be started.
    Failed(Instant),
}

/// The version a cached detection gives at `now`: a definite one for good, a failed one
/// ([`FreeRdpMajor::Unknown`]) for [`FAILED_VERSION_TTL`]; `None` when the client must be asked.
pub fn cached_major(entry: Option<Detected>, now: Instant) -> Option<FreeRdpMajor> {
    match entry? {
        Detected::Major(major) => Some(major),
        Detected::Failed(at) => (now.saturating_duration_since(at) < FAILED_VERSION_TTL)
            .then_some(FreeRdpMajor::Unknown),
    }
}

fn version_cache() -> &'static Mutex<HashMap<VersionKey, Detected>> {
    static CACHE: OnceLock<Mutex<HashMap<VersionKey, Detected>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// The commit each of `roots` (Flatpak installations) has deployed for `app`, read from its
/// `current/active` link without running `flatpak`; `None` where it is not installed.
fn flatpak_deployments(app: &str, roots: &[PathBuf]) -> Vec<Option<PathBuf>> {
    roots
        .iter()
        .map(|root| std::fs::read_link(root.join("app").join(app).join("current/active")).ok())
        .collect()
}

/// The FreeRDP (or Thincast) major version `launcher` runs: from the program's name when it
/// says, else from its `--version` output (at most `timeout`), cached per installation (see
/// [`cached_major`]). When it cannot be told, [`FreeRdpMajor::Unknown`]: 3.x options, and a
/// 2.x given them either understands them (2.11 takes `/cert:tofu`) or refuses to start,
/// never connecting with weaker checks.
pub async fn freerdp_major(launcher: &Launcher, timeout: Duration) -> FreeRdpMajor {
    freerdp_major_with(launcher, timeout, &flatpak_roots()).await
}

/// [`freerdp_major`] with the Flatpak installations a Flatpak client's deployment is read from.
pub async fn freerdp_major_with(
    launcher: &Launcher,
    timeout: Duration,
    flatpak_roots: &[PathBuf],
) -> FreeRdpMajor {
    let (program, mut args, installed) = match launcher {
        Launcher::Program(path) => {
            if let Some(major) = FreeRdpMajor::from_program_name(path) {
                return major;
            }
            let modified = std::fs::metadata(path).and_then(|m| m.modified()).ok();
            (path.clone(), Vec::new(), Installed::Modified(modified))
        }
        Launcher::Flatpak { flatpak, app } => (
            flatpak.clone(),
            vec!["run".to_string(), app.clone()],
            Installed::Deployed(flatpak_deployments(app, flatpak_roots)),
        ),
        Launcher::Open { .. } => return FreeRdpMajor::V3,
    };
    let key = (program.clone(), args.clone(), installed);
    let cached = version_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&key)
        .copied();
    if let Some(major) = cached_major(cached, Instant::now()) {
        return major;
    }
    args.push("--version".into());
    let detected = match detect_major(&program, &args, timeout).await {
        Some(major) => Detected::Major(major.unwrap_or(FreeRdpMajor::Unknown)),
        None => Detected::Failed(Instant::now()),
    };
    if !matches!(
        detected,
        Detected::Major(FreeRdpMajor::V2 | FreeRdpMajor::V3)
    ) {
        let how = match detected {
            Detected::Failed(_) => format!(
                "it did not answer (asked again after {} s)",
                FAILED_VERSION_TTL.as_secs()
            ),
            Detected::Major(_) => "its output names none".to_string(),
        };
        crate::diaglog::warn(&format!(
            "rdp: the FreeRDP version of {} is unknown, {how}; using FreeRDP 3 options",
            program.display(),
        ));
    }
    version_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, detected);
    match detected {
        Detected::Major(major) => major,
        Detected::Failed(_) => FreeRdpMajor::Unknown,
    }
}

/// The major version `program args` prints within `timeout`, taken as soon as it is complete
/// (a client that keeps its output open is not waited for); at most
/// [`VERSION_OUTPUT_LIMIT`] bytes are read. The process is killed if it is still running.
/// `Some(None)` is a definite "no version" (the output ended without one); `None` is no answer
/// (the program could not be started, its output could not be read, or `timeout` passed).
async fn detect_major(
    program: &Path,
    args: &[String],
    timeout: Duration,
) -> Option<Option<FreeRdpMajor>> {
    let mut command = tokio::process::Command::new(program);
    command
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let mut child = spawn_retrying(&mut command).await.ok()?;
    let mut stdout = child.stdout.take()?;
    let read = async {
        let mut text = Vec::new();
        let mut chunk = [0u8; 512];
        loop {
            let read = stdout.read(&mut chunk).await.ok()?;
            let room = VERSION_OUTPUT_LIMIT.saturating_sub(text.len());
            text.extend_from_slice(&chunk[..read.min(room)]);
            let ended = read == 0 || text.len() >= VERSION_OUTPUT_LIMIT;
            let major = FreeRdpMajor::from_version_text(&String::from_utf8_lossy(&text), ended);
            if major.is_some() || ended {
                return Some(major);
            }
        }
    };
    let major = tokio::time::timeout(timeout, read).await.ok().flatten();
    // Ends a program still running (kill_on_drop); one that exited is reaped by tokio.
    drop(child);
    major
}

/// How often, and how far apart, starting a program is retried while it is "busy".
const SPAWN_RETRIES: u32 = 20;
const SPAWN_RETRY_DELAY: Duration = Duration::from_millis(25);

/// Whether `exec` failed because the program is still open for writing somewhere (ETXTBSY):
/// a file just written whose descriptor a concurrently forked process still holds, or a
/// client being updated. It clears by itself.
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

/// Spawns `command`, retrying for a moment while its program is busy (nothing has run then).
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

fn invalid(field: &'static str, reason: &'static str) -> NativeError {
    NativeError::InvalidField { field, reason }
}

fn file_error(err: std::io::Error) -> NativeError {
    NativeError::File {
        message: err.to_string(),
    }
}

/// The operating system whose clients are looked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientOs {
    Windows,
    Linux,
    MacOs,
}

impl ClientOs {
    pub const CURRENT: Self = if cfg!(windows) {
        Self::Windows
    } else if cfg!(target_os = "macos") {
        Self::MacOs
    } else {
        Self::Linux
    };
}

/// Where discovery looks: the `PATH`, installed Flatpaks and macOS application folders.
pub trait Probe {
    /// The executable `name` on the `PATH`.
    fn program(&self, name: &str) -> Option<PathBuf>;
    /// Whether the Flatpak application `id` is installed.
    fn flatpak_app(&self, id: &str) -> bool;
    /// The macOS application bundle `<name>.app`.
    fn mac_app(&self, name: &str) -> Option<PathBuf>;
}

/// The real [`Probe`]: no process is run, only the filesystem is looked at.
pub struct SystemProbe {
    search_path: OsString,
    flatpak_roots: Vec<PathBuf>,
    mac_roots: Vec<PathBuf>,
}

impl SystemProbe {
    pub fn new(
        search_path: Option<OsString>,
        flatpak_roots: Vec<PathBuf>,
        mac_roots: Vec<PathBuf>,
    ) -> Self {
        Self {
            search_path: search_path.unwrap_or_default(),
            flatpak_roots,
            mac_roots,
        }
    }

    /// This machine's `PATH` (plus `%SystemRoot%\System32` on Windows), the user and system
    /// Flatpak installations ([`flatpak_roots`]) and the application folders.
    pub fn current() -> Self {
        let path = std::env::var_os("PATH").unwrap_or_default();
        #[cfg(windows)]
        let path = match std::env::var_os("SystemRoot") {
            Some(root) => {
                let mut dirs: Vec<PathBuf> = std::env::split_paths(&path).collect();
                dirs.push(PathBuf::from(root).join("System32"));
                std::env::join_paths(dirs).unwrap_or(path)
            }
            None => path,
        };
        let mut mac_roots = vec![PathBuf::from("/Applications")];
        if let Some(home) = crate::platform::home_dir() {
            mac_roots.push(home.join("Applications"));
        }
        Self::new(Some(path), flatpak_roots(), mac_roots)
    }
}

/// This machine's Flatpak installations: the user's, then the system's.
fn flatpak_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(home) = crate::platform::home_dir() {
        roots.push(home.join(".local/share/flatpak"));
    }
    roots.push(PathBuf::from("/var/lib/flatpak"));
    roots
}

impl Probe for SystemProbe {
    fn program(&self, name: &str) -> Option<PathBuf> {
        crate::platform::find_program(name, &self.search_path)
    }

    fn flatpak_app(&self, id: &str) -> bool {
        self.flatpak_roots
            .iter()
            .any(|root| root.join("app").join(id).is_dir())
    }

    fn mac_app(&self, name: &str) -> Option<PathBuf> {
        self.mac_roots
            .iter()
            .map(|root| root.join(format!("{name}.app")))
            .find(|bundle| bundle.is_dir())
    }
}

/// How a client is driven.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientKind {
    /// Windows' Remote Desktop Connection: a `.rdp` file and a Windows credential.
    Mstsc,
    /// FreeRDP or Thincast: command-line options, the password on stdin.
    FreeRdp,
    /// Remmina: a `.rdp` file; it asks for the password.
    Remmina,
    /// A macOS application opened with the `.rdp` file through `open`.
    MacApp,
    /// A client set in Settings that PlexusTerm does not know: given the `.rdp` file only.
    Generic,
}

/// How a client's process is started.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Launcher {
    Program(PathBuf),
    Flatpak { flatpak: PathBuf, app: String },
    Open { app: PathBuf },
}

#[derive(Debug, Clone)]
pub struct NativeClient {
    pub kind: ClientKind,
    /// The name the UI shows ("Opened in <label>").
    pub label: String,
    pub launcher: Launcher,
}

/// A client as the UI sees it.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeClientInfo {
    pub label: String,
    /// What is run: a program path, `flatpak run <id>` or an application bundle.
    pub path: String,
}

impl NativeClient {
    fn new(kind: ClientKind, label: &str, launcher: Launcher) -> Self {
        Self {
            kind,
            label: label.to_string(),
            launcher,
        }
    }

    pub fn info(&self) -> NativeClientInfo {
        let path = match &self.launcher {
            Launcher::Program(path) | Launcher::Open { app: path } => path.display().to_string(),
            Launcher::Flatpak { app, .. } => format!("flatpak run {app}"),
        };
        NativeClientInfo {
            label: self.label.clone(),
            path,
        }
    }

    /// Whether this client asks for missing credentials in a dialog of its own. Every client
    /// but FreeRDP does. Among FreeRDP builds, only an allow-list of program names known to
    /// have one: Thincast (`thincast*`), the SDL client (`sdl-freerdp*`), the Windows GUI
    /// client (`wfreerdp*`) and the macOS app (`MacFreeRDP*`). Any other name (`xfreerdp*`,
    /// `wlfreerdp*`, the Flatpak, a custom build) is taken to have only a terminal prompt,
    /// which its closed stdin cannot answer: failing closed, such a launch is refused instead.
    pub fn prompts_for_credentials(&self) -> bool {
        const WITH_DIALOG: [&str; 4] = ["thincast", "sdl-freerdp", "wfreerdp", "macfreerdp"];
        if self.kind != ClientKind::FreeRdp {
            return true;
        }
        let path = match &self.launcher {
            Launcher::Program(path) | Launcher::Open { app: path } => path,
            Launcher::Flatpak { .. } => return false,
        };
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        WITH_DIALOG.iter().any(|prefix| name.starts_with(prefix))
    }

    /// Whether this client can be handed a password on this OS (so a saved one is worth reading).
    pub fn takes_password(&self) -> bool {
        match self.kind {
            ClientKind::FreeRdp => true,
            ClientKind::Mstsc => cfg!(windows),
            ClientKind::Remmina | ClientKind::MacApp | ClientKind::Generic => false,
        }
    }
}

/// The first client found on `os`, in the R16 order.
pub fn discover(os: ClientOs, probe: &dyn Probe) -> Option<NativeClient> {
    match os {
        ClientOs::Windows => probe.program("mstsc.exe").map(|path| {
            NativeClient::new(
                ClientKind::Mstsc,
                "Remote Desktop Connection",
                Launcher::Program(path),
            )
        }),
        ClientOs::Linux => {
            let programs = [
                ("thincast-client", ClientKind::FreeRdp, "Thincast"),
                ("xfreerdp3", ClientKind::FreeRdp, "FreeRDP"),
                ("xfreerdp", ClientKind::FreeRdp, "FreeRDP"),
                ("remmina", ClientKind::Remmina, "Remmina"),
            ];
            for (name, kind, label) in programs {
                if let Some(path) = probe.program(name) {
                    return Some(NativeClient::new(kind, label, Launcher::Program(path)));
                }
            }
            let flatpak = probe.program("flatpak")?;
            let apps = [
                (
                    "com.freerdp.FreeRDP",
                    ClientKind::FreeRdp,
                    "FreeRDP (Flatpak)",
                ),
                (
                    "org.remmina.Remmina",
                    ClientKind::Remmina,
                    "Remmina (Flatpak)",
                ),
            ];
            apps.into_iter()
                .find(|(id, ..)| probe.flatpak_app(id))
                .map(|(id, kind, label)| {
                    let launcher = Launcher::Flatpak {
                        flatpak,
                        app: id.to_string(),
                    };
                    NativeClient::new(kind, label, launcher)
                })
        }
        ClientOs::MacOs => {
            // "Microsoft Remote Desktop" is Windows App's name before its 2024 rename.
            let apps = [
                ("Thincast Client", "Thincast"),
                ("Windows App", "Windows App"),
                ("Microsoft Remote Desktop", "Windows App"),
            ];
            apps.into_iter().find_map(|(name, label)| {
                probe
                    .mac_app(name)
                    .map(|app| NativeClient::new(ClientKind::MacApp, label, Launcher::Open { app }))
            })
        }
    }
}

/// The client at `path`, set in Settings → Connections; its kind comes from its file name.
fn client_from_path(os: ClientOs, path: &str) -> Result<NativeClient, NativeError> {
    let not_found = || NativeError::ClientNotFound {
        path: path.to_string(),
    };
    let candidate = PathBuf::from(path);
    if !candidate.is_absolute() {
        return Err(not_found());
    }
    let name = candidate
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    if os == ClientOs::MacOs && name.ends_with(".app") && candidate.is_dir() {
        let label = name.trim_end_matches(".app").to_string();
        return Ok(NativeClient {
            kind: ClientKind::MacApp,
            label,
            launcher: Launcher::Open { app: candidate },
        });
    }
    if !candidate.is_file() {
        return Err(not_found());
    }
    let lower = name.to_lowercase();
    let stem = lower.strip_suffix(".exe").unwrap_or(&lower);
    let (kind, label) = if stem == "mstsc" {
        (ClientKind::Mstsc, "Remote Desktop Connection")
    } else if stem.starts_with("thincast") {
        (ClientKind::FreeRdp, "Thincast")
    } else if stem.contains("freerdp") {
        (ClientKind::FreeRdp, "FreeRDP")
    } else if stem.contains("remmina") {
        (ClientKind::Remmina, "Remmina")
    } else {
        (ClientKind::Generic, name.as_str())
    };
    Ok(NativeClient::new(kind, label, Launcher::Program(candidate)))
}

/// The client set in Settings (when not blank), else the first one discovered.
pub fn resolve_client(
    os: ClientOs,
    override_path: Option<&str>,
    probe: &dyn Probe,
) -> Result<NativeClient, NativeError> {
    match override_path.map(str::trim).filter(|p| !p.is_empty()) {
        Some(path) => client_from_path(os, path),
        None => discover(os, probe).ok_or(NativeError::NoClient),
    }
}

/// `"fit"` or `{width, height}`, as the session stores it.
#[derive(Debug, serde::Deserialize)]
#[serde(untagged)]
enum ResolutionWire {
    Keyword(String),
    Size { width: i64, height: i64 },
}

/// An RDP session target as the frontend holds it (`RdpTarget`); unknown fields are ignored and
/// absent ones take their R1 defaults. Nothing here is trusted until [`NativeTarget::validate`].
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeTarget {
    host: String,
    port: Option<i64>,
    username: Option<String>,
    domain: Option<String>,
    admin_session: Option<bool>,
    resolution: Option<ResolutionWire>,
    scale: Option<i64>,
    performance: Option<String>,
    clipboard: Option<bool>,
    audio: Option<bool>,
    gateway: Option<String>,
    gateway_user: Option<String>,
    allow_non_nla: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Resolution {
    Fit,
    Size { width: u16, height: u16 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Performance {
    Auto,
    Lan,
    Broadband,
    Low,
}

impl Performance {
    /// The `.rdp` `connection type` value.
    fn connection_type(self) -> u8 {
        match self {
            Self::Auto => 7,
            Self::Lan => 6,
            Self::Broadband => 4,
            Self::Low => 2,
        }
    }

    /// FreeRDP's `/network:` value.
    fn freerdp(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Lan => "lan",
            Self::Broadband => "broadband-high",
            Self::Low => "broadband-low",
        }
    }
}

/// A validated host: a DNS name or IPv4 address, or an IPv6 address (kept without brackets).
#[derive(Debug, Clone)]
enum Host {
    Name(String),
    V6(String),
}

impl Host {
    /// The host as it goes before `:port`.
    fn display(&self) -> String {
        match self {
            Self::Name(name) => name.clone(),
            Self::V6(addr) => format!("[{addr}]"),
        }
    }

    /// The host without brackets: what a DNS lookup, the TLS server name and CredSSP take.
    fn bare(&self) -> &str {
        match self {
            Self::Name(name) => name,
            Self::V6(addr) => addr,
        }
    }
}

/// A target whose every field is safe to put in a `.rdp` line or an argv item.
#[derive(Debug, Clone)]
pub struct Connection {
    /// The host exactly as saved, for the saved-password endpoint.
    saved_host: String,
    host: Host,
    port: u16,
    username: Option<String>,
    domain: Option<String>,
    admin: bool,
    resolution: Resolution,
    scale: Option<u16>,
    performance: Performance,
    clipboard: bool,
    audio: bool,
    /// `host[:port]`, IPv6 in brackets.
    gateway: Option<String>,
    gateway_user: Option<String>,
    /// The session accepts TLS without NLA (off by default; see the module docs).
    allow_non_nla: bool,
}

impl Connection {
    /// `host:port` as the clients take it (IPv6 in brackets).
    pub fn address(&self) -> String {
        format!("{}:{}", self.host.display(), self.port)
    }

    /// The host without brackets: for DNS, TLS and the CredSSP user name.
    pub fn host(&self) -> &str {
        self.host.bare()
    }

    /// The port to dial.
    pub fn port(&self) -> u16 {
        self.port
    }

    /// The user name, when the session has one (NLA needs it).
    pub fn username(&self) -> Option<&str> {
        self.username.as_deref()
    }

    /// The domain, when the session has one.
    pub fn domain(&self) -> Option<&str> {
        self.domain.as_deref()
    }

    /// Whether TLS without NLA is allowed for this session (never standard RDP security).
    pub fn allow_non_nla(&self) -> bool {
        self.allow_non_nla
    }

    /// The remote desktop size to ask for: the fixed one, or a default until slices 8–9 size the
    /// pane (`fit` cannot be computed before the pane exists).
    pub fn desktop_size(&self) -> (u16, u16) {
        match self.resolution {
            Resolution::Size { width, height } => (width, height),
            Resolution::Fit => (1920, 1080),
        }
    }

    /// Whether the desktop follows the pane's size (`resolution: "fit"`, R8).
    pub fn fits_window(&self) -> bool {
        self.resolution == Resolution::Fit
    }

    /// Whether the session shares its clipboard with the remote desktop (R10): off, the CLIPRDR
    /// channel is never offered.
    pub fn clipboard(&self) -> bool {
        self.clipboard
    }

    /// The scale factor to ask for, 100 % when the session follows the screen.
    pub fn desktop_scale_factor(&self) -> u32 {
        u32::from(self.scale.unwrap_or(100))
    }

    /// The `connectionType` of the performance profile.
    pub fn connection_type(&self) -> u8 {
        self.performance.connection_type()
    }

    /// The gateway user to name, when it is not the session's own user: `DOMAIN\user`,
    /// `user@DOMAIN` or `user`, compared without case, with the same domain (none when the
    /// session has none). `None` means the gateway is signed in to with the session's
    /// credentials.
    fn other_gateway_user(&self) -> Option<&str> {
        let gateway_user = self.gateway_user.as_deref()?;
        let same = |a: &str, b: &str| a.to_lowercase() == b.to_lowercase();
        let same_domain = |d: Option<&str>| match (d, self.domain.as_deref()) {
            (None, None) => true,
            (Some(a), Some(b)) => same(a, b),
            _ => false,
        };
        let is_session_user = self.username.as_deref().is_some_and(|user| {
            let split = gateway_user
                .split_once('\\')
                .map(|(domain, name)| (name, Some(domain)))
                .or_else(|| {
                    gateway_user
                        .rsplit_once('@')
                        .map(|(name, domain)| (name, Some(domain)))
                });
            let whole = same(gateway_user, user) && same_domain(None);
            whole || split.is_some_and(|(name, domain)| same(name, user) && same_domain(domain))
        });
        (!is_session_user).then_some(gateway_user)
    }
}

/// Control characters, including the Unicode line and paragraph separators (the same set the
/// frontend's library sanitising rejects).
fn is_control(c: char) -> bool {
    c.is_control() || c == '\u{2028}' || c == '\u{2029}'
}

/// Optional text: absent or empty is `None`; control characters and overlong text are refused.
fn optional_text(
    field: &'static str,
    value: &Option<String>,
) -> Result<Option<String>, NativeError> {
    let Some(value) = value.as_deref().filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    if value.chars().any(is_control) {
        return Err(invalid(field, "it contains a control character"));
    }
    if value.chars().count() > MAX_TEXT {
        return Err(invalid(field, "it is too long"));
    }
    Ok(Some(value.to_string()))
}

/// A DNS name, IPv4 address or IPv6 address (bare or in brackets), never a port.
fn parse_host(field: &'static str, value: &str) -> Result<Host, NativeError> {
    if value.is_empty() {
        return Err(invalid(field, "it is empty"));
    }
    if value.chars().any(is_control) {
        return Err(invalid(field, "it contains a control character"));
    }
    let bare = value
        .strip_prefix('[')
        .and_then(|v| v.strip_suffix(']'))
        .unwrap_or(value);
    if bare.contains(':') {
        return bare
            .parse::<std::net::Ipv6Addr>()
            .map(|_| Host::V6(bare.to_string()))
            .map_err(|_| invalid(field, "it is not a host name or address"));
    }
    let allowed = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_');
    if bare.len() > MAX_HOST
        || bare != value
        || bare.starts_with(['-', '.'])
        || !bare.chars().all(allowed)
    {
        return Err(invalid(field, "it is not a host name or address"));
    }
    Ok(Host::Name(bare.to_string()))
}

fn parse_port(field: &'static str, port: i64) -> Result<u16, NativeError> {
    u16::try_from(port)
        .ok()
        .filter(|p| *p != 0)
        .ok_or_else(|| invalid(field, "the port must be between 1 and 65535"))
}

/// A gateway `host[:port]`, with IPv6 hosts in brackets. A bare IPv6 address is taken whole,
/// as the host field does (so `2001:db8::443` is an address, not a port).
fn parse_gateway(value: &str) -> Result<String, NativeError> {
    const FIELD: &str = "gateway";
    if value.chars().any(is_control) {
        return Err(invalid(FIELD, "it contains a control character"));
    }
    if value.parse::<std::net::Ipv6Addr>().is_ok() {
        return Ok(Host::V6(value.to_string()).display());
    }
    let (host, port) = if let Some(rest) = value.strip_prefix('[') {
        let (addr, after) = rest
            .split_once(']')
            .ok_or_else(|| invalid(FIELD, "it is not a host name or address"))?;
        let port = match after {
            "" => None,
            _ => Some(
                after
                    .strip_prefix(':')
                    .ok_or_else(|| invalid(FIELD, "it is not a host name or address"))?,
            ),
        };
        (format!("[{addr}]"), port)
    } else {
        match value.split_once(':') {
            Some((host, port)) => (host.to_string(), Some(port)),
            None => (value.to_string(), None),
        }
    };
    let host = parse_host(FIELD, &host)?;
    let Some(port) = port else {
        return Ok(host.display());
    };
    let port = port
        .parse::<i64>()
        .map_err(|_| invalid(FIELD, "the port must be between 1 and 65535"))?;
    Ok(format!("{}:{}", host.display(), parse_port(FIELD, port)?))
}

impl NativeTarget {
    /// The connection when every field is safe for a `.rdp` file and an argv item. Field names
    /// in errors are the session's (`host`, `gatewayUser`...).
    pub fn validate(&self) -> Result<Connection, NativeError> {
        let host = parse_host("host", &self.host)?;
        let port = parse_port("port", self.port.unwrap_or(DEFAULT_PORT))?;
        let username = optional_text("username", &self.username)?;
        if username.as_deref().is_some_and(|u| u.contains('\\')) {
            return Err(invalid("username", "the domain goes in the domain field"));
        }
        let domain = optional_text("domain", &self.domain)?;
        if domain.as_deref().is_some_and(|d| d.contains(['\\', '@'])) {
            return Err(invalid("domain", "it contains \\ or @"));
        }
        let resolution = match &self.resolution {
            None => Resolution::Fit,
            Some(ResolutionWire::Keyword(k)) if k == "fit" => Resolution::Fit,
            Some(ResolutionWire::Size { width, height }) => {
                let side = |v: i64| {
                    (MIN_SIDE..=MAX_SIDE)
                        .contains(&v)
                        .then(|| u16::try_from(v).ok())
                        .flatten()
                        .ok_or_else(|| {
                            invalid("resolution", "each side must be 200 to 8192 pixels")
                        })
                };
                Resolution::Size {
                    width: side(*width)?,
                    height: side(*height)?,
                }
            }
            Some(ResolutionWire::Keyword(_)) => {
                return Err(invalid("resolution", "it must be \"fit\" or a size"));
            }
        };
        let scale = match self.scale {
            None => None,
            Some(s) if SCALES.contains(&s) => u16::try_from(s).ok(),
            Some(_) => return Err(invalid("scale", "it must be 100, 125, 150, 175 or 200")),
        };
        let performance = match self.performance.as_deref() {
            None | Some("auto") => Performance::Auto,
            Some("lan") => Performance::Lan,
            Some("broadband") => Performance::Broadband,
            Some("low") => Performance::Low,
            Some(_) => {
                return Err(invalid(
                    "performance",
                    "it must be auto, lan, broadband or low",
                ));
            }
        };
        let gateway = match optional_text("gateway", &self.gateway)? {
            Some(gateway) => Some(parse_gateway(&gateway)?),
            None => None,
        };
        let gateway_user = optional_text("gatewayUser", &self.gateway_user)?;
        if gateway_user.as_deref().is_some_and(|u| u.contains(',')) {
            // FreeRDP separates `/gateway:` sub-options with commas.
            return Err(invalid("gatewayUser", "it contains a comma"));
        }
        Ok(Connection {
            saved_host: self.host.clone(),
            host,
            port,
            username,
            domain,
            admin: self.admin_session.unwrap_or(false),
            resolution,
            scale,
            performance,
            clipboard: self.clipboard.unwrap_or(true),
            audio: self.audio.unwrap_or(false),
            gateway,
            gateway_user,
            allow_non_nla: self.allow_non_nla.unwrap_or(false),
        })
    }
}

/// The keyring endpoint a saved RDP password is bound to (R18): `rdp:[domain\]user@host:port`,
/// with the host exactly as saved. `None` without a user name (no password can be saved then).
pub fn password_endpoint(conn: &Connection) -> Option<String> {
    let user = conn.username.as_deref()?;
    let domain = conn
        .domain
        .as_deref()
        .map(|d| format!("{d}\\"))
        .unwrap_or_default();
    Some(format!(
        "rdp:{domain}{user}@{}:{}",
        conn.saved_host, conn.port
    ))
}

/// The `.rdp` file for `conn`: only [`RDP_KEYS`], CRLF line ends, no password, and drive,
/// printer, smart-card, port, POS and USB redirection always off.
pub fn rdp_file(conn: &Connection) -> String {
    let flag = |on: bool| u8::from(on);
    let mut lines = vec![format!("full address:s:{}", conn.address())];
    if let Some(user) = &conn.username {
        lines.push(format!("username:s:{user}"));
    }
    if let Some(domain) = &conn.domain {
        lines.push(format!("domain:s:{domain}"));
    }
    lines.push(format!("administrative session:i:{}", flag(conn.admin)));
    lines.push("screen mode id:i:1".into());
    match conn.resolution {
        Resolution::Fit => lines.push("dynamic resolution:i:1".into()),
        Resolution::Size { width, height } => {
            lines.push("dynamic resolution:i:0".into());
            lines.push(format!("desktopwidth:i:{width}"));
            lines.push(format!("desktopheight:i:{height}"));
        }
    }
    if let Some(scale) = conn.scale {
        lines.push(format!("desktopscalefactor:i:{scale}"));
    }
    lines.push(format!(
        "connection type:i:{}",
        conn.performance.connection_type()
    ));
    lines.push(format!(
        "networkautodetect:i:{}",
        flag(conn.performance == Performance::Auto)
    ));
    lines.push(format!("redirectclipboard:i:{}", flag(conn.clipboard)));
    // 0 plays the remote sound here, 2 plays it nowhere.
    lines.push(format!("audiomode:i:{}", if conn.audio { 0 } else { 2 }));
    match &conn.gateway {
        Some(gateway) => {
            lines.push(format!("gatewayhostname:s:{gateway}"));
            lines.push("gatewayusagemethod:i:1".into());
            lines.push("gatewayprofileusagemethod:i:1".into());
            if let Some(user) = &conn.gateway_user {
                lines.push(format!("gatewayusername:s:{user}"));
            }
        }
        None => lines.push("gatewayusagemethod:i:0".into()),
    }
    lines.extend(
        [
            "enablecredsspsupport:i:1",
            // Warn (never silently connect) when the server cannot be authenticated.
            "authentication level:i:2",
            "prompt for credentials:i:0",
            "redirectdrives:i:0",
            "redirectprinters:i:0",
            "redirectsmartcards:i:0",
            "redirectcomports:i:0",
            "redirectposdevices:i:0",
            "drivestoredirect:s:",
            "devicestoredirect:s:",
            "usbdevicestoredirect:s:",
            "camerastoredirect:s:",
        ]
        .map(String::from),
    );
    // Defence in depth: a key that is not on the allow-list is never written.
    lines
        .iter()
        .filter(|line| allowed_line(line))
        .map(|line| format!("{line}\r\n"))
        .collect()
}

/// Whether `line`'s key is in [`RDP_KEYS`].
fn allowed_line(line: &str) -> bool {
    line.split_once(':')
        .is_some_and(|(key, _)| RDP_KEYS.contains(&key))
}

/// The file's bytes: UTF-16LE with a BOM for `mstsc` (as it writes them itself), UTF-8 for
/// every other client.
pub fn encode_rdp_file(text: &str, kind: ClientKind) -> Vec<u8> {
    match kind {
        ClientKind::Mstsc => [0xff, 0xfe]
            .into_iter()
            .chain(text.encode_utf16().flat_map(u16::to_le_bytes))
            .collect(),
        _ => text.as_bytes().to_vec(),
    }
}

/// A password, wiped from memory when dropped and never shown by `Debug`.
pub struct Password(Zeroizing<String>);

impl From<String> for Password {
    fn from(value: String) -> Self {
        Self(Zeroizing::new(value))
    }
}

impl Password {
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Password {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Password(***)")
    }
}

impl<'de> serde::Deserialize<'de> for Password {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        <String as serde::Deserialize>::deserialize(deserializer).map(Self::from)
    }
}

/// `rdp_launch_native`'s request: the session's target, and where its password comes from
/// (a typed one wins over the saved one of `sessionId`).
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeLaunchRequest {
    pub target: NativeTarget,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub password: Option<Password>,
    /// The client set in Settings → Connections; blank or absent means "discover".
    #[serde(default)]
    pub client_path: Option<String>,
}

/// The credential `mstsc` reads for `TERMSRV/<host>`.
#[cfg_attr(
    not(windows),
    allow(
        dead_code,
        reason = "read by the Windows credential writer (and tests)"
    )
)]
pub struct WindowsCredential {
    target: String,
    username: String,
    password: Password,
}

#[cfg_attr(
    not(windows),
    allow(
        dead_code,
        reason = "read by the Windows credential writer (and tests)"
    )
)]
impl WindowsCredential {
    pub fn target(&self) -> &str {
        &self.target
    }

    pub fn username(&self) -> &str {
        &self.username
    }

    pub fn password_utf16(&self) -> Zeroizing<Vec<u16>> {
        Zeroizing::new(self.password.expose().encode_utf16().collect())
    }
}

impl std::fmt::Debug for WindowsCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WindowsCredential")
            .field("target", &self.target)
            .field("username", &self.username)
            .finish_non_exhaustive()
    }
}

/// What starting a client takes: a program and separate argv items (no shell), and where its
/// password goes, if anywhere.
pub struct LaunchPlan {
    program: PathBuf,
    args: Vec<OsString>,
    stdin: Option<Zeroizing<Vec<u8>>>,
    credential: Option<WindowsCredential>,
    #[cfg(test)]
    needs_file: bool,
}

impl LaunchPlan {
    /// The command, without its stdio set up.
    pub fn command(&self) -> std::process::Command {
        let mut command = std::process::Command::new(&self.program);
        command.args(&self.args);
        command
    }

    /// The bytes written to the client's stdin, which is then closed.
    pub fn stdin(&self) -> Option<&[u8]> {
        self.stdin.as_ref().map(|bytes| bytes.as_slice())
    }

    pub fn windows_credential(&self) -> Option<&WindowsCredential> {
        self.credential.as_ref()
    }

    #[cfg(test)]
    pub fn needs_file(&self) -> bool {
        self.needs_file
    }

    #[cfg(test)]
    pub fn into_windows_credential(self) -> Option<WindowsCredential> {
        self.credential
    }

    #[cfg(test)]
    pub fn passes_password(&self) -> bool {
        self.stdin.is_some() || self.credential.is_some()
    }
}

/// Whether `kind` is started with a connection file (every client but FreeRDP).
fn needs_file(kind: ClientKind) -> bool {
    kind != ClientKind::FreeRdp
}

/// One argv item of a client: text, or the connection file (which Flatpak must forward).
enum Arg {
    Text(String),
    File,
}

/// FreeRDP / Thincast options. User values go only into `/v:`, `/u:`, `/d:` and the gateway's
/// host and user, all validated; `/p:` is never emitted.
///
/// The domain is always given, empty when the session has none: FreeRDP asks on stdin for
/// what it lacks (user name, domain, then password), so a missing `/d:` could make it read the
/// password as the domain. With `/u:` and `/d:` set, stdin is read only for the password (a
/// gateway password is never asked for, see [`freerdp_stdin`]). FreeRDP 2.11 and 3.x accept
/// an empty `/d:`. `/from-stdin:force` is given only with `from_stdin` (the password is
/// written there); without it, a client with its own dialog asks for what it lacks.
fn freerdp_args(conn: &Connection, major: FreeRdpMajor, from_stdin: bool) -> Vec<Arg> {
    let mut args = vec![format!("/v:{}", conn.address())];
    if let Some(user) = &conn.username {
        args.push(format!("/u:{user}"));
    }
    args.push(format!("/d:{}", conn.domain.as_deref().unwrap_or_default()));
    if from_stdin {
        args.push("/from-stdin:force".into());
    }
    // Trust on first use; a changed certificate is refused (its question reads closed stdin).
    // FreeRDP 2.11 accepts `/cert:tofu` too, but earlier 2.x releases only know the
    // deprecated `/cert-tofu`, so 2.x keeps it; 3.x dropped it.
    args.push(
        match major {
            FreeRdpMajor::V2 => "/cert-tofu",
            FreeRdpMajor::V3 | FreeRdpMajor::Unknown => "/cert:tofu",
        }
        .into(),
    );
    // Exactly one security option. NLA only: a server (or an attacker on the first connection)
    // that answers with TLS or standard RDP security is refused before any password is sent.
    // With `allowNonNla`, TLS without NLA too, never standard RDP security.
    args.push(
        match (conn.allow_non_nla, major) {
            (false, _) | (true, FreeRdpMajor::Unknown) => "/sec:nla",
            (true, FreeRdpMajor::V2) => "-sec-rdp",
            (true, FreeRdpMajor::V3) => "/sec:rdp:off",
        }
        .into(),
    );
    if conn.admin {
        args.push("/admin".into());
    }
    args.push(match conn.resolution {
        Resolution::Fit => "/dynamic-resolution".into(),
        Resolution::Size { width, height } => format!("/size:{width}x{height}"),
    });
    if let Some(scale) = conn.scale {
        args.push(format!("/scale-desktop:{scale}"));
    }
    args.push(format!("/network:{}", conn.performance.freerdp()));
    args.push(
        if conn.clipboard {
            "+clipboard"
        } else {
            "-clipboard"
        }
        .into(),
    );
    args.push(
        if conn.audio {
            "/sound"
        } else {
            "/audio-mode:2"
        }
        .into(),
    );
    if let Some(gateway) = &conn.gateway {
        // Without a gateway user FreeRDP signs in to the gateway with the session's
        // credentials, so the session's own user is not named.
        let user = conn.other_gateway_user();
        match major {
            // 2.x has no `/gateway:`; its `/g:` and `/gu:` are gone from 3.x.
            FreeRdpMajor::V2 => {
                args.push(format!("/g:{gateway}"));
                if let Some(user) = user {
                    args.push(format!("/gu:{user}"));
                }
            }
            FreeRdpMajor::V3 | FreeRdpMajor::Unknown => {
                let user = user.map(|u| format!(",u:{u}")).unwrap_or_default();
                args.push(format!("/gateway:g:{gateway}{user}"));
            }
        }
    }
    args.into_iter().map(Arg::Text).collect()
}

/// What `client` reads from stdin with `/from-stdin:force`: the password and one line break,
/// nothing else (the gateway, when it has no other user, reuses the session's credentials).
/// `None` when nothing is handed over and a client with its own dialog asks instead: without
/// a user name or password, or with another gateway user (stdin would then be asked for that
/// user's password). A client without a dialog cannot ask, so those cases are refused.
fn freerdp_stdin(
    client: &NativeClient,
    conn: &Connection,
    password: Option<&Password>,
) -> Result<Option<Zeroizing<Vec<u8>>>, NativeError> {
    let prompts = client.prompts_for_credentials();
    let refuse_or_ask = |err: NativeError| if prompts { Ok(None) } else { Err(err) };
    if conn.gateway.is_some() && conn.other_gateway_user().is_some() {
        return refuse_or_ask(NativeError::GatewayPasswordRequired);
    }
    if conn.username.is_none() {
        return refuse_or_ask(NativeError::UsernameRequired);
    }
    let Some(password) = password.map(Password::expose).filter(|p| !p.is_empty()) else {
        return refuse_or_ask(NativeError::PasswordRequired);
    };
    if password.contains(['\r', '\n', '\0']) {
        return Err(invalid("password", "it contains a line break"));
    }
    let mut bytes = Zeroizing::new(Vec::with_capacity(password.len().saturating_add(1)));
    bytes.extend_from_slice(password.as_bytes());
    bytes.push(b'\n');
    Ok(Some(bytes))
}

/// How `client` is started for `conn`. `file` is the connection file, which every client but
/// FreeRDP needs; `password` is passed only to FreeRDP (stdin; required by clients without a
/// dialog, see [`freerdp_stdin`]) and `mstsc` (a Windows credential), and only with a user
/// name. `freerdp` picks FreeRDP's option spelling.
pub fn plan_launch(
    client: &NativeClient,
    conn: &Connection,
    file: Option<&Path>,
    password: Option<Password>,
    freerdp: FreeRdpMajor,
) -> Result<LaunchPlan, NativeError> {
    let needs_file = needs_file(client.kind);
    if needs_file && file.is_none() {
        return Err(NativeError::File {
            message: "no connection file was written".into(),
        });
    }
    let password = password.filter(|p| !p.expose().is_empty() && conn.username.is_some());
    let mut stdin = None;
    let mut credential = None;
    let client_args = match client.kind {
        ClientKind::FreeRdp => {
            stdin = freerdp_stdin(client, conn, password.as_ref())?;
            freerdp_args(conn, freerdp, stdin.is_some())
        }
        ClientKind::Mstsc => {
            if let (Some(password), Some(user)) = (password, &conn.username) {
                let username = match &conn.domain {
                    Some(domain) => format!("{domain}\\{user}"),
                    None => user.clone(),
                };
                credential = Some(WindowsCredential {
                    target: format!("TERMSRV/{}", conn.host.display()),
                    username,
                    password,
                });
            }
            let mut args = vec![Arg::File];
            if conn.admin {
                args.push(Arg::Text("/admin".into()));
            }
            args
        }
        ClientKind::Remmina => vec![Arg::Text("-c".into()), Arg::File],
        ClientKind::MacApp | ClientKind::Generic => vec![Arg::File],
    };
    let file_arg = || file.map(|f| f.as_os_str().to_owned()).unwrap_or_default();
    let plain = |args: Vec<Arg>| -> Vec<OsString> {
        args.into_iter()
            .map(|arg| match arg {
                Arg::Text(text) => OsString::from(text),
                Arg::File => file_arg(),
            })
            .collect()
    };
    let (program, args) = match &client.launcher {
        Launcher::Program(path) => (path.clone(), plain(client_args)),
        Launcher::Flatpak { flatpak, app } => {
            let forwards_file = client_args.iter().any(|a| matches!(a, Arg::File));
            let mut args: Vec<OsString> = vec!["run".into()];
            if forwards_file {
                // Exports the file into the sandbox through the document portal.
                args.push("--file-forwarding".into());
            }
            args.push(app.into());
            for arg in client_args {
                match arg {
                    Arg::Text(text) => args.push(text.into()),
                    Arg::File => args.extend(["@@".into(), file_arg(), "@@".into()]),
                }
            }
            (flatpak.clone(), args)
        }
        Launcher::Open { app } => {
            // Waits for the application, so the file stays until it quits or CLEANUP_AFTER.
            let mut args: Vec<OsString> = vec!["-W".into(), "-a".into(), app.into()];
            args.extend(plain(client_args));
            (PathBuf::from("/usr/bin/open"), args)
        }
    };
    Ok(LaunchPlan {
        program,
        args,
        stdin,
        credential,
        #[cfg(test)]
        needs_file,
    })
}

/// The saved password of session `session_id`, only when it was saved for `conn`'s endpoint.
/// A missing, unreadable or mismatched secret is `None` (the client asks instead).
pub async fn saved_password(
    secrets: &SharedSecrets,
    session_id: &str,
    conn: &Connection,
) -> Option<Password> {
    let endpoint = password_endpoint(conn)?;
    let id = session_id.to_string();
    let value = secrets::run(secrets, move |s| s.get(&id))
        .await
        .ok()
        .flatten()
        .map(Zeroizing::new)?;
    secrets::saved_password_for(&value, &endpoint).map(Password::from)
}

/// The folder connection files go to: `$XDG_RUNTIME_DIR/plexusterm-rdp` on Linux (a per-user
/// tmpfs), else `<app local data>/rdp-launch` (under `%LOCALAPPDATA%` on Windows).
pub fn launch_dir_in(
    os: ClientOs,
    runtime_dir: Option<OsString>,
    local_data: Option<PathBuf>,
) -> Option<PathBuf> {
    let runtime = runtime_dir
        .map(PathBuf::from)
        .filter(|dir| os == ClientOs::Linux && dir.is_absolute());
    match runtime {
        Some(dir) => Some(dir.join("plexusterm-rdp")),
        None => local_data.map(|dir| dir.join("rdp-launch")),
    }
}

/// Creates `dir` (and its parents) readable only by the user: `0700` on Unix, an owner-only
/// ACL on Windows. An existing `dir` must be a real directory the user owns; it is tightened.
pub fn prepare_dir(dir: &Path) -> std::io::Result<()> {
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent)?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
        match std::fs::DirBuilder::new().mode(0o700).create(dir) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(err) => return Err(err),
        }
        let meta = std::fs::symlink_metadata(dir)?;
        if !meta.file_type().is_dir() {
            return Err(std::io::Error::other(
                "the folder for connection files is not a directory",
            ));
        }
        // SAFETY: geteuid takes no arguments, has no preconditions and cannot fail.
        let uid = unsafe { libc::geteuid() };
        if meta.uid() != uid {
            return Err(std::io::Error::other(
                "the folder for connection files belongs to another user",
            ));
        }
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
    }
    #[cfg(windows)]
    {
        std::fs::create_dir_all(dir)?;
        if !std::fs::symlink_metadata(dir)?.file_type().is_dir() {
            return Err(std::io::Error::other(
                "the folder for connection files is not a directory",
            ));
        }
        super::windows::restrict_to_owner(dir)
    }
    #[cfg(not(any(unix, windows)))]
    {
        std::fs::create_dir_all(dir)
    }
}

/// Writes `contents` to a new file with a random name in `dir`, created exclusively
/// (`O_EXCL`) and with mode `0600` on Unix.
pub fn write_rdp_file(dir: &Path, contents: &[u8]) -> std::io::Result<PathBuf> {
    let mut builder = tempfile::Builder::new();
    builder
        .prefix(FILE_PREFIX)
        .suffix(FILE_SUFFIX)
        .rand_bytes(FILE_RANDOM_CHARS);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o600));
    }
    // Removed again by NamedTempFile's drop if writing fails.
    let mut file = builder.tempfile_in(dir)?;
    file.write_all(contents)?;
    file.flush()?;
    let (_, path) = file.keep().map_err(|err| err.error)?;
    Ok(path)
}

/// Deletes connection files in `dir` older than `older_than` (left behind by a crash). Other
/// files, and ones a running PlexusTerm may still be handing to a client, are kept.
pub fn sweep_stale(dir: &Path, older_than: Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with(FILE_PREFIX) || !name.ends_with(FILE_SUFFIX) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let stale = meta
            .modified()
            .ok()
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age > older_than);
        if meta.file_type().is_file() && stale {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// The outcome of writing `mstsc`'s credential.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(
    not(windows),
    allow(
        dead_code,
        reason = "written by the Windows credential store (and tests)"
    )
)]
pub enum Written {
    /// PlexusTerm's tagged credential was written; it must be deleted again.
    Ours,
    /// The user already saved a credential for this host: it is left untouched (never
    /// overwritten) and `mstsc` signs in with it.
    KeptExisting,
}

/// Where `mstsc` reads its `TERMSRV/<host>` credential: Windows' credential manager (a fake in
/// tests).
pub trait CredentialStore: Send + Sync {
    /// Writes PlexusTerm's tagged, session-only credential, unless the user has their own.
    fn write(&self, credential: &WindowsCredential) -> std::io::Result<Written>;
    /// Deletes the credential for `target` if it is still PlexusTerm's.
    fn delete(&self, target: &str);
}

/// PlexusTerm's credentials per target, counted, so two launches to the same host never
/// delete each other's: the credential is deleted when the last launch using it is done.
/// A later launch to the host rewrites it with its own user and password.
pub struct CredentialLeases {
    store: Box<dyn CredentialStore>,
    held: Mutex<HashMap<String, usize>>,
}

impl CredentialLeases {
    #[cfg_attr(
        not(windows),
        allow(
            dead_code,
            reason = "created for the Windows credential store (and tests)"
        )
    )]
    pub fn new(store: Box<dyn CredentialStore>) -> Arc<Self> {
        Arc::new(Self {
            store,
            held: Mutex::new(HashMap::new()),
        })
    }

    /// Writes `credential` and holds it until the returned lease is dropped. `None` when the
    /// user's own credential for the host was kept (nothing to delete then).
    pub fn acquire(
        self: &Arc<Self>,
        credential: &WindowsCredential,
    ) -> std::io::Result<Option<CredentialLease>> {
        // Held across the write so a release cannot delete what this launch just wrote.
        let mut held = self.held.lock().unwrap_or_else(|e| e.into_inner());
        match self.store.write(credential)? {
            Written::KeptExisting => Ok(None),
            Written::Ours => {
                let target = credential.target().to_string();
                let count = held.entry(target.clone()).or_insert(0);
                *count = count.saturating_add(1);
                Ok(Some(CredentialLease {
                    target,
                    leases: Arc::clone(self),
                }))
            }
        }
    }

    fn release(&self, target: &str) {
        let mut held = self.held.lock().unwrap_or_else(|e| e.into_inner());
        let left = held
            .get(target)
            .and_then(|count| count.checked_sub(1))
            .unwrap_or(0);
        if left > 0 {
            held.insert(target.to_string(), left);
        } else {
            held.remove(target);
            self.store.delete(target);
        }
    }
}

/// One launch's hold on PlexusTerm's credential for a host; released when dropped.
pub struct CredentialLease {
    target: String,
    leases: Arc<CredentialLeases>,
}

impl Drop for CredentialLease {
    fn drop(&mut self) {
        self.leases.release(&self.target);
    }
}

/// The credential leases of this machine's credential manager (Windows only).
fn platform_leases() -> Option<&'static Arc<CredentialLeases>> {
    #[cfg(windows)]
    {
        Some(super::windows::leases())
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// What a launch leaves behind; removed when dropped (also on every error path).
pub struct Leftovers {
    file: Option<PathBuf>,
    /// This launch's hold on PlexusTerm's `TERMSRV/<host>` Windows credential.
    credential: Option<CredentialLease>,
}

impl Leftovers {
    pub fn new(file: Option<PathBuf>, credential: Option<CredentialLease>) -> Self {
        Self { file, credential }
    }
}

impl Drop for Leftovers {
    fn drop(&mut self) {
        if let Some(file) = self.file.take()
            && let Err(err) = std::fs::remove_file(&file)
            && err.kind() != std::io::ErrorKind::NotFound
        {
            crate::diaglog::warn(&format!("rdp: a connection file was not removed: {err}"));
        }
        drop(self.credential.take());
    }
}

/// A client that fails within this long after starting most likely never connected: its exit
/// is logged, so an "Opened in …" that showed nothing can be diagnosed.
pub const EARLY_EXIT: Duration = Duration::from_secs(10);

/// A client that failed within [`EARLY_EXIT`] of starting, as reported to the window that
/// launched it (the `rdp-native-exited` event, see the `rdp` module). It names the client and
/// how it ended, nothing else: no host, user or password.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EarlyExit {
    /// The client's label, as in "Opened in <client>".
    pub client: String,
    /// The exit code, or `None` when a signal ended it. FreeRDP 2.11 (`xfreerdp`) exits with
    /// 133 (`XF_EXIT_NEGO_FAILURE`) when the security negotiation fails, e.g. `/sec:nla`
    /// against a server without NLA; FreeRDP 3's clients map the same failure
    /// (`FREERDP_ERROR_SECURITY_NEGO_CONNECT_FAILED`) to `NEGO_FAILURE`, also 133 (from the
    /// 3.x source, not run).
    pub code: Option<i32>,
    /// The signal that ended it (`"SIGKILL"`, or its number when it has no common name).
    pub signal: Option<String>,
    /// How long it ran, in seconds (one decimal).
    pub seconds: f64,
    /// The saved session that was launched, when there was one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// Called once with a client's early failed exit (see [`EarlyExit`]).
pub type OnEarlyExit = Box<dyn FnOnce(EarlyExit) + Send>;

/// The name of the signal that ended `status`, if one did.
fn exit_signal(status: std::process::ExitStatus) -> Option<String> {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        let signal = status.signal()?;
        let name = match signal {
            libc::SIGHUP => "SIGHUP",
            libc::SIGINT => "SIGINT",
            libc::SIGQUIT => "SIGQUIT",
            libc::SIGILL => "SIGILL",
            libc::SIGTRAP => "SIGTRAP",
            libc::SIGABRT => "SIGABRT",
            libc::SIGBUS => "SIGBUS",
            libc::SIGFPE => "SIGFPE",
            libc::SIGKILL => "SIGKILL",
            libc::SIGSEGV => "SIGSEGV",
            libc::SIGPIPE => "SIGPIPE",
            libc::SIGALRM => "SIGALRM",
            libc::SIGTERM => "SIGTERM",
            other => return Some(other.to_string()),
        };
        Some(name.to_string())
    }
    #[cfg(not(unix))]
    {
        let _ = status;
        None
    }
}

/// The report of a client that exited `elapsed` after starting with `status`, when that was an
/// early failure (not a success, and within [`EARLY_EXIT`]); without a session id.
pub fn early_exit(
    label: &str,
    status: std::process::ExitStatus,
    elapsed: Duration,
) -> Option<EarlyExit> {
    if status.success() || elapsed > EARLY_EXIT {
        return None;
    }
    let tenths = (elapsed.as_secs_f64() * 10.0).round();
    Some(EarlyExit {
        client: label.to_string(),
        code: status.code(),
        signal: exit_signal(status),
        seconds: tenths / 10.0,
        session_id: None,
    })
}

/// Refusals that do not depend on the password, checked before the keyring is read (it may
/// show an unlock prompt): a FreeRDP client without a dialog of its own cannot ask for a user
/// name, nor for another gateway user's password.
pub fn refuse_before_password(client: &NativeClient, conn: &Connection) -> Result<(), NativeError> {
    if client.kind != ClientKind::FreeRdp || client.prompts_for_credentials() {
        return Ok(());
    }
    if conn.gateway.is_some() && conn.other_gateway_user().is_some() {
        return Err(NativeError::GatewayPasswordRequired);
    }
    if conn.username.is_none() {
        return Err(NativeError::UsernameRequired);
    }
    Ok(())
}

/// The password a launch of `client` uses: `typed` when not empty, else the one saved for
/// `session_id` (only when `client` can take a password). A launch that will be refused
/// whatever the password is refused first, so the keyring is not read for it.
pub async fn launch_password(
    client: &NativeClient,
    conn: &Connection,
    typed: Option<Password>,
    session_id: Option<&str>,
    secrets: &SharedSecrets,
) -> Result<Option<Password>, NativeError> {
    refuse_before_password(client, conn)?;
    Ok(match typed.filter(|p| !p.expose().is_empty()) {
        Some(typed) => Some(typed),
        None => match session_id {
            Some(id) if client.takes_password() => saved_password(secrets, id, conn).await,
            _ => None,
        },
    })
}

/// The log line for a client that exited `elapsed` after starting with `status`, when that
/// was an early failure. It names the client and the exit code (or signal), nothing else.
pub fn early_exit_note(
    label: &str,
    status: std::process::ExitStatus,
    elapsed: Duration,
) -> Option<String> {
    early_exit(label, status, elapsed)?;
    let how = match status.code() {
        Some(code) => format!("exit code {code}"),
        None => status.to_string(),
    };
    Some(format!(
        "rdp: {label} exited after {:.1} s with {how}",
        elapsed.as_secs_f64()
    ))
}

/// Removes `leftovers` when the client exits or after `after`, whichever comes first, then
/// keeps waiting so the client's process is reaped. An early failed exit is logged (see
/// [`early_exit_note`]), handed to `on_early_exit` (see [`EarlyExit`]) and returned.
pub async fn supervise(
    mut child: tokio::process::Child,
    leftovers: Leftovers,
    after: Duration,
    label: String,
    on_early_exit: Option<OnEarlyExit>,
) -> Option<String> {
    let started = Instant::now();
    let exited = tokio::time::timeout(after, child.wait()).await;
    drop(leftovers);
    let status = match exited {
        Ok(status) => status.ok(),
        Err(_) => child.wait().await.ok(),
    }?;
    let elapsed = started.elapsed();
    let note = early_exit_note(&label, status, elapsed)?;
    // S21: a client that exits with a failure at once is an error entry (its exit code, no host).
    crate::diaglog::error(&note);
    if let (Some(notify), Some(exit)) = (on_early_exit, early_exit(&label, status, elapsed)) {
        notify(exit);
    }
    Some(note)
}

/// What became of the password, as `rdp_launch_native` reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CredentialUse {
    /// The client was handed the password: FreeRDP and Thincast on stdin, `mstsc` through
    /// PlexusTerm's temporary credential.
    Passed,
    /// `mstsc` only: the user's own saved credential for `TERMSRV/<host>` was kept (it is
    /// never overwritten) and `mstsc` signs in with it; the password given to PlexusTerm was
    /// not used. The UI tells the user.
    Existing,
    /// Nothing was handed over and the client asks for the password itself: Remmina, the macOS
    /// apps, unknown clients, FreeRDP clients with their own dialog (Thincast, `sdl-freerdp`,
    /// `wfreerdp`, MacFreeRDP) without a user name and password, and `mstsc` without a password
    /// (which may also use a credential the user saved). Never any other FreeRDP build
    /// (`xfreerdp`, `wlfreerdp`, the Flatpak...), which cannot ask (see
    /// [`NativeError::PasswordRequired`]).
    Prompt,
}

/// The outcome of a launch.
pub struct Launched {
    pub credentials: CredentialUse,
}

/// [`launch_notifying`] without an early-exit listener (tests).
#[cfg(test)]
pub async fn launch(
    client: &NativeClient,
    conn: &Connection,
    password: Option<Password>,
    dir: &Path,
) -> Result<Launched, NativeError> {
    launch_with(client, conn, password, dir, platform_leases()).await
}

/// Starts `client` for `conn`, writing its connection file in `dir` when it needs one, and
/// hands it `password` when it can take one safely. The file and any Windows credential are
/// removed once the client exits or after [`CLEANUP_AFTER`]. `on_early_exit` is told if the
/// client fails within [`EARLY_EXIT`] of starting (an "Opened in …" that showed nothing); it
/// is not told when the launch itself fails: that error is returned instead.
pub async fn launch_notifying(
    client: &NativeClient,
    conn: &Connection,
    password: Option<Password>,
    dir: &Path,
    on_early_exit: Option<OnEarlyExit>,
) -> Result<Launched, NativeError> {
    launch_inner(
        client,
        conn,
        password,
        dir,
        platform_leases(),
        on_early_exit,
    )
    .await
}

/// [`launch_notifying`] with the credential store `mstsc`'s password goes to (none: it is not
/// passed) and no early-exit listener (tests).
#[cfg(test)]
pub async fn launch_with(
    client: &NativeClient,
    conn: &Connection,
    password: Option<Password>,
    dir: &Path,
    leases: Option<&Arc<CredentialLeases>>,
) -> Result<Launched, NativeError> {
    launch_inner(client, conn, password, dir, leases, None).await
}

async fn launch_inner(
    client: &NativeClient,
    conn: &Connection,
    password: Option<Password>,
    dir: &Path,
    leases: Option<&Arc<CredentialLeases>>,
    on_early_exit: Option<OnEarlyExit>,
) -> Result<Launched, NativeError> {
    let freerdp = if client.kind == ClientKind::FreeRdp {
        // Refused before anything runs (no file, no process, not even `--version`) when the
        // client cannot ask for what is missing.
        freerdp_stdin(client, conn, password.as_ref())?;
        freerdp_major(&client.launcher, VERSION_TIMEOUT).await
    } else {
        FreeRdpMajor::V3
    };
    let file = if !needs_file(client.kind) {
        None
    } else {
        prepare_dir(dir).map_err(file_error)?;
        let bytes = encode_rdp_file(&rdp_file(conn), client.kind);
        Some(write_rdp_file(dir, &bytes).map_err(file_error)?)
    };
    let mut leftovers = Leftovers::new(file.clone(), None);
    let plan = plan_launch(client, conn, file.as_deref(), password, freerdp)?;
    let mut credentials = if plan.stdin().is_some() {
        CredentialUse::Passed
    } else {
        CredentialUse::Prompt
    };
    if let (Some(credential), Some(leases)) = (plan.windows_credential(), leases) {
        match leases.acquire(credential) {
            Ok(Some(lease)) => {
                leftovers.credential = Some(lease);
                credentials = CredentialUse::Passed;
            }
            Ok(None) => credentials = CredentialUse::Existing,
            Err(err) => {
                return Err(NativeError::Credential {
                    message: err.to_string(),
                });
            }
        }
    }
    let mut command = tokio::process::Command::from(plan.command());
    command
        .stdin(if plan.stdin().is_some() {
            std::process::Stdio::piped()
        } else {
            std::process::Stdio::null()
        })
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let mut child = spawn_retrying(&mut command)
        .await
        .map_err(|err| NativeError::Launch {
            message: err.to_string(),
        })?;
    let label = client.label.clone();
    if let (Some(bytes), Some(mut pipe)) = (plan.stdin(), child.stdin.take()) {
        let written = async {
            pipe.write_all(bytes).await?;
            pipe.shutdown().await
        };
        if let Err(err) = written.await {
            // The client exited before reading it: it did not connect.
            tokio::spawn(supervise(child, leftovers, CLEANUP_AFTER, label, None));
            return Err(NativeError::Launch {
                message: format!("the client did not read its password: {err}"),
            });
        }
    }
    tokio::spawn(supervise(
        child,
        leftovers,
        CLEANUP_AFTER,
        label,
        on_early_exit,
    ));
    Ok(Launched { credentials })
}
