//! Local pseudo-terminal sessions, independent of Tauri so they can be tested directly.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};

use crate::platform;

pub mod pasted_image;
mod shell_integration;
use crate::terminal::{FlowGate, TerminalSink};

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnRequest {
    /// Program to run; missing or blank runs the user's shell (see [`platform::default_shell`]).
    pub program: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    /// Starting directory (`~/` expanded); missing or blank starts in the home directory.
    pub cwd: Option<String>,
    pub cols: u16,
    pub rows: u16,
    /// Settings → Terminal → Shell integration: false starts bash, zsh and fish plain and leaves
    /// the Windows shells only their folder report (no OSC 133 marks). Missing means on.
    #[serde(default = "shell_integration_default")]
    pub shell_integration: bool,
    /// Extra environment for the child, set only by Rust (e.g. `MOSH_KEY`): the frontend
    /// cannot send it.
    #[serde(skip)]
    pub env: ChildEnv,
}

fn shell_integration_default() -> bool {
    true
}

/// Environment variables passed to a child process. `Debug` shows only their names,
/// so values such as `MOSH_KEY` never reach logs or panic messages.
#[derive(Clone, Default)]
pub struct ChildEnv(Vec<(String, String)>);

impl ChildEnv {
    pub fn new(vars: impl IntoIterator<Item = (String, String)>) -> Self {
        Self(vars.into_iter().collect())
    }

    #[cfg(all(test, unix))]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl std::fmt::Debug for ChildEnv {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_list()
            .entries(self.0.iter().map(|(name, _)| name))
            .finish()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum PtyError {
    #[error("unknown terminal session {0}")]
    UnknownSession(u32),
    #[error("{0}")]
    Io(String),
}

impl serde::Serialize for PtyError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

fn io_err(err: impl std::fmt::Display) -> PtyError {
    PtyError::Io(err.to_string())
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: rows.max(1),
        cols: cols.max(1),
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// The program to run: the requested one, or the user's shell when it is missing or blank.
fn program_of(req: &SpawnRequest) -> String {
    match req.program.as_deref().map(str::trim) {
        Some(program) if !program.is_empty() => program.to_string(),
        _ => platform::default_shell(),
    }
}

/// The starting directory: the requested one with a leading `~` expanded, or the home
/// directory when it is missing or blank.
fn cwd_of(req: &SpawnRequest) -> Option<PathBuf> {
    match req.cwd.as_deref().map(str::trim) {
        Some("~") | None => platform::home_dir(),
        Some("") => platform::home_dir(),
        Some(dir) => Some(platform::expand_home(dir)),
    }
}

/// Removes from the shell's environment the variables PlexusTerm set only for its own WebKit.
fn hide_webkit_only_vars(cmd: &mut CommandBuilder, names: &[&str]) {
    for name in names {
        cmd.env_remove(name);
    }
}

struct Session {
    master: Box<dyn MasterPty + Send>,
    /// Input for the session's writer thread: a write may block until the process reads (a large
    /// paste), so it never runs on the caller's thread nor under the sessions lock.
    input: std::sync::mpsc::Sender<Vec<u8>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    /// The child's process id, to read its working folder; None when the system does not give it.
    pid: Option<u32>,
    /// The gate the reader waits on while the webview catches up; closed with the session so a
    /// paused reader still sees the end.
    flow: Option<Arc<FlowGate>>,
}

#[derive(Default)]
pub struct PtyManager {
    next_id: AtomicU32,
    sessions: Mutex<HashMap<u32, Session>>,
    /// Where the shell integration scripts were written; None until then (shells start plain).
    scripts: Mutex<Option<PathBuf>>,
}

impl PtyManager {
    /// Writes the shell integration scripts to `dir` for the shells started from now on; when they
    /// cannot be written, shells keep starting without them.
    pub fn set_scripts_dir(&self, dir: PathBuf) -> std::io::Result<()> {
        shell_integration::install_scripts(&dir)?;
        *self.scripts.lock().unwrap() = Some(dir);
        Ok(())
    }

    pub fn spawn(&self, req: SpawnRequest, sink: impl TerminalSink) -> Result<u32, PtyError> {
        let pair = native_pty_system()
            .openpty(size(req.cols, req.rows))
            .map_err(io_err)?;

        let program = program_of(&req);
        let mut cmd = CommandBuilder::new(&program);
        hide_webkit_only_vars(&mut cmd, platform::webkit_only_vars());
        // Windows has no way to read PowerShell's folder: the shells report it with each prompt.
        // bash and zsh mark their prompt and commands (OSC 133) on Linux and macOS.
        let prompt = std::env::var("PROMPT").ok();
        let prompt_command = std::env::var("PROMPT_COMMAND").ok();
        let zdotdir = std::env::var("ZDOTDIR").ok();
        let scripts = self.scripts.lock().unwrap().clone();
        // Elsewhere the folder of any shell can be read: only bash, zsh and fish get anything.
        let integrated =
            cfg!(windows) || matches!(platform::shell_name(&program), "bash" | "zsh" | "fish");
        let integration = if integrated {
            shell_integration::integration(
                &program,
                &req.args,
                shell_integration::Inherited {
                    prompt: prompt.as_deref(),
                    prompt_command: prompt_command.as_deref(),
                    zdotdir: zdotdir.as_deref(),
                    scripts: shell_integration::ready_scripts(scripts.as_deref()),
                    plain: !req.shell_integration,
                },
            )
        } else {
            shell_integration::Integration::default()
        };
        cmd.args(integration.args.as_deref().unwrap_or(&req.args));
        if let Some(dir) = cwd_of(&req) {
            cmd.cwd(dir);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        // agy started in this terminal gets it as --csrf_token (shell integration), so the bar
        // under the terminal can read its plan usage.
        let agy_token = crate::usage::agy_csrf_token();
        if !agy_token.is_empty() {
            cmd.env("PLEXUS_AGY_CSRF", agy_token);
        }
        for (name, value) in &integration.env {
            cmd.env(name, value);
        }
        for (name, value) in &req.env.0 {
            cmd.env(name, value);
        }

        let mut child = pair.slave.spawn_command(cmd).map_err(io_err)?;
        // Drop our copy of the slave so the reader sees EOF when the child exits.
        drop(pair.slave);

        let mut reader = pair.master.try_clone_reader().map_err(io_err)?;
        let mut writer = pair.master.take_writer().map_err(io_err)?;
        let killer = child.clone_killer();
        let (input, queued) = std::sync::mpsc::channel::<Vec<u8>>();
        // Ends when the session is closed (its sender dropped) or the process stops taking input.
        std::thread::spawn(move || {
            for data in queued {
                if writer
                    .write_all(&data)
                    .and_then(|()| writer.flush())
                    .is_err()
                {
                    break;
                }
            }
        });
        let pid = child.process_id();
        let flow = sink.flow();

        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        self.sessions.lock().unwrap().insert(
            id,
            Session {
                master: pair.master,
                input,
                killer,
                pid,
                flow: flow.clone(),
            },
        );

        std::thread::spawn(move || {
            let mut decoder = sink.decoder();
            let mut buf = [0u8; 8192];
            loop {
                if let Some(gate) = &flow {
                    gate.wait_sync();
                }
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        crate::diag::mark("R", n);
                        let text = decoder.push(&buf[..n]);
                        if !text.is_empty() {
                            sink.data(text);
                        }
                    }
                }
            }
            let code = child.wait().ok().map(|status| status.exit_code());
            sink.exit(code);
        });

        Ok(id)
    }

    fn with_session<T>(
        &self,
        id: u32,
        f: impl FnOnce(&mut Session) -> Result<T, PtyError>,
    ) -> Result<T, PtyError> {
        let mut sessions = self.sessions.lock().unwrap();
        let session = sessions.get_mut(&id).ok_or(PtyError::UnknownSession(id))?;
        f(session)
    }

    /// Queues `data` for the process; it is written in order, as the process reads it.
    pub fn write(&self, id: u32, data: &[u8]) -> Result<(), PtyError> {
        crate::diag::mark("W", data.len());
        self.with_session(id, |s| {
            s.input
                .send(data.to_vec())
                .map_err(|_| io_err("the session no longer takes input"))
        })
    }

    pub fn resize(&self, id: u32, cols: u16, rows: u16) -> Result<(), PtyError> {
        self.with_session(id, |s| s.master.resize(size(cols, rows)).map_err(io_err))
    }

    /// The working folder of the session's shell (not of a program it runs), when the system
    /// can tell: `/proc` on Linux, `lsof` on macOS; always None on Windows.
    pub fn cwd(&self, id: u32) -> Result<Option<String>, PtyError> {
        let pid = self.with_session(id, |s| Ok(s.pid))?;
        Ok(pid.and_then(process_cwd))
    }

    /// The working folder of the program in the terminal's foreground (a CLI that moved to a git
    /// worktree), else of its shell: the foreground process group's leader on Linux and macOS;
    /// on Windows, which cannot tell, the shell's (None).
    pub fn program_cwd(&self, id: u32) -> Result<Option<String>, PtyError> {
        #[cfg(unix)]
        {
            let leader = self.with_session(id, |s| Ok(s.master.process_group_leader()))?;
            if let Some(dir) = leader
                .and_then(|pid| u32::try_from(pid).ok())
                .and_then(process_cwd)
            {
                return Ok(Some(dir));
            }
        }
        self.cwd(id)
    }

    /// The name of the program in the terminal's foreground when it is not the shell itself (an AI
    /// CLI such as `claude`), for a DEV tab that cannot tell it from its title; None at the shell's
    /// prompt and on Windows, which cannot tell.
    pub fn foreground_program(&self, id: u32) -> Result<Option<String>, PtyError> {
        #[cfg(unix)]
        {
            let (leader, shell) =
                self.with_session(id, |s| Ok((s.master.process_group_leader(), s.pid)))?;
            let leader = leader.and_then(|pid| u32::try_from(pid).ok());
            if leader.is_none() || leader == shell {
                return Ok(None);
            }
            Ok(leader
                .and_then(process_args)
                .and_then(|args| program_name(&args)))
        }
        #[cfg(not(unix))]
        {
            let _ = id;
            Ok(None)
        }
    }

    /// The file of image `n` an AI CLI in the terminal's foreground stored when it was pasted
    /// (Claude Code's `[Image #N]`), from the CLI's folder and temp folder; None when there is none.
    /// `shell_cwd`, the folder the shell last reported, stands in where the CLI's cannot be read
    /// (Windows).
    pub fn pasted_image(
        &self,
        id: u32,
        n: u32,
        shell_cwd: Option<String>,
    ) -> Result<Option<String>, PtyError> {
        #[cfg(unix)]
        let leader = self
            .with_session(id, |s| Ok(s.master.process_group_leader()))?
            .and_then(|pid| u32::try_from(pid).ok());
        #[cfg(not(unix))]
        let leader: Option<u32> = None;
        let Some(cwd) = self.program_cwd(id)?.or(shell_cwd) else {
            return Ok(None);
        };
        let roots = pasted_image::temp_roots(&[
            leader.and_then(|pid| process_env(pid, "CLAUDE_CODE_TMPDIR")),
            std::env::var("CLAUDE_CODE_TMPDIR").ok(),
        ]);
        Ok(pasted_image::find(&roots, &cwd, n).map(|path| path.to_string_lossy().into_owned()))
    }

    pub fn close(&self, id: u32) -> Result<(), PtyError> {
        let mut session = self
            .sessions
            .lock()
            .unwrap()
            .remove(&id)
            .ok_or(PtyError::UnknownSession(id))?;
        // The process may already be gone; dropping the session closes the PTY either way.
        let _ = session.killer.kill();
        if let Some(gate) = session.flow.take() {
            gate.close();
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
fn process_cwd(pid: u32) -> Option<String> {
    std::fs::read_link(format!("/proc/{pid}/cwd"))
        .ok()
        .map(|dir| dir.to_string_lossy().into_owned())
}

/// One variable of a process's environment (Linux only: elsewhere it cannot be read).
#[cfg(target_os = "linux")]
fn process_env(pid: u32, name: &str) -> Option<String> {
    let environ = std::fs::read(format!("/proc/{pid}/environ")).ok()?;
    let prefix = format!("{name}=");
    environ
        .split(|b| *b == 0)
        .find_map(|entry| entry.strip_prefix(prefix.as_bytes()))
        .map(|value| String::from_utf8_lossy(value).into_owned())
}

#[cfg(not(target_os = "linux"))]
fn process_env(_pid: u32, _name: &str) -> Option<String> {
    None
}

#[cfg(target_os = "macos")]
fn process_cwd(pid: u32) -> Option<String> {
    // `-Fn` prints `p<pid>`, `fcwd` and `n<path>` lines.
    let out = std::process::Command::new("lsof")
        .args(["-a", "-p", &pid.to_string(), "-d", "cwd", "-Fn"])
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|line| line.strip_prefix('n').map(str::to_string))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn process_cwd(_pid: u32) -> Option<String> {
    None
}

/// The program a command line runs, by name: the script an interpreter runs (`node …/codex.js`
/// is `codex`), else the program itself, without its folder or extension.
pub(crate) fn program_name(args: &[String]) -> Option<String> {
    const INTERPRETERS: [&str; 6] = ["node", "nodejs", "bun", "deno", "python", "python3"];
    let base = |arg: &str| -> String {
        let name = arg.rsplit(['/', '\\']).next().unwrap_or(arg);
        let name = name.strip_suffix(".exe").unwrap_or(name);
        ["js", "mjs", "cjs", "py"]
            .iter()
            .find_map(|ext| name.strip_suffix(&format!(".{ext}")))
            .unwrap_or(name)
            .to_string()
    };
    let program = base(args.first()?);
    if INTERPRETERS.contains(&program.as_str()) {
        // `node --flag script.js`: the first argument that is not an option.
        let script = args[1..].iter().find(|arg| !arg.starts_with('-'))?;
        return Some(base(script)).filter(|name| !name.is_empty());
    }
    Some(program).filter(|name| !name.is_empty())
}

#[cfg(target_os = "linux")]
fn process_args(pid: u32) -> Option<Vec<String>> {
    let raw = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let args: Vec<String> = raw
        .split(|byte| *byte == 0)
        .filter(|arg| !arg.is_empty())
        .map(|arg| String::from_utf8_lossy(arg).into_owned())
        .collect();
    (!args.is_empty()).then_some(args)
}

#[cfg(target_os = "macos")]
fn process_args(pid: u32) -> Option<Vec<String>> {
    let out = std::process::Command::new("ps")
        .args(["-o", "args=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    let args: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .split_whitespace()
        .map(str::to_string)
        .collect();
    (!args.is_empty()).then_some(args)
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
fn process_args(_pid: u32) -> Option<Vec<String>> {
    None
}

// The tests run /bin/sh and other Unix programs.
#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::mpsc::{Receiver, Sender, channel};
    use std::time::{Duration, Instant};

    enum Event {
        Data(String),
        Exit(Option<u32>),
    }

    struct TestSink(Sender<Event>);

    impl TerminalSink for TestSink {
        fn data(&self, text: String) {
            let _ = self.0.send(Event::Data(text));
        }
        fn exit(&self, code: Option<u32>) {
            let _ = self.0.send(Event::Exit(code));
        }
    }

    fn sink() -> (TestSink, Receiver<Event>) {
        let (tx, rx) = channel();
        (TestSink(tx), rx)
    }

    fn req(program: &str, args: &[&str]) -> SpawnRequest {
        SpawnRequest {
            program: Some(program.into()),
            args: args.iter().map(|a| a.to_string()).collect(),
            cwd: None,
            cols: 80,
            rows: 24,
            shell_integration: true,
            env: ChildEnv::default(),
        }
    }

    #[test]
    fn shell_integration_is_on_unless_the_request_turns_it_off() {
        let parse = |json: &str| serde_json::from_str::<SpawnRequest>(json).unwrap();
        assert!(parse(r#"{"cols":80,"rows":24}"#).shell_integration);
        assert!(!parse(r#"{"cols":80,"rows":24,"shellIntegration":false}"#).shell_integration);
    }

    #[test]
    fn extra_environment_reaches_the_process() {
        let mgr = PtyManager::default();
        let (s, rx) = sink();
        let mut request = req("/bin/sh", &["-c", "echo \"value=$PLEXUS_TEST_VAR\""]);
        request.env = ChildEnv::new([("PLEXUS_TEST_VAR".into(), "abc123".into())]);
        mgr.spawn(request, s).unwrap();
        let (out, _) = wait_for(&rx, "value=abc123");
        assert!(out.contains("value=abc123"), "output was {out:?}");
    }

    #[test]
    fn local_shells_get_the_token_agy_serves_its_usage_with() {
        let token = crate::usage::agy_csrf_token();
        assert_eq!(token.len(), 32);
        assert!(token.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(crate::usage::agy_csrf_token(), token);
        let mgr = PtyManager::default();
        let (s, rx) = sink();
        mgr.spawn(req("/bin/sh", &["-c", "echo \"agy=$PLEXUS_AGY_CSRF\""]), s)
            .unwrap();
        let expected = format!("agy={token}");
        let (out, _) = wait_for(&rx, &expected);
        assert!(out.contains(&expected), "output was {out:?}");
    }

    #[test]
    fn variables_set_only_for_webkit_are_removed_from_the_shell() {
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.env("__EGL_VENDOR_LIBRARY_FILENAMES", "/mesa.json");
        cmd.env("KEPT", "1");
        hide_webkit_only_vars(&mut cmd, &["__EGL_VENDOR_LIBRARY_FILENAMES"]);
        assert_eq!(cmd.get_env("__EGL_VENDOR_LIBRARY_FILENAMES"), None);
        assert_eq!(cmd.get_env("KEPT"), Some(std::ffi::OsStr::new("1")));
    }

    #[test]
    fn extra_environment_is_never_read_from_the_frontend_nor_shown_in_debug() {
        let request: SpawnRequest =
            serde_json::from_str(r#"{ "cols": 80, "rows": 24, "env": { "MOSH_KEY": "x" } }"#)
                .unwrap();
        assert!(request.env.is_empty());
        let mut request = req("/bin/true", &[]);
        request.env = ChildEnv::new([("MOSH_KEY".into(), "s3cr3t-value".into())]);
        let debug = format!("{request:?}");
        assert!(debug.contains("MOSH_KEY"), "{debug}");
        assert!(!debug.contains("s3cr3t-value"), "{debug}");
    }

    fn home() -> String {
        std::env::var("HOME").unwrap()
    }

    #[test]
    fn a_starting_directory_with_a_tilde_starts_in_the_home_directory() {
        for cwd in ["~", "~/"] {
            let mgr = PtyManager::default();
            let (s, rx) = sink();
            let mut request = req("/bin/sh", &["-c", "echo \"cwd=$(pwd -P)\""]);
            request.cwd = Some(cwd.into());
            mgr.spawn(request, s).unwrap();
            let expected = format!("cwd={}", std::fs::canonicalize(home()).unwrap().display());
            let (out, _) = wait_for(&rx, &expected);
            assert!(out.contains(&expected), "{cwd}: output was {out:?}");
        }
    }

    #[test]
    fn a_blank_program_or_directory_keeps_the_defaults() {
        let request: SpawnRequest = serde_json::from_str(
            r#"{ "program": "  ", "args": [], "cwd": " ", "cols": 80, "rows": 24 }"#,
        )
        .unwrap();
        assert_eq!(program_of(&request), platform::default_shell());
        assert_eq!(cwd_of(&request), platform::home_dir());
    }

    fn args(line: &str) -> Vec<String> {
        line.split(' ').map(str::to_string).collect()
    }

    #[test]
    fn names_the_program_or_the_script_an_interpreter_runs() {
        assert_eq!(
            program_name(&args("claude --resume 1234")).as_deref(),
            Some("claude")
        );
        assert_eq!(
            program_name(&args("/home/me/.local/bin/claude")).as_deref(),
            Some("claude")
        );
        assert_eq!(
            program_name(&args(
                "node --no-warnings /usr/lib/node_modules/@openai/codex/bin/codex.js resume"
            ))
            .as_deref(),
            Some("codex")
        );
        assert_eq!(program_name(&args("python3 -m")).as_deref(), None);
        assert_eq!(
            program_name(&args("C:\\tools\\opencode.exe")).as_deref(),
            Some("opencode")
        );
        assert_eq!(program_name(&[]), None);
    }

    #[test]
    fn names_no_program_at_the_shell_prompt() {
        let mgr = PtyManager::default();
        let (s, _rx) = sink();
        let id = mgr.spawn(req("/bin/sleep", &["3"]), s).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        // The terminal's own process is the shell: nothing runs in front of it.
        assert_eq!(mgr.foreground_program(id).unwrap(), None);
        mgr.close(id).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn names_the_program_a_shell_runs_in_its_foreground() {
        let mgr = PtyManager::default();
        let (s, rx) = sink();
        let id = mgr.spawn(req("/bin/bash", &["--norc", "-i"]), s).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        mgr.write(id, b"exec 2>/dev/null; sleep 5\r").unwrap();
        let started = Instant::now();
        let mut seen = None;
        while started.elapsed() < Duration::from_secs(4) {
            seen = mgr.foreground_program(id).unwrap();
            if seen.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(seen.as_deref(), Some("sleep"));
        mgr.close(id).unwrap();
        drop(rx);
    }

    #[test]
    fn a_program_that_does_not_exist_is_an_error() {
        let mgr = PtyManager::default();
        let (s, _rx) = sink();
        let err = mgr
            .spawn(req("/nonexistent/plexus-shell", &[]), s)
            .unwrap_err();
        assert!(matches!(err, PtyError::Io(_)), "{err:?}");
    }

    /// Collects output until `needle` appears or the process exits.
    fn wait_for(rx: &Receiver<Event>, needle: &str) -> (String, Option<Option<u32>>) {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut out = String::new();
        while Instant::now() < deadline {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(Event::Data(t)) => {
                    out.push_str(&t);
                    if !needle.is_empty() && out.contains(needle) {
                        return (out, None);
                    }
                }
                Ok(Event::Exit(code)) => return (out, Some(code)),
                Err(_) => {}
            }
        }
        (out, None)
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn cwd_follows_the_shell_folder() {
        let dir = tempfile::tempdir().unwrap();
        let inner = dir.path().join("inner");
        std::fs::create_dir(&inner).unwrap();
        let mgr = PtyManager::default();
        let (s, rx) = sink();
        let mut request = req("/bin/sh", &[]);
        request.cwd = Some(dir.path().to_string_lossy().into_owned());
        let id = mgr.spawn(request, s).unwrap();
        let start = std::fs::canonicalize(dir.path()).unwrap();
        assert_eq!(
            mgr.cwd(id).unwrap(),
            Some(start.to_string_lossy().into_owned())
        );
        mgr.write(id, b"cd inner; echo moved-$((40+2))\n").unwrap();
        wait_for(&rx, "moved-42");
        let moved = std::fs::canonicalize(&inner).unwrap();
        assert_eq!(
            mgr.cwd(id).unwrap(),
            Some(moved.to_string_lossy().into_owned())
        );
        mgr.close(id).unwrap();
        assert!(matches!(mgr.cwd(id), Err(PtyError::UnknownSession(_))));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn program_cwd_follows_the_program_in_the_foreground() {
        let dir = tempfile::tempdir().unwrap();
        let inner = dir.path().join("inner");
        std::fs::create_dir(&inner).unwrap();
        let mgr = PtyManager::default();
        let (s, rx) = sink();
        // An interactive shell gives each command line a process group of its own.
        let mut request = req("/bin/sh", &["-i"]);
        request.cwd = Some(dir.path().to_string_lossy().into_owned());
        let id = mgr.spawn(request, s).unwrap();
        let start = std::fs::canonicalize(dir.path()).unwrap();
        let moved = std::fs::canonicalize(&inner).unwrap();
        mgr.write(id, b"echo ready-$((40+2))\n").unwrap();
        wait_for(&rx, "ready-42");
        // At the prompt, the shell itself.
        assert_eq!(
            mgr.program_cwd(id).unwrap(),
            Some(start.to_string_lossy().into_owned())
        );
        mgr.write(id, b"(cd inner && echo in-$((40+2)) && sleep 5)\n")
            .unwrap();
        wait_for(&rx, "in-42");
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut seen = None;
        while Instant::now() < deadline {
            seen = mgr.program_cwd(id).unwrap();
            if seen.as_deref() == Some(&*moved.to_string_lossy()) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(seen, Some(moved.to_string_lossy().into_owned()));
        // The shell's own folder has not changed.
        assert_eq!(
            mgr.cwd(id).unwrap(),
            Some(start.to_string_lossy().into_owned())
        );
        mgr.close(id).unwrap();
    }

    #[test]
    fn streams_output_and_reports_exit_code() {
        let mgr = PtyManager::default();
        let (s, rx) = sink();
        mgr.spawn(req("/bin/sh", &["-c", "echo hello; exit 3"]), s)
            .unwrap();
        let (out, exit) = wait_for(&rx, "");
        assert!(out.contains("hello"), "output was {out:?}");
        assert_eq!(exit, Some(Some(3)));
    }

    #[test]
    fn writes_input_to_the_process() {
        let mgr = PtyManager::default();
        let (s, rx) = sink();
        let id = mgr.spawn(req("/bin/cat", &[]), s).unwrap();
        mgr.write(id, b"ping\n").unwrap();
        let (out, _) = wait_for(&rx, "ping");
        assert!(out.contains("ping"), "output was {out:?}");
        mgr.close(id).unwrap();
    }

    #[test]
    fn a_large_paste_never_blocks_while_the_process_does_not_read() {
        let mgr = PtyManager::default();
        let (s, rx) = sink();
        // `sleep` never reads: in raw mode (as shells edit lines) the input buffer fills and blocks.
        let id = mgr
            .spawn(
                req("/bin/sh", &["-c", "stty raw -echo; echo ready; sleep 5"]),
                s,
            )
            .unwrap();
        wait_for(&rx, "ready");
        let started = std::time::Instant::now();
        mgr.write(id, &vec![b'x'; 1 << 20]).unwrap();
        // The session stays usable meanwhile.
        mgr.resize(id, 90, 30).unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "write blocked for {:?}",
            started.elapsed()
        );
        mgr.close(id).unwrap();
    }

    #[test]
    fn writes_reach_the_process_in_order() {
        let mgr = PtyManager::default();
        let (s, rx) = sink();
        let id = mgr.spawn(req("/bin/cat", &[]), s).unwrap();
        for n in 0..200 {
            mgr.write(id, format!("{n},").as_bytes()).unwrap();
        }
        mgr.write(id, b"end\n").unwrap();
        let (out, _) = wait_for(&rx, "end");
        let sent: String = (0..200).map(|n| format!("{n},")).collect();
        assert!(out.contains(&format!("{sent}end")), "output was {out:?}");
        mgr.close(id).unwrap();
    }

    #[test]
    fn resize_changes_the_terminal_size() {
        let mgr = PtyManager::default();
        let (s, rx) = sink();
        let id = mgr
            .spawn(req("/bin/sh", &["-c", "read _; stty size"]), s)
            .unwrap();
        mgr.resize(id, 100, 40).unwrap();
        mgr.write(id, b"\n").unwrap();
        let (out, _) = wait_for(&rx, "40 100");
        assert!(out.contains("40 100"), "output was {out:?}");
    }

    #[test]
    fn close_kills_the_process_and_forgets_the_session() {
        let mgr = PtyManager::default();
        let (s, rx) = sink();
        let id = mgr.spawn(req("/bin/sleep", &["30"]), s).unwrap();
        mgr.close(id).unwrap();
        let (_, exit) = wait_for(&rx, "");
        assert!(exit.is_some(), "process did not exit after close");
        assert!(matches!(
            mgr.write(id, b"x"),
            Err(PtyError::UnknownSession(_))
        ));
    }

    /// A sink whose reader waits on `gate`, as the webview's does.
    struct GatedSink(Sender<Event>, std::sync::Arc<crate::terminal::FlowGate>);

    impl TerminalSink for GatedSink {
        fn data(&self, text: String) {
            let _ = self.0.send(Event::Data(text));
        }
        fn exit(&self, code: Option<u32>) {
            let _ = self.0.send(Event::Exit(code));
        }
        fn flow(&self) -> Option<std::sync::Arc<crate::terminal::FlowGate>> {
            Some(self.1.clone())
        }
    }

    fn gated_sink() -> (
        GatedSink,
        std::sync::Arc<crate::terminal::FlowGate>,
        Receiver<Event>,
    ) {
        let (tx, rx) = channel();
        let gate = std::sync::Arc::new(crate::terminal::FlowGate::new());
        (GatedSink(tx, gate.clone()), gate, rx)
    }

    #[test]
    fn a_paused_session_reads_nothing_until_resumed() {
        let mgr = PtyManager::default();
        let (s, gate, rx) = gated_sink();
        gate.set_paused(true);
        mgr.spawn(req("/bin/sh", &["-c", "echo flow-ok; sleep 5"]), s)
            .unwrap();
        assert!(
            rx.recv_timeout(Duration::from_millis(500)).is_err(),
            "output was read while paused"
        );
        gate.set_paused(false);
        let (out, _) = wait_for(&rx, "flow-ok");
        assert!(out.contains("flow-ok"), "output was {out:?}");
    }

    #[test]
    fn closing_a_paused_session_still_ends_it_at_once() {
        let mgr = PtyManager::default();
        let (s, gate, rx) = gated_sink();
        gate.set_paused(true);
        let id = mgr.spawn(req("/bin/sleep", &["30"]), s).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        let started = Instant::now();
        mgr.close(id).unwrap();
        let (_, exit) = wait_for(&rx, "");
        assert!(exit.is_some(), "process did not exit after close");
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "exit took {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn unknown_session_is_an_error() {
        let mgr = PtyManager::default();
        assert!(matches!(
            mgr.resize(99, 1, 1),
            Err(PtyError::UnknownSession(99))
        ));
        assert!(matches!(mgr.close(99), Err(PtyError::UnknownSession(99))));
    }
}
