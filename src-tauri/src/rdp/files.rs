//! R10a–R10c: files on the shared clipboard (PRD slice 13b).
//!
//! **Local → remote (R10a).** The paths the user copied in the file manager, dropped on the pane or
//! dragged from the PlexusTerm explorer are listed here (folders recursively, as relative
//! `\`-separated paths) and offered to the remote as `FileGroupDescriptorW`. The remote pulls their
//! contents with `FileContents` requests, which are served from disk in [`CHUNK`] pieces: only the
//! files of the current offer, and only ranges inside a file, are ever read (§9). Nothing is read
//! before the remote asks for it, and a cancelled transfer answers every further request with a
//! failure.
//!
//! **Remote → local (R10c).** Only when the user chooses **Save copied files…** is the remote's file
//! list fetched and downloaded, with `FileContents` `SIZE` and `RANGE` requests, into the folder
//! they picked. A remote name is untrusted: absolute paths, `..`, drive letters, NUL and other
//! control characters, Windows device names and names over 255 bytes are refused, and a file that
//! already exists is given a free name instead of being overwritten (§9). Nothing is downloaded
//! automatically, and cancelling stops at the next request.
//!
//! Every transfer is capped: [`MAX_FILES`] files and [`MAX_BYTES`] together, both ways.
//!
//! # Threads
//!
//! [`FileShare`] is the one piece of state the session loop, the clipboard's callbacks and the
//! app's commands share. It also holds the queue of [`Intent`]s the session loop writes to the
//! channel, so a command can ask for a download and the loop picks it up on its next drain.

use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::{Read as _, Seek as _, SeekFrom, Write as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use ironrdp_cliprdr::is_windows_device_name;
use ironrdp_core::IntoOwned as _;
use ironrdp_cliprdr::pdu::{
    ClipboardFileAttributes, FileContentsFlags, FileContentsRequest, FileContentsResponse,
    FileDescriptor, OwnedFileContentsResponse,
};

use super::clipboard::Intent;

/// The most bytes one `FileContents` request or response carries.
pub const CHUNK: u32 = 512 * 1024;
/// The most files (folders included) one transfer may hold (PRD §9's per-session cap).
pub const MAX_FILES: usize = 10_000;
/// The most bytes one transfer may move, both ways (PRD §9: 10 GB by default).
pub const MAX_BYTES: u64 = 10 * 1024 * 1024 * 1024;
/// The most bytes a file name may have (§9).
pub const MAX_NAME: usize = 255;
/// How deep a dropped folder is walked; deeper entries are refused, not followed.
const MAX_DEPTH: usize = 32;
/// How many names a download tries before it gives up on a free one.
const MAX_CONFLICTS: u32 = 999;

/// Why a local path could not be offered, or a remote file could not be saved. Serialized with a
/// `kind` tag, like [`super::session::RdpError`], so the tab translates it and never shows a raw
/// string.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FileFailure {
    /// The session is not live (closed meanwhile), so it has no clipboard to share.
    NotConnected,
    /// A transfer is already running: only one at a time.
    Busy,
    /// Not a path this computer holds (a relative path, or one from an SFTP session).
    NotLocal,
    /// The path does not exist any more.
    Missing,
    /// A file or folder that cannot be read.
    Unreadable,
    /// More files than one transfer may hold.
    TooMany,
    /// More bytes than one transfer may move.
    TooLarge,
    /// A remote name that would escape the chosen folder, or cannot be created.
    Name,
    /// A `FileContents` request for something this side never offered.
    Refused,
}

impl FileFailure {
    /// The code a log line, an error to the tab or a transfer's state carries (§9: never content).
    pub fn kind(self) -> &'static str {
        match self {
            Self::NotConnected => "not-connected",
            Self::Busy => "busy",
            Self::NotLocal => "not-local",
            Self::Missing => "missing",
            Self::Unreadable => "unreadable",
            Self::TooMany => "too-many",
            Self::TooLarge => "too-large",
            Self::Name => "name",
            Self::Refused => "refused",
        }
    }
}

/// One local file or folder of an offer: where it is, and the name the remote sees.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalFile {
    pub path: PathBuf,
    /// The directory part of the wire name (`\`-separated), `None` at the top of the offer.
    pub relative: Option<String>,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
}

impl LocalFile {
    /// The `FileGroupDescriptorW` entry the remote reads: a folder is named as one, a file with its
    /// size, and both with their relative path inside the copied set.
    pub fn descriptor(&self) -> FileDescriptor {
        let attributes = if self.is_dir {
            ClipboardFileAttributes::DIRECTORY
        } else {
            ClipboardFileAttributes::ARCHIVE
        };
        let mut descriptor = FileDescriptor::new(self.name.clone()).with_attributes(attributes);
        if !self.is_dir {
            descriptor = descriptor.with_file_size(self.size);
        }
        if let Some(relative) = &self.relative {
            descriptor = descriptor.with_relative_path(relative.clone());
        }
        descriptor
    }
}

/// The files and folders of `paths`, as one clipboard file list (R10a): each given path and, for a
/// folder, everything inside it, at relative `\`-separated paths.
///
/// Only absolute local paths are accepted. Symlinks are never followed: one is skipped, so a link
/// cannot pull in a file the user did not copy, or make the walk loop. A name over [`MAX_NAME`]
/// bytes is refused, because the wire field cannot carry it.
pub fn collect_local(paths: &[String]) -> Result<Vec<LocalFile>, FileFailure> {
    let mut files = Vec::new();
    let mut bytes: u64 = 0;
    for path in paths {
        if path.is_empty() || path.contains('\0') {
            return Err(FileFailure::NotLocal);
        }
        let root = Path::new(path);
        if !root.is_absolute() {
            return Err(FileFailure::NotLocal);
        }
        walk(root, None, 0, &mut files, &mut bytes)?;
    }
    if files.is_empty() {
        return Err(FileFailure::Missing);
    }
    Ok(files)
}

/// Adds `path` (and, for a folder, its contents) to `files`. `relative` is the folder it sits in,
/// as the remote reads it.
fn walk(
    path: &Path,
    relative: Option<&str>,
    depth: usize,
    files: &mut Vec<LocalFile>,
    bytes: &mut u64,
) -> Result<(), FileFailure> {
    if depth > MAX_DEPTH {
        return Err(FileFailure::TooMany);
    }
    // `symlink_metadata`: a link is seen as a link, never followed.
    let meta = fs::symlink_metadata(path).map_err(|_| FileFailure::Missing)?;
    if meta.file_type().is_symlink() {
        return Ok(());
    }
    let is_dir = meta.is_dir();
    if !is_dir && !meta.is_file() {
        // A socket, a fifo or a device: not something a clipboard carries.
        return Ok(());
    }
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return Err(FileFailure::Unreadable);
    };
    if name.len() > MAX_NAME || name.is_empty() {
        return Err(FileFailure::Name);
    }
    if files.len() >= MAX_FILES {
        return Err(FileFailure::TooMany);
    }
    let size = if is_dir { 0 } else { meta.len() };
    *bytes = bytes.saturating_add(size);
    if *bytes > MAX_BYTES {
        return Err(FileFailure::TooLarge);
    }
    files.push(LocalFile {
        path: path.to_path_buf(),
        relative: relative.map(str::to_string),
        name: name.to_string(),
        is_dir,
        size,
    });
    if !is_dir {
        return Ok(());
    }
    let child_relative = match relative {
        Some(parent) => format!("{parent}\\{name}"),
        None => name.to_string(),
    };
    let entries = fs::read_dir(path).map_err(|_| FileFailure::Unreadable)?;
    // Sorted, so an offer is the same every time it is made.
    let mut children: Vec<PathBuf> = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| FileFailure::Unreadable)?;
        children.push(entry.path());
    }
    children.sort();
    for child in children {
        walk(&child, Some(&child_relative), depth + 1, files, bytes)?;
    }
    Ok(())
}

/// Reads `len` bytes of `path` at `position`, never more than the file holds.
fn read_range(path: &Path, position: u64, len: u32) -> Result<Vec<u8>, FileFailure> {
    let mut file = File::open(path).map_err(|_| FileFailure::Unreadable)?;
    file.seek(SeekFrom::Start(position))
        .map_err(|_| FileFailure::Unreadable)?;
    let mut data = vec![0u8; len as usize];
    let mut read = 0;
    while read < data.len() {
        match file.read(&mut data[read..]) {
            Ok(0) => break,
            Ok(count) => read += count,
            Err(_) => return Err(FileFailure::Unreadable),
        }
    }
    data.truncate(read);
    Ok(data)
}

/// Where a remote file goes inside `dir`: its sanitized relative path and name, or `None` when any
/// part of it would leave the folder or is not a name Windows accepts (§9).
pub fn destination(dir: &Path, remote: &RemoteFile) -> Option<PathBuf> {
    let mut path = dir.to_path_buf();
    if let Some(relative) = &remote.relative {
        for part in relative.split(['\\', '/']) {
            // An empty first part is an absolute path (`\x`, `/x`).
            path.push(safe_component(part)?);
        }
    }
    path.push(safe_component(&remote.name)?);
    Some(path)
}

/// One path component of a remote name, or `None` when it cannot be one (§9): traversal, absolute
/// paths, drive letters, control characters, reserved characters, a Windows device name, or a name
/// over [`MAX_NAME`] bytes.
pub fn safe_component(component: &str) -> Option<&str> {
    if component.is_empty() || component == "." || component == ".." {
        return None;
    }
    if component.len() > MAX_NAME {
        return None;
    }
    if component.ends_with(' ') || component.ends_with('.') {
        return None;
    }
    if component
        .chars()
        .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':' | '"' | '<' | '>' | '|' | '?' | '*'))
    {
        return None;
    }
    if is_windows_device_name(component) {
        return None;
    }
    Some(component)
}

/// Creates the folders of `parent` below `dir`, one at a time, refusing any that is already a
/// symbolic link (L71): a link left inside the chosen folder — by another program, or by the remote
/// itself earlier in the transfer — would otherwise take the download somewhere else entirely (§9).
///
/// A folder that already exists is accepted only if it is a real folder of this tree; one that is
/// missing is created here, so what this tree holds is known rather than assumed. `parent` must be
/// `dir` itself or below it: [`destination`] builds it that way.
fn create_folders(dir: &Path, parent: &Path) -> Result<(), FileFailure> {
    let rest = parent.strip_prefix(dir).map_err(|_| FileFailure::Name)?;
    let mut at = dir.to_path_buf();
    for part in rest.components() {
        let std::path::Component::Normal(name) = part else {
            return Err(FileFailure::Name);
        };
        at.push(name);
        match fs::symlink_metadata(&at) {
            Ok(meta) if meta.file_type().is_symlink() => return Err(FileFailure::Name),
            // A file, a device or a FIFO where a folder must be: nothing can be saved through it.
            Ok(meta) if !meta.is_dir() => return Err(FileFailure::Name),
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&at).map_err(|_| FileFailure::Unreadable)?;
            }
            Err(_) => return Err(FileFailure::Unreadable),
        }
    }
    Ok(())
}

/// One file of `dir`, at the remote's relative path, with a name no other file holds: `name (1).ext`
/// when `name` is taken.
fn create_safely(dir: &Path, remote: &RemoteFile) -> Result<(File, PathBuf), FileFailure> {
    let Some(path) = destination(dir, remote) else {
        return Err(FileFailure::Name);
    };
    let Some(parent) = path.parent() else {
        return Err(FileFailure::Name);
    };
    create_folders(dir, parent)?;
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or_default()
        .to_string();
    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| format!(".{extension}"))
        .unwrap_or_default();
    for attempt in 0..=MAX_CONFLICTS {
        let candidate = if attempt == 0 {
            path.clone()
        } else {
            parent.join(format!("{stem} ({attempt}){extension}"))
        };
        // `create_new` is the only way to be sure: it refuses a file that appeared meanwhile.
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => return Ok((file, candidate)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(FileFailure::Unreadable),
        }
    }
    Err(FileFailure::Name)
}

/// What the remote's clipboard last offered as files, as this side may save it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteFile {
    pub name: String,
    pub relative: Option<String>,
    pub size: u64,
    pub is_dir: bool,
}

/// One direction of a transfer, as the tab's progress shows it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    /// Local files offered to the remote (R10a).
    Offer,
    /// Remote files saved locally (R10c).
    Download,
}

impl Direction {
    fn as_str(self) -> &'static str {
        match self {
            Self::Offer => "offer",
            Self::Download => "download",
        }
    }
}

/// What the tab reads: whether the remote's clipboard holds files (R10c's menu item), and how the
/// current transfer is going.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesView {
    pub remote_files: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transfer: Option<TransferView>,
}

/// A transfer's progress as the tab's toast shows it (R10a: files, bytes and Cancel; R10c the same
/// the other way).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferView {
    pub direction: &'static str,
    pub files: usize,
    pub files_done: usize,
    pub bytes: u64,
    pub bytes_done: u64,
    pub cancelled: bool,
    pub failed: Option<&'static str>,
}

/// The offer of R10a: what was offered, and what the remote has pulled.
#[derive(Debug)]
struct Offer {
    bytes: u64,
    cancelled: bool,
    failed: Option<&'static str>,
}

/// The file being downloaded now.
#[derive(Debug)]
struct Current {
    file: File,
    offset: u64,
    size: u64,
}

/// A download the user asked for (R10c), with the remote file list it walks.
#[derive(Debug)]
struct Download {
    dir: PathBuf,
    files: Vec<RemoteFile>,
    /// The index of the file being received, or the next one to start.
    next: usize,
    current: Option<Current>,
    stream: u32,
    /// A `SIZE` request is outstanding for the file at `next`.
    sizing: bool,
    /// The lock the remote's list came under, when one was negotiated.
    lock: Option<u32>,
    bytes: u64,
    bytes_done: u64,
    files_done: usize,
    cancelled: bool,
    failed: Option<&'static str>,
}

impl Download {
    /// How its progress reads.
    fn view(&self) -> TransferView {
        TransferView {
            direction: Direction::Download.as_str(),
            files: self.files.iter().filter(|file| !file.is_dir).count(),
            files_done: self.files_done,
            bytes: self.bytes,
            bytes_done: self.bytes_done,
            cancelled: self.cancelled,
            failed: self.failed,
        }
    }
}

/// Everything the file transfers know, behind one lock.
#[derive(Debug)]
struct Files {
    /// The files of the current offer, by index: what a `FileContents` request may read.
    offered: Vec<LocalFile>,
    /// The bytes already served of each offered file, and whether all of it went.
    served: Vec<u64>,
    done: Vec<bool>,
    /// The offer's own end, when it has one.
    offer: Option<Offer>,
    /// The remote's clipboard offers `FileGroupDescriptorW`.
    remote_files: bool,
    /// The remote's file list, once the remote announced it (R10c).
    remote: Vec<RemoteFile>,
    /// The lock the remote's list came under, when one was negotiated.
    lock: Option<u32>,
    download: Option<Download>,
    /// A download that ended, so its toast can say how (cancelled, failed, done).
    finished: Option<TransferView>,
}

impl Files {
    fn new() -> Self {
        Self {
            offered: Vec::new(),
            served: Vec::new(),
            done: Vec::new(),
            offer: None,
            remote_files: false,
            remote: Vec::new(),
            lock: None,
            download: None,
            finished: None,
        }
    }

    /// The transfer the tab shows: the running download, else the offer, else the last download.
    fn transfer(&self) -> Option<TransferView> {
        if let Some(download) = self.download.as_ref() {
            return Some(download.view());
        }
        if let Some(offer) = self.offer.as_ref() {
            return Some(TransferView {
                direction: Direction::Offer.as_str(),
                files: self.offered.len(),
                files_done: self.done.iter().filter(|done| **done).count(),
                bytes: offer.bytes,
                bytes_done: self.served.iter().sum(),
                cancelled: offer.cancelled,
                failed: offer.failed,
            });
        }
        self.finished
    }
}

/// The state the session loop, the clipboard's callbacks and the app's commands share.
pub struct FileShare {
    queue: Arc<Mutex<VecDeque<Intent>>>,
    state: Mutex<Files>,
    /// The offer (R10a) was cancelled: every further `FileContents` request is refused (§9).
    offer_cancelled: AtomicBool,
    /// The download (R10c) was cancelled: it stops at the next request. The two directions cancel
    /// apart, so stopping a save never refuses the files of a drop still being pasted (L71).
    download_cancelled: AtomicBool,
    /// Resolves when the remote acknowledges (or refuses) the format list of an offer, and
    /// `rdp_copy_files` is waiting for it (R10b: the drop's click and Ctrl+V go after it).
    acknowledged: Mutex<Option<tokio::sync::oneshot::Sender<bool>>>,
    /// How the clipboard thread is woken when something is queued while the wire is idle: an offer
    /// or a save must not wait for the remote's next PDU to be written.
    wake: Mutex<Option<std::sync::mpsc::Sender<super::clipboard::Request>>>,
}

impl std::fmt::Debug for FileShare {
    /// §9: a share never prints a path or a name.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FileShare")
            .field(
                "offer_cancelled",
                &self.offer_cancelled.load(Ordering::Relaxed),
            )
            .field(
                "download_cancelled",
                &self.download_cancelled.load(Ordering::Relaxed),
            )
            .finish_non_exhaustive()
    }
}

impl Default for FileShare {
    fn default() -> Self {
        Self::new()
    }
}

impl FileShare {
    pub fn new() -> Self {
        Self {
            queue: Arc::new(Mutex::new(VecDeque::new())),
            state: Mutex::new(Files::new()),
            offer_cancelled: AtomicBool::new(false),
            download_cancelled: AtomicBool::new(false),
            acknowledged: Mutex::new(None),
            wake: Mutex::new(None),
        }
    }

    /// The clipboard thread's requests, so a queued transfer wakes the session loop (see
    /// [`Self::wake`]).
    pub fn set_wake(&self, requests: std::sync::mpsc::Sender<super::clipboard::Request>) {
        let mut slot = self
            .wake
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = Some(requests);
    }

    /// Tells the session loop that the queue has something to write. A thread that is gone needs no
    /// wake: there is no clipboard to write to.
    fn wake(&self) {
        let sender = {
            let slot = self
                .wake
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            slot.clone()
        };
        if let Some(sender) = sender {
            let _ = sender.send(super::clipboard::Request::Wake);
        }
    }

    /// The intents the session loop writes, shared with the [`super::clipboard::Clipboard`] whose
    /// callbacks fill it.
    pub fn queue(&self) -> Arc<Mutex<VecDeque<Intent>>> {
        self.queue.clone()
    }

    fn lock(&self) -> MutexGuard<'_, Files> {
        // A panic while locked cannot leave the state half-updated: every method is one update.
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn push(&self, intent: Intent) {
        let mut queue = self
            .queue
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queue.push_back(intent);
    }

    /// What the tab shows: whether the remote's clipboard has files, and the transfer's progress.
    pub fn view(&self) -> FilesView {
        let state = self.lock();
        FilesView {
            remote_files: state.remote_files,
            transfer: state.transfer(),
        }
    }

    /// The remote's clipboard now offers this side's files (R10a): the descriptors are queued as the
    /// channel's next format list, and the return value is told whether the remote accepted it
    /// (R10b's click and Ctrl+V wait for that answer).
    pub fn offer(&self, files: Vec<LocalFile>) -> tokio::sync::oneshot::Receiver<bool> {
        let descriptors: Vec<FileDescriptor> = files.iter().map(LocalFile::descriptor).collect();
        let count = descriptors.len();
        let bytes = files.iter().map(|file| file.size).sum();
        {
            let mut state = self.lock();
            state.served = vec![0; count];
            state.done = vec![false; count];
            state.offered = files;
            state.offer = Some(Offer {
                bytes,
                cancelled: false,
                failed: None,
            });
            state.finished = None;
        }
        self.offer_cancelled.store(false, Ordering::Relaxed);
        let (acknowledged, answer) = tokio::sync::oneshot::channel();
        {
            let mut slot = self
                .acknowledged
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *slot = Some(acknowledged);
        }
        self.push(Intent::FileCopy(descriptors));
        self.wake();
        answer
    }

    /// The remote answered this side's format list. `false` means it refused it (the remote window
    /// was inactive, or it does not take files), and the paste must not be sent.
    pub fn acknowledge(&self, accepted: bool) {
        let sender = {
            let mut slot = self
                .acknowledged
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            slot.take()
        };
        if let Some(sender) = sender {
            let _ = sender.send(accepted);
        }
    }

    /// The remote's clipboard changed: `true` when it offers files this side could save (R10c).
    pub fn set_remote_files(&self, offered: bool) {
        let mut state = self.lock();
        state.remote_files = offered;
        if !offered {
            state.remote.clear();
            state.lock = None;
        }
    }

    /// Whether the remote's file list is known (a download can start).
    pub fn has_remote_list(&self) -> bool {
        !self.lock().remote.is_empty()
    }

    /// The remote's file list, as the channel read it (R10c). Returns whether a download is waiting
    /// for it.
    pub fn set_remote_list(&self, files: Vec<RemoteFile>, lock: Option<u32>) -> bool {
        let mut state = self.lock();
        state.remote_files = true;
        state.remote = files.clone();
        state.lock = lock;
        if let Some(download) = state.download.as_mut() {
            download.files = files;
            download.lock = lock;
            return true;
        }
        false
    }

    /// The user asked to save the remote's files into `dir` (R10c). False when a download is
    /// already running.
    pub fn begin_download(&self, dir: PathBuf) -> bool {
        let mut state = self.lock();
        if state.download.is_some() {
            return false;
        }
        // A new transfer replaces the last one's toast: an old offer's progress is not news.
        state.finished = None;
        state.offer = None;
        let known = state.remote.clone();
        state.download = Some(Download {
            dir,
            files: known,
            next: 0,
            current: None,
            stream: 0,
            sizing: false,
            lock: state.lock,
            bytes: 0,
            bytes_done: 0,
            files_done: 0,
            cancelled: false,
            failed: None,
        });
        self.download_cancelled.store(false, Ordering::Relaxed);
        true
    }

    /// The download's next request: a `SIZE` for the file it starts, a `RANGE` for the rest.
    pub fn download_request(&self) -> Option<FileContentsRequest> {
        let mut state = self.lock();
        let cancelled = self.download_cancelled.load(Ordering::Relaxed);
        step(&mut state, cancelled)
    }

    /// The remote answered a `FileContents` request of the download: what to ask for next.
    pub fn on_download_response(
        &self,
        response: &FileContentsResponse<'_>,
    ) -> Option<FileContentsRequest> {
        let cancelled = self.download_cancelled.load(Ordering::Relaxed);
        let mut state = self.lock();
        if cancelled {
            finish(&mut state, None, true);
            return None;
        }
        let outcome = {
            let download = state.download.as_mut()?;
            if response.is_error() {
                Err(FileFailure::Refused)
            } else if download.sizing {
                download.sizing = false;
                match response.data_as_size() {
                    Ok(size) => sized(download, size),
                    Err(_) => Err(FileFailure::Unreadable),
                }
            } else {
                received(download, response.data())
            }
        };
        match outcome {
            Ok(()) => step(&mut state, false),
            Err(failure) => {
                fail(&mut state, failure);
                None
            }
        }
    }

    /// Serves one `FileContents` request of the remote (R10a): `SIZE` or a `RANGE` inside a file of
    /// the current offer. Anything else is a failure response, so the remote is never left waiting.
    /// A `RANGE` answers at most [`CHUNK`] bytes and at most what the file still holds here: the
    /// remote's `cbRequested` is a maximum (MS-RDPECLIP 2.2.5.3), so a request that reaches past
    /// the end is answered with the short tail rather than a failure — a failure there is what
    /// aborted a Windows Explorer paste of a file the remote asked for in whole chunks.
    pub fn serve(&self, request: &FileContentsRequest) -> OwnedFileContentsResponse {
        let mut state = self.lock();
        if self.offer_cancelled.load(Ordering::Relaxed) {
            return FileContentsResponse::new_error(request.stream_id).into_owned();
        }
        let index = usize::try_from(request.index).unwrap_or(usize::MAX);
        let Some(file) = state.offered.get(index) else {
            return FileContentsResponse::new_error(request.stream_id).into_owned();
        };
        if file.is_dir {
            return FileContentsResponse::new_error(request.stream_id).into_owned();
        }
        // The size the disk has now, not the one the offer was made with.
        let Ok(meta) = fs::metadata(&file.path) else {
            return FileContentsResponse::new_error(request.stream_id).into_owned();
        };
        if !meta.is_file() {
            return FileContentsResponse::new_error(request.stream_id).into_owned();
        }
        let size = meta.len();
        if request.flags.contains(FileContentsFlags::SIZE) {
            if let Some(saved) = state.offered.get_mut(index) {
                saved.size = size;
            }
            return FileContentsResponse::new_size_response(request.stream_id, size).into_owned();
        }
        if !request.flags.contains(FileContentsFlags::RANGE) {
            return FileContentsResponse::new_error(request.stream_id).into_owned();
        }
        let remaining = size.saturating_sub(request.position);
        if request.requested_size == 0 || request.position > size {
            refuse(&mut state, request, remaining);
            return FileContentsResponse::new_error(request.stream_id).into_owned();
        }
        // Never more than one chunk, and never more than the file still holds: `cbRequested` is a
        // maximum, so a whole chunk asked for near the end is answered with the tail.
        let len = request
            .requested_size
            .min(CHUNK)
            .min(u32::try_from(remaining).unwrap_or(u32::MAX));
        if len == 0 {
            // Nothing left, and nothing to read: an empty answer is the end of the file, not a
            // failure (a failure response is what aborts the remote's copy).
            return FileContentsResponse::new_data_response(request.stream_id, Vec::new())
                .into_owned();
        }
        let data = match read_range(&file.path, request.position, len) {
            Ok(data) if !data.is_empty() => data,
            _ => {
                refuse(&mut state, request, remaining);
                return FileContentsResponse::new_error(request.stream_id).into_owned();
            }
        };
        let served = data.len() as u64;
        if let Some(total) = state.served.get_mut(index) {
            *total = total.saturating_add(served);
            let whole = *total >= size;
            if let Some(done) = state.done.get_mut(index) {
                *done = whole;
            }
        }
        FileContentsResponse::new_data_response(request.stream_id, data).into_owned()
    }

    /// R10c: the user chose Save copied files…, into `dir`: the session loop starts the download on
    /// its next drain ([`Intent::SaveFiles`]).
    pub fn request_save(&self, dir: PathBuf) {
        self.push(Intent::SaveFiles(dir));
        self.wake();
    }

    /// The user cancelled the transfer whose toast they saw: a running download stops at once,
    /// otherwise the offer is refused from here on (§9). Only one of the two is cancelled, so a
    /// save never takes the files of a drop that is still being pasted with it (L71).
    pub fn cancel(&self) {
        let mut state = self.lock();
        if state.download.is_some() {
            self.download_cancelled.store(true, Ordering::Relaxed);
            finish(&mut state, None, true);
            return;
        }
        self.offer_cancelled.store(true, Ordering::Relaxed);
        if let Some(offer) = state.offer.as_mut() {
            offer.cancelled = true;
        }
    }

    /// Whether a download or an offer is running.
    pub fn transfer_running(&self) -> bool {
        let state = self.lock();
        if state.download.is_some() {
            return true;
        }
        match state.offer.as_ref() {
            Some(offer) => offer.failed.is_none() && !offer.cancelled && !state.done.iter().all(|done| *done),
            None => false,
        }
    }
}

/// Ends the download, keeping how it ended for the tab's toast.
fn finish(state: &mut Files, failed: Option<&'static str>, cancelled: bool) {
    if let Some(download) = state.download.take() {
        let mut view = download.view();
        view.cancelled = cancelled || view.cancelled;
        view.failed = failed.or(view.failed);
        state.finished = Some(view);
    }
}

/// Records why a transfer stopped (§9: the kind, never a name).
fn fail(state: &mut Files, failure: FileFailure) {
    finish(state, Some(failure.kind()), false);
    if let Some(offer) = state.offer.as_mut() {
        offer.failed = Some(failure.kind());
    }
    crate::diaglog::warn(&format!(
        "rdp: file transfer stopped ({})",
        failure.kind()
    ));
}

/// Records a `FileContents` request this side refused, so the offer's toast ends where the remote
/// stopped instead of running until the user cancels it. The log line carries the lengths and the
/// stream id only, never a path, a name or a byte (§9).
fn refuse(state: &mut Files, request: &FileContentsRequest, remaining: u64) {
    fail(state, FileFailure::Refused);
    crate::diaglog::warn(&format!(
        "rdp: file contents refused (stream {}, position {}, requested {}, remaining {})",
        request.stream_id, request.position, request.requested_size, remaining
    ));
}

/// Records a `SIZE` answer: the size of the next file, checked against the transfer's cap, with its
/// destination created before any data is asked for.
fn sized(download: &mut Download, size: u64) -> Result<(), FileFailure> {
    if size > MAX_BYTES || download.bytes.saturating_add(size) > MAX_BYTES {
        return Err(FileFailure::TooLarge);
    }
    let Some(remote) = download.files.get(download.next).cloned() else {
        return Err(FileFailure::Refused);
    };
    let (file, _path) = create_safely(&download.dir, &remote)?;
    download.bytes = download.bytes.saturating_add(size);
    download.current = Some(Current {
        file,
        offset: 0,
        size,
    });
    Ok(())
}

/// Records a `RANGE` answer: its bytes go into the file, and the next range continues after them.
fn received(download: &mut Download, data: &[u8]) -> Result<(), FileFailure> {
    let Some(current) = download.current.as_mut() else {
        return Err(FileFailure::Refused);
    };
    let remaining = current.size.saturating_sub(current.offset);
    let len = data.len() as u64;
    if data.is_empty() || len > remaining {
        return Err(FileFailure::Unreadable);
    }
    current
        .file
        .write_all(data)
        .map_err(|_| FileFailure::Unreadable)?;
    current.offset = current.offset.saturating_add(len);
    download.bytes_done = download.bytes_done.saturating_add(len);
    Ok(())
}

/// What the download's own state machine decided.
enum Advance {
    /// Send this request and wait for its answer.
    Send(FileContentsRequest),
    /// The remote's file list is not known yet.
    Wait,
    /// Every file of the list is in.
    Done,
    /// The transfer cannot go on.
    Failed(FileFailure),
}

/// One file of the remote's list, created (a folder) or its size asked for (a file), or the next
/// range of the file being received.
fn advance(download: &mut Download) -> Advance {
    if download.files.is_empty() {
        return Advance::Wait;
    }
    loop {
        if let Some(current) = download.current.as_ref()
            && current.offset >= current.size
        {
            download.current = None;
            download.files_done = download.files_done.saturating_add(1);
            download.next = download.next.saturating_add(1);
            continue;
        }
        if download.current.is_none() {
            if download.next >= download.files.len() {
                return Advance::Done;
            }
            let Some(remote) = download.files.get(download.next).cloned() else {
                return Advance::Failed(FileFailure::Refused);
            };
            if remote.is_dir {
                let Some(path) = destination(&download.dir, &remote) else {
                    return Advance::Failed(FileFailure::Name);
                };
                if let Err(failure) = create_folders(&download.dir, &path) {
                    return Advance::Failed(failure);
                }
                download.next = download.next.saturating_add(1);
                continue;
            }
            // A file: its real size first (PRD R10c: `SIZE` and `RANGE`).
            let Some(index) = i32::try_from(download.next).ok() else {
                return Advance::Failed(FileFailure::TooMany);
            };
            download.stream = download.stream.wrapping_add(1);
            download.sizing = true;
            return Advance::Send(FileContentsRequest {
                stream_id: download.stream,
                index,
                flags: FileContentsFlags::SIZE,
                position: 0,
                requested_size: 8,
                data_id: download.lock,
            });
        }
        let Some(current) = download.current.as_ref() else {
            return Advance::Failed(FileFailure::Refused);
        };
        let remaining = current.size.saturating_sub(current.offset);
        let len = u32::try_from(remaining.min(u64::from(CHUNK))).unwrap_or(CHUNK);
        let position = current.offset;
        let Some(index) = i32::try_from(download.next).ok() else {
            return Advance::Failed(FileFailure::TooMany);
        };
        download.stream = download.stream.wrapping_add(1);
        return Advance::Send(FileContentsRequest {
            stream_id: download.stream,
            index,
            flags: FileContentsFlags::RANGE,
            position,
            requested_size: len,
            data_id: download.lock,
        });
    }
}

/// Advances the download and returns the next request to send (if any).
fn step(state: &mut Files, cancelled: bool) -> Option<FileContentsRequest> {
    if cancelled {
        finish(state, None, true);
        return None;
    }
    let download = state.download.as_mut()?;
    let outcome = advance(download);
    match outcome {
        Advance::Send(request) => Some(request),
        Advance::Wait => None,
        Advance::Done => {
            finish(state, None, false);
            None
        }
        Advance::Failed(failure) => {
            fail(state, failure);
            None
        }
    }
}
