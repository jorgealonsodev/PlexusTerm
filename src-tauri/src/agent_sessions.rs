//! The conversations an AI CLI keeps for a folder, so a restored DEV tab can resume its own
//! (`claude --resume <id>`). Only read from the CLI's own files: nothing is installed in its
//! configuration. Claude Code keeps one `<session id>.jsonl` per conversation in
//! `<claude home>/projects/<folder>/`, the folder's path with every character that is not a
//! letter or a digit turned into `-`.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// At most this many conversations are listed for one folder.
pub const MAX_SESSIONS: usize = 16;

/// The name Claude Code gives a folder's directory under `projects/`.
pub fn claude_project_dir(cwd: &str) -> String {
    cwd.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

/// A session id as Claude Code names its files: a UUID.
fn is_session_id(stem: &str) -> bool {
    stem.len() == 36
        && stem.chars().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        })
}

/// The ids of the newest Claude Code conversations in `cwd`, newest first, at most `limit`.
pub fn claude_sessions(home: &Path, cwd: &str, limit: usize) -> Vec<String> {
    let dir = home.join("projects").join(claude_project_dir(cwd));
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut found: Vec<(SystemTime, String)> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                return None;
            }
            let stem = path.file_stem()?.to_str()?.to_owned();
            let meta = entry.metadata().ok()?;
            // An empty file is a conversation that never started: nothing to resume.
            if !meta.is_file() || meta.len() == 0 || !is_session_id(&stem) {
                return None;
            }
            Some((meta.modified().ok()?, stem))
        })
        .collect();
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    found
        .into_iter()
        .take(limit.min(MAX_SESSIONS))
        .map(|(_, id)| id)
        .collect()
}

/// Where Claude Code keeps its data: `$CLAUDE_CONFIG_DIR`, else `~/.claude`.
fn claude_home() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|d| !d.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(|home| PathBuf::from(home).join(".claude"))
}

/// The ids of the newest conversations `cli` keeps for `cwd`, newest first; none for a CLI whose
/// conversations PlexusTerm cannot list (it resumes the latest one with its own option instead).
#[tauri::command]
pub async fn agent_sessions(cli: String, cwd: String, limit: usize) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || match (cli.as_str(), claude_home()) {
        ("claude", Some(home)) => claude_sessions(&home, &cwd, limit),
        _ => Vec::new(),
    })
    .await
    .map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::Duration;

    const A: &str = "4467fa18-e47e-4b15-8621-cb075f1c2d9b";
    const B: &str = "da68a8c3-5ec6-4129-bc58-7ace9857ce9f";
    const C: &str = "d9079ecd-3433-4084-930d-d480239ac0f2";

    fn write(dir: &Path, name: &str, contents: &str, age_secs: u64) {
        let path = dir.join(name);
        fs::write(&path, contents).unwrap();
        let when = SystemTime::now() - Duration::from_secs(age_secs);
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(when)
            .unwrap();
    }

    #[test]
    fn names_the_folder_as_claude_code_does() {
        assert_eq!(claude_project_dir("/home/jorge"), "-home-jorge");
        assert_eq!(
            claude_project_dir("/mnt/480GB/Proyectos/20260207_clipbin/clip.bin"),
            "-mnt-480GB-Proyectos-20260207-clipbin-clip-bin"
        );
        assert_eq!(
            claude_project_dir("C:\\Users\\Ana López\\repo"),
            "C--Users-Ana-L-pez-repo"
        );
    }

    #[test]
    fn lists_the_folders_conversations_newest_first_and_at_most_limit() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("projects").join("-src-app");
        fs::create_dir_all(&dir).unwrap();
        write(&dir, &format!("{A}.jsonl"), "{}\n", 300);
        write(&dir, &format!("{B}.jsonl"), "{}\n", 10);
        write(&dir, &format!("{C}.jsonl"), "{}\n", 100);
        assert_eq!(claude_sessions(home.path(), "/src/app", 5), vec![B, C, A]);
        assert_eq!(claude_sessions(home.path(), "/src/app", 2), vec![B, C]);
    }

    #[test]
    fn skips_empty_files_other_files_and_other_folders() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("projects").join("-src-app");
        fs::create_dir_all(dir.join(A)).unwrap();
        write(&dir, &format!("{B}.jsonl"), "", 1);
        write(&dir, "agent-1234.jsonl", "{}\n", 1);
        write(&dir, &format!("{C}.txt"), "{}\n", 1);
        let other = home.path().join("projects").join("-src-other");
        fs::create_dir_all(&other).unwrap();
        write(&other, &format!("{A}.jsonl"), "{}\n", 1);
        assert!(claude_sessions(home.path(), "/src/app", 5).is_empty());
        assert!(claude_sessions(home.path(), "/src/none", 5).is_empty());
    }
}
