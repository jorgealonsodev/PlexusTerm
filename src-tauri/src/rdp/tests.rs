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
    let conn = full_target().validate().unwrap();
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp3"));
    let plan = plan_launch(&freerdp, &conn, None, password()).unwrap();
    assert_eq!(plan.command().get_program(), "/usr/bin/xfreerdp3");
    assert_eq!(
        args(&plan),
        [
            "/v:desk.example:3390",
            "/u:alice",
            "/d:CORP",
            "/from-stdin:force",
            "/admin",
            "/size:1920x1080",
            "/scale-desktop:150",
            "/network:lan",
            "-clipboard",
            "/sound",
            r"/gateway:g:gw.example:443,u:CORP\gw",
        ]
    );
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
fn freerdp_defaults_and_no_password_means_no_stdin() {
    let conn = host_only().validate().unwrap();
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp"));
    let plan = plan_launch(&freerdp, &conn, None, None).unwrap();
    assert_eq!(
        args(&plan),
        [
            "/v:h.example:3389",
            "/dynamic-resolution",
            "/network:auto",
            "+clipboard",
            "/audio-mode:2",
        ]
    );
    assert!(plan.stdin().is_none());
    assert!(!plan.passes_password());
    // A password without a user name is never sent (FreeRDP would prompt for the name).
    let plan = plan_launch(&freerdp, &conn, None, password()).unwrap();
    assert!(plan.stdin().is_none());
    assert!(!args(&plan).iter().any(|a| a.starts_with("/from-stdin")));
    assert_no_secret_in_argv(&plan);
}

#[test]
fn freerdp_brackets_ipv6_hosts() {
    let conn = target_with("host", "fe80::1".into()).validate().unwrap();
    let freerdp = client(ClientKind::FreeRdp, program("/usr/bin/xfreerdp3"));
    let plan = plan_launch(&freerdp, &conn, None, None).unwrap();
    assert_eq!(args(&plan)[0], "/v:[fe80::1]:3389");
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
    let conn = full_target().validate().unwrap();
    let flatpak = client(
        ClientKind::FreeRdp,
        Launcher::Flatpak {
            flatpak: PathBuf::from("/usr/bin/flatpak"),
            app: "com.freerdp.FreeRDP".into(),
        },
    );
    let plan = plan_launch(&flatpak, &conn, None, password()).unwrap();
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
    let plan = plan_launch(&mstsc, &conn, Some(file), password()).unwrap();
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
    let plan = plan_launch(&mstsc, &conn, Some(file), password()).unwrap();
    assert_eq!(plan.windows_credential().unwrap().username(), "u");
    assert_eq!(args(&plan), [file.to_str().unwrap()]);
    let plan = plan_launch(&mstsc, &conn, Some(file), None).unwrap();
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
        let plan = plan_launch(&client, &conn, Some(file), password()).unwrap();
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
    assert!(plan_launch(&remmina, &conn, None, None).is_err());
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
    assert_eq!(
        launch_dir_in(
            ClientOs::Linux,
            Some(OsString::from("/run/user/1000")),
            Some(data.clone())
        ),
        Some(PathBuf::from("/run/user/1000/plexusterm-rdp"))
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
                Some(OsString::from("/run/user/1000")),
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
    tokio::time::timeout(
        Duration::from_secs(5),
        supervise(
            child,
            Leftovers::new(Some(file.clone()), None),
            CLEANUP_AFTER,
        ),
    )
    .await
    .expect("cleanup waits for the exit, not the 60 s deadline");
    assert!(!file.exists());
    assert_eq!(CLEANUP_AFTER, Duration::from_secs(60));
}

/// A fake FreeRDP that records its argv and stdin, end to end through `launch`.
#[cfg(unix)]
#[tokio::test]
async fn launch_hands_the_password_to_freerdp_on_stdin_only() {
    let bin = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let launch_dir = tempfile::tempdir().unwrap();
    let script = format!(
        "#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\"; done > '{0}/argv'\ncat > '{0}/stdin.tmp'\nmv '{0}/stdin.tmp' '{0}/stdin'\n",
        out.path().display()
    );
    let fake = executable(bin.path(), "xfreerdp3", &script);
    let freerdp = client(ClientKind::FreeRdp, Launcher::Program(fake));
    let conn = full_target().validate().unwrap();
    let launched = launch(&freerdp, &conn, password(), launch_dir.path())
        .await
        .unwrap();
    assert!(launched.credentials);
    let stdin_path = out.path().join("stdin");
    for _ in 0..250 {
        if stdin_path.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        std::fs::read_to_string(&stdin_path).unwrap(),
        format!("{PASSWORD}\n")
    );
    let argv = std::fs::read_to_string(out.path().join("argv")).unwrap();
    assert!(argv.contains("/from-stdin:force"));
    assert!(!argv.contains(PASSWORD));
    // FreeRDP needs no file: nothing was written.
    assert_eq!(std::fs::read_dir(launch_dir.path()).unwrap().count(), 0);
}

/// Remmina gets a private file, which is gone once the client exits.
#[cfg(unix)]
#[tokio::test]
async fn launch_writes_and_then_removes_the_file_for_remmina() {
    let bin = tempfile::tempdir().unwrap();
    let out = tempfile::tempdir().unwrap();
    let launch_root = tempfile::tempdir().unwrap();
    let launch_dir = launch_root.path().join("plexusterm-rdp");
    // Copies the file it was given, with its mode, before exiting.
    let script = format!(
        "#!/bin/sh\ncp -p \"$2\" '{0}/copy.rdp'\nstat -c %a \"$2\" > '{0}/mode'\n",
        out.path().display()
    );
    let fake = executable(bin.path(), "remmina", &script);
    let remmina = client(ClientKind::Remmina, Launcher::Program(fake));
    let conn = full_target().validate().unwrap();
    let launched = launch(&remmina, &conn, password(), &launch_dir)
        .await
        .unwrap();
    assert!(!launched.credentials);
    let mut empty = false;
    for _ in 0..250 {
        if out.path().join("mode").exists() && std::fs::read_dir(&launch_dir).unwrap().count() == 0
        {
            empty = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(empty, "the file is removed once Remmina exits");
    assert_eq!(
        std::fs::read_to_string(out.path().join("mode"))
            .unwrap()
            .trim(),
        "600"
    );
    let copy = std::fs::read_to_string(out.path().join("copy.rdp")).unwrap();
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
