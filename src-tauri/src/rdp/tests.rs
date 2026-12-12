//! Native RDP client tests (R15–R17): discovery, `.rdp` output, argv and credential passing,
//! temporary files and their cleanup. Everything here runs on Linux; the Windows credential
//! calls are behind `cfg(windows)` and only their pure parts are tested.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use super::native::*;
use crate::secrets::{MemoryStore, SharedSecrets};

/// A PATH, Flatpak and /Applications that hold exactly the given entries.
#[derive(Default)]
struct FakeProbe {
    programs: HashMap<&'static str, PathBuf>,
    flatpaks: HashSet<&'static str>,
    mac_apps: HashMap<&'static str, PathBuf>,
}

impl FakeProbe {
    fn with_programs(names: &[&'static str]) -> Self {
        let mut probe = Self::default();
        for name in names {
            probe
                .programs
                .insert(name, PathBuf::from(format!("/usr/bin/{name}")));
        }
        probe
    }
}

impl Probe for FakeProbe {
    fn program(&self, name: &str) -> Option<PathBuf> {
        self.programs.get(name).cloned()
    }
    fn flatpak_app(&self, id: &str) -> bool {
        self.flatpaks.contains(id)
    }
    fn mac_app(&self, name: &str) -> Option<PathBuf> {
        self.mac_apps.get(name).cloned()
    }
}

fn found(os: ClientOs, probe: &FakeProbe) -> Option<(ClientKind, String, Launcher)> {
    discover(os, probe).map(|c| (c.kind, c.label, c.launcher))
}

fn program(path: &str) -> Launcher {
    Launcher::Program(PathBuf::from(path))
}

// ---------------------------------------------------------------- discovery (R16)

#[test]
fn linux_discovery_follows_the_prd_order() {
    let all = [
        "thincast-client",
        "xfreerdp3",
        "xfreerdp",
        "remmina",
        "flatpak",
    ];
    let mut probe = FakeProbe::with_programs(&all);
    probe.flatpaks.insert("com.freerdp.FreeRDP");
    probe.flatpaks.insert("org.remmina.Remmina");

    let expected = [
        (
            "thincast-client",
            ClientKind::FreeRdp,
            "Thincast",
            program("/usr/bin/thincast-client"),
        ),
        (
            "xfreerdp3",
            ClientKind::FreeRdp,
            "FreeRDP",
            program("/usr/bin/xfreerdp3"),
        ),
        (
            "xfreerdp",
            ClientKind::FreeRdp,
            "FreeRDP",
            program("/usr/bin/xfreerdp"),
        ),
        (
            "remmina",
            ClientKind::Remmina,
            "Remmina",
            program("/usr/bin/remmina"),
        ),
    ];
    for (name, kind, label, launcher) in expected {
        assert_eq!(
            found(ClientOs::Linux, &probe),
            Some((kind, label.to_string(), launcher)),
            "{name} is the first match"
        );
        probe.programs.remove(name);
    }
    // Only the Flatpaks are left.
    assert_eq!(
        found(ClientOs::Linux, &probe),
        Some((
            ClientKind::FreeRdp,
            "FreeRDP (Flatpak)".to_string(),
            Launcher::Flatpak {
                flatpak: PathBuf::from("/usr/bin/flatpak"),
                app: "com.freerdp.FreeRDP".into()
            }
        ))
    );
    probe.flatpaks.remove("com.freerdp.FreeRDP");
    assert_eq!(
        found(ClientOs::Linux, &probe),
        Some((
            ClientKind::Remmina,
            "Remmina (Flatpak)".to_string(),
            Launcher::Flatpak {
                flatpak: PathBuf::from("/usr/bin/flatpak"),
                app: "org.remmina.Remmina".into()
            }
        ))
    );
    probe.flatpaks.remove("org.remmina.Remmina");
    assert_eq!(found(ClientOs::Linux, &probe), None);
}

#[test]
fn flatpak_apps_need_the_flatpak_program() {
    let mut probe = FakeProbe::default();
    probe.flatpaks.insert("com.freerdp.FreeRDP");
    probe.flatpaks.insert("org.remmina.Remmina");
    assert_eq!(found(ClientOs::Linux, &probe), None);
}

#[test]
fn windows_discovery_finds_mstsc_only() {
    let probe = FakeProbe::with_programs(&["xfreerdp3", "remmina"]);
    assert_eq!(found(ClientOs::Windows, &probe), None);
    let mut probe = FakeProbe::default();
    probe
        .programs
        .insert("mstsc.exe", PathBuf::from(r"C:\Windows\System32\mstsc.exe"));
    assert_eq!(
        found(ClientOs::Windows, &probe),
        Some((
            ClientKind::Mstsc,
            "Remote Desktop Connection".to_string(),
            program(r"C:\Windows\System32\mstsc.exe")
        ))
    );
}

#[test]
fn macos_discovery_prefers_thincast_then_windows_app() {
    let mut probe = FakeProbe::with_programs(&["xfreerdp3"]);
    assert_eq!(found(ClientOs::MacOs, &probe), None, "PATH is not searched");
    let app = |name: &str| PathBuf::from(format!("/Applications/{name}.app"));
    probe
        .mac_apps
        .insert("Microsoft Remote Desktop", app("Microsoft Remote Desktop"));
    assert_eq!(
        found(ClientOs::MacOs, &probe),
        Some((
            ClientKind::MacApp,
            "Windows App".to_string(),
            Launcher::Open {
                app: app("Microsoft Remote Desktop")
            }
        ))
    );
    probe.mac_apps.insert("Windows App", app("Windows App"));
    assert_eq!(
        found(ClientOs::MacOs, &probe).map(|f| f.2),
        Some(Launcher::Open {
            app: app("Windows App")
        })
    );
    probe
        .mac_apps
        .insert("Thincast Client", app("Thincast Client"));
    assert_eq!(
        found(ClientOs::MacOs, &probe),
        Some((
            ClientKind::MacApp,
            "Thincast".to_string(),
            Launcher::Open {
                app: app("Thincast Client")
            }
        ))
    );
}

#[cfg(unix)]
fn executable(dir: &Path, name: &str, script: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join(name);
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

#[cfg(unix)]
#[test]
fn the_system_probe_searches_a_fake_path_and_flatpak_roots() {
    let first = tempfile::tempdir().unwrap();
    let second = tempfile::tempdir().unwrap();
    let flatpak_root = tempfile::tempdir().unwrap();
    // Not executable: skipped, as a shell would.
    std::fs::write(first.path().join("xfreerdp3"), "").unwrap();
    let remmina = executable(first.path(), "remmina", "#!/bin/sh\n");
    let xfreerdp = executable(second.path(), "xfreerdp", "#!/bin/sh\n");
    let path = std::env::join_paths([first.path(), second.path()]).unwrap();
    let probe = SystemProbe::new(Some(path), vec![flatpak_root.path().to_path_buf()], vec![]);
    let client = discover(ClientOs::Linux, &probe).unwrap();
    assert_eq!(client.launcher, Launcher::Program(xfreerdp));
    assert_eq!(probe.program("remmina"), Some(remmina));
    assert!(!probe.flatpak_app("com.freerdp.FreeRDP"));
    std::fs::create_dir_all(flatpak_root.path().join("app/com.freerdp.FreeRDP")).unwrap();
    assert!(probe.flatpak_app("com.freerdp.FreeRDP"));
}

#[cfg(unix)]
#[test]
fn an_override_wins_over_discovery_and_is_classified_by_name() {
    let dir = tempfile::tempdir().unwrap();
    let probe = FakeProbe::with_programs(&["xfreerdp3"]);
    let cases = [
        ("xfreerdp", ClientKind::FreeRdp, "FreeRDP"),
        ("sdl-freerdp3", ClientKind::FreeRdp, "FreeRDP"),
        ("thincast-client", ClientKind::FreeRdp, "Thincast"),
        ("remmina", ClientKind::Remmina, "Remmina"),
        ("mstsc.exe", ClientKind::Mstsc, "Remote Desktop Connection"),
        ("my-rdp-client", ClientKind::Generic, "my-rdp-client"),
    ];
    for (name, kind, label) in cases {
        let path = executable(dir.path(), name, "#!/bin/sh\n");
        let client = resolve_client(ClientOs::Linux, Some(path.to_str().unwrap()), &probe).unwrap();
        assert_eq!(
            (client.kind, client.label.as_str(), client.launcher),
            (kind, label, Launcher::Program(path)),
            "{name}"
        );
    }
    // A blank override means "discover".
    let client = resolve_client(ClientOs::Linux, Some("  "), &probe).unwrap();
    assert_eq!(client.launcher, program("/usr/bin/xfreerdp3"));
}

#[test]
fn a_missing_or_relative_override_is_an_error_not_a_fallback() {
    let probe = FakeProbe::with_programs(&["xfreerdp3"]);
    for path in ["/nonexistent/xfreerdp3", "xfreerdp3", "bin/xfreerdp3"] {
        let err = resolve_client(ClientOs::Linux, Some(path), &probe).unwrap_err();
        assert!(
            matches!(&err, NativeError::ClientNotFound { path: p } if p == path),
            "{path}: {err:?}"
        );
    }
}

#[test]
fn no_client_is_a_clear_error() {
    let err = resolve_client(ClientOs::Linux, None, &FakeProbe::default()).unwrap_err();
    assert!(matches!(err, NativeError::NoClient));
    assert_eq!(
        err.to_string(),
        "No RDP client found. Install FreeRDP 3 (xfreerdp3) or set a client in Settings → Connections."
    );
    assert_eq!(
        serde_json::to_value(&err).unwrap(),
        serde_json::json!({"kind": "noClient"})
    );
}

#[test]
fn client_info_names_the_client_for_the_ui() {
    let client = NativeClient {
        kind: ClientKind::FreeRdp,
        label: "FreeRDP (Flatpak)".into(),
        launcher: Launcher::Flatpak {
            flatpak: PathBuf::from("/usr/bin/flatpak"),
            app: "com.freerdp.FreeRDP".into(),
        },
    };
    assert_eq!(
        serde_json::to_value(client.info()).unwrap(),
        serde_json::json!({"label": "FreeRDP (Flatpak)", "path": "flatpak run com.freerdp.FreeRDP"})
    );
}

// ---------------------------------------------------------------- request and validation

fn full_target() -> NativeTarget {
    serde_json::from_value(serde_json::json!({
        "type": "rdp",
        "host": "desk.example",
        "port": 3390,
        "username": "alice",
        "domain": "CORP",
        "adminSession": true,
        "resolution": {"width": 1920, "height": 1080},
        "scale": 150,
        "mode": "native",
        "performance": "lan",
        "clipboard": false,
        "audio": true,
        "allowNonNla": false,
        "gateway": "gw.example:443",
        "gatewayUser": "CORP\\gw"
    }))
    .unwrap()
}

/// [`full_target`] whose gateway user is the session's own user: FreeRDP reuses the session's
/// credentials for the gateway, so it can be launched.
fn freerdp_target() -> NativeTarget {
    let mut json = serde_json::json!({
        "host": "desk.example",
        "port": 3390,
        "username": "alice",
        "domain": "CORP",
        "adminSession": true,
        "resolution": {"width": 1920, "height": 1080},
        "scale": 150,
        "performance": "lan",
        "clipboard": false,
        "audio": true,
        "allowNonNla": false,
        "gateway": "gw.example:443",
        "gatewayUser": "CORP\\alice"
    });
    serde_json::from_value(json.take()).unwrap()
}

fn host_only() -> NativeTarget {
    serde_json::from_value(serde_json::json!({"host": "h.example"})).unwrap()
}

fn target_with(field: &str, value: serde_json::Value) -> NativeTarget {
    let mut json = serde_json::json!({"host": "h.example", "username": "u"});
    json[field] = value;
    serde_json::from_value(json).unwrap()
}

fn invalid_field(target: NativeTarget) -> &'static str {
    match target.validate() {
        Err(NativeError::InvalidField { field, .. }) => field,
        Err(other) => panic!("unexpected error {other:?}"),
        Ok(_) => panic!("accepted"),
    }
}

#[test]
fn control_characters_are_rejected_in_every_text_field() {
    let bad = [
        "a\rb",
        "a\nb",
        "a\r\nb",
        "a\tb",
        "a\0b",
        "a\u{7f}b",
        "a\u{85}b",
        "a\u{2028}b",
        "a\u{2029}b",
        "a\u{1b}b",
    ];
    for field in ["host", "username", "domain", "gateway", "gatewayUser"] {
        for value in bad {
            assert_eq!(
                invalid_field(target_with(field, value.into())),
                field,
                "{field} {value:?}"
            );
        }
    }
}

#[test]
fn values_that_could_inject_options_are_rejected() {
    let cases = [
        ("host", "h.example /p:x"),
        ("host", "-h.example"),
        ("host", "/h.example"),
        ("host", "h.example:3389"),
        ("host", "h,example"),
        ("host", ""),
        ("username", "CORP\\alice"),
        ("domain", "CORP\\X"),
        ("domain", "a@b"),
        ("gateway", "gw.example,p:secret"),
        ("gateway", "gw.example:0"),
        ("gateway", "gw.example:65536"),
        ("gateway", "gw example"),
        ("gatewayUser", "gw,p:secret"),
    ];
    for (field, value) in cases {
        assert_eq!(
            invalid_field(target_with(field, value.into())),
            field,
            "{field} {value:?}"
        );
    }
}

#[test]
fn numbers_and_choices_are_range_checked() {
    use serde_json::json;
    let cases = [
        ("port", json!(0)),
        ("port", json!(65536)),
        ("resolution", json!({"width": 199, "height": 600})),
        ("resolution", json!({"width": 800, "height": 8193})),
        ("resolution", json!("full")),
        ("scale", json!(110)),
        ("performance", json!("wan")),
    ];
    for (field, value) in cases {
        assert_eq!(
            invalid_field(target_with(field, value.clone())),
            field,
            "{field} {value}"
        );
    }
}

#[test]
fn empty_optional_text_counts_as_absent() {
    let target: NativeTarget = serde_json::from_value(
        serde_json::json!({"host": "h.example", "username": "", "domain": "", "gateway": "", "gatewayUser": ""}),
    )
    .unwrap();
    let conn = target.validate().unwrap();
    assert_eq!(rdp_file(&conn), rdp_file(&host_only().validate().unwrap()));
}

#[test]
fn password_endpoint_uses_the_r18_form() {
    assert_eq!(
        password_endpoint(&full_target().validate().unwrap()).as_deref(),
        Some(r"rdp:CORP\alice@desk.example:3390")
    );
    let conn = target_with("port", 3389.into()).validate().unwrap();
    assert_eq!(
        password_endpoint(&conn).as_deref(),
        Some("rdp:u@h.example:3389")
    );
    assert_eq!(password_endpoint(&host_only().validate().unwrap()), None);
}

// ---------------------------------------------------------------- .rdp file (R17)

#[test]
fn rdp_file_maps_every_field() {
    let conn = full_target().validate().unwrap();
    let expected = [
        "full address:s:desk.example:3390",
        "username:s:alice",
        "domain:s:CORP",
        "administrative session:i:1",
        "screen mode id:i:1",
        "dynamic resolution:i:0",
        "desktopwidth:i:1920",
        "desktopheight:i:1080",
        "desktopscalefactor:i:150",
        "connection type:i:6",
        "networkautodetect:i:0",
        "redirectclipboard:i:0",
        "audiomode:i:0",
        "gatewayhostname:s:gw.example:443",
        "gatewayusagemethod:i:1",
        "gatewayprofileusagemethod:i:1",
        r"gatewayusername:s:CORP\gw",
        "enablecredsspsupport:i:1",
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
    ];
    let expected: String = expected.iter().map(|line| format!("{line}\r\n")).collect();
    assert_eq!(rdp_file(&conn), expected);
}

#[test]
fn rdp_file_of_a_host_only_session_uses_the_r1_defaults() {
    let conn = host_only().validate().unwrap();
    let expected = [
        "full address:s:h.example:3389",
        "administrative session:i:0",
        "screen mode id:i:1",
        "dynamic resolution:i:1",
        "connection type:i:7",
        "networkautodetect:i:1",
        "redirectclipboard:i:1",
        "audiomode:i:2",
        "gatewayusagemethod:i:0",
        "enablecredsspsupport:i:1",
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
    ];
    let expected: String = expected.iter().map(|line| format!("{line}\r\n")).collect();
    assert_eq!(rdp_file(&conn), expected);
}

#[test]
fn rdp_file_maps_performance_and_ipv6() {
    let perf = |value: &str| {
        let conn = target_with("performance", value.into()).validate().unwrap();
        let file = rdp_file(&conn);
        file.lines()
            .find(|l| l.starts_with("connection type:"))
            .unwrap()
            .to_string()
    };
    assert_eq!(perf("auto"), "connection type:i:7");
    assert_eq!(perf("lan"), "connection type:i:6");
    assert_eq!(perf("broadband"), "connection type:i:4");
    assert_eq!(perf("low"), "connection type:i:2");

    for host in ["fe80::1", "[fe80::1]"] {
        let conn = target_with("host", host.into()).validate().unwrap();
        assert!(
            rdp_file(&conn).starts_with("full address:s:[fe80::1]:3389\r\n"),
            "{host}"
        );
    }
}

#[test]
fn rdp_file_keys_are_an_allow_list_and_never_carry_a_password() {
    for conn in [
        full_target().validate().unwrap(),
        host_only().validate().unwrap(),
    ] {
        let file = rdp_file(&conn);
        for line in file.split_terminator("\r\n") {
            assert!(!line.contains('\r') && !line.contains('\n'), "{line:?}");
            let key = line.split(':').next().unwrap();
            assert!(RDP_KEYS.contains(&key), "{key} is not allowed");
        }
        assert!(!file.to_lowercase().contains("password"));
    }
    assert!(!RDP_KEYS.iter().any(|k| k.contains("password")));
}

#[test]
fn rdp_files_are_utf16_with_a_bom_for_mstsc_and_utf8_elsewhere() {
    let text = "username:s:Zoë\r\n";
    let mut utf16 = vec![0xff, 0xfe];
    for unit in text.encode_utf16() {
        utf16.extend_from_slice(&unit.to_le_bytes());
    }
    assert_eq!(encode_rdp_file(text, ClientKind::Mstsc), utf16);
    for kind in [
        ClientKind::Remmina,
        ClientKind::MacApp,
        ClientKind::Generic,
        ClientKind::FreeRdp,
    ] {
        assert_eq!(encode_rdp_file(text, kind), text.as_bytes(), "{kind:?}");
    }
}

// ---------------------------------------------------------------- argv and credentials (R17)

const PASSWORD: &str = "s3cr3t-Pa55";

fn password() -> Option<Password> {
    Some(Password::from(PASSWORD.to_string()))
}

fn args(plan: &LaunchPlan) -> Vec<String> {
    plan.command()
        .get_args()
        .map(|a| a.to_str().unwrap().to_string())
        .collect()
}

fn client(kind: ClientKind, launcher: Launcher) -> NativeClient {
    NativeClient {
        kind,
        label: "x".into(),
        launcher,
    }
}

fn assert_no_secret_in_argv(plan: &LaunchPlan) {
    let cmd = plan.command();
    assert!(
        !cmd.get_program().to_string_lossy().contains(PASSWORD),
        "program"
    );
    for arg in cmd.get_args() {
        let arg = arg.to_string_lossy();
        assert!(!arg.contains(PASSWORD), "{arg}");
        assert!(!arg.to_lowercase().starts_with("/p:"), "{arg}");
        assert!(!arg.contains(",p:"), "{arg}");
    }
    for (_, value) in cmd.get_envs() {
        assert!(
            !value
                .unwrap_or_default()
                .to_string_lossy()
                .contains(PASSWORD)
        );
    }
}

#[test]
fn freerdp_gets_values_as_separate_argv_and_the_password_on_stdin() {
    let conn = freerdp_target().validate().unwrap();
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp3"));
    let plan = plan_launch(&freerdp, &conn, None, password(), FreeRdpMajor::V3).unwrap();
    assert_eq!(plan.command().get_program(), "/usr/bin/xfreerdp3");
    assert_eq!(
        args(&plan),
        [
            "/v:desk.example:3390",
            "/u:alice",
            "/d:CORP",
            "/from-stdin:force",
            "/cert:tofu",
            "/sec:nla",
            "/admin",
            "/size:1920x1080",
            "/scale-desktop:150",
            "/network:lan",
            "-clipboard",
            "/sound",
            "/gateway:g:gw.example:443",
        ]
    );
    // The gateway user is the session's: no `u:`, so FreeRDP signs in to the gateway with the
    // session's credentials and reads only the password from stdin.
    assert_eq!(
        plan.stdin().map(|s| s.to_vec()),
        Some(format!("{PASSWORD}\n").into_bytes())
    );
    assert!(plan.windows_credential().is_none());
    assert!(!plan.needs_file());
    assert!(plan.passes_password());
    assert_no_secret_in_argv(&plan);
}

#[test]
fn freerdp_2_gets_its_own_gateway_and_certificate_options() {
    let conn = freerdp_target().validate().unwrap();
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp"));
    let plan = plan_launch(&freerdp, &conn, None, password(), FreeRdpMajor::V2).unwrap();
    assert_eq!(
        args(&plan),
        [
            "/v:desk.example:3390",
            "/u:alice",
            "/d:CORP",
            "/from-stdin:force",
            "/cert-tofu",
            "/sec:nla",
            "/admin",
            "/size:1920x1080",
            "/scale-desktop:150",
            "/network:lan",
            "-clipboard",
            "/sound",
            "/g:gw.example:443",
        ]
    );
    assert_eq!(
        plan.stdin().map(|s| s.to_vec()),
        Some(format!("{PASSWORD}\n").into_bytes())
    );
    assert_no_secret_in_argv(&plan);

    // A gateway without a user: no `/gu:`, and no gateway password line.
    let mut json =
        serde_json::json!({"host": "h.example", "username": "u", "gateway": "[fe80::1]:443"});
    let conn: NativeTarget = serde_json::from_value(json.take()).unwrap();
    let conn = conn.validate().unwrap();
    for (major, gateway) in [
        (FreeRdpMajor::V2, "/g:[fe80::1]:443"),
        (FreeRdpMajor::V3, "/gateway:g:[fe80::1]:443"),
    ] {
        let plan = plan_launch(&freerdp, &conn, None, password(), major).unwrap();
        let got = args(&plan);
        assert_eq!(got.last().map(String::as_str), Some(gateway), "{major:?}");
        assert!(!got.iter().any(|a| a.starts_with("/gu:")), "{major:?}");
        assert_eq!(
            plan.stdin().map(|s| s.to_vec()),
            Some(format!("{PASSWORD}\n").into_bytes())
        );
    }
}

#[test]
fn freerdp_always_names_the_domain_so_stdin_is_only_the_password() {
    // No domain: an explicit empty `/d:` keeps FreeRDP from asking for one on stdin.
    let conn = target_with("port", 3389.into()).validate().unwrap();
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp"));
    for (major, cert) in [
        (FreeRdpMajor::V2, "/cert-tofu"),
        (FreeRdpMajor::V3, "/cert:tofu"),
    ] {
        let plan = plan_launch(&freerdp, &conn, None, password(), major).unwrap();
        assert_eq!(
            args(&plan),
            [
                "/v:h.example:3389",
                "/u:u",
                "/d:",
                "/from-stdin:force",
                cert,
                "/sec:nla",
                "/dynamic-resolution",
                "/network:auto",
                "+clipboard",
                "/audio-mode:2",
            ]
        );
        assert_eq!(
            plan.stdin().map(|s| s.to_vec()),
            Some(format!("{PASSWORD}\n").into_bytes())
        );
        assert_no_secret_in_argv(&plan);
    }
}

#[test]
fn freerdp_without_a_user_name_or_password_is_refused() {
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp3"));
    let conn = target_with("port", 3389.into()).validate().unwrap();
    for missing in [None, Some(Password::from(String::new()))] {
        let err = plan_launch(&freerdp, &conn, None, missing, FreeRdpMajor::V3)
            .err()
            .unwrap();
        assert!(matches!(err, NativeError::PasswordRequired), "{err:?}");
        assert_eq!(
            serde_json::to_value(&err).unwrap(),
            serde_json::json!({"kind": "passwordRequired"})
        );
    }
    // No user name: the password cannot be used, and FreeRDP cannot ask for the name.
    let conn = host_only().validate().unwrap();
    for pw in [None, password()] {
        let err = plan_launch(&freerdp, &conn, None, pw, FreeRdpMajor::V3)
            .err()
            .unwrap();
        assert_eq!(
            serde_json::to_value(&err).unwrap(),
            serde_json::json!({"kind": "usernameRequired"})
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn a_freerdp_launch_without_a_password_starts_nothing() {
    let bin = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let launch_dir = tempfile::tempdir().unwrap();
    let fake = fake_freerdp(bin.path(), "xfreerdp3", "3.5.1", out.path());
    let freerdp = client(ClientKind::FreeRdp, Launcher::Program(fake));
    let conn = target_with("port", 3389.into()).validate().unwrap();
    let err = launch(&freerdp, &conn, None, launch_dir.path())
        .await
        .err()
        .unwrap();
    assert!(matches!(err, NativeError::PasswordRequired), "{err:?}");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!out.path().join("argv").exists(), "the client was started");
}

#[test]
fn freerdp_brackets_ipv6_hosts() {
    let conn = target_with("host", "fe80::1".into()).validate().unwrap();
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp3"));
    let plan = plan_launch(&freerdp, &conn, None, password(), FreeRdpMajor::V3).unwrap();
    assert_eq!(args(&plan)[0], "/v:[fe80::1]:3389");
}

#[test]
fn a_bare_ipv6_gateway_is_accepted_like_the_host() {
    let cases = [
        ("fe80::1", "[fe80::1]"),
        ("[fe80::1]", "[fe80::1]"),
        ("[fe80::1]:443", "[fe80::1]:443"),
        ("2001:db8::443", "[2001:db8::443]"),
    ];
    for (gateway, expected) in cases {
        let conn = target_with("gateway", gateway.into()).validate().unwrap();
        let file = rdp_file(&conn);
        assert!(
            file.contains(&format!("\r\ngatewayhostname:s:{expected}\r\n")),
            "{gateway}: {file}"
        );
    }
    for bad in [
        "fe80::zz",
        "[fe80::1",
        "fe80::1]",
        "[fe80::1]443",
        "[gw.example]:443",
    ] {
        assert_eq!(
            invalid_field(target_with("gateway", bad.into())),
            "gateway",
            "{bad}"
        );
    }
}

#[test]
fn a_password_with_a_line_break_is_refused_without_echoing_it() {
    let conn = target_with("port", 3389.into()).validate().unwrap();
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp3"));
    let err = plan_launch(
        &freerdp,
        &conn,
        None,
        Some(Password::from("abc\ndef".to_string())),
        FreeRdpMajor::V3,
    )
    .err()
    .unwrap();
    assert!(matches!(
        err,
        NativeError::InvalidField {
            field: "password",
            ..
        }
    ));
    let shown = format!("{err} {err:?} {}", serde_json::to_string(&err).unwrap());
    assert!(!shown.contains("abc") && !shown.contains("def"), "{shown}");
}

#[test]
fn flatpak_freerdp_runs_through_flatpak_with_the_same_arguments() {
    let conn = freerdp_target().validate().unwrap();
    let flatpak = client(
        ClientKind::FreeRdp,
        Launcher::Flatpak {
            flatpak: PathBuf::from("/usr/bin/flatpak"),
            app: "com.freerdp.FreeRDP".into(),
        },
    );
    let plan = plan_launch(&flatpak, &conn, None, password(), FreeRdpMajor::V3).unwrap();
    assert_eq!(plan.command().get_program(), "/usr/bin/flatpak");
    let got = args(&plan);
    assert_eq!(
        &got[..3],
        ["run", "com.freerdp.FreeRDP", "/v:desk.example:3390"]
    );
    assert!(got.contains(&"/from-stdin:force".to_string()));
    assert!(plan.stdin().is_some());
    assert_no_secret_in_argv(&plan);
}

#[test]
fn mstsc_gets_the_rdp_file_and_a_session_credential() {
    let conn = full_target().validate().unwrap();
    let mstsc = client(ClientKind::Mstsc, program(r"C:\Windows\System32\mstsc.exe"));
    let file = Path::new(r"C:\Users\a\AppData\Local\dev.plexusterm.app\rdp-launch\x.rdp");
    let plan = plan_launch(&mstsc, &conn, Some(file), password(), FreeRdpMajor::V3).unwrap();
    assert_eq!(args(&plan), [file.to_str().unwrap(), "/admin"]);
    assert!(plan.needs_file());
    assert!(plan.stdin().is_none());
    let credential = plan.windows_credential().unwrap();
    assert_eq!(credential.target(), "TERMSRV/desk.example");
    assert_eq!(credential.username(), r"CORP\alice");
    assert_eq!(
        *credential.password_utf16(),
        PASSWORD.encode_utf16().collect::<Vec<_>>()
    );
    assert!(!format!("{:?}", credential).contains(PASSWORD));
    assert_no_secret_in_argv(&plan);

    // Without a domain the user name stands alone; without a password nothing is written.
    let conn = target_with("port", 3389.into()).validate().unwrap();
    let plan = plan_launch(&mstsc, &conn, Some(file), password(), FreeRdpMajor::V3).unwrap();
    assert_eq!(plan.windows_credential().unwrap().username(), "u");
    assert_eq!(args(&plan), [file.to_str().unwrap()]);
    let plan = plan_launch(&mstsc, &conn, Some(file), None, FreeRdpMajor::V3).unwrap();
    assert!(plan.windows_credential().is_none());
    assert!(!plan.passes_password());
}

#[test]
fn remmina_mac_and_unknown_clients_never_receive_the_password() {
    let conn = full_target().validate().unwrap();
    let file = Path::new("/run/user/1000/plexusterm-rdp/plexusterm-abc.rdp");
    let f = file.to_str().unwrap();
    let cases = [
        (
            client(ClientKind::Remmina, program("/usr/bin/remmina")),
            "/usr/bin/remmina",
            vec!["-c", f],
        ),
        (
            client(
                ClientKind::Remmina,
                Launcher::Flatpak {
                    flatpak: PathBuf::from("/usr/bin/flatpak"),
                    app: "org.remmina.Remmina".into(),
                },
            ),
            "/usr/bin/flatpak",
            vec![
                "run",
                "--file-forwarding",
                "org.remmina.Remmina",
                "-c",
                "@@",
                f,
                "@@",
            ],
        ),
        (
            client(
                ClientKind::MacApp,
                Launcher::Open {
                    app: PathBuf::from("/Applications/Windows App.app"),
                },
            ),
            "/usr/bin/open",
            vec!["-W", "-a", "/Applications/Windows App.app", f],
        ),
        (
            client(ClientKind::Generic, program("/opt/rdp/client")),
            "/opt/rdp/client",
            vec![f],
        ),
    ];
    for (client, program, expected) in cases {
        let plan = plan_launch(&client, &conn, Some(file), password(), FreeRdpMajor::V3).unwrap();
        assert_eq!(plan.command().get_program(), program);
        assert_eq!(args(&plan), expected, "{program}");
        assert!(plan.needs_file());
        assert!(plan.stdin().is_none());
        assert!(plan.windows_credential().is_none());
        assert!(!plan.passes_password());
        assert_no_secret_in_argv(&plan);
    }
}

#[test]
fn clients_that_need_a_file_refuse_to_plan_without_one() {
    let conn = host_only().validate().unwrap();
    let remmina = client(ClientKind::Remmina, program("/usr/bin/remmina"));
    assert!(plan_launch(&remmina, &conn, None, None, FreeRdpMajor::V3).is_err());
}

#[test]
fn passwords_never_show_in_debug_output() {
    let password = Password::from(PASSWORD.to_string());
    assert!(!format!("{password:?}").contains(PASSWORD));
    let request: NativeLaunchRequest = serde_json::from_value(serde_json::json!({
        "target": {"host": "h.example", "username": "u"},
        "password": PASSWORD,
        "sessionId": "s1",
        "clientPath": "/usr/bin/xfreerdp3"
    }))
    .unwrap();
    assert!(!format!("{request:?}").contains(PASSWORD));
}

// ---------------------------------------------------------------- saved passwords (R18)

#[tokio::test]
async fn the_saved_password_is_used_only_for_its_endpoint() {
    let memory = MemoryStore::shared();
    let store: SharedSecrets = memory.clone();
    let endpoint = r"rdp:CORP\alice@desk.example:3390";
    let value = serde_json::json!({"v": 1, "endpoint": endpoint, "password": "pw"}).to_string();
    store.set("s1", "label", &value).unwrap();
    let conn = full_target().validate().unwrap();
    let got = saved_password(&store, "s1", &conn).await;
    assert_eq!(
        got.as_ref().map(|p| p.expose().to_string()).as_deref(),
        Some("pw")
    );

    // Same session id, other endpoint (the session was edited): never handed out.
    let other = target_with("port", 3389.into()).validate().unwrap();
    assert!(saved_password(&store, "s1", &other).await.is_none());
    assert!(saved_password(&store, "missing", &conn).await.is_none());
    let unavailable: SharedSecrets = Arc::new(crate::secrets::NoStore);
    assert!(saved_password(&unavailable, "s1", &conn).await.is_none());
}

// ---------------------------------------------------------------- temporary files (R17, §9)

#[test]
fn launch_dir_prefers_the_runtime_dir_on_linux() {
    let data = PathBuf::from("/home/a/.local/share/dev.plexusterm.app");
    let runtime = if cfg!(windows) {
        r"C:\run\user\1000"
    } else {
        "/run/user/1000"
    };
    assert_eq!(
        launch_dir_in(
            ClientOs::Linux,
            Some(OsString::from(runtime)),
            Some(data.clone())
        ),
        Some(PathBuf::from(runtime).join("plexusterm-rdp"))
    );
    assert_eq!(
        launch_dir_in(
            ClientOs::Linux,
            Some(OsString::from("relative")),
            Some(data.clone())
        ),
        Some(data.join("rdp-launch"))
    );
    assert_eq!(
        launch_dir_in(ClientOs::Linux, None, Some(data.clone())),
        Some(data.join("rdp-launch"))
    );
    for os in [ClientOs::Windows, ClientOs::MacOs] {
        assert_eq!(
            launch_dir_in(
                os,
                Some(OsString::from(runtime)),
                Some(data.clone())
            ),
            Some(data.join("rdp-launch"))
        );
    }
    assert_eq!(launch_dir_in(ClientOs::Windows, None, None), None);
}

#[cfg(unix)]
fn mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    std::fs::symlink_metadata(path)
        .unwrap()
        .permissions()
        .mode()
        & 0o777
}

#[cfg(unix)]
#[test]
fn rdp_files_are_private_random_and_exclusive() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("nested").join("plexusterm-rdp");
    prepare_dir(&dir).unwrap();
    assert_eq!(mode(&dir), 0o700);
    let first = write_rdp_file(&dir, b"full address:s:h:3389\r\n").unwrap();
    let second = write_rdp_file(&dir, b"x").unwrap();
    assert_ne!(first, second);
    assert_eq!(first.parent(), Some(dir.as_path()));
    for path in [&first, &second] {
        assert_eq!(mode(path), 0o600, "{path:?}");
        let name = path.file_name().unwrap().to_str().unwrap();
        assert!(
            name.starts_with("plexusterm-") && name.ends_with(".rdp"),
            "{name}"
        );
        // At least 16 random characters.
        assert!(
            name.len() >= "plexusterm-".len() + 16 + ".rdp".len(),
            "{name}"
        );
    }
    assert_eq!(std::fs::read(&first).unwrap(), b"full address:s:h:3389\r\n");
}

#[cfg(unix)]
#[test]
fn an_existing_launch_dir_is_tightened_and_a_symlink_is_refused() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("open");
    std::fs::create_dir(&dir).unwrap();
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    prepare_dir(&dir).unwrap();
    assert_eq!(mode(&dir), 0o700);

    let elsewhere = root.path().join("elsewhere");
    std::fs::create_dir(&elsewhere).unwrap();
    let link = root.path().join("link");
    std::os::unix::fs::symlink(&elsewhere, &link).unwrap();
    assert!(prepare_dir(&link).is_err());
    let file = root.path().join("file");
    std::fs::write(&file, "").unwrap();
    assert!(prepare_dir(&file).is_err());
}

#[test]
fn stale_rdp_files_are_swept_and_fresh_or_foreign_ones_kept() {
    let dir = tempfile::tempdir().unwrap();
    let stale = dir.path().join("plexusterm-old.rdp");
    let fresh = dir.path().join("plexusterm-new.rdp");
    let foreign = dir.path().join("notes.txt");
    for path in [&stale, &fresh, &foreign] {
        std::fs::write(path, "").unwrap();
    }
    let old = std::time::SystemTime::now() - Duration::from_secs(600);
    std::fs::File::options()
        .write(true)
        .open(&stale)
        .unwrap()
        .set_modified(old)
        .unwrap();
    std::fs::File::options()
        .write(true)
        .open(&foreign)
        .unwrap()
        .set_modified(old)
        .unwrap();
    sweep_stale(dir.path(), Duration::from_secs(120));
    assert!(!stale.exists());
    assert!(fresh.exists());
    assert!(foreign.exists());
    // A missing directory is not an error.
    sweep_stale(&dir.path().join("missing"), Duration::from_secs(120));
}

#[cfg(unix)]
#[tokio::test]
async fn the_file_is_deleted_after_the_deadline_while_the_client_runs() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("plexusterm-x.rdp");
    std::fs::write(&file, "").unwrap();
    let child = tokio::process::Command::new("sleep")
        .arg("5")
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let started = std::time::Instant::now();
    let task = tokio::spawn(supervise(
        child,
        Leftovers::new(Some(file.clone()), None),
        Duration::from_millis(100),
        "FreeRDP".into(),
        None,
    ));
    while file.exists() && started.elapsed() < Duration::from_secs(3) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(!file.exists());
    assert!(started.elapsed() < Duration::from_secs(3));
    task.abort();
}

#[cfg(unix)]
#[tokio::test]
async fn the_file_is_deleted_when_the_client_exits_first() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("plexusterm-y.rdp");
    std::fs::write(&file, "").unwrap();
    let child = tokio::process::Command::new("true").spawn().unwrap();
    let note = tokio::time::timeout(
        Duration::from_secs(5),
        supervise(
            child,
            Leftovers::new(Some(file.clone()), None),
            CLEANUP_AFTER,
            "FreeRDP".into(),
            None,
        ),
    )
    .await
    .expect("cleanup waits for the exit, not the 60 s deadline");
    assert!(!file.exists());
    assert_eq!(CLEANUP_AFTER, Duration::from_secs(60));
    assert_eq!(note, None, "a clean exit is not logged");
}

#[cfg(unix)]
fn exit_status(script: &str) -> std::process::ExitStatus {
    std::process::Command::new("sh")
        .args(["-c", script])
        .status()
        .unwrap()
}

#[cfg(unix)]
#[tokio::test]
async fn an_early_failed_exit_is_logged_with_its_exit_code() {
    let child = tokio::process::Command::new("sh")
        .args(["-c", "exit 3"])
        .spawn()
        .unwrap();
    let note = tokio::time::timeout(
        Duration::from_secs(5),
        supervise(
            child,
            Leftovers::new(None, None),
            CLEANUP_AFTER,
            "FreeRDP".into(),
            None,
        ),
    )
    .await
    .unwrap()
    .expect("an early failure is logged");
    assert!(note.starts_with("rdp: FreeRDP exited after "), "{note}");
    assert!(note.ends_with(" with exit code 3"), "{note}");

    let note = early_exit_note(
        "Thincast",
        exit_status("kill -9 $$"),
        Duration::from_secs(1),
    )
    .expect("a client killed early is logged");
    assert!(
        note.contains("Thincast") && note.contains("signal"),
        "{note}"
    );
    // A clean exit, or a failure once the session has been running a while, is not.
    assert_eq!(
        early_exit_note("FreeRDP", exit_status("exit 0"), Duration::ZERO),
        None
    );
    assert_eq!(
        early_exit_note(
            "FreeRDP",
            exit_status("exit 1"),
            EARLY_EXIT + Duration::from_secs(1)
        ),
        None
    );
}

/// Waits (up to 5 s) for a file a fake client writes last.
#[cfg(unix)]
async fn wait_for(path: &Path) -> bool {
    for _ in 0..250 {
        if path.exists() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    false
}

/// A fake FreeRDP: answers `--version` (counting the runs in `version-runs`), records its argv,
/// then reads stdin the way FreeRDP prompts for what it lacks — the user name without `/u:`,
/// the domain without `/d:`, the password, the gateway password with a gateway user — and
/// records what each prompt got (and any line left unread) in `prompts`.
#[cfg(unix)]
fn fake_freerdp(bin: &Path, name: &str, version: &str, out: &Path) -> PathBuf {
    let script = format!(
        r#"#!/bin/sh
out='{out}'
if [ "$1" = "--version" ]; then
  echo run >> "$out/version-runs"
  echo "This is FreeRDP version {version} ({version})"
  exit 0
fi
hasu=0; hasd=0; gwu=0
for a in "$@"; do
  printf '%s\n' "$a"
  case "$a" in
    /u:*) hasu=1 ;;
    /d:*) hasd=1 ;;
    /gu:*|/gateway:*,u:*) gwu=1 ;;
  esac
done > "$out/argv.tmp"
{{
  if [ $hasu = 0 ]; then IFS= read -r v; printf 'username=%s\n' "$v"; fi
  if [ $hasd = 0 ]; then IFS= read -r v; printf 'domain=%s\n' "$v"; fi
  IFS= read -r v; printf 'password=%s\n' "$v"
  if [ $gwu = 1 ]; then IFS= read -r v; printf 'gateway password=%s\n' "$v"; fi
  if IFS= read -r v; then printf 'unread=%s\n' "$v"; fi
}} > "$out/prompts.tmp"
mv "$out/argv.tmp" "$out/argv"
mv "$out/prompts.tmp" "$out/prompts"
"#,
        out = out.display()
    );
    executable(bin, name, &script)
}

/// FreeRDP 2 and 3, with and without a domain, end to end through `launch`: the password goes
/// only to stdin, is the only thing read from it (FreeRDP never takes it as the domain), and
/// each version gets its own gateway and certificate options.
#[cfg(unix)]
#[tokio::test]
async fn launch_hands_the_password_to_freerdp_on_stdin_only() {
    let with_domain = || freerdp_target().validate().unwrap();
    let without_domain = || target_with("port", 3389.into()).validate().unwrap();
    let cases: [(&str, &str, Connection, &str, &[&str]); 4] = [
        (
            "xfreerdp3",
            "3.5.1",
            with_domain(),
            "password=PW\n",
            &[
                "/d:CORP",
                "/cert:tofu",
                "/sec:nla",
                "/gateway:g:gw.example:443",
            ],
        ),
        (
            "xfreerdp",
            "2.11.5",
            with_domain(),
            "password=PW\n",
            &["/d:CORP", "/cert-tofu", "/sec:nla", "/g:gw.example:443"],
        ),
        (
            "xfreerdp3",
            "3.5.1",
            without_domain(),
            "password=PW\n",
            &["/u:u", "/d:", "/cert:tofu"],
        ),
        (
            "xfreerdp",
            "2.11.5",
            without_domain(),
            "password=PW\n",
            &["/u:u", "/d:", "/cert-tofu"],
        ),
    ];
    for (name, version, conn, prompts, expected_args) in cases {
        let bin = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        let launch_dir = tempfile::tempdir().unwrap();
        let fake = fake_freerdp(bin.path(), name, version, out.path());
        let freerdp = client(ClientKind::FreeRdp, Launcher::Program(fake));
        let launched = launch(&freerdp, &conn, password(), launch_dir.path())
            .await
            .unwrap();
        assert_eq!(launched.credentials, CredentialUse::Passed);
        assert!(wait_for(&out.path().join("prompts")).await, "{name}");
        assert_eq!(
            std::fs::read_to_string(out.path().join("prompts")).unwrap(),
            prompts.replace("PW", PASSWORD),
            "{name} {version}"
        );
        let argv = std::fs::read_to_string(out.path().join("argv")).unwrap();
        let argv: Vec<&str> = argv.lines().collect();
        assert!(argv.contains(&"/from-stdin:force"), "{argv:?}");
        for arg in expected_args {
            assert!(argv.contains(arg), "{name} {version}: {arg} in {argv:?}");
        }
        assert!(!argv.iter().any(|a| a.contains(PASSWORD)));
        let other_gateway = if version.starts_with('2') {
            "/gateway:"
        } else {
            "/g:"
        };
        assert!(
            !argv.iter().any(|a| a.starts_with(other_gateway)),
            "{argv:?}"
        );
        // FreeRDP needs no file: nothing was written.
        assert_eq!(std::fs::read_dir(launch_dir.path()).unwrap().count(), 0);
    }
}

#[test]
fn freerdp_versions_are_read_from_the_name_or_the_version_output() {
    for (name, major) in [
        ("/usr/bin/xfreerdp3", Some(FreeRdpMajor::V3)),
        ("/usr/bin/sdl-freerdp3", Some(FreeRdpMajor::V3)),
        ("/usr/bin/wlfreerdp3", Some(FreeRdpMajor::V3)),
        ("/usr/bin/xfreerdp", None),
        ("/usr/bin/sdl-freerdp", None),
        ("/opt/thincast/thincast-client", None),
        ("/usr/bin/remmina3", None),
    ] {
        assert_eq!(
            FreeRdpMajor::from_program_name(Path::new(name)),
            major,
            "{name}"
        );
    }
    for (text, major) in [
        (
            "This is FreeRDP version 2.11.5 (2.11.5)\n",
            Some(FreeRdpMajor::V2),
        ),
        (
            "This is FreeRDP version 3.34.2 (3.34.2)\n",
            Some(FreeRdpMajor::V3),
        ),
        ("This is FreeRDP version 10.0.0 (x)", Some(FreeRdpMajor::V3)),
        ("This is FreeRDP version 1.2.0", None),
        ("This is FreeRDP version x", None),
        ("Thincast Client 1.1.500", None),
        ("", None),
    ] {
        assert_eq!(FreeRdpMajor::from_version_output(text), major, "{text:?}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn the_freerdp_version_is_detected_with_fakes_and_cached() {
    let bin = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let runs = || {
        std::fs::read_to_string(out.path().join("version-runs"))
            .map(|r| r.lines().count())
            .unwrap_or(0)
    };
    let timeout = Duration::from_secs(5);

    // The version is asked once per program, then cached.
    let v2 = Launcher::Program(fake_freerdp(bin.path(), "xfreerdp", "2.11.5", out.path()));
    assert_eq!(freerdp_major(&v2, timeout).await, FreeRdpMajor::V2);
    assert_eq!(freerdp_major(&v2, timeout).await, FreeRdpMajor::V2);
    assert_eq!(runs(), 1);

    // The name says 3.x: the program is not run.
    let named = Launcher::Program(fake_freerdp(bin.path(), "xfreerdp3", "2.11.5", out.path()));
    assert_eq!(freerdp_major(&named, timeout).await, FreeRdpMajor::V3);
    assert_eq!(runs(), 1);

    let v3_dir = tempfile::tempdir().unwrap();
    let v3 = Launcher::Program(fake_freerdp(
        v3_dir.path(),
        "sdl-freerdp",
        "3.34.2",
        out.path(),
    ));
    assert_eq!(freerdp_major(&v3, timeout).await, FreeRdpMajor::V3);
    assert_eq!(runs(), 2);

    // A Flatpak is asked through `flatpak run <app> --version`.
    let flatpak = executable(
        bin.path(),
        "flatpak",
        "#!/bin/sh\n[ \"$1 $2 $3\" = 'run com.freerdp.FreeRDP --version' ] && echo 'This is FreeRDP version 2.9.0 (2.9.0)'\n",
    );
    let launcher = Launcher::Flatpak {
        flatpak,
        app: "com.freerdp.FreeRDP".into(),
    };
    assert_eq!(freerdp_major(&launcher, timeout).await, FreeRdpMajor::V2);

    // Unknown output, a failing program or one that hangs: an unknown version (FreeRDP 3
    // options, which a FreeRDP 2 refuses at start or reads the same way), and quickly.
    let unknown = executable(bin.path(), "thincast-client", "#!/bin/sh\necho hello\n");
    let hangs = executable(bin.path(), "wlfreerdp", "#!/bin/sh\nexec sleep 5\n");
    let started = std::time::Instant::now();
    for program in [unknown, hangs, bin.path().join("missing")] {
        let launcher = Launcher::Program(program.clone());
        assert_eq!(
            freerdp_major(&launcher, Duration::from_millis(300)).await,
            FreeRdpMajor::Unknown,
            "{program:?}"
        );
    }
    assert!(started.elapsed() < Duration::from_secs(3));
}

/// A program that another writer still holds open fails `exec` with ETXTBSY for a moment (a
/// fake script just written, or a client being updated); the launch waits it out.
#[cfg(unix)]
#[tokio::test]
async fn a_client_still_open_for_writing_is_retried_not_failed() {
    let bin = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let launch_dir = tempfile::tempdir().unwrap();
    let ran = out.path().join("ran");
    let fake = executable(
        bin.path(),
        "remmina",
        &format!("#!/bin/sh\ntouch '{}'\n", ran.display()),
    );
    let writer = std::fs::OpenOptions::new().write(true).open(&fake).unwrap();
    let release = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(100));
        drop(writer);
    });
    let remmina = client(ClientKind::Remmina, Launcher::Program(fake));
    let conn = host_only().validate().unwrap();
    let launched = launch(&remmina, &conn, None, launch_dir.path()).await;
    release.join().unwrap();
    assert!(launched.is_ok(), "{:?}", launched.err());
    assert!(wait_for(&ran).await);
}

/// Remmina gets a private file, which is gone once the client exits.
#[cfg(unix)]
#[tokio::test]
async fn launch_writes_and_then_removes_the_file_for_remmina() {
    let bin = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let launch_root = tempfile::tempdir().unwrap();
    let launch_dir = launch_root.path().join("plexusterm-rdp");
    // Copies the file it was given, keeping its mode (POSIX `cp -p`), before exiting.
    let script = format!(
        "#!/bin/sh\ncp -p \"$2\" '{0}/copy.tmp'\nmv '{0}/copy.tmp' '{0}/copy.rdp'\n",
        out.path().display()
    );
    let fake = executable(bin.path(), "remmina", &script);
    let remmina = client(ClientKind::Remmina, Launcher::Program(fake));
    let conn = full_target().validate().unwrap();
    let launched = launch(&remmina, &conn, password(), &launch_dir)
        .await
        .unwrap();
    assert_eq!(launched.credentials, CredentialUse::Prompt);
    let copy_path = out.path().join("copy.rdp");
    let mut empty = false;
    for _ in 0..250 {
        if copy_path.exists() && std::fs::read_dir(&launch_dir).unwrap().count() == 0 {
            empty = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(empty, "the file is removed once Remmina exits");
    assert_eq!(mode(&copy_path), 0o600);
    let copy = std::fs::read_to_string(&copy_path).unwrap();
    assert_eq!(copy, rdp_file(&conn));
    assert!(!copy.contains(PASSWORD));
    assert_eq!(mode(&launch_dir), 0o700);
}

#[cfg(unix)]
#[tokio::test]
async fn a_client_that_cannot_start_leaves_no_file_behind() {
    let launch_dir = tempfile::tempdir().unwrap();
    // A file that exists (it passed discovery) but cannot be executed.
    let bin = tempfile::tempdir().unwrap();
    let broken = bin.path().join("remmina");
    std::fs::write(&broken, "").unwrap();
    let remmina = client(ClientKind::Remmina, Launcher::Program(broken));
    let conn = host_only().validate().unwrap();
    let err = launch(&remmina, &conn, None, launch_dir.path())
        .await
        .err()
        .unwrap();
    assert!(matches!(err, NativeError::Launch { .. }), "{err:?}");
    assert_eq!(std::fs::read_dir(launch_dir.path()).unwrap().count(), 0);
}

// ---------------------------------------------------------------- Windows credentials (R17)

/// The Windows credential store, faked: records writes and deletes; `existing` plays a
/// credential the user saved for the host, `fails` a store that refuses the write.
#[derive(Default, Clone)]
struct FakeStore {
    existing: bool,
    fails: bool,
    /// Like `fails`, switchable while the store is in use.
    fail_writes: Arc<std::sync::atomic::AtomicBool>,
    log: Arc<std::sync::Mutex<Vec<String>>>,
}

impl FakeStore {
    fn log(&self) -> Vec<String> {
        self.log.lock().unwrap().clone()
    }
}

impl CredentialStore for FakeStore {
    fn write(&self, credential: &WindowsCredential) -> std::io::Result<Written> {
        if self.fails || self.fail_writes.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(std::io::Error::other("the credential store is locked"));
        }
        if self.existing {
            return Ok(Written::KeptExisting);
        }
        self.log
            .lock()
            .unwrap()
            .push(format!("write {}", credential.target()));
        Ok(Written::Ours)
    }

    fn delete(&self, target: &str) {
        self.log.lock().unwrap().push(format!("delete {target}"));
    }
}

fn mstsc_credential(host: &str) -> WindowsCredential {
    let conn = target_with("host", host.into()).validate().unwrap();
    let mstsc = client(ClientKind::Mstsc, program("/usr/bin/mstsc"));
    plan_launch(
        &mstsc,
        &conn,
        Some(Path::new("/tmp/x.rdp")),
        password(),
        FreeRdpMajor::V3,
    )
    .unwrap()
    .into_windows_credential()
    .unwrap()
}

#[test]
fn two_mstsc_launches_to_one_host_keep_the_credential_until_both_end() {
    let store = FakeStore::default();
    let leases = CredentialLeases::new(Box::new(store.clone()));
    let first = leases.acquire(&mstsc_credential("h.example")).unwrap();
    let second = leases.acquire(&mstsc_credential("h.example")).unwrap();
    let other = leases.acquire(&mstsc_credential("o.example")).unwrap();
    assert!(first.is_some() && second.is_some() && other.is_some());
    drop(first);
    assert!(
        !store.log().iter().any(|l| l.starts_with("delete")),
        "{:?}",
        store.log()
    );
    drop(other);
    drop(second);
    assert_eq!(
        store.log(),
        [
            "write TERMSRV/h.example",
            "write TERMSRV/h.example",
            "write TERMSRV/o.example",
            "delete TERMSRV/o.example",
            "delete TERMSRV/h.example",
        ]
    );
    // A later launch starts a new lease.
    drop(leases.acquire(&mstsc_credential("h.example")).unwrap());
    assert_eq!(store.log().last().unwrap(), "delete TERMSRV/h.example");
}

/// `mstsc` end to end (a fake one): the user's own credential is never overwritten and the
/// result says it is used; PlexusTerm's own one is deleted once the client exits.
#[cfg(unix)]
#[tokio::test]
async fn mstsc_reports_an_existing_user_credential_and_cleans_up_its_own() {
    let bin = tempfile::tempdir().unwrap();
    let launch_dir = tempfile::tempdir().unwrap();
    let fake = executable(bin.path(), "mstsc", "#!/bin/sh\n");
    let mstsc = client(ClientKind::Mstsc, Launcher::Program(fake));
    let conn = full_target().validate().unwrap();

    let existing = FakeStore {
        existing: true,
        ..FakeStore::default()
    };
    let leases = CredentialLeases::new(Box::new(existing.clone()));
    let launched = launch_with(&mstsc, &conn, password(), launch_dir.path(), Some(&leases))
        .await
        .unwrap();
    assert_eq!(launched.credentials, CredentialUse::Existing);
    assert_eq!(
        serde_json::to_value(launched.credentials).unwrap(),
        serde_json::json!("existing")
    );
    assert!(existing.log().is_empty());

    let ours = FakeStore::default();
    let leases = CredentialLeases::new(Box::new(ours.clone()));
    let launched = launch_with(&mstsc, &conn, password(), launch_dir.path(), Some(&leases))
        .await
        .unwrap();
    assert_eq!(launched.credentials, CredentialUse::Passed);
    let mut deleted = false;
    for _ in 0..250 {
        if ours.log().len() == 2 {
            deleted = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(deleted, "{:?}", ours.log());
    assert_eq!(
        ours.log(),
        ["write TERMSRV/desk.example", "delete TERMSRV/desk.example"]
    );

    // No password: nothing is written and the client asks.
    let launched = launch_with(&mstsc, &conn, None, launch_dir.path(), Some(&leases))
        .await
        .unwrap();
    assert_eq!(launched.credentials, CredentialUse::Prompt);
    assert_eq!(ours.log().len(), 2);
}

// ---------------------------------------------------------------- regression tests (verifier)

#[test]
fn injected_rdp_keys_stay_inside_their_value() {
    let injected = "bob:s:x password 51:b:AA";
    let conn = target_with("username", injected.into()).validate().unwrap();
    let file = rdp_file(&conn);
    let lines: Vec<&str> = file.split_terminator("\r\n").collect();
    assert!(lines.contains(&format!("username:s:{injected}").as_str()));
    for line in &lines {
        let key = line.split(':').next().unwrap();
        assert!(RDP_KEYS.contains(&key), "{line}");
        assert!(!line.starts_with("password"), "{line}");
    }
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp3"));
    let plan = plan_launch(&freerdp, &conn, None, password(), FreeRdpMajor::V3).unwrap();
    assert!(args(&plan).contains(&format!("/u:{injected}")));
}

#[test]
fn unicode_line_breaks_are_rejected_in_every_text_field() {
    for field in ["host", "username", "domain", "gateway", "gatewayUser"] {
        for value in ["a\r\npassword 51:b:00", "a\u{85}b", "a\u{2028}b"] {
            assert_eq!(
                invalid_field(target_with(field, value.into())),
                field,
                "{field} {value:?}"
            );
        }
    }
}

#[tokio::test]
async fn errors_never_carry_the_password() {
    let freerdp = client(ClientKind::FreeRdp, program("/nonexistent/xfreerdp3"));
    let with_user = target_with("port", 3389.into()).validate().unwrap();
    let mut errors = vec![
        plan_launch(
            &freerdp,
            &with_user,
            None,
            Some(Password::from(format!("{PASSWORD}\nmore"))),
            FreeRdpMajor::V3,
        )
        .err()
        .unwrap(),
        plan_launch(&freerdp, &with_user, None, None, FreeRdpMajor::V3)
            .err()
            .unwrap(),
        plan_launch(
            &freerdp,
            &host_only().validate().unwrap(),
            None,
            password(),
            FreeRdpMajor::V3,
        )
        .err()
        .unwrap(),
    ];
    let dir = tempfile::tempdir().unwrap();
    errors.push(
        launch(&freerdp, &with_user, password(), dir.path())
            .await
            .err()
            .unwrap(),
    );
    let failing = CredentialLeases::new(Box::new(FakeStore {
        fails: true,
        ..FakeStore::default()
    }));
    let mstsc = client(ClientKind::Mstsc, program("/nonexistent/mstsc"));
    errors.push(
        launch_with(&mstsc, &with_user, password(), dir.path(), Some(&failing))
            .await
            .err()
            .unwrap(),
    );
    let other_gateway_user: NativeTarget = serde_json::from_value(serde_json::json!({
        "host": "h.example", "username": "u", "gateway": "gw.example", "gatewayUser": "gw"
    }))
    .unwrap();
    errors.push(
        plan_launch(
            &freerdp,
            &other_gateway_user.validate().unwrap(),
            None,
            password(),
            FreeRdpMajor::V3,
        )
        .err()
        .unwrap(),
    );
    let kinds: Vec<String> = errors
        .iter()
        .map(|e| serde_json::to_value(e).unwrap()["kind"].to_string())
        .collect();
    assert_eq!(
        kinds,
        [
            "\"invalidField\"",
            "\"passwordRequired\"",
            "\"usernameRequired\"",
            "\"launch\"",
            "\"credential\"",
            "\"gatewayPasswordRequired\""
        ]
    );
    for err in &errors {
        let shown = format!("{err} {err:?} {}", serde_json::to_string(err).unwrap());
        assert!(!shown.contains(PASSWORD), "{shown}");
    }
}

#[test]
fn gateway_sub_options_cannot_be_smuggled() {
    for value in [
        "gw.example,p:x",
        "gw.example:443,u:x",
        "-gw",
        "/gw",
        "gw example",
        "gw:0",
        "gw:65536",
    ] {
        assert_eq!(
            invalid_field(target_with("gateway", value.into())),
            "gateway",
            "{value:?}"
        );
    }
    assert_eq!(
        invalid_field(target_with("gatewayUser", "gw,p:x".into())),
        "gatewayUser"
    );
}

// ---------------------------------------------------------------- second follow-up (R1-001, L28)

/// The session target for one case of [`freerdp_stdin_and_cert_options_for_every_case`].
fn case_target(
    domain: Option<&str>,
    gateway: Option<&str>,
    gateway_user: Option<&str>,
    allow_non_nla: bool,
) -> Connection {
    let mut json = serde_json::json!({
        "host": "h.example",
        "username": "alice",
        "allowNonNla": allow_non_nla
    });
    if let Some(domain) = domain {
        json["domain"] = domain.into();
    }
    if let Some(gateway) = gateway {
        json["gateway"] = gateway.into();
    }
    if let Some(user) = gateway_user {
        json["gatewayUser"] = user.into();
    }
    serde_json::from_value::<NativeTarget>(json)
        .unwrap()
        .validate()
        .unwrap()
}

/// FreeRDP 2 and 3 that cannot prompt (`xfreerdp`), every combination of domain, gateway,
/// gateway user and `allowNonNla`: stdin is the password and one line break, there is one
/// `/d:` and one (TOFU) certificate option, NLA is required unless the session allows less,
/// and no password option is ever emitted. A gateway user other than the session's is refused.
#[test]
fn freerdp_stdin_and_cert_options_for_every_case() {
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp"));
    let mut checked = 0;
    for (major, cert) in [
        (FreeRdpMajor::V2, "/cert-tofu"),
        (FreeRdpMajor::V3, "/cert:tofu"),
        (FreeRdpMajor::Unknown, "/cert:tofu"),
    ] {
        for domain in [None, Some("CORP")] {
            // (gateway user, whether it is the session's user)
            let same = if domain.is_some() {
                r"corp\ALICE"
            } else {
                "alice"
            };
            let gateway_users = [
                (None, true),
                (Some(same), true),
                (Some("bob"), false),
                (Some(r"CORP\bob"), false),
                (Some(r"OTHER\alice"), false),
                // A domain the session does not have, or none when it has one.
                (
                    Some(if domain.is_some() {
                        "alice"
                    } else {
                        r"CORP\alice"
                    }),
                    false,
                ),
            ];
            for gateway in [None, Some("gw.example:443")] {
                for (gateway_user, is_session_user) in gateway_users {
                    for allow_non_nla in [false, true] {
                        let conn = case_target(domain, gateway, gateway_user, allow_non_nla);
                        let case = format!(
                            "{major:?} domain={domain:?} gateway={gateway:?} \
                             gatewayUser={gateway_user:?} allowNonNla={allow_non_nla}"
                        );
                        checked += 1;
                        let planned = plan_launch(&freerdp, &conn, None, password(), major);
                        if gateway.is_some() && !is_session_user {
                            let err = planned.err().unwrap();
                            assert_eq!(
                                serde_json::to_value(&err).unwrap(),
                                serde_json::json!({"kind": "gatewayPasswordRequired"}),
                                "{case}"
                            );
                            continue;
                        }
                        let plan = planned.unwrap_or_else(|e| panic!("{case}: {e:?}"));
                        assert_eq!(
                            plan.stdin().map(|s| s.to_vec()),
                            Some(format!("{PASSWORD}\n").into_bytes()),
                            "{case}"
                        );
                        let got = args(&plan);
                        let count = |pred: &dyn Fn(&str) -> bool| {
                            got.iter().filter(|a| pred(a.as_str())).count()
                        };
                        assert_eq!(count(&|a| a.starts_with("/d:")), 1, "{case}: {got:?}");
                        assert!(
                            got.contains(&format!("/d:{}", domain.unwrap_or_default())),
                            "{case}: {got:?}"
                        );
                        assert_eq!(count(&|a| a.starts_with("/cert")), 1, "{case}: {got:?}");
                        assert!(got.contains(&cert.to_string()), "{case}: {got:?}");
                        assert_eq!(
                            security_options(&got),
                            [security_option(major, allow_non_nla)],
                            "{case}"
                        );
                        assert_eq!(count(&|a| a == "/from-stdin:force"), 1, "{case}");
                        for arg in &got {
                            let lower = arg.to_lowercase();
                            assert!(
                                !lower.starts_with("/p:")
                                    && !lower.starts_with("/gp:")
                                    && !lower.contains(",p:"),
                                "{case}: {arg}"
                            );
                            // The session's credentials are reused: no gateway user is named.
                            assert!(
                                !arg.starts_with("/gu:") && !arg.contains(",u:"),
                                "{case}: {arg}"
                            );
                        }
                        let gateway_args =
                            count(&|a| a.starts_with("/g:") || a.starts_with("/gateway:"));
                        assert_eq!(gateway_args, usize::from(gateway.is_some()), "{case}");
                        assert_no_secret_in_argv(&plan);
                    }
                }
            }
        }
    }
    assert_eq!(checked, 3 * 2 * 6 * 2 * 2);
}

#[test]
fn a_different_gateway_user_is_refused_with_its_own_error() {
    let err = NativeError::GatewayPasswordRequired;
    assert_eq!(
        serde_json::to_value(&err).unwrap(),
        serde_json::json!({"kind": "gatewayPasswordRequired"})
    );
    assert_eq!(
        err.to_string(),
        "FreeRDP cannot ask for the gateway password: leave the gateway user empty to sign in \
         to the gateway as the session's user, or use another RDP client."
    );
    // A gateway user without a gateway is not used, so it is not refused.
    let conn = case_target(None, None, Some("bob"), false);
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp3"));
    assert!(plan_launch(&freerdp, &conn, None, password(), FreeRdpMajor::V3).is_ok());
}

/// A refused FreeRDP launch writes no file, starts nothing and does not even ask the client
/// its version (the fake is named `xfreerdp`, so its name does not tell).
#[cfg(unix)]
#[tokio::test]
async fn a_refused_freerdp_launch_runs_no_version_check() {
    let cases: [(Connection, Option<Password>, &str); 3] = [
        (
            target_with("port", 3389.into()).validate().unwrap(),
            None,
            "passwordRequired",
        ),
        (
            host_only().validate().unwrap(),
            password(),
            "usernameRequired",
        ),
        (
            case_target(Some("CORP"), Some("gw.example"), Some("bob"), false),
            password(),
            "gatewayPasswordRequired",
        ),
    ];
    for (conn, pw, kind) in cases {
        let bin = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        let launch_dir = tempfile::tempdir().unwrap();
        let fake = fake_freerdp(bin.path(), "xfreerdp", "2.11.5", out.path());
        let freerdp = client(ClientKind::FreeRdp, Launcher::Program(fake));
        let err = launch(&freerdp, &conn, pw, launch_dir.path())
            .await
            .err()
            .unwrap();
        assert_eq!(
            serde_json::to_value(&err).unwrap(),
            serde_json::json!({ "kind": kind })
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            std::fs::read_dir(out.path()).unwrap().count(),
            0,
            "{kind}: the client was run"
        );
        assert_eq!(std::fs::read_dir(launch_dir.path()).unwrap().count(), 0);
    }
}

/// With `allowNonNla` the session accepts TLS without NLA, never standard RDP security: FreeRDP
/// 2 gets `-sec-rdp` (2.11.5 rejects 3.x's `/sec:rdp:off` as an unknown security option),
/// FreeRDP 3 `/sec:rdp:off` (3.x has no `-sec-rdp`), and an unknown version stays
/// restricted to NLA (`/sec:nla` means the same in both). Always exactly one security option.
/// The `.rdp` file is the same either way (`mstsc` has no key that requires NLA).
#[test]
fn allow_non_nla_allows_tls_but_never_standard_rdp_security() {
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp"));
    let strict = target_with("allowNonNla", false.into()).validate().unwrap();
    let default = target_with("port", 3389.into()).validate().unwrap();
    let relaxed = target_with("allowNonNla", true.into()).validate().unwrap();
    for (major, relaxed_option) in [
        (FreeRdpMajor::V2, "-sec-rdp"),
        (FreeRdpMajor::V3, "/sec:rdp:off"),
        (FreeRdpMajor::Unknown, "/sec:nla"),
    ] {
        for (conn, expected) in [
            (&strict, "/sec:nla"),
            (&default, "/sec:nla"),
            (&relaxed, relaxed_option),
        ] {
            let plan = plan_launch(&freerdp, conn, None, password(), major).unwrap();
            assert_eq!(security_options(&args(&plan)), [expected], "{major:?}");
        }
    }
    assert_eq!(rdp_file(&strict), rdp_file(&relaxed));
    let file = rdp_file(&strict);
    assert!(file.contains("\r\nenablecredsspsupport:i:1\r\n"));
    assert!(file.contains("\r\nauthentication level:i:2\r\n"));
}

/// Clients with their own credential dialogs (Thincast, the SDL client) start without a user
/// name or password and ask; the password goes on stdin only when it can be used whole.
#[test]
fn freerdp_clients_that_can_prompt_start_without_credentials() {
    let gui = [
        "/usr/bin/sdl-freerdp3",
        "/usr/bin/sdl-freerdp",
        "/opt/thincast/thincast-client",
        "/opt/freerdp/wfreerdp.exe",
        "/Applications/MacFreeRDP.app/Contents/MacOS/MacFreeRDP",
    ];
    for path in gui {
        let gui = client(ClientKind::FreeRdp, program(path));
        let with_user = target_with("port", 3389.into()).validate().unwrap();
        let other_gateway = case_target(None, Some("gw.example"), Some("bob"), false);
        let prompts = [
            (&with_user, None, "no password"),
            (&host_only().validate().unwrap(), password(), "no user name"),
            (&other_gateway, password(), "another gateway user"),
        ];
        for (conn, pw, case) in prompts {
            let plan = plan_launch(&gui, conn, None, pw, FreeRdpMajor::V3)
                .unwrap_or_else(|e| panic!("{path} {case}: {e:?}"));
            let got = args(&plan);
            assert!(plan.stdin().is_none(), "{path} {case}");
            assert!(
                !got.iter().any(|a| a.starts_with("/from-stdin")),
                "{path} {case}"
            );
            assert!(got.contains(&"/cert:tofu".to_string()), "{path} {case}");
            assert!(got.contains(&"/sec:nla".to_string()), "{path} {case}");
            assert_no_secret_in_argv(&plan);
        }
        // The other gateway user is named, so the client asks for that user's password.
        let plan = plan_launch(&gui, &other_gateway, None, password(), FreeRdpMajor::V3).unwrap();
        assert!(args(&plan).contains(&"/gateway:g:gw.example,u:bob".to_string()));
        // With both, the password is handed over on stdin as for xfreerdp.
        let plan = plan_launch(&gui, &with_user, None, password(), FreeRdpMajor::V3).unwrap();
        assert_eq!(
            plan.stdin().map(|s| s.to_vec()),
            Some(format!("{PASSWORD}\n").into_bytes())
        );
        assert!(args(&plan).contains(&"/from-stdin:force".to_string()));
    }
    // Every other FreeRDP build is taken to have no dialog of its own, and refuses.
    let no_prompt = [
        program("/usr/bin/xfreerdp"),
        program("/usr/bin/xfreerdp3"),
        program("/usr/bin/wlfreerdp"),
        program("/usr/bin/wlfreerdp3"),
        program("/usr/local/bin/freerdp"),
        program("/opt/custom/my-freerdp-build"),
        program("/usr/bin/freerdp-shadow-cli"),
        Launcher::Flatpak {
            flatpak: PathBuf::from("/usr/bin/flatpak"),
            app: "com.freerdp.FreeRDP".into(),
        },
    ];
    let conn = target_with("port", 3389.into()).validate().unwrap();
    for launcher in no_prompt {
        let cli = client(ClientKind::FreeRdp, launcher.clone());
        let err = plan_launch(&cli, &conn, None, None, FreeRdpMajor::V3)
            .err()
            .unwrap_or_else(|| panic!("{launcher:?} was not refused"));
        assert!(matches!(err, NativeError::PasswordRequired), "{launcher:?}");
    }
}

/// End to end with a fake SDL client: it starts without a password and reports "prompt".
#[cfg(unix)]
#[tokio::test]
async fn a_prompting_freerdp_client_is_launched_without_a_password() {
    let bin = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let launch_dir = tempfile::tempdir().unwrap();
    let fake = fake_freerdp(bin.path(), "sdl-freerdp3", "3.5.1", out.path());
    let sdl = client(ClientKind::FreeRdp, Launcher::Program(fake));
    let conn = target_with("port", 3389.into()).validate().unwrap();
    let launched = launch(&sdl, &conn, None, launch_dir.path()).await.unwrap();
    assert_eq!(launched.credentials, CredentialUse::Prompt);
    assert_eq!(
        serde_json::to_value(launched.credentials).unwrap(),
        serde_json::json!("prompt")
    );
    assert!(wait_for(&out.path().join("argv")).await);
    let argv = std::fs::read_to_string(out.path().join("argv")).unwrap();
    assert!(!argv.contains("/from-stdin"), "{argv}");
}

/// Counts the lines of `path` (a fake's run log); 0 when it does not exist.
fn runs_in(path: &Path) -> usize {
    std::fs::read_to_string(path)
        .map(|r| r.lines().count())
        .unwrap_or(0)
}

/// Gives `path` a modification time other than its current one (an upgraded client).
fn touch_other_mtime(path: &Path, secs: u64) {
    std::fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(secs))
        .unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn the_version_cache_notices_an_upgrade() {
    let bin = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let runs = out.path().join("version-runs");
    let timeout = Duration::from_secs(5);
    let path = fake_freerdp(bin.path(), "xfreerdp", "2.11.5", out.path());
    touch_other_mtime(&path, 1_000_000);
    let launcher = Launcher::Program(path.clone());
    assert_eq!(freerdp_major(&launcher, timeout).await, FreeRdpMajor::V2);
    assert_eq!(freerdp_major(&launcher, timeout).await, FreeRdpMajor::V2);
    assert_eq!(runs_in(&runs), 1);
    // Upgraded in place: a new modification time, so the version is asked again.
    fake_freerdp(bin.path(), "xfreerdp", "3.5.1", out.path());
    touch_other_mtime(&path, 2_000_000);
    assert_eq!(freerdp_major(&launcher, timeout).await, FreeRdpMajor::V3);
    assert_eq!(runs_in(&runs), 2);
}

/// A failed detection is remembered too, so a client that hangs on `--version` delays one
/// launch, not every one; an upgrade (new modification time) asks again.
#[cfg(unix)]
#[tokio::test]
async fn a_failed_version_detection_is_cached() {
    let bin = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let runs = out.path().join("runs");
    let script = format!(
        "#!/bin/sh\necho run >> '{}'\nexec sleep 5\n",
        runs.display()
    );
    let path = executable(bin.path(), "xfreerdp", &script);
    touch_other_mtime(&path, 1_000_000);
    let launcher = Launcher::Program(path.clone());
    let timeout = Duration::from_millis(300);
    assert_eq!(
        freerdp_major(&launcher, timeout).await,
        FreeRdpMajor::Unknown
    );
    let started = std::time::Instant::now();
    assert_eq!(
        freerdp_major(&launcher, timeout).await,
        FreeRdpMajor::Unknown
    );
    assert!(
        started.elapsed() < Duration::from_millis(200),
        "waited again"
    );
    assert_eq!(runs_in(&runs), 1);
    touch_other_mtime(&path, 2_000_000);
    assert_eq!(
        freerdp_major(&launcher, timeout).await,
        FreeRdpMajor::Unknown
    );
    assert_eq!(runs_in(&runs), 2);
}

/// A check with no answer (timed out, could not start) is trusted for 30 s only, so a burst of
/// launches waits once but a slow start never pins the fallback options for long; a definite
/// answer (a version, or output that ended without one) is kept.
#[test]
fn a_failed_detection_is_trusted_for_thirty_seconds_only() {
    assert_eq!(FAILED_VERSION_TTL, Duration::from_secs(30));
    let at = std::time::Instant::now();
    let later = |secs| at.checked_add(Duration::from_secs(secs)).unwrap();
    let failed = Some(Detected::Failed(at));
    assert_eq!(cached_major(failed, later(0)), Some(FreeRdpMajor::Unknown));
    assert_eq!(cached_major(failed, later(29)), Some(FreeRdpMajor::Unknown));
    assert_eq!(cached_major(failed, later(30)), None);
    assert_eq!(cached_major(failed, later(600)), None);
    let known = Some(Detected::Major(FreeRdpMajor::V2));
    assert_eq!(cached_major(known, later(100_000)), Some(FreeRdpMajor::V2));
    let no_version = Some(Detected::Major(FreeRdpMajor::Unknown));
    assert_eq!(
        cached_major(no_version, later(100_000)),
        Some(FreeRdpMajor::Unknown)
    );
    assert_eq!(cached_major(None, at), None);
}

/// A client that prints its version but keeps its output open (or leaves a child holding it)
/// is not waited for until the timeout.
#[cfg(unix)]
#[tokio::test]
async fn a_version_printed_before_the_output_closes_is_used() {
    let bin = tempfile::tempdir().unwrap();
    let path = executable(
        bin.path(),
        "xfreerdp",
        "#!/bin/sh\necho 'This is FreeRDP version 2.11.5 (2.11.5)'\nexec sleep 5\n",
    );
    let started = std::time::Instant::now();
    assert_eq!(
        freerdp_major(&Launcher::Program(path), Duration::from_secs(4)).await,
        FreeRdpMajor::V2
    );
    assert!(started.elapsed() < Duration::from_secs(2));
}

/// A Flatpak's version is cached per installed deployment (the commit `current/active` points
/// to), not per the `flatpak` program.
#[cfg(unix)]
#[tokio::test]
async fn the_flatpak_version_cache_follows_the_installed_commit() {
    let bin = tempfile::tempdir().unwrap();
    let root = tempfile::tempdir().unwrap();
    let runs = bin.path().join("runs");
    let script = format!(
        "#!/bin/sh\necho run >> '{}'\n[ \"$1 $2 $3\" = 'run com.freerdp.FreeRDP --version' ] && echo 'This is FreeRDP version 2.9.0 (2.9.0)'\n",
        runs.display()
    );
    let flatpak = executable(bin.path(), "flatpak", &script);
    let app = root.path().join("app/com.freerdp.FreeRDP");
    std::fs::create_dir_all(app.join("x86_64/stable/commit1")).unwrap();
    std::fs::create_dir_all(app.join("x86_64/stable/commit2")).unwrap();
    std::os::unix::fs::symlink("x86_64/stable", app.join("current")).unwrap();
    let active = app.join("x86_64/stable/active");
    std::os::unix::fs::symlink("commit1", &active).unwrap();
    let launcher = Launcher::Flatpak {
        flatpak: flatpak.clone(),
        app: "com.freerdp.FreeRDP".into(),
    };
    let roots = [root.path().to_path_buf()];
    let timeout = Duration::from_secs(5);
    assert_eq!(
        freerdp_major_with(&launcher, timeout, &roots).await,
        FreeRdpMajor::V2
    );
    // flatpak itself updated: the application is the same, so it is not asked again.
    touch_other_mtime(&flatpak, 1_000_000);
    assert_eq!(
        freerdp_major_with(&launcher, timeout, &roots).await,
        FreeRdpMajor::V2
    );
    assert_eq!(runs_in(&runs), 1);
    // The application was updated to another commit: asked again.
    std::fs::remove_file(&active).unwrap();
    std::os::unix::fs::symlink("commit2", &active).unwrap();
    assert_eq!(
        freerdp_major_with(&launcher, timeout, &roots).await,
        FreeRdpMajor::V2
    );
    assert_eq!(runs_in(&runs), 2);
}

/// A credential write that fails neither counts as a lease nor deletes the one another launch
/// to the same host still holds.
#[test]
fn a_failed_write_keeps_the_other_lease() {
    let store = FakeStore::default();
    let leases = CredentialLeases::new(Box::new(store.clone()));
    let held = leases.acquire(&mstsc_credential("h.example")).unwrap();
    assert!(held.is_some());
    store
        .fail_writes
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(leases.acquire(&mstsc_credential("h.example")).is_err());
    assert_eq!(store.log(), ["write TERMSRV/h.example"], "nothing deleted");
    store
        .fail_writes
        .store(false, std::sync::atomic::Ordering::SeqCst);
    // The failed write did not count: releasing the one lease deletes the credential.
    drop(held);
    assert_eq!(
        store.log(),
        ["write TERMSRV/h.example", "delete TERMSRV/h.example"]
    );
}

// ---------------------------------------------------------------- third follow-up (L32)

/// The security options among FreeRDP's `args` (`/sec:…`, `-sec-…`, `+sec-…`).
fn security_options(args: &[String]) -> Vec<&str> {
    args.iter()
        .map(String::as_str)
        .filter(|a| a.starts_with("/sec") || a.starts_with("-sec") || a.starts_with("+sec"))
        .collect()
}

/// The one security option FreeRDP `major` gets: NLA only, or with `allowNonNla` anything but
/// standard RDP security (an unknown version stays on NLA only).
fn security_option(major: FreeRdpMajor, allow_non_nla: bool) -> &'static str {
    match (allow_non_nla, major) {
        (false, _) | (true, FreeRdpMajor::Unknown) => "/sec:nla",
        (true, FreeRdpMajor::V2) => "-sec-rdp",
        (true, FreeRdpMajor::V3) => "/sec:rdp:off",
    }
}

/// Only clients known to have a credential dialog of their own can prompt: Thincast, the SDL
/// client, the Windows GUI client and the macOS app. Every other FreeRDP name cannot; every
/// client of another kind asks itself.
#[test]
fn only_freerdp_clients_known_to_have_a_dialog_can_prompt() {
    let flatpak = Launcher::Flatpak {
        flatpak: PathBuf::from("/usr/bin/flatpak"),
        app: "com.freerdp.FreeRDP".into(),
    };
    let cases = [
        (
            ClientKind::FreeRdp,
            program("/usr/bin/thincast-client"),
            true,
        ),
        (
            ClientKind::FreeRdp,
            program("/opt/Thincast/Thincast-Client.exe"),
            true,
        ),
        (ClientKind::FreeRdp, program("/usr/bin/sdl-freerdp"), true),
        (ClientKind::FreeRdp, program("/usr/bin/sdl-freerdp3"), true),
        (
            ClientKind::FreeRdp,
            program("/opt/freerdp/wfreerdp.exe"),
            true,
        ),
        (
            ClientKind::FreeRdp,
            program("/Applications/MacFreeRDP.app/Contents/MacOS/MacFreeRDP"),
            true,
        ),
        (ClientKind::FreeRdp, program("/usr/bin/xfreerdp"), false),
        (ClientKind::FreeRdp, program("/usr/bin/xfreerdp3"), false),
        (ClientKind::FreeRdp, program("/usr/bin/wlfreerdp"), false),
        (ClientKind::FreeRdp, program("/usr/bin/wlfreerdp3"), false),
        (
            ClientKind::FreeRdp,
            program("/usr/local/bin/freerdp"),
            false,
        ),
        (
            ClientKind::FreeRdp,
            program("/opt/custom/my-freerdp-build"),
            false,
        ),
        (
            ClientKind::FreeRdp,
            program("/usr/bin/freerdp-proxy"),
            false,
        ),
        (ClientKind::FreeRdp, flatpak, false),
        (
            ClientKind::Mstsc,
            program("C:/Windows/System32/mstsc.exe"),
            true,
        ),
        (ClientKind::Remmina, program("/usr/bin/remmina"), true),
        (ClientKind::Generic, program("/usr/bin/other"), true),
        (
            ClientKind::MacApp,
            Launcher::Open {
                app: PathBuf::from("/Applications/Windows App.app"),
            },
            true,
        ),
    ];
    for (kind, launcher, prompts) in cases {
        let c = client(kind, launcher.clone());
        assert_eq!(
            c.prompts_for_credentials(),
            prompts,
            "{kind:?} {launcher:?}"
        );
    }
    // Discovery's FreeRDP clients on Linux: Thincast prompts, xfreerdp3 / xfreerdp do not.
    for (name, prompts) in [
        ("thincast-client", true),
        ("xfreerdp3", false),
        ("xfreerdp", false),
    ] {
        let found = discover(ClientOs::Linux, &FakeProbe::with_programs(&[name])).unwrap();
        assert_eq!(found.prompts_for_credentials(), prompts, "{name}");
    }
}

/// "version 2" followed later by "0.0" is FreeRDP 20 (3.x options), not 2; "version 2" and
/// then the end of the output is 2.
#[cfg(unix)]
#[tokio::test]
async fn a_major_version_split_across_writes_is_not_misread() {
    let bin = tempfile::tempdir().unwrap();
    let split = executable(
        bin.path(),
        "xfreerdp",
        "#!/bin/sh\nprintf 'This is FreeRDP version 2'\nsleep 0.3\nprintf '0.0 (x)\\n'\n",
    );
    assert_eq!(
        freerdp_major(&Launcher::Program(split), Duration::from_secs(4)).await,
        FreeRdpMajor::V3
    );
    let other = tempfile::tempdir().unwrap();
    let closed = executable(
        other.path(),
        "xfreerdp",
        "#!/bin/sh\nprintf 'This is FreeRDP version 2'\n",
    );
    assert_eq!(
        freerdp_major(&Launcher::Program(closed), Duration::from_secs(4)).await,
        FreeRdpMajor::V2
    );
}

/// Output that ends without a FreeRDP version is a definite answer and is kept: the client is
/// not asked again (unlike a check that timed out, kept for [`FAILED_VERSION_TTL`] only).
#[cfg(unix)]
#[tokio::test]
async fn output_without_a_version_is_a_definite_answer() {
    let bin = tempfile::tempdir().unwrap();
    let runs = bin.path().join("runs");
    let script = format!(
        "#!/bin/sh\necho run >> '{}'\necho 'Thincast Client 1.1.500'\n",
        runs.display()
    );
    let path = executable(bin.path(), "thincast-client", &script);
    touch_other_mtime(&path, 1_000_000);
    let launcher = Launcher::Program(path);
    let timeout = Duration::from_secs(4);
    assert_eq!(
        freerdp_major(&launcher, timeout).await,
        FreeRdpMajor::Unknown
    );
    assert_eq!(
        freerdp_major(&launcher, timeout).await,
        FreeRdpMajor::Unknown
    );
    assert_eq!(runs_in(&runs), 1);
}

/// A program that cannot be started is an unknown version for this launch.
#[cfg(unix)]
#[tokio::test]
async fn a_client_that_cannot_answer_gets_the_fallback_for_this_launch() {
    let bin = tempfile::tempdir().unwrap();
    let missing = Launcher::Program(bin.path().join("xfreerdp"));
    assert_eq!(
        freerdp_major(&missing, Duration::from_secs(1)).await,
        FreeRdpMajor::Unknown
    );
}

#[cfg(unix)]
fn early_exit_channel() -> (OnEarlyExit, std::sync::mpsc::Receiver<EarlyExit>) {
    let (tx, rx) = std::sync::mpsc::channel();
    let notify: OnEarlyExit = Box::new(move |exit| {
        let _ = tx.send(exit);
    });
    (notify, rx)
}

/// An early failed exit is reported to the app as well as logged: the client, the exit code
/// (FreeRDP 2.11 exits with 133 when the security negotiation fails, e.g. `/sec:nla` against
/// a server without NLA) or signal, and the seconds it ran; nothing else.
#[cfg(unix)]
#[tokio::test]
async fn an_early_failed_exit_is_reported_to_the_app() {
    let child = tokio::process::Command::new("sh")
        .args(["-c", "exit 133"])
        .spawn()
        .unwrap();
    let (notify, rx) = early_exit_channel();
    let note = tokio::time::timeout(
        Duration::from_secs(5),
        supervise(
            child,
            Leftovers::new(None, None),
            CLEANUP_AFTER,
            "FreeRDP".into(),
            Some(notify),
        ),
    )
    .await
    .unwrap();
    assert!(note.is_some_and(|n| n.ends_with(" with exit code 133")));
    let exit = rx.try_recv().expect("the app is told");
    assert_eq!(exit.client, "FreeRDP");
    assert_eq!(exit.code, Some(133));
    assert_eq!(exit.signal, None);
    assert!(
        exit.seconds >= 0.0 && exit.seconds < 5.0,
        "{}",
        exit.seconds
    );
    assert_eq!(exit.session_id, None);
    let json = serde_json::to_value(&exit).unwrap();
    assert_eq!(
        json.as_object().unwrap().keys().collect::<Vec<_>>(),
        ["client", "code", "seconds", "signal"]
    );
    assert_eq!(json["code"], 133);
    assert_eq!(json["signal"], serde_json::Value::Null);

    // With the launching session's id.
    let with_id = EarlyExit {
        session_id: Some("s1".into()),
        ..exit
    };
    assert_eq!(serde_json::to_value(&with_id).unwrap()["sessionId"], "s1");

    // Killed by a signal: no code, the signal's name.
    let exit = early_exit(
        "Thincast",
        exit_status("kill -9 $$"),
        Duration::from_millis(1500),
    )
    .expect("an early kill is reported");
    assert_eq!(exit.code, None);
    assert_eq!(exit.signal.as_deref(), Some("SIGKILL"));
    assert_eq!(exit.seconds, 1.5);

    // A clean exit, or a failure after EARLY_EXIT, is not reported.
    assert_eq!(
        early_exit("FreeRDP", exit_status("exit 0"), Duration::ZERO),
        None
    );
    assert_eq!(
        early_exit(
            "FreeRDP",
            exit_status("exit 133"),
            EARLY_EXIT + Duration::from_secs(1)
        ),
        None
    );
    let child = tokio::process::Command::new("true").spawn().unwrap();
    let (notify, rx) = early_exit_channel();
    supervise(
        child,
        Leftovers::new(None, None),
        CLEANUP_AFTER,
        "FreeRDP".into(),
        Some(notify),
    )
    .await;
    assert!(rx.try_recv().is_err(), "a clean exit is not reported");
}

/// End to end: a FreeRDP that fails at once (as 2.11 does with exit 133 when NLA cannot be
/// negotiated) is reported through the launch's notifier; the payload never holds the password.
#[cfg(unix)]
#[tokio::test]
async fn a_launch_reports_a_client_that_exits_at_once() {
    let bin = tempfile::tempdir().unwrap();
    let launch_dir = tempfile::tempdir().unwrap();
    let fake = executable(
        bin.path(),
        "xfreerdp3",
        "#!/bin/sh\ncat > /dev/null\nexit 133\n",
    );
    let freerdp = NativeClient {
        kind: ClientKind::FreeRdp,
        label: "FreeRDP".into(),
        launcher: Launcher::Program(fake),
    };
    let conn = target_with("port", 3389.into()).validate().unwrap();
    let (notify, rx) = early_exit_channel();
    let launched = launch_notifying(&freerdp, &conn, password(), launch_dir.path(), Some(notify))
        .await
        .unwrap();
    assert_eq!(launched.credentials, CredentialUse::Passed);
    let exit = tokio::task::spawn_blocking(move || rx.recv_timeout(Duration::from_secs(5)))
        .await
        .unwrap()
        .expect("the early exit is reported");
    assert_eq!((exit.client.as_str(), exit.code), ("FreeRDP", Some(133)));
    assert!(!serde_json::to_string(&exit).unwrap().contains(PASSWORD));
}

/// A store that counts reads, so a test can tell whether the keyring was touched.
#[derive(Default)]
struct CountingStore {
    inner: MemoryStore,
    gets: std::sync::atomic::AtomicUsize,
}

impl crate::secrets::SecretStore for CountingStore {
    fn available(&self) -> bool {
        true
    }
    fn get(&self, id: &str) -> Result<Option<String>, crate::secrets::SecretError> {
        self.gets.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.inner.get(id)
    }
    fn set(&self, id: &str, label: &str, value: &str) -> Result<(), crate::secrets::SecretError> {
        self.inner.set(id, label, value)
    }
    fn delete(&self, id: &str) -> Result<(), crate::secrets::SecretError> {
        self.inner.delete(id)
    }
}

/// A launch that will be refused whatever the password (no user name, another gateway user,
/// for a client that cannot ask) never reads the keyring, which may show an unlock prompt.
#[tokio::test]
async fn the_keyring_is_not_read_for_a_launch_that_will_be_refused() {
    use crate::secrets::SecretStore;
    let counting = Arc::new(CountingStore::default());
    let endpoint = r"rdp:CORP\alice@h.example:3389";
    let value = serde_json::json!({"v": 1, "endpoint": endpoint, "password": "pw"}).to_string();
    counting.set("s1", "label", &value).unwrap();
    let store: SharedSecrets = counting.clone();
    let gets = || counting.gets.load(std::sync::atomic::Ordering::SeqCst);
    let xfreerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp"));

    let other_gateway = case_target(Some("CORP"), Some("gw.example"), Some("bob"), false);
    let err = launch_password(&xfreerdp, &other_gateway, None, Some("s1"), &store)
        .await
        .err()
        .unwrap();
    assert!(
        matches!(err, NativeError::GatewayPasswordRequired),
        "{err:?}"
    );
    let no_user = host_only().validate().unwrap();
    let err = launch_password(&xfreerdp, &no_user, None, Some("s1"), &store)
        .await
        .err()
        .unwrap();
    assert!(matches!(err, NativeError::UsernameRequired), "{err:?}");
    assert_eq!(gets(), 0, "the keyring was read for a refused launch");

    // A launch that can go ahead reads it, once.
    let conn = case_target(Some("CORP"), None, None, false);
    let got = launch_password(&xfreerdp, &conn, None, Some("s1"), &store)
        .await
        .unwrap();
    assert_eq!(got.as_ref().map(Password::expose), Some("pw"));
    assert_eq!(gets(), 1);
    // A typed password wins and the keyring is not read.
    let got = launch_password(&xfreerdp, &conn, password(), Some("s1"), &store)
        .await
        .unwrap();
    assert_eq!(got.as_ref().map(Password::expose), Some(PASSWORD));
    assert_eq!(gets(), 1);
}

/// The forms a gateway user can take, against the session user `alice`: the same user (any
/// case, `DOMAIN\user` or `user@domain` with the session's domain) reuses the session's
/// credentials; anything else is another user, refused by a client that cannot ask.
#[test]
fn gateway_user_forms_of_the_session_user() {
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp3"));
    let cases = [
        (None, "ALICE", true),
        (None, "alice@", false),
        (Some("CORP"), "alice@corp", true),
        (Some("CORP"), r"Corp\Alice", true),
        (Some("CORP"), "alice@corp.example", false),
        (None, "alice@corp", false),
    ];
    for (domain, gateway_user, same) in cases {
        let conn = case_target(domain, Some("gw.example"), Some(gateway_user), false);
        let planned = plan_launch(&freerdp, &conn, None, password(), FreeRdpMajor::V3);
        let case = format!("domain={domain:?} gatewayUser={gateway_user:?}");
        if same {
            let plan = planned.unwrap_or_else(|e| panic!("{case}: {e:?}"));
            assert!(
                args(&plan).contains(&"/gateway:g:gw.example".to_string()),
                "{case}"
            );
        } else {
            assert!(
                matches!(planned, Err(NativeError::GatewayPasswordRequired)),
                "{case}"
            );
        }
    }
}

// ---------------------------------------------------------------- 614db77 regressions (T7 step 0)

/// A client that exits before reading its password fails the launch with an error and is not
/// also reported as an early exit: that error already says it did not connect, so the window
/// must not show both. The password is large enough that the write cannot fit in the pipe
/// buffer, so the closed stdin is hit deterministically.
#[cfg(unix)]
#[tokio::test]
async fn a_client_that_exits_before_reading_stdin_fails_without_an_early_exit_report() {
    let bin = tempfile::tempdir().unwrap();
    let launch_dir = tempfile::tempdir().unwrap();
    let fake = executable(
        bin.path(),
        "xfreerdp3",
        "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'This is FreeRDP version 3.5.1 (3.5.1)'; exit 0; fi\nsleep 0.2\nexit 1\n",
    );
    let freerdp = NativeClient {
        kind: ClientKind::FreeRdp,
        label: "FreeRDP".into(),
        launcher: Launcher::Program(fake),
    };
    let conn = target_with("port", 3389.into()).validate().unwrap();
    let (notify, rx) = early_exit_channel();
    let long = Password::from(format!("{PASSWORD}{}", "x".repeat(256 * 1024)));
    let err = launch_notifying(&freerdp, &conn, Some(long), launch_dir.path(), Some(notify))
        .await
        .err()
        .expect("a client that read no password did not connect");
    assert_eq!(
        serde_json::to_value(&err).unwrap()["kind"],
        "launch",
        "{err:?}"
    );
    assert!(
        err.to_string().contains("did not read its password"),
        "{err}"
    );
    assert!(!err.to_string().contains(PASSWORD), "the error quotes it");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        rx.try_recv().is_err(),
        "the failure is reported twice: as an error and as an early exit"
    );
}

/// A typed password does not change what is refused: a FreeRDP client with no user name cannot
/// ask for it, and the keyring (which may show an unlock prompt) is never read.
#[tokio::test]
async fn a_typed_password_is_still_refused_without_a_user_name_before_reading_the_keyring() {
    use crate::secrets::SecretStore;
    let counting = Arc::new(CountingStore::default());
    let endpoint = r"rdp:CORP\alice@h.example:3389";
    let value = serde_json::json!({"v": 1, "endpoint": endpoint, "password": "pw"}).to_string();
    counting.set("s1", "label", &value).unwrap();
    let store: SharedSecrets = counting.clone();
    let xfreerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp"));
    let no_user = host_only().validate().unwrap();
    let err = launch_password(&xfreerdp, &no_user, password(), Some("s1"), &store)
        .await
        .err()
        .unwrap();
    assert!(matches!(err, NativeError::UsernameRequired), "{err:?}");
    assert_eq!(
        serde_json::to_value(&err).unwrap(),
        serde_json::json!({"kind": "usernameRequired"})
    );
    assert_eq!(
        counting.gets.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "the keyring was read for a refused launch"
    );
}

/// The whole argv of one FreeRDP 2 `allowNonNla` launch, verbatim: `-sec-rdp` arrives between
/// `/cert-tofu` and `/admin`, and it is the only security option. A wrong neighbour would
/// change what a 2.x accepts, so every item is pinned.
#[test]
fn freerdp_2_allow_non_nla_argv_is_pinned() {
    let conn = serde_json::from_value::<NativeTarget>(serde_json::json!({
        "host": "desk.example",
        "port": 3390,
        "username": "alice",
        "domain": "CORP",
        "adminSession": true,
        "resolution": {"width": 1920, "height": 1080},
        "scale": 150,
        "performance": "lan",
        "clipboard": false,
        "audio": true,
        "allowNonNla": true,
        "gateway": "gw.example:443",
        "gatewayUser": "CORP\\alice"
    }))
    .unwrap()
    .validate()
    .unwrap();
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp"));
    let plan = plan_launch(&freerdp, &conn, None, password(), FreeRdpMajor::V2).unwrap();
    assert_eq!(
        args(&plan),
        [
            "/v:desk.example:3390",
            "/u:alice",
            "/d:CORP",
            "/from-stdin:force",
            "/cert-tofu",
            "-sec-rdp",
            "/admin",
            "/size:1920x1080",
            "/scale-desktop:150",
            "/network:lan",
            "-clipboard",
            "/sound",
            "/g:gw.example:443",
        ]
    );
    assert_eq!(
        plan.stdin().map(|s| s.to_vec()),
        Some(format!("{PASSWORD}\n").into_bytes())
    );
    assert_no_secret_in_argv(&plan);
}

/// A signal without a name PlexusTerm knows is reported by its number, so a client killed by
/// it is never silently dropped from the event.
#[cfg(unix)]
#[test]
fn an_unnamed_signal_is_reported_by_its_number() {
    let exit = early_exit(
        "FreeRDP",
        exit_status("kill -USR1 $$"),
        Duration::from_millis(500),
    )
    .expect("an early kill is reported");
    assert_eq!(exit.code, None);
    assert_eq!(
        exit.signal.as_deref(),
        Some(libc::SIGUSR1.to_string().as_str())
    );
    assert_eq!(exit.seconds, 0.5);
    let json = serde_json::to_value(&exit).unwrap();
    assert_eq!(json["signal"], libc::SIGUSR1.to_string());
}

// ---------------------------------------------------------------- embedded sessions (slice 7)

mod embedded {
    use std::path::Path;
    use std::sync::Arc;
    use std::time::Duration;

    use super::*;
    use crate::rdp::certificate;
    use crate::rdp::graphics::Graphics;
    use crate::rdp::known_hosts::{self, KnownHost, KnownHosts};
    use crate::rdp::native::NativeTarget;
    use crate::rdp::session::*;
    use tokio::net::TcpListener;

    /// The public certificate checked in with the tests (no private key: a certificate is public).
    /// Its SPKI SHA-256 was computed with OpenSSL, so the test pins the convention PlexusTerm
    /// stores, not PlexusTerm's own output:
    /// `openssl x509 -inform DER -in fixture-cert.der -noout -pubkey | openssl pkey -pubin -outform DER | sha256sum`
    const FIXTURE_CERT: &[u8] = include_bytes!("testdata/fixture-cert.der");
    const FIXTURE_SPKI_SHA256: &str = "C4:24:86:5A:D2:8F:1F:B8:41:EF:6C:1F:21:F5:D8:58:DA:1C:12:D7:3E:B0:E1:24:1E:43:22:17:82:AF:A6:55";

    fn target(host: &str, port: u16, allow_non_nla: bool) -> NativeTarget {
        serde_json::from_value(serde_json::json!({
            "host": host,
            "port": port,
            "username": "alice",
            "allowNonNla": allow_non_nla,
        }))
        .unwrap()
    }

    fn request(id: &str, target: NativeTarget, password: Option<&str>) -> RdpConnectRequest {
        RdpConnectRequest {
            id: id.to_string(),
            target,
            session_id: None,
            password: password.map(|p| Password::from(p.to_string())),
            trusted_fingerprint: None,
            trust: Trust::Once,
            storage: None,
            fit: None,
            web_codecs_h264: false,
        }
    }

    fn presented_fixture() -> certificate::Presented {
        use x509_cert::der::Decode as _;
        let cert = x509_cert::Certificate::from_der(FIXTURE_CERT).unwrap();
        certificate::presented(&cert).unwrap()
    }

    /// The fingerprint is SHA-256 over the DER-encoded SubjectPublicKeyInfo, computed independently
    /// with OpenSSL on the checked-in certificate (R6's pin).
    #[test]
    fn the_pin_is_the_sha256_of_the_subject_public_key_info() {
        let presented = presented_fixture();
        assert_eq!(presented.spki_sha256, FIXTURE_SPKI_SHA256);
        assert_eq!(
            presented.spki_sha256.split(':').count(),
            32,
            "SHA-256 is 32 bytes"
        );
        assert!(presented.self_signed, "the fixture names itself");
        assert_eq!(presented.subject, "O=PlexusTerm tests,CN=rdp-test.local");
        assert_eq!(presented.issuer, presented.subject);
        assert!(
            presented.not_before.ends_with('Z'),
            "{}",
            presented.not_before
        );
        assert!(!presented.public_key.is_empty());
        // The CredSSP key is the SPKI's subjectPublicKey, not the whole structure: it is smaller.
        assert!(presented.public_key.len() < FIXTURE_CERT.len());
    }

    #[test]
    fn known_hosts_round_trip_keeps_the_pin_and_forgets_on_request() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rdp_known_hosts.json");
        let mut store = KnownHosts::load(&path).unwrap();
        assert!(store.get("desk.example:3389").is_none());
        store
            .remember(
                "desk.example:3389",
                FIXTURE_SPKI_SHA256,
                "CN=desk",
                1_700_000_000,
            )
            .unwrap();
        let loaded = KnownHosts::load(&path).unwrap();
        let pin = loaded.get("desk.example:3389").expect("the pin is stored");
        assert_eq!(pin.spki_sha256, FIXTURE_SPKI_SHA256);
        assert_eq!(pin.subject, "CN=desk");
        assert_eq!(pin.first_seen, 1_700_000_000);
        assert_eq!(
            loaded.list(),
            [(
                "desk.example:3389".to_string(),
                KnownHost {
                    spki_sha256: FIXTURE_SPKI_SHA256.to_string(),
                    subject: "CN=desk".to_string(),
                    first_seen: 1_700_000_000,
                }
            )]
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "the pin list is private");
        }
        // Another key is not written over the pin: it must be forgotten first (R6b).
        let mut loaded = KnownHosts::load(&path).unwrap();
        assert!(
            loaded
                .remember("desk.example:3389", "AA:BB", "CN=other", 1)
                .is_err()
        );
        assert_eq!(
            KnownHosts::load(&path)
                .unwrap()
                .get("desk.example:3389")
                .unwrap()
                .subject,
            "CN=desk"
        );
        assert!(loaded.forget("desk.example:3389").unwrap());
        assert!(!loaded.forget("desk.example:3389").unwrap());
        assert!(
            KnownHosts::load(&path)
                .unwrap()
                .get("desk.example:3389")
                .is_none()
        );
    }

    /// Two connections that both loaded the store before either wrote keep both pins (R6): every
    /// mutation reloads the file first, so it never writes a stale snapshot back.
    #[test]
    fn concurrent_trusts_keep_both_pins() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rdp_known_hosts.json");
        let mut a = KnownHosts::load(&path).unwrap();
        let mut b = KnownHosts::load(&path).unwrap();
        a.remember("a.example:3389", FIXTURE_SPKI_SHA256, "CN=a", 1)
            .unwrap();
        b.remember("b.example:3390", FIXTURE_SPKI_SHA256, "CN=b", 2)
            .unwrap();
        let loaded = KnownHosts::load(&path).unwrap();
        assert_eq!(
            loaded
                .get("a.example:3389")
                .map(|host| host.subject.as_str()),
            Some("CN=a"),
            "the first pin is still there"
        );
        assert_eq!(
            loaded
                .get("b.example:3390")
                .map(|host| host.subject.as_str()),
            Some("CN=b")
        );
    }

    /// A forget that loaded the store before another connection's trust neither resurrects the pin
    /// it removed nor drops the one the other connection just stored (R6b).
    #[test]
    fn a_forget_does_not_resurrect_the_pin_or_drop_a_newer_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rdp_known_hosts.json");
        remembered(&path, "a.example:3389", FIXTURE_SPKI_SHA256);
        let mut a = KnownHosts::load(&path).unwrap();
        let mut b = KnownHosts::load(&path).unwrap();
        assert!(a.forget("a.example:3389").unwrap());
        b.remember("b.example:3390", FIXTURE_SPKI_SHA256, "CN=b", 1)
            .unwrap();
        let loaded = KnownHosts::load(&path).unwrap();
        assert!(
            loaded.get("a.example:3389").is_none(),
            "the forgotten pin stays gone"
        );
        assert_eq!(
            loaded
                .get("b.example:3390")
                .map(|host| host.subject.as_str()),
            Some("CN=b")
        );
    }

    /// A file that cannot be read is an error, not "no pins": falling open would ask the user to
    /// trust every host again without saying so.
    #[test]
    fn an_unreadable_known_hosts_file_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rdp_known_hosts.json");
        std::fs::write(&path, b"{ not json").unwrap();
        assert!(KnownHosts::load(&path).is_err());
        std::fs::write(&path, br#"{"v": 2, "hosts": {}}"#).unwrap();
        assert!(
            KnownHosts::load(&path).is_err(),
            "another version is refused"
        );
    }

    #[test]
    fn fingerprints_compare_however_they_are_written() {
        assert_eq!(
            known_hosts::normalize("c4:24:86:5a"),
            "C4:24:86:5A".to_string()
        );
        assert_eq!(
            known_hosts::normalize("C424865A"),
            "C4:24:86:5A".to_string()
        );
        assert!(known_hosts::same_fingerprint("c4:24:86:5a", "C4:24:86:5A"));
        assert!(!known_hosts::same_fingerprint("C4:24:86:5A", "C4:24:86:5B"));
    }

    fn pin_of(presented: &certificate::Presented) -> KnownHost {
        KnownHost {
            spki_sha256: presented.spki_sha256.clone(),
            subject: presented.subject.clone(),
            first_seen: 0,
        }
    }

    /// R6, R6a, R6b as decisions: a pinned key runs, a changed one never does, an unknown one asks,
    /// and "Connect once" stores nothing.
    #[test]
    fn the_pin_decides_between_running_asking_and_refusing() {
        let presented = presented_fixture();
        let pin = pin_of(&presented);
        assert_eq!(
            pin_decision(Some(&pin), &presented, None, Trust::Once).unwrap(),
            PinDecision::Proceed
        );
        assert_eq!(
            pin_decision(
                None,
                &presented,
                Some(&presented.spki_sha256),
                Trust::Always
            )
            .unwrap(),
            PinDecision::Remember
        );
        assert_eq!(
            pin_decision(None, &presented, Some(&presented.spki_sha256), Trust::Once).unwrap(),
            PinDecision::Proceed,
            "Connect once stores nothing"
        );

        let unknown = pin_decision(None, &presented, None, Trust::Once)
            .err()
            .unwrap();
        match unknown {
            RdpError::UnknownHost {
                fingerprint,
                certificate,
            } => {
                assert_eq!(fingerprint, FIXTURE_SPKI_SHA256);
                assert_eq!(certificate.subject, presented.subject);
                assert_eq!(certificate.issuer, presented.issuer);
                assert_eq!(certificate.not_after, presented.not_after);
                assert!(certificate.self_signed);
            }
            other => panic!("{other:?}"),
        }

        let changed = pin_decision(
            Some(&KnownHost {
                spki_sha256: "AA:BB".into(),
                ..pin.clone()
            }),
            &presented,
            None,
            Trust::Always,
        )
        .err()
        .unwrap();
        assert!(matches!(
            changed,
            RdpError::CertificateChanged { ref old, ref new }
                if old == "AA:BB" && new == FIXTURE_SPKI_SHA256
        ));
        // The fingerprint the prompt showed is not the one presented now: never run with it.
        assert!(matches!(
            pin_decision(None, &presented, Some("AA:BB"), Trust::Always)
                .err()
                .unwrap(),
            RdpError::CertificateChanged { .. }
        ));
    }

    fn connection(allow_non_nla: bool) -> crate::rdp::native::Connection {
        let mut json = serde_json::json!({
            "host": "desk.example",
            "port": 3390,
            "username": "alice",
            "allowNonNla": allow_non_nla,
        });
        if allow_non_nla {
            json["allowNonNla"] = serde_json::Value::Bool(true);
        }
        serde_json::from_value::<NativeTarget>(json)
            .unwrap()
            .validate()
            .unwrap()
    }

    /// PRD §9: NLA whenever there is a login to give; TLS without NLA only when the session allows
    /// it; standard RDP security never.
    #[test]
    fn the_security_protocol_follows_the_session_and_never_allows_standard_security() {
        let conn = connection(false);
        let config = config_for(&conn, Some("alice"), Some("pw")).unwrap();
        assert!(config.enable_credssp);
        assert!(!config.enable_tls);
        assert!(!config.enable_standard_rdp_security);
        assert!(config.autologon);
        assert_eq!(config.domain, None);

        let conn = connection(true);
        let config = config_for(&conn, Some("alice"), Some("pw")).unwrap();
        assert!(config.enable_credssp && config.enable_tls);
        assert!(!config.enable_standard_rdp_security);

        // No user name: TLS only, and only because the session allows it.
        let config = config_for(&conn, None, None).unwrap();
        assert!(!config.enable_credssp && config.enable_tls);
        assert!(!config.enable_standard_rdp_security);
        assert!(!config.autologon);

        // NLA with nothing to give is refused before running anything.
        assert!(matches!(
            config_for(&connection(false), Some("alice"), None),
            Err(RdpError::PasswordRequired)
        ));
        let no_user = serde_json::from_value::<NativeTarget>(serde_json::json!({"host": "h"}))
            .unwrap()
            .validate()
            .unwrap();
        assert!(matches!(
            config_for(&no_user, None, None),
            Err(RdpError::UsernameRequired)
        ));
    }

    #[test]
    fn the_requested_desktop_size_is_clamped_to_the_prd_range() {
        let mut json = serde_json::json!({
            "host": "desk.example",
            "username": "alice",
            "resolution": {"width": 1920, "height": 1080},
        });
        let conn: crate::rdp::native::Connection =
            serde_json::from_value::<NativeTarget>(json.take())
                .unwrap()
                .validate()
                .unwrap();
        let config = config_for(&conn, Some("alice"), Some("pw")).unwrap();
        assert_eq!(
            (config.desktop_size.width, config.desktop_size.height),
            (1920, 1080)
        );
        // `fit` cannot be measured before the pane exists (slice 9): a 1080p default is asked for.
        let conn = connection(false);
        let config = config_for(&conn, Some("alice"), Some("pw")).unwrap();
        assert_eq!(
            (config.desktop_size.width, config.desktop_size.height),
            (1920, 1080)
        );
        assert_eq!(config.desktop_scale_factor, 100);
    }

    /// R6c: which NTSTATUS codes reopen the prompt, which describe the account, and which are a
    /// protocol failure. The codes are the ones a recorded Windows negotiation returns.
    #[test]
    fn credssp_failures_are_classified_by_the_servers_status_code() {
        use ironrdp_connector::sspi::credssp::NStatusCode;
        use ironrdp_connector::sspi::{Error, ErrorKind};
        let status = |code: NStatusCode| {
            Error::new_with_nstatus(
                ErrorKind::InvalidToken,
                "CredSSP server returned an error status",
                code,
            )
        };
        for code in [
            NStatusCode::LOGON_FAILURE,
            NStatusCode::WRONG_PASSWORD,
            NStatusCode::NO_SUCH_USER,
            NStatusCode::INVALID_ACCOUNT_NAME,
        ] {
            assert!(
                matches!(classify_credssp(&status(code)), RdpError::AuthFailed),
                "{code:?}"
            );
        }
        for code in [
            NStatusCode::ACCOUNT_LOCKED_OUT,
            NStatusCode::PASSWORD_EXPIRED,
            NStatusCode::PASSWORD_MUST_CHANGE,
            NStatusCode::ACCOUNT_DISABLED,
        ] {
            match classify_credssp(&status(code)) {
                RdpError::AccountUnavailable { status } => {
                    assert_eq!(status, code.name().unwrap(), "{code:?}")
                }
                other => panic!("{code:?}: {other:?}"),
            }
        }
        assert!(matches!(
            classify_credssp(&status(NStatusCode::TIME_DIFFERENCE_AT_DC)),
            RdpError::Protocol { .. }
        ));
        let no_status = Error::new(ErrorKind::InternalError, "boom");
        assert!(matches!(
            classify_credssp(&no_status),
            RdpError::Protocol { .. }
        ));
    }

    /// The negotiation errors the UI explains: standard RDP security only, NLA not offered, a user
    /// name the server's NLA demand needs (D4), and access denied.
    #[test]
    fn negotiation_failures_are_classified() {
        use ironrdp_connector::{ConnectorError, ConnectorErrorKind};
        use ironrdp_pdu::nego::FailureCode;
        let negotiation = |code: FailureCode| {
            ConnectorError::new(
                "negotiation failure",
                ConnectorErrorKind::Negotiation(ironrdp_connector::NegotiationFailure::from(code)),
            )
        };
        // Neither TLS without NLA nor a login were offered: the refusal is "no NLA".
        let no_offer = Offered::default();
        assert!(matches!(
            classify(
                &negotiation(FailureCode::SSL_NOT_ALLOWED_BY_SERVER),
                Stage::Negotiation,
                no_offer
            ),
            RdpError::StandardSecurityOnly
        ));
        assert!(matches!(
            classify(
                &negotiation(FailureCode::HYBRID_REQUIRED_BY_SERVER),
                Stage::Negotiation,
                no_offer
            ),
            RdpError::NlaNotAvailable
        ));
        // TLS without NLA was offered and no user name was given: the server demands NLA, which
        // needs a user name (D4).
        assert!(matches!(
            classify(
                &negotiation(FailureCode::HYBRID_REQUIRED_BY_SERVER),
                Stage::Negotiation,
                Offered {
                    tls: true,
                    login: false
                }
            ),
            RdpError::UsernameRequired
        ));
        // With a login the same demand is not a user name problem but a refused protocol.
        assert!(matches!(
            classify(
                &negotiation(FailureCode::SSL_REQUIRED_BY_SERVER),
                Stage::Negotiation,
                Offered {
                    tls: true,
                    login: true
                }
            ),
            RdpError::NlaNotAvailable
        ));
        let reason = |text: &str| {
            ConnectorError::new("Initiation", ConnectorErrorKind::Reason(text.to_string()))
        };
        assert!(matches!(
            classify(
                &reason("client advertised HYBRID but server selected SSL"),
                Stage::Negotiation,
                no_offer
            ),
            RdpError::NlaNotAvailable
        ));
        assert!(matches!(
            classify(
                &reason("standard RDP security is not supported"),
                Stage::Negotiation,
                no_offer
            ),
            RdpError::StandardSecurityOnly
        ));
        assert!(matches!(
            classify(
                &ConnectorError::new("CredSSP", ConnectorErrorKind::AccessDenied),
                Stage::Finalize,
                no_offer
            ),
            RdpError::AccountUnavailable { .. }
        ));
        assert!(matches!(
            classify(&reason("something else"), Stage::Finalize, no_offer),
            RdpError::Protocol { ref stage } if stage == "finalize"
        ));
    }

    #[test]
    fn io_failures_get_their_reason_code() {
        use std::io::{Error, ErrorKind};
        assert_eq!(
            io_reason(&Error::from(ErrorKind::ConnectionRefused)),
            "refused"
        );
        assert_eq!(io_reason(&Error::from(ErrorKind::TimedOut)), "timeout");
        assert_eq!(
            io_reason(&Error::from(ErrorKind::HostUnreachable)),
            "unreachable"
        );
        assert_eq!(io_reason(&Error::from(ErrorKind::NotFound)), "dns");
        assert_eq!(
            io_reason(&Error::from(ErrorKind::ConnectionReset)),
            "closed"
        );
        assert_eq!(
            io_reason(&Error::other(
                "failed to lookup address information: Name or service not known"
            )),
            "dns"
        );
        assert_eq!(
            io_reason(&Error::from(ErrorKind::PermissionDenied)),
            "failed"
        );
        assert_eq!(
            tls_reason(&Error::from(ErrorKind::InvalidData)),
            "handshake"
        );
        assert_eq!(tls_reason(&Error::from(ErrorKind::UnexpectedEof)), "closed");
    }

    /// An attempt that failed or was cancelled never takes down the reconnect that replaced it for
    /// the same tab id: publishing and removing are bound to the attempt's own generation.
    #[tokio::test]
    async fn an_old_attempt_never_removes_the_newer_session() {
        let manager = RdpManager::default();
        let first = manager.begin("tab-1").unwrap();
        assert!(manager.close("tab-1"), "the tab closed the first attempt");
        let second = manager.begin("tab-1").unwrap();
        assert_ne!(first.generation, second.generation);

        // The first attempt comes back from its connect and cleans up: the second must survive.
        let stray = tokio::spawn(std::future::pending::<()>());
        let (ask, _asked) = tokio::sync::oneshot::channel();
        assert!(
            !manager.publish("tab-1", first.generation, stray.abort_handle(), ask, None, Arc::new(crate::rdp::stats::Stats::new())),
            "an old attempt cannot publish over the newer one"
        );
        assert!(
            !manager.take("tab-1", first.generation),
            "an old attempt cannot remove the newer one"
        );
        assert!(
            matches!(manager.begin("tab-1"), Err(RdpError::AlreadyOpen)),
            "the newer attempt still holds the id"
        );
        stray.abort();

        // Its own generation can publish, and then only its own generation removes the session.
        let task = tokio::spawn(std::future::pending::<()>());
        let (sign_out, _asked) = tokio::sync::oneshot::channel();
        assert!(manager.publish("tab-1", second.generation, task.abort_handle(), sign_out, None, std::sync::Arc::new(crate::rdp::stats::Stats::new())));
        assert!(!manager.take("tab-1", first.generation));
        assert!(manager.take("tab-1", second.generation));
        assert_eq!(manager.live(), Vec::<String>::new());
        task.abort();
    }

    /// A session id can only be connecting or live once, and closing it cancels the connection.
    #[tokio::test]
    async fn the_manager_cancels_a_connecting_session_and_refuses_a_second_one() {
        let manager = RdpManager::default();
        let mut attempt = manager.begin("tab-1").unwrap();
        assert!(matches!(manager.begin("tab-1"), Err(RdpError::AlreadyOpen)));
        assert_eq!(manager.live(), Vec::<String>::new());
        assert!(manager.close("tab-1"));
        assert!(!manager.close("tab-1"), "closing twice is a no-op");
        assert!(
            attempt.cancel.try_recv().is_ok(),
            "the connecting session is told"
        );
        assert!(
            manager.begin("tab-1").is_ok(),
            "and the id can be used again"
        );
    }

    // ---- the real TLS test: the pin check runs before any CredSSP byte

    struct FakeServer {
        /// The pin of the certificate this server presents.
        fingerprint: String,
        /// Bytes the client sent after the TLS handshake, which is where CredSSP starts.
        after_handshake: tokio::sync::oneshot::Receiver<Vec<u8>>,
    }

    /// An RDP server that answers the negotiation with NLA and then upgrades to TLS with a
    /// self-signed certificate; it records whatever the client writes after the handshake.
    async fn fake_server() -> (u16, FakeServer) {
        let key = rcgen::KeyPair::generate().unwrap();
        let params = rcgen::CertificateParams::new(vec!["rdp-test.local".to_string()]).unwrap();
        let cert = params.self_signed(&key).unwrap();
        let fingerprint = fingerprint_of(cert.der().as_ref());
        let (port, after_handshake) =
            accept_fake_client(server_config(cert.der().to_vec(), key.serialize_der())).await;
        (
            port,
            FakeServer {
                fingerprint,
                after_handshake,
            },
        )
    }

    /// The fingerprint of a DER certificate, computed the way the pin is (R6).
    fn fingerprint_of(der: &[u8]) -> String {
        use x509_cert::der::Decode as _;
        let parsed = x509_cert::Certificate::from_der(der).unwrap();
        certificate::presented(&parsed).unwrap().spki_sha256
    }

    /// A TLS server configuration with one certificate, used with the key it is given.
    fn server_config(cert: Vec<u8>, key: Vec<u8>) -> tokio_rustls::rustls::ServerConfig {
        tokio_rustls::rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(
                vec![tokio_rustls::rustls::pki_types::CertificateDer::from(cert)],
                tokio_rustls::rustls::pki_types::PrivateKeyDer::Pkcs8(
                    tokio_rustls::rustls::pki_types::PrivatePkcs8KeyDer::from(key),
                ),
            )
            .unwrap()
    }

    /// The server side of a fake RDP server: the negotiation, then TLS with `config`, then
    /// everything the client writes. Returns the port and the channel those bytes arrive on.
    async fn accept_fake_client(
        config: tokio_rustls::rustls::ServerConfig,
    ) -> (u16, tokio::sync::oneshot::Receiver<Vec<u8>>) {
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, after_handshake) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            // The X.224 Connection Request: a TPKT header and its body.
            let mut header = [0u8; 4];
            tokio::io::AsyncReadExt::read_exact(&mut stream, &mut header)
                .await
                .unwrap();
            let length = u16::from_be_bytes([header[2], header[3]]) as usize;
            let mut body = vec![0u8; length.saturating_sub(4)];
            tokio::io::AsyncReadExt::read_exact(&mut stream, &mut body)
                .await
                .unwrap();
            let confirm = ironrdp_pdu::encode_vec(&ironrdp_pdu::x224::X224(
                ironrdp_pdu::nego::ConnectionConfirm::Response {
                    flags: ironrdp_pdu::nego::ResponseFlags::empty(),
                    protocol: ironrdp_pdu::nego::SecurityProtocol::HYBRID,
                },
            ))
            .unwrap();
            tokio::io::AsyncWriteExt::write_all(&mut stream, &confirm)
                .await
                .unwrap();
            let mut tls = match acceptor.accept(stream).await {
                Ok(tls) => tls,
                // A handshake the client refused (the pin's gate): no application byte arrived.
                Err(_) => {
                    let _ = tx.send(Vec::new());
                    return;
                }
            };
            let mut seen = Vec::new();
            let read = tokio::time::timeout(Duration::from_secs(3), async {
                let mut buffer = [0u8; 4096];
                loop {
                    match tokio::io::AsyncReadExt::read(&mut tls, &mut buffer).await {
                        Ok(0) => break,
                        Ok(n) => {
                            seen.extend_from_slice(&buffer[..n]);
                            if seen.len() > 64 {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
            })
            .await;
            let _ = read;
            let _ = tx.send(seen);
        });
        (port, after_handshake)
    }

    /// A TLS server that presents `chain` but signs the handshake with its own key: what a machine
    /// in the middle does with a pinned public certificate it holds no private key for (B1, Q6).
    #[derive(Debug)]
    struct AnotherKey {
        chain: Vec<tokio_rustls::rustls::pki_types::CertificateDer<'static>>,
        key: Arc<dyn tokio_rustls::rustls::sign::SigningKey>,
    }

    impl tokio_rustls::rustls::server::ResolvesServerCert for AnotherKey {
        fn resolve(
            &self,
            _hello: tokio_rustls::rustls::server::ClientHello<'_>,
        ) -> Option<Arc<tokio_rustls::rustls::sign::CertifiedKey>> {
            Some(Arc::new(tokio_rustls::rustls::sign::CertifiedKey::new(
                self.chain.clone(),
                self.key.clone(),
            )))
        }
    }

    /// A fake RDP server that presents `cert` and signs with the key of another certificate.
    async fn fake_server_replaying(
        cert: &rcgen::Certificate,
    ) -> (u16, tokio::sync::oneshot::Receiver<Vec<u8>>) {
        fake_server_replaying_with(cert, tokio_rustls::rustls::ServerConfig::builder()).await
    }

    /// [`fake_server_replaying`] with the server's own protocol versions (TLS 1.2 only, say).
    async fn fake_server_replaying_with(
        cert: &rcgen::Certificate,
        builder: tokio_rustls::rustls::ConfigBuilder<
            tokio_rustls::rustls::ServerConfig,
            tokio_rustls::rustls::WantsVerifier,
        >,
    ) -> (u16, tokio::sync::oneshot::Receiver<Vec<u8>>) {
        let other = rcgen::KeyPair::generate().unwrap();
        let key = builder
            .crypto_provider()
            .key_provider
            .load_private_key(tokio_rustls::rustls::pki_types::PrivateKeyDer::Pkcs8(
                tokio_rustls::rustls::pki_types::PrivatePkcs8KeyDer::from(other.serialize_der()),
            ))
            .unwrap();
        let resolver = AnotherKey {
            chain: vec![tokio_rustls::rustls::pki_types::CertificateDer::from(
                cert.der().to_vec(),
            )],
            key,
        };
        let config = builder
            .with_no_client_auth()
            .with_cert_resolver(Arc::new(resolver));
        accept_fake_client(config).await
    }

    fn remembered(path: &Path, address: &str, fingerprint: &str) {
        let mut store = KnownHosts::load(path).unwrap();
        store.remember(address, fingerprint, "CN=test", 1).unwrap();
    }

    /// R6's gate is the pin, not a certificate chain: the TLS upgrade must still verify the
    /// handshake signature, so a server that replays a pinned certificate without its private key
    /// fails the handshake and never reaches the pin check or CredSSP (B1, Q6).
    #[tokio::test]
    async fn a_pinned_certificate_signed_with_another_key_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let store_path = dir.path().join("rdp_known_hosts.json");
        let secrets: SharedSecrets = crate::secrets::MemoryStore::shared();
        let key = rcgen::KeyPair::generate().unwrap();
        let params = rcgen::CertificateParams::new(vec!["rdp-test.local".to_string()]).unwrap();
        let pinned = params.self_signed(&key).unwrap();
        for allow_non_nla in [false, true] {
            let (port, after_handshake) = fake_server_replaying(&pinned).await;
            remembered(
                &store_path,
                &format!("127.0.0.1:{port}"),
                &fingerprint_of(pinned.der().as_ref()),
            );
            let err = connect(
                &request(
                    "tab-replay",
                    target("127.0.0.1", port, allow_non_nla),
                    Some("pw"),
                ),
                &secrets,
                &store_path,
                None,
                None,
            )
            .await
            .err()
            .expect("a replayed certificate does not connect");
            let seen = tokio::time::timeout(Duration::from_secs(5), after_handshake)
                .await
                .unwrap()
                .unwrap();
            assert!(
                seen.is_empty(),
                "bytes after a handshake that must fail ({allow_non_nla}): {seen:?}"
            );
            assert!(
                matches!(err, RdpError::Tls { .. }),
                "the handshake itself fails ({allow_non_nla}): {err:?}"
            );
        }
    }

    /// The same replay over TLS 1.2, whose ServerKeyExchange signature is checked by
    /// `verify_tls12_signature` rather than the TLS 1.3 CertificateVerify (L45 A1).
    #[tokio::test]
    async fn a_pinned_certificate_signed_with_another_key_is_refused_over_tls12() {
        let dir = tempfile::tempdir().unwrap();
        let store_path = dir.path().join("rdp_known_hosts.json");
        let secrets: SharedSecrets = crate::secrets::MemoryStore::shared();
        let key = rcgen::KeyPair::generate().unwrap();
        let params = rcgen::CertificateParams::new(vec!["rdp-test.local".to_string()]).unwrap();
        let pinned = params.self_signed(&key).unwrap();
        for allow_non_nla in [false, true] {
            let builder = tokio_rustls::rustls::ServerConfig::builder_with_protocol_versions(&[
                &tokio_rustls::rustls::version::TLS12,
            ]);
            let (port, after_handshake) = fake_server_replaying_with(&pinned, builder).await;
            remembered(
                &store_path,
                &format!("127.0.0.1:{port}"),
                &fingerprint_of(pinned.der().as_ref()),
            );
            let err = connect(
                &request(
                    "tab-replay-12",
                    target("127.0.0.1", port, allow_non_nla),
                    Some("pw"),
                ),
                &secrets,
                &store_path,
                None,
                None,
            )
            .await
            .err()
            .expect("a replayed certificate does not connect over TLS 1.2");
            let seen = tokio::time::timeout(Duration::from_secs(5), after_handshake)
                .await
                .unwrap()
                .unwrap();
            assert!(
                seen.is_empty(),
                "bytes after a TLS 1.2 handshake that must fail ({allow_non_nla}): {seen:?}"
            );
            assert!(
                matches!(err, RdpError::Tls { .. }),
                "the TLS 1.2 handshake itself fails ({allow_non_nla}): {err:?}"
            );
        }

        // Positive control: the same TLS 1.2-only server signing with the right key completes the
        // handshake and reads CredSSP, so the empty reads above mean "refused", not "TLS 1.2 never
        // works".
        let builder = tokio_rustls::rustls::ServerConfig::builder_with_protocol_versions(&[
            &tokio_rustls::rustls::version::TLS12,
        ]);
        let config = builder
            .with_no_client_auth()
            .with_single_cert(
                vec![tokio_rustls::rustls::pki_types::CertificateDer::from(
                    pinned.der().to_vec(),
                )],
                tokio_rustls::rustls::pki_types::PrivateKeyDer::Pkcs8(
                    tokio_rustls::rustls::pki_types::PrivatePkcs8KeyDer::from(key.serialize_der()),
                ),
            )
            .unwrap();
        let (port, after_handshake) = accept_fake_client(config).await;
        remembered(
            &store_path,
            &format!("127.0.0.1:{port}"),
            &fingerprint_of(pinned.der().as_ref()),
        );
        let _ = connect(
            &request("tab-right-12", target("127.0.0.1", port, false), Some("pw")),
            &secrets,
            &store_path,
            None,
            None,
        )
        .await
        .map(|_| ());
        let seen = tokio::time::timeout(Duration::from_secs(5), after_handshake)
            .await
            .unwrap()
            .unwrap();
        assert!(
            !seen.is_empty(),
            "the right key over TLS 1.2 did not reach CredSSP"
        );
    }

    /// R6's acceptance criterion: with an unpinned certificate the pin check refuses **before**
    /// CredSSP, so not one byte is written after the TLS handshake. With a pinned one the very same
    /// server does receive bytes (CredSSP's first token), so the zero above means "stopped at the
    /// pin", not "never wrote anything".
    #[tokio::test]
    async fn no_credssp_bytes_are_written_for_a_certificate_that_is_not_pinned() {
        let dir = tempfile::tempdir().unwrap();
        let store_path = dir.path().join("rdp_known_hosts.json");
        let secrets: SharedSecrets = crate::secrets::MemoryStore::shared();
        let (port, server) = fake_server().await;
        let err = connect(
            &request("tab-pin", target("127.0.0.1", port, false), Some("pw")),
            &secrets,
            &store_path,
            None,
            None,
        )
        .await
        .err()
        .expect("an unknown certificate does not connect");
        let seen = tokio::time::timeout(Duration::from_secs(5), server.after_handshake)
            .await
            .unwrap()
            .unwrap();
        assert!(
            seen.is_empty(),
            "CredSSP bytes were written before the pin check: {seen:?}"
        );
        match err {
            RdpError::UnknownHost { fingerprint, .. } => {
                assert_eq!(fingerprint, server.fingerprint)
            }
            other => panic!("{other:?}"),
        }
        assert!(
            KnownHosts::load(&store_path).unwrap().list().is_empty(),
            "nothing was stored"
        );

        // Re-connecting with the accepted fingerprint runs on, so the server then reads CredSSP.
        let (port, server) = fake_server().await;
        let mut accepted = request("tab-pin", target("127.0.0.1", port, false), Some("pw"));
        accepted.trusted_fingerprint = Some(server.fingerprint.clone());
        accepted.trust = Trust::Always;
        let _ = connect(&accepted, &secrets, &store_path, None, None)
            .await
            .map(|_| ());
        let seen = tokio::time::timeout(Duration::from_secs(5), server.after_handshake)
            .await
            .unwrap()
            .unwrap();
        assert!(
            !seen.is_empty(),
            "a pinned certificate did not reach CredSSP at all"
        );
        let pins = KnownHosts::load(&store_path).unwrap();
        assert_eq!(
            pins.get(&format!("127.0.0.1:{port}"))
                .map(|p| p.spki_sha256.clone()),
            Some(server.fingerprint.clone())
        );
    }

    /// R6b: a changed key is refused with both fingerprints and never accepted, even when the caller
    /// passes a fingerprint for it; no byte reaches CredSSP.
    #[tokio::test]
    async fn a_changed_key_is_refused_before_credssp() {
        let dir = tempfile::tempdir().unwrap();
        let store_path = dir.path().join("rdp_known_hosts.json");
        let secrets: SharedSecrets = crate::secrets::MemoryStore::shared();
        let (port, server) = fake_server().await;
        let address = format!("127.0.0.1:{port}");
        remembered(&store_path, &address, "AA:BB:CC");
        let mut asked = request("tab-changed", target("127.0.0.1", port, false), Some("pw"));
        asked.trusted_fingerprint = Some(server.fingerprint.clone());
        let err = connect(&asked, &secrets, &store_path, None, None)
            .await
            .err()
            .expect("a changed key never connects");
        let seen = tokio::time::timeout(Duration::from_secs(5), server.after_handshake)
            .await
            .unwrap()
            .unwrap();
        assert!(seen.is_empty(), "bytes before the pin check: {seen:?}");
        match err {
            RdpError::CertificateChanged { old, new } => {
                assert_eq!(old, "AA:BB:CC");
                assert_eq!(new, server.fingerprint);
            }
            other => panic!("{other:?}"),
        }
        // Still pinned: the refusal changed nothing.
        assert_eq!(
            KnownHosts::load(&store_path)
                .unwrap()
                .get(&address)
                .unwrap()
                .spki_sha256,
            "AA:BB:CC"
        );
    }

    /// A session with no user name and TLS without NLA allowed: what the negotiation below is
    /// answered with.
    fn anonymous_target(host: &str, port: u16) -> NativeTarget {
        serde_json::from_value(serde_json::json!({
            "host": host,
            "port": port,
            "allowNonNla": true,
        }))
        .unwrap()
    }

    /// A server that answers the negotiation with HYBRID_REQUIRED_BY_SERVER wants NLA, which needs
    /// a user name: with TLS without NLA allowed and no user name that is `UsernameRequired`, not
    /// "no NLA" (D4, R6c).
    #[tokio::test]
    async fn a_server_that_requires_nla_asks_for_a_user_name() {
        let dir = tempfile::tempdir().unwrap();
        let secrets: SharedSecrets = crate::secrets::MemoryStore::shared();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut header = [0u8; 4];
            tokio::io::AsyncReadExt::read_exact(&mut stream, &mut header)
                .await
                .unwrap();
            let length = u16::from_be_bytes([header[2], header[3]]) as usize;
            let mut body = vec![0u8; length.saturating_sub(4)];
            tokio::io::AsyncReadExt::read_exact(&mut stream, &mut body)
                .await
                .unwrap();
            let failure = ironrdp_pdu::encode_vec(&ironrdp_pdu::x224::X224(
                ironrdp_pdu::nego::ConnectionConfirm::Failure {
                    code: ironrdp_pdu::nego::FailureCode::HYBRID_REQUIRED_BY_SERVER,
                },
            ))
            .unwrap();
            tokio::io::AsyncWriteExt::write_all(&mut stream, &failure)
                .await
                .unwrap();
        });
        let err = connect(
            &request("tab-nla", anonymous_target("127.0.0.1", port), None),
            &secrets,
            &dir.path().join("rdp_known_hosts.json"),
            None,
            None,
        )
        .await
        .err()
        .expect("a server that requires NLA does not connect without a user name");
        assert!(matches!(err, RdpError::UsernameRequired), "{err:?}");
    }

    /// A server that accepts only standard RDP security is refused by the connector (PRD §9): no
    /// TLS, no password.
    #[tokio::test]
    async fn a_server_that_selects_standard_rdp_security_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let secrets: SharedSecrets = crate::secrets::MemoryStore::shared();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut header = [0u8; 4];
            tokio::io::AsyncReadExt::read_exact(&mut stream, &mut header)
                .await
                .unwrap();
            let length = u16::from_be_bytes([header[2], header[3]]) as usize;
            let mut body = vec![0u8; length.saturating_sub(4)];
            tokio::io::AsyncReadExt::read_exact(&mut stream, &mut body)
                .await
                .unwrap();
            let confirm = ironrdp_pdu::encode_vec(&ironrdp_pdu::x224::X224(
                ironrdp_pdu::nego::ConnectionConfirm::Response {
                    flags: ironrdp_pdu::nego::ResponseFlags::empty(),
                    // PROTOCOL_RDP: an empty protocol set.
                    protocol: ironrdp_pdu::nego::SecurityProtocol::empty(),
                },
            ))
            .unwrap();
            tokio::io::AsyncWriteExt::write_all(&mut stream, &confirm)
                .await
                .unwrap();
            // Read whatever else arrives (it must be nothing) until the client closes.
            let mut seen = Vec::new();
            let mut buffer = [0u8; 512];
            while let Ok(n) = tokio::io::AsyncReadExt::read(&mut stream, &mut buffer).await {
                if n == 0 {
                    break;
                }
                seen.extend_from_slice(&buffer[..n]);
            }
            let _ = tx.send(seen);
        });
        let err = connect(
            &request("tab-rdp-sec", target("127.0.0.1", port, false), Some("pw")),
            &secrets,
            &dir.path().join("rdp_known_hosts.json"),
            None,
            None,
        )
        .await
        .err()
        .expect("standard RDP security is refused");
        let seen = tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .unwrap()
            .unwrap();
        assert!(seen.is_empty(), "the client wrote after refusing: {seen:?}");
        assert!(
            matches!(
                err,
                RdpError::StandardSecurityOnly | RdpError::Protocol { .. }
            ),
            "{err:?}"
        );
    }

    // ---- the tab menu's Sign out and Disconnect (R14a)

    /// A live session's loop over an in-memory stream, as `run` drives a TLS one, with the
    /// other end as the server.
    fn session_pair() -> (
        TokioFramed<tokio::io::DuplexStream>,
        TokioFramed<tokio::io::DuplexStream>,
        ironrdp_session::ActiveStage,
        ironrdp_session::image::DecodedImage,
    ) {
        let (client, server) = tokio::io::duplex(64 * 1024);
        let stage = ironrdp_session::ActiveStageBuilder {
            static_channels: Default::default(),
            user_channel_id: 1007,
            io_channel_id: 1003,
            message_channel_id: None,
            share_id: 0x0001_03ea,
            compression_type: None,
            enable_server_pointer: false,
            pointer_software_rendering: false,
        }
        .build();
        let image = ironrdp_session::image::DecodedImage::new(
            ironrdp_graphics::image_processing::PixelFormat::BgrA32,
            800,
            600,
        );
        (
            TokioFramed::new(client),
            TokioFramed::new(server),
            stage,
            image,
        )
    }

    use ironrdp_tokio::{FramedWrite as _, TokioFramed};

    /// The server's MCS Disconnect Provider Ultimatum, which ends the session.
    fn ultimatum() -> Vec<u8> {
        use ironrdp_pdu::mcs::{DisconnectProviderUltimatum, DisconnectReason, McsMessage};
        use ironrdp_pdu::x224::X224;
        ironrdp_pdu::encode_vec(&X224(McsMessage::DisconnectProviderUltimatum(
            DisconnectProviderUltimatum::from_reason(DisconnectReason::ProviderInitiated),
        )))
        .unwrap()
    }

    /// The Share Data PDU the client sent in `frame` (an MCS Send Data Request on the I/O channel).
    fn share_data_of(frame: &[u8]) -> ironrdp_pdu::rdp::headers::ShareDataPdu {
        use ironrdp_pdu::mcs::McsMessage;
        use ironrdp_pdu::rdp::headers::{ShareControlHeader, ShareControlPdu};
        use ironrdp_pdu::x224::X224;
        let X224(message) = ironrdp_pdu::decode::<X224<McsMessage<'_>>>(frame).unwrap();
        let McsMessage::SendDataRequest(request) = message else {
            panic!("not a Send Data Request: {message:?}");
        };
        assert_eq!(request.channel_id, 1003, "sent on the I/O channel");
        let header = ironrdp_pdu::decode::<ShareControlHeader>(&request.user_data).unwrap();
        let ShareControlPdu::Data(data) = header.share_control_pdu else {
            panic!("not a Share Data PDU");
        };
        data.share_data_pdu
    }

    const LIMIT: Duration = Duration::from_secs(5);

    /// Sign out sends the Shutdown Request on the I/O channel, and the session ends signed out
    /// when the server ends it.
    #[tokio::test]
    async fn sign_out_sends_the_shutdown_request_and_ends_when_the_server_does() {
        let (mut client, mut server, mut stage, mut image) = session_pair();
        let (ask, sign_out) = tokio::sync::oneshot::channel();
        let session = tokio::spawn(async move {
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut Graphics::discard(),
                &mut Controls::none(),
            )
            .await
        });
        ask.send(()).unwrap();
        let (_, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .expect("the shutdown request is sent at once")
            .unwrap();
        assert!(matches!(
            share_data_of(&frame),
            ironrdp_pdu::rdp::headers::ShareDataPdu::ShutdownRequest
        ));
        server.write_all(&ultimatum()).await.unwrap();
        let ended = tokio::time::timeout(LIMIT, session).await.unwrap().unwrap();
        assert_eq!(ended.unwrap(), Ended::SignedOut);
    }

    /// A server that never answers the request does not keep the tab waiting: the connection is
    /// closed after the timeout, and the tab is told the session may still be signed in.
    #[tokio::test]
    async fn sign_out_closes_the_connection_when_the_server_does_not_answer() {
        let (mut client, mut server, mut stage, mut image) = session_pair();
        let (ask, sign_out) = tokio::sync::oneshot::channel();
        let session = tokio::spawn(async move {
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                Duration::from_millis(50),
                &mut Graphics::discard(),
                &mut Controls::none(),
            )
            .await
        });
        ask.send(()).unwrap();
        let _ = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .unwrap();
        let ended = tokio::time::timeout(LIMIT, session).await.unwrap().unwrap();
        assert_eq!(ended.unwrap(), Ended::SignOutRefused);
    }

    /// The server's Shutdown Request Denied PDU on the I/O channel.
    fn shutdown_denied() -> Vec<u8> {
        use ironrdp_pdu::mcs::{McsMessage, SendDataIndication};
        use ironrdp_pdu::rdp::client_info::CompressionType;
        use ironrdp_pdu::rdp::headers::{
            CompressionFlags, ShareControlHeader, ShareControlPdu, ShareDataHeader, ShareDataPdu,
            StreamPriority,
        };
        use ironrdp_pdu::x224::X224;
        let header = ShareControlHeader {
            share_control_pdu: ShareControlPdu::Data(ShareDataHeader {
                share_data_pdu: ShareDataPdu::ShutdownDenied,
                stream_priority: StreamPriority::Medium,
                compression_flags: CompressionFlags::empty(),
                compression_type: CompressionType::K8,
            }),
            pdu_source: 1002,
            share_id: 0x0001_03ea,
        };
        let user_data = ironrdp_pdu::encode_vec(&header).unwrap();
        ironrdp_pdu::encode_vec(&X224(McsMessage::SendDataIndication(SendDataIndication {
            initiator_id: 1002,
            channel_id: 1003,
            user_data: user_data.into(),
        })))
        .unwrap()
    }

    /// A server that denies the request keeps the session signed in (MS-RDPBCGR 1.3.1.4.1): the
    /// client ends the connection with the disconnect ultimatum and the tab is told the session
    /// was kept, not that it signed out.
    #[tokio::test]
    async fn a_denied_sign_out_disconnects_and_says_the_session_was_kept() {
        let (mut client, mut server, mut stage, mut image) = session_pair();
        let (ask, sign_out) = tokio::sync::oneshot::channel();
        let session = tokio::spawn(async move {
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut Graphics::discard(),
                &mut Controls::none(),
            )
            .await
        });
        ask.send(()).unwrap();
        let _ = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .unwrap();
        server.write_all(&shutdown_denied()).await.unwrap();
        let ended = tokio::time::timeout(LIMIT, session).await.unwrap().unwrap();
        assert_eq!(ended.unwrap(), Ended::SignOutRefused);
        let (_, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .expect("the disconnect ultimatum is sent")
            .unwrap();
        let message = ironrdp_pdu::decode::<
            ironrdp_pdu::x224::X224<ironrdp_pdu::mcs::McsMessage<'_>>,
        >(&frame)
        .unwrap()
        .0;
        assert!(
            matches!(
                message,
                ironrdp_pdu::mcs::McsMessage::DisconnectProviderUltimatum(_)
            ),
            "{message:?}"
        );
    }

    /// A server that drops the connection after the request has ended the session: that is a
    /// sign-out, not a failure.
    #[tokio::test]
    async fn a_server_that_hangs_up_after_the_request_signed_out() {
        let (mut client, mut server, mut stage, mut image) = session_pair();
        let (ask, sign_out) = tokio::sync::oneshot::channel();
        let session = tokio::spawn(async move {
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut Graphics::discard(),
                &mut Controls::none(),
            )
            .await
        });
        ask.send(()).unwrap();
        let _ = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .unwrap();
        drop(server);
        let ended = tokio::time::timeout(LIMIT, session).await.unwrap().unwrap();
        assert_eq!(ended.unwrap(), Ended::SignedOut);
    }

    /// Without Sign out, the server's end is still the server's (`closed`), and a dropped request
    /// channel (the tab went away) sends nothing.
    #[tokio::test]
    async fn without_sign_out_the_server_ends_the_session() {
        let (mut client, mut server, mut stage, mut image) = session_pair();
        let (ask, sign_out) = tokio::sync::oneshot::channel::<()>();
        let session = tokio::spawn(async move {
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut Graphics::discard(),
                &mut Controls::none(),
            )
            .await
        });
        drop(ask);
        server.write_all(&ultimatum()).await.unwrap();
        let ended = tokio::time::timeout(LIMIT, session).await.unwrap().unwrap();
        assert_eq!(ended.unwrap(), Ended::ByServer);
    }

    /// The manager hands Sign out to a live session only, once, and keeps its slot so the end is
    /// reported; Disconnect ends a live session only and leaves a connecting one alone.
    #[tokio::test]
    async fn the_manager_signs_out_and_disconnects_live_sessions_only() {
        let manager = RdpManager::default();
        assert!(!manager.sign_out("tab-1"), "nothing to sign out");
        assert!(!manager.disconnect("tab-1", || {}), "nothing to disconnect");

        let connecting = manager.begin("tab-1").unwrap();
        assert!(
            !manager.sign_out("tab-1"),
            "a connecting session is not signed out"
        );
        assert!(!manager.disconnect("tab-1", || {}), "nor disconnected");

        let task = tokio::spawn(std::future::pending::<()>());
        let (ask, mut asked) = tokio::sync::oneshot::channel();
        assert!(manager.publish("tab-1", connecting.generation, task.abort_handle(), ask, None, std::sync::Arc::new(crate::rdp::stats::Stats::new())));
        assert!(manager.sign_out("tab-1"));
        assert!(asked.try_recv().is_ok(), "the session is asked");
        assert!(!manager.sign_out("tab-1"), "only once");
        assert_eq!(manager.live(), vec!["tab-1".to_string()], "the slot stays");

        assert!(manager.disconnect("tab-1", || {}));
        assert_eq!(manager.live(), Vec::<String>::new());
        assert!(
            tokio::time::timeout(LIMIT, task)
                .await
                .unwrap()
                .unwrap_err()
                .is_cancelled(),
            "the session task is aborted, which drops its socket"
        );
        assert!(
            !manager.disconnect("tab-1", || {}),
            "disconnecting twice is a no-op"
        );
    }

    /// R3-001/R4-001: Disconnect tells the tab (`disconnected`) before the session's task, and so
    /// its socket, is dropped: the tab never sees its socket close first.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn disconnect_tells_the_tab_before_the_socket_is_dropped() {
        let manager = RdpManager::default();
        let attempt = manager.begin("tab-1").unwrap();
        let (held, mut dropped) = tokio::sync::oneshot::channel::<()>();
        let task = tokio::spawn(async move {
            let _held = held;
            std::future::pending::<()>().await
        });
        let (ask, _asked) = tokio::sync::oneshot::channel();
        assert!(manager.publish("tab-1", attempt.generation, task.abort_handle(), ask, None, std::sync::Arc::new(crate::rdp::stats::Stats::new())));
        let mut running_when_told = None;
        assert!(manager.disconnect("tab-1", || {
            // Time for an aborted task to be dropped on a worker: it must not be aborted yet.
            std::thread::sleep(Duration::from_millis(100));
            running_when_told = Some(matches!(
                dropped.try_recv(),
                Err(tokio::sync::oneshot::error::TryRecvError::Empty)
            ));
        }));
        assert_eq!(
            running_when_told,
            Some(true),
            "the socket was dropped first"
        );
        assert!(
            tokio::time::timeout(LIMIT, task)
                .await
                .unwrap()
                .unwrap_err()
                .is_cancelled()
        );
        assert!(manager.live().is_empty());
    }

    /// The tab is told how its session ended, in the shape the webview reads.
    #[test]
    fn session_events_name_the_menu_actions() {
        let signed_out =
            serde_json::to_value(SessionEvent::SignedOut { id: "rdp:t".into() }).unwrap();
        assert_eq!(
            signed_out,
            serde_json::json!({ "kind": "signedOut", "id": "rdp:t" })
        );
        let disconnected =
            serde_json::to_value(SessionEvent::Disconnected { id: "rdp:t".into() }).unwrap();
        assert_eq!(
            disconnected,
            serde_json::json!({ "kind": "disconnected", "id": "rdp:t" })
        );
        let refused =
            serde_json::to_value(SessionEvent::SignOutRefused { id: "rdp:t".into() }).unwrap();
        assert_eq!(
            refused,
            serde_json::json!({ "kind": "signOutRefused", "id": "rdp:t" })
        );
    }

    // ---- Path B rendering (slice 8)

    /// The session advertises the graphics pipeline, which `graphics` draws (R7).
    #[test]
    fn the_connector_advertises_the_graphics_pipeline() {
        let conn = connection(false);
        let config = config_for(&conn, Some("alice"), Some("pw")).unwrap();
        assert!(config.support_dyn_vc_gfx_protocol);
    }

    /// A failure on the graphics thread (a decoder error or a §9 limit) ends the session with that
    /// error instead of leaving it running without a picture.
    #[tokio::test]
    async fn a_graphics_failure_ends_the_session_with_its_error() {
        let (mut client, _server, mut stage, mut image) = session_pair();
        let (_ask, sign_out) = tokio::sync::oneshot::channel::<()>();
        let (replies, receiver) = tokio::sync::mpsc::unbounded_channel();
        let mut graphics = Graphics {
            replies: Some(receiver),
            ..Graphics::discard()
        };
        replies
            .send(crate::rdp::graphics::GfxReply::Failed(RdpError::Protocol {
                stage: "graphics".into(),
            }))
            .unwrap();
        let ended = tokio::time::timeout(
            LIMIT,
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut graphics,
                &mut Controls::none(),
            ),
        )
        .await
        .expect("the failure ends the loop at once");
        match ended {
            Err(RdpError::Protocol { stage }) => assert_eq!(stage, "graphics"),
            other => panic!("{other:?}"),
        }
    }

    /// R3-004: what the graphics thread answers reaches the server, as a DRDYNVC Data PDU for the
    /// graphics channel on the DRDYNVC static channel.
    #[tokio::test]
    async fn graphics_replies_reach_the_server_as_dynamic_channel_data() {
        use ironrdp_dvc::pdu::{DrdynvcClientPdu, DrdynvcDataPdu};
        use ironrdp_egfx::pdu::{FrameAcknowledgePdu, GfxPdu, QueueDepth};
        use ironrdp_pdu::mcs::McsMessage;
        use ironrdp_pdu::x224::X224;
        const DRDYNVC: u16 = 1004;
        let (mut client, mut server, _, mut image) = session_pair();
        let mut channels = ironrdp_svc::StaticChannelSet::new();
        channels.insert(ironrdp_dvc::DrdynvcClient::new());
        channels.attach_channel_id(
            std::any::TypeId::of::<ironrdp_dvc::DrdynvcClient>(),
            DRDYNVC,
        );
        let mut stage = ironrdp_session::ActiveStageBuilder {
            static_channels: channels,
            user_channel_id: 1007,
            io_channel_id: 1003,
            message_channel_id: None,
            share_id: 0x0001_03ea,
            compression_type: None,
            enable_server_pointer: false,
            pointer_software_rendering: false,
        }
        .build();
        let (replies, receiver) = tokio::sync::mpsc::unbounded_channel();
        let mut graphics = Graphics {
            replies: Some(receiver),
            ..Graphics::discard()
        };
        let ack = GfxPdu::FrameAcknowledge(FrameAcknowledgePdu {
            queue_depth: QueueDepth::Unavailable,
            frame_id: 7,
            total_frames_decoded: 1,
        });
        replies
            .send(crate::rdp::graphics::GfxReply::Send {
                channel_id: 5,
                messages: vec![Box::new(ack.clone())],
            })
            .unwrap();
        let (_ask, sign_out) = tokio::sync::oneshot::channel::<()>();
        let session = tokio::spawn(async move {
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut graphics,
                &mut Controls::none(),
            )
            .await
        });
        let (_, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .expect("the reply is written")
            .unwrap();
        session.abort();
        let X224(message) = ironrdp_pdu::decode::<X224<McsMessage<'_>>>(&frame).unwrap();
        let McsMessage::SendDataRequest(request) = message else {
            panic!("not a Send Data Request: {message:?}");
        };
        assert_eq!(request.channel_id, DRDYNVC, "on the DRDYNVC static channel");
        // The static channel's header (length and flags), then the DRDYNVC PDU.
        let header =
            ironrdp_pdu::decode::<ironrdp_pdu::rdp::vc::ChannelPduHeader>(&request.user_data)
                .unwrap();
        let body = &request.user_data[8..];
        assert_eq!(header.length as usize, body.len());
        let expected = DrdynvcClientPdu::Data(DrdynvcDataPdu::Data(
            ironrdp_dvc::pdu::DataPdu::new(5, ironrdp_pdu::encode_vec(&ack).unwrap()),
        ));
        assert_eq!(
            ironrdp_pdu::decode::<DrdynvcClientPdu>(body).unwrap(),
            expected,
            "a Data PDU for the graphics channel carrying the acknowledgement"
        );
    }

    /// A fast-path update carrying surface bits of a codec nobody knows.
    fn undecodable_surface_bits() -> Vec<u8> {
        let mut command = Vec::new();
        command.extend_from_slice(&1u16.to_le_bytes()); // CMDTYPE_SET_SURFACE_BITS
        for edge in [0u16, 0, 1, 1] {
            command.extend_from_slice(&edge.to_le_bytes());
        }
        command.extend_from_slice(&[32, 0, 0, 0x42]); // bpp, flags, reserved, codec 0x42
        command.extend_from_slice(&1u16.to_le_bytes());
        command.extend_from_slice(&1u16.to_le_bytes());
        command.extend_from_slice(&0u32.to_le_bytes()); // no bitmap data
        let mut update = vec![0x04]; // FASTPATH_UPDATETYPE_SURFCMDS, one fragment, uncompressed
        update.extend_from_slice(&u16::try_from(command.len()).unwrap().to_le_bytes());
        update.extend_from_slice(&command);
        let mut pdu = vec![0x00, u8::try_from(2 + update.len()).unwrap()];
        pdu.extend_from_slice(&update);
        pdu
    }

    /// R4-003: a legacy picture the session cannot decode ends it with the graphics error the guide
    /// quotes, not the negotiation's text.
    #[tokio::test]
    async fn an_undecodable_legacy_picture_ends_the_session_with_the_graphics_error() {
        let (mut client, mut server, mut stage, mut image) = session_pair();
        let (_ask, sign_out) = tokio::sync::oneshot::channel::<()>();
        let session = tokio::spawn(async move {
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut Graphics::discard(),
                &mut Controls::none(),
            )
            .await
        });
        server.write_all(&undecodable_surface_bits()).await.unwrap();
        let ended = tokio::time::timeout(LIMIT, session).await.unwrap().unwrap();
        match ended {
            Err(RdpError::Protocol { stage }) => assert_eq!(stage, "graphics"),
            other => panic!("{other:?}"),
        }
    }

    /// The password these tests carry through a failing connection: it must never reach the log.
    const LOG_SECRET: &str = "hunter2-not-in-the-log";

    /// S21: a connection that fails is written to the diagnostic log with its typed code, and the
    /// password the request carried is not.
    #[tokio::test]
    async fn a_failed_connection_is_logged_without_its_password() {
        let captured = crate::diaglog::capture::start();
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path().join("rdp_known_hosts.json");
        let secrets: SharedSecrets = crate::secrets::MemoryStore::shared();
        // Port 1 on loopback: privileged, so no test (and nothing else here) ever listens on it, and
        // the connection is refused deterministically. An ephemeral port released by a test could be
        // taken by another test's mock server in between, and that server would answer instead.
        let port = 1;
        let err = connect(
            &request(
                "tab-log",
                target("127.0.0.1", port, false),
                Some(LOG_SECRET),
            ),
            &secrets,
            &store,
            None,
            None,
        )
        .await
        .err()
        .expect("nothing listens there");
        assert!(matches!(err, RdpError::Unreachable { .. }), "{err:?}");
        let text = captured.text();
        assert!(text.contains("ERROR rdp:"), "no entry was written: {text}");
        assert!(text.contains("unreachable"), "no error code: {text}");
        assert!(
            !text.contains(LOG_SECRET),
            "the password reached the log: {text}"
        );
    }

    /// S21: a live session that ends in a typed failure is logged with the session's id, its code
    /// and its stage.
    #[tokio::test]
    async fn a_live_session_failure_is_logged_with_its_id() {
        let captured = crate::diaglog::capture::start();
        let (server, _ticket) =
            crate::rdp::transport::bind(crate::rdp::transport::app_origins())
                .await
                .expect("bind");
        let queue = crate::rdp::transport::FrameQueue::new(crate::rdp::transport::FRAME_BUDGET);
        let event = crate::rdp::supervise(
            |_sink, _controls| async move {
                Err(RdpError::Protocol {
                    stage: "graphics".to_string(),
                })
            },
            server,
            queue,
            "tab-log".to_string(),
            || true,
            |_| {},
        )
        .await;
        assert!(
            matches!(event, Some(SessionEvent::Failed { .. })),
            "{event:?}"
        );
        let text = captured.text();
        assert!(text.contains("ERROR rdp: session"), "no entry: {text}");
        assert!(text.contains("tab-log"), "no session id: {text}");
        assert!(text.contains("protocol"), "no error code: {text}");
        assert!(text.contains("stage=graphics"), "no stage: {text}");
    }
}

// ---------------------------------------------------------------- Path B rendering (slice 8)

mod path_b {
    use std::sync::{Arc, Mutex, mpsc};
    use std::time::Duration;

    use ironrdp_egfx::pdu::{
        CapabilitiesConfirmPdu, CapabilitiesV10Flags, CapabilitiesV81Flags, CapabilitiesV103Flags,
        CapabilitiesV104Flags, CapabilitiesV107Flags, CapabilitySet, Color, CreateSurfacePdu,
        EndFramePdu, GfxPdu, MapSurfaceToOutputPdu, PixelFormat, ResetGraphicsPdu, SolidFillPdu,
        StartFramePdu, Timestamp,
    };
    use ironrdp_pdu::geometry::{ExclusiveRectangle, InclusiveRectangle};

    use crate::rdp::frames::{self, PixelOrder, Rect, RectsMessage};
    use crate::rdp::graphics::{self, Clock, GfxReply};
    use crate::rdp::session::RdpError;
    use crate::rdp::transport::FrameSink;

    const LIMIT: Duration = Duration::from_secs(5);

    fn rect(x: u16, y: u16, width: u16, height: u16) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    /// One parsed rectangle of a frame message: where it goes and its BGRA bytes.
    #[derive(Debug, PartialEq)]
    struct Parsed {
        rect: Rect,
        pixels: Vec<u8>,
    }

    /// Reads a message the way the webview does, checking the P1 header.
    fn parse(message: &[u8]) -> (u8, u32, u64, Vec<u8>) {
        assert!(message.len() >= frames::HEADER_LEN, "{message:?}");
        let kind = message[0];
        let surface = u32::from_le_bytes(message[1..5].try_into().unwrap());
        let ts = u64::from_le_bytes(message[5..13].try_into().unwrap());
        (kind, surface, ts, message[13..].to_vec())
    }

    fn rects_of(message: &[u8]) -> Vec<Parsed> {
        let (kind, surface, _, payload) = parse(message);
        assert_eq!(kind, frames::KIND_RECTS);
        assert_eq!(surface, frames::OUTPUT_SURFACE);
        let count = u32::from_le_bytes(payload[0..4].try_into().unwrap());
        let mut at = 4;
        let mut out = Vec::new();
        let u16_at = |at: usize| u16::from_le_bytes(payload[at..at + 2].try_into().unwrap());
        for _ in 0..count {
            let r = rect(u16_at(at), u16_at(at + 2), u16_at(at + 4), u16_at(at + 6));
            at += frames::RECT_HEADER_LEN;
            let len = usize::from(r.width) * usize::from(r.height) * 4;
            out.push(Parsed {
                rect: r,
                pixels: payload[at..at + len].to_vec(),
            });
            at += len;
        }
        assert_eq!(at, payload.len(), "nothing after the last rectangle");
        out
    }

    // ---- the wire format (P1, P7)

    #[test]
    fn size_messages_follow_the_p1_layout() {
        let message = frames::size_message(0x0102_0304_0506_0708, 1920, 1080);
        let mut expected = vec![frames::KIND_SIZE, 0, 0, 0, 0];
        expected.extend_from_slice(&0x0102_0304_0506_0708u64.to_le_bytes());
        expected.extend_from_slice(&1920u16.to_le_bytes());
        expected.extend_from_slice(&1080u16.to_le_bytes());
        assert_eq!(message, expected);
    }

    /// Rectangles are BGRA on the wire whatever the source order, tight rows from a decoder or a
    /// window of a full image with its stride.
    #[test]
    fn rectangles_are_sent_as_bgra_from_either_source() {
        let mut message = RectsMessage::new(42, (8, 8), 64, 2);
        // 2×1 RGBA pixels: red, then green.
        assert!(message.push_tight(
            rect(1, 2, 2, 1),
            &[255, 0, 0, 255, 0, 255, 0, 255],
            PixelOrder::Rgba
        ));
        // A 4×3 BGRA image (stride 16), whose pixel (x, y) is [x, y, 9, 255]; send its 2×2 at (1, 1).
        let mut image = Vec::new();
        for y in 0..3u8 {
            for x in 0..4u8 {
                image.extend_from_slice(&[x, y, 9, 255]);
            }
        }
        assert!(message.push_from_image(rect(1, 1, 2, 2), &image, 16, PixelOrder::Bgra));
        assert_eq!(message.len(), 2);
        let bytes = message.finish().expect("two rectangles");
        assert_eq!(parse(&bytes).2, 42, "the timestamp");
        assert_eq!(
            rects_of(&bytes),
            vec![
                Parsed {
                    rect: rect(1, 2, 2, 1),
                    pixels: vec![0, 0, 255, 255, 0, 255, 0, 255],
                },
                Parsed {
                    rect: rect(1, 1, 2, 2),
                    pixels: vec![1, 1, 9, 255, 2, 1, 9, 255, 1, 2, 9, 255, 2, 2, 9, 255],
                },
            ]
        );
    }

    /// PRD §9: a rectangle outside its surface, or whose pixels do not match its size, is
    /// rejected; a frame with nothing left sends nothing.
    #[test]
    fn rectangles_outside_the_surface_or_of_the_wrong_size_are_dropped() {
        let mut message = RectsMessage::new(0, (8, 8), 0, 0);
        let pixel = [0u8; 4];
        assert!(
            !message.push_tight(rect(8, 0, 1, 1), &pixel, PixelOrder::Bgra),
            "right of it"
        );
        assert!(
            !message.push_tight(rect(0, 7, 1, 2), &[0; 8], PixelOrder::Bgra),
            "below it"
        );
        assert!(
            !message.push_tight(rect(u16::MAX, 0, 2, 1), &[0; 8], PixelOrder::Bgra),
            "overflow"
        );
        assert!(
            !message.push_tight(rect(0, 0, 2, 1), &pixel, PixelOrder::Bgra),
            "too few bytes"
        );
        assert!(
            !message.push_tight(rect(0, 0, 1, 1), &[0; 8], PixelOrder::Bgra),
            "too many"
        );
        assert!(
            !message.push_tight(rect(0, 0, 0, 1), &[], PixelOrder::Bgra),
            "empty"
        );
        assert!(
            !message.push_from_image(rect(0, 0, 2, 2), &[0; 12], 8, PixelOrder::Bgra),
            "past the image"
        );
        assert!(
            !message.push_from_image(rect(0, 0, 0, 1), &[0; 16], 8, PixelOrder::Bgra),
            "empty"
        );
        assert!(
            !message.push_from_image(rect(0, 0, 3, 1), &[0; 16], 8, PixelOrder::Bgra),
            "wider than a row"
        );
        assert!(message.is_empty());
        assert!(message.finish().is_none());
    }

    /// The legacy path's damage is coalesced: a rectangle inside another is dropped, neighbours
    /// that tile a larger rectangle are merged, distant ones stay apart.
    #[test]
    fn legacy_damage_is_coalesced() {
        let merged = frames::coalesce(&[
            rect(0, 0, 100, 10),
            rect(0, 10, 100, 10),
            rect(10, 2, 5, 5),
            rect(500, 500, 4, 4),
        ]);
        assert_eq!(merged.len(), 2, "{merged:?}");
        assert!(merged.contains(&rect(0, 0, 100, 20)), "{merged:?}");
        assert!(merged.contains(&rect(500, 500, 4, 4)), "{merged:?}");
        // Two far apart rectangles are not merged into a mostly unchanged box.
        assert_eq!(
            frames::coalesce(&[rect(0, 0, 2, 2), rect(1000, 1000, 2, 2)]).len(),
            2
        );
        // Too many become their bounding box.
        let many: Vec<Rect> = (0..200u16).map(|i| rect(i * 3, i * 2, 1, 1)).collect();
        assert_eq!(frames::coalesce(&many), vec![rect(0, 0, 598, 399)]);
        assert!(frames::coalesce(&[]).is_empty());
    }

    /// One EGFX frame's regions without those another region covers (the compositor reads them
    /// all at the end of the frame, so a covered one repeats the same pixels).
    #[test]
    fn covered_egfx_regions_are_dropped() {
        let kept = frames::drop_covered(vec![
            (rect(2, 2, 2, 2), 'a'),
            (rect(0, 0, 10, 10), 'b'),
            (rect(20, 0, 5, 5), 'c'),
            (rect(0, 0, 10, 10), 'd'),
        ]);
        let names: Vec<char> = kept.iter().map(|(_, name)| *name).collect();
        assert_eq!(names.len(), 2, "{names:?}");
        assert!(names.contains(&'c'));
        assert!(
            names.contains(&'b') ^ names.contains(&'d'),
            "one of the equal ones: {names:?}"
        );
    }

    /// B2: frames drained together keep their order, so a region is dropped only when a later one
    /// covers it. An earlier region that covers a later one holds older pixels: the later one is
    /// newer and must be kept.
    #[test]
    fn a_region_covered_only_by_an_earlier_one_is_kept() {
        let kept = frames::drop_covered(vec![(rect(0, 0, 10, 10), 'a'), (rect(2, 2, 2, 2), 'b')]);
        let names: Vec<char> = kept.iter().map(|(_, name)| *name).collect();
        assert_eq!(names, vec!['a', 'b'], "both kept, in order");
    }

    /// The mirror of the above: a region a later one covers is painted over anyway, so it is
    /// dropped.
    #[test]
    fn a_region_covered_by_a_later_one_is_dropped() {
        let kept = frames::drop_covered(vec![(rect(2, 2, 2, 2), 'a'), (rect(0, 0, 10, 10), 'b')]);
        let names: Vec<char> = kept.iter().map(|(_, name)| *name).collect();
        assert_eq!(names, vec!['b']);
    }

    fn inclusive(left: u16, top: u16, right: u16, bottom: u16) -> InclusiveRectangle {
        InclusiveRectangle {
            left,
            top,
            right,
            bottom,
        }
    }

    /// B1 (PRD §9, review R3-001): legacy damage is clipped to the image before it is coalesced,
    /// so damage reaching past the image still draws what is inside it, and a hostile rectangle far
    /// outside never makes the message (or its reservation) larger than the surface.
    #[test]
    fn out_of_surface_legacy_damage_is_clipped_before_coalescing() {
        let image = ironrdp_session::image::DecodedImage::new(
            ironrdp_graphics::image_processing::PixelFormat::BgrA32,
            1024,
            768,
        );
        let damage = [inclusive(0, 0, 999, 99), inclusive(500, 0, 1099, 99)];
        let message = graphics::legacy_frame(&image, &damage, 1)
            .expect("the damage inside the image is sent");
        let rects = rects_of(&message);
        assert_eq!(
            rects.len(),
            1,
            "{:?}",
            rects.iter().map(|p| p.rect).collect::<Vec<_>>()
        );
        let sent = rects[0].rect;
        assert_eq!((sent.x, sent.y, sent.height), (0, 0, 100), "{sent:?}");
        assert!(sent.width >= 1000, "{sent:?}");
        assert!(sent.within(1024, 768), "clipped to the image: {sent:?}");

        let small: Vec<InclusiveRectangle> = (0..64u16)
            .map(|i| inclusive(i * 8, i * 4, i * 8 + 3, i * 4 + 3))
            .collect();
        let mut damage = small.clone();
        damage.push(inclusive(32768, 32768, 65534, 65534));
        let message = graphics::legacy_frame(&image, &damage, 1)
            .expect("the rectangles inside the image are still sent");
        let bound = frames::HEADER_LEN + 4 + 65 * frames::RECT_HEADER_LEN + 1024 * 768 * 4;
        assert!(message.len() <= bound, "{} bytes", message.len());
        assert!(
            message.capacity() <= bound,
            "no reservation beyond the surface: {} bytes",
            message.capacity()
        );
        let rects = rects_of(&message);
        assert!(rects.iter().all(|p| p.rect.within(1024, 768)));
        for damaged in small.iter().filter_map(Rect::from_inclusive) {
            assert!(
                rects.iter().any(|p| p.rect.contains(&damaged)),
                "{damaged:?} is sent"
            );
        }
    }

    /// The image legacy updates are decoded into is read once per update, coalesced.
    #[test]
    fn a_legacy_update_becomes_one_message_from_the_image() {
        let image = ironrdp_session::image::DecodedImage::new(
            ironrdp_graphics::image_processing::PixelFormat::BgrA32,
            64,
            32,
        );
        let damage = [
            InclusiveRectangle {
                left: 0,
                top: 0,
                right: 9,
                bottom: 4,
            },
            InclusiveRectangle {
                left: 0,
                top: 5,
                right: 9,
                bottom: 9,
            },
            // Partly outside the 64×32 image: its part inside is sent (B1, R3-001).
            InclusiveRectangle {
                left: 60,
                top: 30,
                right: 70,
                bottom: 40,
            },
            // Wholly outside it: dropped.
            InclusiveRectangle {
                left: 64,
                top: 0,
                right: 70,
                bottom: 4,
            },
        ];
        let message = graphics::legacy_frame(&image, &damage, 7).expect("one message");
        let rects: Vec<Rect> = rects_of(&message).iter().map(|p| p.rect).collect();
        assert_eq!(rects, vec![rect(0, 0, 10, 10), rect(60, 30, 4, 2)]);
        assert!(graphics::legacy_frame(&image, &[], 7).is_none());
    }

    // ---- the graphics pipeline on its own thread (P5)

    /// Frames as the webview would receive them.
    struct ToChannel(Mutex<mpsc::Sender<Vec<u8>>>);

    impl FrameSink for ToChannel {
        fn send(&self, frame: Vec<u8>) {
            let _ = self.0.lock().unwrap().send(frame);
        }
    }

    struct Running {
        forwarder: graphics::GfxForwarder,
        replies: tokio::sync::mpsc::UnboundedReceiver<GfxReply>,
        frames: mpsc::Receiver<Vec<u8>>,
    }

    fn running(desktop: (u16, u16)) -> Running {
        running_with(desktop, graphics::channel())
    }

    fn running_with(
        desktop: (u16, u16),
        (forwarder, pipeline): (graphics::GfxForwarder, graphics::Pipeline),
    ) -> Running {
        let (tx, frames) = mpsc::channel();
        let replies = pipeline
            .spawn(Arc::new(ToChannel(Mutex::new(tx))), Clock::start(), desktop)
            .unwrap();
        Running {
            forwarder,
            replies,
            frames,
        }
    }

    /// Server PDUs as one graphics channel message (ZGFX, uncompressed).
    fn payload(pdus: &[GfxPdu]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for pdu in pdus {
            bytes.extend(ironrdp_pdu::encode_vec(pdu).unwrap());
        }
        ironrdp_graphics::zgfx::wrap_uncompressed(&bytes)
    }

    /// The PDUs of a reply the session would write.
    fn pdus_of(reply: GfxReply) -> (u32, Vec<GfxPdu>) {
        match reply {
            GfxReply::Send {
                channel_id,
                messages,
            } => (
                channel_id,
                messages
                    .iter()
                    .map(|message| {
                        let bytes = ironrdp_pdu::encode_vec(message.as_ref()).unwrap();
                        ironrdp_pdu::decode::<GfxPdu>(&bytes).unwrap()
                    })
                    .collect(),
            ),
            GfxReply::Failed(error) => panic!("the pipeline failed: {error:?}"),
            GfxReply::Resized { .. } => unreachable!("skipped by `next`"),
            GfxReply::Frames { .. } => unreachable!("skipped by `next` for Path B"),
        }
    }

    /// The next reply, past the output sizes the thread reports.
    async fn next(replies: &mut tokio::sync::mpsc::UnboundedReceiver<GfxReply>) -> GfxReply {
        loop {
            match tokio::time::timeout(LIMIT, replies.recv())
                .await
                .expect("a reply in time")
                .expect("the thread is running")
            {
                GfxReply::Resized { .. } | GfxReply::Frames { .. } => {}
                reply => return reply,
            }
        }
    }

    /// R8: a ResetGraphics (the answer to a Display Control resize, with no reactivation) tells
    /// the session loop the output's new size.
    #[tokio::test]
    async fn a_reset_graphics_reports_the_new_size_to_the_session() {
        let mut run = running((1024, 768));
        run.forwarder.start(5).unwrap();
        let _ = next(&mut run.replies).await;
        let reset = GfxPdu::ResetGraphics(ResetGraphicsPdu {
            width: 1920,
            height: 1080,
            monitors: vec![],
        });
        let data = payload(&[confirm(), reset]);
        run.forwarder.process(5, &data).unwrap();
        loop {
            let reply = tokio::time::timeout(LIMIT, run.replies.recv());
            let reply = reply.await.unwrap();
            if let Some(GfxReply::Resized { width, height }) = reply {
                assert_eq!((width, height), (1920, 1080));
                break;
            }
            assert!(reply.is_some(), "the thread ended without the size");
        }
    }

    use ironrdp_dvc::DvcProcessor as _;

    /// Whether a capability set lets the server send H.264 (AVC420 or AVC444).
    fn implies_avc(set: &CapabilitySet) -> bool {
        match set {
            CapabilitySet::V8 { .. } => false,
            CapabilitySet::V8_1 { flags } => flags.contains(CapabilitiesV81Flags::AVC420_ENABLED),
            CapabilitySet::V10 { flags } | CapabilitySet::V10_2 { flags } => {
                !flags.contains(CapabilitiesV10Flags::AVC_DISABLED)
            }
            CapabilitySet::V10_1 => true,
            CapabilitySet::V10_3 { flags } => !flags.contains(CapabilitiesV103Flags::AVC_DISABLED),
            CapabilitySet::V10_4 { flags }
            | CapabilitySet::V10_5 { flags }
            | CapabilitySet::V10_6 { flags }
            | CapabilitySet::V10_6Err { flags } => {
                !flags.contains(CapabilitiesV104Flags::AVC_DISABLED)
            }
            CapabilitySet::V10_7 { flags } => !flags.contains(CapabilitiesV107Flags::AVC_DISABLED),
        }
    }

    /// Without an H.264 decoder (L3: OpenH264 not downloaded) no advertised set lets the server
    /// send H.264, yet the V10 versions are offered with AVC disabled, so RemoteFX Progressive and
    /// the other codecs are used and the session draws (R7).
    #[tokio::test]
    async fn without_an_h264_decoder_no_capability_set_allows_avc() {
        let mut run = running((64, 32));
        assert!(
            run.forwarder.start(3).unwrap().is_empty(),
            "the forwarder answers nothing itself"
        );
        let (channel_id, pdus) = pdus_of(next(&mut run.replies).await);
        assert_eq!(channel_id, 3);
        let [GfxPdu::CapabilitiesAdvertise(advertise)] = pdus.as_slice() else {
            panic!("{pdus:?}");
        };
        let sets: Vec<CapabilitySet> = advertise
            .0
            .iter()
            .map(|raw| raw.parsed().unwrap().expect("a known version"))
            .collect();
        assert!(sets.iter().all(|set| !implies_avc(set)), "{sets:?}");
        assert!(
            matches!(sets.first(), Some(CapabilitySet::V10_7 { .. })),
            "the newest version first: {sets:?}"
        );
        assert!(
            sets.iter()
                .any(|set| matches!(set, CapabilitySet::V10 { .. }))
        );
        assert!(
            sets.iter()
                .any(|set| matches!(set, CapabilitySet::V8 { .. }))
        );
        assert!(
            !sets.contains(&CapabilitySet::V10_1),
            "10.1 always implies AVC444"
        );
        assert_eq!(graphics::advertised_capabilities(false), sets);
    }

    fn confirm() -> GfxPdu {
        GfxPdu::CapabilitiesConfirm(CapabilitiesConfirmPdu::from_typed(&CapabilitySet::V10_7 {
            flags: CapabilitiesV107Flags::AVC_DISABLED | CapabilitiesV107Flags::SMALL_CACHE,
        }))
    }

    fn start_frame(frame_id: u32) -> GfxPdu {
        GfxPdu::StartFrame(StartFramePdu {
            timestamp: Timestamp {
                milliseconds: 0,
                seconds: 0,
                minutes: 0,
                hours: 0,
            },
            frame_id,
        })
    }

    /// The whole Path B pipeline on its thread: the graphics output's size, then one EGFX frame
    /// as one BGRA message at the surface's place on the output, and the frame acknowledged.
    #[tokio::test]
    async fn an_egfx_frame_becomes_one_bgra_message_and_is_acknowledged() {
        let mut run = running((800, 600));
        run.forwarder.start(5).unwrap();
        let _ = next(&mut run.replies).await;
        let answer = run
            .forwarder
            .process(
                5,
                &payload(&[
                    confirm(),
                    GfxPdu::ResetGraphics(ResetGraphicsPdu {
                        width: 64,
                        height: 32,
                        monitors: vec![],
                    }),
                    GfxPdu::CreateSurface(CreateSurfacePdu {
                        surface_id: 1,
                        width: 16,
                        height: 8,
                        pixel_format: PixelFormat::XRgb,
                    }),
                    GfxPdu::MapSurfaceToOutput(MapSurfaceToOutputPdu {
                        surface_id: 1,
                        output_origin_x: 4,
                        output_origin_y: 2,
                    }),
                    start_frame(1),
                    GfxPdu::SolidFill(SolidFillPdu {
                        surface_id: 1,
                        fill_pixel: Color {
                            b: 10,
                            g: 20,
                            r: 30,
                            xa: 255,
                        },
                        rectangles: vec![ExclusiveRectangle {
                            left: 0,
                            top: 0,
                            right: 16,
                            bottom: 8,
                        }],
                    }),
                    GfxPdu::EndFrame(EndFramePdu { frame_id: 1 }),
                ]),
            )
            .unwrap();
        assert!(answer.is_empty(), "decoding happens on the graphics thread");
        let (_, pdus) = pdus_of(next(&mut run.replies).await);
        assert!(
            pdus.iter()
                .any(|pdu| matches!(pdu, GfxPdu::FrameAcknowledge(ack) if ack.frame_id == 1)),
            "{pdus:?}"
        );
        let size = run.frames.recv_timeout(LIMIT).expect("the output size");
        let (kind, _, _, body) = parse(&size);
        assert_eq!(kind, frames::KIND_SIZE);
        assert_eq!(body, [64u16.to_le_bytes(), 32u16.to_le_bytes()].concat());
        let frame = run.frames.recv_timeout(LIMIT).expect("one frame message");
        let rects = rects_of(&frame);
        assert_eq!(rects.len(), 1, "{rects:?}");
        assert_eq!(rects[0].rect, rect(4, 2, 16, 8));
        assert!(
            rects[0]
                .pixels
                .chunks(4)
                .all(|pixel| pixel[..3] == [10, 20, 30]),
            "BGRA of the fill"
        );
        assert!(
            run.frames.recv_timeout(Duration::from_millis(200)).is_err(),
            "one message for the frame"
        );
    }

    async fn failure_of(run: &mut Running, pdus: &[GfxPdu]) -> RdpError {
        run.forwarder.start(5).unwrap();
        let _ = next(&mut run.replies).await;
        let mut all = vec![confirm()];
        all.extend_from_slice(pdus);
        let _ = run.forwarder.process(5, &payload(&all));
        loop {
            match next(&mut run.replies).await {
                GfxReply::Failed(error) => return error,
                GfxReply::Send { .. } | GfxReply::Resized { .. } | GfxReply::Frames { .. } => {}
            }
        }
    }

    /// PRD §9: a surface or graphics output over 8192 pixels on a side ends the session with an
    /// error (IronRDP's own limit is 16384).
    #[tokio::test]
    async fn surfaces_over_8192_pixels_end_the_session() {
        let mut run = running((800, 600));
        let error = failure_of(
            &mut run,
            &[GfxPdu::CreateSurface(CreateSurfacePdu {
                surface_id: 1,
                width: 8193,
                height: 16,
                pixel_format: PixelFormat::XRgb,
            })],
        )
        .await;
        assert!(
            matches!(error, RdpError::Protocol { ref stage } if stage == "graphics"),
            "{error:?}"
        );

        let mut run = running((800, 600));
        let error = failure_of(
            &mut run,
            &[GfxPdu::ResetGraphics(ResetGraphicsPdu {
                width: 1024,
                height: 8193,
                monitors: vec![],
            })],
        )
        .await;
        assert!(matches!(error, RdpError::Protocol { .. }), "{error:?}");
        assert!(
            run.frames.try_recv().is_err(),
            "no size message for a refused output"
        );
    }

    /// A stream the pipeline cannot decode ends the session with an error, never a panic, and
    /// the thread ends.
    #[tokio::test]
    async fn an_undecodable_stream_ends_the_session() {
        let mut run = running((800, 600));
        run.forwarder.start(5).unwrap();
        let _ = next(&mut run.replies).await;
        run.forwarder.process(5, &[0xE0, 0xFF, 0xFF, 0xFF]).unwrap();
        match next(&mut run.replies).await {
            GfxReply::Failed(RdpError::Protocol { stage }) => assert_eq!(stage, "graphics"),
            GfxReply::Failed(other) => panic!("{other:?}"),
            _ => panic!("a reply to garbage"),
        }
        assert!(
            tokio::time::timeout(LIMIT, run.replies.recv())
                .await
                .unwrap()
                .is_none(),
            "the thread ended"
        );
    }

    /// The thread ends with the session: dropping the forwarder (the session's active stage)
    /// closes the reply channel.
    #[tokio::test]
    async fn the_graphics_thread_ends_with_the_session() {
        let mut run = running((800, 600));
        drop(run.forwarder);
        assert!(
            tokio::time::timeout(LIMIT, run.replies.recv())
                .await
                .unwrap()
                .is_none()
        );
    }

    /// P5: the forwarder never blocks the session loop. Past its byte budget (64 MiB of data not yet
    /// processed by the graphics thread) it drops the data and ends the session with the graphics
    /// error instead of queueing without bound.
    #[tokio::test]
    async fn the_forwarder_ends_the_session_past_its_byte_budget() {
        assert_eq!(graphics::MAX_QUEUED_BYTES, 64 * 1024 * 1024);
        // A valid frame, which the thread would acknowledge if it were queued.
        let frame = payload(&[
            confirm(),
            start_frame(1),
            GfxPdu::EndFrame(EndFramePdu { frame_id: 1 }),
        ]);
        let mut run = running_with((800, 600), graphics::channel_with_budget(frame.len() - 1));
        run.forwarder.start(5).unwrap();
        let _ = next(&mut run.replies).await;
        let started = std::time::Instant::now();
        assert!(
            run.forwarder.process(5, &frame).unwrap().is_empty(),
            "over the budget: nothing queued, nothing answered"
        );
        assert!(
            run.forwarder.process(5, &frame[..4]).unwrap().is_empty(),
            "and nothing more once over it"
        );
        assert!(started.elapsed() < LIMIT, "never blocks");
        match next(&mut run.replies).await {
            GfxReply::Failed(RdpError::Protocol { stage }) => assert_eq!(stage, "graphics"),
            GfxReply::Failed(other) => panic!("{other:?}"),
            _ => panic!("a reply to dropped data"),
        }
    }

    /// The graphics thread gives the budget back as it processes: two frames that only fit one at
    /// a time both draw.
    #[tokio::test]
    async fn the_graphics_thread_frees_the_budget_as_it_processes() {
        let first = payload(&[
            confirm(),
            GfxPdu::ResetGraphics(ResetGraphicsPdu {
                width: 64,
                height: 32,
                monitors: vec![],
            }),
            GfxPdu::CreateSurface(CreateSurfacePdu {
                surface_id: 1,
                width: 16,
                height: 8,
                pixel_format: PixelFormat::XRgb,
            }),
            GfxPdu::MapSurfaceToOutput(MapSurfaceToOutputPdu {
                surface_id: 1,
                output_origin_x: 0,
                output_origin_y: 0,
            }),
            start_frame(1),
            GfxPdu::EndFrame(EndFramePdu { frame_id: 1 }),
        ]);
        let second = payload(&[
            start_frame(2),
            GfxPdu::SolidFill(SolidFillPdu {
                surface_id: 1,
                fill_pixel: Color {
                    b: 1,
                    g: 2,
                    r: 3,
                    xa: 255,
                },
                rectangles: vec![ExclusiveRectangle {
                    left: 0,
                    top: 0,
                    right: 4,
                    bottom: 4,
                }],
            }),
            GfxPdu::EndFrame(EndFramePdu { frame_id: 2 }),
        ]);
        let budget = first.len() + second.len() - 1;
        let mut run = running_with((800, 600), graphics::channel_with_budget(budget));
        run.forwarder.start(5).unwrap();
        let _ = next(&mut run.replies).await;
        for (frame_id, data) in [(1, &first), (2, &second)] {
            run.forwarder.process(5, data).unwrap();
            let (_, pdus) = pdus_of(next(&mut run.replies).await);
            assert!(
                pdus.iter().any(
                    |pdu| matches!(pdu, GfxPdu::FrameAcknowledge(ack) if ack.frame_id == frame_id)
                ),
                "frame {frame_id}: {pdus:?}"
            );
        }
    }

    /// R4-003: a graphics failure is logged by its kind only (no pixel data, no address, no
    /// credentials) before the session ends.
    #[test]
    fn graphics_failures_are_logged_by_kind_only() {
        use graphics::GraphicsFailure as Kind;
        let lines: Vec<String> = [
            Kind::Decoder,
            Kind::Surface,
            Kind::Output,
            Kind::Queue,
            Kind::Legacy,
            Kind::Thread,
            Kind::Reply,
        ]
        .into_iter()
        .map(Kind::log_line)
        .collect();
        assert_eq!(
            lines,
            [
                "rdp: graphics failed (decoder error)",
                "rdp: graphics failed (surface over 8192 pixels)",
                "rdp: graphics failed (output over 8192 pixels)",
                "rdp: graphics failed (queue over 64 MiB)",
                "rdp: graphics failed (legacy decoder error)",
                "rdp: graphics failed (thread not started)",
                "rdp: graphics failed (reply not encodable)",
            ]
        );
        assert!(matches!(
            Kind::Queue.error(),
            RdpError::Protocol { ref stage } if stage == "graphics"
        ));
    }

    /// Frame acknowledgements and capabilities are not dropped by the forwarder: what the thread
    /// answers is all the session writes, and the forwarder's own answers stay empty.
    #[test]
    fn the_forwarder_answers_nothing_and_fails_once_the_thread_is_gone() {
        let (mut forwarder, pipeline) = graphics::channel();
        drop(pipeline);
        assert!(
            forwarder.start(1).is_err(),
            "no thread to hand the channel to"
        );
        assert!(forwarder.process(1, &[1, 2, 3]).is_err());
        assert_eq!(forwarder.channel_name(), ironrdp_egfx::CHANNEL_NAME);
    }
}

/// T8 leftovers (L51): the reservation of a full-surface message, frames drained together, and
/// the slow-path branches of the session's PDU error.
mod t8_leftovers {
    use ironrdp_pdu::geometry::{ExclusiveRectangle, InclusiveRectangle};

    use crate::rdp::frames::{self, PixelOrder, Rect, RectsMessage};
    use crate::rdp::graphics;
    use crate::rdp::session::{RdpError, process_error};

    fn rect(x: u16, y: u16, width: u16, height: u16) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    /// A1: one rectangle covering the whole surface reserves its pixels and its headers once, so
    /// the message never grows to twice the surface while it is written.
    #[test]
    fn a_full_surface_update_reserves_only_its_pixels() {
        let (width, height) = (640u16, 480u16);
        let pixels = Rect::surface_bytes(width, height);
        let exact = frames::HEADER_LEN + 4 + frames::RECT_HEADER_LEN + pixels;

        let mut message = RectsMessage::new(1, (width, height), pixels, 1);
        assert!(message.push_tight(
            rect(0, 0, width, height),
            &vec![0u8; pixels],
            PixelOrder::Rgba
        ));
        let bytes = message.finish().expect("one rectangle");
        assert_eq!(bytes.len(), exact);
        assert!(
            bytes.capacity() <= exact,
            "reserved {} bytes for a {exact}-byte message",
            bytes.capacity()
        );

        // The legacy path: damage covering the whole image.
        let image = ironrdp_session::image::DecodedImage::new(
            ironrdp_graphics::image_processing::PixelFormat::BgrA32,
            width,
            height,
        );
        let damage = [InclusiveRectangle {
            left: 0,
            top: 0,
            right: width - 1,
            bottom: height - 1,
        }];
        let bytes = graphics::legacy_frame(&image, &damage, 1).expect("one message");
        assert_eq!(bytes.len(), exact);
        assert!(bytes.capacity() <= exact, "{} bytes", bytes.capacity());

        // The EGFX path: one region over the whole output.
        let region = ExclusiveRectangle {
            left: 0,
            top: 0,
            right: width,
            bottom: height,
        };
        let bytes = graphics::egfx_regions(vec![(region, vec![0u8; pixels])], (width, height), 1)
            .expect("one message");
        assert_eq!(bytes.len(), exact);
        assert!(bytes.capacity() <= exact, "{} bytes", bytes.capacity());
    }

    /// Frames drained together keep every region a later one does not cover, in order, so the
    /// webview, painting them in order, ends with the newest pixels everywhere.
    #[test]
    fn drained_frames_keep_the_newest_pixels() {
        let region = |left, top, right, bottom| ExclusiveRectangle {
            left,
            top,
            right,
            bottom,
        };
        let fill = |r: &ExclusiveRectangle, value: u8| {
            let area = usize::from(r.right - r.left) * usize::from(r.bottom - r.top);
            vec![value; area * 4]
        };
        // Frame 1 paints the 8×8 output with 1; frame 2 paints its 2×2 corner with 2; frame 3
        // paints a 4×4 block (covering frame 2's corner) with 3.
        let first = region(0, 0, 8, 8);
        let second = region(0, 0, 2, 2);
        let third = region(0, 0, 4, 4);
        let updates = vec![
            (first.clone(), fill(&first, 1)),
            (second.clone(), fill(&second, 2)),
            (third.clone(), fill(&third, 3)),
        ];
        let message = graphics::egfx_regions(updates, (8, 8), 1).expect("one message");

        // Paint the message in order onto an 8×8 canvas, as the webview does.
        let mut canvas = [[0u8; 8]; 8];
        let count = u32::from_le_bytes(message[13..17].try_into().unwrap());
        let mut at = 17;
        for _ in 0..count {
            let u16_at =
                |at: usize| usize::from(u16::from_le_bytes([message[at], message[at + 1]]));
            let (x, y, w, h) = (u16_at(at), u16_at(at + 2), u16_at(at + 4), u16_at(at + 6));
            at += frames::RECT_HEADER_LEN;
            for row in 0..h {
                for col in 0..w {
                    canvas[y + row][x + col] = message[at + (row * w + col) * 4];
                }
            }
            at += w * h * 4;
        }
        assert_eq!(at, message.len());
        for (y, row) in canvas.iter().enumerate() {
            for (x, value) in row.iter().enumerate() {
                let newest = if x < 4 && y < 4 { 3 } else { 1 };
                assert_eq!(*value, newest, "pixel ({x}, {y})");
            }
        }
    }

    fn session_error(kind: ironrdp_session::SessionErrorKind) -> ironrdp_session::SessionError {
        ironrdp_session::SessionError::new("test", kind)
    }

    /// R3-004: a slow-path (X.224) PDU that fails with a bitmap of the wrong length is still the
    /// picture's failure: the graphics error.
    #[test]
    fn a_slow_path_bitmap_failure_is_the_graphics_error() {
        let error = process_error(
            ironrdp_pdu::Action::X224,
            &session_error(ironrdp_session::SessionErrorKind::InvalidBitmapSourceLength),
        );
        assert!(
            matches!(error, RdpError::Protocol { ref stage } if stage == "graphics"),
            "{error:?}"
        );
    }

    /// R3-004: any other slow-path failure is the session's protocol error, never the graphics one.
    #[test]
    fn other_slow_path_failures_are_the_session_error() {
        for kind in [
            ironrdp_session::SessionErrorKind::General,
            ironrdp_session::SessionErrorKind::Reason("x".to_string()),
            ironrdp_session::SessionErrorKind::Custom,
        ] {
            let error = process_error(ironrdp_pdu::Action::X224, &session_error(kind));
            assert!(
                matches!(error, RdpError::Protocol { ref stage } if stage == "session"),
                "{error:?}"
            );
        }
        // A fast-path failure of any kind is the picture's.
        let error = process_error(
            ironrdp_pdu::Action::FastPath,
            &session_error(ironrdp_session::SessionErrorKind::General),
        );
        assert!(matches!(error, RdpError::Protocol { ref stage } if stage == "graphics"));
    }
}

// ---------------------------------------------------------------- input and resize (slice 9)

/// R9, P5: the tab's input messages, their validation, coalescing and the PDUs they become.
mod input_wire {
    use ironrdp_pdu::input::fast_path::{FastPathInputEvent, KeyboardFlags, SynchronizeFlags};
    use ironrdp_pdu::input::mouse::PointerFlags;
    use ironrdp_pdu::input::mouse_x::PointerXFlags;
    use ironrdp_pdu::input::{MousePdu, MouseXPdu};
    use ironrdp_pdu::rdp::capability_sets::InputFlags;

    use crate::rdp::input::*;

    const DESKTOP: (u16, u16) = (800, 600);

    fn all() -> InputFlags {
        InputFlags::SCANCODES
            | InputFlags::MOUSEX
            | InputFlags::FASTPATH_INPUT
            | InputFlags::UNICODE
            | InputFlags::FASTPATH_INPUT_2
            | InputFlags::TS_MOUSE_HWHEEL
    }

    /// One event on the wire: `[u8 kind][u8 flags][u16 a][u16 b][u16 c]`.
    fn event(kind: u8, flags: u8, a: u16, b: u16, c: u16) -> Vec<u8> {
        let mut bytes = vec![kind, flags];
        for value in [a, b, c] {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
        bytes
    }

    /// An input message: `[u8 1][u16 count]` and the events.
    fn batch(events: &[Vec<u8>]) -> Vec<u8> {
        let mut bytes = vec![MSG_INPUT];
        bytes.extend_from_slice(&u16::try_from(events.len()).unwrap().to_le_bytes());
        for event in events {
            bytes.extend_from_slice(event);
        }
        bytes
    }

    fn events_of(bytes: &[u8]) -> Vec<InputEvent> {
        match parse_message(bytes) {
            Ok(Control::Input(events)) => events,
            other => panic!("not an input batch: {other:?}"),
        }
    }

    fn mouse(flags: PointerFlags, units: i16, x: u16, y: u16) -> FastPathInputEvent {
        FastPathInputEvent::MouseEvent(MousePdu {
            flags,
            number_of_wheel_rotation_units: units,
            x_position: x,
            y_position: y,
        })
    }

    /// Keys are scancodes (layout-independent), with the extended flags of the right-hand and
    /// navigation keys and the E1 prefix of Pause.
    #[test]
    fn keys_become_scancodes_with_their_extended_flags() {
        let events = events_of(&batch(&[
            event(1, 0, 0x1e, 0, 0), // A down
            event(1, 1, 0x1e, 0, 0), // A up
            event(1, 2, 0x1d, 0, 0), // Right Ctrl down (E0)
            event(1, 3, 0x38, 0, 0), // Right Alt (AltGr) up (E0)
            event(1, 4, 0x1d, 0, 0), // Pause (E1)
        ]));
        assert_eq!(
            to_fast_path(&events, DESKTOP, all()),
            vec![
                FastPathInputEvent::KeyboardEvent(KeyboardFlags::empty(), 0x1e),
                FastPathInputEvent::KeyboardEvent(KeyboardFlags::RELEASE, 0x1e),
                FastPathInputEvent::KeyboardEvent(KeyboardFlags::EXTENDED, 0x1d),
                FastPathInputEvent::KeyboardEvent(
                    KeyboardFlags::EXTENDED | KeyboardFlags::RELEASE,
                    0x38
                ),
                FastPathInputEvent::KeyboardEvent(KeyboardFlags::EXTENDED1, 0x1d),
            ]
        );
    }

    /// IME and other text without a key are Unicode events, sent only to a server that takes them.
    #[test]
    fn unicode_events_reach_only_servers_that_take_them() {
        let events = events_of(&batch(&[
            event(2, 0, 0x00e9, 0, 0),
            event(2, 1, 0x00e9, 0, 0),
        ]));
        assert_eq!(
            to_fast_path(&events, DESKTOP, all()),
            vec![
                FastPathInputEvent::UnicodeKeyboardEvent(KeyboardFlags::empty(), 0xe9),
                FastPathInputEvent::UnicodeKeyboardEvent(KeyboardFlags::RELEASE, 0xe9),
            ]
        );
        assert!(to_fast_path(&events, DESKTOP, all() - InputFlags::UNICODE).is_empty());
    }

    /// The wheel and the horizontal wheel: a large turn is split into steps the 9-bit field holds,
    /// and the horizontal wheel goes only to servers that announce it.
    #[test]
    fn wheels_are_split_into_valid_steps() {
        let up = events_of(&batch(&[event(5, 0, 10, 20, 120)]));
        assert_eq!(
            to_fast_path(&up, DESKTOP, all()),
            vec![mouse(PointerFlags::VERTICAL_WHEEL, 120, 10, 20)]
        );
        let down = events_of(&batch(&[event(5, 0, 10, 20, (-600i16).cast_unsigned())]));
        assert_eq!(
            to_fast_path(&down, DESKTOP, all()),
            vec![
                mouse(PointerFlags::VERTICAL_WHEEL, -256, 10, 20),
                mouse(PointerFlags::VERTICAL_WHEEL, -256, 10, 20),
                mouse(PointerFlags::VERTICAL_WHEEL, -88, 10, 20),
            ]
        );
        let right = events_of(&batch(&[event(5, 1, 10, 20, 300)]));
        assert_eq!(
            to_fast_path(&right, DESKTOP, all()),
            vec![
                mouse(PointerFlags::HORIZONTAL_WHEEL, 255, 10, 20),
                mouse(PointerFlags::HORIZONTAL_WHEEL, 45, 10, 20),
            ]
        );
        assert!(to_fast_path(&right, DESKTOP, all() - InputFlags::TS_MOUSE_HWHEEL).is_empty());
        let none = events_of(&batch(&[event(5, 0, 10, 20, 0)]));
        assert!(
            to_fast_path(&none, DESKTOP, all()).is_empty(),
            "no turn, no event"
        );
    }

    /// Buttons and moves carry their position, kept inside the desktop; the side buttons use the
    /// extended mouse event, sent only when the server announces it.
    #[test]
    fn buttons_and_moves_carry_positions_inside_the_desktop() {
        let events = events_of(&batch(&[
            event(3, 0, 5000, 5000, 0),
            event(4, 0, 1, 2, 0),
            event(4, 1, 1, 2, 0),
            event(4, 0, 3, 4, 1),
            event(4, 1, 3, 4, 2),
            event(4, 0, 5, 6, 3),
            event(4, 1, 5, 6, 4),
        ]));
        let left = PointerFlags::LEFT_BUTTON;
        assert_eq!(
            to_fast_path(&events, DESKTOP, all()),
            vec![
                mouse(PointerFlags::MOVE, 0, 799, 599),
                mouse(left | PointerFlags::DOWN, 0, 1, 2),
                mouse(left, 0, 1, 2),
                mouse(PointerFlags::RIGHT_BUTTON | PointerFlags::DOWN, 0, 3, 4),
                mouse(PointerFlags::MIDDLE_BUTTON_OR_WHEEL, 0, 3, 4),
                FastPathInputEvent::MouseEventEx(MouseXPdu {
                    flags: PointerXFlags::BUTTON1 | PointerXFlags::DOWN,
                    x_position: 5,
                    y_position: 6,
                }),
                FastPathInputEvent::MouseEventEx(MouseXPdu {
                    flags: PointerXFlags::BUTTON2,
                    x_position: 5,
                    y_position: 6,
                }),
            ]
        );
        assert_eq!(
            to_fast_path(&events, DESKTOP, all() - InputFlags::MOUSEX).len(),
            5,
            "no side buttons without the extended mouse event"
        );
    }

    /// The lock keys' states (sent when the pane captures the keyboard).
    #[test]
    fn lock_states_become_a_synchronize_event() {
        let events = events_of(&batch(&[event(6, 0b0110, 0, 0, 0)]));
        assert_eq!(
            to_fast_path(&events, DESKTOP, all()),
            vec![FastPathInputEvent::SyncEvent(
                SynchronizeFlags::NUM_LOCK | SynchronizeFlags::CAPS_LOCK
            )]
        );
    }

    /// P5: a run of moves becomes its last move; moves between other events are kept, so a drag
    /// still reaches each button with its position.
    #[test]
    fn consecutive_moves_coalesce_to_the_last() {
        let moved = |x| InputEvent::Move { x, y: 0 };
        let press = InputEvent::Button {
            button: Button::Left,
            x: 2,
            y: 0,
            released: false,
        };
        let key = InputEvent::Key {
            code: 0x1e,
            extended: false,
            extended1: false,
            released: false,
        };
        assert_eq!(
            coalesce_moves(&[moved(1), moved(2), press, moved(3), moved(4), moved(5), key]),
            vec![moved(2), press, moved(5), key]
        );
        assert_eq!(coalesce_moves(&[]), vec![]);
    }

    /// Servers without fast-path input get the same events as slow-path input events.
    #[test]
    fn servers_without_fast_path_input_get_slow_path_events() {
        use ironrdp_pdu::input::InputEvent as Pdu;
        use ironrdp_pdu::input::scan_code::{KeyboardFlags as Flags, ScanCodePdu};
        use ironrdp_pdu::input::sync::{SyncPdu, SyncToggleFlags};
        let events = events_of(&batch(&[
            event(1, 3, 0x38, 0, 0),
            event(3, 0, 9000, 2, 0),
            event(6, 0b0100, 0, 0, 0),
        ]));
        let server = InputFlags::SCANCODES | InputFlags::MOUSEX;
        assert_eq!(
            to_slow_path(&events, DESKTOP, server),
            vec![
                Pdu::ScanCode(ScanCodePdu {
                    flags: Flags::EXTENDED | Flags::RELEASE,
                    key_code: 0x38,
                }),
                Pdu::Mouse(MousePdu {
                    flags: PointerFlags::MOVE,
                    number_of_wheel_rotation_units: 0,
                    x_position: 799,
                    y_position: 2,
                }),
                Pdu::Sync(SyncPdu {
                    flags: SyncToggleFlags::CAPS_LOCK,
                }),
            ]
        );
    }

    /// §9: only well-formed key and mouse events are accepted; anything else refuses the whole
    /// message, so nothing of it reaches the server.
    #[test]
    fn malformed_messages_are_refused() {
        assert_eq!(parse_message(&[]), Err(ControlError::Empty));
        assert_eq!(parse_message(&[9, 0, 0]), Err(ControlError::UnknownMessage));
        let mut short = batch(&[event(1, 0, 0x1e, 0, 0)]);
        short[1] = 2;
        assert_eq!(parse_message(&short), Err(ControlError::Malformed));
        let mut trailing = batch(&[event(1, 0, 0x1e, 0, 0)]);
        trailing.push(0);
        assert_eq!(parse_message(&trailing), Err(ControlError::Malformed));
        assert_eq!(parse_message(&[MSG_INPUT, 1]), Err(ControlError::Malformed));
        let many: Vec<Vec<u8>> = (0..=MAX_EVENTS).map(|_| event(3, 0, 1, 1, 0)).collect();
        assert_eq!(
            parse_message(&batch(&many)),
            Err(ControlError::TooManyEvents)
        );
        assert_eq!(
            parse_message(&batch(&[event(99, 0, 0, 0, 0)])),
            Err(ControlError::UnknownEvent)
        );
        for code in [0u16, 0x100] {
            assert_eq!(
                parse_message(&batch(&[event(1, 0, code, 0, 0)])),
                Err(ControlError::InvalidKey)
            );
        }
        assert_eq!(
            parse_message(&batch(&[event(1, 6, 0x1d, 0, 0)])),
            Err(ControlError::InvalidKey),
            "a key cannot be both E0 and E1"
        );
        assert_eq!(
            parse_message(&batch(&[event(4, 0, 0, 0, 5)])),
            Err(ControlError::InvalidButton)
        );
        assert_eq!(
            parse_message(&batch(&[event(2, 0, 0, 0, 0)])),
            Err(ControlError::InvalidKey),
            "no NUL character"
        );
        assert_eq!(
            parse_message(&[MSG_INPUT, 0, 0]),
            Ok(Control::Input(vec![]))
        );
    }

    /// P4: an acknowledgement is the tight pair the tab sends when it closes a frame: the frame
    /// id and the `END_FRAME` stamp echoed back (§7: one clock measures both ends). Anything of
    /// another size is refused whole.
    #[test]
    fn a_frame_acknowledgement_carries_its_id_and_stamp() {
        let ack = |frame: u32, ts: u64| {
            let mut bytes = vec![MSG_ACK];
            bytes.extend_from_slice(&frame.to_le_bytes());
            bytes.extend_from_slice(&ts.to_le_bytes());
            parse_message(&bytes)
        };
        assert_eq!(
            ack(7, 0x0102_0304_0506_0708),
            Ok(Control::Ack {
                frame_id: 7,
                ts_ns: 0x0102_0304_0506_0708,
            })
        );
        assert_eq!(
            ack(0, 0),
            Ok(Control::Ack {
                frame_id: 0,
                ts_ns: 0
            })
        );
        assert_eq!(
            parse_message(&[MSG_ACK, 1, 2, 3]),
            Err(ControlError::Malformed)
        );
        let mut longer = vec![MSG_ACK];
        longer.extend_from_slice(&[0u8; 13]);
        assert_eq!(parse_message(&longer), Err(ControlError::Malformed));
    }

    /// P6: the pane's visibility, with the page's. A flag bit this version does not know is a
    /// malformed message, never a guess.
    #[test]
    fn visibility_says_whether_the_pane_and_the_page_are_hidden() {
        assert_eq!(
            parse_message(&[MSG_VISIBLE, VISIBLE_PANE]),
            Ok(Control::Visibility {
                visible: true,
                document_hidden: false,
            })
        );
        assert_eq!(
            parse_message(&[MSG_VISIBLE, VISIBLE_PAGE_HIDDEN]),
            Ok(Control::Visibility {
                visible: false,
                document_hidden: true,
            })
        );
        assert_eq!(
            parse_message(&[MSG_VISIBLE, VISIBLE_PANE | VISIBLE_PAGE_HIDDEN]),
            Ok(Control::Visibility {
                visible: true,
                document_hidden: true,
            }),
            "the page's bit alone decides when to suppress at once"
        );
        assert_eq!(
            parse_message(&[MSG_VISIBLE, 0]),
            Ok(Control::Visibility {
                visible: false,
                document_hidden: false,
            })
        );
        assert_eq!(
            parse_message(&[MSG_VISIBLE, VISIBLE_PAGE_HIDDEN | 0x04]),
            Err(ControlError::Malformed),
            "an unknown bit is not a state"
        );
        assert_eq!(parse_message(&[MSG_VISIBLE]), Err(ControlError::Malformed));
        assert_eq!(
            parse_message(&[MSG_VISIBLE, 1, 0]),
            Err(ControlError::Malformed)
        );
    }

    /// R8: the requested size is clamped to 200–8192 with an even width, and the scale to the
    /// 100–500 % Display Control accepts.
    #[test]
    fn resize_requests_follow_the_r8_limits() {
        let resize = |width: u16, height: u16, scale: u16| {
            let mut bytes = vec![MSG_RESIZE];
            for value in [width, height, scale] {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
            parse_message(&bytes)
        };
        assert_eq!(
            resize(1001, 150, 125),
            Ok(Control::Resize(DesktopRequest {
                width: 1000,
                height: 200,
                scale: 125,
            }))
        );
        assert_eq!(
            resize(9000, 9000, 50),
            Ok(Control::Resize(DesktopRequest {
                width: 8192,
                height: 8192,
                scale: 100,
            }))
        );
        assert_eq!(
            resize(201, 300, 600),
            Ok(Control::Resize(DesktopRequest {
                width: 200,
                height: 300,
                scale: 500,
            }))
        );
        assert_eq!(
            parse_message(&[MSG_RESIZE, 1, 2]),
            Err(ControlError::Malformed)
        );
        assert_eq!(
            desktop_request(1919, 1080, 150),
            DesktopRequest {
                width: 1918,
                height: 1080,
                scale: 150,
            }
        );
    }
}

/// P1: the video transport the spike chose, a per-session loopback WebSocket, and its frame
/// queue's back-pressure.
mod video_socket {
    use std::time::Duration;

    use futures_util::{SinkExt as _, StreamExt as _};
    use tokio_tungstenite::tungstenite::Message;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest as _;

    use crate::rdp::frames;
    use crate::rdp::input::{Control, MSG_INPUT};
    use crate::rdp::transport::*;

    const LIMIT: Duration = Duration::from_secs(5);
    const ORIGIN: &str = "tauri://localhost";

    fn origins() -> Vec<String> {
        vec![ORIGIN.to_string()]
    }

    fn rects(len: usize) -> Vec<u8> {
        let mut frame = vec![frames::KIND_RECTS];
        frame.resize(len, 0);
        frame
    }

    type Client = tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>;

    /// Opens a client on `path` with `origin`; the error when the server refuses it.
    async fn client(
        port: u16,
        path: &str,
        origin: Option<&str>,
    ) -> Result<Client, tokio_tungstenite::tungstenite::Error> {
        let mut request = format!("ws://127.0.0.1:{port}{path}")
            .into_client_request()
            .unwrap();
        if let Some(origin) = origin {
            request
                .headers_mut()
                .insert("Origin", origin.parse().unwrap());
        }
        let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .map_err(tokio_tungstenite::tungstenite::Error::Io)?;
        tokio_tungstenite::client_async(request, tcp)
            .await
            .map(|(socket, _)| socket)
    }

    fn refused(result: &Result<Client, tokio_tungstenite::tungstenite::Error>) -> bool {
        matches!(
            result,
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) if response.status() == 403
        )
    }

    /// The socket listens on loopback only, on a port the OS chose, with a fresh 256-bit token.
    #[tokio::test]
    async fn the_socket_listens_on_loopback_with_a_fresh_token() {
        let (server, ticket) = bind(origins()).await.unwrap();
        let address = server.local_addr().unwrap();
        assert!(address.ip().is_loopback(), "{address}");
        assert_eq!(address.port(), ticket.port);
        assert_ne!(ticket.port, 0);
        assert_eq!(ticket.token.len(), 64, "32 bytes in hex");
        assert!(ticket.token.bytes().all(|b| b.is_ascii_hexdigit()));
        let (_, other) = bind(origins()).await.unwrap();
        assert_ne!(ticket.token, other.token, "a token per session");
    }

    /// A client without the session's token is refused before the upgrade, and the right client
    /// still gets in afterwards.
    #[tokio::test]
    async fn a_wrong_or_missing_token_is_refused() {
        let (server, ticket) = bind(origins()).await.unwrap();
        let accepting = tokio::spawn(server.accept());
        let mut wrong = ticket.token.clone().into_bytes();
        wrong[0] = if wrong[0] == b'0' { b'1' } else { b'0' };
        let wrong = String::from_utf8(wrong).unwrap();
        assert!(refused(
            &client(ticket.port, &format!("/{wrong}"), Some(ORIGIN)).await
        ));
        assert!(refused(&client(ticket.port, "/", Some(ORIGIN)).await));
        assert!(refused(
            &client(ticket.port, &format!("/{}0", ticket.token), Some(ORIGIN)).await
        ));
        let right = client(ticket.port, &format!("/{}", ticket.token), Some(ORIGIN)).await;
        assert!(right.is_ok(), "{right:?}");
        let accepted = tokio::time::timeout(LIMIT, accepting)
            .await
            .unwrap()
            .unwrap();
        assert!(accepted.is_ok());
    }

    /// A page of another origin (or a client sending none) is refused, even with the token.
    #[tokio::test]
    async fn a_foreign_origin_is_refused() {
        let (server, ticket) = bind(origins()).await.unwrap();
        let _accepting = tokio::spawn(server.accept());
        let path = format!("/{}", ticket.token);
        assert!(refused(
            &client(ticket.port, &path, Some("http://evil.example")).await
        ));
        assert!(refused(
            &client(ticket.port, &path, Some("tauri://localhost.evil")).await
        ));
        assert!(refused(&client(ticket.port, &path, None).await));
        assert!(client(ticket.port, &path, Some(ORIGIN)).await.is_ok());
    }

    /// One client per session: once the tab is in, nobody else can connect, token or not.
    #[tokio::test]
    async fn a_second_client_is_refused() {
        let (server, ticket) = bind(origins()).await.unwrap();
        let accepting = tokio::spawn(server.accept());
        let path = format!("/{}", ticket.token);
        let _first = client(ticket.port, &path, Some(ORIGIN)).await.unwrap();
        let _socket = tokio::time::timeout(LIMIT, accepting)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let second = client(ticket.port, &path, Some(ORIGIN)).await;
        assert!(second.is_err(), "the listener is closed: {second:?}");
    }

    /// L55 / R1-001: a local process that opens a connection and sends nothing does not hold the
    /// tab back: handshakes run side by side, and the tab is accepted at once.
    #[tokio::test]
    async fn an_idle_connection_does_not_delay_the_tab() {
        let (server, ticket) = bind(origins()).await.unwrap();
        let accepting = tokio::spawn(server.accept());
        let _idle = tokio::net::TcpStream::connect(("127.0.0.1", ticket.port))
            .await
            .unwrap();
        // Let the server take the idle connection first.
        tokio::time::sleep(Duration::from_millis(50)).await;
        let started = std::time::Instant::now();
        let path = format!("/{}", ticket.token);
        let tab = tokio::time::timeout(
            Duration::from_secs(1),
            client(ticket.port, &path, Some(ORIGIN)),
        )
        .await
        .expect("the tab waited behind the idle connection");
        assert!(tab.is_ok(), "{tab:?}");
        let accepted = tokio::time::timeout(Duration::from_secs(1), accepting)
            .await
            .expect("accept waited behind the idle connection")
            .unwrap();
        assert!(accepted.is_ok());
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    /// R1-001: many idle connections (more than may wait at once) still do not hold the tab back,
    /// and once the tab is in, the others are dropped with the listener.
    #[tokio::test]
    async fn many_idle_connections_do_not_delay_the_tab() {
        let (server, ticket) = bind(origins()).await.unwrap();
        let accepting = tokio::spawn(server.accept());
        let mut idle = Vec::new();
        for _ in 0..80 {
            idle.push(
                tokio::net::TcpStream::connect(("127.0.0.1", ticket.port))
                    .await
                    .unwrap(),
            );
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        let path = format!("/{}", ticket.token);
        let tab = tokio::time::timeout(
            Duration::from_secs(1),
            client(ticket.port, &path, Some(ORIGIN)),
        )
        .await
        .expect("the tab waited behind idle connections");
        assert!(tab.is_ok(), "{tab:?}");
        let accepted = tokio::time::timeout(Duration::from_secs(1), accepting)
            .await
            .expect("accept waited behind idle connections")
            .unwrap();
        assert!(accepted.is_ok());
        // The pending handshakes were dropped: every idle connection is closed by the server.
        use tokio::io::AsyncReadExt as _;
        for stream in &mut idle {
            let mut byte = [0u8; 1];
            let read = tokio::time::timeout(Duration::from_secs(1), stream.read(&mut byte))
                .await
                .expect("an idle connection was left open");
            assert!(matches!(read, Ok(0) | Err(_)), "{read:?}");
        }
    }

    /// Frames reach the tab in order as binary messages; the tab's input reaches the session
    /// loop, and a malformed message is dropped without ending anything.
    #[tokio::test]
    async fn frames_go_out_and_input_comes_in() {
        let (server, ticket) = bind(origins()).await.unwrap();
        let accepting = tokio::spawn(server.accept());
        let mut tab = client(ticket.port, &format!("/{}", ticket.token), Some(ORIGIN))
            .await
            .unwrap();
        let socket = tokio::time::timeout(LIMIT, accepting)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let queue = FrameQueue::new(FRAME_BUDGET);
        let (controls, mut received) = tokio::sync::mpsc::channel(16);
        let serving = tokio::spawn(serve(socket, queue.clone(), controls));
        queue.send(frames::size_message(1, 800, 600));
        queue.send(rects(40));
        for expected in [frames::size_message(1, 800, 600), rects(40)] {
            let message = tokio::time::timeout(LIMIT, tab.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert_eq!(message, Message::Binary(expected.into()));
        }
        tab.send(Message::Binary(vec![9, 9].into())).await.unwrap();
        tab.send(Message::Text("hello".into())).await.unwrap();
        let mut batch = vec![MSG_INPUT, 1, 0];
        batch.extend_from_slice(&[3, 0, 10, 0, 20, 0, 0, 0]);
        tab.send(Message::Binary(batch.into())).await.unwrap();
        let control = tokio::time::timeout(LIMIT, received.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            control,
            Control::Input(vec![crate::rdp::input::InputEvent::Move { x: 10, y: 20 }])
        );
        queue.close();
        tokio::time::timeout(LIMIT, serving).await.unwrap().unwrap();
    }

    /// When the session ends, the tab's socket is closed.
    #[tokio::test]
    async fn the_socket_closes_when_the_session_ends() {
        let (server, ticket) = bind(origins()).await.unwrap();
        let accepting = tokio::spawn(server.accept());
        let mut tab = client(ticket.port, &format!("/{}", ticket.token), Some(ORIGIN))
            .await
            .unwrap();
        let socket = tokio::time::timeout(LIMIT, accepting)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let queue = FrameQueue::new(FRAME_BUDGET);
        let (controls, _received) = tokio::sync::mpsc::channel(16);
        let serving = tokio::spawn(serve(socket, queue.clone(), controls));
        queue.close();
        tokio::time::timeout(LIMIT, serving).await.unwrap().unwrap();
        match tokio::time::timeout(LIMIT, tab.next()).await.unwrap() {
            None | Some(Err(_)) | Some(Ok(Message::Close(_))) => {}
            Some(Ok(other)) => panic!("unexpected {other:?}"),
        }
    }

    /// L49: a tab too slow to take the frames never makes the queue grow past its budget. The
    /// pending rectangles are dropped (the surface size is kept), and once the tab caught up the
    /// session is asked to send the whole desktop again.
    #[test]
    fn a_slow_tab_gets_the_desktop_again_instead_of_a_growing_queue() {
        let queue = FrameQueue::new(100);
        let size = frames::size_message(1, 800, 600);
        queue.send(size.clone());
        queue.send(rects(60));
        queue.send(rects(60));
        assert_eq!(queue.try_next(), Some(Next::Frame(size)));
        assert_eq!(queue.try_next(), Some(Next::Resync));
        assert_eq!(queue.try_next(), None, "asked once");
        // Under the budget, nothing is dropped.
        queue.send(rects(60));
        assert_eq!(queue.try_next(), Some(Next::Frame(rects(60))));
        assert_eq!(queue.try_next(), None);
        // A single frame larger than the budget still goes when nothing else waits.
        queue.send(rects(500));
        assert_eq!(queue.try_next(), Some(Next::Frame(rects(500))));
        queue.close();
        assert_eq!(queue.try_next(), Some(Next::Closed));
    }

    /// What `supervise` runs as the session in these tests.
    type SessionFuture = std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = Result<crate::rdp::session::Ended, crate::rdp::session::RdpError>,
                > + Send,
        >,
    >;

    /// A live session whose tab never goes away: it holds `held` until it is dropped.
    fn held_session(
        held: tokio::sync::oneshot::Sender<()>,
    ) -> impl FnOnce(std::sync::Arc<dyn FrameSink>, tokio::sync::mpsc::Receiver<Control>) -> SessionFuture
    {
        move |_sink, _controls| {
            Box::pin(async move {
                let _held = held;
                std::future::pending().await
            })
        }
    }

    /// Runs `supervise` for the tab `tab` as `rdp_connect` does, with a published slot.
    async fn live_session(
        manager: &std::sync::Arc<crate::rdp::session::RdpManager>,
        tab: &str,
    ) -> (
        tokio::task::JoinHandle<Option<crate::rdp::session::SessionEvent>>,
        Ticket,
        std::sync::Arc<FrameQueue>,
        tokio::sync::oneshot::Receiver<()>,
    ) {
        let attempt = manager.begin(tab).unwrap();
        let (server, ticket) = bind(origins()).await.unwrap();
        let queue = FrameQueue::new(FRAME_BUDGET);
        let (held, dropped) = tokio::sync::oneshot::channel();
        let releasing = manager.clone();
        let id = tab.to_string();
        let generation = attempt.generation;
        let task = tokio::spawn(crate::rdp::supervise(
            held_session(held),
            server,
            queue.clone(),
            tab.to_string(),
            move || releasing.take(&id, generation),
            |_| {},
        ));
        let (sign_out, _) = tokio::sync::oneshot::channel();
        assert!(manager.publish(tab, generation, task.abort_handle(), sign_out, None, std::sync::Arc::new(crate::rdp::stats::Stats::new())));
        (task, ticket, queue, dropped)
    }

    fn video_closed(event: &Option<crate::rdp::session::SessionEvent>, tab: &str) -> bool {
        matches!(event, Some(crate::rdp::session::SessionEvent::VideoClosed { id }) if id == tab)
    }

    /// L55: when the tab closes its video socket while the session is alive, the session ends
    /// (dropped, as Disconnect does: the remote session stays signed in), its frame queue is
    /// freed, the tab is told (`videoClosed`), and the slot is free for a new connect.
    #[tokio::test]
    async fn the_session_ends_when_the_tab_closes_its_socket() {
        let manager = std::sync::Arc::new(crate::rdp::session::RdpManager::default());
        let (task, ticket, queue, dropped) = live_session(&manager, "tab").await;
        let mut tab = client(ticket.port, &format!("/{}", ticket.token), Some(ORIGIN))
            .await
            .unwrap();
        tab.close(None).await.unwrap();
        let event = tokio::time::timeout(LIMIT, task)
            .await
            .expect("the session outlived its socket")
            .unwrap();
        assert!(video_closed(&event, "tab"), "{event:?}");
        assert!(
            tokio::time::timeout(LIMIT, dropped).await.unwrap().is_err(),
            "the session was dropped"
        );
        assert_eq!(queue.try_next(), Some(Next::Closed), "the queue is freed");
        assert!(manager.live().is_empty());
        assert!(
            manager.begin("tab").is_ok(),
            "a reloaded tab can connect again"
        );
    }

    /// L55: a webview reload drops the connection without a Close message: same end.
    #[tokio::test]
    async fn the_session_ends_when_the_socket_drops() {
        let manager = std::sync::Arc::new(crate::rdp::session::RdpManager::default());
        let (task, ticket, queue, dropped) = live_session(&manager, "tab").await;
        let tab = client(ticket.port, &format!("/{}", ticket.token), Some(ORIGIN))
            .await
            .unwrap();
        drop(tab);
        let event = tokio::time::timeout(LIMIT, task)
            .await
            .expect("the session outlived its socket")
            .unwrap();
        assert!(video_closed(&event, "tab"), "{event:?}");
        assert!(tokio::time::timeout(LIMIT, dropped).await.unwrap().is_err());
        assert_eq!(queue.try_next(), Some(Next::Closed));
        assert!(manager.begin("tab").is_ok());
    }

    /// PRESERVE: a session that ends by itself reports how it ended, and closes the socket.
    #[tokio::test]
    async fn a_session_that_ends_by_itself_still_reports_closed() {
        let manager = std::sync::Arc::new(crate::rdp::session::RdpManager::default());
        let attempt = manager.begin("tab").unwrap();
        let (server, ticket) = bind(origins()).await.unwrap();
        let queue = FrameQueue::new(FRAME_BUDGET);
        let (end, ended) = tokio::sync::oneshot::channel::<()>();
        let releasing = manager.clone();
        let generation = attempt.generation;
        let task = tokio::spawn(crate::rdp::supervise(
            move |_sink, _controls| async move {
                let _ = ended.await;
                Ok(crate::rdp::session::Ended::ByServer)
            },
            server,
            queue.clone(),
            "tab".to_string(),
            move || releasing.take("tab", generation),
            |_| {},
        ));
        let (sign_out, _) = tokio::sync::oneshot::channel();
        assert!(manager.publish("tab", generation, task.abort_handle(), sign_out, None, std::sync::Arc::new(crate::rdp::stats::Stats::new())));
        let mut tab = client(ticket.port, &format!("/{}", ticket.token), Some(ORIGIN))
            .await
            .unwrap();
        end.send(()).unwrap();
        let event = tokio::time::timeout(LIMIT, task).await.unwrap().unwrap();
        assert!(
            matches!(&event, Some(crate::rdp::session::SessionEvent::Closed { id }) if id == "tab"),
            "{event:?}"
        );
        assert_eq!(queue.try_next(), Some(Next::Closed));
        match tokio::time::timeout(LIMIT, tab.next()).await.unwrap() {
            None | Some(Err(_)) | Some(Ok(Message::Close(_))) => {}
            Some(Ok(other)) => panic!("unexpected {other:?}"),
        }
        assert!(manager.begin("tab").is_ok());
    }

    /// PRESERVE: a session the user closed (its slot already gone) reports nothing.
    #[tokio::test]
    async fn a_session_the_user_closed_reports_nothing() {
        let (server, ticket) = bind(origins()).await.unwrap();
        let queue = FrameQueue::new(FRAME_BUDGET);
        let (held, _dropped) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(crate::rdp::supervise(
            held_session(held),
            server,
            queue,
            "tab".to_string(),
            || false,
            |_| {},
        ));
        let tab = client(ticket.port, &format!("/{}", ticket.token), Some(ORIGIN))
            .await
            .unwrap();
        drop(tab);
        let event = tokio::time::timeout(LIMIT, task).await.unwrap().unwrap();
        assert!(event.is_none(), "{event:?}");
    }

    /// R3-001/R4-001: a session that ends by itself is announced (its slot released, the tab
    /// told how it ended) while its socket is still open, for every end: the tab never sees the
    /// socket close before the reason. bf194b9 review: the announcement itself sends a frame to
    /// the tab and waits until the tab received it, which only works while the socket is open; a
    /// queue closed before the announcement drops the frame and the tab sees the close instead.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_end_is_announced_before_the_socket_closes() {
        use crate::rdp::transport::FrameSink as _;
        const MARKER: [u8; 3] = [frames::KIND_RECTS, 0xAB, 0xCD];
        use crate::rdp::session::{Ended, RdpError, RdpManager};
        let ends: Vec<Result<Ended, RdpError>> = vec![
            Ok(Ended::ByServer),
            Ok(Ended::SignedOut),
            Ok(Ended::SignOutRefused),
            Err(RdpError::Cancelled),
        ];
        for end in ends {
            let manager = std::sync::Arc::new(RdpManager::default());
            let attempt = manager.begin("tab").unwrap();
            let (server, ticket) = bind(origins()).await.unwrap();
            let queue = FrameQueue::new(FRAME_BUDGET);
            let (finish, finished) = tokio::sync::oneshot::channel::<()>();
            let releasing = manager.clone();
            let watched_queue = queue.clone();
            let watched_manager = manager.clone();
            let announced = std::sync::Arc::new(std::sync::Mutex::new(None));
            let record = announced.clone();
            let generation = attempt.generation;
            // What the tab received first, once the announcement sent its frame.
            let (received_tx, received_rx) = std::sync::mpsc::channel::<bool>();
            let task = tokio::spawn(crate::rdp::supervise(
                move |_sink, _controls| async move {
                    let _ = finished.await;
                    end
                },
                server,
                queue.clone(),
                "tab".to_string(),
                move || releasing.take("tab", generation),
                move |event| {
                    let queue_then = watched_queue.try_next();
                    // The tab can still receive: a frame sent now reaches it.
                    watched_queue.send(MARKER.to_vec());
                    // `block_in_place` hands this worker's queued tasks (the socket's writer,
                    // just woken) to another thread while the announcement waits.
                    let reached = tokio::task::block_in_place(|| {
                        received_rx
                            .recv_timeout(Duration::from_secs(3))
                            .unwrap_or(false)
                    });
                    *record.lock().unwrap() = Some((
                        format!("{event:?}"),
                        queue_then,
                        watched_manager.live().is_empty(),
                        reached,
                    ));
                },
            ));
            let (sign_out, _) = tokio::sync::oneshot::channel();
            assert!(manager.publish("tab", generation, task.abort_handle(), sign_out, None, std::sync::Arc::new(crate::rdp::stats::Stats::new())));
            let mut tab = client(ticket.port, &format!("/{}", ticket.token), Some(ORIGIN))
                .await
                .unwrap();
            let reader = tokio::spawn(async move {
                let first = tokio::time::timeout(LIMIT, tab.next()).await.ok().flatten();
                let got_marker = matches!(
                    &first,
                    Some(Ok(Message::Binary(bytes))) if bytes.as_ref() == MARKER
                );
                let _ = received_tx.send(got_marker);
                if !got_marker {
                    return first.map(|message| format!("{message:?}"));
                }
                // After the announcement, the socket closes.
                match tokio::time::timeout(LIMIT, tab.next()).await.unwrap() {
                    None | Some(Err(_)) | Some(Ok(Message::Close(_))) => None,
                    Some(Ok(other)) => Some(format!("unexpected {other:?}")),
                }
            });
            finish.send(()).unwrap();
            let event = tokio::time::timeout(LIMIT, task).await.unwrap().unwrap();
            let (told, queue_then, released, reached) = announced
                .lock()
                .unwrap()
                .take()
                .expect("the end was announced");
            assert_eq!(told, format!("{:?}", event.unwrap()));
            assert_eq!(
                queue_then, None,
                "the socket was closed before the tab was told"
            );
            assert!(released, "the slot was still taken when the tab was told");
            let after = tokio::time::timeout(LIMIT, reader).await.unwrap().unwrap();
            assert!(
                reached,
                "the tab could not receive when the end was announced: {after:?}"
            );
            assert_eq!(after, None);
        }
    }

    /// R4-003: a failed accept of one connection (aborted before it was taken, or the system out
    /// of descriptors or buffers for a moment) does not end the session's socket: it is passed
    /// over, and the tab still gets in.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_accept_does_not_end_the_socket() {
        let (server, ticket) = bind(origins()).await.unwrap();
        let failures = vec![
            std::io::Error::from(std::io::ErrorKind::ConnectionAborted),
            std::io::Error::from_raw_os_error(libc::ECONNABORTED),
            std::io::Error::from_raw_os_error(libc::EMFILE),
            std::io::Error::from_raw_os_error(libc::ENFILE),
            std::io::Error::from_raw_os_error(libc::ENOBUFS),
            std::io::Error::from_raw_os_error(libc::ENOMEM),
        ];
        let accepting = tokio::spawn(server.accept_after_failures(failures));
        let tab = tokio::time::timeout(
            LIMIT,
            client(ticket.port, &format!("/{}", ticket.token), Some(ORIGIN)),
        )
        .await
        .expect("the tab was never accepted");
        assert!(tab.is_ok(), "{tab:?}");
        let accepted = tokio::time::timeout(LIMIT, accepting)
            .await
            .unwrap()
            .unwrap();
        assert!(accepted.is_ok(), "{:?}", accepted.err());
    }

    /// PRESERVE (R4-003): a listener that cannot be used at all still ends the socket, with its
    /// error.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_unusable_listener_ends_the_socket() {
        for code in [libc::EBADF, libc::ENOTSOCK, libc::EINVAL] {
            let (server, _ticket) = bind(origins()).await.unwrap();
            let accepted = tokio::time::timeout(
                LIMIT,
                server.accept_after_failures(vec![std::io::Error::from_raw_os_error(code)]),
            )
            .await
            .expect("an unusable listener was waited on");
            assert_eq!(
                accepted.err().and_then(|err| err.raw_os_error()),
                Some(code)
            );
        }
    }

    /// bf194b9 review: an accept error that is neither one connection's nor a known shortage
    /// (no error number, or one `accept` is not known to return for a single connection) ends
    /// the socket with that error instead of being retried forever.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_unknown_accept_error_ends_the_socket() {
        let unknown = [
            || std::io::Error::other("unknown"),
            || std::io::Error::from_raw_os_error(libc::EIO),
            || std::io::Error::from(std::io::ErrorKind::Unsupported),
        ];
        for make in unknown {
            let expected = make();
            let (server, _ticket) = bind(origins()).await.unwrap();
            let accepted = tokio::time::timeout(LIMIT, server.accept_after_failures(vec![make()]))
                .await
                .unwrap_or_else(|_| panic!("{expected:?} was retried"));
            let err = accepted.err().expect("the socket ended");
            assert_eq!(err.kind(), expected.kind());
            assert_eq!(err.raw_os_error(), expected.raw_os_error());
        }
    }

    /// bf194b9 review: the known shortages (descriptors, buffers, memory) and one connection's
    /// failures are classified as such, on their error numbers.
    #[cfg(unix)]
    #[test]
    fn accept_errors_are_classified_by_their_number() {
        use crate::rdp::transport::{AcceptFailure, accept_failure};
        for code in [libc::EMFILE, libc::ENFILE, libc::ENOBUFS, libc::ENOMEM] {
            assert_eq!(
                accept_failure(&std::io::Error::from_raw_os_error(code)),
                AcceptFailure::Resources,
                "errno {code}"
            );
        }
        assert_eq!(
            accept_failure(&std::io::Error::from(std::io::ErrorKind::OutOfMemory)),
            AcceptFailure::Resources
        );
        // accept(2) reports a pending network error of the new connection (Linux), and a
        // firewall's refusal, for that connection only.
        for code in [
            libc::ECONNABORTED,
            libc::EINTR,
            libc::EAGAIN,
            libc::EPROTO,
            libc::EPERM,
            libc::ENETDOWN,
            libc::ENETUNREACH,
            libc::EHOSTUNREACH,
            libc::EHOSTDOWN,
            libc::ENOPROTOOPT,
            libc::EOPNOTSUPP,
        ] {
            assert_eq!(
                accept_failure(&std::io::Error::from_raw_os_error(code)),
                AcceptFailure::Connection,
                "errno {code}"
            );
        }
        for code in [
            libc::EBADF,
            libc::ENOTSOCK,
            libc::EINVAL,
            libc::EFAULT,
            libc::EIO,
        ] {
            assert_eq!(
                accept_failure(&std::io::Error::from_raw_os_error(code)),
                AcceptFailure::Listener,
                "errno {code}"
            );
        }
    }

    /// bf194b9 review: a connection failure that repeats on every accept does not spin: after the
    /// first, each one pauses, doubling up to a second.
    #[tokio::test]
    async fn a_persistent_connection_failure_does_not_spin() {
        let (server, _ticket) = bind(origins()).await.unwrap();
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let accepting = tokio::spawn(
            server.accept_failing_forever(std::io::ErrorKind::ConnectionAborted, calls.clone()),
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
        accepting.abort();
        let calls = calls.load(std::sync::atomic::Ordering::Relaxed);
        // 0, 0, 50, 150, 350 ms: five accepts in half a second, not thousands.
        assert!((2..=8).contains(&calls), "{calls} accepts in 500 ms");
    }

    /// bf194b9 review: a failure that persists is logged at most once per doubling of its count,
    /// so it cannot flood the diagnostic log; the pause never exceeds a second; a taken
    /// connection starts afresh.
    #[test]
    fn failed_accepts_are_paced_and_logged_sparingly() {
        use crate::rdp::transport::{AcceptFailure, AcceptRetry, Retry};
        for failure in [AcceptFailure::Connection, AcceptFailure::Resources] {
            let mut retry = AcceptRetry::default();
            let outcomes: Vec<Retry> = (0..1000).map(|_| retry.failed(failure)).collect();
            let logged = outcomes.iter().filter(|retry| retry.log).count();
            assert!(
                logged <= 11,
                "{failure:?}: {logged} lines for 1000 failures"
            );
            assert!(outcomes[0].log, "the first failure is logged");
            assert!(
                outcomes[1..].iter().all(|retry| {
                    retry.pause.is_some_and(|pause| {
                        pause > Duration::ZERO && pause <= Duration::from_secs(1)
                    })
                }),
                "{failure:?}: every repeated failure pauses, at most 1 s"
            );
            assert_eq!(outcomes[999].pause, Some(Duration::from_secs(1)));
            retry.succeeded();
            let next = retry.failed(failure);
            assert!(next.log, "a new run of failures is logged");
            if failure == AcceptFailure::Connection {
                assert_eq!(next.pause, None, "one aborted connection does not pause");
            } else {
                assert_eq!(next.pause, Some(Duration::from_millis(50)));
            }
        }
    }

    /// R1-001/R3-002: a steady stream of idle connections, many more than may wait at once,
    /// opened while the tab's handshake is in flight, does not drop the tab's: the connections
    /// that sent nothing are dropped first.
    #[tokio::test]
    async fn idle_connections_do_not_evict_the_tabs_handshake() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let (server, ticket) = bind(origins()).await.unwrap();
        let accepting = tokio::spawn(server.accept());
        let mut tab = tokio::net::TcpStream::connect(("127.0.0.1", ticket.port))
            .await
            .unwrap();
        let request = format!(
            "GET /{} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nUpgrade: websocket\r\n\
             Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
             Sec-WebSocket-Version: 13\r\nOrigin: {ORIGIN}\r\n\r\n",
            ticket.token, ticket.port
        );
        let (head, tail) = request.split_at(request.len() - 20);
        tab.write_all(head.as_bytes()).await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let mut idle = Vec::new();
        for _ in 0..96 {
            idle.push(
                tokio::net::TcpStream::connect(("127.0.0.1", ticket.port))
                    .await
                    .unwrap(),
            );
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        let _ = tab.write_all(tail.as_bytes()).await;
        let mut status = [0u8; 12];
        let read = tokio::time::timeout(LIMIT, tab.read_exact(&mut status))
            .await
            .expect("the tab's handshake hung");
        assert!(read.is_ok(), "the tab's handshake was dropped: {read:?}");
        assert_eq!(&status, b"HTTP/1.1 101");
        let accepted = tokio::time::timeout(LIMIT, accepting)
            .await
            .unwrap()
            .unwrap();
        assert!(accepted.is_ok());
    }

    /// The app's own pages, and only them, may open the socket.
    #[test]
    fn the_app_origins_are_its_own_pages() {
        let origins = app_origins();
        assert!(origins.contains(&"tauri://localhost".to_string()));
        assert!(origins.contains(&"http://tauri.localhost".to_string()));
        assert!(origins.iter().all(|origin| !origin.contains('*')));
    }
}

/// R8, R9, P5: the session loop's side of input, resize, resync and reactivation.
mod session_controls {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use ironrdp_cliprdr::pdu::ClipboardPdu;
    use ironrdp_connector::DesktopSize;
    use ironrdp_connector::connection_activation::ConnectionActivationState;
    use ironrdp_pdu::input::fast_path::{FastPathInput, FastPathInputEvent, KeyboardFlags};
    use ironrdp_pdu::input::mouse::PointerFlags;
    use ironrdp_pdu::rdp::capability_sets::InputFlags;
    use ironrdp_tokio::{FramedWrite as _, TokioFramed};

    use crate::rdp::frames;
    use crate::rdp::graphics::{Clock, GfxReply, Graphics};
    use crate::rdp::input::{Control, DesktopRequest, InputEvent};
    use crate::rdp::native::NativeTarget;
    use crate::rdp::session::*;
    use crate::rdp::transport::FrameSink;

    const LIMIT: Duration = Duration::from_secs(5);
    const DRDYNVC: u16 = 1004;
    const IO: u16 = 1003;
    const USER: u16 = 1007;

    #[derive(Default)]
    struct Collect(Mutex<Vec<Vec<u8>>>);

    impl FrameSink for Collect {
        fn send(&self, frame: Vec<u8>) {
            self.0.lock().unwrap().push(frame);
        }
    }

    fn graphics_into(sink: Arc<Collect>) -> Graphics {
        Graphics {
            sink,
            replies: None,
            clock: Clock::start(),
            stats: Arc::new(crate::rdp::stats::Stats::new()),
        }
    }

    /// An active stage (with the DRDYNVC channel, Display Control on it when `display`), its
    /// 800×600 image, and both ends of the connection.
    fn stage_pair(
        display: bool,
    ) -> (
        TokioFramed<tokio::io::DuplexStream>,
        TokioFramed<tokio::io::DuplexStream>,
        ironrdp_session::ActiveStage,
        ironrdp_session::image::DecodedImage,
    ) {
        let (client, server) = tokio::io::duplex(64 * 1024);
        let mut channels = ironrdp_svc::StaticChannelSet::new();
        let mut drdynvc = ironrdp_dvc::DrdynvcClient::new();
        if display {
            drdynvc = drdynvc.with_dynamic_channel(
                ironrdp_displaycontrol::client::DisplayControlClient::new(|_| Ok(Vec::new())),
            );
        }
        channels.insert(drdynvc);
        channels.attach_channel_id(
            std::any::TypeId::of::<ironrdp_dvc::DrdynvcClient>(),
            DRDYNVC,
        );
        let stage = ironrdp_session::ActiveStageBuilder {
            static_channels: channels,
            user_channel_id: USER,
            io_channel_id: IO,
            message_channel_id: None,
            share_id: 0x0001_03ea,
            compression_type: None,
            enable_server_pointer: false,
            pointer_software_rendering: false,
        }
        .build();
        let image = ironrdp_session::image::DecodedImage::new(
            ironrdp_graphics::image_processing::PixelFormat::BgrA32,
            800,
            600,
        );
        (
            TokioFramed::new(client),
            TokioFramed::new(server),
            stage,
            image,
        )
    }

    const CLIPRDR: u16 = 1005;

    /// The CLIPRDR PDUs in a frame the client wrote: every channel PDU of the static channel, in
    /// order.
    fn cliprdr_from_client(frame: &[u8], mut visit: impl FnMut(ClipboardPdu<'_>)) {
        use ironrdp_pdu::mcs::McsMessage;
        use ironrdp_pdu::x224::X224;
        let X224(McsMessage::SendDataRequest(request)) =
            ironrdp_pdu::decode::<X224<McsMessage<'_>>>(frame).expect("a Send Data Request")
        else {
            panic!("not a Send Data Request");
        };
        assert_eq!(request.channel_id, CLIPRDR, "on the CLIPRDR static channel");
        let mut rest: &[u8] = &request.user_data;
        while rest.len() >= 8 {
            // The channel PDU header is 8 bytes, and its length does not count itself.
            let length = u32::from_le_bytes(rest[0..4].try_into().expect("four bytes")) as usize;
            assert!(
                length + 8 <= rest.len(),
                "a channel PDU of {length} bytes in {}",
                rest.len()
            );
            visit(ironrdp_pdu::decode(&rest[8..length + 8]).expect("a CLIPRDR PDU"));
            rest = &rest[length + 8..];
        }
        assert!(rest.is_empty(), "no trailing bytes");
    }

    /// The server's CLIPRDR PDU on the CLIPRDR static channel.
    fn cliprdr_from_server(pdu: ClipboardPdu<'static>) -> Vec<u8> {
        ironrdp_svc::server_encode_svc_messages(
            vec![
                ironrdp_svc::SvcMessage::from(pdu)
                    .with_flags(ironrdp_svc::ChannelFlags::SHOW_PROTOCOL),
            ],
            CLIPRDR,
            1002,
        )
        .expect("a server PDU")
    }

    /// R10: the local clipboard reaches the server as the CLIPRDR initialization batch (this side's
    /// capabilities, the temporary directory and the format list — never the data), and the text
    /// travels only when the remote asks for it.
    #[tokio::test]
    async fn the_local_clipboard_reaches_the_server() {
        use super::clipboard::Fake;
        use crate::rdp::clipboard::Clipboard;
        use ironrdp_cliprdr::pdu::{ClipboardFormat, ClipboardFormatId, FormatDataRequest};

        let fake = Fake::with_text("hello");
        let clipboard = Clipboard::start(
            Box::new(fake),
            std::sync::Arc::new(crate::rdp::files::FileShare::new()),
        ).expect("a thread");
        let (client, server) = tokio::io::duplex(64 * 1024);
        let mut server = TokioFramed::new(server);
        let mut channels = ironrdp_svc::StaticChannelSet::new();
        channels.insert(ironrdp_cliprdr::CliprdrClient::new(clipboard.backend()));
        channels.attach_channel_id(
            std::any::TypeId::of::<ironrdp_cliprdr::CliprdrClient>(),
            CLIPRDR,
        );
        let mut stage = ironrdp_session::ActiveStageBuilder {
            static_channels: channels,
            user_channel_id: USER,
            io_channel_id: IO,
            message_channel_id: None,
            share_id: 0x0001_03ea,
            compression_type: None,
            enable_server_pointer: false,
            pointer_software_rendering: false,
        }
        .build();
        let mut image = ironrdp_session::image::DecodedImage::new(
            ironrdp_graphics::image_processing::PixelFormat::BgrA32,
            800,
            600,
        );
        let mut client = TokioFramed::new(client);
        let mut controls = Controls::none();
        controls.clipboard = Some(clipboard);
        let session = tokio::spawn(async move {
            let (_ask, sign_out) = tokio::sync::oneshot::channel::<()>();
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut Graphics::discard(),
                &mut controls,
            )
            .await
        });

        // The server's initialization: it is ready for this side's clipboard.
        server
            .write_all(&cliprdr_from_server(ClipboardPdu::MonitorReady))
            .await
            .unwrap();
        let mut capabilities = false;
        let mut formats = Vec::new();
        let mut data = 0;
        // The initialization batch is three PDUs, each in its own frame.
        for _ in 0..3 {
            let (_, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
                .await
                .expect("the clipboard reaches the server")
                .unwrap();
            cliprdr_from_client(&frame, |pdu| match pdu {
                ClipboardPdu::Capabilities(_) => capabilities = true,
                ClipboardPdu::FormatList(list) => {
                    formats = list.get_formats(true).expect("a format list");
                }
                ClipboardPdu::FormatDataResponse(_) => data += 1,
                _ => {}
            });
        }
        assert!(
            capabilities,
            "the initialization batch has this side's capabilities"
        );
        assert_eq!(
            formats,
            vec![ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)],
            "the format list says what the clipboard offers"
        );
        assert_eq!(data, 0, "a format list carries no data");

        // The server accepts the list, which completes the channel (MS-RDPECLIP 3.1.5.2.2): a
        // paste is answered only once it has.
        server
            .write_all(&cliprdr_from_server(ClipboardPdu::FormatListResponse(
                ironrdp_cliprdr::pdu::FormatListResponse::Ok,
            )))
            .await
            .unwrap();

        // The remote pastes: now the text goes.
        server
            .write_all(&cliprdr_from_server(ClipboardPdu::FormatDataRequest(
                FormatDataRequest {
                    format: ClipboardFormatId::CF_UNICODETEXT,
                },
            )))
            .await
            .unwrap();
        let (_, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .expect("the text reaches the server")
            .unwrap();
        let mut text = None;
        cliprdr_from_client(&frame, |pdu| {
            if let ClipboardPdu::FormatDataResponse(response) = pdu {
                text = Some(response.to_unicode_string().expect("UTF-16 text"));
            }
        });
        assert_eq!(text.as_deref(), Some("hello"));
        session.abort();
    }

    fn controls_with(flags: InputFlags) -> (Controls, tokio::sync::mpsc::Sender<Control>) {
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        let mut controls = Controls::none();
        controls.receiver = Some(rx);
        controls.input_flags = flags;
        (controls, tx)
    }

    fn key(code: u8, released: bool) -> InputEvent {
        InputEvent::Key {
            code,
            extended: false,
            extended1: false,
            released,
        }
    }

    /// P5: a batch from the tab reaches the server as one fast-path input PDU, with its run of
    /// moves coalesced to the last one.
    #[tokio::test]
    async fn input_reaches_the_server_as_coalesced_fast_path_input() {
        let (mut client, mut server, mut stage, mut image) = stage_pair(false);
        let (mut controls, tx) = controls_with(InputFlags::SCANCODES | InputFlags::FASTPATH_INPUT);
        let session = tokio::spawn(async move {
            let (_ask, sign_out) = tokio::sync::oneshot::channel::<()>();
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut Graphics::discard(),
                &mut controls,
            )
            .await
        });
        tx.send(Control::Input(vec![
            InputEvent::Move { x: 1, y: 1 },
            InputEvent::Move { x: 2, y: 2 },
            InputEvent::Move { x: 3, y: 3 },
            key(0x1e, false),
        ]))
        .await
        .unwrap();
        let (action, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .expect("the input is written at once")
            .unwrap();
        session.abort();
        assert_eq!(action, ironrdp_pdu::Action::FastPath);
        let input = ironrdp_pdu::decode::<FastPathInput>(&frame).unwrap();
        assert_eq!(
            input.input_events(),
            &[
                FastPathInputEvent::MouseEvent(ironrdp_pdu::input::MousePdu {
                    flags: PointerFlags::MOVE,
                    number_of_wheel_rotation_units: 0,
                    x_position: 3,
                    y_position: 3,
                }),
                FastPathInputEvent::KeyboardEvent(KeyboardFlags::empty(), 0x1e),
            ]
        );
    }

    /// A server that did not announce fast-path input gets a slow-path Input PDU on the I/O
    /// channel instead.
    #[tokio::test]
    async fn servers_without_fast_path_input_get_an_input_pdu() {
        use ironrdp_pdu::mcs::McsMessage;
        use ironrdp_pdu::rdp::headers::{ShareControlHeader, ShareControlPdu, ShareDataPdu};
        use ironrdp_pdu::x224::X224;
        let (mut client, mut server, mut stage, mut image) = stage_pair(false);
        let (mut controls, tx) = controls_with(InputFlags::SCANCODES);
        let session = tokio::spawn(async move {
            let (_ask, sign_out) = tokio::sync::oneshot::channel::<()>();
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut Graphics::discard(),
                &mut controls,
            )
            .await
        });
        tx.send(Control::Input(vec![key(0x1e, true)]))
            .await
            .unwrap();
        let (action, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .expect("the input is written at once")
            .unwrap();
        session.abort();
        assert_eq!(action, ironrdp_pdu::Action::X224);
        let X224(message) = ironrdp_pdu::decode::<X224<McsMessage<'_>>>(&frame).unwrap();
        let McsMessage::SendDataRequest(request) = message else {
            panic!("not a Send Data Request");
        };
        assert_eq!(request.channel_id, IO);
        let header = ironrdp_pdu::decode::<ShareControlHeader>(&request.user_data).unwrap();
        let ShareControlPdu::Data(data) = header.share_control_pdu else {
            panic!("not a Share Data PDU");
        };
        let ShareDataPdu::Input(pdu) = data.share_data_pdu else {
            panic!("not an Input PDU");
        };
        assert_eq!(
            pdu.0,
            vec![ironrdp_pdu::input::InputEvent::ScanCode(
                ironrdp_pdu::input::ScanCodePdu {
                    flags: ironrdp_pdu::input::scan_code::KeyboardFlags::RELEASE,
                    key_code: 0x1e,
                }
            )]
        );
    }

    /// The server's DRDYNVC PDU on the DRDYNVC static channel.
    fn drdynvc_from_server(pdu: ironrdp_dvc::pdu::DrdynvcServerPdu) -> Vec<u8> {
        ironrdp_svc::server_encode_svc_messages(
            vec![ironrdp_svc::SvcMessage::from(pdu)],
            DRDYNVC,
            1002,
        )
        .unwrap()
    }

    /// The client's DRDYNVC PDUs in a frame it wrote, when the frame is on the DRDYNVC channel.
    fn drdynvc_from_client(frame: &[u8]) -> Option<ironrdp_dvc::pdu::DrdynvcClientPdu> {
        use ironrdp_pdu::mcs::McsMessage;
        use ironrdp_pdu::x224::X224;
        let X224(McsMessage::SendDataRequest(request)) =
            ironrdp_pdu::decode::<X224<McsMessage<'_>>>(frame).ok()?
        else {
            return None;
        };
        (request.channel_id == DRDYNVC)
            .then(|| ironrdp_pdu::decode(&request.user_data[8..]).unwrap())
    }

    /// R8: a resize asked for before Display Control is open waits, and is sent (as a monitor
    /// layout with the scale) once the server opened the channel and sent its capabilities.
    #[tokio::test]
    async fn a_resize_waits_for_display_control_then_reaches_the_server() {
        use ironrdp_displaycontrol::pdu::{DisplayControlCapabilities, DisplayControlPdu};
        use ironrdp_dvc::pdu::{
            CreateRequestPdu, DataPdu, DrdynvcClientPdu, DrdynvcDataPdu, DrdynvcServerPdu,
        };
        let (mut client, mut server, mut stage, mut image) = stage_pair(true);
        let (mut controls, tx) = controls_with(InputFlags::FASTPATH_INPUT);
        let session = tokio::spawn(async move {
            let (_ask, sign_out) = tokio::sync::oneshot::channel::<()>();
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut Graphics::discard(),
                &mut controls,
            )
            .await
        });
        let request = DesktopRequest {
            width: 1280,
            height: 720,
            scale: 150,
        };
        tx.send(Control::Resize(request)).await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(200), server.read_pdu())
                .await
                .is_err(),
            "nothing is sent before Display Control is ready"
        );
        server
            .write_all(&drdynvc_from_server(DrdynvcServerPdu::Create(
                CreateRequestPdu::new(7, ironrdp_displaycontrol::CHANNEL_NAME.to_string()),
            )))
            .await
            .unwrap();
        let caps = DisplayControlPdu::Caps(DisplayControlCapabilities::new(1, 3840, 2400).unwrap());
        server
            .write_all(&drdynvc_from_server(DrdynvcServerPdu::Data(
                DrdynvcDataPdu::Data(DataPdu::new(7, ironrdp_pdu::encode_vec(&caps).unwrap())),
            )))
            .await
            .unwrap();
        let layout = loop {
            let (_, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
                .await
                .expect("the resize is sent once the channel is ready")
                .unwrap();
            if let Some(DrdynvcClientPdu::Data(DrdynvcDataPdu::Data(data))) =
                drdynvc_from_client(&frame)
            {
                break ironrdp_pdu::decode::<DisplayControlPdu>(data.data()).unwrap();
            }
        };
        session.abort();
        let DisplayControlPdu::MonitorLayout(layout) = layout else {
            panic!("not a monitor layout: {layout:?}");
        };
        let [monitor] = layout.monitors() else {
            panic!("one monitor");
        };
        assert!(monitor.is_primary());
        assert_eq!(monitor.dimensions(), (1280, 720));
        assert_eq!(monitor.desktop_scale_factor(), Some(150));
    }

    /// R13 (slice 14): a frame the tab presented reaches the HUD's round trip: the session's stamp
    /// on its `END_FRAME` to the tab's acknowledgement, one clock (§7).
    #[test]
    fn a_presented_frame_reaches_the_huds_round_trip() {
        let (_, _, mut stage, mut image) = stage_pair(false);
        let stats = Arc::new(crate::rdp::stats::Stats::new());
        let graphics = Graphics {
            sink: Arc::new(Collect::default()),
            replies: None,
            clock: Clock::start(),
            stats: stats.clone(),
        };
        let mut controls = Controls::none();
        assert_eq!(stats.view().round_trip_ms, None, "nothing presented yet");
        // The graphics thread reported a frame on its channel, and the tab closed it with the
        // stamp the session put on it (an hour in the future: a real latency, not a plausible
        // clock reading, which is all this measures).
        let _ = controls.acks.frames(3, &[7]);
        let stamp = graphics.clock.now_ns();
        apply_control(
            &mut stage,
            &mut image,
            &mut controls,
            Control::Ack {
                frame_id: 7,
                ts_ns: stamp,
            },
            &graphics,
        )
        .unwrap();
        let measured = stats.view().round_trip_ms.expect("a round trip was measured");
        assert!((0.0..1_000.0).contains(&measured), "{measured} ms");
    }

    /// R13: a desktop drawn with legacy bitmap updates names its codec (`legacy`), not an EGFX one.
    #[test]
    fn a_legacy_desktop_reports_its_codec() {
        let (_, _, mut stage, mut image) = stage_pair(false);
        let stats = Arc::new(crate::rdp::stats::Stats::new());
        let graphics = Graphics {
            sink: Arc::new(Collect::default()),
            replies: None,
            clock: Clock::start(),
            stats: stats.clone(),
        };
        let mut controls = Controls::none();
        controls.legacy = true;
        apply_control(
            &mut stage,
            &mut image,
            &mut controls,
            Control::Resync,
            &graphics,
        )
        .unwrap();
        assert_eq!(stats.view().codec, Some("legacy"));
    }

    /// A size already asked for is not sent again (the tab re-measures on every layout change).
    #[test]
    fn the_same_size_is_not_asked_for_twice() {
        let (_, _, mut stage, _) = stage_pair(true);
        let mut controls = Controls::none();
        let request = DesktopRequest {
            width: 1280,
            height: 720,
            scale: 100,
        };
        controls.asked = Some(request);
        controls.pending_resize = Some(request);
        assert!(
            resize_if_ready(&mut stage, &mut controls)
                .unwrap()
                .is_empty()
        );
        assert_eq!(controls.pending_resize, None, "nothing left waiting");
    }

    /// L49: after the transport dropped frames, a desktop drawn with legacy graphics is sent again
    /// whole from the session's image; one drawn by the graphics pipeline is redrawn by the
    /// server (Refresh Rect).
    #[test]
    fn a_resync_sends_the_whole_desktop_again() {
        let (_, _, mut stage, mut image) = stage_pair(false);
        let sink = Arc::new(Collect::default());
        let graphics = graphics_into(sink.clone());
        let mut controls = Controls::none();
        controls.legacy = true;
        let written = apply_control(
            &mut stage,
            &mut image,
            &mut controls,
            Control::Resync,
            &graphics,
        )
        .unwrap();
        assert!(written.is_empty(), "no round trip to the server");
        let sent = sink.0.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0][0], frames::KIND_RECTS);
        assert_eq!(
            sent[0].len(),
            frames::HEADER_LEN + 4 + frames::RECT_HEADER_LEN + 800 * 600 * 4,
            "one rectangle over the whole desktop"
        );
        drop(sent);

        controls.legacy = false;
        controls.refresh_rect = true;
        let written = apply_control(
            &mut stage,
            &mut image,
            &mut controls,
            Control::Resync,
            &graphics,
        )
        .unwrap();
        assert_eq!(written.len(), 1, "a Refresh Rect for the whole desktop");
        assert_eq!(sink.0.lock().unwrap().len(), 1, "nothing drawn locally");
    }

    /// P1, P3: on Path A a resync (frames were dropped) must reach the server, which sends the
    /// picture and an H.264 IDR again; a server that offers neither Refresh Rect nor Suppress
    /// Output cannot be asked, so the session ends on `pathA` (the tab connects on Path B).
    #[test]
    fn a_path_a_resync_the_server_cannot_answer_ends_on_path_a() {
        let (_, _, mut stage, mut image) = stage_pair(false);
        let sink = Arc::new(Collect::default());
        let graphics = graphics_into(sink.clone());
        let mut controls = Controls::none();
        controls.path_a = true;
        let ended = apply_control(
            &mut stage,
            &mut image,
            &mut controls,
            Control::Resync,
            &graphics,
        );
        assert!(
            matches!(&ended, Err(RdpError::Protocol { stage }) if stage == "pathA"),
            "{ended:?}"
        );
        controls.refresh_rect = true;
        let written = apply_control(
            &mut stage,
            &mut image,
            &mut controls,
            Control::Resync,
            &graphics,
        )
        .unwrap();
        assert_eq!(written.len(), 1, "a Refresh Rect for the whole desktop");
        assert!(sink.0.lock().unwrap().is_empty(), "nothing drawn locally");
    }

    /// P1, P3 (R4-stuck-awaiting-idr): when a surface never gets an IDR, even after a second
    /// refresh request, the transport reports `Control::Stalled` and the session ends on `pathA`
    /// so the tab reconnects on Path B instead of staying stale.
    #[test]
    fn a_stalled_path_a_session_ends_on_path_a() {
        let (_, _, mut stage, mut image) = stage_pair(false);
        let sink = Arc::new(Collect::default());
        let graphics = graphics_into(sink.clone());
        let mut controls = Controls::none();
        controls.path_a = true;
        controls.refresh_rect = true;
        let ended = apply_control(
            &mut stage,
            &mut image,
            &mut controls,
            Control::Stalled,
            &graphics,
        );
        assert!(
            matches!(&ended, Err(RdpError::Protocol { stage }) if stage == "pathA"),
            "{ended:?}"
        );
        assert!(sink.0.lock().unwrap().is_empty(), "nothing drawn locally");
    }

    /// R8: after the graphics output grows (ResetGraphics, no reactivation), input reaches its
    /// new area unclamped and a resync asks the server to redraw all of it.
    #[tokio::test]
    async fn input_and_resync_follow_a_graphics_resize() {
        use crate::rdp::graphics::GfxReply;
        use ironrdp_pdu::mcs::McsMessage;
        use ironrdp_pdu::rdp::headers::{ShareControlHeader, ShareControlPdu, ShareDataPdu};
        use ironrdp_pdu::x224::X224;
        let (mut client, mut server, mut stage, mut image) = stage_pair(false);
        let (mut controls, tx) = controls_with(InputFlags::FASTPATH_INPUT);
        controls.refresh_rect = true;
        let (replies, receiver) = tokio::sync::mpsc::unbounded_channel();
        let mut graphics = Graphics {
            replies: Some(receiver),
            ..Graphics::discard()
        };
        let resized = GfxReply::Resized {
            width: 1920,
            height: 1080,
        };
        replies.send(resized).unwrap();
        // An acknowledgement after it: once it is written, the size was taken (same channel).
        let ack = GfxReply::Send {
            channel_id: 5,
            messages: vec![Box::new(ironrdp_egfx::pdu::GfxPdu::CacheImportOffer(
                ironrdp_egfx::pdu::CacheImportOfferPdu {
                    cache_entries: vec![],
                },
            ))],
        };
        replies.send(ack).unwrap();
        let session = tokio::spawn(async move {
            let (_ask, sign_out) = tokio::sync::oneshot::channel::<()>();
            let ended = drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut graphics,
                &mut controls,
            );
            ended.await
        });
        let mut read = async || {
            tokio::time::timeout(LIMIT, server.read_pdu())
                .await
                .unwrap()
        };
        read().await.unwrap();
        let moved = InputEvent::Move { x: 1900, y: 1000 };
        tx.send(Control::Input(vec![moved])).await.unwrap();
        let (_, frame) = read().await.unwrap();
        let input = ironrdp_pdu::decode::<FastPathInput>(&frame).unwrap();
        let FastPathInputEvent::MouseEvent(mouse) = &input.input_events()[0] else {
            panic!("not a mouse event");
        };
        assert_eq!((mouse.x_position, mouse.y_position), (1900, 1000));
        tx.send(Control::Resync).await.unwrap();
        let (_, frame) = read().await.unwrap();
        session.abort();
        let X224(message) = ironrdp_pdu::decode::<X224<McsMessage<'_>>>(&frame).unwrap();
        let McsMessage::SendDataRequest(request) = message else {
            panic!("not a Send Data Request");
        };
        let header = ironrdp_pdu::decode::<ShareControlHeader>(&request.user_data).unwrap();
        let ShareControlPdu::Data(data) = header.share_control_pdu else {
            panic!("not a Share Data PDU");
        };
        let ShareDataPdu::RefreshRectangle(pdu) = data.share_data_pdu else {
            panic!("not a Refresh Rect PDU");
        };
        let area = &pdu.areas_to_refresh[0];
        assert_eq!((area.right, area.bottom), (1919, 1079));
    }

    /// A Server Deactivate All PDU followed by a new activation gives the desktop the size the
    /// server finalized: the image is replaced, the tab is sent the size, and the server's new
    /// input capabilities apply.
    #[test]
    fn a_reactivation_resizes_the_desktop_and_tells_the_tab() {
        let (_, _, _, mut image) = stage_pair(false);
        let sink = Arc::new(Collect::default());
        let graphics = graphics_into(sink.clone());
        let mut controls = Controls::none();
        controls.asked = Some(DesktopRequest {
            width: 1280,
            height: 720,
            scale: 100,
        });
        let state = ConnectionActivationState::Finalized {
            desktop_size: DesktopSize {
                width: 1280,
                height: 720,
            },
            share_id: 1,
            input_flags: InputFlags::FASTPATH_INPUT | InputFlags::UNICODE,
            static_channel_chunk_size: 1600,
            enable_server_pointer: false,
            pointer_software_rendering: false,
            refresh_rect_support: true,
            suppress_output_support: false,
            window_support_level: None,
        };
        apply_activation(&mut image, &mut controls, &graphics, &state);
        assert_eq!((image.width(), image.height()), (1280, 720));
        assert_eq!(
            controls.input_flags,
            InputFlags::FASTPATH_INPUT | InputFlags::UNICODE
        );
        assert!(controls.refresh_rect);
        assert_eq!(controls.asked, None);
        let sent = sink.0.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0][0], frames::KIND_SIZE);
        assert_eq!(&sent[0][frames::HEADER_LEN..], &[0x00, 0x05, 0xd0, 0x02]);
    }

    /// A Server Deactivate All PDU the session cannot answer (no activation factory) ends it with
    /// a protocol error instead of leaving it stuck.
    #[tokio::test]
    async fn a_deactivation_without_reactivation_ends_the_session() {
        use ironrdp_pdu::mcs::{McsMessage, SendDataIndication};
        use ironrdp_pdu::rdp::headers::{ShareControlHeader, ShareControlPdu};
        use ironrdp_pdu::x224::X224;
        let (mut client, mut server, mut stage, mut image) = stage_pair(false);
        let session = tokio::spawn(async move {
            let (_ask, sign_out) = tokio::sync::oneshot::channel::<()>();
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut Graphics::discard(),
                &mut Controls::none(),
            )
            .await
        });
        let header = ShareControlHeader {
            share_control_pdu: ShareControlPdu::ServerDeactivateAll(
                ironrdp_pdu::rdp::headers::ServerDeactivateAll,
            ),
            pdu_source: 1002,
            share_id: 0x0001_03ea,
        };
        let user_data = ironrdp_pdu::encode_vec(&header).unwrap();
        let pdu =
            ironrdp_pdu::encode_vec(&X224(McsMessage::SendDataIndication(SendDataIndication {
                initiator_id: 1002,
                channel_id: IO,
                user_data: user_data.into(),
            })))
            .unwrap();
        server.write_all(&pdu).await.unwrap();
        let ended = tokio::time::timeout(LIMIT, session).await.unwrap().unwrap();
        match ended {
            Err(RdpError::Protocol { stage }) => assert_eq!(stage, "reactivation"),
            other => panic!("{other:?}"),
        }
    }

    /// P4, P6 (slice 12): the Share Data PDU a session wrote on the I/O channel.
    fn share_pdu(frame: &[u8]) -> ironrdp_pdu::rdp::headers::ShareDataPdu {
        use ironrdp_pdu::mcs::McsMessage;
        use ironrdp_pdu::rdp::headers::{ShareControlHeader, ShareControlPdu};
        use ironrdp_pdu::x224::X224;
        let X224(McsMessage::SendDataRequest(request)) =
            ironrdp_pdu::decode::<X224<McsMessage<'_>>>(frame).unwrap()
        else {
            panic!("not a Send Data Request");
        };
        let ShareControlHeader {
            share_control_pdu: ShareControlPdu::Data(data),
            ..
        } = ironrdp_pdu::decode::<ShareControlHeader>(&request.user_data).unwrap()
        else {
            panic!("not a Share Data PDU");
        };
        data.share_data_pdu
    }

    /// P4 (slice 12): Path A's frames are acknowledged only when the tab closes them, on the
    /// graphics channel, carrying the frames still waiting to be presented.
    #[tokio::test]
    async fn a_frame_is_acknowledged_only_when_the_tab_closes_it() {
        use ironrdp_dvc::pdu::{DrdynvcClientPdu, DrdynvcDataPdu};
        use ironrdp_egfx::pdu::{CacheImportOfferPdu, FrameAcknowledgePdu, GfxPdu, QueueDepth};
        let (mut client, mut server, mut stage, mut image) = stage_pair(false);
        let (mut controls, tx) = controls_with(InputFlags::FASTPATH_INPUT);
        controls.path_a = true;
        let (replies, receiver) = tokio::sync::mpsc::unbounded_channel();
        let mut graphics = Graphics {
            replies: Some(receiver),
            ..Graphics::discard()
        };
        let session = tokio::spawn(async move {
            let (_ask, sign_out) = tokio::sync::oneshot::channel::<()>();
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut graphics,
                &mut controls,
            )
            .await
        });
        // Frames 9 and 11 were finished; a plain reply after them says the loop handled them.
        replies
            .send(GfxReply::Frames {
                channel_id: 5,
                frames: vec![9, 11],
            })
            .unwrap();
        replies
            .send(GfxReply::Send {
                channel_id: 5,
                messages: vec![Box::new(GfxPdu::CacheImportOffer(CacheImportOfferPdu {
                    cache_entries: vec![],
                }))],
            })
            .unwrap();
        let (_, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .expect("the capabilities reply is written")
            .unwrap();
        assert!(
            drdynvc_from_client(&frame).is_some(),
            "the path A reply reached the channel"
        );
        tx.send(Control::Ack {
            frame_id: 9,
            ts_ns: 0,
        })
        .await
        .unwrap();
        let (_, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .expect("the acknowledgement is written")
            .unwrap();
        session.abort();
        let Some(DrdynvcClientPdu::Data(DrdynvcDataPdu::Data(data))) = drdynvc_from_client(&frame)
        else {
            panic!("not dynamic channel data");
        };
        let ack = ironrdp_pdu::decode::<GfxPdu>(data.data()).unwrap();
        assert_eq!(
            ack,
            GfxPdu::FrameAcknowledge(FrameAcknowledgePdu {
                queue_depth: QueueDepth::AvailableBytes(1),
                frame_id: 9,
                total_frames_decoded: 2,
            })
        );
    }

    /// P6 (slice 12): with the page hidden, the output is suppressed at once; shown again, the
    /// whole desktop is resumed and asked for again.
    #[tokio::test]
    async fn a_hidden_page_suppresses_its_output_and_showing_it_resumes_it() {
        use ironrdp_pdu::geometry::InclusiveRectangle;
        use ironrdp_pdu::rdp::headers::ShareDataPdu;
        use ironrdp_pdu::rdp::suppress_output::SuppressOutputPdu;
        let (mut client, mut server, mut stage, mut image) = stage_pair(false);
        let (mut controls, tx) = controls_with(InputFlags::FASTPATH_INPUT);
        controls.suppress_output = true;
        controls.refresh_rect = true;
        let session = tokio::spawn(async move {
            let (_ask, sign_out) = tokio::sync::oneshot::channel::<()>();
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut Graphics::discard(),
                &mut controls,
            )
            .await
        });
        tx.send(Control::Visibility {
            visible: false,
            document_hidden: true,
        })
        .await
        .unwrap();
        let (_, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .expect("suppressed at once")
            .unwrap();
        assert_eq!(
            share_pdu(&frame),
            ShareDataPdu::SuppressOutput(SuppressOutputPdu { desktop_rect: None })
        );
        tx.send(Control::Visibility {
            visible: true,
            document_hidden: false,
        })
        .await
        .unwrap();
        let (_, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .expect("resumed")
            .unwrap();
        assert_eq!(
            share_pdu(&frame),
            ShareDataPdu::SuppressOutput(SuppressOutputPdu {
                desktop_rect: Some(InclusiveRectangle {
                    left: 0,
                    top: 0,
                    right: 799,
                    bottom: 599,
                }),
            })
        );
        let (_, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .expect("and asked for again")
            .unwrap();
        assert!(
            matches!(share_pdu(&frame), ShareDataPdu::RefreshRectangle(_)),
            "a full refresh rect follows"
        );
        session.abort();
    }

    /// P6 (slice 12): a pane hidden on its own (not the page) keeps receiving for
    /// [`HIDE_DELAY`] first; a server without Suppress Output is never sent anything, and nothing
    /// ends.
    #[tokio::test]
    async fn a_hidden_pane_is_suppressed_after_the_delay_only() {
        use ironrdp_pdu::rdp::headers::ShareDataPdu;
        use ironrdp_pdu::rdp::suppress_output::SuppressOutputPdu;
        let (mut client, mut server, mut stage, mut image) = stage_pair(false);
        let (mut controls, tx) = controls_with(InputFlags::FASTPATH_INPUT);
        controls.suppress_output = true;
        controls.hide_delay = Duration::from_millis(80);
        let session = tokio::spawn(async move {
            let (_ask, sign_out) = tokio::sync::oneshot::channel::<()>();
            drive(
                &mut client,
                &mut stage,
                &mut image,
                sign_out,
                LIMIT,
                &mut Graphics::discard(),
                &mut controls,
            )
            .await
        });
        tx.send(Control::Visibility {
            visible: false,
            document_hidden: false,
        })
        .await
        .unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(40), server.read_pdu())
                .await
                .is_err(),
            "nothing is suppressed before the delay"
        );
        let (_, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .expect("suppressed after it")
            .unwrap();
        assert!(matches!(share_pdu(&frame), ShareDataPdu::SuppressOutput(_)));
        // Shown again: the output resumes and, without Refresh Rect, nothing more is asked.
        tx.send(Control::Visibility {
            visible: true,
            document_hidden: false,
        })
        .await
        .unwrap();
        let (_, frame) = tokio::time::timeout(LIMIT, server.read_pdu())
            .await
            .expect("resumed")
            .unwrap();
        assert!(matches!(
            share_pdu(&frame),
            ShareDataPdu::SuppressOutput(SuppressOutputPdu {
                desktop_rect: Some(_)
            })
        ));
        session.abort();
    }

    /// P6 (slice 12): a server without Suppress Output keeps sending while the pane is hidden:
    /// nothing is written and nothing ends (the tab drops the frames and keeps acknowledging).
    #[test]
    fn a_server_without_suppress_output_is_never_asked() {
        let (_, _, mut stage, image) = stage_pair(false);
        let mut controls = Controls::none();
        controls.suppress_output = false;
        controls.refresh_rect = false;
        for (visible, document_hidden) in [(false, false), (false, true), (true, false)] {
            let written =
                visibility(&mut stage, &image, &mut controls, visible, document_hidden).unwrap();
            assert!(written.is_empty(), "nothing to suppress or resume");
        }
        assert!(!controls.suppressed);
        assert!(controls.suppress_at.is_none());
        // The image is still there for the next control.
        assert_eq!((image.width(), image.height()), (800, 600));
    }

    fn target(resolution: serde_json::Value) -> NativeTarget {
        serde_json::from_value(serde_json::json!({
            "host": "example.test",
            "username": "alice",
            "resolution": resolution,
            "scale": 125,
        }))
        .unwrap()
    }

    /// R8: a session that fits its window starts at the pane's measured size and scale (inside
    /// the limits); a fixed resolution ignores the pane.
    #[test]
    fn the_first_desktop_is_the_pane_for_a_fitting_session() {
        let fit = FitSize {
            width: 1001,
            height: 150,
            scale: 150,
        };
        let fitting = target(serde_json::json!("fit")).validate().unwrap();
        assert_eq!(
            initial_desktop(&fitting, Some(&fit)),
            DesktopRequest {
                width: 1000,
                height: 200,
                scale: 150,
            }
        );
        assert_eq!(
            initial_desktop(&fitting, None),
            DesktopRequest {
                width: 1920,
                height: 1080,
                scale: 125,
            },
            "no measurement: the default size"
        );
        let fixed = target(serde_json::json!({ "width": 1024, "height": 768 }))
            .validate()
            .unwrap();
        assert_eq!(
            initial_desktop(&fixed, Some(&fit)),
            DesktopRequest {
                width: 1024,
                height: 768,
                scale: 125,
            }
        );
    }
}

/// P4: the acknowledgements the tab's presentation paces (PRD slice 12).
mod pacing {
    use std::time::Duration;

    use ironrdp_egfx::pdu::QueueDepth;

    use crate::rdp::pacing::{Acks, MAX_PENDING};

    /// P4: a frame is acknowledged when the tab closes it, once; the acknowledgement says how
    /// many frames still wait to be presented, counts the frames the session finished, and, when
    /// the tab echoed the stamp, how long the frame took to be shown (§7: one clock).
    #[test]
    fn a_frame_is_acknowledged_when_the_tab_closes_it() {
        let mut acks = Acks::default();
        assert_eq!(acks.channel(), None, "no graphics channel yet");
        acks.frames(5, &[9, 11]);
        assert_eq!(acks.channel(), Some(5));
        let ack = acks.acknowledge(9, Some(1_000), 4_000).expect("waiting");
        assert_eq!(ack.frame_id, 9);
        assert_eq!(ack.total_frames_decoded, 2);
        assert_eq!(
            ack.queue_depth,
            QueueDepth::AvailableBytes(1),
            "frame 11 still waits to be presented"
        );
        assert_eq!(acks.last_latency, Some(Duration::from_nanos(3_000)));
        assert!(
            acks.acknowledge(9, None, 0).is_none(),
            "a second report of the same frame is nothing"
        );
        let last = acks.acknowledge(11, None, 0).expect("waiting");
        assert_eq!(last.queue_depth, QueueDepth::Unavailable, "nothing waits");
        assert_eq!(
            acks.last_latency, None,
            "a frame the transport closed carries no stamp"
        );
        assert!(
            acks.acknowledge(99, None, 0).is_none(),
            "a frame of another session is not acknowledged"
        );
    }

    /// §7: a stamp that lies in the future (a clock that went backwards) is no measurement.
    #[test]
    fn a_stamp_from_the_future_is_no_measurement() {
        let mut acks = Acks::default();
        acks.frames(1, &[3]);
        assert!(acks.acknowledge(3, Some(9_000), 1_000).is_some());
        assert_eq!(acks.last_latency, None);
    }

    /// P4: a frame closed before the session loop knew it (the transport's acknowledgement and the
    /// graphics thread's report travel on different paths, so the report can arrive second) is
    /// acknowledged as soon as the frame is reported, not lost. A second report of an older frame
    /// is not remembered.
    #[test]
    fn a_frame_closed_before_it_was_reported_is_acknowledged_when_it_is() {
        let mut acks = Acks::default();
        // The transport dropped frame 4 before the graphics thread's report reached the loop.
        assert!(acks.closed_early(4));
        assert_eq!(acks.early(), 1);
        assert!(
            acks.closed_early(3),
            "an earlier unknown frame is remembered too"
        );
        let acks_now = acks.frames(2, &[3, 4, 5]);
        assert_eq!(
            acks_now
                .iter()
                .map(|ack| ack.frame_id)
                .collect::<Vec<u32>>(),
            vec![3, 4],
            "both are acknowledged once they are known"
        );
        assert_eq!(
            acks_now[0].queue_depth,
            QueueDepth::AvailableBytes(1),
            "frame 5 waits"
        );
        assert_eq!(acks_now[1].total_frames_decoded, 3);
        assert_eq!(acks.early(), 0);
        // A frame the report covers already acknowledged: a second report is nothing.
        assert!(
            !acks.closed_early(4),
            "not a frame closed before it was known"
        );
        assert_eq!(acks.early(), 0);
    }

    /// A tab that stopped acknowledging must not grow the session's memory: the oldest waits are
    /// forgotten past the bound.
    #[test]
    fn the_waiting_frames_stay_bounded() {
        let mut acks = Acks::default();
        let frames: Vec<u32> = (0..MAX_PENDING as u32 + 10).collect();
        acks.frames(1, &frames);
        assert_eq!(acks.pending(), MAX_PENDING);
        assert!(
            acks.acknowledge(0, None, 0).is_none(),
            "the oldest were evicted"
        );
        assert!(
            acks.acknowledge(frames[frames.len() - 1], None, 0)
                .is_some()
        );
    }

    /// L68: the bound must never lose an id the server waits for. A frame pushed out of the waits
    /// is acknowledged there and then, so every reported frame is either acknowledged by the tab or
    /// by the bound: exactly once, never silently dropped.
    #[test]
    fn the_bound_never_loses_an_id_the_server_waits_for() {
        let mut acks = Acks::default();
        let over = 10u32;
        let frames: Vec<u32> = (0..MAX_PENDING as u32 + over).collect();
        let evicted = acks.frames(1, &frames);
        assert_eq!(
            evicted.len(),
            over as usize,
            "every frame past the bound is acknowledged as it is evicted"
        );
        assert_eq!(
            evicted.iter().map(|ack| ack.frame_id).collect::<Vec<u32>>(),
            (0..over).collect::<Vec<u32>>(),
            "the oldest waits, in the order they arrived"
        );
        for ack in &evicted {
            assert_eq!(
                ack.queue_depth,
                QueueDepth::AvailableBytes(MAX_PENDING as u32),
                "the bound is full"
            );
        }
        // Every other frame is still waiting, and every id of the batch is accounted for exactly
        // once: acknowledged now, or waiting for the tab.
        let mut acknowledged: Vec<u32> = evicted.iter().map(|ack| ack.frame_id).collect();
        for frame in &frames[over as usize..] {
            assert!(
                acks.acknowledge(*frame, None, 0).is_some(),
                "frame {frame} still waits"
            );
            acknowledged.push(*frame);
        }
        acknowledged.sort_unstable();
        assert_eq!(acknowledged, frames, "no id was lost");
        assert_eq!(acks.pending(), 0);
    }

    /// L68: reports that arrive before the session loop knows their frames stay bounded, and one
    /// that is remembered is still acknowledged when its frame is reported.
    #[test]
    fn early_reports_stay_bounded() {
        let mut acks = Acks::default();
        assert!(acks.closed_early(7));
        let acked = acks.frames(1, &[7]);
        assert_eq!(
            acked.iter().map(|ack| ack.frame_id).collect::<Vec<u32>>(),
            vec![7],
            "the frame closed before it was known is acknowledged"
        );
        assert_eq!(acks.early(), 0);
        // A flood of reports for frames that never come cannot grow the set without end.
        for frame in 0..MAX_PENDING as u32 * 3 {
            let _ = acks.closed_early(1_000_000 + frame);
        }
        assert!(
            acks.early() <= MAX_PENDING,
            "bounded at {MAX_PENDING}: {} remembered",
            acks.early()
        );
    }
}

/// PRD slice 10 (S11): Path A, the EGFX processor that forwards H.264 to the tab (§8.1).
mod path_a {
    use std::sync::{Arc, Mutex, mpsc};
    use std::time::Duration;

    use ironrdp_egfx::pdu::{
        Avc420Region, CacheToSurfacePdu, CapabilitiesConfirmPdu, CapabilitiesV8Flags,
        CapabilitiesV10Flags, CapabilitiesV81Flags, CapabilitySet, Codec1Type, Codec2Type, Color,
        CreateSurfacePdu, DeleteSurfacePdu, EndFramePdu, EvictCacheEntryPdu, GfxPdu,
        MapSurfaceToOutputPdu, PixelFormat, Point as GfxPoint, ResetGraphicsPdu, SolidFillPdu,
        StartFramePdu, SurfaceToCachePdu, SurfaceToSurfacePdu, Timestamp, WireToSurface1Pdu,
        WireToSurface2Pdu, encode_avc420_bitmap_stream,
    };
    use ironrdp_pdu::geometry::ExclusiveRectangle;

    use crate::rdp::frames::{self, Point, Rect, op};
    use crate::rdp::graphics::{self, Clock, GfxReply, GraphicsFailure, VideoPath};
    use crate::rdp::input::Control;
    use crate::rdp::path_a::PathA;
    use crate::rdp::session::RdpError;
    use crate::rdp::transport::{self, FrameQueue, FrameSink, Next};

    const LIMIT: Duration = Duration::from_secs(5);
    /// Annex B: an SPS, a PPS and an IDR slice header (contents are opaque to Rust).
    const ANNEX_B: &[u8] = &[
        0, 0, 0, 1, 0x67, 0x42, 0xC0, 0x1F, 0, 0, 0, 1, 0x68, 0xCE, 0x3C, 0x80, 0, 0, 0, 1, 0x65,
        0x88, 0x84, 0x00,
    ];

    /// The frame messages a sink received, as the tab would.
    #[derive(Default)]
    struct Recorder(Mutex<Vec<Vec<u8>>>);

    impl FrameSink for Recorder {
        fn send(&self, frame: Vec<u8>) {
            self.0.lock().unwrap().push(frame);
        }
    }

    impl Recorder {
        fn take(&self) -> Vec<Vec<u8>> {
            std::mem::take(&mut *self.0.lock().unwrap())
        }
    }

    fn rect(x: u16, y: u16, width: u16, height: u16) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    fn exclusive(left: u16, top: u16, right: u16, bottom: u16) -> ExclusiveRectangle {
        ExclusiveRectangle {
            left,
            top,
            right,
            bottom,
        }
    }

    /// A tiny reader of the wire, as the tab's would be.
    struct Reader<'a> {
        bytes: &'a [u8],
        at: usize,
    }

    impl Reader<'_> {
        fn u8(&mut self) -> u8 {
            self.at += 1;
            self.bytes[self.at - 1]
        }
        fn u16(&mut self) -> u16 {
            self.at += 2;
            u16::from_le_bytes(self.bytes[self.at - 2..self.at].try_into().unwrap())
        }
        fn u32(&mut self) -> u32 {
            self.at += 4;
            u32::from_le_bytes(self.bytes[self.at - 4..self.at].try_into().unwrap())
        }
        fn rect(&mut self) -> Rect {
            rect(self.u16(), self.u16(), self.u16(), self.u16())
        }
        fn point(&mut self) -> Point {
            Point {
                x: self.u16(),
                y: self.u16(),
            }
        }
        fn rest(&self) -> &[u8] {
            &self.bytes[self.at..]
        }
    }

    /// What one Path A message says.
    #[derive(Debug, PartialEq)]
    enum Wire {
        Avc {
            surface: u32,
            destination: Rect,
            regions: Vec<Rect>,
            annex_b: Vec<u8>,
        },
        Pixels {
            surface: u32,
            rects: Vec<(Rect, Vec<u8>)>,
        },
        Reset(u16, u16),
        Create(u32, u16, u16),
        Delete(u32),
        Map(u32, Point),
        Fill {
            surface: u32,
            bgra: [u8; 4],
            rects: Vec<Rect>,
        },
        Copy {
            surface: u32,
            source: u16,
            rect: Rect,
            points: Vec<Point>,
        },
        ToCache {
            surface: u32,
            slot: u16,
            rect: Rect,
        },
        FromCache {
            surface: u32,
            slot: u16,
            points: Vec<Point>,
        },
        Evict(u16),
        EndFrame(u32),
        Dropped(u32),
        Other(u8),
    }

    fn read(message: &[u8]) -> Wire {
        let kind = message[0];
        let surface = u32::from_le_bytes(message[1..5].try_into().unwrap());
        let mut r = Reader {
            bytes: message,
            at: frames::HEADER_LEN,
        };
        let points = |r: &mut Reader| (0..r.u16()).map(|_| r.point()).collect::<Vec<_>>();
        let wire = match kind {
            frames::KIND_AVC420 => {
                let destination = r.rect();
                let regions = (0..r.u16()).map(|_| r.rect()).collect();
                let length = r.u32() as usize;
                assert_eq!(r.rest().len(), length, "the length covers the rest");
                Wire::Avc {
                    surface,
                    destination,
                    regions,
                    annex_b: r.rest().to_vec(),
                }
            }
            frames::KIND_SURFACE_RECTS => {
                let mut rects = Vec::new();
                for _ in 0..r.u32() {
                    let rect = r.rect();
                    let len = usize::from(rect.width) * usize::from(rect.height) * 4;
                    rects.push((rect, r.rest()[..len].to_vec()));
                    r.at += len;
                }
                Wire::Pixels { surface, rects }
            }
            frames::KIND_SURFACE => match r.u8() {
                op::RESET => Wire::Reset(r.u16(), r.u16()),
                op::CREATE => Wire::Create(surface, r.u16(), r.u16()),
                op::DELETE => Wire::Delete(surface),
                op::MAP => Wire::Map(surface, r.point()),
                op::FILL => {
                    let bgra = [r.u8(), r.u8(), r.u8(), r.u8()];
                    let rects = (0..r.u16()).map(|_| r.rect()).collect();
                    Wire::Fill {
                        surface,
                        bgra,
                        rects,
                    }
                }
                op::COPY => Wire::Copy {
                    surface,
                    source: r.u16(),
                    rect: r.rect(),
                    points: points(&mut r),
                },
                op::TO_CACHE => Wire::ToCache {
                    surface,
                    slot: r.u16(),
                    rect: r.rect(),
                },
                op::FROM_CACHE => Wire::FromCache {
                    surface,
                    slot: r.u16(),
                    points: points(&mut r),
                },
                op::EVICT => Wire::Evict(r.u16()),
                op::END_FRAME => Wire::EndFrame(r.u32()),
                other => Wire::Other(other),
            },
            frames::KIND_DROPPED => Wire::Dropped(r.u32()),
            other => return Wire::Other(other),
        };
        assert!(
            r.rest().is_empty() || kind == frames::KIND_AVC420,
            "{wire:?}: trailing bytes"
        );
        wire
    }

    /// Server PDUs as one graphics channel message (ZGFX, uncompressed).
    fn payload(pdus: &[GfxPdu]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for pdu in pdus {
            bytes.extend(ironrdp_pdu::encode_vec(pdu).unwrap());
        }
        ironrdp_graphics::zgfx::wrap_uncompressed(&bytes)
    }

    fn pdus_of(messages: &[ironrdp_dvc::DvcMessage]) -> Vec<GfxPdu> {
        messages
            .iter()
            .map(|message| {
                let bytes = ironrdp_pdu::encode_vec(message.as_ref()).unwrap();
                ironrdp_pdu::decode::<GfxPdu>(&bytes).unwrap()
            })
            .collect()
    }

    fn confirm_v81() -> GfxPdu {
        GfxPdu::CapabilitiesConfirm(CapabilitiesConfirmPdu::from_typed(&CapabilitySet::V8_1 {
            flags: CapabilitiesV81Flags::AVC420_ENABLED | CapabilitiesV81Flags::SMALL_CACHE,
        }))
    }

    fn reset(width: u32, height: u32) -> GfxPdu {
        GfxPdu::ResetGraphics(ResetGraphicsPdu {
            width,
            height,
            monitors: vec![],
        })
    }

    fn create(surface_id: u16, width: u16, height: u16) -> GfxPdu {
        GfxPdu::CreateSurface(CreateSurfacePdu {
            surface_id,
            width,
            height,
            pixel_format: PixelFormat::XRgb,
        })
    }

    fn start(frame_id: u32) -> GfxPdu {
        GfxPdu::StartFrame(StartFramePdu {
            timestamp: Timestamp {
                milliseconds: 0,
                seconds: 0,
                minutes: 0,
                hours: 0,
            },
            frame_id,
        })
    }

    fn end(frame_id: u32) -> GfxPdu {
        GfxPdu::EndFrame(EndFramePdu { frame_id })
    }

    fn wire1(
        surface_id: u16,
        codec_id: Codec1Type,
        dest: ExclusiveRectangle,
        data: Vec<u8>,
    ) -> GfxPdu {
        GfxPdu::WireToSurface1(WireToSurface1Pdu {
            surface_id,
            codec_id,
            pixel_format: PixelFormat::XRgb,
            destination_rectangle: dest,
            bitmap_data: data,
        })
    }

    fn avc420(regions: &[Avc420Region], h264: &[u8]) -> Vec<u8> {
        encode_avc420_bitmap_stream(regions, h264)
    }

    /// A processor past capabilities, with the output and surface 1 (`width` × `height`) mapped
    /// at the origin, and what that sent.
    fn ready(width: u16, height: u16) -> (PathA, Recorder) {
        let mut path = PathA::new();
        let sink = Recorder::default();
        let _ = path.start();
        path.process(
            &payload(&[
                confirm_v81(),
                reset(u32::from(width), u32::from(height)),
                create(1, width, height),
                GfxPdu::MapSurfaceToOutput(MapSurfaceToOutputPdu {
                    surface_id: 1,
                    output_origin_x: 0,
                    output_origin_y: 0,
                }),
            ]),
            &sink,
            1,
        )
        .unwrap();
        sink.take();
        (path, sink)
    }

    fn wires(sink: &Recorder) -> Vec<Wire> {
        sink.take().iter().map(|message| read(message)).collect()
    }

    /// The stage a failure ends the session with (`pathA`: the tab connects again on Path B).
    fn stage(kind: Option<GraphicsFailure>) -> String {
        match kind.map(GraphicsFailure::error) {
            Some(RdpError::Protocol { stage }) => stage,
            other => panic!("not a protocol error: {other:?}"),
        }
    }

    fn to_cache(surface_id: u16, cache_slot: u16, source_rectangle: ExclusiveRectangle) -> GfxPdu {
        GfxPdu::SurfaceToCache(SurfaceToCachePdu {
            surface_id,
            cache_key: u64::from(cache_slot),
            cache_slot,
            source_rectangle,
        })
    }

    fn from_cache(cache_slot: u16, surface_id: u16, points: &[(u16, u16)]) -> GfxPdu {
        GfxPdu::CacheToSurface(CacheToSurfacePdu {
            cache_slot,
            surface_id,
            destination_points: points.iter().map(|&(x, y)| GfxPoint { x, y }).collect(),
        })
    }

    // ---- the path decision (§8.1)

    /// §8.1: Path A exactly when the tab's WebCodecs decodes H.264; otherwise (and by default,
    /// until slice 11's decoder exists) Path B.
    #[test]
    fn the_path_follows_the_tabs_webcodecs_report() {
        assert_eq!(graphics::video_path(true), VideoPath::A);
        assert_eq!(graphics::video_path(false), VideoPath::B);
        let request = |extra: serde_json::Value| {
            let mut json = serde_json::json!({
                "id": "tab",
                "target": { "host": "example.test", "port": 3389 },
            });
            json.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            serde_json::from_value::<crate::rdp::session::RdpConnectRequest>(json).unwrap()
        };
        assert!(
            !request(serde_json::json!({})).web_codecs_h264,
            "absent: Path B"
        );
        assert!(!request(serde_json::json!({ "webCodecsH264": false })).web_codecs_h264);
        assert!(request(serde_json::json!({ "webCodecsH264": true })).web_codecs_h264);
    }

    /// R7: Path A advertises V8.1 with AVC420 (and V8 as the fallback without AVC), never a set
    /// that implies AVC444 (every V10 without `AVC_DISABLED`).
    #[test]
    fn path_a_advertises_v8_1_with_avc420_only() {
        let mut path = PathA::new();
        let pdus = pdus_of(&path.start());
        let [GfxPdu::CapabilitiesAdvertise(advertise)] = pdus.as_slice() else {
            panic!("{pdus:?}");
        };
        let sets: Vec<CapabilitySet> = advertise
            .0
            .iter()
            .map(|raw| raw.parsed().unwrap().expect("a known version"))
            .collect();
        assert_eq!(
            sets,
            vec![
                CapabilitySet::V8_1 {
                    flags: CapabilitiesV81Flags::AVC420_ENABLED | CapabilitiesV81Flags::SMALL_CACHE,
                },
                CapabilitySet::V8 {
                    flags: CapabilitiesV8Flags::SMALL_CACHE,
                },
            ]
        );
        assert_eq!(PathA::capabilities(), sets);
    }

    /// R7/§8.1: the session's thread advertises per path: no AVC on B (L3), AVC420 on A.
    #[tokio::test]
    async fn each_path_advertises_its_own_capabilities() {
        use ironrdp_dvc::DvcProcessor as _;
        for (path, avc) in [(VideoPath::A, true), (VideoPath::B, false)] {
            let (mut forwarder, pipeline) = graphics::channel_for(path, None);
            let (tx, _frames) = mpsc::channel::<Vec<u8>>();
            struct ToChannel(Mutex<mpsc::Sender<Vec<u8>>>);
            impl FrameSink for ToChannel {
                fn send(&self, frame: Vec<u8>) {
                    let _ = self.0.lock().unwrap().send(frame);
                }
            }
            let mut replies = pipeline
                .spawn(
                    Arc::new(ToChannel(Mutex::new(tx))),
                    Clock::start(),
                    (64, 32),
                )
                .unwrap();
            forwarder.start(7).unwrap();
            let reply = tokio::time::timeout(LIMIT, replies.recv())
                .await
                .unwrap()
                .unwrap();
            let GfxReply::Send {
                channel_id,
                messages,
            } = reply
            else {
                panic!("not a reply");
            };
            assert_eq!(channel_id, 7);
            let pdus = pdus_of(&messages);
            let [GfxPdu::CapabilitiesAdvertise(advertise)] = pdus.as_slice() else {
                panic!("{pdus:?}");
            };
            let offers_avc420 = advertise.0.iter().any(|raw| {
                matches!(
                    raw.parsed().unwrap(),
                    Some(CapabilitySet::V8_1 { flags }) if flags.contains(CapabilitiesV81Flags::AVC420_ENABLED)
                )
            });
            assert_eq!(offers_avc420, avc, "{path:?}");
        }
    }

    // ---- H.264 passthrough

    /// §8.1: an AVC420 update reaches the tab as its Annex B bitstream and region rectangles,
    /// byte for byte, on its surface; nothing is decoded in Rust. The frame ends with its id and
    /// is acknowledged (P4 for this slice: at its end, as Path B).
    #[test]
    fn an_avc420_update_is_forwarded_without_decoding() {
        let (mut path, sink) = ready(1920, 1080);
        let regions = [
            Avc420Region::new(0, 0, 64, 32, 22, 100),
            Avc420Region::new(100, 200, 164, 216, 22, 100),
        ];
        let processed = path
            .process(
                &payload(&[
                    start(9),
                    wire1(
                        1,
                        Codec1Type::Avc420,
                        exclusive(0, 0, 164, 216),
                        avc420(&regions, ANNEX_B),
                    ),
                    end(9),
                ]),
                &sink,
                42,
            )
            .unwrap();
        assert_eq!(
            wires(&sink),
            vec![
                Wire::Avc {
                    surface: 1,
                    destination: rect(0, 0, 164, 216),
                    regions: vec![rect(0, 0, 64, 32), rect(100, 200, 64, 16)],
                    annex_b: ANNEX_B.to_vec(),
                },
                Wire::EndFrame(9),
            ]
        );
        let acks = pdus_of(&processed.replies);
        assert!(
            acks.is_empty(),
            "P4: the frame waits for its acknowledgement"
        );
        assert_eq!(processed.frames, vec![9]);
    }

    /// The messages carry the P1 header: the session clock's stamp.
    #[test]
    fn path_a_messages_carry_the_stamp() {
        let (mut path, sink) = ready(64, 64);
        path.process(&payload(&[start(1), end(1)]), &sink, 0x0102_0304_0506_0708)
            .unwrap();
        let messages = sink.take();
        assert_eq!(messages.len(), 1);
        assert_eq!(
            u64::from_le_bytes(messages[0][5..13].try_into().unwrap()),
            0x0102_0304_0506_0708
        );
    }

    /// MS-RDPEGFX specifies Annex B; a stream in AVC format (length-prefixed, as earlier IronRDP
    /// servers sent) is converted, so the tab's decoder always gets Annex B with no description.
    #[test]
    fn an_avc_format_stream_reaches_the_tab_as_annex_b() {
        let (mut path, sink) = ready(64, 64);
        let avc = [0, 0, 0, 3, 0x67, 0x42, 0xC0, 0, 0, 0, 2, 0x65, 0x88];
        path.process(
            &payload(&[wire1(
                1,
                Codec1Type::Avc420,
                exclusive(0, 0, 16, 16),
                avc420(&[Avc420Region::new(0, 0, 16, 16, 22, 100)], &avc),
            )]),
            &sink,
            1,
        )
        .unwrap();
        let chunks = wires(&sink);
        let [Wire::Avc { annex_b, .. }] = chunks.as_slice() else {
            panic!("one chunk: {chunks:?}");
        };
        assert_eq!(
            annex_b,
            &vec![0, 0, 0, 1, 0x67, 0x42, 0xC0, 0, 0, 0, 1, 0x65, 0x88]
        );
    }

    /// §9: regions are clipped to their surface and empty ones dropped; a chunk without regions
    /// paints its destination; a chunk whose regions all fall outside is still sent (every chunk
    /// is decoded, P3) but paints nothing.
    #[test]
    fn avc_regions_stay_inside_their_surface() {
        let (mut path, sink) = ready(100, 50);
        let chunk = |regions: &[Avc420Region]| {
            wire1(
                1,
                Codec1Type::Avc420,
                exclusive(0, 0, 100, 50),
                avc420(regions, ANNEX_B),
            )
        };
        path.process(
            &payload(&[
                chunk(&[
                    Avc420Region::new(90, 40, 120, 60, 22, 100),
                    Avc420Region::new(10, 10, 10, 20, 22, 100),
                ]),
                chunk(&[]),
                chunk(&[Avc420Region::new(100, 0, 200, 10, 22, 100)]),
            ]),
            &sink,
            1,
        )
        .unwrap();
        let regions: Vec<Vec<Rect>> = wires(&sink)
            .into_iter()
            .map(|wire| match wire {
                Wire::Avc { regions, .. } => regions,
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(
            regions,
            vec![
                vec![rect(90, 40, 10, 10)],
                vec![rect(0, 0, 100, 50)],
                vec![]
            ]
        );
    }

    /// §9, §8.1: an H.264 update the session cannot keep within its rules ends the session on
    /// `pathA` (the tab tries Path B): an unknown surface, an inverted destination, a truncated metablock, more
    /// regions than the wire allows. An empty bitstream is skipped.
    #[test]
    fn a_malformed_avc_update_ends_the_session() {
        let many: Vec<Avc420Region> = (0..=frames::MAX_AVC_REGIONS)
            .map(|_| Avc420Region::new(0, 0, 1, 1, 22, 100))
            .collect();
        let cases = [
            wire1(
                2,
                Codec1Type::Avc420,
                exclusive(0, 0, 8, 8),
                avc420(&[], ANNEX_B),
            ),
            wire1(
                1,
                Codec1Type::Avc420,
                exclusive(8, 0, 4, 8),
                avc420(&[], ANNEX_B),
            ),
            wire1(
                1,
                Codec1Type::Avc420,
                exclusive(0, 0, 8, 8),
                vec![5, 0, 0, 0, 1, 2],
            ),
            wire1(
                1,
                Codec1Type::Avc420,
                exclusive(0, 0, 8, 8),
                avc420(&many, ANNEX_B),
            ),
        ];
        for case in cases {
            let (mut path, sink) = ready(64, 64);
            let result = path.process(&payload(&[case]), &sink, 1);
            // §8.1: Path A failing at runtime ends on `pathA`, so the tab tries Path B.
            assert_eq!(stage(result.err()), "pathA");
            assert!(sink.take().is_empty(), "nothing reached the tab");
        }
        let (mut path, sink) = ready(64, 64);
        path.process(
            &payload(&[wire1(
                1,
                Codec1Type::Avc420,
                exclusive(0, 0, 8, 8),
                avc420(&[], &[]),
            )]),
            &sink,
            1,
        )
        .unwrap();
        assert!(sink.take().is_empty());
    }

    // ---- the other codecs stay on the CPU (Path B's decoders)

    /// §8.1: ClearCodec, Planar and uncompressed updates are decoded in Rust and sent as BGRA
    /// rectangles for their surface.
    #[test]
    fn other_codecs_are_decoded_in_rust() {
        let (mut path, sink) = ready(64, 64);
        // ClearCodec, residual only: 2×1 of BGR (0x10, 0x20, 0x30).
        let clear = vec![
            0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10, 0x20, 0x30, 2,
        ];
        // Planar, raw RGB: 1×2, red then green.
        let rgb = [0xFF, 0, 0, 0, 0xFF, 0];
        let mut planar = vec![0; 64];
        let written = ironrdp_graphics::rdp6::BitmapStreamEncoder::new(1, 2)
            .encode_bitmap::<ironrdp_graphics::rdp6::RgbChannels>(&rgb, &mut planar, false)
            .unwrap();
        planar.truncate(written);
        // Uncompressed XRGB: the X byte is not alpha.
        let raw = vec![1, 2, 3, 0, 4, 5, 6, 7];
        path.process(
            &payload(&[
                wire1(1, Codec1Type::ClearCodec, exclusive(4, 4, 6, 5), clear),
                wire1(1, Codec1Type::Planar, exclusive(10, 10, 11, 12), planar),
                wire1(1, Codec1Type::Uncompressed, exclusive(0, 0, 2, 1), raw),
            ]),
            &sink,
            1,
        )
        .unwrap();
        assert_eq!(
            wires(&sink),
            vec![
                Wire::Pixels {
                    surface: 1,
                    rects: vec![(
                        rect(4, 4, 2, 1),
                        vec![0x10, 0x20, 0x30, 0xFF, 0x10, 0x20, 0x30, 0xFF]
                    )],
                },
                Wire::Pixels {
                    surface: 1,
                    rects: vec![(rect(10, 10, 1, 2), vec![0, 0, 0xFF, 0xFF, 0, 0xFF, 0, 0xFF])],
                },
                Wire::Pixels {
                    surface: 1,
                    rects: vec![(rect(0, 0, 2, 1), vec![1, 2, 3, 0xFF, 4, 5, 6, 0xFF])],
                },
            ]
        );
    }

    /// §9: a decoded update outside its surface is dropped before it is decoded (a hostile size
    /// never allocates), and an update to an unknown surface ends the session on `pathA` (§8.1).
    #[test]
    fn decoded_updates_stay_inside_their_surface() {
        let (mut path, sink) = ready(64, 64);
        path.process(
            &payload(&[wire1(
                1,
                Codec1Type::Uncompressed,
                exclusive(60, 60, 0xFFFF, 0xFFFF),
                vec![0; 16],
            )]),
            &sink,
            1,
        )
        .unwrap();
        assert!(sink.take().is_empty());
        let unknown = path.process(
            &payload(&[GfxPdu::WireToSurface2(WireToSurface2Pdu {
                surface_id: 9,
                codec_id: Codec2Type::RemoteFxProgressive,
                codec_context_id: 1,
                pixel_format: PixelFormat::XRgb,
                bitmap_data: vec![1, 2, 3],
            })]),
            &sink,
            1,
        );
        let unknown = unknown.err();
        assert_eq!(unknown, Some(GraphicsFailure::PathAUnknownSurface));
        assert_eq!(stage(unknown), "pathA");
    }

    /// A Progressive update the decoder cannot read is dropped, as Path B does; the session goes
    /// on.
    #[test]
    fn an_unreadable_progressive_update_is_dropped() {
        let (mut path, sink) = ready(64, 64);
        let result = path.process(
            &payload(&[GfxPdu::WireToSurface2(WireToSurface2Pdu {
                surface_id: 1,
                codec_id: Codec2Type::RemoteFxProgressive,
                codec_context_id: 1,
                pixel_format: PixelFormat::XRgb,
                bitmap_data: vec![1, 2, 3],
            })]),
            &sink,
            1,
        );
        assert!(result.is_ok());
        assert!(sink.take().is_empty());
    }

    // ---- surfaces, cache and frames: the tab composites (§8.1, slice 11)

    /// The output, surfaces and their placement reach the tab as operations; a ResetGraphics
    /// also tells the session its new size (R8).
    #[test]
    fn surfaces_reach_the_tab() {
        let mut path = PathA::new();
        let sink = Recorder::default();
        let _ = path.start();
        let processed = path
            .process(
                &payload(&[
                    confirm_v81(),
                    reset(1024, 768),
                    create(3, 300, 200),
                    GfxPdu::MapSurfaceToOutput(MapSurfaceToOutputPdu {
                        surface_id: 3,
                        output_origin_x: 10,
                        output_origin_y: 20,
                    }),
                    GfxPdu::DeleteSurface(DeleteSurfacePdu { surface_id: 3 }),
                ]),
                &sink,
                1,
            )
            .unwrap();
        assert_eq!(processed.resized, Some((1024, 768)));
        assert_eq!(
            wires(&sink),
            vec![
                Wire::Reset(1024, 768),
                Wire::Create(3, 300, 200),
                Wire::Map(3, Point { x: 10, y: 20 }),
                Wire::Delete(3),
            ]
        );
        assert!(matches!(
            path.negotiated(),
            Some(CapabilitySet::V8_1 { .. })
        ));
    }

    /// Fills, copies and the bitmap cache reach the tab as operations, each kept inside its
    /// surface (§9): what falls outside, an unknown surface or slot is dropped.
    #[test]
    fn surface_and_cache_operations_reach_the_tab() {
        let (mut path, sink) = ready(100, 100);
        let point = |x, y| GfxPoint { x, y };
        path.process(
            &payload(&[
                create(2, 50, 50),
                GfxPdu::SolidFill(SolidFillPdu {
                    surface_id: 1,
                    fill_pixel: Color {
                        b: 1,
                        g: 2,
                        r: 3,
                        xa: 0,
                    },
                    rectangles: vec![
                        exclusive(0, 0, 10, 10),
                        exclusive(95, 95, 120, 120),
                        exclusive(5, 5, 5, 9),
                    ],
                }),
                GfxPdu::SurfaceToSurface(SurfaceToSurfacePdu {
                    source_surface_id: 1,
                    destination_surface_id: 2,
                    source_rectangle: exclusive(0, 0, 20, 20),
                    destination_points: vec![point(0, 0), point(40, 40), point(30, 30)],
                }),
                GfxPdu::SurfaceToCache(SurfaceToCachePdu {
                    surface_id: 1,
                    cache_key: 7,
                    cache_slot: 5,
                    source_rectangle: exclusive(0, 0, 16, 16),
                }),
                GfxPdu::CacheToSurface(CacheToSurfacePdu {
                    cache_slot: 5,
                    surface_id: 2,
                    destination_points: vec![point(34, 34), point(35, 35)],
                }),
                GfxPdu::EvictCacheEntry(EvictCacheEntryPdu { cache_slot: 5 }),
                // Dropped: an unknown surface, slot 0, a slot past the small cache, an empty slot.
                GfxPdu::SolidFill(SolidFillPdu {
                    surface_id: 8,
                    fill_pixel: Color {
                        b: 0,
                        g: 0,
                        r: 0,
                        xa: 0,
                    },
                    rectangles: vec![exclusive(0, 0, 1, 1)],
                }),
                GfxPdu::SurfaceToCache(SurfaceToCachePdu {
                    surface_id: 1,
                    cache_key: 1,
                    cache_slot: 0,
                    source_rectangle: exclusive(0, 0, 1, 1),
                }),
                GfxPdu::SurfaceToCache(SurfaceToCachePdu {
                    surface_id: 1,
                    cache_key: 1,
                    cache_slot: 4097,
                    source_rectangle: exclusive(0, 0, 1, 1),
                }),
                GfxPdu::CacheToSurface(CacheToSurfacePdu {
                    cache_slot: 6,
                    surface_id: 1,
                    destination_points: vec![point(0, 0)],
                }),
                GfxPdu::EvictCacheEntry(EvictCacheEntryPdu { cache_slot: 6 }),
            ]),
            &sink,
            1,
        )
        .unwrap();
        assert_eq!(
            wires(&sink),
            vec![
                Wire::Create(2, 50, 50),
                Wire::Fill {
                    surface: 1,
                    bgra: [1, 2, 3, 0xFF],
                    rects: vec![rect(0, 0, 10, 10), rect(95, 95, 5, 5)],
                },
                Wire::Copy {
                    surface: 2,
                    source: 1,
                    rect: rect(0, 0, 20, 20),
                    points: vec![Point { x: 0, y: 0 }, Point { x: 30, y: 30 }],
                },
                Wire::ToCache {
                    surface: 1,
                    slot: 5,
                    rect: rect(0, 0, 16, 16),
                },
                Wire::FromCache {
                    surface: 2,
                    slot: 5,
                    points: vec![Point { x: 34, y: 34 }],
                },
                Wire::Evict(5),
            ]
        );
    }

    /// A1 (slice 12): the backend keeps the cache slots 1..=4096 (`path_a.rs`: `slot == 0 ||
    /// slot > SMALL_CACHE_SLOTS` is dropped), which is the range the tab takes too. Slot 0 and
    /// 4097 reach neither; 4096 does.
    #[test]
    fn the_cache_slots_are_one_to_4096_on_both_sides() {
        let (mut path, sink) = ready(64, 64);
        let to_cache = |slot: u16| {
            GfxPdu::SurfaceToCache(SurfaceToCachePdu {
                surface_id: 1,
                cache_key: 1,
                cache_slot: slot,
                source_rectangle: exclusive(0, 0, 8, 8),
            })
        };
        path.process(
            &payload(&[to_cache(0), to_cache(1), to_cache(4096), to_cache(4097)]),
            &sink,
            1,
        )
        .unwrap();
        let slots: Vec<u16> = wires(&sink)
            .into_iter()
            .filter_map(|wire| match wire {
                Wire::ToCache { slot, .. } => Some(slot),
                _ => None,
            })
            .collect();
        assert_eq!(slots, vec![1, 4096]);
    }

    /// §9: the cache the tab holds is bounded by the negotiated cache (16 MiB with the small
    /// cache): a tile that would pass it is not stored, and a replaced tile gives its bytes back.
    #[test]
    fn the_tabs_cache_is_bounded() {
        let (mut path, sink) = ready(1024, 1024);
        let to_cache = |slot: u16| {
            GfxPdu::SurfaceToCache(SurfaceToCachePdu {
                surface_id: 1,
                cache_key: 1,
                cache_slot: slot,
                source_rectangle: exclusive(0, 0, 1024, 1024),
            })
        };
        // 4 MiB each: four fit in 16 MiB, the fifth does not, a replacement does.
        path.process(
            &payload(&[
                to_cache(1),
                to_cache(2),
                to_cache(3),
                to_cache(4),
                to_cache(5),
                to_cache(4),
            ]),
            &sink,
            1,
        )
        .unwrap();
        let slots: Vec<u16> = wires(&sink)
            .into_iter()
            .map(|wire| match wire {
                Wire::ToCache { slot, .. } => slot,
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(slots, vec![1, 2, 3, 4, 4]);
    }

    /// §9: surfaces over 8192 pixels a side, or over 256 MiB together, and an output over 8192
    /// end the session with the graphics error.
    #[test]
    fn surface_limits_end_the_session() {
        let fails = |pdus: Vec<GfxPdu>, kind: GraphicsFailure| {
            let (mut path, sink) = ready(64, 64);
            assert_eq!(path.process(&payload(&pdus), &sink, 1).err(), Some(kind));
        };
        fails(vec![create(2, 8193, 10)], GraphicsFailure::Surface);
        fails(
            vec![create(2, 8192, 8192), create(3, 8192, 8192)],
            GraphicsFailure::Surface,
        );
        fails(vec![reset(8193, 100)], GraphicsFailure::Output);
        fails(vec![reset(0, 100)], GraphicsFailure::Output);
        // A surface re-created with the same id gives its bytes back first: three 256 MiB
        // surfaces in turn (with the 64×64 one replaced) stay within the budget.
        let (mut path, sink) = ready(64, 64);
        let again: Vec<GfxPdu> = (0..3).map(|_| create(1, 8192, 8192)).collect();
        assert!(path.process(&payload(&again), &sink, 1).is_ok());
    }

    /// Frames are closed for the tab and wait for its acknowledgement: nothing acknowledges at
    /// the frame's end (P4, slice 12).
    #[test]
    fn every_frame_is_closed_for_the_tab_and_waits_for_its_acknowledgement() {
        let (mut path, sink) = ready(64, 64);
        let processed = path
            .process(&payload(&[start(1), end(1), start(2), end(2)]), &sink, 1)
            .unwrap();
        assert_eq!(processed.frames, vec![1, 2]);
        assert!(
            processed.replies.is_empty(),
            "P4: the tab paces the acknowledgements, not the frame end"
        );
        assert_eq!(wires(&sink), vec![Wire::EndFrame(1), Wire::EndFrame(2)]);
    }

    /// ZGFX-compressed messages are read as the server sends them (the history spans messages).
    #[test]
    fn compressed_messages_are_read() {
        use ironrdp_graphics::zgfx::{CompressionMode, Compressor, compress_and_wrap_egfx};
        let (mut path, sink) = ready(64, 64);
        let mut compressor = Compressor::new();
        let bytes = ironrdp_pdu::encode_vec(&wire1(
            1,
            Codec1Type::Avc420,
            exclusive(0, 0, 16, 16),
            avc420(&[Avc420Region::new(0, 0, 16, 16, 22, 100)], ANNEX_B),
        ))
        .unwrap();
        for _ in 0..2 {
            let message =
                compress_and_wrap_egfx(&bytes, &mut compressor, CompressionMode::Always).unwrap();
            path.process(&message, &sink, 1).unwrap();
        }
        let chunks = wires(&sink);
        assert_eq!(chunks.len(), 2);
        assert!(
            chunks
                .iter()
                .all(|wire| matches!(wire, Wire::Avc { annex_b, .. } if annex_b == ANNEX_B))
        );
    }

    // ---- fallback (§8.1)

    /// §8.1 "Path A fails at runtime": what Path A cannot hand to the tab (AVC444, which V8.1
    /// never allows, RemoteFX, the Alpha codec, a scaled output) ends the session with the
    /// `pathA` error, on which the tab connects again on Path B.
    #[test]
    fn what_path_a_cannot_forward_falls_back_to_path_b() {
        let cases = [
            wire1(1, Codec1Type::Avc444, exclusive(0, 0, 8, 8), vec![0; 16]),
            wire1(1, Codec1Type::Avc444v2, exclusive(0, 0, 8, 8), vec![0; 16]),
            wire1(1, Codec1Type::RemoteFx, exclusive(0, 0, 8, 8), vec![0; 16]),
            wire1(1, Codec1Type::Alpha, exclusive(0, 0, 8, 8), vec![0; 16]),
            GfxPdu::MapSurfaceToScaledOutput(ironrdp_egfx::pdu::MapSurfaceToScaledOutputPdu {
                surface_id: 1,
                output_origin_x: 0,
                output_origin_y: 0,
                target_width: 32,
                target_height: 32,
            }),
        ];
        for case in cases {
            let (mut path, sink) = ready(64, 64);
            let result = path.process(&payload(&[case]), &sink, 1);
            assert_eq!(result.err(), Some(GraphicsFailure::PathA));
            assert!(sink.take().is_empty());
        }
        assert!(matches!(
            GraphicsFailure::PathA.error(),
            RdpError::Protocol { stage } if stage == "pathA"
        ));
        assert!(matches!(
            GraphicsFailure::Decoder.error(),
            RdpError::Protocol { stage } if stage == "graphics"
        ));
        // Logged by kind only: no bitstream byte, no address.
        assert_eq!(
            GraphicsFailure::PathA.log_line(),
            "rdp: graphics failed (not supported on path A)"
        );
    }

    /// A message that is not ZGFX, or whose PDUs do not decode, ends the session on `pathA`
    /// (§8.1: Path B's decoder is tried instead).
    #[test]
    fn a_malformed_message_ends_the_session() {
        for bad in [
            vec![0xE0, 1, 2, 3],
            ironrdp_graphics::zgfx::wrap_uncompressed(&[1, 2, 3]),
        ] {
            let (mut path, sink) = ready(64, 64);
            let result = path.process(&bad, &sink, 1);
            let result = result.err();
            assert_eq!(result, Some(GraphicsFailure::PathADecoder));
            assert_eq!(stage(result), "pathA");
        }
    }

    /// Path A on its thread: the session gets the processor's acknowledgements and the output's
    /// new size, and a failure ends it with its error.
    #[tokio::test]
    async fn path_a_runs_on_the_graphics_thread() {
        use ironrdp_dvc::DvcProcessor as _;
        let (mut forwarder, pipeline) = graphics::channel_for(VideoPath::A, None);
        let sink = Arc::new(Recorder::default());
        let mut replies = pipeline
            .spawn(sink.clone(), Clock::start(), (64, 32))
            .unwrap();
        forwarder.start(4).unwrap();
        forwarder
            .process(
                4,
                &payload(&[
                    confirm_v81(),
                    reset(640, 480),
                    create(1, 64, 64),
                    start(1),
                    end(1),
                ]),
            )
            .unwrap();
        forwarder
            .process(
                4,
                &payload(&[wire1(1, Codec1Type::Avc444, exclusive(0, 0, 8, 8), vec![])]),
            )
            .unwrap();
        let mut seen = Vec::new();
        let mut frames = Vec::new();
        loop {
            match tokio::time::timeout(LIMIT, replies.recv()).await.unwrap() {
                Some(GfxReply::Send { messages, .. }) => {
                    seen.extend(pdus_of(&messages).into_iter().map(|pdu| format!("{pdu:?}")));
                }
                Some(GfxReply::Frames { frames: ended, .. }) => frames.extend(ended),
                Some(GfxReply::Resized { width, height }) => seen.push(format!("{width}x{height}")),
                Some(GfxReply::Failed(error)) => {
                    assert!(matches!(error, RdpError::Protocol { stage } if stage == "pathA"));
                    break;
                }
                None => panic!("the thread ended without the failure"),
            }
        }
        assert!(
            seen.iter()
                .any(|line| line.starts_with("CapabilitiesAdvertise")),
            "{seen:?}"
        );
        assert!(seen.contains(&"640x480".to_string()), "{seen:?}");
        assert_eq!(
            frames,
            vec![1],
            "the frame waits for the tab's acknowledgement"
        );
        assert!(
            !seen.iter().any(|line| line.starts_with("FrameAcknowledge")),
            "P4: nothing is acknowledged at its end: {seen:?}"
        );
        let frames: Vec<Wire> = sink.take().iter().map(|message| read(message)).collect();
        assert_eq!(
            frames,
            vec![
                Wire::Reset(640, 480),
                Wire::Create(1, 64, 64),
                Wire::EndFrame(1)
            ]
        );
    }

    /// PRD §8.1/§9: the router never panics, whatever arrives: random bytes, random PDUs'
    /// bytes, and valid messages with bytes changed (a deterministic stand-in for `cargo-fuzz`).
    #[test]
    fn the_router_survives_random_input() {
        let mut seed: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut next = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let valid = payload(&[
            start(1),
            wire1(
                1,
                Codec1Type::Avc420,
                exclusive(0, 0, 16, 16),
                avc420(&[Avc420Region::new(0, 0, 16, 16, 22, 100)], ANNEX_B),
            ),
            wire1(
                1,
                Codec1Type::Uncompressed,
                exclusive(0, 0, 2, 1),
                vec![0; 8],
            ),
            GfxPdu::SolidFill(SolidFillPdu {
                surface_id: 1,
                fill_pixel: Color {
                    b: 0,
                    g: 0,
                    r: 0,
                    xa: 0,
                },
                rectangles: vec![exclusive(0, 0, 4, 4)],
            }),
            GfxPdu::SurfaceToCache(SurfaceToCachePdu {
                surface_id: 1,
                cache_key: 1,
                cache_slot: 1,
                source_rectangle: exclusive(0, 0, 4, 4),
            }),
            create(2, 32, 32),
            end(1),
        ]);
        for round in 0..3000 {
            let (mut path, sink) = ready(64, 64);
            let input = match round % 3 {
                0 => (0..next() % 256).map(|_| next() as u8).collect(),
                1 => {
                    let raw: Vec<u8> = (0..next() % 256).map(|_| next() as u8).collect();
                    ironrdp_graphics::zgfx::wrap_uncompressed(&raw)
                }
                _ => {
                    let mut changed = valid.clone();
                    for _ in 0..1 + next() % 4 {
                        let at = (next() as usize) % changed.len();
                        changed[at] = next() as u8;
                    }
                    changed
                }
            };
            let _ = path.process(&input, &sink, 1);
            for message in sink.take() {
                assert!(message.len() >= frames::HEADER_LEN);
            }
        }
    }

    // ---- the wire's bounds

    /// The H.264 message refuses what it cannot carry within its bounds.
    #[test]
    fn the_avc_message_is_bounded() {
        let one = [rect(0, 0, 1, 1)];
        assert!(
            frames::avc420_message(1, 1, rect(0, 0, 1, 1), &one, &[]).is_none(),
            "no bytes"
        );
        let big = vec![0u8; frames::MAX_AVC_BYTES + 1];
        assert!(frames::avc420_message(1, 1, rect(0, 0, 1, 1), &one, &big).is_none());
        let at_limit = vec![0u8; frames::MAX_AVC_BYTES];
        assert!(frames::avc420_message(1, 1, rect(0, 0, 1, 1), &one, &at_limit).is_some());
        let many = vec![rect(0, 0, 1, 1); frames::MAX_AVC_REGIONS + 1];
        assert!(frames::avc420_message(1, 1, rect(0, 0, 1, 1), &many, &[1]).is_none());
        let most = vec![rect(0, 0, 1, 1); frames::MAX_AVC_REGIONS];
        let message = frames::avc420_message(1, 1, rect(0, 0, 1, 1), &most, &[1]).unwrap();
        assert_eq!(
            message.len(),
            frames::HEADER_LEN + 8 + 2 + 8 * frames::MAX_AVC_REGIONS + 4 + 1
        );
        assert!(frames::avc420_message(1, 1, rect(0, 0, 0, 1), &one, &[1]).is_none());
        assert!(
            frames::avc420_message(1, 1, rect(0, 0, 1, 1), &[rect(0, 0, 1, 0)], &[1]).is_none()
        );
        assert!(
            frames::avc420_message(1, 1, rect(0, 0, 1, 1), &[], &[1]).is_some(),
            "no region: decoded, nothing painted"
        );
    }

    /// Operations without anything to do are not sent, and every count fits its field.
    #[test]
    fn surface_operations_are_bounded() {
        let p = Point { x: 0, y: 0 };
        assert!(frames::fill_message(1, 1, [0; 3], &[]).is_none());
        assert!(frames::fill_message(1, 1, [0; 3], &[rect(0, 0, 0, 1)]).is_none());
        assert!(frames::fill_message(1, 1, [0; 3], &vec![rect(0, 0, 1, 1); 65_536]).is_none());
        assert!(frames::fill_message(1, 1, [0; 3], &vec![rect(0, 0, 1, 1); 65_535]).is_some());
        assert!(frames::copy_message(1, 1, 2, rect(0, 0, 1, 1), &[]).is_none());
        assert!(frames::copy_message(1, 1, 2, rect(0, 0, 0, 1), &[p]).is_none());
        assert!(frames::copy_message(1, 1, 2, rect(0, 0, 1, 1), &vec![p; 65_536]).is_none());
        assert!(frames::from_cache_message(1, 1, 3, &[]).is_none());
        assert!(frames::to_cache_message(1, 1, 3, rect(0, 0, 1, 0)).is_none());
    }

    /// When the tab falls behind, the queue keeps every operation later ones depend on (the
    /// output, surfaces, placement, evictions, frame ends) and drops paint messages. On Path A a
    /// cache store still waiting for a slot the tab holds becomes an eviction of it (it may have
    /// read pixels the tab never got), the tab is told how many paint messages were dropped, and
    /// the whole picture is asked for at once, before the tab caught up (P1).
    #[test]
    fn a_full_queue_keeps_the_state_the_tab_needs() {
        let keep = [
            frames::reset_message(1, 64, 64),
            frames::create_message(1, 1, 64, 64),
            frames::delete_message(1, 2),
            frames::map_message(1, 1, Point { x: 0, y: 0 }),
            frames::to_cache_message(1, 1, 3, rect(0, 0, 8, 8)).unwrap(),
            frames::evict_message(1, 4),
            frames::end_frame_message(1, 7),
            frames::size_message(1, 64, 64),
        ];
        let paint = [
            frames::avc420_message(1, 1, rect(0, 0, 8, 8), &[rect(0, 0, 8, 8)], ANNEX_B).unwrap(),
            frames::fill_message(1, 1, [0; 3], &[rect(0, 0, 8, 8)]).unwrap(),
            frames::copy_message(1, 1, 1, rect(0, 0, 8, 8), &[Point { x: 8, y: 8 }]).unwrap(),
            frames::from_cache_message(1, 1, 3, &[Point { x: 8, y: 8 }]).unwrap(),
        ];
        assert!(keep.iter().all(|message| frames::keeps(message)));
        assert!(paint.iter().all(|message| !frames::keeps(message)));
        assert!(frames::keeps(&frames::dropped_message(1, 1)));
        // Everything sent below fits; the next message does not.
        let budget: usize = keep
            .iter()
            .chain(paint.iter().cycle().take(keep.len()))
            .map(Vec::len)
            .sum();
        let queue = FrameQueue::new(budget);
        // The tab already holds slots 3 and 4, so a later store or eviction may name them.
        queue.send(frames::to_cache_message(1, 1, 3, rect(0, 0, 8, 8)).unwrap());
        queue.send(frames::to_cache_message(1, 1, 4, rect(0, 0, 8, 8)).unwrap());
        assert_eq!(drain(&queue).len(), 2);
        for (state, painted) in keep.iter().zip(paint.iter().cycle()) {
            queue.send(state.clone());
            queue.send(painted.clone());
        }
        // Past the budget: the 8 paints waiting and this one are dropped.
        let big = vec![0x88; budget];
        queue.send(frames::avc420_message(2, 1, rect(0, 0, 8, 8), &[], &big).unwrap());
        assert_eq!(queue.try_next(), Some(Next::Resync), "asked for at once");
        let mut kept = Vec::new();
        while let Some(next) = queue.try_next() {
            match next {
                Next::Frame(frame) => kept.push(frame),
                other => panic!("{other:?}"),
            }
        }
        let mut expected = keep.to_vec();
        expected[4] = frames::evict_message(1, 3);
        expected.push(frames::dropped_message(2, 9));
        assert_eq!(kept, expected);
        assert_eq!(queue.take_evicted(), vec![3], "the sender forgets the slot");
        assert!(!queue.gave_up());
    }

    /// An Annex B picture that is not an IDR (NAL type 1), `len` bytes long.
    fn p_frame(len: usize) -> Vec<u8> {
        let mut bytes = vec![0, 0, 0, 1, 0x41, 0x9A];
        bytes.resize(len.max(bytes.len()), 0xAA);
        bytes
    }

    fn avc_update(h264: &[u8]) -> GfxPdu {
        wire1(
            1,
            Codec1Type::Avc420,
            exclusive(0, 0, 16, 16),
            avc420(&[Avc420Region::new(0, 0, 16, 16, 22, 100)], h264),
        )
    }

    /// The messages waiting in `queue`, as the tab would read them (a resync is the session's).
    fn drain(queue: &FrameQueue) -> Vec<Wire> {
        let mut out = Vec::new();
        while let Some(next) = queue.try_next() {
            match next {
                Next::Frame(frame) => out.push(read(&frame)),
                Next::Resync | Next::Stalled | Next::Ack(_) => {}
                Next::Closed => break,
            }
        }
        out
    }

    /// The messages the queue hands the tab, as bytes, in order: what its writer would send.
    fn drain_frames(queue: &FrameQueue) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        while let Some(next) = queue.try_next() {
            match next {
                Next::Frame(frame) => out.push(frame),
                Next::Resync | Next::Stalled | Next::Ack(_) => {}
                Next::Closed => break,
            }
        }
        out
    }

    /// §9: whatever capability set the server confirms, the tab's cache stays within the small
    /// cache (4,096 slots, 16 MiB); a set Path A did not advertise (no small cache, V10) ends the
    /// session on `pathA` at once, so the tab connects again on Path B.
    #[test]
    fn the_cache_stays_small_whatever_the_server_confirms() {
        let confirms = [
            (
                CapabilitySet::V8 {
                    flags: CapabilitiesV8Flags::empty(),
                },
                false,
            ),
            (
                CapabilitySet::V8_1 {
                    flags: CapabilitiesV81Flags::AVC420_ENABLED,
                },
                false,
            ),
            (
                CapabilitySet::V10 {
                    flags: CapabilitiesV10Flags::empty(),
                },
                false,
            ),
            (
                CapabilitySet::V8 {
                    flags: CapabilitiesV8Flags::SMALL_CACHE,
                },
                true,
            ),
            (
                CapabilitySet::V8_1 {
                    flags: CapabilitiesV81Flags::AVC420_ENABLED | CapabilitiesV81Flags::SMALL_CACHE,
                },
                true,
            ),
        ];
        for (set, advertised) in confirms {
            let mut path = PathA::new();
            let sink = Recorder::default();
            let _ = path.start();
            let confirm = GfxPdu::CapabilitiesConfirm(CapabilitiesConfirmPdu::from_typed(&set));
            let confirmed = path.process(
                &payload(&[confirm, reset(1024, 768), create(1, 1024, 768)]),
                &sink,
                1,
            );
            if let Err(kind) = confirmed {
                assert_eq!(kind, GraphicsFailure::PathA, "{set:?}");
                assert!(!advertised, "{set:?} was advertised");
                assert!(sink.take().is_empty(), "nothing reached the tab");
                continue;
            }
            sink.take();
            // 6,000 tiles of 64×64 (16 KiB each): 1,024 fill 16 MiB.
            let slots: Vec<u16> = (1..=6000).collect();
            for batch in slots.chunks(500) {
                let pdus: Vec<GfxPdu> = batch
                    .iter()
                    .map(|slot| to_cache(1, *slot, exclusive(0, 0, 64, 64)))
                    .collect();
                path.process(&payload(&pdus), &sink, 1).unwrap();
            }
            let stored: Vec<u16> = wires(&sink)
                .into_iter()
                .map(|wire| match wire {
                    Wire::ToCache { slot, .. } => slot,
                    other => panic!("{other:?}"),
                })
                .collect();
            assert!(stored.len() <= 1024, "{set:?}: {} tiles", stored.len());
            assert!(stored.iter().all(|slot| *slot <= 4096), "{set:?}");
            assert!(
                advertised,
                "{set:?} was not advertised but kept the session"
            );
        }
    }

    /// §9: a cache store refused for the cache's budget still replaces the slot on the server,
    /// so the old tile is evicted on the tab and forgotten: a later paste from it sends nothing.
    #[test]
    fn a_refused_cache_replacement_empties_the_slot() {
        let (mut path, sink) = ready(1024, 1024);
        // 1 + 4 + 4 + 4 + 3 MiB: the cache is full.
        path.process(
            &payload(&[
                to_cache(1, 1, exclusive(0, 0, 512, 512)),
                to_cache(1, 2, exclusive(0, 0, 1024, 1024)),
                to_cache(1, 3, exclusive(0, 0, 1024, 1024)),
                to_cache(1, 4, exclusive(0, 0, 1024, 1024)),
                to_cache(1, 5, exclusive(0, 0, 1024, 768)),
            ]),
            &sink,
            1,
        )
        .unwrap();
        assert_eq!(wires(&sink).len(), 5);
        // Slot 1 with 4 MiB would pass 16 MiB: refused, and the old tile goes.
        path.process(
            &payload(&[
                to_cache(1, 1, exclusive(0, 0, 1024, 1024)),
                from_cache(1, 1, &[(0, 0)]),
            ]),
            &sink,
            1,
        )
        .unwrap();
        assert_eq!(wires(&sink), vec![Wire::Evict(1)]);
        // Its bytes were given back: a 1 MiB tile fits again (15 + 1 MiB).
        path.process(
            &payload(&[to_cache(1, 1, exclusive(0, 0, 512, 512))]),
            &sink,
            1,
        )
        .unwrap();
        assert!(matches!(
            wires(&sink).as_slice(),
            [Wire::ToCache { slot: 1, .. }]
        ));
    }

    /// P1: once the tab is behind, the operations kept for it stay bounded and each send costs
    /// the same however many wait: frame ends collapse into the last one, so the queue holds two
    /// messages (the newest frame end and the dropped-frames message) after any number of sends.
    #[test]
    fn kept_operations_stay_bounded() {
        let budget = 1024;
        let queue = FrameQueue::new(budget);
        let fixed = frames::HEADER_LEN + 8 + 2 + 8 + 4;
        let annex_b = vec![0xAA; 1000 - fixed];
        let avc = frames::avc420_message(1, 1, rect(0, 0, 16, 16), &[rect(0, 0, 16, 16)], &annex_b)
            .unwrap();
        assert_eq!(avc.len(), 1000);
        queue.send(avc);
        let mut most = 0;
        let mut most_messages = 0;
        for id in 0..20_000 {
            queue.send(frames::end_frame_message(1, id));
            most = most.max(queue.pending_bytes());
            most_messages = most_messages.max(queue.pending_messages());
        }
        assert!(most <= budget + transport::KEPT_CAP, "{most} bytes waited");
        assert_eq!(
            most_messages, 2,
            "the newest frame end and the dropped-frames message, never one per send"
        );
        assert!(!queue.gave_up());
        let tab = drain(&queue);
        assert!(!tab.iter().any(|wire| matches!(wire, Wire::Avc { .. })));
        assert_eq!(
            tab.iter().rfind(|wire| matches!(wire, Wire::EndFrame(_))),
            Some(&Wire::EndFrame(19_999)),
            "the last frame end reaches the tab"
        );
    }

    /// P1, P3: past the cap, the kept operations end the session on `pathA` (the tab connects
    /// again on Path B) instead of growing.
    #[test]
    fn kept_operations_past_their_cap_end_on_path_a() {
        let queue = FrameQueue::new(64);
        let (mut path, _) = ready(64, 64);
        path.process(&payload(&[avc_update(ANNEX_B)]), queue.as_ref(), 1)
            .unwrap();
        let mut ended = None;
        for _ in 0..100 {
            // Surfaces created again and again: each must reach the tab, none collapses.
            let pdus: Vec<GfxPdu> = (0..100u16).map(|i| create(2 + i % 2, 8, 8)).collect();
            if let Err(kind) = path.process(&payload(&pdus), queue.as_ref(), 1) {
                ended = Some(kind);
                break;
            }
            assert!(queue.pending_bytes() <= 64 + transport::KEPT_CAP);
        }
        assert_eq!(ended, Some(GraphicsFailure::PathABacklog));
        assert_eq!(stage(ended), "pathA");
    }

    /// P1, P3: after an overflow no H.264 chunk reaches the tab before one with an IDR (a
    /// P-frame needs the pictures that were dropped), a cache store that may have read stale
    /// pixels becomes an eviction (and later pastes from that slot are dropped), the tab is told,
    /// and the server is asked for the whole picture at once.
    #[test]
    fn after_an_overflow_no_p_frame_reaches_the_tab_before_an_idr() {
        let (mut path, _) = ready(64, 64);
        let queue = FrameQueue::new(2048);
        let (tx, mut refresh) = tokio::sync::mpsc::channel(4);
        queue.on_refresh(tx);
        let fill = GfxPdu::SolidFill(SolidFillPdu {
            surface_id: 1,
            fill_pixel: Color {
                b: 1,
                g: 2,
                r: 3,
                xa: 0,
            },
            rectangles: vec![exclusive(0, 0, 8, 8)],
        });
        path.process(
            &payload(&[start(1), avc_update(ANNEX_B), fill, end(1)]),
            queue.as_ref(),
            1,
        )
        .unwrap();
        assert!(refresh.try_recv().is_err(), "nothing dropped yet");
        path.process(
            &payload(&[start(2), avc_update(&p_frame(4096)), end(2)]),
            queue.as_ref(),
            2,
        )
        .unwrap();
        assert_eq!(
            refresh.try_recv().ok(),
            Some(Control::Resync),
            "asked at once"
        );
        path.process(
            &payload(&[
                start(3),
                to_cache(1, 7, exclusive(0, 0, 16, 16)),
                avc_update(&p_frame(16)),
                from_cache(7, 1, &[(16, 16)]),
                end(3),
                start(4),
                avc_update(ANNEX_B),
                end(4),
            ]),
            queue.as_ref(),
            3,
        )
        .unwrap();
        let tab = drain(&queue);
        let mut dropped = false;
        let mut idr = false;
        let mut evicted = Vec::new();
        for wire in &tab {
            match wire {
                Wire::Dropped(count) => {
                    assert!(*count >= 3, "IDR, fill and the large P-frame: {count}");
                    dropped = true;
                    idr = false;
                }
                Wire::Avc { annex_b, .. } => {
                    idr |= frames::annex_b_has_idr(annex_b);
                    assert!(!dropped || idr, "a P-frame before an IDR: {tab:?}");
                }
                Wire::Evict(slot) => evicted.push(*slot),
                Wire::ToCache { slot, .. } => {
                    assert!(!dropped, "slot {slot} stored from stale pixels: {tab:?}");
                }
                Wire::FromCache { slot, .. } => panic!("pasted from evicted slot {slot}"),
                _ => {}
            }
        }
        assert!(dropped, "the tab is told: {tab:?}");
        assert!(
            evicted.is_empty(),
            "slot 7 never reached the tab, so there is nothing to empty: {tab:?}"
        );
        assert!(
            queue.take_evicted().is_empty(),
            "the sender forgot it already"
        );
        assert!(
            matches!(tab.iter().rev().find(|wire| matches!(wire, Wire::Avc { .. })),
                Some(Wire::Avc { annex_b, .. }) if annex_b == ANNEX_B),
            "the IDR reaches the tab: {tab:?}"
        );
        assert!(tab.contains(&Wire::EndFrame(4)));
    }

    /// P1, R3-002: once the queue drained, a cache store reading pixels a dropped paint never
    /// delivered still becomes an eviction of a slot the tab holds, until a delivered paint
    /// covers them; others go through, and a store for a slot the tab never held is dropped
    /// without an eviction.
    #[test]
    fn a_cache_store_from_undelivered_pixels_is_an_eviction() {
        let queue = FrameQueue::new(64);
        let fill = |rect| frames::fill_message(1, 1, [1, 2, 3], &[rect]).unwrap();
        let to_cache = |slot, rect| frames::to_cache_message(1, 1, slot, rect).unwrap();
        queue.send(frames::create_message(1, 1, 64, 64));
        // The tab holds slot 5 before it falls behind.
        queue.send(to_cache(5, rect(0, 0, 8, 8)));
        assert!(matches!(
            drain(&queue)[..],
            [Wire::Create(..), Wire::ToCache { slot: 5, .. }]
        ));
        // A paint too large for what waits: dropped, so the tab lacks its pixels.
        queue.send(frames::fill_message(1, 1, [1, 2, 3], &[rect(0, 0, 8, 8); 4]).unwrap());
        queue.send(frames::create_message(1, 2, 64, 64));
        let tab = drain(&queue);
        assert!(tab.contains(&Wire::Dropped(1)), "{tab:?}");
        // A store reading the pixels the dropped fill never delivered may cache stale pixels.
        queue.send(to_cache(5, rect(4, 4, 8, 8)));
        assert_eq!(drain(&queue), vec![Wire::Evict(5)]);
        assert_eq!(queue.take_evicted(), vec![5]);
        // A slot the tab never held has nothing to empty.
        queue.send(to_cache(6, rect(0, 0, 8, 8)));
        assert!(drain(&queue).is_empty());
        assert_eq!(queue.take_evicted(), vec![6]);
        // Outside the pixels it lacks, a store goes through.
        queue.send(to_cache(7, rect(16, 16, 8, 8)));
        assert!(matches!(drain(&queue)[..], [Wire::ToCache { slot: 7, .. }]));
        // A delivered paint covering them clears them.
        queue.send(fill(rect(0, 0, 16, 16)));
        drain(&queue);
        queue.send(to_cache(8, rect(0, 0, 8, 8)));
        let after = drain(&queue);
        assert!(
            matches!(after[..], [Wire::ToCache { slot: 8, .. }]),
            "{after:?}"
        );
    }

    /// PRESERVE: Path B has no H.264 reference chain to wait for. Its queue still asks for the
    /// whole desktop once the tab caught up after an overflow, and never waits for an IDR or asks
    /// for the picture at once.
    #[test]
    fn path_b_never_waits_for_an_idr() {
        let clock = FakeClock::new();
        let queue = FrameQueue::with_clock(100, clock.clone());
        let (tx, mut refresh) = tokio::sync::mpsc::channel(4);
        queue.on_refresh(tx);
        let rects = || {
            let mut message = frames::RectsMessage::new(1, (64, 64), 8 * 8 * 4, 1);
            assert!(message.push_tight(
                rect(0, 0, 8, 8),
                &[0u8; 8 * 8 * 4],
                frames::PixelOrder::Bgra
            ));
            message.finish().unwrap()
        };
        queue.send(rects());
        queue.send(rects());
        assert_eq!(
            queue.pending_messages(),
            0,
            "the dropped frames left nothing"
        );
        assert_eq!(
            queue.try_next(),
            Some(Next::Resync),
            "path B asks when it caught up"
        );
        clock.advance(Duration::from_secs(600));
        assert_eq!(queue.try_next(), None, "path B never waits for an IDR");
        assert!(refresh.try_recv().is_err(), "nothing is asked at once");
    }

    /// A clock the test moves by hand: the IDR timeout is measured with it, so the bounded
    /// recovery is checked without ever waiting.
    struct FakeClock(Mutex<std::time::Instant>);

    impl FakeClock {
        fn new() -> Arc<Self> {
            Arc::new(Self(Mutex::new(std::time::Instant::now())))
        }

        fn advance(&self, by: Duration) {
            let mut now = self.0.lock().unwrap();
            *now += by;
        }
    }

    impl transport::Clock for FakeClock {
        fn now(&self) -> std::time::Instant {
            *self.0.lock().unwrap()
        }
    }

    /// P1, P3 (R4-stuck-awaiting-idr): a surface whose chunks were dropped must not stay stale
    /// forever. No IDR within [`transport::IDR_TIMEOUT`] asks the server for the picture once
    /// more; no IDR after a second timeout ends the session on Path A, so the tab reconnects on
    /// Path B.
    #[test]
    fn a_surface_that_never_gets_an_idr_is_recovered_then_ends_on_path_a() {
        let clock = FakeClock::new();
        let queue = FrameQueue::with_clock(64, clock.clone());
        let (tx, mut refresh) = tokio::sync::mpsc::channel(4);
        queue.on_refresh(tx);
        queue.send(frames::create_message(1, 1, 64, 64));
        // Over the budget: the IDR is dropped, so surface 1 waits for the next one.
        let idr = frames::avc420_message(1, 1, rect(0, 0, 16, 16), &[rect(0, 0, 16, 16)], ANNEX_B)
            .unwrap();
        queue.send(idr);
        assert_eq!(
            refresh.try_recv().ok(),
            Some(Control::Resync),
            "asked for at once"
        );
        drain(&queue);
        clock.advance(Duration::from_secs(1));
        assert_eq!(queue.try_next(), None, "still waiting for the IDR");
        clock.advance(Duration::from_secs(1));
        assert_eq!(
            queue.try_next(),
            Some(Next::Resync),
            "the first timeout asks for the picture once more"
        );
        assert!(refresh.try_recv().is_err(), "the writer asks, not the sink");
        assert_eq!(queue.try_next(), None, "waiting again");
        clock.advance(transport::IDR_TIMEOUT);
        assert_eq!(
            queue.try_next(),
            Some(Next::Stalled),
            "the second timeout ends the session on Path A"
        );
        assert_eq!(queue.try_next(), None, "reported once");
    }

    /// The recovery is bounded, not endless: an IDR arriving before the first timeout resumes the
    /// stream and nothing ends.
    #[test]
    fn an_idr_before_the_timeout_resumes_the_stream() {
        let clock = FakeClock::new();
        let queue = FrameQueue::with_clock(64, clock.clone());
        let (tx, mut refresh) = tokio::sync::mpsc::channel(4);
        queue.on_refresh(tx);
        queue.send(frames::create_message(1, 1, 64, 64));
        queue.send(
            frames::avc420_message(1, 1, rect(0, 0, 16, 16), &[rect(0, 0, 16, 16)], ANNEX_B)
                .unwrap(),
        );
        drain(&queue);
        clock.advance(transport::IDR_TIMEOUT);
        queue.send(
            frames::avc420_message(2, 1, rect(0, 0, 16, 16), &[rect(0, 0, 16, 16)], ANNEX_B)
                .unwrap(),
        );
        assert_eq!(
            drain(&queue),
            vec![Wire::Avc {
                surface: 1,
                destination: rect(0, 0, 16, 16),
                regions: vec![rect(0, 0, 16, 16)],
                annex_b: ANNEX_B.to_vec(),
            }],
            "the IDR reaches the tab"
        );
        clock.advance(Duration::from_secs(60));
        assert_eq!(queue.try_next(), None, "nothing waits any more");
        assert!(
            refresh.try_recv().is_ok(),
            "only the first request was made"
        );
        assert!(refresh.try_recv().is_err());
    }

    /// P1 (R4-refresh-on-every-overflow): while the request for the whole picture is outstanding
    /// (the surfaces still wait for their IDRs), every further overflow asks for nothing more.
    #[test]
    fn repeated_overflows_ask_for_one_refresh() {
        let clock = FakeClock::new();
        let queue = FrameQueue::with_clock(64, clock.clone());
        let (tx, mut refresh) = tokio::sync::mpsc::channel(8);
        queue.on_refresh(tx);
        queue.send(frames::create_message(1, 1, 64, 64));
        queue.send(frames::create_message(1, 2, 64, 64));
        // Over the budget: surface 1's IDR is dropped, so it waits for the next one.
        queue.send(
            frames::avc420_message(
                2,
                1,
                rect(0, 0, 16, 16),
                &[rect(0, 0, 16, 16)],
                &p_frame(100),
            )
            .unwrap(),
        );
        assert_eq!(refresh.try_recv().ok(), Some(Control::Resync));
        // Two more overflows while that wait is outstanding: no second request.
        queue.send(frames::fill_message(3, 2, [1, 2, 3], &[rect(0, 0, 8, 8)]).unwrap());
        queue.send(frames::fill_message(4, 2, [1, 2, 3], &[rect(0, 0, 16, 16)]).unwrap());
        queue.send(frames::fill_message(5, 2, [1, 2, 3], &[rect(0, 0, 16, 16)]).unwrap());
        assert!(
            refresh.try_recv().is_err(),
            "one request while the IDR is awaited"
        );
        // The tab caught up and an IDR arrived: the surface is whole again.
        drain(&queue);
        queue.send(
            frames::avc420_message(6, 1, rect(0, 0, 16, 16), &[rect(0, 0, 16, 16)], ANNEX_B)
                .unwrap(),
        );
        drain(&queue);
        // A later overflow is a new request.
        queue.send(frames::fill_message(7, 2, [1, 2, 3], &[rect(0, 0, 8, 8)]).unwrap());
        queue.send(frames::fill_message(8, 2, [1, 2, 3], &[rect(0, 0, 8, 8); 4]).unwrap());
        assert_eq!(
            refresh.try_recv().ok(),
            Some(Control::Resync),
            "asked again once the surface was whole"
        );
        queue.send(frames::fill_message(9, 2, [1, 2, 3], &[rect(0, 0, 8, 8); 4]).unwrap());
        assert!(refresh.try_recv().is_err(), "still one at a time");
    }

    /// R3-002: an eviction always names a slot the tab holds. A store dropped for a slot the tab
    /// never received is dropped silently (the sender forgets the slot all the same).
    #[test]
    fn a_store_for_a_slot_the_tab_never_held_is_dropped_without_an_eviction() {
        let queue = FrameQueue::new(50);
        queue.send(frames::create_message(1, 1, 64, 64));
        queue.send(frames::fill_message(1, 1, [1, 2, 3], &[rect(0, 0, 8, 8)]).unwrap());
        // Over the budget: the fill is dropped and surface 1 may lack those pixels.
        queue.send(frames::create_message(1, 2, 64, 64));
        assert!(drain(&queue).contains(&Wire::Dropped(1)), "the tab is told");
        // Slot 9 never reached the tab: nothing to empty there.
        queue.send(frames::to_cache_message(1, 1, 9, rect(0, 0, 8, 8)).unwrap());
        assert!(
            !drain(&queue)
                .iter()
                .any(|wire| matches!(wire, Wire::Evict(_))),
            "no eviction of a slot the tab never held"
        );
        assert_eq!(queue.take_evicted(), vec![9], "the sender forgets it");
    }

    /// R3-002: a store the tab did receive becomes an eviction when its pixels may be stale.
    #[test]
    fn a_store_for_a_slot_the_tab_holds_becomes_an_eviction() {
        let queue = FrameQueue::new(60);
        queue.send(frames::create_message(1, 1, 64, 64));
        queue.send(frames::to_cache_message(1, 1, 9, rect(0, 0, 8, 8)).unwrap());
        assert!(
            drain(&queue).contains(&Wire::ToCache {
                surface: 1,
                slot: 9,
                rect: rect(0, 0, 8, 8),
            }),
            "the tab holds slot 9"
        );
        queue.send(frames::fill_message(1, 1, [1, 2, 3], &[rect(0, 0, 8, 8)]).unwrap());
        // Over the budget: the fill is dropped, so the tab may lack those pixels.
        queue.send(
            frames::avc420_message(
                2,
                1,
                rect(0, 0, 16, 16),
                &[rect(0, 0, 16, 16)],
                &p_frame(100),
            )
            .unwrap(),
        );
        queue.send(frames::to_cache_message(1, 1, 9, rect(0, 0, 8, 8)).unwrap());
        assert!(
            drain(&queue).contains(&Wire::Evict(9)),
            "the slot the tab holds is emptied"
        );
        assert_eq!(queue.take_evicted(), vec![9], "the sender forgets it");
    }

    /// P1 (R4-idr-gated-drops-uncounted): a chunk dropped because its surface waits for an IDR is
    /// counted in the dropped-frames message as any other dropped paint.
    #[test]
    fn a_chunk_dropped_while_a_surface_waits_for_an_idr_is_counted() {
        let queue = FrameQueue::new(64);
        let (tx, mut refresh) = tokio::sync::mpsc::channel(4);
        queue.on_refresh(tx);
        queue.send(frames::create_message(1, 1, 64, 64));
        queue.send(
            frames::avc420_message(
                1,
                1,
                rect(0, 0, 16, 16),
                &[rect(0, 0, 16, 16)],
                &p_frame(100),
            )
            .unwrap(),
        );
        assert!(
            drain(&queue).contains(&Wire::Dropped(1)),
            "the overflow's own drop is counted"
        );
        let _ = refresh.try_recv();
        queue.send(
            frames::avc420_message(
                2,
                1,
                rect(0, 0, 16, 16),
                &[rect(0, 0, 16, 16)],
                &p_frame(16),
            )
            .unwrap(),
        );
        assert_eq!(
            drain(&queue),
            vec![Wire::Dropped(1)],
            "the chunk the wait dropped is counted too"
        );
    }

    /// P4: a frame end the queue collapses (the newest one is kept, the replaced one was never
    /// presented) is acknowledged by the transport, so the server's window never stalls on a tab
    /// that fell behind.
    #[test]
    fn a_collapsed_frame_end_is_acknowledged_by_the_transport() {
        let queue = FrameQueue::new(64);
        let (tx, mut refresh) = tokio::sync::mpsc::channel(4);
        queue.on_refresh(tx);
        queue.send(frames::create_message(1, 1, 64, 64));
        queue.send(frames::end_frame_message(1, 100));
        // A paint waits, so the queue has something to drop when it overflows.
        queue.send(frames::fill_message(1, 1, [1, 2, 3], &[rect(0, 0, 8, 8)]).unwrap());
        // Over the budget: the paint is dropped and the queue is stale from here on.
        queue.send(frames::fill_message(1, 1, [1, 2, 3], &[rect(0, 0, 16, 16); 4]).unwrap());
        let _ = refresh.try_recv();
        // A frame end arriving while stale replaces the one waiting: that one reached no
        // presentation, so it is closed and acknowledged.
        queue.send(frames::end_frame_message(1, 101));
        assert_eq!(queue.try_next(), Some(Next::Ack(100)), "the replaced frame");
        let mut wires = Vec::new();
        while let Some(next) = queue.try_next() {
            match next {
                Next::Frame(frame) => wires.push(read(&frame)),
                Next::Ack(_) | Next::Resync => {}
                Next::Stalled | Next::Closed => break,
            }
        }
        assert!(
            wires.contains(&Wire::Create(1, 64, 64)),
            "what the tab needs still reaches it: {wires:?}"
        );
        assert_eq!(
            wires.iter().rfind(|wire| matches!(wire, Wire::EndFrame(_))),
            Some(&Wire::EndFrame(101)),
            "and the newest frame end"
        );
    }

    /// P4: a frame end the queue drops in an overflow (only the newest frame end is kept) is
    /// closed for the tab, so the session acknowledges it.
    #[test]
    fn a_frame_end_dropped_in_the_queue_is_acknowledged_by_the_transport() {
        let queue = FrameQueue::new(64);
        let (tx, mut refresh) = tokio::sync::mpsc::channel(4);
        queue.on_refresh(tx);
        queue.send(frames::create_message(1, 1, 64, 64));
        queue.send(frames::fill_message(1, 1, [1, 2, 3], &[rect(0, 0, 8, 8)]).unwrap());
        queue.send(frames::end_frame_message(1, 7));
        // Over the budget: the paint is dropped and only the newest frame end is kept.
        queue.send(frames::end_frame_message(1, 8));
        let _ = refresh.try_recv();
        assert_eq!(queue.try_next(), Some(Next::Ack(7)), "the older frame");
        let mut wires = Vec::new();
        while let Some(next) = queue.try_next() {
            match next {
                Next::Frame(frame) => wires.push(read(&frame)),
                Next::Ack(_) | Next::Resync => {}
                Next::Stalled | Next::Closed => break,
            }
        }
        assert_eq!(
            wires.iter().rfind(|wire| matches!(wire, Wire::EndFrame(_))),
            Some(&Wire::EndFrame(8)),
            "the newest frame end reaches the tab: {wires:?}"
        );
    }

    /// P4, P3 (verifier L65): a surface whose first timeout already asked for the picture again
    /// and whose re-requested IDR is dropped too opens a new, bounded wait instead of ending the
    /// session at once: one more first timeout asks for the picture, and only the second one ends
    /// it on Path A.
    #[test]
    fn a_re_dropped_idr_opens_a_new_bounded_wait() {
        let clock = FakeClock::new();
        let queue = FrameQueue::with_clock(64, clock.clone());
        let (tx, mut refresh) = tokio::sync::mpsc::channel(8);
        queue.on_refresh(tx);
        queue.send(frames::create_message(1, 1, 64, 64));
        queue.send(
            frames::avc420_message(1, 1, rect(0, 0, 16, 16), &[rect(0, 0, 16, 16)], ANNEX_B)
                .unwrap(),
        );
        assert_eq!(refresh.try_recv().ok(), Some(Control::Resync));
        drain(&queue);
        clock.advance(transport::IDR_TIMEOUT);
        assert_eq!(
            queue.try_next(),
            Some(Next::Resync),
            "the first timeout asks for the picture once more"
        );
        // The re-requested IDR arrives while the tab is still behind: it is dropped too.
        queue.send(frames::create_message(1, 2, 64, 64));
        queue.send(
            frames::avc420_message(1, 1, rect(0, 0, 16, 16), &[rect(0, 0, 16, 16)], ANNEX_B)
                .unwrap(),
        );
        drain(&queue);
        // The new wait has its own first timeout: the session does not end on the spot.
        clock.advance(transport::IDR_TIMEOUT);
        assert_eq!(queue.try_next(), Some(Next::Resync), "asked again");
        clock.advance(transport::IDR_TIMEOUT);
        assert_eq!(queue.try_next(), Some(Next::Stalled), "then it ends");
        assert_eq!(queue.try_next(), None, "reported once");
    }

    /// P3 (verifier L65): a surface that is deleted no longer waits for an IDR: its stream is
    /// gone, so nothing is asked twice and nothing ends the session.
    #[test]
    fn deleting_a_surface_ends_its_idr_wait() {
        let clock = FakeClock::new();
        let queue = FrameQueue::with_clock(64, clock.clone());
        let (tx, mut refresh) = tokio::sync::mpsc::channel(8);
        queue.on_refresh(tx);
        queue.send(frames::create_message(1, 1, 64, 64));
        queue.send(
            frames::avc420_message(1, 1, rect(0, 0, 16, 16), &[rect(0, 0, 16, 16)], ANNEX_B)
                .unwrap(),
        );
        assert_eq!(refresh.try_recv().ok(), Some(Control::Resync));
        drain(&queue);
        queue.send(frames::delete_message(1, 1));
        drain(&queue);
        clock.advance(transport::IDR_TIMEOUT);
        assert_eq!(
            queue.try_next(),
            None,
            "nothing waits for a deleted surface"
        );
        clock.advance(transport::IDR_TIMEOUT);
        assert_eq!(queue.try_next(), None, "and the session does not end");
        assert!(refresh.try_recv().is_err(), "nothing more is asked for");
    }

    /// P3, P4 (verifier L65): the stall is reported once, however many surfaces lost their
    /// stream, so the session ends on Path A exactly once and the tab connects again on Path B.
    #[test]
    fn the_stall_is_reported_once_for_every_surface() {
        let clock = FakeClock::new();
        let queue = FrameQueue::with_clock(64, clock.clone());
        let (tx, mut refresh) = tokio::sync::mpsc::channel(8);
        queue.on_refresh(tx);
        queue.send(frames::create_message(1, 1, 64, 64));
        queue.send(frames::create_message(1, 2, 64, 64));
        // One overflow drops the chunks of both surfaces: both streams are lost.
        queue.send(
            frames::avc420_message(1, 1, rect(0, 0, 16, 16), &[rect(0, 0, 16, 16)], ANNEX_B)
                .unwrap(),
        );
        queue.send(
            frames::avc420_message(2, 2, rect(0, 0, 16, 16), &[rect(0, 0, 16, 16)], ANNEX_B)
                .unwrap(),
        );
        let _ = refresh.try_recv();
        drain(&queue);
        clock.advance(transport::IDR_TIMEOUT);
        assert_eq!(
            queue.try_next(),
            Some(Next::Resync),
            "both are asked for once"
        );
        clock.advance(transport::IDR_TIMEOUT);
        assert_eq!(queue.try_next(), Some(Next::Stalled));
        assert_eq!(queue.try_next(), None, "one stall for both surfaces");
    }

    /// R3-002 (verifier L65): a cache slot is held by the tab only once its store left the
    /// queue. A store dropped before the tab saw it leaves nothing to empty, so the server's
    /// eviction of that slot is dropped too; a store the tab received is held, and its eviction
    /// reaches the tab.
    #[test]
    fn a_slot_is_held_only_after_its_store_reached_the_tab() {
        let queue = FrameQueue::new(64);
        queue.send(frames::create_message(1, 1, 64, 64));
        // A paint waits in the queue, behind the store: the tab has seen neither.
        queue.send(frames::fill_message(1, 1, [1, 2, 3], &[rect(0, 0, 8, 8)]).unwrap());
        queue.send(frames::to_cache_message(1, 1, 7, rect(0, 0, 8, 8)).unwrap());
        // Over the budget while the tab is behind: the store may read pixels it never got, so
        // it never reaches it.
        queue.send(frames::fill_message(1, 1, [1, 2, 3], &[rect(0, 0, 16, 16); 4]).unwrap());
        let tab = drain(&queue);
        assert!(
            !tab.iter()
                .any(|wire| matches!(wire, Wire::ToCache { .. } | Wire::Evict(_))),
            "neither a store nor an eviction of a slot the tab never held: {tab:?}"
        );
        assert_eq!(queue.take_evicted(), vec![7], "the sender forgets it");
        // The server's eviction of that slot has nothing to empty on the tab.
        queue.send(frames::evict_message(1, 7));
        assert!(drain(&queue).is_empty());
        // A store the tab received is held, and its eviction reaches the tab. The pixels it may
        // have lacked arrive first (a delivered paint covering them), so nothing is stale.
        queue.send(frames::fill_message(1, 1, [1, 2, 3], &[rect(0, 0, 16, 16)]).unwrap());
        assert!(matches!(drain(&queue)[..], [Wire::Fill { .. }]));
        queue.send(frames::to_cache_message(1, 1, 8, rect(0, 0, 8, 8)).unwrap());
        let after = drain(&queue);
        assert!(
            matches!(after[..], [Wire::ToCache { slot: 8, .. }]),
            "{after:?}"
        );
        queue.send(frames::evict_message(1, 8));
        assert_eq!(drain(&queue), vec![Wire::Evict(8)]);
    }

    /// The decompression buffer does not keep a large message's capacity once messages are small
    /// again.
    #[test]
    fn the_decompression_buffer_is_released_after_a_large_message() {
        let (mut path, sink) = ready(64, 64);
        let mut big = ANNEX_B.to_vec();
        big.resize(8 * 1024 * 1024, 0x88);
        path.process(&payload(&[avc_update(&big)]), &sink, 1)
            .unwrap();
        path.process(&payload(&[start(1), end(1)]), &sink, 1)
            .unwrap();
        assert!(
            path.buffer_capacity() <= 1024 * 1024,
            "{} bytes kept",
            path.buffer_capacity()
        );
        assert_eq!(sink.take().len(), 2);
    }

    /// §9: a decoded update is bounded: one over 64 MiB of pixels is dropped before it is
    /// decoded (Planar's run-length stream can be far smaller than its picture).
    #[test]
    fn a_decoded_update_over_its_bound_is_dropped() {
        let (width, height) = (8192u16, 2049u16);
        let (mut path, sink) = ready(width, height);
        let rgb = vec![0u8; usize::from(width) * usize::from(height) * 3];
        let mut planar = vec![0; 4 * 1024 * 1024];
        let written = ironrdp_graphics::rdp6::BitmapStreamEncoder::new(
            usize::from(width),
            usize::from(height),
        )
        .encode_bitmap::<ironrdp_graphics::rdp6::RgbChannels>(&rgb, &mut planar, true)
        .unwrap();
        planar.truncate(written);
        drop(rgb);
        path.process(
            &payload(&[wire1(
                1,
                Codec1Type::Planar,
                exclusive(0, 0, width, height),
                planar,
            )]),
            &sink,
            1,
        )
        .unwrap();
        assert!(sink.take().is_empty());
    }

    /// A deterministic generator (xorshift): a failure replays.
    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn below(&mut self, n: u64) -> u64 {
            self.next() % n
        }
        fn chance(&mut self, percent: u64) -> bool {
            self.below(100) < percent
        }
        fn coord(&mut self) -> u16 {
            if self.chance(90) {
                self.below(1100) as u16
            } else {
                self.next() as u16
            }
        }
        fn surface(&mut self) -> u16 {
            if self.chance(90) {
                self.below(4) as u16
            } else {
                self.next() as u16
            }
        }
        fn side(&mut self) -> u16 {
            match self.below(50) {
                0 => 0,
                1 => 8193,
                2 => 8192,
                _ => 1 + self.below(600) as u16,
            }
        }
        fn rect(&mut self) -> ExclusiveRectangle {
            let (left, top) = (self.coord(), self.coord());
            if self.chance(5) {
                return exclusive(left, top, self.coord(), self.coord());
            }
            exclusive(
                left,
                top,
                left.saturating_add(self.below(300) as u16),
                top.saturating_add(self.below(300) as u16),
            )
        }
        fn point(&mut self) -> GfxPoint {
            GfxPoint {
                x: self.coord(),
                y: self.coord(),
            }
        }
        fn points(&mut self) -> Vec<GfxPoint> {
            (0..self.below(4)).map(|_| self.point()).collect()
        }
        fn slot(&mut self) -> u16 {
            if self.chance(90) {
                1 + self.below(40) as u16
            } else {
                self.next() as u16
            }
        }
        fn color(&mut self) -> Color {
            Color {
                b: self.next() as u8,
                g: 0,
                r: 0,
                xa: 0,
            }
        }

        /// A graphics PDU, mostly within the rules.
        fn pdu(&mut self) -> GfxPdu {
            match self.below(15) {
                0 => create(self.surface(), self.side(), self.side()),
                1 => GfxPdu::DeleteSurface(DeleteSurfacePdu {
                    surface_id: self.surface(),
                }),
                2 => GfxPdu::MapSurfaceToOutput(MapSurfaceToOutputPdu {
                    surface_id: self.surface(),
                    output_origin_x: if self.chance(90) {
                        u32::from(self.coord())
                    } else {
                        self.next() as u32
                    },
                    output_origin_y: u32::from(self.coord()),
                }),
                3 => GfxPdu::SolidFill(SolidFillPdu {
                    surface_id: self.surface(),
                    fill_pixel: self.color(),
                    rectangles: (0..self.below(4)).map(|_| self.rect()).collect(),
                }),
                4 => GfxPdu::SurfaceToSurface(SurfaceToSurfacePdu {
                    source_surface_id: self.surface(),
                    destination_surface_id: self.surface(),
                    source_rectangle: self.rect(),
                    destination_points: self.points(),
                }),
                5 | 6 => {
                    let (surface, slot, rect) = (self.surface(), self.slot(), self.rect());
                    to_cache(surface, slot, rect)
                }
                7 => GfxPdu::CacheToSurface(CacheToSurfacePdu {
                    cache_slot: self.slot(),
                    surface_id: self.surface(),
                    destination_points: self.points(),
                }),
                8 => GfxPdu::EvictCacheEntry(EvictCacheEntryPdu {
                    cache_slot: self.slot(),
                }),
                9 => start(self.next() as u32),
                10 => end(self.next() as u32),
                11 => {
                    let regions: Vec<Avc420Region> = (0..self.below(4))
                        .map(|_| {
                            let rect = self.rect();
                            Avc420Region::new(rect.left, rect.top, rect.right, rect.bottom, 22, 100)
                        })
                        .collect();
                    let h264 = match self.below(3) {
                        0 => ANNEX_B.to_vec(),
                        1 => p_frame(1 + self.below(64) as usize),
                        _ => Vec::new(),
                    };
                    let (surface, dest) = (self.surface(), self.rect());
                    wire1(surface, Codec1Type::Avc420, dest, avc420(&regions, &h264))
                }
                12 => {
                    let (left, top) = (self.coord(), self.coord());
                    let (width, height) = (1 + self.below(8) as u16, 1 + self.below(8) as u16);
                    let len = usize::from(width) * usize::from(height) * 4;
                    let len = if self.chance(90) { len } else { len + 1 };
                    let surface = self.surface();
                    wire1(
                        surface,
                        Codec1Type::Uncompressed,
                        exclusive(
                            left,
                            top,
                            left.saturating_add(width),
                            top.saturating_add(height),
                        ),
                        vec![0x40; len],
                    )
                }
                13 => {
                    if self.chance(10) {
                        reset(1 + self.below(2000) as u32, 1 + self.below(2000) as u32)
                    } else {
                        end(self.next() as u32)
                    }
                }
                _ => create(
                    self.surface(),
                    1 + self.below(256) as u16,
                    1 + self.below(256) as u16,
                ),
            }
        }
    }

    /// What the tab knows, from the messages alone; every message is checked against it.
    #[derive(Default)]
    struct Tab {
        surfaces: std::collections::BTreeMap<u32, (u16, u16)>,
        slots: std::collections::BTreeMap<u16, (u16, u16)>,
    }

    fn inside(rect: &Rect, (width, height): (u16, u16)) -> bool {
        !rect.is_empty() && rect.within(width, height)
    }

    fn lands(point: &Point, (width, height): (u16, u16), bounds: (u16, u16)) -> bool {
        u32::from(point.x) + u32::from(width) <= u32::from(bounds.0)
            && u32::from(point.y) + u32::from(height) <= u32::from(bounds.1)
    }

    impl Tab {
        fn surface(&self, id: u32) -> (u16, u16) {
            *self
                .surfaces
                .get(&id)
                .unwrap_or_else(|| panic!("unknown surface {id}"))
        }

        fn apply(&mut self, wire: Wire) {
            let side = |side: u16| (1..=frames::MAX_SIDE).contains(&side);
            match wire {
                Wire::Reset(width, height) => {
                    assert!(side(width) && side(height));
                    self.surfaces.clear();
                }
                Wire::Create(id, width, height) => {
                    assert!(id <= u32::from(u16::MAX) && side(width) && side(height));
                    self.surfaces.insert(id, (width, height));
                    let bytes: usize = self
                        .surfaces
                        .values()
                        .map(|(w, h)| Rect::surface_bytes(*w, *h))
                        .sum();
                    assert!(bytes <= 256 * 1024 * 1024, "{bytes} bytes of surfaces");
                }
                Wire::Delete(id) => {
                    assert!(self.surfaces.remove(&id).is_some(), "delete {id}");
                }
                Wire::Map(id, origin) => {
                    self.surface(id);
                    assert!(origin.x < frames::MAX_SIDE && origin.y < frames::MAX_SIDE);
                }
                Wire::Fill { surface, rects, .. } => {
                    let bounds = self.surface(surface);
                    assert!(!rects.is_empty());
                    assert!(rects.iter().all(|rect| inside(rect, bounds)), "{rects:?}");
                }
                Wire::Copy {
                    surface,
                    source,
                    rect,
                    points,
                } => {
                    let bounds = self.surface(surface);
                    assert!(inside(&rect, self.surface(u32::from(source))));
                    assert!(!points.is_empty());
                    let size = (rect.width, rect.height);
                    assert!(points.iter().all(|point| lands(point, size, bounds)));
                }
                Wire::ToCache {
                    surface,
                    slot,
                    rect,
                } => {
                    assert!(inside(&rect, self.surface(surface)));
                    assert!((1..=4096).contains(&slot), "slot {slot}");
                    self.slots.insert(slot, (rect.width, rect.height));
                    let bytes: usize = self
                        .slots
                        .values()
                        .map(|(w, h)| Rect::surface_bytes(*w, *h))
                        .sum();
                    assert!(bytes <= 16 * 1024 * 1024, "{bytes} bytes cached");
                }
                Wire::FromCache {
                    surface,
                    slot,
                    points,
                } => {
                    let bounds = self.surface(surface);
                    let tile = *self.slots.get(&slot).expect("a filled slot");
                    assert!(!points.is_empty());
                    assert!(points.iter().all(|point| lands(point, tile, bounds)));
                }
                Wire::Evict(slot) => {
                    assert!(self.slots.remove(&slot).is_some(), "evict {slot}");
                }
                Wire::EndFrame(_) => {}
                // The tab fell behind: it shows stale pixels until the session's refresh, and
                // every slot it may hold stale is emptied by an explicit eviction.
                Wire::Dropped(_) => {}
                Wire::Avc {
                    surface,
                    destination,
                    regions,
                    annex_b,
                } => {
                    let bounds = self.surface(surface);
                    assert!(inside(&destination, bounds));
                    assert!(regions.len() <= frames::MAX_AVC_REGIONS);
                    assert!(regions.iter().all(|rect| inside(rect, bounds)));
                    assert!(!annex_b.is_empty() && annex_b.len() <= frames::MAX_AVC_BYTES);
                }
                Wire::Pixels { surface, rects } => {
                    let bounds = self.surface(surface);
                    assert!(!rects.is_empty());
                    assert!(rects.iter().all(|(rect, _)| inside(rect, bounds)));
                }
                other => panic!("unexpected {other:?}"),
            }
        }
    }

    /// §8.1, §9 (the verifier's model fuzz): from a fresh session, mostly valid PDUs never make
    /// the router send the tab something it cannot apply: every surface, slot, rectangle and
    /// point is known and inside its bounds, surfaces stay within 256 MiB, the cache within
    /// 4,096 slots and 16 MiB, and H.264 chunks within their regions and bytes. Messages go
    /// through a small [`FrameQueue`], so the tab also sees what a queue that had to drop frames
    /// hands it: an eviction always names a slot it holds, and no paste comes from one it lost.
    #[test]
    fn the_router_keeps_the_tabs_model_consistent() {
        let mut rng = Rng(0x2545_F491_4F6C_DD1D);
        let mut messages = 0usize;
        for _ in 0..20_000 {
            let mut path = PathA::new();
            // Small, so that the queue to the tab drops frames as a slow tab would.
            let queue = FrameQueue::new(128);
            let _ = path.start();
            let mut setup = vec![confirm_v81(), reset(1024, 768)];
            // Every id the generator picks most of the time exists, so stores and pastes reach
            // the tab often enough for the queue to drop and evict among them.
            for id in 0..4 {
                setup.push(create(
                    id as u16,
                    1 + rng.below(1024) as u16,
                    1 + rng.below(768) as u16,
                ));
            }
            path.process(&payload(&setup), queue.as_ref(), 1).unwrap();
            let mut tab = Tab::default();
            for message in drain_frames(&queue) {
                messages += 1;
                tab.apply(read(&message));
            }
            for _ in 0..1 + rng.below(4) {
                let pdus: Vec<GfxPdu> = (0..1 + rng.below(6)).map(|_| rng.pdu()).collect();
                let result = path.process(&payload(&pdus), queue.as_ref(), 1);
                // Sometimes the tab catches up later, so messages pile up and overflow.
                if rng.chance(20) {
                    for message in drain_frames(&queue) {
                        messages += 1;
                        tab.apply(read(&message));
                    }
                }
                if result.is_err() || queue.gave_up() {
                    break;
                }
            }
            for message in drain_frames(&queue) {
                messages += 1;
                tab.apply(read(&message));
            }
        }
        assert!(messages > 20_000, "{messages} messages checked");
    }
}

/// PRD slice 14 (S16): the status HUD's backend side (R13).
mod hud {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, mpsc};
    use std::time::Duration;

    use ironrdp_egfx::pdu::{
        CapabilitiesConfirmPdu, CapabilitiesV103Flags, CapabilitiesV104Flags, CapabilitiesV107Flags,
        CapabilitiesV81Flags, CapabilitiesV8Flags, CapabilitiesV10Flags, CapabilitySet, Codec1Type,
        GfxPdu,
    };

    use crate::rdp::graphics::{self, Clock, GfxInput};
    use crate::rdp::path_a::PathA;
    use crate::rdp::stats::{Codec, Stats, capability_version};
    use crate::rdp::transport::FrameSink;

    /// A sink that keeps nothing: these tests read the session's stats.
    #[derive(Default)]
    struct Discard;

    impl FrameSink for Discard {
        fn send(&self, _frame: Vec<u8>) {}
    }

    /// A graphics channel payload: the PDUs, as the dynamic channel carries them.
    fn payload(pdus: &[GfxPdu]) -> Vec<u8> {
        let mut bytes = Vec::new();
        for pdu in pdus {
            bytes.extend(ironrdp_pdu::encode_vec(pdu).unwrap());
        }
        ironrdp_graphics::zgfx::wrap_uncompressed(&bytes)
    }

    fn confirm_v81() -> GfxPdu {
        GfxPdu::CapabilitiesConfirm(CapabilitiesConfirmPdu::from_typed(&CapabilitySet::V8_1 {
            flags: CapabilitiesV81Flags::AVC420_ENABLED | CapabilitiesV81Flags::SMALL_CACHE,
        }))
    }

    /// R7's acceptance criterion, R13: the HUD names the negotiated capability version by its wire
    /// number, every set the protocol has.
    #[test]
    fn the_hud_names_every_capability_version() {
        let named = [
            (CapabilitySet::V8 { flags: CapabilitiesV8Flags::empty() }, "8"),
            (CapabilitySet::V8_1 { flags: CapabilitiesV81Flags::empty() }, "8.1"),
            (CapabilitySet::V10 { flags: CapabilitiesV10Flags::empty() }, "10"),
            (CapabilitySet::V10_1, "10.1"),
            (CapabilitySet::V10_2 { flags: CapabilitiesV10Flags::empty() }, "10.2"),
            (CapabilitySet::V10_3 { flags: CapabilitiesV103Flags::empty() }, "10.3"),
            (CapabilitySet::V10_4 { flags: CapabilitiesV104Flags::empty() }, "10.4"),
            (CapabilitySet::V10_5 { flags: CapabilitiesV104Flags::empty() }, "10.5"),
            (CapabilitySet::V10_6 { flags: CapabilitiesV104Flags::empty() }, "10.6"),
            (CapabilitySet::V10_6Err { flags: CapabilitiesV104Flags::empty() }, "10.6"),
            (CapabilitySet::V10_7 { flags: CapabilitiesV107Flags::empty() }, "10.7"),
        ];
        for (set, version) in named {
            assert_eq!(capability_version(&set), version, "{set:?}");
        }
    }

    /// R13: every codec the pipeline can draw is named for the HUD, and every EGFX codec has a
    /// name of its own.
    #[test]
    fn the_hud_names_every_codec() {
        let named = [
            (Codec1Type::Avc420, Codec::Avc420, "avc420"),
            (Codec1Type::Avc444, Codec::Avc444, "avc444"),
            (Codec1Type::Avc444v2, Codec::Avc444, "avc444"),
            (Codec1Type::ClearCodec, Codec::ClearCodec, "clearCodec"),
            (Codec1Type::Planar, Codec::Planar, "planar"),
            (Codec1Type::RemoteFx, Codec::RemoteFx, "remoteFx"),
            (Codec1Type::Alpha, Codec::Alpha, "alpha"),
            (Codec1Type::Uncompressed, Codec::Uncompressed, "uncompressed"),
        ];
        for (wire, codec, token) in named {
            assert_eq!(Codec::of(wire), codec, "{wire:?}");
            assert_eq!(codec.token(), token);
        }
        assert_eq!(Codec::Legacy.token(), "legacy");
    }

    /// R13: the HUD shows what was measured, in milliseconds with one decimal; nothing is shown
    /// until something was (the field is then absent, not zero).
    #[test]
    fn the_hud_rounds_its_measurements_to_milliseconds() {
        let stats = Stats::new();
        let empty = stats.view();
        assert_eq!(empty, Default::default(), "nothing measured yet");
        stats.round_trip(Duration::from_micros(12_345));
        assert_eq!(stats.view().round_trip_ms, Some(12.3));
        stats.round_trip(Duration::from_millis(30));
        assert_eq!(stats.view().round_trip_ms, Some(30.0), "the latest one");
        // The decode time is smoothed: one slow message moves it a fifth of the way.
        stats.decode(Duration::from_millis(10));
        assert_eq!(stats.view().decode_ms, Some(10.0));
        stats.decode(Duration::from_millis(20));
        assert_eq!(stats.view().decode_ms, Some(12.0));
        stats.decode(Duration::from_millis(12));
        assert_eq!(stats.view().decode_ms, Some(12.0));
    }

    /// R13: Path B's thread records the capability set the server confirmed and how long a
    /// graphics message took to decode.
    #[test]
    fn path_b_records_the_confirmed_capability_and_its_decode_time() {
        let stats = Arc::new(Stats::new());
        let (input, messages) = mpsc::channel();
        let (replies, _answers) = tokio::sync::mpsc::unbounded_channel();
        let queued = AtomicUsize::new(0);
        input.send(GfxInput::Start(3)).expect("the thread starts");
        let data = payload(&[confirm_v81()]);
        queued.store(data.len(), Ordering::Relaxed);
        input
            .send(GfxInput::Data(3, data))
            .expect("the message is queued");
        drop(input);
        graphics::run(
            &messages,
            &queued,
            &replies,
            &Discard,
            Clock::start(),
            (64, 32),
            &stats,
            None,
        );
        let view = stats.view();
        assert_eq!(view.capability_version, Some("8.1"));
        assert!(
            view.decode_ms.is_some(),
            "the message's decode time is measured"
        );
    }

    /// R13: Path A records the capability set it negotiated and the codec of the update it drew.
    #[test]
    fn path_a_records_the_confirmed_capability_and_the_codec_it_drew() {
        let stats = Arc::new(Stats::new());
        let mut path = PathA::with_stats(stats.clone());
        let sink = Discard;
        let _ = path.start();
        path.process(
            &payload(&[
                confirm_v81(),
                GfxPdu::ResetGraphics(ironrdp_egfx::pdu::ResetGraphicsPdu {
                    width: 64,
                    height: 64,
                    monitors: vec![],
                }),
                GfxPdu::CreateSurface(ironrdp_egfx::pdu::CreateSurfacePdu {
                    surface_id: 1,
                    width: 64,
                    height: 64,
                    pixel_format: ironrdp_egfx::pdu::PixelFormat::XRgb,
                }),
            ]),
            &sink,
            1,
        )
        .expect("the session is ready");
        assert_eq!(stats.view().capability_version, Some("8.1"));
        assert_eq!(stats.view().codec, None, "nothing drew yet");
        path.process(
            &payload(&[GfxPdu::WireToSurface1(
                ironrdp_egfx::pdu::WireToSurface1Pdu {
                    surface_id: 1,
                    codec_id: Codec1Type::Uncompressed,
                    pixel_format: ironrdp_egfx::pdu::PixelFormat::XRgb,
                    destination_rectangle: ironrdp_pdu::geometry::ExclusiveRectangle {
                        left: 0,
                        top: 0,
                        right: 4,
                        bottom: 4,
                    },
                    bitmap_data: vec![0x11; 4 * 4 * 4],
                },
            )]),
            &sink,
            2,
        )
        .expect("the update is accepted");
        assert_eq!(stats.view().codec, Some("uncompressed"));
    }
}

/// PRD slice 13 (S14): the shared clipboard (R10), text and images both ways, and the §9 limits.
mod clipboard {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use ironrdp_cliprdr::pdu::{
        ClipboardFormat, ClipboardFormatId, ClipboardPdu, FormatDataRequest, FormatDataResponse,
        FormatList,
    };
    use ironrdp_core::Encode as _;
    use ironrdp_svc::SvcProcessor as _;

    use crate::rdp::clipboard::{
        self, Clipboard, Content, Failure, Image, SystemClipboard, TEXT_LIMIT, content_of,
        dib_decode, dib_encode, formats_of, paste_format,
    };
    use crate::rdp::input::{self, Control, ControlError};

    /// A clipboard these tests control, and the writes PlexusTerm made on it.
    #[derive(Clone, Default)]
    pub struct Fake(Arc<Mutex<Held>>);

    #[derive(Default)]
    pub struct Held {
        text: Option<String>,
        image: Option<Image>,
        written: Vec<Content>,
    }

    impl Fake {
        pub fn with_text(text: &str) -> Self {
            let fake = Self::default();
            fake.set_text(text);
            fake
        }

        pub fn set_text(&self, text: &str) {
            let mut held = self.0.lock().expect("lock");
            held.text = Some(text.to_string());
            held.image = None;
        }

        /// What a user emptying the clipboard does with Ctrl+X (nothing left to copy).
        pub fn set_empty(&self) {
            let mut held = self.0.lock().expect("lock");
            held.text = None;
            held.image = None;
        }

        /// A clipboard holding an image and no text, as a screenshot tool leaves it.
        pub fn with_image(image: Image) -> Self {
            let fake = Self::default();
            fake.0.lock().expect("lock").image = Some(image);
            fake
        }

        pub fn written(&self) -> Vec<Content> {
            self.0.lock().expect("lock").written.clone()
        }
    }

    impl SystemClipboard for Fake {
        fn read_text(&mut self) -> Option<String> {
            self.0.lock().expect("lock").text.clone()
        }

        fn read_image(&mut self) -> Option<Image> {
            self.0.lock().expect("lock").image.clone()
        }

        /// Writes what it is given, as the OS clipboard would: reading it back is what the loop
        /// detection and the change poll see.
        fn write_text(&mut self, text: &str) -> bool {
            let mut held = self.0.lock().expect("lock");
            held.text = Some(text.to_string());
            held.image = None;
            held.written.push(Content::Text(text.to_string()));
            true
        }

        fn write_image(&mut self, image: &Image) -> bool {
            let mut held = self.0.lock().expect("lock");
            held.text = None;
            held.image = Some(image.clone());
            held.written.push(Content::Image(image.clone()));
            true
        }
    }

    /// A CLIPRDR PDU as it travels on the wire (the session decodes exactly this).
    fn wire(pdu: &ClipboardPdu<'_>) -> Vec<u8> {
        let mut buffer = vec![0u8; pdu.size()];
        let written = ironrdp_core::encode(pdu, &mut buffer).expect("the PDU encodes");
        buffer.truncate(written);
        buffer
    }

    /// A format list with the long names the channel negotiates (`USE_LONG_FORMAT_NAMES`), which
    /// is the flavor both sides then encode and decode.
    fn format_list(formats: &[ClipboardFormat]) -> Vec<u8> {
        let list = FormatList::new_unicode(formats, true).expect("a format list");
        wire(&ClipboardPdu::FormatList(list))
    }

    /// The next event the clipboard thread reports.
    async fn next(clipboard: &mut Clipboard) -> clipboard::Event {
        tokio::time::timeout(Duration::from_secs(10), clipboard.next_event())
            .await
            .expect("the clipboard thread reports within 10 s")
            .expect("the clipboard thread is alive")
    }

    /// Puts the channel where the server accepted this side's format list (`Ready`), which is
    /// what a paste on either side needs.
    async fn ready(channel: &mut ironrdp_cliprdr::CliprdrClient, clipboard: &mut Clipboard) {
        channel
            .process(&wire(&ClipboardPdu::MonitorReady))
            .expect("it decodes");
        let _ = next(clipboard).await;
        clipboard.take_intents();
        channel
            .process(&wire(&ClipboardPdu::FormatListResponse(
                ironrdp_cliprdr::pdu::FormatListResponse::Ok,
            )))
            .expect("it decodes");
    }

    /// Waits for a condition the clipboard thread reaches on its own.
    async fn eventually(mut reached: impl FnMut() -> bool) {
        for _ in 0..200 {
            if reached() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the clipboard never got there");
    }

    /// A pattern image whose pixels are all different, so a row or channel swap shows.
    fn picture() -> Image {
        Image {
            rgba: vec![
                1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, // the top row
                10, 11, 12, 255, 13, 14, 15, 255, 16, 17, 18, 255, // the bottom row
            ],
            width: 3,
            height: 2,
        }
    }

    /// R10: an image goes on the wire as the `CF_DIB` a Windows application reads: a
    /// `BITMAPINFOHEADER`, 32 bits a pixel, `BI_RGB`, bottom-up, BGRA.
    #[test]
    fn the_dib_is_what_a_windows_application_reads() {
        let image = picture();
        let dib = dib_encode(&image).expect("it encodes");
        assert_eq!(dib.len(), 40 + image.rgba.len());
        assert_eq!(u32::from_le_bytes(dib[0..4].try_into().unwrap()), 40);
        assert_eq!(i32::from_le_bytes(dib[4..8].try_into().unwrap()), 3);
        assert_eq!(
            i32::from_le_bytes(dib[8..12].try_into().unwrap()),
            2,
            "a positive height means the rows are bottom-up"
        );
        assert_eq!(u16::from_le_bytes(dib[12..14].try_into().unwrap()), 1);
        assert_eq!(u16::from_le_bytes(dib[14..16].try_into().unwrap()), 32);
        assert_eq!(
            u32::from_le_bytes(dib[16..20].try_into().unwrap()),
            0,
            "BI_RGB"
        );
        // The DIB's first row of pixels is the picture's last one, in BGRA.
        assert_eq!(&dib[40..44], &[12, 11, 10, 0xff]);
        assert_eq!(&dib[40 + 12..40 + 16], &[3, 2, 1, 0xff]);
        assert_eq!(dib_decode(&dib).expect("it decodes"), image);
    }

    /// R10: a text copied locally is announced as a format list and nothing else: its data only
    /// travels when the remote asks for it (delayed rendering).
    #[tokio::test]
    async fn the_local_text_is_announced_and_sent_only_when_the_remote_asks() {
        let fake = Fake::with_text("hello");
        let mut clipboard = Clipboard::start(
            Box::new(fake.clone()),
            std::sync::Arc::new(crate::rdp::files::FileShare::new()),
        ).expect("a thread");
        let mut channel = ironrdp_cliprdr::CliprdrClient::new(clipboard.backend());
        // The server is ready for this side's format list: that is the initialization sequence.
        let answered = channel
            .process(&wire(&ClipboardPdu::MonitorReady))
            .expect("it decodes");
        assert!(
            answered.is_empty(),
            "nothing is sent until the thread has read the clipboard"
        );
        let clipboard::Event::Announce(formats) = next(&mut clipboard).await else {
            panic!("the local clipboard is announced");
        };
        assert_eq!(
            formats,
            vec![ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)]
        );
        assert!(
            clipboard.take_intents().is_empty(),
            "a format list carries no data"
        );
        assert!(
            fake.written().is_empty(),
            "nothing touched the local clipboard"
        );
        // The remote pastes: now, and only now, the text is read.
        channel
            .process(&wire(&ClipboardPdu::FormatDataRequest(FormatDataRequest {
                format: ClipboardFormatId::CF_UNICODETEXT,
            })))
            .expect("it decodes");
        let clipboard::Event::Data(data) = next(&mut clipboard).await else {
            panic!("the text is read");
        };
        assert_eq!(data.to_unicode_string().expect("UTF-16 text"), "hello");
    }

    /// R10: text copied on the remote lands on the local clipboard.
    #[tokio::test]
    async fn the_remotes_text_lands_on_the_local_clipboard() {
        let fake = Fake::default();
        let mut clipboard = Clipboard::start(
            Box::new(fake.clone()),
            std::sync::Arc::new(crate::rdp::files::FileShare::new()),
        ).expect("a thread");
        let mut channel = ironrdp_cliprdr::CliprdrClient::new(clipboard.backend());
        ready(&mut channel, &mut clipboard).await;
        channel
            .process(&format_list(&[ClipboardFormat::new(
                ClipboardFormatId::CF_UNICODETEXT,
            )]))
            .expect("it decodes");
        // What the session loop does with the intent: ask the remote for the data.
        let intents = clipboard.take_intents();
        let [clipboard::Intent::Paste(format)] = &intents[..] else {
            panic!("the remote's text is pasted here: {intents:?}");
        };
        assert_eq!(*format, ClipboardFormatId::CF_UNICODETEXT);
        channel.initiate_paste(*format).expect("a request");
        channel
            .process(&wire(&ClipboardPdu::FormatDataResponse(
                FormatDataResponse::new_unicode_string("hola"),
            )))
            .expect("it decodes");
        eventually(|| !fake.written().is_empty()).await;
        assert_eq!(fake.written(), vec![Content::Text("hola".to_string())]);
    }

    /// R10: an image copied on the remote lands on the local clipboard as RGBA pixels.
    #[tokio::test]
    async fn the_remotes_image_lands_on_the_local_clipboard() {
        let fake = Fake::default();
        let mut clipboard = Clipboard::start(
            Box::new(fake.clone()),
            std::sync::Arc::new(crate::rdp::files::FileShare::new()),
        ).expect("a thread");
        let mut channel = ironrdp_cliprdr::CliprdrClient::new(clipboard.backend());
        ready(&mut channel, &mut clipboard).await;
        let image = picture();
        channel
            .process(&format_list(&[ClipboardFormat::new(
                ClipboardFormatId::CF_DIB,
            )]))
            .expect("it decodes");
        let intents = clipboard.take_intents();
        let [clipboard::Intent::Paste(format)] = &intents[..] else {
            panic!("the remote's image is pasted here: {intents:?}");
        };
        assert_eq!(*format, ClipboardFormatId::CF_DIB);
        channel.initiate_paste(*format).expect("a request");
        channel
            .process(&wire(&ClipboardPdu::FormatDataResponse(
                FormatDataResponse::new_data(dib_encode(&image).expect("it encodes")),
            )))
            .expect("it decodes");
        eventually(|| !fake.written().is_empty()).await;
        assert_eq!(fake.written(), vec![Content::Image(image)]);
    }

    /// R10: what this side cannot show is never asked for, so a server cannot push anything else.
    #[tokio::test]
    async fn a_format_plexusterm_cannot_show_is_never_asked_for() {
        let fake = Fake::default();
        let mut clipboard = Clipboard::start(
            Box::new(fake),
            std::sync::Arc::new(crate::rdp::files::FileShare::new()),
        ).expect("a thread");
        let mut channel = ironrdp_cliprdr::CliprdrClient::new(clipboard.backend());
        channel
            .process(&format_list(&[
                ClipboardFormat::new(ClipboardFormatId::CF_HDROP),
                ClipboardFormat::new(ClipboardFormatId::CF_METAFILEPICT),
                ClipboardFormat::new(ClipboardFormatId::CF_ENHMETAFILE),
            ]))
            .expect("it decodes");
        assert!(clipboard.take_intents().is_empty(), "no paste is asked for");
        assert_eq!(paste_format(&[]), None);
        assert_eq!(
            paste_format(&[ClipboardFormat::new(ClipboardFormatId::CF_DIBV5)]),
            Some(ClipboardFormatId::CF_DIBV5)
        );
    }

    /// R10: a clipboard copied on the remote is not announced straight back to it, and a change
    /// made here while the pane has the keyboard is.
    #[tokio::test]
    async fn the_remotes_own_copy_is_not_announced_back() {
        let fake = Fake::default();
        let mut clipboard = Clipboard::start(
            Box::new(fake.clone()),
            std::sync::Arc::new(crate::rdp::files::FileShare::new()),
        ).expect("a thread");
        let mut channel = ironrdp_cliprdr::CliprdrClient::new(clipboard.backend());
        ready(&mut channel, &mut clipboard).await;
        channel
            .process(&format_list(&[ClipboardFormat::new(
                ClipboardFormatId::CF_UNICODETEXT,
            )]))
            .expect("it decodes");
        let intents = clipboard.take_intents();
        let [clipboard::Intent::Paste(format)] = &intents[..] else {
            panic!("the remote's text is pasted here");
        };
        channel.initiate_paste(*format).expect("a request");
        channel
            .process(&wire(&ClipboardPdu::FormatDataResponse(
                FormatDataResponse::new_unicode_string("copied over there"),
            )))
            .expect("it decodes");
        eventually(|| !fake.written().is_empty()).await;
        // The pane gains the keyboard: the clipboard it holds is the remote's own copy.
        clipboard.focus(true);
        assert!(
            tokio::time::timeout(Duration::from_millis(300), clipboard.next_event())
                .await
                .is_err(),
            "the echo is not announced"
        );
        // A copy made here, while focused, is.
        fake.set_text("copied here");
        clipboard.focus(false);
        clipboard.focus(true);
        let clipboard::Event::Announce(formats) = next(&mut clipboard).await else {
            panic!("the local clipboard is announced");
        };
        assert_eq!(
            formats,
            vec![ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)]
        );
    }

    /// PRD §9: text over the cap is refused, and so is a DIB or a PNG that does not decode.
    #[test]
    fn the_section_limits_refuse_what_does_not_fit() {
        let over = vec![0x41u8; TEXT_LIMIT + 2];
        assert_eq!(
            content_of(ClipboardFormatId::CF_UNICODETEXT, &over),
            Err(Failure::TooLarge)
        );
        assert!(
            content_of(ClipboardFormatId::CF_DIB, &[0xff; 20]).is_err(),
            "a header that makes no sense is refused"
        );
        assert!(matches!(
            content_of(ClipboardFormatId::new(0xC001), b"\x89PNG\r\n\x1a\nnope"),
            Err(Failure::Malformed)
        ));
        // An odd number of bytes is not UTF-16: nothing to show, not a panic.
        assert_eq!(
            content_of(ClipboardFormatId::CF_UNICODETEXT, &[0x41]),
            Ok(None)
        );
        assert_eq!(
            content_of(ClipboardFormatId::CF_UNICODETEXT, &[0x00, 0x00]),
            Ok(None),
            "an empty text says nothing new"
        );
    }

    /// PRD §9: the formats PlexusTerm offers depend on what is on the clipboard, and the ones the
    /// remote may not send are refused by their shape.
    #[test]
    fn the_dib_decoder_refuses_what_it_cannot_draw() {
        let image = picture();
        let dib = dib_encode(&image).expect("it encodes");
        // A header that declares more pixels than it carries.
        assert_eq!(dib_decode(&dib[..30]), Err(Failure::Malformed));
        // 16 bits a pixel is not something this side shows.
        let mut sixteen = dib.clone();
        sixteen[14..16].copy_from_slice(&16u16.to_le_bytes());
        assert_eq!(dib_decode(&sixteen), Err(Failure::Unsupported));
        // A side over 8192 pixels.
        let mut huge = dib.clone();
        huge[4..8].copy_from_slice(&9000i32.to_le_bytes());
        assert_eq!(dib_decode(&huge), Err(Failure::TooLarge));
        // A compressed form that is not BI_RGB or BI_BITFIELDS.
        let mut compressed = dib.clone();
        compressed[16..20].copy_from_slice(&1u32.to_le_bytes());
        assert_eq!(dib_decode(&compressed), Err(Failure::Unsupported));
        // A palette of a header too old to be a bitmap here.
        let mut os2 = dib.clone();
        os2[0..4].copy_from_slice(&12u32.to_le_bytes());
        assert_eq!(dib_decode(&os2), Err(Failure::Unsupported));
        assert_eq!(
            formats_of(&Content::Image(image)),
            vec![ClipboardFormat::new(ClipboardFormatId::CF_DIB)]
        );
    }

    /// R10: an image the remote offers as PNG (a format of its own) is decoded too.
    #[test]
    fn a_png_is_decoded_to_rgba() {
        let mut bytes = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut bytes, 2, 1);
            encoder.set_color(png::ColorType::Rgb);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().expect("a PNG header");
            writer
                .write_image_data(&[1, 2, 3, 4, 5, 6])
                .expect("pixel data");
        }
        let decoded = content_of(ClipboardFormatId::new(0xC0DE), &bytes).expect("it decodes");
        assert_eq!(
            decoded,
            Some(Content::Image(Image {
                rgba: vec![1, 2, 3, 255, 4, 5, 6, 255],
                width: 2,
                height: 1,
            }))
        );
    }

    /// R10: the backend keeps what the remote offered (what a paste chooses among) and what it
    /// negotiated, and prints neither its content nor a path.
    #[tokio::test]
    async fn the_backend_remembers_what_the_remote_offered() {
        use ironrdp_cliprdr::pdu::{
            Capabilities, ClipboardGeneralCapabilityFlags, ClipboardProtocolVersion,
        };

        let fake = Fake::default();
        let clipboard = Clipboard::start(
            Box::new(fake),
            std::sync::Arc::new(crate::rdp::files::FileShare::new()),
        ).expect("a thread");
        let mut channel = ironrdp_cliprdr::CliprdrClient::new(clipboard.backend());
        // What the server offers beyond what this side asked for is downgraded away: this side
        // never advertises file locking, so it is not negotiated either (R10: no files here).
        let flags = ClipboardGeneralCapabilityFlags::USE_LONG_FORMAT_NAMES
            | ClipboardGeneralCapabilityFlags::CAN_LOCK_CLIPDATA;
        channel
            .process(&wire(&ClipboardPdu::Capabilities(Capabilities::new(
                ClipboardProtocolVersion::V2,
                flags,
            ))))
            .expect("it decodes");
        channel
            .process(&format_list(&[
                ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT),
                ClipboardFormat::new(ClipboardFormatId::CF_DIB),
            ]))
            .expect("it decodes");
        let backend = channel
            .downcast_backend::<clipboard::Backend>()
            .expect("the backend this side built");
        assert_eq!(backend.remote_formats().len(), 2);
        assert_eq!(
            backend.pasting().len(),
            1,
            "one paste is waiting for its answer"
        );
        assert!(
            backend
                .negotiated()
                .contains(ClipboardGeneralCapabilityFlags::USE_LONG_FORMAT_NAMES),
            "long format names, which this side does offer"
        );
        assert!(
            !backend.negotiated().contains(flags),
            "nothing this side did not offer"
        );
        assert!(!format!("{backend:?}").contains('/'), "no path is printed");
    }

    /// PRD §9: clipboard contents never reach a log through a debug print, and a refusal is a code.
    #[test]
    fn clipboard_contents_never_reach_a_debug_print() {
        let text = "the passphrase of the vault";
        let content = Content::Text(text.to_string());
        let printed = format!("{content:?}");
        assert!(
            !printed.contains("vault"),
            "the text is not printed: {printed}"
        );
        let image = picture();
        let printed = format!("{image:?}");
        assert!(
            !printed.contains("12, 11, 10"),
            "the pixels are not printed"
        );
        let intent = clipboard::Intent::Data(FormatDataResponse::new_unicode_string(text));
        let printed = format!("{intent:?}");
        assert!(!printed.contains("vault"), "the data is not printed");
        let refusal = Failure::TooLarge;
        assert_eq!(refusal.kind(), "too-large");
    }

    /// R10: the pane's focus is its own message on the video socket, and nothing else is accepted.
    #[test]
    fn the_focus_message_is_read_from_the_wire() {
        assert_eq!(
            input::parse_message(&[5, 1]),
            Ok(Control::ClipboardFocus { focused: true })
        );
        assert_eq!(
            input::parse_message(&[5, 0]),
            Ok(Control::ClipboardFocus { focused: false })
        );
        assert_eq!(input::parse_message(&[5]), Err(ControlError::Malformed));
        assert_eq!(input::parse_message(&[5, 2]), Err(ControlError::Malformed));
        assert_eq!(
            input::parse_message(&[5, 1, 0]),
            Err(ControlError::Malformed)
        );
    }

    /// R10: the session shares its clipboard only when the session's switch is on, and off the
    /// channel is never offered.
    #[test]
    fn the_channel_is_offered_only_when_the_session_shares_it() {
        let connection = |clipboard: bool| {
            serde_json::from_value::<crate::rdp::native::NativeTarget>(serde_json::json!({
                "host": "desk.example",
                "clipboard": clipboard,
            }))
            .expect("a target")
            .validate()
            .expect("a connection")
        };
        let local = || Some(Box::new(Fake::default()) as Box<dyn SystemClipboard>);
        assert!(
            crate::rdp::session::clipboard_channel(&connection(false), local()).is_none(),
            "off: no channel, so the server never sees a clipboard"
        );
        assert!(
            crate::rdp::session::clipboard_channel(&connection(true), local()).is_some(),
            "on: the channel is offered"
        );
        assert!(
            crate::rdp::session::clipboard_channel(&connection(true), None).is_none(),
            "no clipboard to bridge: nothing is offered"
        );
    }

    /// PRD slice 13 carried item (L68): the poll of a focused clipboard announces a change once.
    #[tokio::test]
    async fn a_change_while_focused_is_announced_once() {
        let fake = Fake::with_text("first");
        let mut clipboard = Clipboard::start(
            Box::new(fake.clone()),
            std::sync::Arc::new(crate::rdp::files::FileShare::new()),
        ).expect("a thread");
        let mut channel = ironrdp_cliprdr::CliprdrClient::new(clipboard.backend());
        channel
            .process(&wire(&ClipboardPdu::MonitorReady))
            .expect("it decodes");
        let _ = next(&mut clipboard).await;
        clipboard.take_intents();
        channel
            .process(&wire(&ClipboardPdu::FormatListResponse(
                ironrdp_cliprdr::pdu::FormatListResponse::Ok,
            )))
            .expect("it decodes");
        clipboard.focus(true);
        // Nothing changed: the focus announcement is the clipboard the remote already knows.
        assert!(
            tokio::time::timeout(Duration::from_millis(200), clipboard.next_event())
                .await
                .is_err(),
            "the same clipboard is not announced twice"
        );
        fake.set_text("second");
        let clipboard::Event::Announce(formats) = next(&mut clipboard).await else {
            panic!("the change is announced");
        };
        assert_eq!(
            formats,
            vec![ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)]
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(200), clipboard.next_event())
                .await
                .is_err(),
            "announced once"
        );
        assert!(clipboard.take_intents().is_empty());
    }

    /// L69 A3 / R4-clipboard-poll-stale-empty: a clipboard with text that is cleared while the pane
    /// has the keyboard is announced as an empty format list, so the remote's paste is disabled
    /// instead of pasting what it last knew (the poll used to leave the stale list in place).
    #[tokio::test]
    async fn an_emptied_clipboard_is_announced_empty() {
        let fake = Fake::with_text("stale");
        let mut clipboard = Clipboard::start(
            Box::new(fake.clone()),
            std::sync::Arc::new(crate::rdp::files::FileShare::new()),
        ).expect("a thread");
        let mut channel = ironrdp_cliprdr::CliprdrClient::new(clipboard.backend());
        ready(&mut channel, &mut clipboard).await;
        // The pane takes the keyboard: the clipboard it holds is already announced.
        clipboard.focus(true);
        fake.set_empty();
        let clipboard::Event::Announce(formats) = next(&mut clipboard).await else {
            panic!("the emptied clipboard is announced");
        };
        assert!(formats.is_empty(), "an empty format list: {formats:?}");
        // And it is said once: the poll does not repeat it every half second.
        assert!(
            tokio::time::timeout(Duration::from_millis(200), clipboard.next_event())
                .await
                .is_err(),
            "the empty clipboard is announced once"
        );
    }

    /// R3-local-image-path-unproved: an image copied locally reaches the wire as the `CF_DIB` a
    /// Windows application pastes, and that DIB decodes back to the same pixels.
    #[tokio::test]
    async fn the_local_image_lands_on_the_wire_as_a_cf_dib() {
        let image = picture();
        let fake = Fake::with_image(image.clone());
        let mut clipboard = Clipboard::start(
            Box::new(fake),
            std::sync::Arc::new(crate::rdp::files::FileShare::new()),
        ).expect("a thread");
        let mut channel = ironrdp_cliprdr::CliprdrClient::new(clipboard.backend());
        channel
            .process(&wire(&ClipboardPdu::MonitorReady))
            .expect("it decodes");
        // Announced as the image format only, with no data.
        let clipboard::Event::Announce(formats) = next(&mut clipboard).await else {
            panic!("the local image is announced");
        };
        assert_eq!(
            formats,
            vec![ClipboardFormat::new(ClipboardFormatId::CF_DIB)]
        );
        assert!(
            clipboard.take_intents().is_empty(),
            "a format list carries no data"
        );
        // The remote pastes: the image is read now and encoded as a DIB.
        channel
            .process(&wire(&ClipboardPdu::FormatDataRequest(FormatDataRequest {
                format: ClipboardFormatId::CF_DIB,
            })))
            .expect("it decodes");
        let clipboard::Event::Data(data) = next(&mut clipboard).await else {
            panic!("the image is read");
        };
        assert_eq!(dib_decode(data.data()).expect("a DIB"), image);
    }

    /// L69 A5 / R3-dib-alpha-padding: a 32-bit `BI_RGB` DIB from Windows GDI (a Print Screen has
    /// no alpha) keeps its fourth byte as padding, not as transparency: the image pastes opaque.
    #[test]
    fn a_32_bit_rgb_dib_is_opaque() {
        let image = picture();
        let mut dib = dib_encode(&image).expect("it encodes");
        for pixel in dib[40..].as_chunks_mut::<4>().0 {
            pixel[3] = 0;
        }
        assert_eq!(dib_decode(&dib).expect("it decodes"), image);
    }

    /// L69 A5: a `BITMAPV5HEADER`'s `BI_BITFIELDS` masks are validated like a 40-byte header's, so
    /// a channel order this side does not show is refused instead of decoded with the wrong colours.
    #[test]
    fn a_bitmapv5header_with_other_masks_is_refused() {
        let image = picture();
        let rgb = dib_encode(&image).expect("it encodes");
        /// A 124-byte `BITMAPV5HEADER` `BI_BITFIELDS` DIB carrying `rgb`'s pixels.
        fn v5(rgb: &[u8], red: u32, green: u32, blue: u32) -> Vec<u8> {
            let mut dib = vec![0u8; 124];
            dib[0..4].copy_from_slice(&124u32.to_le_bytes());
            dib[4..8].copy_from_slice(&3i32.to_le_bytes());
            dib[8..12].copy_from_slice(&2i32.to_le_bytes());
            dib[12..14].copy_from_slice(&1u16.to_le_bytes());
            dib[14..16].copy_from_slice(&32u16.to_le_bytes());
            dib[16..20].copy_from_slice(&3u32.to_le_bytes());
            dib[40..44].copy_from_slice(&red.to_le_bytes());
            dib[44..48].copy_from_slice(&green.to_le_bytes());
            dib[48..52].copy_from_slice(&blue.to_le_bytes());
            dib.extend_from_slice(&rgb[40..]);
            dib
        }
        let standard = v5(&rgb, 0x00ff_0000, 0x0000_ff00, 0x0000_00ff);
        assert_eq!(dib_decode(&standard).expect("it decodes"), image);
        let swapped = v5(&rgb, 0x0000_00ff, 0x0000_ff00, 0x00ff_0000);
        assert_eq!(dib_decode(&swapped), Err(Failure::Unsupported));
    }
}

/// PRD slice 13b (S15): files on the shared clipboard (R10a–R10c).
mod files_transfer {
    use std::fs;
    use std::sync::Arc;
    use std::time::Duration;

    use ironrdp_cliprdr::pdu::{
        Capabilities, ClipboardFileAttributes, ClipboardFormat, ClipboardFormatId,
        ClipboardFormatName, ClipboardGeneralCapabilityFlags, ClipboardPdu, ClipboardProtocolVersion,
        FileContentsFlags, FileContentsRequest, FileContentsResponse, FileDescriptor,
        FormatDataRequest, OwnedFormatDataResponse, PackedFileList,
    };
    use ironrdp_core::{Encode as _, IntoOwned as _};
    use ironrdp_svc::SvcProcessor as _;

    use crate::rdp::clipboard::{self, Clipboard, SystemClipboard};
    use crate::rdp::files::{
        self, FileFailure, FileShare, LocalFile, RemoteFile, CHUNK, MAX_NAME,
    };

    use super::clipboard::Fake;

    /// A CLIPRDR PDU as it travels on the wire.
    fn wire(pdu: &ClipboardPdu<'_>) -> Vec<u8> {
        let mut buffer = vec![0u8; pdu.size()];
        let written = ironrdp_core::encode(pdu, &mut buffer).expect("the PDU encodes");
        buffer.truncate(written);
        buffer
    }

    /// A format list with the long names both sides negotiate.
    fn format_list(formats: &[ClipboardFormat]) -> Vec<u8> {
        let list = ironrdp_cliprdr::pdu::FormatList::new_unicode(formats, true).expect("a format list");
        wire(&ClipboardPdu::FormatList(list))
    }

    /// The `FileGroupDescriptorW` entry a Windows explorer sends after a copy.
    fn file_list_format() -> ClipboardFormat {
        ClipboardFormat::new(ClipboardFormatId::new(0xC0FE))
            .with_name(ClipboardFormatName::FILE_LIST)
    }

    /// Any response the clipboard thread reports, within 10 s.
    async fn next(clipboard: &mut Clipboard) -> clipboard::Event {
        tokio::time::timeout(Duration::from_secs(10), clipboard.next_event())
            .await
            .expect("the clipboard thread reports within 10 s")
            .expect("the clipboard thread is alive")
    }

    /// A channel whose server negotiated the file clipboard, ready for a copy.
    async fn ready_channel(
        share: &Arc<FileShare>,
    ) -> (ironrdp_cliprdr::CliprdrClient, Clipboard) {
        let mut clipboard =
            Clipboard::start(Box::new(Fake::default()) as Box<dyn SystemClipboard>, share.clone())
                .expect("a thread");
        let mut channel = ironrdp_cliprdr::CliprdrClient::new(clipboard.backend());
        channel
            .process(&wire(&ClipboardPdu::Capabilities(Capabilities::new(
                ClipboardProtocolVersion::V2,
                ClipboardGeneralCapabilityFlags::USE_LONG_FORMAT_NAMES
                    | ClipboardGeneralCapabilityFlags::STREAM_FILECLIP_ENABLED,
            ))))
            .expect("it decodes");
        channel
            .process(&wire(&ClipboardPdu::MonitorReady))
            .expect("it decodes");
        let _ = next(&mut clipboard).await;
        clipboard.take_intents();
        channel
            .process(&wire(&ClipboardPdu::FormatListResponse(
                ironrdp_cliprdr::pdu::FormatListResponse::Ok,
            )))
            .expect("it decodes");
        (channel, clipboard)
    }

    /// A folder with `notes.txt` (5 bytes) and `sub/` holding `b.txt` (3 bytes).
    fn folder() -> tempfile::TempDir {
        let dir = tempfile::tempdir().expect("a scratch folder");
        fs::write(dir.path().join("notes.txt"), b"hello").expect("a file");
        fs::create_dir(dir.path().join("sub")).expect("a folder");
        fs::write(dir.path().join("sub").join("b.txt"), b"abc").expect("a file");
        dir
    }

    /// R10a: a copied folder is offered recursively, each entry at its relative `\`-path.
    #[test]
    fn a_folder_is_offered_with_relative_paths() {
        let dir = folder();
        let root = dir.path().to_str().expect("a UTF-8 path").to_string();
        let files = files::collect_local(&[root]).expect("it lists");
        let names: Vec<(Option<&str>, &str)> = files
            .iter()
            .map(|file| (file.relative.as_deref(), file.name.as_str()))
            .collect();
        let folder_name = dir.path().file_name().and_then(|name| name.to_str()).expect("a name");
        assert_eq!(
            names,
            vec![
                (None, folder_name),
                (Some(folder_name), "notes.txt"),
                (Some(folder_name), "sub"),
                (Some(&format!("{folder_name}\\sub")), "b.txt"),
            ]
        );
        let descriptors: Vec<FileDescriptor> = files.iter().map(LocalFile::descriptor).collect();
        assert_eq!(descriptors[1].name, "notes.txt");
        assert_eq!(
            descriptors[1].file_size,
            Some(5),
            "a file carries its size"
        );
        assert_eq!(descriptors[1].relative_path.as_deref(), Some(folder_name));
        assert!(
            descriptors[2]
                .attributes
                .is_some_and(|attributes| attributes.contains(ClipboardFileAttributes::DIRECTORY)),
            "a folder is named as one"
        );
        assert_eq!(descriptors[3].relative_path.as_deref(), Some(&format!("{folder_name}\\sub")[..]));
    }

    /// R10a §9: only absolute local paths are offered, and a link is never followed (so a copied
    /// folder cannot pull in a file the user did not choose, nor loop).
    #[test]
    fn only_absolute_paths_are_offered_and_links_are_not_followed() {
        assert_eq!(
            files::collect_local(&["relative/notes.txt".to_string()]),
            Err(FileFailure::NotLocal)
        );
        assert_eq!(
            files::collect_local(&["".to_string()]),
            Err(FileFailure::NotLocal)
        );
        let missing_dir = folder();
        let missing = missing_dir.path().join("does-not-exist-hopefully");
        assert_eq!(
            files::collect_local(&[missing.to_str().expect("a path").to_string()]),
            Err(FileFailure::Missing)
        );
        #[cfg(unix)]
        {
            let dir = folder();
            std::os::unix::fs::symlink("/etc", dir.path().join("link")).expect("a link");
            let files = files::collect_local(&[dir.path().to_str().expect("a path").to_string()])
                .expect("it lists");
            assert!(
                files.iter().all(|file| file.name != "link"),
                "the link is skipped: {:?}",
                files.iter().map(|file| &file.name).collect::<Vec<_>>()
            );
        }
    }

    /// R10a §9: only the files of the current offer are served, and only ranges inside them.
    #[test]
    fn a_size_and_a_range_come_from_the_offered_file_only() {
        let dir = folder();
        let notes = dir.path().join("notes.txt");
        let share = FileShare::new();
        let files = files::collect_local(&[notes.to_str().expect("a path").to_string()])
            .expect("it lists");
        share.offer(files);
        let size = share.serve(&request(1, 0, FileContentsFlags::SIZE, 0, 8));
        assert_eq!(size.data_as_size().expect("a size"), 5);
        let range = share.serve(&request(2, 0, FileContentsFlags::RANGE, 1, 3));
        assert_eq!(range.data(), b"ell");
        // An index this side never offered is refused.
        assert!(share.serve(&request(3, 4, FileContentsFlags::RANGE, 0, 3)).is_error());
        // A range that starts at the end has nothing left to read: it is a tail of no bytes, and
        // a failure here aborts the remote's copy, so it is answered as such.
        let at_end = share.serve(&request(4, 0, FileContentsFlags::RANGE, 5, 8));
        assert!(!at_end.is_error(), "nothing left is not a failure");
        assert!(at_end.data().is_empty(), "no bytes left to serve");
        // Progress: the bytes served so far, and that the file did not finish.
        let view = share.view();
        let transfer = view.transfer.expect("the offer is a transfer");
        assert_eq!(transfer.direction, "offer");
        assert_eq!(transfer.files, 1);
        assert_eq!(transfer.bytes, 5);
        assert_eq!(transfer.bytes_done, 3);
        assert_eq!(transfer.files_done, 0);
        assert_eq!(transfer.failed, None, "nothing was refused");
        // A range longer than the file is not a failure: `cbRequested` is a maximum, so what is
        // left of the file is the answer, and it finishes it.
        let tail = share.serve(&request(5, 0, FileContentsFlags::RANGE, 3, 9));
        assert!(!tail.is_error(), "the short tail is served, not refused");
        assert_eq!(tail.data(), b"lo", "only the bytes the file still holds");
        let view = share.view();
        let transfer = view.transfer.expect("the offer");
        assert_eq!(transfer.bytes_done, 5);
        assert_eq!(transfer.files_done, 1);
    }

    /// R10a: the Windows Explorer paste that used to abort. A 356342-byte file, a first chunk of
    /// 262144 bytes, then a second `cbRequested` of 262144 with only 94198 bytes left: the tail is
    /// served, and the transfer finishes instead of ending in a failure response.
    #[test]
    fn a_tail_shorter_than_the_request_is_served_not_refused() {
        let dir = tempfile::tempdir().expect("a scratch folder");
        let photo = dir.path().join("photo.png");
        let size = 356_342u64;
        fs::write(&photo, vec![9u8; size as usize]).expect("a file");
        let share = FileShare::new();
        let files = files::collect_local(&[photo.to_str().expect("a path").to_string()])
            .expect("it lists");
        share.offer(files);
        let first = share.serve(&request(1, 0, FileContentsFlags::RANGE, 0, 262_144));
        assert_eq!(first.data().len(), 262_144, "the first chunk");
        // The remote asks for another whole chunk although 94198 bytes are left.
        let second = share.serve(&request(2, 0, FileContentsFlags::RANGE, 262_144, 262_144));
        assert!(!second.is_error(), "the short tail is not a failure");
        assert_eq!(second.data().len(), 94_198, "only what the file still holds");
        assert!(
            second.data().iter().all(|byte| *byte == 9),
            "the tail's own bytes"
        );
        // And the file is complete, so the toast's progress says so.
        let view = share.view();
        let transfer = view.transfer.expect("the offer");
        assert_eq!(transfer.bytes, size);
        assert_eq!(transfer.bytes_done, size);
        assert_eq!(transfer.files_done, 1);
        assert_eq!(transfer.failed, None);
    }

    /// R10a: a request that is still refused (no bytes asked for, or a position the file does not
    /// have) is reported as a failed offer, so the toast ends instead of waiting for a Cancel.
    #[test]
    fn a_refused_request_marks_the_offer_failed() {
        let nothing_asked = {
            let dir = folder();
            let notes = dir.path().join("notes.txt");
            let share = FileShare::new();
            let files = files::collect_local(&[notes.to_str().expect("a path").to_string()])
                .expect("it lists");
            share.offer(files);
            assert!(
                share
                    .serve(&request(1, 0, FileContentsFlags::RANGE, 0, 0))
                    .is_error(),
                "a request of no bytes is refused"
            );
            share.view()
        };
        let transfer = nothing_asked.transfer.expect("the offer");
        assert_eq!(transfer.failed, Some("refused"), "the toast can say why");
        assert_eq!(transfer.bytes_done, 0, "nothing was served");

        let dir = folder();
        let notes = dir.path().join("notes.txt");
        let share = FileShare::new();
        let files = files::collect_local(&[notes.to_str().expect("a path").to_string()])
            .expect("it lists");
        share.offer(files);
        assert!(
            share
                .serve(&request(2, 0, FileContentsFlags::RANGE, 6, 2))
                .is_error(),
            "a position past the end is refused"
        );
        let view = share.view();
        let transfer = view.transfer.expect("the offer");
        assert_eq!(transfer.failed, Some("refused"));
        assert_eq!(transfer.bytes_done, 0);
        assert_eq!(transfer.files_done, 0);
    }

    /// R10a: cancelling answers every further request with a failure (the toast's Cancel).
    #[test]
    fn a_cancelled_offer_refuses_every_request() {
        let dir = folder();
        let notes = dir.path().join("notes.txt");
        let share = FileShare::new();
        let files = files::collect_local(&[notes.to_str().expect("a path").to_string()])
            .expect("it lists");
        share.offer(files);
        share.cancel();
        assert!(
            share
                .serve(&request(7, 0, FileContentsFlags::SIZE, 0, 8))
                .is_error()
        );
        assert!(
            share
                .serve(&request(8, 0, FileContentsFlags::RANGE, 0, 2))
                .is_error()
        );
        let view = share.view();
        assert!(view.transfer.expect("the offer").cancelled);
    }

    /// R10a: the remote's `FileGroupDescriptorW` request is answered by the channel from the offer,
    /// not from this side's clipboard formats, and the offer's intent is what it uses.
    #[tokio::test]
    async fn the_offer_travels_as_a_file_list_and_is_served_on_request() {
        use crate::rdp::clipboard::Intent;

        let dir = folder();
        let notes = dir.path().join("notes.txt");
        let share = Arc::new(FileShare::new());
        let (mut channel, mut clipboard) = ready_channel(&share).await;
        let files = files::collect_local(&[notes.to_str().expect("a path").to_string()])
            .expect("it lists");
        let answer = share.offer(files);
        let intents = clipboard.take_intents();
        let [Intent::FileCopy(descriptors)] = &intents[..] else {
            panic!("the offer is a file copy: {intents:?}");
        };
        let messages = channel
            .initiate_file_copy(descriptors.clone())
            .expect("the file list advertises");
        assert!(
            !Vec::<ironrdp_svc::SvcMessage>::from(messages).is_empty(),
            "a FormatList goes out"
        );
        // The remote pastes: its request for this side's file list is answered by the channel.
        let replies = channel
            .process(&wire(&ClipboardPdu::FormatDataRequest(FormatDataRequest {
                format: ClipboardFormatId::new(0xC0FE),
            })))
            .expect("it decodes");
        assert_eq!(replies.len(), 1, "the stored file list is the answer");
        // The remote pulls the file: the request reaches the backend, which serves it from disk.
        channel
            .process(&wire(&ClipboardPdu::FileContentsRequest(request(
                9,
                0,
                FileContentsFlags::SIZE,
                0,
                8,
            ))))
            .expect("it decodes");
        let intents = clipboard.take_intents();
        let [Intent::FileContents(size)] = &intents[..] else {
            panic!("a SIZE answer: {intents:?}");
        };
        assert_eq!(size.data_as_size().expect("a size"), 5);
        // And the format list's answer is what a drop waits for (R10b).
        channel
            .process(&wire(&ClipboardPdu::FormatListResponse(
                ironrdp_cliprdr::pdu::FormatListResponse::Ok,
            )))
            .expect("it decodes");
        assert!(
            tokio::time::timeout(Duration::from_secs(1), answer)
                .await
                .expect("the answer arrives")
                .expect("the sender lives"),
            "the remote accepted the file list"
        );
    }

    /// R10c: the remote's file list is downloaded into the chosen folder with sanitized names, and
    /// an existing file is never overwritten.
    #[tokio::test]
    async fn saving_the_remotes_files_uses_sanitized_names_and_never_overwrites() {
        use crate::rdp::clipboard::Intent;

        let target = tempfile::tempdir().expect("a scratch folder");
        // A file with the name the remote offers: it must not be replaced.
        fs::write(target.path().join("notes.txt"), b"mine").expect("a file");
        let share = Arc::new(FileShare::new());
        let (mut channel, mut clipboard) = ready_channel(&share).await;
        channel
            .process(&format_list(&[file_list_format()]))
            .expect("it decodes");
        assert!(share.view().remote_files, "the tab offers Save copied files…");
        assert!(
            clipboard.take_intents().is_empty(),
            "nothing is downloaded until the user asks"
        );
        // The user chose the folder: the download asks for the remote's file list first.
        let backend = channel
            .downcast_backend_mut::<clipboard::Backend>()
            .expect("the backend this side built");
        assert!(backend.start_save(target.path().to_path_buf()));
        let intents = clipboard.take_intents();
        let [Intent::Paste(format)] = &intents[..] else {
            panic!("the remote's file list is asked for: {intents:?}");
        };
        channel.initiate_paste(*format).expect("a request");
        // The remote answers with a file list: `notes.txt` and `sub/b.txt`.
        let list = PackedFileList {
            files: vec![
                FileDescriptor::new("notes.txt")
                    .with_attributes(ClipboardFileAttributes::ARCHIVE)
                    .with_file_size(5),
                FileDescriptor::new("sub")
                    .with_attributes(ClipboardFileAttributes::DIRECTORY),
                FileDescriptor::new("b.txt")
                    .with_relative_path("sub")
                    .with_attributes(ClipboardFileAttributes::ARCHIVE)
                    .with_file_size(3),
            ],
        };
        let response = OwnedFormatDataResponse::new_file_list(&list).expect("a file list");
        channel
            .process(&wire(&ClipboardPdu::FormatDataResponse(response)))
            .expect("it decodes");
        // Then every SIZE and RANGE the download asks for is answered, as the remote would (index
        // 1 is the folder, which is created and never pulled).
        let contents: [&[u8]; 3] = [b"hello", b"", b"abc"];
        for _ in 0..40 {
            let intents = clipboard.take_intents();
            if intents.is_empty() {
                break;
            }
            for intent in intents {
                let Intent::FileRequest(request) = intent else {
                    panic!("only file requests: {intent:?}");
                };
                channel.request_file_contents(request.clone()).expect("registered");
                let data = if request.flags.contains(FileContentsFlags::SIZE) {
                    FileContentsResponse::new_size_response(
                        request.stream_id,
                        contents[request.index as usize].len() as u64,
                    )
                } else {
                    let start = request.position as usize;
                    let end = (start + request.requested_size as usize)
                        .min(contents[request.index as usize].len());
                    FileContentsResponse::new_data_response(
                        request.stream_id,
                        contents[request.index as usize][start..end].to_vec(),
                    )
                };
                channel
                    .process(&wire(&ClipboardPdu::FileContentsResponse(data.into_owned())))
                    .expect("it decodes");
            }
        }
        assert_eq!(
            fs::read(target.path().join("notes.txt")).expect("the untouched file"),
            b"mine",
            "an existing file is never overwritten"
        );
        assert_eq!(
            fs::read(target.path().join("notes (1).txt")).expect("the saved file"),
            b"hello"
        );
        assert_eq!(
            fs::read(target.path().join("sub").join("b.txt")).expect("the saved file"),
            b"abc"
        );
        let view = share.view();
        let transfer = view.transfer.expect("the download");
        assert_eq!(transfer.direction, "download");
        assert_eq!(transfer.files, 2);
        assert_eq!(transfer.files_done, 2);
        assert_eq!(transfer.bytes_done, 8);
        assert_eq!(transfer.failed, None);
    }

    /// PRD §9: remote names are untrusted. Traversal, absolute paths, drive letters, device names,
    /// control characters and names over 255 bytes are refused, and nothing is written outside.
    #[test]
    fn remote_names_that_escape_the_folder_are_refused() {
        let root = std::path::Path::new("/tmp/target");
        let remote = |name: &str, relative: Option<&str>| RemoteFile {
            name: name.to_string(),
            relative: relative.map(str::to_string),
            size: 1,
            is_dir: false,
        };
        for bad in ["..", ".", "", "CON", "con.txt", "NUL", "C:", "a\\b", "a/b", "a\0b", "a\u{7}b", "trailing ", "trailing."] {
            assert_eq!(files::safe_component(bad), None, "{bad:?} is refused");
        }
        assert_eq!(files::safe_component(&"a".repeat(MAX_NAME + 1)), None);
        assert_eq!(files::safe_component("notes.txt"), Some("notes.txt"));
        assert_eq!(files::destination(root, &remote("passwd", Some(".."))), None);
        assert_eq!(files::destination(root, &remote("passwd", Some("/etc"))), None);
        assert_eq!(
            files::destination(root, &remote("notes.txt", Some("sub"))),
            Some(root.join("sub").join("notes.txt"))
        );
    }

    /// R10c: cancelling a download stops it immediately, and says so.
    #[tokio::test]
    async fn a_cancelled_download_stops() {
        let target = tempfile::tempdir().expect("a scratch folder");
        let share = Arc::new(FileShare::new());
        let (mut channel, _clipboard) = ready_channel(&share).await;
        channel
            .process(&format_list(&[file_list_format()]))
            .expect("it decodes");
        assert!(!share.set_remote_list(
            vec![RemoteFile {
                name: "notes.txt".to_string(),
                relative: None,
                size: 5,
                is_dir: false,
            }],
            None
        ));
        share.begin_download(target.path().to_path_buf());
        assert!(share.download_request().is_some(), "it starts with a SIZE");
        share.cancel();
        assert!(
            share.download_request().is_none(),
            "nothing more is asked for"
        );
        let view = share.view();
        assert!(view.transfer.expect("the download").cancelled);
    }

    /// R10a/R10c: an offer or a save queued while the wire is idle wakes the session loop, so it is
    /// written at once instead of waiting for the remote's next PDU.
    #[tokio::test]
    async fn a_queued_transfer_wakes_the_session_loop() {
        use crate::rdp::clipboard::Event;

        let dir = folder();
        let notes = dir.path().join("notes.txt");
        let share = Arc::new(FileShare::new());
        let (mut channel, mut clipboard) = ready_channel(&share).await;
        let files = files::collect_local(&[notes.to_str().expect("a path").to_string()])
            .expect("it lists");
        let _answer = share.offer(files);
        assert!(
            matches!(next(&mut clipboard).await, Event::Wake),
            "the offer wakes the loop"
        );
        // The drain the wake causes is what writes the file list.
        let intents = clipboard.take_intents();
        assert!(matches!(intents[..], [crate::rdp::clipboard::Intent::FileCopy(_)]));
        let target = tempfile::tempdir().expect("a scratch folder");
        share.request_save(target.path().to_path_buf());
        assert!(
            matches!(next(&mut clipboard).await, Event::Wake),
            "the save wakes the loop"
        );
        assert!(matches!(
            clipboard.take_intents()[..],
            [crate::rdp::clipboard::Intent::SaveFiles(_)]
        ));
        channel.initiate_copy(&[]).expect("the channel still works");
    }

    /// R10a: the size and range requests a test sends, by their wire fields.
    fn request(
        stream: u32,
        index: i32,
        flags: FileContentsFlags,
        position: u64,
        size: u32,
    ) -> FileContentsRequest {
        FileContentsRequest {
            stream_id: stream,
            index,
            flags,
            position,
            requested_size: size,
            data_id: None,
        }
    }

    /// PRD §9 (L71): a folder of the chosen destination that is already a symbolic link must not
    /// take the download out of it: nothing is written through it.
    #[test]
    fn a_symlinked_subfolder_does_not_escape_the_destination() {
        let outside = tempfile::tempdir().expect("a scratch folder");
        let target = tempfile::tempdir().expect("a scratch folder");
        if link_dir(outside.path(), &target.path().join("sub")).is_err() {
            // No symlink support (or no privilege for one): the branch cannot be built here.
            return;
        }
        let share = FileShare::new();
        assert!(!share.set_remote_list(
            vec![RemoteFile {
                name: "notes.txt".to_string(),
                relative: Some("sub".to_string()),
                size: 5,
                is_dir: false,
            }],
            None
        ));
        assert!(share.begin_download(target.path().to_path_buf()));
        let size = share.download_request().expect("the SIZE of the file");
        assert!(
            share
                .on_download_response(&FileContentsResponse::new_size_response(size.stream_id, 5))
                .is_none(),
            "nothing more is asked for"
        );
        let transfer = share.view().transfer.expect("the download");
        assert_eq!(transfer.failed, Some("name"), "the link is refused as a name");
        assert!(
            fs::read_dir(outside.path())
                .expect("the folder outside")
                .next()
                .is_none(),
            "nothing was written through the link"
        );
    }

    /// L71/S18: a regular file where an ancestor folder of the download belongs is refused as a
    /// name, with nothing written through or beside it.
    #[test]
    fn a_file_where_a_folder_belongs_is_refused() {
        let target = tempfile::tempdir().expect("a scratch folder");
        let blocker = target.path().join("sub");
        fs::write(&blocker, b"not a folder").expect("a file");
        let share = FileShare::new();
        assert!(!share.set_remote_list(
            vec![RemoteFile {
                name: "notes.txt".to_string(),
                relative: Some("sub".to_string()),
                size: 5,
                is_dir: false,
            }],
            None
        ));
        assert!(share.begin_download(target.path().to_path_buf()));
        let size = share.download_request().expect("the SIZE of the file");
        assert!(
            share
                .on_download_response(&FileContentsResponse::new_size_response(size.stream_id, 5))
                .is_none(),
            "nothing more is asked for"
        );
        assert_eq!(
            share.view().transfer.expect("the download").failed,
            Some("name"),
            "the file in the folder's place is refused as a name"
        );
        let meta = fs::symlink_metadata(&blocker).expect("the file is still there");
        assert!(meta.is_file(), "the file was left as a file");
        assert_eq!(
            fs::read(&blocker).expect("the file"),
            b"not a folder".to_vec(),
            "its bytes were not touched"
        );
    }

    /// L71/S18: a symbolic link to a file as an ancestor of the download is refused as a name, so
    /// nothing is ever written through it.
    #[test]
    fn a_symlinked_file_as_ancestor_is_refused() {
        let outside = tempfile::tempdir().expect("a scratch folder");
        let target = tempfile::tempdir().expect("a scratch folder");
        let real = outside.path().join("real.txt");
        fs::write(&real, b"keep").expect("a file");
        if link_file(&real, &target.path().join("sub")).is_err() {
            // No symlink support (or no privilege for one): the branch cannot be built here.
            return;
        }
        let share = FileShare::new();
        assert!(!share.set_remote_list(
            vec![RemoteFile {
                name: "notes.txt".to_string(),
                relative: Some("sub".to_string()),
                size: 5,
                is_dir: false,
            }],
            None
        ));
        assert!(share.begin_download(target.path().to_path_buf()));
        let size = share.download_request().expect("the SIZE of the file");
        assert!(
            share
                .on_download_response(&FileContentsResponse::new_size_response(size.stream_id, 5))
                .is_none(),
            "nothing more is asked for"
        );
        assert_eq!(
            share.view().transfer.expect("the download").failed,
            Some("name"),
            "the link is refused as a name"
        );
        assert_eq!(
            fs::read(&real).expect("the file outside"),
            b"keep".to_vec(),
            "nothing was written through the link"
        );
        assert_eq!(
            fs::read_dir(outside.path())
                .expect("the folder outside")
                .count(),
            1,
            "no file appeared beside the link's target"
        );
    }

    /// L71/S18: a deeper symbolic link (`sub/inner`) below the destination is refused as a name,
    /// even when the folders above it are real, so nothing is written outside.
    #[test]
    fn a_deeper_symlinked_ancestor_is_refused() {
        let outside = tempfile::tempdir().expect("a scratch folder");
        let target = tempfile::tempdir().expect("a scratch folder");
        let sub = target.path().join("sub");
        fs::create_dir(&sub).expect("a real folder");
        if link_dir(outside.path(), &sub.join("inner")).is_err() {
            // No symlink support (or no privilege for one): the branch cannot be built here.
            return;
        }
        let share = FileShare::new();
        assert!(!share.set_remote_list(
            vec![RemoteFile {
                name: "notes.txt".to_string(),
                relative: Some("sub/inner".to_string()),
                size: 5,
                is_dir: false,
            }],
            None
        ));
        assert!(share.begin_download(target.path().to_path_buf()));
        let size = share.download_request().expect("the SIZE of the file");
        assert!(
            share
                .on_download_response(&FileContentsResponse::new_size_response(size.stream_id, 5))
                .is_none(),
            "nothing more is asked for"
        );
        assert_eq!(
            share.view().transfer.expect("the download").failed,
            Some("name"),
            "the deeper link is refused as a name"
        );
        assert!(
            fs::read_dir(outside.path())
                .expect("the folder outside")
                .next()
                .is_none(),
            "nothing was written through the deeper link"
        );
    }

    /// A symbolic link to a folder at `path`; an error where this machine cannot make one.
    fn link_dir(to: &std::path::Path, path: &std::path::Path) -> std::io::Result<()> {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(to, path)
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_dir(to, path)
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = (to, path);
            Err(std::io::Error::from(std::io::ErrorKind::Unsupported))
        }
    }

    /// A symbolic link to a file at `path`; an error where this machine cannot make one.
    fn link_file(to: &std::path::Path, path: &std::path::Path) -> std::io::Result<()> {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(to, path)
        }
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(to, path)
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = (to, path);
            Err(std::io::Error::from(std::io::ErrorKind::Unsupported))
        }
    }

    /// L71: the transfer's two directions cancel apart: stopping a save leaves the file list the
    /// user dropped (or is pasting) being served.
    #[test]
    fn cancelling_a_download_leaves_the_offer_alone() {
        let dir = folder();
        let notes = dir.path().join("notes.txt");
        let share = FileShare::new();
        let files = files::collect_local(&[notes.to_str().expect("a path").to_string()])
            .expect("it lists");
        share.offer(files);
        let target = tempfile::tempdir().expect("a scratch folder");
        assert!(!share.set_remote_list(
            vec![RemoteFile {
                name: "b.txt".to_string(),
                relative: None,
                size: 3,
                is_dir: false,
            }],
            None
        ));
        assert!(share.begin_download(target.path().to_path_buf()));
        assert!(share.download_request().is_some(), "the save starts");
        share.cancel();
        assert!(share.download_request().is_none(), "the save stops");
        assert!(share.view().transfer.expect("the save").cancelled);
        assert!(
            !share
                .serve(&request(4, 0, FileContentsFlags::RANGE, 0, 2))
                .is_error(),
            "the files of the offer are still served"
        );
    }

    /// PRD §9: the chunk a `RANGE` answers with is bounded, whatever the remote asks for.
    #[test]
    fn a_range_is_answered_in_chunks() {
        let dir = tempfile::tempdir().expect("a scratch folder");
        let big = dir.path().join("big.bin");
        fs::write(&big, vec![7u8; CHUNK as usize + 10]).expect("a file");
        let share = FileShare::new();
        let files = files::collect_local(&[big.to_str().expect("a path").to_string()])
            .expect("it lists");
        share.offer(files);
        let answer = share.serve(&request(1, 0, FileContentsFlags::RANGE, 0, u32::MAX));
        assert_eq!(answer.data().len(), CHUNK as usize, "a chunk, not the file");
        let rest = share.serve(&request(2, 0, FileContentsFlags::RANGE, u64::from(CHUNK), 10));
        assert_eq!(rest.data().len(), 10);
    }
}

/// S19a: Cisco's OpenH264 for Path B, without the network. The archive below is a real bzip2
/// stream (made with `bzip2 -9` at development time, so the test needs no compressor and no
/// download) holding exactly [`OPENH264_PAYLOAD`].
mod cisco_openh264 {
    use std::path::Path;

    use crate::rdp::graphics;
    use crate::rdp::openh264::{self, Blob, MAX_COMPRESSED, MAX_DECOMPRESSED, OpenH264Error};

    /// What the archive holds: a stand-in for the library, 34 bytes.
    const OPENH264_PAYLOAD: &[u8] = b"PlexusTerm OpenH264 test payload\n";

    /// `bzip2 -9` of [`OPENH264_PAYLOAD`]; its decompressed SHA-256 is [`PAYLOAD_SHA256`].
    const OPENH264_BZ2: &[u8] = &[
        66, 90, 104, 57, 49, 65, 89, 38, 83, 89, 76, 127, 246, 146, 0, 0, 4, 223, 128, 0, 16, 64,
        0, 21, 0, 0, 64, 196, 0, 38, 7, 222, 96, 32, 0, 49, 64, 6, 35, 77, 52, 104, 83, 70, 134,
        134, 64, 105, 165, 147, 179, 34, 44, 214, 189, 223, 52, 26, 62, 109, 149, 68, 214, 62, 4,
        22, 138, 124, 93, 201, 20, 225, 66, 65, 49, 255, 218, 72,
    ];

    const PAYLOAD_SHA256: &str = "b7da1b1625e79b61e288e1fe4f933203dc1b7efa265ea901a28c40d65fbc09c5";

    /// The blob this machine installs, with the test archive's digest: the install and the status
    /// then work on the real file name of this platform.
    fn test_blob() -> Blob {
        let platform = openh264::spec().expect("this platform has a pinned OpenH264 blob");
        Blob {
            binary_name: platform.binary_name,
            archive_url: platform.archive_url,
            sha256: PAYLOAD_SHA256,
        }
    }

    fn scratch() -> tempfile::TempDir {
        tempfile::tempdir().expect("a scratch folder")
    }

    /// What a `.bz2` decompresses to no longer matters to the caller: the pin is the digest.
    #[test]
    fn a_verified_archive_installs_the_binary() {
        let scratch = scratch();
        let dir = openh264::folder(scratch.path());
        let blob = test_blob();
        openh264::install_from_bz2_bytes(&dir, OPENH264_BZ2, &blob).expect("it installs");

        let installed = dir.join(blob.binary_name);
        assert_eq!(
            std::fs::read(&installed).expect("the library is there"),
            OPENH264_PAYLOAD
        );
        assert!(
            openh264::status(&dir).installed,
            "a regular file of the pinned name is what counts as installed"
        );
    }

    /// A downloaded library has to be loadable by another process, so it is `0755` on Unix.
    #[cfg(unix)]
    #[test]
    fn the_installed_binary_is_executable_and_the_folder_private() {
        use std::os::unix::fs::PermissionsExt as _;
        let scratch = scratch();
        let dir = openh264::folder(scratch.path());
        let blob = test_blob();
        openh264::install_from_bz2_bytes(&dir, OPENH264_BZ2, &blob).expect("it installs");

        let mode = std::fs::metadata(dir.join(blob.binary_name))
            .expect("the library is there")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o755);
        let folder = std::fs::metadata(&dir)
            .expect("the folder is there")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(folder, 0o700);
    }

    /// A mismatch is the whole point of the pin: nothing is written, so the next session finds no
    /// library to load and keeps AVC disabled.
    #[test]
    fn a_hash_mismatch_installs_nothing() {
        let scratch = scratch();
        let dir = openh264::folder(scratch.path());
        let platform = openh264::spec().expect("a pinned platform");
        let wrong = Blob {
            binary_name: platform.binary_name,
            archive_url: platform.archive_url,
            sha256: "0000000000000000000000000000000000000000000000000000000000000000",
        };
        let err = openh264::install_from_bz2_bytes(&dir, OPENH264_BZ2, &wrong)
            .expect_err("the digest does not match");
        assert!(matches!(err, OpenH264Error::Checksum), "{err:?}");
        assert!(
            !dir.exists() || std::fs::read_dir(&dir).expect("a folder").next().is_none(),
            "no binary and no temporary file is left behind"
        );
        assert!(!openh264::status(&dir).installed);
    }

    /// An archive past the cap is refused before anything is decompressed.
    #[test]
    fn an_archive_over_the_size_cap_is_refused() {
        let scratch = scratch();
        let dir = openh264::folder(scratch.path());
        let huge = vec![0u8; MAX_COMPRESSED + 1];
        let err = openh264::install_from_bz2_bytes(&dir, &huge, &test_blob())
            .expect_err("past the compressed cap");
        assert!(matches!(err, OpenH264Error::TooLarge), "{err:?}");
        assert!(!openh264::status(&dir).installed);
    }

    /// A bzip2 bomb is what the decompressed cap is for: the output stops one byte past it and the
    /// archive is refused, so neither memory nor disk grows with what the stream claims to hold.
    #[test]
    fn a_decompression_bomb_is_refused() {
        let scratch = scratch();
        let dir = openh264::folder(scratch.path());
        // The same small archive, with a cap under what it holds.
        let err = openh264::install_bounded(&dir, OPENH264_BZ2, &test_blob(), MAX_COMPRESSED, 8)
            .expect_err("the output goes past the cap");
        assert!(matches!(err, OpenH264Error::TooLarge), "{err:?}");
        assert!(
            !dir.exists() || std::fs::read_dir(&dir).expect("a folder").next().is_none(),
            "nothing is written"
        );
    }

    /// The caps are the ones the spec names, not whatever a test happened to pass.
    #[test]
    fn the_caps_are_ten_and_twenty_five_mebibytes() {
        assert_eq!(MAX_COMPRESSED, 10 * 1024 * 1024);
        assert_eq!(MAX_DECOMPRESSED, 25 * 1024 * 1024);
    }

    /// Bytes that are not a bzip2 stream are an archive error, never a panic.
    #[test]
    fn garbage_is_an_archive_error() {
        let scratch = scratch();
        let dir = openh264::folder(scratch.path());
        let err = openh264::install_from_bz2_bytes(&dir, b"not a bzip2 stream", &test_blob())
            .expect_err("it cannot decompress");
        assert!(matches!(err, OpenH264Error::Archive), "{err:?}");
    }

    /// Removing puts the session back on AVC disabled, and is safe to repeat.
    #[test]
    fn remove_deletes_the_binary_and_reports_it() {
        let scratch = scratch();
        let dir = openh264::folder(scratch.path());
        let blob = test_blob();
        openh264::install_from_bz2_bytes(&dir, OPENH264_BZ2, &blob).expect("it installs");
        let removed = openh264::remove(&dir).expect("it removes");
        assert!(!removed.installed);
        assert!(!dir.join(blob.binary_name).exists());
        // Nothing installed: still no error.
        assert!(!openh264::remove(&dir).expect("nothing to remove").installed);
    }

    /// A symlink is not a library PlexusTerm installed: it never counts as installed, it is never
    /// followed, and removing never deletes what it points at.
    #[cfg(unix)]
    #[test]
    fn a_symlinked_binary_is_neither_installed_nor_deleted_through() {
        let scratch = scratch();
        let dir = openh264::folder(scratch.path());
        std::fs::create_dir_all(&dir).expect("the folder");
        let blob = test_blob();
        let elsewhere = scratch.path().join("elsewhere.so");
        std::fs::write(&elsewhere, OPENH264_PAYLOAD).expect("a file to point at");
        let link = dir.join(blob.binary_name);
        std::os::unix::fs::symlink(&elsewhere, &link).expect("a symlink");

        assert!(
            !openh264::status(&dir).installed,
            "a link to a library is not an installed library"
        );
        assert!(!openh264::remove(&dir).expect("it removes").installed);
        assert!(
            std::fs::symlink_metadata(&link).is_ok(),
            "the link itself is left alone"
        );
        assert!(elsewhere.exists(), "what it points at is not deleted");
    }

    /// A folder that is a symlink is refused: the install never writes through a link an attacker
    /// (or a stray tool) planted in the app's data folder.
    #[cfg(unix)]
    #[test]
    fn a_symlinked_folder_is_refused() {
        let scratch = scratch();
        let real = scratch.path().join("real");
        std::fs::create_dir_all(&real).expect("the folder");
        let link = scratch.path().join("openh264");
        std::os::unix::fs::symlink(&real, &link).expect("a symlink");

        let err = openh264::install_from_bz2_bytes(&link, OPENH264_BZ2, &test_blob())
            .expect_err("a linked folder is not a folder to install into");
        assert!(matches!(err, OpenH264Error::File { .. }), "{err:?}");
        assert_eq!(
            std::fs::read_dir(&real).expect("the folder").count(),
            0,
            "nothing is written through the link"
        );
    }

    /// Path B degrades instead of failing: no library (or one that does not load) is `None`.
    #[test]
    fn a_missing_or_unloadable_library_is_no_decoder() {
        let scratch = scratch();
        let dir = openh264::folder(scratch.path());
        assert!(
            openh264::try_load_decoder(&dir).is_none(),
            "no library installed"
        );

        // A file of the pinned name that is not Cisco's library: `from_blob_path` refuses the
        // digest, and Path B keeps AVC disabled rather than ending the session.
        let blob = test_blob();
        std::fs::create_dir_all(&dir).expect("the folder");
        std::fs::write(dir.join(blob.binary_name), OPENH264_PAYLOAD).expect("a file");
        assert!(openh264::try_load_decoder(&dir).is_none());
    }

    /// Every pinned row is Cisco's URL of exactly that binary, and a 2.7.0 digest.
    #[test]
    fn every_pinned_blob_is_ciscos_and_named_after_its_binary() {
        assert_eq!(
            openh264::BLOBS.len(),
            6,
            "linux, macos and windows, 64 and 32 bit"
        );
        for (os, arch, blob) in openh264::BLOBS {
            assert_eq!(
                blob.archive_url,
                format!("https://ciscobinary.openh264.org/{}.bz2", blob.binary_name),
                "{os}/{arch}"
            );
            assert!(
                blob.binary_name.contains(openh264::VERSION),
                "{os}/{arch} is not a {} binary: {}",
                openh264::VERSION,
                blob.binary_name
            );
            assert_eq!(blob.sha256.len(), 64, "{os}/{arch}");
            assert!(
                blob.sha256
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
                "{os}/{arch} is not lower-case hex: {}",
                blob.sha256
            );
        }
    }

    /// The table is `openh264-sys2` 0.9.10's `hashes-2.7.0.txt`, row by row: a binary of another
    /// release (or another platform's name) would be refused by `from_blob_path` after the
    /// download, and the user would have downloaded a library that never loads.
    #[test]
    fn the_table_matches_openh264_sys2s_allowlist() {
        let expected = [
            (
                "linux",
                "x86_64",
                "libopenh264-2.7.0-linux64.8.so",
                "1522f873a482923c5ec018a4415e1866898197528828c50f90fd300c94620df3",
            ),
            (
                "linux",
                "aarch64",
                "libopenh264-2.7.0-linux-arm64.8.so",
                "9ac664b0154fd0868491c2a904397b8a05779874c0603b8b1f16ad15de1ffd82",
            ),
            (
                "macos",
                "x86_64",
                "libopenh264-2.7.0-mac-x64.dylib",
                "31d38bcbe9348e9b44ca38dd08fa1e2af79ffce6521276449ef05e3cd39136f4",
            ),
            (
                "macos",
                "aarch64",
                "libopenh264-2.7.0-mac-arm64.dylib",
                "2e1ae3cd10c08328ca03a1f304fd2a1a2a7e5658c6d5a8582101a963f7995ef0",
            ),
            (
                "windows",
                "x86_64",
                "openh264-2.7.0-win64.dll",
                "0ef5e7f3b38753b15c13afa0418d4d7805fa228e6adfd3e425bbf758cff1c288",
            ),
            (
                "windows",
                "x86",
                "openh264-2.7.0-win32.dll",
                "ee34d9606c5cc96cdea694a6bc95ed1b6230b9854689f56c7fa30d211daf48b0",
            ),
        ];
        for (os, arch, name, sha) in expected {
            let blob = openh264::spec_for(os, arch).unwrap_or_else(|| panic!("{os}/{arch}"));
            assert_eq!(blob.binary_name, name, "{os}/{arch}");
            assert_eq!(blob.sha256, sha, "{os}/{arch}");
            assert_eq!(
                blob.archive_url,
                format!("https://ciscobinary.openh264.org/{name}.bz2"),
                "{os}/{arch}"
            );
        }
    }

    /// A platform Cisco publishes nothing for is reported as such, and offers no download.
    #[test]
    fn an_unsupported_platform_offers_no_download() {
        let scratch = scratch();
        let dir = openh264::folder(scratch.path());
        assert!(openh264::spec_for("linux", "riscv64").is_none());
        assert!(openh264::spec_for("freebsd", "x86_64").is_none());
        let status = openh264::status_for("linux", "riscv64", &dir);
        assert!(!status.supported_platform);
        assert!(!status.installed);
        assert_eq!(status.version, openh264::VERSION);
        assert_eq!(status.binary_name, None);
        assert_eq!(status.download_url, None);
    }

    /// What the tab shows before any download: supported, not installed, with the URL it would use.
    #[test]
    fn the_status_before_a_download_names_the_pinned_url() {
        let scratch = scratch();
        let dir = openh264::folder(scratch.path());
        let platform = openh264::spec().expect("a pinned platform");
        let status = openh264::status(&dir);
        assert!(status.supported_platform);
        assert!(!status.installed, "nothing is installed yet");
        assert_eq!(status.version, openh264::VERSION);
        assert_eq!(status.binary_name.as_deref(), Some(platform.binary_name));
        assert_eq!(status.download_url.as_deref(), Some(platform.archive_url));
    }

    /// The library lives next to the rest of the app's own data, under `openh264/`.
    #[test]
    fn the_folder_is_inside_the_app_data_folder() {
        assert_eq!(
            openh264::folder(Path::new("/data/plexusterm")),
            Path::new("/data/plexusterm/openh264")
        );
    }

    // ---- Path B capabilities (S19a)

    /// With a verified decoder, Path B may receive H.264: every version it advertises enables AVC,
    /// and V8.1 (the fallback) asks for AVC420 explicitly. V8 never implies AVC, so it stays as the
    /// last resort that always draws.
    #[test]
    fn with_a_decoder_every_advertised_set_allows_avc() {
        use ironrdp_egfx::pdu::{
            CapabilitiesV10Flags, CapabilitiesV81Flags, CapabilitiesV103Flags,
            CapabilitiesV104Flags, CapabilitiesV107Flags, CapabilitySet,
        };
        let sets = graphics::advertised_capabilities(true);
        assert!(
            matches!(sets.first(), Some(CapabilitySet::V10_7 { .. })),
            "the newest version first: {sets:?}"
        );
        for set in &sets {
            match set {
                CapabilitySet::V10_7 { flags } => {
                    assert!(
                        !flags.contains(CapabilitiesV107Flags::AVC_DISABLED),
                        "{set:?}"
                    );
                    assert!(
                        flags.contains(CapabilitiesV107Flags::SMALL_CACHE),
                        "{set:?}"
                    );
                }
                CapabilitySet::V10_6 { flags }
                | CapabilitySet::V10_5 { flags }
                | CapabilitySet::V10_4 { flags } => {
                    assert!(
                        !flags.contains(CapabilitiesV104Flags::AVC_DISABLED),
                        "{set:?}"
                    );
                    assert!(
                        flags.contains(CapabilitiesV104Flags::SMALL_CACHE),
                        "{set:?}"
                    );
                }
                CapabilitySet::V10_3 { flags } => {
                    assert!(
                        !flags.contains(CapabilitiesV103Flags::AVC_DISABLED),
                        "{set:?}"
                    );
                }
                CapabilitySet::V10_2 { flags } | CapabilitySet::V10 { flags } => {
                    assert!(
                        !flags.contains(CapabilitiesV10Flags::AVC_DISABLED),
                        "{set:?}"
                    );
                }
                CapabilitySet::V8_1 { flags } => {
                    assert!(
                        flags.contains(CapabilitiesV81Flags::AVC420_ENABLED),
                        "{set:?}"
                    );
                }
                CapabilitySet::V8 { .. } => {}
                other => panic!("unexpected version {other:?}"),
            }
        }
        assert!(
            !sets.contains(&CapabilitySet::V10_1),
            "10.1 has no small cache, as without a decoder"
        );
    }

    /// The decoder makes the difference, and nothing else: the same versions, AVC disabled on every
    /// set that can imply it when there is none (L3).
    #[test]
    fn without_a_decoder_the_same_versions_disable_avc() {
        use ironrdp_egfx::pdu::CapabilitySet;
        let with = graphics::advertised_capabilities(true);
        let without = graphics::advertised_capabilities(false);
        assert_eq!(with.len(), without.len());
        for (with, without) in with.iter().zip(without.iter()) {
            assert_eq!(
                std::mem::discriminant(with),
                std::mem::discriminant(without),
                "the same version at the same position"
            );
        }
        assert_ne!(with, without, "the flags are what differ");
        // `GraphicsPipelineClient` filters what a decoder cannot honor, so a set that implies AVC
        // must not be advertised without one.
        assert!(
            !without.iter().any(|set| matches!(
                set,
                CapabilitySet::V8_1 { flags }
                    if flags.contains(ironrdp_egfx::pdu::CapabilitiesV81Flags::AVC420_ENABLED)
            )),
            "{without:?}"
        );
    }
}
