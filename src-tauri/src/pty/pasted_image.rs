//! Finds the file of an image pasted into Claude Code, from its `[Image #N]` placeholder.
//!
//! Claude Code stores each pasted image as
//! `<temp>/<project folder, every non-alphanumeric character a dash>/<session id>/images/<N>.<ext>`,
//! where `<temp>` is `<CLAUDE_CODE_TMPDIR or /tmp>/claude-<uid>` (Windows: `<CLAUDE_CODE_TMPDIR or
//! %TEMP%>\claude`, and the project folder is a hash of that name: [`hashed_folder_name`]).
//! The session id is not known here, so the newest `<N>.<ext>` of the project wins.

use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// A project folder longer than this gets a hash after its name: such folders are matched by it.
const NAME_PREFIX: usize = 64;

/// The name Claude Code gives a project's temp folder. A Windows folder a shell reported as a URL
/// path (`/C:/work`) is read as the folder itself (`C:/work`).
pub fn project_folder_name(cwd: &str) -> String {
    let bytes = cwd.as_bytes();
    let windows_url =
        bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':';
    let cwd = if windows_url { &cwd[1..] } else { cwd };
    cwd.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

/// The name Claude Code gives a project's temp folder on Windows: the first 16 hex digits of the
/// SHA-256 of the lowercased [`project_folder_name`] (`C:\Users\me\app` → sha256(`c--users-me-app`)).
pub fn hashed_folder_name(cwd: &str) -> String {
    let digest = Sha256::digest(project_folder_name(cwd).to_lowercase().as_bytes());
    digest[..8].iter().map(|b| format!("{b:02x}")).collect()
}

/// Claude Code's temp folders to look in, the first found winning: the one `claude_tmpdir` (the
/// CLI's `CLAUDE_CODE_TMPDIR`) names, then the default one.
pub fn temp_roots(claude_tmpdirs: &[Option<String>]) -> Vec<PathBuf> {
    let mut bases: Vec<PathBuf> = claude_tmpdirs
        .iter()
        .flatten()
        .filter(|dir| !dir.trim().is_empty())
        .map(PathBuf::from)
        .collect();
    #[cfg(unix)]
    bases.push(PathBuf::from("/tmp"));
    #[cfg(not(unix))]
    bases.push(std::env::temp_dir());
    let mut roots: Vec<PathBuf> = Vec::new();
    for base in bases {
        let root = base.join(user_folder());
        if !roots.contains(&root) {
            roots.push(root);
        }
    }
    roots
}

#[cfg(unix)]
fn user_folder() -> String {
    // SAFETY: getuid has no preconditions and cannot fail.
    format!("claude-{}", unsafe { libc::getuid() })
}

#[cfg(not(unix))]
fn user_folder() -> String {
    "claude".to_string()
}

/// The newest image `n` of the project `cwd` in any of `roots`; None when there is none.
pub fn find(roots: &[PathBuf], cwd: &str, n: u32) -> Option<PathBuf> {
    let name = project_folder_name(cwd);
    let prefix: String = name.chars().take(NAME_PREFIX).collect();
    let hashed = hashed_folder_name(cwd);
    let mut best: Option<(SystemTime, PathBuf)> = None;
    for root in roots {
        let Ok(projects) = fs::read_dir(root) else {
            continue;
        };
        for project in projects.flatten() {
            let project_name = project.file_name().to_string_lossy().into_owned();
            let same = project_name == name
                || project_name == hashed
                || (name.len() > NAME_PREFIX && project_name.starts_with(&prefix));
            if !same {
                continue;
            }
            let Ok(sessions) = fs::read_dir(project.path()) else {
                continue;
            };
            for session in sessions.flatten() {
                if let Some(found) = image_in(&session.path().join("images"), n)
                    && best.as_ref().is_none_or(|(time, _)| found.0 > *time)
                {
                    best = Some(found);
                }
            }
        }
    }
    best.map(|(_, path)| path)
}

/// `<N>.<ext>` in an images folder, with when it was written.
fn image_in(images: &Path, n: u32) -> Option<(SystemTime, PathBuf)> {
    let stem = n.to_string();
    fs::read_dir(images).ok()?.flatten().find_map(|entry| {
        let path = entry.path();
        let named = path.file_stem().is_some_and(|s| s == stem.as_str())
            && path.extension().is_some_and(|e| {
                e.to_string_lossy()
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric())
            });
        let meta = entry.metadata().ok().filter(|m| m.is_file())?;
        named.then(|| (meta.modified().unwrap_or(SystemTime::UNIX_EPOCH), path))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn image(root: &Path, project: &str, session: &str, file: &str, age_s: u64) -> PathBuf {
        let dir = root.join(project).join(session).join("images");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(file);
        fs::write(&path, b"png").unwrap();
        let time = SystemTime::now() - Duration::from_secs(age_s);
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(time)
            .unwrap();
        path
    }

    #[test]
    fn the_project_folder_turns_every_non_alphanumeric_character_into_a_dash() {
        assert_eq!(
            project_folder_name("/mnt/my_repo.git/a b"),
            "-mnt-my-repo-git-a-b"
        );
        assert_eq!(project_folder_name(r"C:\Users\me\app"), "C--Users-me-app");
        assert_eq!(project_folder_name("/C:/Users/me/app"), "C--Users-me-app");
    }

    #[test]
    fn finds_image_n_of_the_project_and_not_of_another() {
        let root = tempfile::tempdir().unwrap();
        let want = image(root.path(), "-work-app", "s1", "2.png", 10);
        image(root.path(), "-work-app", "s1", "1.png", 10);
        image(root.path(), "-work-other", "s9", "2.png", 0);
        let roots = vec![root.path().to_path_buf()];
        assert_eq!(find(&roots, "/work/app", 2), Some(want));
        assert_eq!(find(&roots, "/work/app", 3), None);
    }

    #[test]
    fn the_newest_session_wins_when_several_have_image_n() {
        let root = tempfile::tempdir().unwrap();
        image(root.path(), "-work-app", "old", "1.png", 600);
        let newest = image(root.path(), "-work-app", "new", "1.jpeg", 5);
        assert_eq!(
            find(&[root.path().to_path_buf()], "/work/app", 1),
            Some(newest)
        );
    }

    #[test]
    fn a_long_project_name_with_a_hash_is_matched_by_its_start() {
        let root = tempfile::tempdir().unwrap();
        let cwd = format!("/{}", "deep/".repeat(30));
        let hashed = format!("{}-abc123", &project_folder_name(&cwd)[..100]);
        let want = image(root.path(), &hashed, "s1", "1.png", 0);
        assert_eq!(find(&[root.path().to_path_buf()], &cwd, 1), Some(want));
    }

    #[test]
    fn a_windows_project_folder_named_by_its_hash_is_found() {
        let root = tempfile::tempdir().unwrap();
        let want = image(root.path(), "8e3e0377468ebc41", "s1", "1.png", 0);
        let cwd = r"C:\Users\jorge\proyectos\PlexusTerm";
        assert_eq!(find(&[root.path().to_path_buf()], cwd, 1), Some(want));
    }

    #[test]
    fn later_roots_are_searched_and_missing_ones_skipped() {
        let root = tempfile::tempdir().unwrap();
        let want = image(root.path(), "-p", "s", "4.webp", 0);
        let roots = vec![root.path().join("missing"), root.path().to_path_buf()];
        assert_eq!(find(&roots, "/p", 4), Some(want));
    }

    #[test]
    fn the_cli_temp_folder_comes_before_the_default_one() {
        let roots = temp_roots(&[Some("/x/tmp".into()), None, Some(" ".into())]);
        assert_eq!(roots[0], Path::new("/x/tmp").join(user_folder()));
        assert_eq!(roots.len(), 2);
    }
}
