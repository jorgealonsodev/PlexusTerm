//! T25a — Native VNC client discovery, security carry-over, env-only credentials, and SSH local
//! forward (`docs/vnc-prd.md` R15–R16).

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::keys::PublicKey;
use russh::server::{Auth, Msg, Server as _, Session};
use russh::{Channel, ChannelId};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::rdp::native::{ClientOs, EarlyExit, Password};
use crate::ssh::{ProxiedTarget, SshAuth, SshTarget};
use crate::vnc::VncError;
use crate::vnc::native::{
    NativeVncClient, ValidatedVncTarget, VncClientKind, VncCredentialUse, VncLauncher, VncProbe,
    classify_viewer, discover, launch_native, launch_native_with_idle_timeout, plan_launch,
    resolve_client, security_types_arg,
};
use crate::vnc::session::{VncQuality, VncSecurity, VncTarget};
use crate::vnc::tunnel::VncTunnel;

use super::TEST_TIMEOUT;

// ---------------------------------------------------------------- Fake probe for discovery tests

#[derive(Default)]
struct FakeProbe {
    programs: HashMap<String, PathBuf>,
    candidates: HashMap<PathBuf, PathBuf>,
    outputs: HashMap<PathBuf, String>,
}

impl FakeProbe {
    fn with_program(mut self, name: &str, path: &str) -> Self {
        self.programs.insert(name.to_string(), PathBuf::from(path));
        self
    }

    fn with_candidate(mut self, path: &str) -> Self {
        let p = PathBuf::from(path);
        self.candidates.insert(p.clone(), p);
        self
    }

    fn with_output(mut self, path: &str, output: &str) -> Self {
        self.outputs.insert(PathBuf::from(path), output.to_string());
        self
    }
}

impl VncProbe for FakeProbe {
    fn program(&self, name: &str) -> Option<PathBuf> {
        self.programs.get(name).cloned()
    }

    fn candidate_path(&self, path: &Path) -> Option<PathBuf> {
        self.candidates.get(path).cloned()
    }

    fn inspect_output(&self, path: &Path) -> Option<String> {
        self.outputs.get(path).cloned()
    }
}

fn base_target(host: &str, port: u16, security: VncSecurity) -> VncTarget {
    VncTarget {
        host: host.to_string(),
        port,
        username: None,
        security,
        shared_session: true,
        quality: VncQuality::Auto,
        view_only: false,
        clipboard: true,
    }
}

// ---------------------------------------------------------------- Discovery & classification tests

#[test]
fn discovery_order_on_linux_prefers_tigervnc_then_turbovnc_then_remmina() {
    let probe = FakeProbe::default()
        .with_program("vncviewer", "/usr/bin/vncviewer")
        .with_output("/usr/bin/vncviewer", "TigerVNC Viewer 64-bit v1.13.1")
        .with_program("remmina", "/usr/bin/remmina");
    let client = discover(ClientOs::Linux, &probe).expect("TigerVNC found");
    assert_eq!(client.kind, VncClientKind::TigerVnc);
    assert!(client.takes_password());

    let probe = FakeProbe::default()
        .with_program("vncviewer", "/opt/TurboVNC/bin/vncviewer")
        .with_output("/opt/TurboVNC/bin/vncviewer", "TurboVNC Viewer 3.1")
        .with_program("remmina", "/usr/bin/remmina");
    let client = discover(ClientOs::Linux, &probe).expect("TurboVNC found");
    assert_eq!(client.kind, VncClientKind::TurboVnc);
    assert!(!client.takes_password());

    let probe = FakeProbe::default().with_program("remmina", "/usr/bin/remmina");
    let client = discover(ClientOs::Linux, &probe).expect("Remmina found");
    assert_eq!(client.kind, VncClientKind::Remmina);
    assert!(!client.takes_password());

    let empty = FakeProbe::default();
    assert!(discover(ClientOs::Linux, &empty).is_none());
}

#[test]
fn discovery_order_on_windows_prefers_tigervnc_then_turbovnc_then_realvnc() {
    let probe = FakeProbe::default()
        .with_candidate(r"C:\Program Files\TigerVNC\vncviewer.exe")
        .with_candidate(r"C:\Program Files\TurboVNC\vncviewer.exe")
        .with_candidate(r"C:\Program Files\RealVNC\VNC Viewer\vncviewer.exe");
    let client = discover(ClientOs::Windows, &probe).expect("TigerVNC first");
    assert_eq!(client.kind, VncClientKind::TigerVnc);

    let probe = FakeProbe::default()
        .with_candidate(r"C:\Program Files\TurboVNC\vncviewer.exe")
        .with_candidate(r"C:\Program Files\RealVNC\VNC Viewer\vncviewer.exe");
    let client = discover(ClientOs::Windows, &probe).expect("TurboVNC second");
    assert_eq!(client.kind, VncClientKind::TurboVnc);

    let probe =
        FakeProbe::default().with_candidate(r"C:\Program Files\RealVNC\VNC Viewer\vncviewer.exe");
    let client = discover(ClientOs::Windows, &probe).expect("RealVNC third");
    assert_eq!(client.kind, VncClientKind::RealVnc);
}

#[test]
fn discovery_on_macos_uses_screen_sharing() {
    let probe = FakeProbe::default().with_program("open", "/usr/bin/open");
    let client = discover(ClientOs::MacOs, &probe).expect("Screen Sharing");
    assert_eq!(client.kind, VncClientKind::ScreenSharing);
    assert_eq!(client.launcher, VncLauncher::OpenUrl);
    assert!(!client.takes_password());
}

#[test]
fn classify_viewer_distinguishes_viewers_and_fails_closed_on_unknown() {
    assert_eq!(
        classify_viewer(
            Path::new("/usr/bin/vncviewer"),
            Some("TigerVNC Viewer 64-bit v1.14.0")
        ),
        VncClientKind::TigerVnc
    );
    assert_eq!(
        classify_viewer(
            Path::new("/usr/bin/vncviewer"),
            Some("TurboVNC Viewer 3.1.2 (20240101)")
        ),
        VncClientKind::TurboVnc
    );
    assert_eq!(
        classify_viewer(
            Path::new(r"C:\Program Files\RealVNC\vncviewer.exe"),
            Some("RealVNC Viewer 7.10")
        ),
        VncClientKind::RealVnc
    );
    assert_eq!(
        classify_viewer(Path::new("/usr/bin/remmina"), None),
        VncClientKind::Remmina
    );
    // Unknown viewer must NOT be assumed TigerVNC (fail closed on VNC_PASSWORD).
    assert_eq!(
        classify_viewer(Path::new("/usr/local/bin/custom-viewer"), None),
        VncClientKind::Generic
    );
}

#[test]
fn override_validation_rejects_missing_relative_control_chars_and_non_executable() {
    let probe = FakeProbe::default();

    // Control char / NUL
    let err = resolve_client(ClientOs::Linux, Some("/usr/bin/vnc\0viewer"), &probe).unwrap_err();
    assert!(
        matches!(err, VncError::InvalidField { ref field, .. } if field == "clientPath"),
        "expected clientPath InvalidField, got {err:?}"
    );

    let err = resolve_client(ClientOs::Linux, Some("/usr/bin/vnc\nviewer"), &probe).unwrap_err();
    assert!(matches!(err, VncError::InvalidField { ref field, .. } if field == "clientPath"));

    // Relative path
    let err = resolve_client(ClientOs::Linux, Some("vncviewer"), &probe).unwrap_err();
    assert!(matches!(err, VncError::InvalidField { ref field, .. } if field == "clientPath"));

    // Missing absolute path
    let err = resolve_client(
        ClientOs::Linux,
        Some("/definitely/nonexistent/plexusterm-vncviewer"),
        &probe,
    )
    .unwrap_err();
    assert!(matches!(err, VncError::InvalidField { ref field, .. } if field == "clientPath"));

    // Non-executable file on Unix
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().expect("tempdir");
        let file = dir.path().join("vncviewer");
        std::fs::write(&file, "#!/bin/sh\nexit 0\n").expect("write");
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).expect("chmod");

        let err =
            resolve_client(ClientOs::Linux, Some(file.to_str().unwrap()), &probe).unwrap_err();
        assert!(
            matches!(err, VncError::InvalidField { ref field, ref reason } if field == "clientPath" && reason == "notExecutable"),
            "expected notExecutable, got {err:?}"
        );

        // Now mark executable: should succeed.
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        let probe =
            FakeProbe::default().with_output(file.to_str().unwrap(), "TigerVNC Viewer v1.13.1");
        let resolved = resolve_client(ClientOs::Linux, Some(file.to_str().unwrap()), &probe)
            .expect("valid override")
            .expect("client");
        assert_eq!(resolved.kind, VncClientKind::TigerVnc);
    }
}

// ---------------------------------------------------------------- Input sanitizing tests

#[test]
fn target_validation_refuses_option_injection_and_control_characters() {
    let bad_hosts = [
        "",
        "-passwd",
        "--help",
        "-SecurityTypes=None",
        "host\0name",
        "host\nname",
        "host\rname",
        "host name",
        "host;rm -rf /",
        ".leading-dot",
    ];
    for host in bad_hosts {
        let t = base_target(host, 5900, VncSecurity::Auto);
        let err = ValidatedVncTarget::validate(&t).unwrap_err();
        assert!(
            matches!(err, VncError::InvalidField { ref field, .. } if field == "host"),
            "host {host:?} must be refused, got {err:?}"
        );
    }

    // Port 0 refused
    let err =
        ValidatedVncTarget::validate(&base_target("10.0.0.5", 0, VncSecurity::Auto)).unwrap_err();
    assert!(matches!(err, VncError::InvalidField { ref field, .. } if field == "port"));

    // Leading '-' and control chars in username refused
    for bad_user in ["-passwd", "--user", "alice\0", "alice\nbob", "alice\rbob"] {
        let mut t = base_target("10.0.0.5", 5900, VncSecurity::Auto);
        t.username = Some(bad_user.to_string());
        let err = ValidatedVncTarget::validate(&t).unwrap_err();
        assert!(
            matches!(err, VncError::InvalidField { ref field, .. } if field == "username"),
            "username {bad_user:?} must be refused, got {err:?}"
        );
    }

    // Valid IPv4, IPv6, DNS name accepted
    assert!(
        ValidatedVncTarget::validate(&base_target("192.168.1.5", 5901, VncSecurity::Auto)).is_ok()
    );
    assert!(ValidatedVncTarget::validate(&base_target("::1", 5900, VncSecurity::Auto)).is_ok());
    assert!(
        ValidatedVncTarget::validate(&base_target("vnc.example.internal", 5900, VncSecurity::Tls))
            .is_ok()
    );
}

// ---------------------------------------------------------------- -SecurityTypes matrix tests

#[test]
fn security_types_matrix_enforces_r5_and_r5b() {
    // tls / vencrypt: NEVER None or VncAuth, regardless of private/public peer
    for sec in [VncSecurity::Tls, VncSecurity::Vencrypt] {
        for private in [true, false] {
            let types = security_types_arg(sec, private).expect("SecurityTypes present");
            let list: Vec<&str> = types.split(',').collect();
            assert!(
                list.contains(&"X509Vnc"),
                "{sec:?} missing X509Vnc: {types}"
            );
            assert!(
                !list.contains(&"None") && !list.contains(&"VncAuth"),
                "{sec:?} (private={private}) must NEVER allow clear text: {types}"
            );
        }
    }

    // auto + private: encrypted first, then VncAuth and None allowed
    let auto_priv = security_types_arg(VncSecurity::Auto, true).expect("auto private");
    let list: Vec<&str> = auto_priv.split(',').collect();
    assert!(list.first().unwrap().starts_with("X509"));
    assert!(list.contains(&"VncAuth"));
    assert!(list.contains(&"None"));

    // auto + public: encrypted ONLY, NEVER VncAuth or None
    let auto_pub = security_types_arg(VncSecurity::Auto, false).expect("auto public");
    let list: Vec<&str> = auto_pub.split(',').collect();
    assert!(list.first().unwrap().starts_with("X509"));
    assert!(
        !list.contains(&"VncAuth") && !list.contains(&"None"),
        "auto on public peer must omit VncAuth/None: {auto_pub}"
    );

    // none: allows clear text
    let none_types = security_types_arg(VncSecurity::None, false).expect("none");
    let list: Vec<&str> = none_types.split(',').collect();
    assert!(list.contains(&"VncAuth"));
    assert!(list.contains(&"None"));

    // ssh-tunnel: no -SecurityTypes restriction needed (SSH encrypts the leg)
    assert!(security_types_arg(VncSecurity::SshTunnel, false).is_none());
}

/// R5: TigerVNC's unencrypted RSA-AES variants (`RA2ne`, `RA2ne_256`) count as no encryption, so
/// they are never offered where clear text is refused.
#[test]
fn unencrypted_rsa_aes_never_offered_when_clear_text_is_refused() {
    for (security, private) in [
        (VncSecurity::Tls, false),
        (VncSecurity::Tls, true),
        (VncSecurity::Vencrypt, false),
        (VncSecurity::Auto, false),
    ] {
        let types = security_types_arg(security, private).expect("SecurityTypes present");
        assert!(
            !types.split(',').any(|t| t.starts_with("RA2ne")),
            "{security:?} (private={private}) offers an unencrypted RSA-AES variant: {types}"
        );
        assert!(
            types.split(',').any(|t| t == "RA2"),
            "{security:?} (private={private}) should still offer encrypted RSA-AES: {types}"
        );
    }
}

/// Viewers that cannot be given `-SecurityTypes` never get a clear-text-capable launch to a public
/// peer: anything but `ssh-tunnel` or `none` is refused as `InsecurePeer` unless the host is private.
#[test]
fn unconstrainable_viewers_refuse_a_public_peer_unless_tunnelled_or_none() {
    let clients = [
        NativeVncClient {
            kind: VncClientKind::Remmina,
            label: "Remmina".to_string(),
            launcher: VncLauncher::Program(PathBuf::from("/usr/bin/remmina")),
        },
        NativeVncClient {
            kind: VncClientKind::RealVnc,
            label: "RealVNC".to_string(),
            launcher: VncLauncher::Program(PathBuf::from("/usr/bin/vncviewer")),
        },
        NativeVncClient {
            kind: VncClientKind::Generic,
            label: "viewer".to_string(),
            launcher: VncLauncher::Program(PathBuf::from("/usr/bin/viewer")),
        },
        NativeVncClient {
            kind: VncClientKind::ScreenSharing,
            label: "Screen Sharing".to_string(),
            launcher: VncLauncher::OpenUrl,
        },
    ];
    for client in &clients {
        for security in [VncSecurity::Auto, VncSecurity::Tls, VncSecurity::Vencrypt] {
            let raw = base_target("203.0.113.5", 5900, security);
            let validated = ValidatedVncTarget::validate(&raw).expect("valid");
            assert!(
                matches!(
                    plan_launch(client, &validated, None, false, None),
                    Err(VncError::InsecurePeer)
                ),
                "{:?} {security:?} to a public peer must be refused",
                client.kind
            );
            // A private peer is allowed.
            assert!(
                plan_launch(client, &validated, None, true, None).is_ok(),
                "{:?} {security:?} to a private peer must launch",
                client.kind
            );
        }
        // `none` is the user's explicit choice; `ssh-tunnel` points the viewer at loopback.
        let raw = base_target("203.0.113.5", 5900, VncSecurity::None);
        let validated = ValidatedVncTarget::validate(&raw).expect("valid");
        assert!(plan_launch(client, &validated, None, false, None).is_ok());
        let raw = base_target("203.0.113.5", 5900, VncSecurity::SshTunnel);
        let validated = ValidatedVncTarget::validate(&raw).expect("valid");
        assert!(plan_launch(client, &validated, Some(("127.0.0.1", 40000)), false, None).is_ok());
    }

    // TigerVNC / TurboVNC take `-SecurityTypes`, so a public peer is constrained, not refused.
    for kind in [VncClientKind::TigerVnc, VncClientKind::TurboVnc] {
        let client = NativeVncClient {
            kind,
            label: "viewer".to_string(),
            launcher: VncLauncher::Program(PathBuf::from("/usr/bin/vncviewer")),
        };
        for security in [VncSecurity::Auto, VncSecurity::Tls, VncSecurity::Vencrypt] {
            let raw = base_target("203.0.113.5", 5900, security);
            let validated = ValidatedVncTarget::validate(&raw).expect("valid");
            assert!(plan_launch(&client, &validated, None, false, None).is_ok());
        }
    }
}

#[test]
fn plan_launch_emits_view_only_shared_and_never_passwd_flags() {
    let client = NativeVncClient {
        kind: VncClientKind::TigerVnc,
        label: "TigerVNC".to_string(),
        launcher: VncLauncher::Program(PathBuf::from("/usr/bin/vncviewer")),
    };
    let mut raw = base_target("192.168.1.20", 5901, VncSecurity::Tls);
    raw.view_only = true;
    raw.shared_session = true;
    raw.username = Some("admin".to_string());
    let validated = ValidatedVncTarget::validate(&raw).expect("valid");

    let plan = plan_launch(
        &client,
        &validated,
        None,
        true,
        Some(Password::from("s3cr3t!".to_string())),
    )
    .expect("plan");

    let args: Vec<String> = plan
        .args
        .iter()
        .map(|a| a.to_string_lossy().to_string())
        .collect();
    assert!(args.contains(&"-SecurityTypes".to_string()));
    assert!(args.contains(&"-ViewOnly".to_string()));
    assert!(args.contains(&"-Shared".to_string()));
    assert!(args.contains(&"192.168.1.20:5901".to_string()));
    assert!(
        !args.iter().any(|a| {
            let lower = a.to_lowercase();
            lower.contains("passwd") || lower.contains("passwordfile") || a.contains("s3cr3t!")
        }),
        "argv must NEVER contain -passwd, -PasswordFile, or the password: {args:?}"
    );
    assert_eq!(plan.credentials, VncCredentialUse::Passed);
    assert!(
        plan.env
            .iter()
            .any(|(k, v)| k == "VNC_PASSWORD" && v.as_str() == "s3cr3t!")
    );
    assert!(
        plan.env
            .iter()
            .any(|(k, v)| k == "VNC_USERNAME" && v.as_str() == "admin")
    );
}

// ---------------------------------------------------------------- Fake viewer process tests (R16)

#[cfg(unix)]
fn write_fake_viewer(dir: &Path, name: &str, report: &Path, exit_code: i32) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let script = dir.join(name);
    let body = format!(
        "#!/bin/sh\n\
         {{\n\
           echo \"ARGV:$*\"\n\
           if [ -n \"${{VNC_PASSWORD+x}}\" ]; then echo \"ENV_PW=$VNC_PASSWORD\"; else echo \"ENV_PW=<unset>\"; fi\n\
           if [ -n \"${{VNC_USERNAME+x}}\" ]; then echo \"ENV_USER=$VNC_USERNAME\"; else echo \"ENV_USER=<unset>\"; fi\n\
         }} > \"{}\"\n\
         exit {exit_code}\n",
        report.display()
    );
    std::fs::write(&script, body).expect("write script");
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    script
}

#[cfg(unix)]
#[tokio::test]
async fn fake_viewer_tigervnc_gets_env_password_and_never_argv_or_file() {
    let dir = tempfile::tempdir().expect("tempdir");
    let report = dir.path().join("report.txt");
    let script = write_fake_viewer(dir.path(), "tigervnc-fake", &report, 0);

    let client = NativeVncClient {
        kind: VncClientKind::TigerVnc,
        label: "TigerVNC".to_string(),
        launcher: VncLauncher::Program(script),
    };
    let mut raw = base_target("127.0.0.1", 5900, VncSecurity::Auto);
    raw.username = Some("alice".to_string());
    let validated = ValidatedVncTarget::validate(&raw).expect("valid");
    let (_, ssh_kh) = super::ssh_known_hosts();

    let launched = tokio::time::timeout(
        TEST_TIMEOUT,
        launch_native(
            &client,
            &validated,
            &raw,
            Some(Password::from("hunter2!".to_string())),
            None,
            None,
            None,
            &ssh_kh,
            None,
        ),
    )
    .await
    .expect("timeout")
    .expect("launched");
    assert_eq!(launched.credentials, VncCredentialUse::Passed);

    // Wait for fake viewer to write its report
    let deadline = tokio::time::Instant::now() + TEST_TIMEOUT;
    while !report.exists() {
        assert!(tokio::time::Instant::now() < deadline, "report not written");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let content = std::fs::read_to_string(&report).expect("read report");
    let argv_line = content
        .lines()
        .find(|l| l.starts_with("ARGV:"))
        .expect("ARGV line");
    assert!(!argv_line.to_lowercase().contains("-passwd"));
    assert!(!argv_line.to_lowercase().contains("-passwordfile"));
    assert!(!argv_line.contains("hunter2!"));
    assert!(content.contains("ENV_PW=hunter2!"), "report: {content}");
    assert!(content.contains("ENV_USER=alice"), "report: {content}");

    // Ensure no extra password file was created in dir
    let entries: Vec<String> = std::fs::read_dir(dir.path())
        .expect("read_dir")
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    assert_eq!(
        entries.len(),
        2,
        "only script and report expected: {entries:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn fake_viewer_non_tigervnc_clients_never_receive_vnc_password_in_env_or_argv() {
    for (kind, label) in [
        (VncClientKind::TurboVnc, "TurboVNC"),
        (VncClientKind::RealVnc, "RealVNC"),
        (VncClientKind::Remmina, "Remmina"),
    ] {
        let dir = tempfile::tempdir().expect("tempdir");
        let report = dir.path().join("report.txt");
        let script = write_fake_viewer(dir.path(), "fake-viewer", &report, 0);

        let client = NativeVncClient {
            kind,
            label: label.to_string(),
            launcher: VncLauncher::Program(script),
        };
        let raw = base_target("127.0.0.1", 5900, VncSecurity::Auto);
        let validated = ValidatedVncTarget::validate(&raw).expect("valid");
        let (_, ssh_kh) = super::ssh_known_hosts();

        let launched = tokio::time::timeout(
            TEST_TIMEOUT,
            launch_native(
                &client,
                &validated,
                &raw,
                Some(Password::from("supersecret".to_string())),
                None,
                None,
                None,
                &ssh_kh,
                None,
            ),
        )
        .await
        .expect("timeout")
        .expect("launched");
        assert_eq!(launched.credentials, VncCredentialUse::Prompt);

        let deadline = tokio::time::Instant::now() + TEST_TIMEOUT;
        while !report.exists() {
            assert!(tokio::time::Instant::now() < deadline, "report not written");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let content = std::fs::read_to_string(&report).expect("read report");
        assert!(
            !content.contains("supersecret"),
            "{label} must never receive password in argv or env: {content}"
        );
        assert!(
            content.contains("ENV_PW=<unset>"),
            "{label} must not have VNC_PASSWORD set: {content}"
        );
    }
}

/// A Remmina-kind viewer launched against a public `tls` host is refused before anything starts,
/// while the same viewer against a private `tls` host is launched (DNS-free IP literals).
#[cfg(unix)]
#[tokio::test]
async fn unconstrainable_viewer_is_not_started_for_a_public_peer() {
    let dir = tempfile::tempdir().expect("tempdir");
    let report = dir.path().join("report.txt");
    let script = write_fake_viewer(dir.path(), "remmina", &report, 0);
    let client = NativeVncClient {
        kind: VncClientKind::Remmina,
        label: "Remmina".to_string(),
        launcher: VncLauncher::Program(script),
    };
    let (_, ssh_kh) = super::ssh_known_hosts();

    let raw = base_target("203.0.113.5", 5900, VncSecurity::Tls);
    let validated = ValidatedVncTarget::validate(&raw).expect("valid");
    let refused = tokio::time::timeout(
        TEST_TIMEOUT,
        launch_native(
            &client, &validated, &raw, None, None, None, None, &ssh_kh, None,
        ),
    )
    .await
    .expect("timeout");
    assert!(
        matches!(refused, Err(VncError::InsecurePeer)),
        "{refused:?}"
    );
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!report.exists(), "the viewer must never start");

    let raw = base_target("192.168.1.5", 5900, VncSecurity::Tls);
    let validated = ValidatedVncTarget::validate(&raw).expect("valid");
    tokio::time::timeout(
        TEST_TIMEOUT,
        launch_native(
            &client, &validated, &raw, None, None, None, None, &ssh_kh, None,
        ),
    )
    .await
    .expect("timeout")
    .expect("a private tls peer launches");
    let deadline = tokio::time::Instant::now() + TEST_TIMEOUT;
    while !report.exists() {
        assert!(tokio::time::Instant::now() < deadline, "report not written");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn early_exit_with_nonzero_code_invokes_callback() {
    let dir = tempfile::tempdir().expect("tempdir");
    let report = dir.path().join("report.txt");
    let script = write_fake_viewer(dir.path(), "failing-viewer", &report, 42);

    let client = NativeVncClient {
        kind: VncClientKind::TigerVnc,
        label: "TigerVNC".to_string(),
        launcher: VncLauncher::Program(script),
    };
    let raw = base_target("127.0.0.1", 5900, VncSecurity::Auto);
    let validated = ValidatedVncTarget::validate(&raw).expect("valid");
    let (_, ssh_kh) = super::ssh_known_hosts();

    let (tx, rx) = tokio::sync::oneshot::channel::<EarlyExit>();
    let on_early_exit = Box::new(move |exit: EarlyExit| {
        let _ = tx.send(exit);
    });

    tokio::time::timeout(
        TEST_TIMEOUT,
        launch_native(
            &client,
            &validated,
            &raw,
            None,
            None,
            None,
            None,
            &ssh_kh,
            Some(on_early_exit),
        ),
    )
    .await
    .expect("launch timeout")
    .expect("launched");

    let exit = tokio::time::timeout(TEST_TIMEOUT, rx)
        .await
        .expect("early exit callback timeout")
        .expect("callback fired");
    assert_eq!(exit.client, "TigerVNC");
    assert_eq!(exit.code, Some(42));
}

// ---------------------------------------------------------------- Local SSH forward test (R15)

#[cfg(unix)]
struct MockSsh {
    addr: SocketAddr,
    host_key: PublicKey,
    channels: Arc<Mutex<Vec<(String, u32)>>>,
    open_connections: Arc<AtomicUsize>,
}

#[cfg(unix)]
struct ConnGuard(Arc<AtomicUsize>);
#[cfg(unix)]
impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[cfg(unix)]
#[derive(Clone)]
struct MockSshHandler {
    channels: Arc<Mutex<Vec<(String, u32)>>>,
    open_connections: Arc<AtomicUsize>,
    _guard: Option<Arc<ConnGuard>>,
}

#[cfg(unix)]
impl russh::server::Server for MockSshHandler {
    type Handler = Self;
    fn new_client(&mut self, _: Option<SocketAddr>) -> Self {
        self.open_connections.fetch_add(1, Ordering::SeqCst);
        Self {
            _guard: Some(Arc::new(ConnGuard(self.open_connections.clone()))),
            ..self.clone()
        }
    }
}

#[cfg(unix)]
impl russh::server::Handler for MockSshHandler {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, password: &str) -> Result<Auth, Self::Error> {
        Ok(if password == "ssh-secret" {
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
        tokio::spawn(async move {
            let mut stream = channel.into_stream();
            let _ = stream.write_all(b"RFB 003.008\n").await;
            let mut buf = [0u8; 12];
            if stream.read_exact(&mut buf).await.is_ok() {
                let _ = stream.write_all(&buf).await;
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

#[cfg(unix)]
impl MockSsh {
    async fn start() -> Self {
        let host_key = russh::keys::PrivateKey::from(
            russh::keys::ssh_key::private::Ed25519Keypair::from_seed(&[9; 32]),
        );
        let public = host_key.public_key().clone();
        let config = Arc::new(russh::server::Config {
            keys: vec![host_key],
            auth_rejection_time: Duration::ZERO,
            auth_rejection_time_initial: Some(Duration::ZERO),
            ..Default::default()
        });
        let socket = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = socket.local_addr().expect("addr");
        let handler = MockSshHandler {
            channels: Arc::default(),
            open_connections: Arc::default(),
            _guard: None,
        };
        let running = Self {
            addr,
            host_key: public,
            channels: handler.channels.clone(),
            open_connections: handler.open_connections.clone(),
        };
        tokio::spawn(async move {
            let mut h = handler;
            let _ = h.run_on_socket(config, &socket).await;
        });
        running
    }
}

#[cfg(unix)]
#[tokio::test]
async fn ssh_tunnel_spawns_local_forward_and_closes_cleanly_when_viewer_exits() {
    use std::os::unix::fs::PermissionsExt;

    let ssh = MockSsh::start().await;
    let (_kh_dir, known_hosts) = super::ssh_known_hosts();
    russh::keys::known_hosts::learn_known_hosts_path(
        "127.0.0.1",
        ssh.addr.port(),
        &ssh.host_key,
        &known_hosts,
    )
    .expect("learn host key");

    let dir = tempfile::tempdir().expect("tempdir");
    let endpoint_file = dir.path().join("endpoint.txt");
    let stop_file = dir.path().join("stop.flag");
    let script = dir.path().join("hold-viewer");
    // Fake viewer writes its last argument (the endpoint) and waits until stop_file appears.
    let body = format!(
        "#!/bin/sh\n\
         for arg in \"$@\"; do last=\"$arg\"; done\n\
         echo \"$last\" > \"{}\"\n\
         while [ ! -f \"{}\" ]; do sleep 0.02; done\n\
         exit 0\n",
        endpoint_file.display(),
        stop_file.display()
    );
    std::fs::write(&script, body).expect("write script");
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");

    let client = NativeVncClient {
        kind: VncClientKind::TigerVnc,
        label: "TigerVNC".to_string(),
        launcher: VncLauncher::Program(script),
    };
    let raw = base_target("vnc.remote.internal", 5907, VncSecurity::SshTunnel);
    let validated = ValidatedVncTarget::validate(&raw).expect("valid");
    let vnc_tunnel = VncTunnel {
        target: ProxiedTarget {
            target: SshTarget {
                host: "127.0.0.1".to_string(),
                port: ssh.addr.port(),
                username: "tester".to_string(),
                auth: SshAuth::Password {
                    password: "ssh-secret".to_string(),
                },
                jumps: Vec::new(),
            },
            proxy_command: None,
        },
        trusted_fingerprint: None,
        storage: None,
    };

    tokio::time::timeout(
        TEST_TIMEOUT,
        launch_native(
            &client,
            &validated,
            &raw,
            None,
            None,
            None,
            Some(&vnc_tunnel),
            &known_hosts,
            None,
        ),
    )
    .await
    .expect("launch timeout")
    .expect("launched");

    // Wait for fake viewer to report the local forward endpoint
    let deadline = tokio::time::Instant::now() + TEST_TIMEOUT;
    while !endpoint_file.exists() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "endpoint not written"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let endpoint = std::fs::read_to_string(&endpoint_file)
        .expect("read endpoint")
        .trim()
        .to_string();
    assert!(
        endpoint.starts_with("127.0.0.1:"),
        "viewer must point at 127.0.0.1:<port>, got {endpoint}"
    );
    let local_port: u16 = endpoint
        .strip_prefix("127.0.0.1:")
        .unwrap()
        .parse()
        .expect("valid port");

    // Connect through the local forward and verify data flows over SSH direct-tcpip
    let mut tcp = tokio::time::timeout(TEST_TIMEOUT, TcpStream::connect(("127.0.0.1", local_port)))
        .await
        .expect("connect timeout")
        .expect("connect to local forward");

    let mut banner = [0u8; 12];
    tokio::time::timeout(TEST_TIMEOUT, tcp.read_exact(&mut banner))
        .await
        .expect("read banner timeout")
        .expect("read banner");
    assert_eq!(&banner, b"RFB 003.008\n");

    tokio::time::timeout(TEST_TIMEOUT, tcp.write_all(b"RFB 003.008\n"))
        .await
        .expect("write reply timeout")
        .expect("write reply");
    let mut echoed = [0u8; 12];
    tokio::time::timeout(TEST_TIMEOUT, tcp.read_exact(&mut echoed))
        .await
        .expect("read echo timeout")
        .expect("read echo");
    assert_eq!(&echoed, b"RFB 003.008\n");
    drop(tcp);

    // Verify SSH server opened direct-tcpip to the remote VNC host:port
    let channels = ssh.channels.lock().expect("channels").clone();
    assert_eq!(channels, vec![("vnc.remote.internal".to_string(), 5907)]);

    // Tell the fake viewer to exit; local forward & SSH connection must close cleanly!
    std::fs::write(&stop_file, "stop").expect("write stop");

    let deadline = tokio::time::Instant::now() + TEST_TIMEOUT;
    while ssh.open_connections.load(Ordering::SeqCst) != 0 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "SSH connection was not closed after viewer exited"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Local forward port should now refuse connections
    assert!(
        TcpStream::connect(("127.0.0.1", local_port)).await.is_err(),
        "local forward listener should be closed after viewer exited"
    );
}

#[cfg(unix)]
fn mock_tunnel(ssh: &MockSsh) -> VncTunnel {
    VncTunnel {
        target: ProxiedTarget {
            target: SshTarget {
                host: "127.0.0.1".to_string(),
                port: ssh.addr.port(),
                username: "tester".to_string(),
                auth: SshAuth::Password {
                    password: "ssh-secret".to_string(),
                },
                jumps: Vec::new(),
            },
            proxy_command: None,
        },
        trusted_fingerprint: None,
        storage: None,
    }
}

/// Starts a mock SSH server, launches a Remmina-kind fake viewer that records its `vnc://` URL and
/// exits 0 at once (as `remmina -c` handing off to a running instance does), and answers the
/// local forward's port.
#[cfg(unix)]
async fn launch_handoff_viewer(idle: Duration) -> (MockSsh, tempfile::TempDir, u16) {
    use std::os::unix::fs::PermissionsExt;

    let ssh = MockSsh::start().await;
    let kh_dir = tempfile::tempdir().expect("tempdir");
    let known_hosts = kh_dir.path().join("known_hosts");
    russh::keys::known_hosts::learn_known_hosts_path(
        "127.0.0.1",
        ssh.addr.port(),
        &ssh.host_key,
        &known_hosts,
    )
    .expect("learn host key");

    let endpoint_file = kh_dir.path().join("endpoint.txt");
    let script = kh_dir.path().join("remmina");
    let body = format!(
        "#!/bin/sh\n\
         for arg in \"$@\"; do last=\"$arg\"; done\n\
         echo \"$last\" > \"{}\"\n\
         exit 0\n",
        endpoint_file.display()
    );
    std::fs::write(&script, body).expect("write script");
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("chmod");

    let client = NativeVncClient {
        kind: VncClientKind::Remmina,
        label: "Remmina".to_string(),
        launcher: VncLauncher::Program(script),
    };
    let raw = base_target("vnc.remote.internal", 5907, VncSecurity::SshTunnel);
    let validated = ValidatedVncTarget::validate(&raw).expect("valid");
    let tunnel = mock_tunnel(&ssh);
    tokio::time::timeout(
        TEST_TIMEOUT,
        launch_native_with_idle_timeout(
            &client,
            &validated,
            &raw,
            None,
            None,
            None,
            Some(&tunnel),
            &known_hosts,
            None,
            idle,
        ),
    )
    .await
    .expect("launch timeout")
    .expect("launched");

    let deadline = tokio::time::Instant::now() + TEST_TIMEOUT;
    let endpoint = loop {
        let text = std::fs::read_to_string(&endpoint_file).unwrap_or_default();
        if text.ends_with('\n') {
            break text.trim().to_string();
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "endpoint not written"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    let port: u16 = endpoint
        .strip_prefix("vnc://127.0.0.1:")
        .unwrap_or_else(|| panic!("viewer must point at vnc://127.0.0.1:<port>, got {endpoint}"))
        .parse()
        .expect("valid port");
    (ssh, kh_dir, port)
}

#[cfg(unix)]
async fn assert_forward_closes(ssh: &MockSsh, port: u16, why: &str) {
    let deadline = tokio::time::Instant::now() + TEST_TIMEOUT;
    while ssh.open_connections.load(Ordering::SeqCst) != 0 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "SSH not closed: {why}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        TcpStream::connect(("127.0.0.1", port)).await.is_err(),
        "local forward still listening: {why}"
    );
}

/// R15 "for the life of the viewer" with launchers that hand off and exit at once (`remmina -c`,
/// macOS `open vnc://`): the forward outlives the launcher process, closes after its last
/// connection ends, and closes after the idle timeout when nobody ever connects.
#[cfg(unix)]
#[tokio::test]
async fn handoff_viewer_keeps_forward_until_last_connection_or_idle_timeout() {
    // Phase 1: the handed-off viewer connects 500 ms after the launcher exited.
    let (ssh, _dir, port) = launch_handoff_viewer(Duration::from_secs(30)).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let mut tcp = tokio::time::timeout(TEST_TIMEOUT, TcpStream::connect(("127.0.0.1", port)))
        .await
        .expect("connect timeout")
        .expect("the forward must still accept after the launcher exited");
    let mut banner = [0u8; 12];
    tokio::time::timeout(TEST_TIMEOUT, tcp.read_exact(&mut banner))
        .await
        .expect("banner timeout")
        .expect("banner");
    assert_eq!(&banner, b"RFB 003.008\n");
    assert_eq!(ssh.open_connections.load(Ordering::SeqCst), 1);
    drop(tcp);
    assert_forward_closes(&ssh, port, "after the last connection ended").await;

    // Phase 2: nobody connects; the forward closes at the idle timeout, not before.
    let idle = Duration::from_millis(1500);
    let started = tokio::time::Instant::now();
    let (ssh, _dir, port) = launch_handoff_viewer(idle).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        ssh.open_connections.load(Ordering::SeqCst),
        1,
        "the forward must not close before the idle timeout"
    );
    assert_forward_closes(&ssh, port, "after the idle timeout").await;
    assert!(started.elapsed() >= idle, "closed before the idle timeout");
}
