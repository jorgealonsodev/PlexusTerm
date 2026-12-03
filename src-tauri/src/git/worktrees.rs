//! The worktrees of a local repository (`git worktree`): listing them, creating one for a branch
//! next to the repository, and removing one. git always runs with its arguments as a list (no
//! shell), branch names are checked with `git check-ref-format --branch` before they reach git, the
//! main worktree is never removed, and no branch is ever deleted.

use std::path::{Path, PathBuf};

use super::{FileStatus, branches_of, git_action, run_git, status_of};

/// One worktree of a repository, as `git worktree list --porcelain -z` describes it.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
pub struct Worktree {
    pub path: String,
    /// The branch checked out (without `refs/heads/`); `None` when `HEAD` is detached or bare.
    pub branch: Option<String>,
    /// The repository's own worktree (always the first one listed); it is never removed.
    pub main: bool,
    pub bare: bool,
    pub detached: bool,
    pub locked: bool,
    pub prunable: bool,
}

/// Why a worktree could not be created or removed.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind", content = "message", rename_all = "camelCase")]
pub enum WorktreeError {
    /// It has uncommitted changes: removing it needs the user to confirm forcing.
    Dirty,
    /// Refused before running git (main worktree, invalid name, unknown worktree...).
    Refused(String),
    /// git refused; its message.
    Failed(String),
}

/// [`Worktree`]s from `git worktree list --porcelain -z`: NUL-terminated `key[ value]` fields,
/// each worktree ended by an empty field. The first one is the main worktree.
pub fn parse_worktrees(output: &str) -> Vec<Worktree> {
    let mut list: Vec<Worktree> = Vec::new();
    let mut current: Option<Worktree> = None;
    for field in output.split('\0') {
        if field.is_empty() {
            list.extend(current.take());
            continue;
        }
        let (key, value) = field.split_once(' ').unwrap_or((field, ""));
        if key == "worktree" {
            list.extend(current.take());
            current = Some(Worktree {
                path: value.to_string(),
                ..Worktree::default()
            });
            continue;
        }
        let Some(worktree) = current.as_mut() else {
            continue;
        };
        match key {
            "branch" => {
                worktree.branch = Some(
                    value
                        .strip_prefix("refs/heads/")
                        .unwrap_or(value)
                        .to_string(),
                )
            }
            "bare" => worktree.bare = true,
            "detached" => worktree.detached = true,
            "locked" => worktree.locked = true,
            "prunable" => worktree.prunable = true,
            _ => {}
        }
    }
    list.extend(current);
    if let Some(first) = list.first_mut() {
        first.main = true;
    }
    list
}

/// The worktrees of the repository holding the local `folder`; empty outside one or without git.
pub fn worktrees_of(folder: &Path) -> Vec<Worktree> {
    run_git(folder, &["worktree", "list", "--porcelain", "-z"])
        .map(|out| parse_worktrees(&String::from_utf8_lossy(&out)))
        .unwrap_or_default()
}

/// Where a new worktree for `branch` goes by default: `<parent>/<repo>-worktrees/<branch>` next to
/// the main worktree `main`, with the branch's slashes as dashes. `None` for a root folder.
pub fn default_worktree_path(main: &Path, branch: &str) -> Option<PathBuf> {
    let name = main.file_name()?.to_string_lossy();
    let leaf = branch.replace(['/', '\\'], "-");
    if leaf.is_empty() || leaf == "." || leaf == ".." {
        return None;
    }
    Some(main.parent()?.join(format!("{name}-worktrees")).join(leaf))
}

/// Whether `name` is a branch name git accepts as typed (`git check-ref-format --branch` prints
/// it back unchanged: no `@{-1}` shorthand, no option).
fn valid_branch(folder: &Path, name: &str) -> bool {
    if name.is_empty() || name.starts_with('-') || name.contains('\0') {
        return false;
    }
    run_git(folder, &["check-ref-format", "--branch", name])
        .is_some_and(|out| String::from_utf8_lossy(&out).trim_end_matches('\n') == name)
}

/// Creates a worktree of the repository of the local `folder` for `branch` at `path` (absolute;
/// [`default_worktree_path`] when `None` or empty) and returns its folder. An existing branch (local,
/// or remote only, which git turns into a tracking one) is checked out; another name becomes a new
/// branch from the current `HEAD`.
pub fn add_worktree(
    folder: &Path,
    branch: &str,
    path: Option<&str>,
) -> Result<String, WorktreeError> {
    let refused = |text: String| Err(WorktreeError::Refused(text));
    let Some(main) = worktrees_of(folder).into_iter().next() else {
        return refused("not a git repository".into());
    };
    if !valid_branch(folder, branch) {
        return refused(format!("{branch}: not a valid branch name"));
    }
    let target = match path.map(str::trim).filter(|p| !p.is_empty()) {
        Some(typed) => PathBuf::from(typed),
        None => match default_worktree_path(Path::new(&main.path), branch) {
            Some(path) => path,
            None => return refused("no folder for the worktree".into()),
        },
    };
    if !target.is_absolute() {
        return refused(format!("{}: not an absolute folder", target.display()));
    }
    let target_text = target.to_string_lossy().into_owned();
    let known = branches_of(folder);
    let existing = known.local.iter().chain(&known.remote).any(|b| b == branch);
    let args: Vec<&str> = if existing {
        vec!["worktree", "add", &target_text, branch]
    } else {
        vec!["worktree", "add", "-b", branch, &target_text]
    };
    git_action(folder, &args).map_err(WorktreeError::Failed)?;
    Ok(target_text)
}

/// The same folder, whichever way it was written (symbolic links, `..`).
fn same_folder(a: &Path, b: &Path) -> bool {
    a == b || matches!((a.canonicalize(), b.canonicalize()), (Ok(x), Ok(y)) if x == y)
}

/// Removes the worktree at `path` of the repository of the local `folder` (`git worktree remove`;
/// its branch stays). Never the main worktree; one with uncommitted changes only when `force`.
pub fn remove_worktree(folder: &Path, path: &str, force: bool) -> Result<(), WorktreeError> {
    let list = worktrees_of(folder);
    let Some(worktree) = list
        .iter()
        .find(|w| same_folder(Path::new(&w.path), Path::new(path)))
    else {
        return Err(WorktreeError::Refused(format!(
            "{path}: not a worktree of this repository"
        )));
    };
    if worktree.main {
        return Err(WorktreeError::Refused(
            "the main worktree is never removed".into(),
        ));
    }
    let dirty = status_of(Path::new(&worktree.path))
        .iter()
        .any(|entry| entry.status != FileStatus::Ignored);
    if dirty && !force {
        return Err(WorktreeError::Dirty);
    }
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push(&worktree.path);
    // From the main worktree: the one removed may be the folder asked from.
    git_action(Path::new(&list[0].path), &args).map_err(WorktreeError::Failed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::status_tests::{git, has_git, repo};
    use std::fs;

    #[test]
    fn parses_the_porcelain_list_main_first() {
        let text = "worktree /src/app\0HEAD 1111\0branch refs/heads/main\0\0\
                    worktree /src/app-worktrees/feat-x\0HEAD 2222\0branch refs/heads/feat/x\0locked\0\0\
                    worktree /src/app-worktrees/old\0HEAD 3333\0detached\0prunable gitdir file points to non-existent location\0\0";
        let list = parse_worktrees(text);
        assert_eq!(list.len(), 3);
        assert_eq!(
            list[0],
            Worktree {
                path: "/src/app".into(),
                branch: Some("main".into()),
                main: true,
                ..Worktree::default()
            }
        );
        assert_eq!(list[1].branch.as_deref(), Some("feat/x"));
        assert!(list[1].locked && !list[1].main);
        assert!(list[2].detached && list[2].prunable && list[2].branch.is_none());
        assert_eq!(parse_worktrees(""), Vec::<Worktree>::new());
        // A bare main repository.
        let bare = parse_worktrees("worktree /srv/app.git\0bare\0\0");
        assert!(bare[0].bare && bare[0].main);
    }

    #[test]
    fn the_default_folder_sits_next_to_the_repository() {
        assert_eq!(
            default_worktree_path(Path::new("/src/PlexusTerm"), "feat/git-worktrees"),
            Some(PathBuf::from(
                "/src/PlexusTerm-worktrees/feat-git-worktrees"
            ))
        );
        assert_eq!(
            default_worktree_path(Path::new("/src/app"), "main"),
            Some(PathBuf::from("/src/app-worktrees/main"))
        );
        assert_eq!(default_worktree_path(Path::new("/"), "main"), None);
        assert_eq!(default_worktree_path(Path::new("/src/app"), ".."), None);
    }

    #[test]
    fn creates_lists_and_removes_worktrees_never_the_main_one() {
        if !has_git() {
            return;
        }
        let dir = repo();
        let root = dir.path();
        git(root, &["branch", "existing"]);
        let place = tempfile::tempdir().unwrap();
        let new_path = place.path().join("new-branch");
        let created = add_worktree(root, "feat/new", Some(new_path.to_str().unwrap())).unwrap();
        assert_eq!(created, new_path.to_string_lossy());
        assert_eq!(super::super::branch_of(&new_path), Some("feat/new".into()));
        let existing_path = place.path().join("existing");
        add_worktree(root, "existing", Some(existing_path.to_str().unwrap())).unwrap();
        assert_eq!(
            super::super::branch_of(&existing_path),
            Some("existing".into())
        );

        let list = worktrees_of(&new_path);
        assert_eq!(list.len(), 3);
        assert!(list[0].main && same_folder(Path::new(&list[0].path), root));
        assert_eq!(list[0].branch.as_deref(), Some("main"));

        // Names git would not take as typed, and relative folders, never reach `worktree add`.
        for bad in ["-b", "a..b", "@{-1}", "has space", ""] {
            assert!(
                matches!(
                    add_worktree(root, bad, Some(place.path().join("x").to_str().unwrap())),
                    Err(WorktreeError::Refused(_))
                ),
                "{bad}"
            );
        }
        assert!(matches!(
            add_worktree(root, "rel", Some("relative/dir")),
            Err(WorktreeError::Refused(_))
        ));
        // A branch already checked out elsewhere: git says why.
        assert!(matches!(
            add_worktree(
                root,
                "main",
                Some(place.path().join("again").to_str().unwrap())
            ),
            Err(WorktreeError::Failed(_))
        ));

        // The main worktree is refused, from any of its worktrees.
        assert!(matches!(
            remove_worktree(&new_path, root.to_str().unwrap(), true),
            Err(WorktreeError::Refused(_))
        ));
        assert!(root.join("a.txt").exists());
        assert!(matches!(
            remove_worktree(root, "/definitely/not/a/worktree", false),
            Err(WorktreeError::Refused(_))
        ));

        // Uncommitted changes need force; the branch always stays.
        fs::write(new_path.join("a.txt"), "changed\n").unwrap();
        assert_eq!(
            remove_worktree(root, new_path.to_str().unwrap(), false),
            Err(WorktreeError::Dirty)
        );
        assert!(new_path.exists());
        remove_worktree(root, new_path.to_str().unwrap(), true).unwrap();
        assert!(!new_path.exists());
        remove_worktree(root, existing_path.to_str().unwrap(), false).unwrap();
        assert!(!existing_path.exists());
        assert_eq!(worktrees_of(root).len(), 1);
        let branches = super::super::branches_of(root).local;
        assert!(
            branches.contains(&"feat/new".to_string())
                && branches.contains(&"existing".to_string())
        );
    }

    #[test]
    fn outside_a_repository_there_are_no_worktrees() {
        let dir = tempfile::tempdir().unwrap();
        assert!(worktrees_of(dir.path()).is_empty());
        assert!(matches!(
            add_worktree(dir.path(), "x", None),
            Err(WorktreeError::Refused(_))
        ));
    }
}
