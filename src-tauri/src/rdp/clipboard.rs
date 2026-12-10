//! R10: the shared clipboard (PRD slice 13), text and images, both ways.
//!
//! The session joins the CLIPRDR static virtual channel (`ironrdp-cliprdr` 0.9) whenever the
//! session's `clipboard` switch is on. **Off, the channel is not offered at all**: the server never
//! announces its clipboard and PlexusTerm never announces the local one.
//!
//! # Delayed rendering (R10)
//!
//! The remote is told only what the local clipboard **offers**: a format list naming
//! `CF_UNICODETEXT` for text or `CF_DIB` for an image. Nothing is sent until the remote asks for a
//! format (a paste there), and then only that format's data. The local clipboard is announced when
//! the channel is initialized, when the pane gains the keyboard focus, and whenever it changes
//! while the pane has it.
//!
//! The other way round, when the remote copies, this side asks for the best format it can show
//! (text, else `CF_DIB`, else `CF_DIBV5`, else a format named `PNG`) and puts the result on the
//! local clipboard: copying on the remote computer is what makes a paste here work.
//!
//! # §9 limits
//!
//! Text from the remote is capped at [`TEXT_LIMIT`], images at [`IMAGE_MAX_SIDE`] a side and
//! [`IMAGE_MAX_BYTES`] decoded. Anything else the remote offers is refused (never requested), a
//! data response that does not decode is dropped, and neither the session nor the app panics on a
//! clipboard it cannot read.
//!
//! **Clipboard contents never reach a log.** [`Content`], [`Image`], [`Intent`] and [`Backend`]
//! print their shape, never their bytes, and every failure is logged by kind ([`Failure`]).
//!
//! # Threads
//!
//! The OS clipboard is read and written by one thread of its own ([`SystemClipboard`], behind the
//! app's clipboard plugin): reading it may block (the Tauri plugin warns that it must not run on
//! the main thread), and this way the session loop only ever handles the small messages the thread
//! sends it. That thread also holds the [`LoopDetector`] that keeps a clipboard copied on the
//! remote from being announced straight back to it.

use std::collections::VecDeque;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ironrdp_cliprdr::backend::CliprdrBackend;
use ironrdp_cliprdr::loop_detector::{ClipboardSource, LoopDetectionConfig, LoopDetector};
use ironrdp_cliprdr::pdu::{
    ClipboardFormat, ClipboardFormatId, ClipboardGeneralCapabilityFlags, FileContentsRequest,
    FileContentsResponse, FileDescriptor, FormatDataRequest, FormatDataResponse, LockDataId,
    OwnedFileContentsResponse, OwnedFormatDataResponse,
};
use tokio::sync::mpsc as async_mpsc;

use super::files::{FileShare, RemoteFile};

/// The most text either way may carry (PRD §9).
pub const TEXT_LIMIT: usize = 16 * 1024 * 1024;
/// The largest image side either way accepts (PRD §9).
pub const IMAGE_MAX_SIDE: u32 = 8192;
/// The most decoded pixels an image may have (PRD §9).
pub const IMAGE_MAX_BYTES: usize = 256 * 1024 * 1024;
/// How often a focused pane's clipboard is read to see whether it changed.
pub const POLL: Duration = Duration::from_millis(500);
/// Every this many polls a clipboard that holds no text is read as an image, which costs more.
const IMAGE_EVERY: u32 = 4;
/// How long a clipboard copied on the remote is not announced back to it (the echo of its own
/// copy), in milliseconds.
const LOOP_WINDOW_MS: u64 = 2_000;
/// The messages the clipboard thread may have waiting for the session loop.
const EVENT_QUEUE: usize = 8;
/// The format data requests this side may be waiting for an answer to (a copy on the remote, and
/// a second one arriving before the first is answered).
const PASTING_MAX: usize = 8;
/// The formats kept from the remote's last clipboard (a paste chooses among them).
const REMOTE_FORMATS_MAX: usize = 64;
/// A PNG's first bytes, as the clipboard carries them.
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

/// An image on the clipboard: RGBA, row 0 at the top.
#[derive(Clone, PartialEq, Eq)]
pub struct Image {
    pub rgba: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// §9: an image never prints its pixels.
impl std::fmt::Debug for Image {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Image")
            .field("width", &self.width)
            .field("height", &self.height)
            .finish_non_exhaustive()
    }
}

/// One clipboard content: the text, or the image, both sides copy.
#[derive(Clone, PartialEq, Eq)]
pub enum Content {
    Text(String),
    Image(Image),
}

/// §9: clipboard content never prints what it holds.
impl std::fmt::Debug for Content {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Text(text) => f
                .debug_struct("Text")
                .field("bytes", &text.len())
                .finish_non_exhaustive(),
            Self::Image(image) => f.debug_tuple("Image").field(image).finish(),
        }
    }
}

impl Content {
    /// The bytes a loop detector hashes: the text as UTF-8, the pixels as they are.
    fn bytes(&self) -> &[u8] {
        match self {
            Self::Text(text) => text.as_bytes(),
            Self::Image(image) => &image.rgba,
        }
    }
}

/// What the clipboard could not do, for a log line (§9: never the content).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    /// The OS clipboard could not be read or written.
    Clipboard,
    /// The remote offered a format PlexusTerm does not show.
    Unsupported,
    /// A text or image over the §9 limits.
    TooLarge,
    /// A text or image that does not decode.
    Malformed,
}

impl Failure {
    /// The code a log line carries.
    pub fn kind(self) -> &'static str {
        match self {
            Self::Clipboard => "clipboard",
            Self::Unsupported => "unsupported",
            Self::TooLarge => "too-large",
            Self::Malformed => "malformed",
        }
    }
}

/// Why one clipboard value was refused ([`Failure`]).
pub type Refusal = Failure;

/// The clipboard of the computer PlexusTerm runs on: the app's clipboard plugin in the app, a fake
/// in tests.
pub trait SystemClipboard: Send {
    /// The clipboard's text, when it holds any.
    fn read_text(&mut self) -> Option<String>;
    /// The clipboard's image, when it holds one (`None` when it is too large to be one).
    fn read_image(&mut self) -> Option<Image>;
    /// Puts `text` on the clipboard. False when the clipboard refused it.
    fn write_text(&mut self, text: &str) -> bool;
    /// Puts `image` on the clipboard. False when the clipboard refused it.
    fn write_image(&mut self, image: &Image) -> bool;
}

/// The OS clipboard through Tauri's clipboard plugin (`tauri-plugin-clipboard-manager`), which is
/// what R10 asks for instead of the CLIPRDR-native backends.
pub struct AppClipboard {
    app: tauri::AppHandle,
}

impl AppClipboard {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
}

/// The plugin's clipboard, which needs no runtime and never runs on the main thread here: it is
/// only ever called on the clipboard thread ([`Clipboard::start`]).
impl SystemClipboard for AppClipboard {
    fn read_text(&mut self) -> Option<String> {
        use tauri_plugin_clipboard_manager::ClipboardExt as _;
        self.app.clipboard().read_text().ok()
    }

    fn read_image(&mut self) -> Option<Image> {
        use tauri_plugin_clipboard_manager::ClipboardExt as _;
        let image = self.app.clipboard().read_image().ok()?;
        let (width, height) = (image.width(), image.height());
        if width == 0 || height == 0 || width > IMAGE_MAX_SIDE || height > IMAGE_MAX_SIDE {
            return None;
        }
        let rgba = image.rgba().to_vec();
        if rgba.len()
            != (width as usize)
                .checked_mul(height as usize)?
                .checked_mul(4)?
        {
            return None;
        }
        Some(Image {
            rgba,
            width,
            height,
        })
    }

    fn write_text(&mut self, text: &str) -> bool {
        use tauri_plugin_clipboard_manager::ClipboardExt as _;
        self.app.clipboard().write_text(text).is_ok()
    }

    fn write_image(&mut self, image: &Image) -> bool {
        use tauri_plugin_clipboard_manager::ClipboardExt as _;
        let owned = tauri::image::Image::new_owned(image.rgba.clone(), image.width, image.height);
        self.app.clipboard().write_image(&owned).is_ok()
    }
}

/// What the session loop must send on the CLIPRDR channel, in order. The backend's callbacks only
/// queue these: the loop owns the processor (`Cliprdr::initiate_copy`, `submit_format_data`).
pub enum Intent {
    /// A format list: what the local clipboard offers (no data, R10's delayed rendering).
    Copy(Vec<ClipboardFormat>),
    /// The answer to a format data request from the remote.
    Data(OwnedFormatDataResponse),
    /// Asks the remote for the data of a format it offers (a copy on the remote side).
    Paste(ClipboardFormatId),
    /// R10a: offers local files to the remote as `FileGroupDescriptorW`.
    FileCopy(Vec<FileDescriptor>),
    /// R10a: the answer to a file contents request from the remote (a `SIZE` or a `RANGE`).
    FileContents(OwnedFileContentsResponse),
    /// R10c: a `FileContents` request of a download (`SIZE`, then `RANGE`).
    FileRequest(FileContentsRequest),
    /// R10c: the remote's files are saved into this folder; the loop starts the download.
    SaveFiles(std::path::PathBuf),
}

/// §9: an intent never prints the data it carries.
impl std::fmt::Debug for Intent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Copy(formats) => f.debug_tuple("Copy").field(&formats.len()).finish(),
            Self::Data(data) => f
                .debug_struct("Data")
                .field("bytes", &data.data().len())
                .finish_non_exhaustive(),
            Self::Paste(format) => f.debug_tuple("Paste").field(format).finish(),
            Self::FileCopy(files) => f.debug_tuple("FileCopy").field(&files.len()).finish(),
            Self::FileContents(data) => f
                .debug_struct("FileContents")
                .field("bytes", &data.data().len())
                .finish_non_exhaustive(),
            Self::FileRequest(request) => f.debug_tuple("FileRequest").field(request).finish(),
            Self::SaveFiles(_) => f.debug_tuple("SaveFiles").finish_non_exhaustive(),
        }
    }
}

/// What the session asks of the clipboard thread.
pub enum Request {
    /// The pane gained or lost the keyboard focus (R10: only a focused pane announces changes).
    Focus(bool),
    /// Something was queued for the session loop while the wire was idle (a file offer, a save):
    /// wake it, so it drains the queue instead of waiting for the next PDU.
    Wake,
    /// The channel is ready: the clipboard may be polled from now on.
    Ready,
    /// Announce what the local clipboard offers now (the channel is being initialized).
    Announce,
    /// The remote asked for this format: answer with its data.
    Read(ClipboardFormatId),
    /// The remote's data goes on the local clipboard.
    Write(Content),
}

/// What the clipboard thread reports to the session loop.
pub enum Event {
    /// The session loop has something to write (see [`Request::Wake`]); nothing else.
    Wake,
    /// The local clipboard offers these formats now; the list may be empty.
    Announce(Vec<ClipboardFormat>),
    /// The answer to a [`Request::Read`].
    Data(OwnedFormatDataResponse),
    /// Something the clipboard could not do (§9: a code, never the data).
    Failed(Failure),
}

/// A live clipboard: the thread that owns the OS clipboard, the queue of intents its callbacks
/// filled, and the events it reports.
pub struct Clipboard {
    requests: Sender<Request>,
    queue: Arc<Mutex<VecDeque<Intent>>>,
    /// The file transfers of this session (R10a–R10c), shared with the app's commands.
    share: Arc<FileShare>,
    events: async_mpsc::Receiver<Event>,
    /// The pane had the keyboard, as the tab last reported it.
    focused: bool,
}

impl Clipboard {
    /// Starts the clipboard thread over `system`. `None` when no thread could be started: the
    /// session then runs without a clipboard, which is never a reason to fail a connection. The
    /// failure is logged by kind, so a clipboard-less session is never silent about why (L70
    /// R4-clipboard-spawn-silent-degrade).
    pub fn start(system: Box<dyn SystemClipboard>, share: Arc<FileShare>) -> Option<Self> {
        let (requests, inbox) = std::sync::mpsc::channel();
        let (outbox, events) = async_mpsc::channel(EVENT_QUEUE);
        let spawned = std::thread::Builder::new()
            .name("rdp-clipboard".to_string())
            .spawn(move || run(system, inbox, outbox));
        if let Err(err) = spawned {
            let kind = match err.kind() {
                std::io::ErrorKind::WouldBlock => "would-block",
                std::io::ErrorKind::OutOfMemory => "out-of-memory",
                std::io::ErrorKind::PermissionDenied => "permission-denied",
                _ => "failed",
            };
            crate::diaglog::warn(&format!("rdp: clipboard thread not started ({kind})"));
            return None;
        }
        let clipboard = Self {
            requests,
            queue: share.queue(),
            share,
            events,
            focused: false,
        };
        clipboard.share.set_wake(clipboard.requests.clone());
        Some(clipboard)
    }

    /// The [`CliprdrBackend`] the CLIPRDR channel drives. One per session: the channel ends with
    /// it.
    pub fn backend(&self) -> Box<dyn CliprdrBackend> {
        Box::new(Backend {
            queue: self.queue.clone(),
            share: self.share.clone(),
            requests: self.requests.clone(),
            pasting: VecDeque::new(),
            remote: Vec::new(),
            remote_file_list: None,
            capabilities: ClipboardGeneralCapabilityFlags::empty(),
        })
    }

    /// The pane gained or lost the keyboard focus (R10): a focused pane announces its clipboard,
    /// and polls it for changes.
    pub fn focus(&mut self, focused: bool) {
        if self.focused == focused {
            return;
        }
        self.focused = focused;
        let _ = self.requests.send(Request::Focus(focused));
    }

    /// The clipboard thread's next event; `None` when it ended.
    pub async fn next_event(&mut self) -> Option<Event> {
        self.events.recv().await
    }

    /// The intents the channel's callbacks queued since the last call, in the order they were
    /// produced.
    pub fn take_intents(&mut self) -> Vec<Intent> {
        let mut queue = match self.queue.lock() {
            Ok(queue) => queue,
            // A poisoned queue means a callback panicked while holding it: nothing to send.
            Err(poisoned) => poisoned.into_inner(),
        };
        queue.drain(..).collect()
    }

    /// Queues what the session must send next: what the clipboard thread reported, which the
    /// channel's own callbacks then follow in the same drain.
    pub fn push(&self, intent: Intent) {
        let mut queue = match self.queue.lock() {
            Ok(queue) => queue,
            Err(poisoned) => poisoned.into_inner(),
        };
        queue.push_back(intent);
    }
}

/// The [`CliprdrBackend`] behind the channel (see [`Clipboard::backend`]). It holds no clipboard
/// content and never prints what passes through it.
pub struct Backend {
    /// What the session loop must send, in order.
    queue: Arc<Mutex<VecDeque<Intent>>>,
    /// The file transfers of this session (R10a–R10c).
    share: Arc<FileShare>,
    /// The clipboard thread's requests.
    requests: Sender<Request>,
    /// The format data requests sent to the remote and not answered yet, oldest first.
    pasting: VecDeque<ClipboardFormatId>,
    /// The formats the remote's clipboard last offered (bounded; slice 13b uses them).
    remote: Vec<ClipboardFormat>,
    /// The remote's `FileGroupDescriptorW` format, when its clipboard offers files (R10c).
    remote_file_list: Option<ClipboardFormatId>,
    /// What the remote negotiated (file streams are what R10a–R10c need).
    capabilities: ClipboardGeneralCapabilityFlags,
}

/// §9: the backend never prints what it is carrying.
impl std::fmt::Debug for Backend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CliprdrBackend")
            .field("pasting", &self.pasting)
            .field("remote", &self.remote.len())
            .field("remote_file_list", &self.remote_file_list)
            .finish_non_exhaustive()
    }
}

impl ironrdp_core::AsAny for Backend {
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
        self
    }
}

impl Backend {
    fn request(&self, request: Request) {
        // The thread is gone: the session has no clipboard, which nothing here can fix.
        let _ = self.requests.send(request);
    }

    fn push(&self, intent: Intent) {
        let mut queue = match self.queue.lock() {
            Ok(queue) => queue,
            Err(poisoned) => poisoned.into_inner(),
        };
        queue.push_back(intent);
    }

    /// The formats the remote's clipboard last offered (the tests inspect it; slice 13b serves
    /// files from it).
    #[cfg(test)]
    pub fn remote_formats(&self) -> &[ClipboardFormat] {
        &self.remote
    }

    /// What the remote negotiated for the channel (no capability is needed for text and images).
    #[cfg(test)]
    pub fn negotiated(&self) -> ClipboardGeneralCapabilityFlags {
        self.capabilities
    }

    /// The formats this side asked the remote for and has not been answered for yet.
    #[cfg(test)]
    pub fn pasting(&self) -> &VecDeque<ClipboardFormatId> {
        &self.pasting
    }
}

impl CliprdrBackend for Backend {
    fn temporary_directory(&self) -> &str {
        // Nothing is unpacked here: a download goes to the folder the user chose (R10c).
        ""
    }

    /// R10a: with the clipboard shared, files travel too (`CB_STREAM_FILECLIP_ENABLED`), which is
    /// what makes `initiate_file_copy` and `FileContents` legal on the channel. Off, the whole
    /// channel is not offered.
    fn client_capabilities(&self) -> ClipboardGeneralCapabilityFlags {
        ClipboardGeneralCapabilityFlags::STREAM_FILECLIP_ENABLED
    }

    /// The channel finished its initialization: the local clipboard may now be announced and
    /// polled for changes.
    fn on_ready(&mut self) {
        self.request(Request::Ready);
    }

    /// The server is ready for this side's format list (which is what completes the channel's
    /// initialization).
    fn on_request_format_list(&mut self) {
        self.request(Request::Announce);
    }

    fn on_process_negotiated_capabilities(
        &mut self,
        capabilities: ClipboardGeneralCapabilityFlags,
    ) {
        self.capabilities = capabilities;
    }

    /// The remote copied: this side asks for the richest format it can show, so a paste here
    /// works (R10). A file list is not pasted: files are saved only when the user asks (R10c).
    fn on_remote_copy(&mut self, available_formats: &[ClipboardFormat]) {
        self.remote.clear();
        self.remote
            .extend(available_formats.iter().take(REMOTE_FORMATS_MAX).cloned());
        // R10c: the remote's clipboard holds files. The tab offers Save copied files…, and nothing
        // is downloaded until it is chosen.
        self.remote_file_list = available_formats.iter().find_map(|format| {
            let name = format.name()?;
            name.value()
                .eq_ignore_ascii_case(FILE_LIST_FORMAT)
                .then_some(format.id())
        });
        self.share.set_remote_files(self.remote_file_list.is_some());
        let Some(format) = paste_format(available_formats) else {
            return;
        };
        if self.pasting.len() >= PASTING_MAX {
            self.pasting.pop_front();
        }
        self.pasting.push_back(format);
        self.push(Intent::Paste(format));
    }

    /// The remote answered this side's format list (R10a): an accepted file list is what a drop's
    /// click and Ctrl+V wait for (R10b).
    fn on_format_list_response(&mut self, ok: bool) {
        self.share.acknowledge(ok);
    }

    /// The remote wants the local clipboard's data (a paste there): the thread reads it now, and
    /// the session answers when it has it.
    fn on_format_data_request(&mut self, request: FormatDataRequest) {
        self.request(Request::Read(request.format));
    }

    /// The remote answered a paste: its data goes on the local clipboard.
    fn on_format_data_response(&mut self, response: FormatDataResponse<'_>) {
        let Some(format) = self.pasting.pop_front() else {
            return;
        };
        if response.is_error() {
            return;
        }
        match content_of(format, response.data()) {
            // An empty text says nothing new, and a refusal is only worth its kind (§9).
            Ok(None) => {}
            Ok(Some(content)) => self.request(Request::Write(content)),
            Err(failure) => {
                crate::diaglog::warn(&format!("rdp: clipboard data refused ({})", failure.kind()))
            }
        }
    }

    /// R10a: the remote pastes the files this side offered. Only an index of the current offer, and
    /// only a range inside that file, is served; anything else is a failure (§9).
    fn on_file_contents_request(&mut self, request: FileContentsRequest) {
        let response = self.share.serve(&request);
        self.push(Intent::FileContents(response));
    }

    /// R10c: the remote answered a `FileContents` request of a download: the next one goes out, or
    /// the transfer ends.
    fn on_file_contents_response(&mut self, response: FileContentsResponse<'_>) {
        if let Some(request) = self.share.on_download_response(&response) {
            self.push(Intent::FileRequest(request));
        }
    }

    /// R10c: the remote's file list arrived. A download waiting for it starts now; without one it is
    /// only remembered, so the tab can offer to save it.
    fn on_remote_file_list(&mut self, files: &[FileDescriptor], clip_data_id: Option<u32>) {
        let remote: Vec<RemoteFile> = files.iter().map(remote_file_of).collect();
        let waiting = self.share.set_remote_list(remote, clip_data_id);
        if waiting && let Some(request) = self.share.download_request() {
            self.push(Intent::FileRequest(request));
        }
    }

    fn on_lock(&mut self, _data_id: LockDataId) {}

    fn on_unlock(&mut self, _data_id: LockDataId) {}
}

impl Backend {
    /// R10c: the user chose Save copied files…, into `dir`. The remote's file list is asked for when
    /// it is not known yet; the download then starts with its first `SIZE` request. False when a
    /// download is already running.
    pub fn start_save(&mut self, dir: std::path::PathBuf) -> bool {
        if !self.share.begin_download(dir) {
            return false;
        }
        if self.share.has_remote_list() {
            if let Some(request) = self.share.download_request() {
                self.push(Intent::FileRequest(request));
            }
            return true;
        }
        match self.remote_file_list {
            // The clock's paste of the remote's file list: a FormatDataResponse, which the channel
            // turns into `on_remote_file_list`.
            Some(format) => {
                self.push(Intent::Paste(format));
                true
            }
            // The remote's clipboard stopped offering files: nothing to save.
            None => {
                self.share.cancel();
                false
            }
        }
    }
}

/// The `FileGroupDescriptorW` format's name on the wire (MS-RDPECLIP 1.3.1.2).
const FILE_LIST_FORMAT: &str = "FileGroupDescriptorW";

/// One file of the remote's list, as this side may save it (§9: the name stays untrusted).
fn remote_file_of(descriptor: &FileDescriptor) -> RemoteFile {
    use ironrdp_cliprdr::pdu::ClipboardFileAttributes;
    RemoteFile {
        name: descriptor.name.clone(),
        relative: descriptor.relative_path.clone(),
        size: descriptor.file_size.unwrap_or(0),
        is_dir: descriptor
            .attributes
            .is_some_and(|attributes| attributes.contains(ClipboardFileAttributes::DIRECTORY)),
    }
}

/// The formats a content offers the remote (a format list only, R10).
pub fn formats_of(content: &Content) -> Vec<ClipboardFormat> {
    match content {
        Content::Text(_) => vec![ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)],
        Content::Image(_) => vec![ClipboardFormat::new(ClipboardFormatId::CF_DIB)],
    }
}

/// The format this side asks the remote for when it copies: the richest one PlexusTerm can show
/// (R10, PRD §9: anything else is never requested).
pub fn paste_format(formats: &[ClipboardFormat]) -> Option<ClipboardFormatId> {
    let any = |id: ClipboardFormatId| formats.iter().any(|format| format.id() == id);
    if any(ClipboardFormatId::CF_UNICODETEXT) {
        return Some(ClipboardFormatId::CF_UNICODETEXT);
    }
    if any(ClipboardFormatId::CF_DIB) {
        return Some(ClipboardFormatId::CF_DIB);
    }
    if any(ClipboardFormatId::CF_DIBV5) {
        return Some(ClipboardFormatId::CF_DIBV5);
    }
    formats
        .iter()
        .find(|format| {
            format
                .name()
                .is_some_and(|name| name.value().eq_ignore_ascii_case("PNG"))
        })
        .map(|format| format.id())
}

/// The data the remote sent for `format`, as this side puts it on the local clipboard. `Ok(None)`
/// is data with nothing to show (an empty text); a [`Refusal`] says why it was not used.
pub fn content_of(format: ClipboardFormatId, data: &[u8]) -> Result<Option<Content>, Refusal> {
    match format {
        ClipboardFormatId::CF_UNICODETEXT => {
            if data.len() > TEXT_LIMIT {
                return Err(Failure::TooLarge);
            }
            let text = utf16_text(data);
            Ok((!text.is_empty()).then_some(Content::Text(text)))
        }
        ClipboardFormatId::CF_TEXT => {
            if data.len() > TEXT_LIMIT {
                return Err(Failure::TooLarge);
            }
            let end = data
                .iter()
                .position(|byte| *byte == 0)
                .unwrap_or(data.len());
            let text = String::from_utf8_lossy(&data[..end]).into_owned();
            Ok((!text.is_empty()).then_some(Content::Text(text)))
        }
        ClipboardFormatId::CF_DIB | ClipboardFormatId::CF_DIBV5 => {
            dib_decode(data).map(|image| Some(Content::Image(image)))
        }
        // A registered format (a name of its own) that carries a PNG: what a browser or a modern
        // Windows application copies as an image.
        format if format.is_registered() && data.starts_with(PNG_SIGNATURE) => {
            png_decode(data).map(|image| Some(Content::Image(image)))
        }
        _ => Err(Failure::Unsupported),
    }
}

/// The data the remote asked for, from the local clipboard: the text, or the image as a `CF_DIB`
/// (R10: the data is read when it is asked for, never before). A refusal is an error response, so
/// the remote is never left waiting.
pub fn data_of(
    system: &mut dyn SystemClipboard,
    format: ClipboardFormatId,
) -> OwnedFormatDataResponse {
    match format {
        ClipboardFormatId::CF_UNICODETEXT => match system.read_text() {
            Some(text) if text.len() <= TEXT_LIMIT => FormatDataResponse::new_unicode_string(&text),
            _ => FormatDataResponse::new_error(),
        },
        ClipboardFormatId::CF_DIB => match system.read_image().as_ref().and_then(dib_encode) {
            Some(bytes) => FormatDataResponse::new_data(bytes),
            None => FormatDataResponse::new_error(),
        },
        _ => FormatDataResponse::new_error(),
    }
}

/// A UTF-16LE clipboard text, NUL-terminated, without its terminator. Empty when it does not
/// decode (an odd number of bytes) or holds nothing.
fn utf16_text(data: &[u8]) -> String {
    let (units, rest) = data.as_chunks::<2>();
    if !rest.is_empty() {
        return String::new();
    }
    let units: Vec<u16> = units
        .iter()
        .map(|pair| u16::from_le_bytes(*pair))
        .take_while(|unit| *unit != 0)
        .collect();
    String::from_utf16_lossy(&units)
}

/// One DIB header field, little-endian, at `at`. `None` when the bytes stop before it.
fn head_i32(bytes: &[u8], at: usize) -> Option<i32> {
    let slice = bytes.get(at..at.checked_add(4)?)?;
    let array: [u8; 4] = slice.try_into().ok()?;
    Some(i32::from_le_bytes(array))
}

fn head_u32(bytes: &[u8], at: usize) -> Option<u32> {
    head_i32(bytes, at).map(|value| value as u32)
}

fn head_u16(bytes: &[u8], at: usize) -> Option<u16> {
    let slice = bytes.get(at..at.checked_add(2)?)?;
    let array: [u8; 2] = slice.try_into().ok()?;
    Some(u16::from_le_bytes(array))
}

/// Puts a little-endian 32-bit value at `at` of a DIB header.
fn put_u32_at(dib: &mut [u8], at: usize, value: u32) {
    if let Some(slice) = dib.get_mut(at..at.saturating_add(4)) {
        slice.copy_from_slice(&value.to_le_bytes());
    }
}

/// Puts a little-endian 16-bit value at `at` of a DIB header.
fn put_u16_at(dib: &mut [u8], at: usize, value: u16) {
    if let Some(slice) = dib.get_mut(at..at.saturating_add(2)) {
        slice.copy_from_slice(&value.to_le_bytes());
    }
}

/// Encodes RGBA pixels as a `CF_DIB`: a 40-byte `BITMAPINFOHEADER` and bottom-up BGRA rows, which
/// is what Paint, Word and Explorer read (R10).
pub fn dib_encode(image: &Image) -> Option<Vec<u8>> {
    if image.width == 0 || image.height == 0 {
        return None;
    }
    if image.width > IMAGE_MAX_SIDE || image.height > IMAGE_MAX_SIDE {
        return None;
    }
    let stride = (image.width as usize).checked_mul(4)?;
    let pixels = stride.checked_mul(image.height as usize)?;
    if pixels > IMAGE_MAX_BYTES || image.rgba.len() != pixels {
        return None;
    }
    const HEADER: usize = 40;
    let mut dib = vec![0u8; HEADER.checked_add(pixels)?];
    put_u32_at(&mut dib, 0, 40); // biSize
    put_u32_at(&mut dib, 4, image.width); // biWidth
    put_u32_at(&mut dib, 8, image.height); // biHeight: positive, so the rows are bottom-up
    put_u16_at(&mut dib, 12, 1); // biPlanes
    put_u16_at(&mut dib, 14, 32); // biBitCount
    put_u32_at(&mut dib, 16, 0); // biCompression: BI_RGB
    put_u32_at(&mut dib, 20, u32::try_from(pixels).unwrap_or(u32::MAX)); // biSizeImage
    for y in 0..image.height as usize {
        // The DIB's first row is the picture's last one.
        let source = (image.height as usize - 1 - y).checked_mul(stride)?;
        let target = HEADER.checked_add(y.checked_mul(stride)?)?;
        let src = image.rgba.get(source..source.checked_add(stride)?)?;
        let dst = dib.get_mut(target..target.checked_add(stride)?)?;
        for (pixel, to) in src
            .as_chunks::<4>()
            .0
            .iter()
            .zip(dst.as_chunks_mut::<4>().0.iter_mut())
        {
            // RGBA to BGRA, opaque: an alpha of 0 would paste as fully transparent.
            to.copy_from_slice(&[pixel[2], pixel[1], pixel[0], 0xff]);
        }
    }
    Some(dib)
}

/// Decodes a `CF_DIB`: a `BITMAPINFOHEADER` (or `BITMAPV5HEADER`) with `BI_RGB` 24 or 32 bits a
/// pixel, or the standard `BI_BITFIELDS` masks of 32 bits, into RGBA (R10).
///
/// A 32-bit `BI_RGB` DIB carries no alpha: its fourth byte is padding that Windows GDI leaves
/// whatever it had (a Print Screen leaves zeroes), so the decoded image is always opaque (L69 A5).
pub fn dib_decode(dib: &[u8]) -> Result<Image, Refusal> {
    let header = head_u32(dib, 0).ok_or(Failure::Malformed)?;
    // BITMAPCOREHEADER (12) is the OS/2 form, which a Windows clipboard does not send.
    if header < 40 {
        return Err(Failure::Unsupported);
    }
    let width = head_i32(dib, 4).ok_or(Failure::Malformed)?;
    let height = head_i32(dib, 8).ok_or(Failure::Malformed)?;
    let planes = head_u16(dib, 12).ok_or(Failure::Malformed)?;
    let bits = head_u16(dib, 14).ok_or(Failure::Malformed)?;
    let compression = head_u32(dib, 16).ok_or(Failure::Malformed)?;
    if planes != 1 || !matches!(bits, 24 | 32) {
        return Err(Failure::Unsupported);
    }
    const BI_RGB: u32 = 0;
    const BI_BITFIELDS: u32 = 3;
    if !matches!(compression, BI_RGB | BI_BITFIELDS) {
        return Err(Failure::Unsupported);
    }
    if height == 0 {
        return Err(Failure::Malformed);
    }
    let top_down = height < 0;
    let (width, height) = (width.unsigned_abs(), height.unsigned_abs());
    if width == 0 || height == 0 {
        return Err(Failure::Malformed);
    }
    if width > IMAGE_MAX_SIDE || height > IMAGE_MAX_SIDE {
        return Err(Failure::TooLarge);
    }
    let mut offset = usize::try_from(header).map_err(|_| Failure::Malformed)?;
    let mut opaque = bits == 32 && compression == BI_RGB;
    if compression == BI_BITFIELDS {
        if bits != 32 {
            return Err(Failure::Unsupported);
        }
        // The three masks are the same offsets in every header that has them: after a 40-byte
        // `BITMAPINFOHEADER`, and inside a `BITMAPV4HEADER`/`BITMAPV5HEADER` at 40, 44 and 48.
        let (red, green, blue) = (
            head_u32(dib, 40).ok_or(Failure::Malformed)?,
            head_u32(dib, 44).ok_or(Failure::Malformed)?,
            head_u32(dib, 48).ok_or(Failure::Malformed)?,
        );
        // Only the usual BGRA order: anything else is not an image this side shows.
        if (red, green, blue) != (0x00ff_0000, 0x0000_ff00, 0x0000_00ff) {
            return Err(Failure::Unsupported);
        }
        // They follow a 40-byte header, so the pixels start after them.
        if header == 40 {
            offset = offset.checked_add(12).ok_or(Failure::Malformed)?;
        }
        // `BI_BITFIELDS` has no alpha mask either: its fourth byte is padding too.
        opaque = true;
    }
    // Every row is padded to a multiple of 4 bytes.
    let row = (width as usize)
        .checked_mul(bits as usize)
        .ok_or(Failure::TooLarge)?
        .div_ceil(32)
        .checked_mul(4)
        .ok_or(Failure::TooLarge)?;
    let needed = row
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_add(offset))
        .ok_or(Failure::TooLarge)?;
    let rgba_bytes = (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or(Failure::TooLarge)?;
    if rgba_bytes > IMAGE_MAX_BYTES {
        return Err(Failure::TooLarge);
    }
    if dib.len() < needed {
        return Err(Failure::Malformed);
    }
    let stride = (width as usize).checked_mul(4).ok_or(Failure::TooLarge)?;
    let mut rgba = vec![0u8; rgba_bytes];
    for y in 0..height as usize {
        let row_at = offset
            .checked_add(y.checked_mul(row).ok_or(Failure::Malformed)?)
            .ok_or(Failure::Malformed)?;
        let pixels = dib
            .get(row_at..row_at.checked_add(row).ok_or(Failure::Malformed)?)
            .ok_or(Failure::Malformed)?;
        // The DIB's first row is the picture's last one unless its height says otherwise.
        let target_row = if top_down { y } else { height as usize - 1 - y };
        let target = target_row.checked_mul(stride).ok_or(Failure::Malformed)?;
        let out = rgba
            .get_mut(target..target.checked_add(stride).ok_or(Failure::Malformed)?)
            .ok_or(Failure::Malformed)?;
        let out = out.as_chunks_mut::<4>().0;
        if bits == 32 {
            for (pixel, to) in pixels.as_chunks::<4>().0.iter().zip(out.iter_mut()) {
                // L69 A5: a 32-bit DIB without an alpha mask has padding there, not transparency.
                let alpha = if opaque { 0xff } else { pixel[3] };
                to.copy_from_slice(&[pixel[2], pixel[1], pixel[0], alpha]);
            }
        } else {
            for (pixel, to) in pixels.as_chunks::<3>().0.iter().zip(out.iter_mut()) {
                to.copy_from_slice(&[pixel[2], pixel[1], pixel[0], 0xff]);
            }
        }
    }
    Ok(Image {
        rgba,
        width,
        height,
    })
}

/// Decodes a PNG the remote offered (a registered `PNG` format) into RGBA (R10, PRD §9 caps).
pub fn png_decode(data: &[u8]) -> Result<Image, Refusal> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(data));
    decoder.set_limits(png::Limits {
        bytes: IMAGE_MAX_BYTES,
    });
    let mut reader = decoder.read_info().map_err(|_| Failure::Malformed)?;
    let (width, height, color, bits) = {
        let info = reader.info();
        (info.width, info.height, info.color_type, info.bit_depth)
    };
    if width > IMAGE_MAX_SIDE || height > IMAGE_MAX_SIDE {
        return Err(Failure::TooLarge);
    }
    let pixels = (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or(Failure::TooLarge)?;
    if pixels > IMAGE_MAX_BYTES {
        return Err(Failure::TooLarge);
    }
    if bits != png::BitDepth::Eight {
        return Err(Failure::Unsupported);
    }
    let mut buffer = vec![0u8; reader.output_buffer_size()];
    let frame = reader
        .next_frame(&mut buffer)
        .map_err(|_| Failure::Malformed)?;
    let source = buffer
        .get(..frame.buffer_size())
        .ok_or(Failure::Malformed)?;
    let mut rgba = Vec::with_capacity(pixels);
    match color {
        png::ColorType::Rgba => rgba.extend_from_slice(source),
        png::ColorType::Rgb => {
            for pixel in source.as_chunks::<3>().0 {
                rgba.extend_from_slice(&[pixel[0], pixel[1], pixel[2], 0xff]);
            }
        }
        png::ColorType::Grayscale => {
            for value in source {
                rgba.extend_from_slice(&[*value, *value, *value, 0xff]);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for pixel in source.as_chunks::<2>().0 {
                rgba.extend_from_slice(&[pixel[0], pixel[0], pixel[0], pixel[1]]);
            }
        }
        png::ColorType::Indexed => return Err(Failure::Unsupported),
    }
    if rgba.len() != pixels {
        return Err(Failure::Malformed);
    }
    Ok(Image {
        rgba,
        width,
        height,
    })
}

/// How a clipboard content is recognized later, without keeping it: what it is and a hash of its
/// bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fingerprint {
    Empty,
    Text(u64),
    Image(u64, u32, u32),
}

impl Fingerprint {
    fn of(content: &Content) -> Self {
        let hash = LoopDetector::compute_hash(content.bytes());
        match content {
            Content::Text(_) => Self::Text(hash),
            Content::Image(image) => Self::Image(hash, image.width, image.height),
        }
    }
}

/// The one thread that reads and writes the OS clipboard (see the module docs).
fn run(
    mut system: Box<dyn SystemClipboard>,
    inbox: Receiver<Request>,
    events: async_mpsc::Sender<Event>,
) {
    let mut detector = LoopDetector::with_config(LoopDetectionConfig {
        window_ms: LOOP_WINDOW_MS,
        ..LoopDetectionConfig::default()
    });
    let mut focused = false;
    let mut ready = false;
    let mut ticks: u32 = 0;
    let mut announced: Option<Fingerprint> = None;
    loop {
        let request = match inbox.recv_timeout(POLL) {
            Ok(request) => request,
            Err(RecvTimeoutError::Timeout) => {
                if !(ready && focused) {
                    continue;
                }
                ticks = ticks.wrapping_add(1);
                // Only every few polls is the clipboard read as an image: that costs far more than
                // the text, and a clipboard holds one or the other.
                let image = ticks.is_multiple_of(IMAGE_EVERY);
                match read(&mut *system, image) {
                    Some(content) => {
                        announce_if_changed(content, &mut detector, &mut announced, &events)
                    }
                    // The clipboard may have been cleared: an image read is paid here only on its
                    // own tick or when the text it held is gone, so a paste on the remote is
                    // disabled instead of offering what it last knew (L69 A3).
                    None if image || matches!(announced, Some(Fingerprint::Text(_))) => {
                        match read(&mut *system, true) {
                            Some(content) => {
                                announce_if_changed(content, &mut detector, &mut announced, &events)
                            }
                            None => announce_empty(&mut announced, &events),
                        }
                    }
                    None => {}
                }
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => return,
        };
        match request {
            // R10a/R10c: a file offer or save was queued while the wire was idle. Nothing is written
            // here; the session loop is woken (and it drains the queue).
            Request::Wake => {
                if events.blocking_send(Event::Wake).is_err() {
                    return;
                }
                continue;
            }
            Request::Focus(value) => {
                focused = value;
                if !value {
                    continue;
                }
                match read(&mut *system, true) {
                    Some(content) => {
                        announce_if_changed(content, &mut detector, &mut announced, &events);
                    }
                    // Nothing to copy: the remote is told, so its paste is disabled.
                    None => {
                        let _ = events.blocking_send(Event::Announce(Vec::new()));
                        announced = Some(Fingerprint::Empty);
                    }                }
            }
            Request::Ready => ready = true,
            Request::Announce => {
                let content = read(&mut *system, true);
                let formats = content.as_ref().map(formats_of).unwrap_or_default();
                if events.blocking_send(Event::Announce(formats)).is_err() {
                    return;
                }
                announced = content.as_ref().map(Fingerprint::of);
            }
            Request::Read(format) => {
                let data = data_of(&mut *system, format);
                if events.blocking_send(Event::Data(data)).is_err() {
                    return;
                }
            }
            Request::Write(content) => {
                let written = match &content {
                    Content::Text(text) => system.write_text(text),
                    Content::Image(image) => system.write_image(image),
                };
                if !written {
                    if events
                        .blocking_send(Event::Failed(Failure::Clipboard))
                        .is_err()
                    {
                        return;
                    }
                    continue;
                }
                // What was just written is the remote's own content: announcing it back would echo
                // it, so the loop detector is told where it came from, and the clipboard is
                // remembered as already known.
                detector.record_content(content.bytes(), ClipboardSource::Remote, now_ms());
                announced = Some(Fingerprint::of(&content));
            }
        }
    }
}

/// The clipboard is read as text first (cheap) and as an image only when it holds no text and only
/// when `image` says this poll may (an image is the expensive read).
fn read(system: &mut dyn SystemClipboard, image: bool) -> Option<Content> {
    if let Some(text) = system.read_text()
        && !text.is_empty()
        && text.len() <= TEXT_LIMIT
    {
        return Some(Content::Text(text));
    }
    if !image {
        return None;
    }
    system.read_image().map(Content::Image)
}

/// Announces `content` when the remote does not know it yet, and never echoes the remote's own
/// copy back to it (R10 with a loop detector: a freshly pasted remote clipboard is not news).
fn announce_if_changed(
    content: Content,
    detector: &mut LoopDetector,
    announced: &mut Option<Fingerprint>,
    events: &async_mpsc::Sender<Event>,
) {
    let fingerprint = Fingerprint::of(&content);
    if announced.is_some_and(|known| known == fingerprint) {
        return;
    }
    let now = now_ms();
    let echo = detector.would_cause_content_loop(content.bytes(), ClipboardSource::Local, now);
    *announced = Some(fingerprint);
    if echo {
        return;
    }
    detector.record_content(content.bytes(), ClipboardSource::Local, now);
    detector.record_sync(ClipboardSource::Local, now);
    // A send that fails means the session ended; its own end is what stops this thread.
    let _ = events.blocking_send(Event::Announce(formats_of(&content)));
}

/// Announces an empty format list when the clipboard stopped offering one, so the remote's paste
/// is disabled instead of pasting data the remote should no longer have (L69 A3). Said once.
fn announce_empty(announced: &mut Option<Fingerprint>, events: &async_mpsc::Sender<Event>) {
    if *announced == Some(Fingerprint::Empty) {
        return;
    }
    *announced = Some(Fingerprint::Empty);
    // A send that fails means the session ended; its own end is what stops this thread.
    let _ = events.blocking_send(Event::Announce(Vec::new()));
}

/// A monotonic millisecond stamp for the loop detector.
fn now_ms() -> u64 {
    static EPOCH: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    let epoch = EPOCH.get_or_init(Instant::now);
    u64::try_from(epoch.elapsed().as_millis()).unwrap_or(u64::MAX)
}
