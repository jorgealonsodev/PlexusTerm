//! Cisco's OpenH264 for Path B (S19a, PRD §12): the pinned download, its verification and where the
//! decoder comes from.
//!
//! # Why a download at all
//!
//! H.264 (AVC420/AVC444) is the codec servers use for a moving picture at a small bitrate, but the
//! codec is covered by patents, so PlexusTerm never bundles an H.264 decoder and never builds one
//! from source. Cisco publishes a prebuilt OpenH264 binary and pays the royalties for it, so a
//! server (and the pipeline) may be told AVC is available only when that binary was downloaded from
//! Cisco, verified, and loaded at runtime. Without it, Path B advertises AVC disabled and the
//! session still draws ([`super::graphics::advertised_capabilities`]).
//!
//! # Nothing comes from the webview
//!
//! The download URL, the file name and the SHA-256 are a compile-time table ([`BLOBS`]): the
//! webview asks for the download, never for a URL. The list matches the hashes `openh264-sys2` 0.9
//! accepts in `from_blob_path`, which checks them again when the library is loaded, so a file this
//! module installs is one the loader takes.
//!
//! # Bounded work
//!
//! The archive is read in `Content-Length`-checked chunks and the decompression stops one byte past
//! [`MAX_DECOMPRESSED`], so neither a huge answer nor a bzip2 bomb can grow the process: a stream
//! that would go past the cap is refused, not truncated. What installs is written to a temporary
//! file next to the target, `0755`, and renamed into place, so a half-written library is never
//! loaded. `<app_local_data_dir>/openh264/` holds it, `0700` like the rest of the session's files.

use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};

use sha2::{Digest as _, Sha256};

use super::native;

/// The folder, inside the app's local data folder, the library is installed into.
pub const FOLDER: &str = "openh264";

/// The OpenH264 release every pinned blob belongs to.
pub const VERSION: &str = "2.7.0";

/// The most a `.bz2` archive may weigh (Cisco's 2.7.0 ones are about 600 KiB).
pub const MAX_COMPRESSED: usize = 10 * 1024 * 1024;

/// The most the decompressed library may weigh (Cisco's 2.7.0 ones are about 1.7 MiB), so a bzip2
/// bomb stops here rather than in memory or on disk.
pub const MAX_DECOMPRESSED: usize = 25 * 1024 * 1024;

/// How long the download may take as a whole.
pub const DOWNLOAD_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

/// The prefix of the temporary file an install writes before renaming it into place.
const TEMP_PREFIX: &str = ".openh264-";

/// One platform's Cisco binary: the name inside the app's folder, the URL it is fetched from and
/// the SHA-256 it must have.
///
/// `sha256` is the decompressed library's digest, as `openh264-sys2` lists it; `archive_url` is the
/// pinned Cisco URL of that name's `.bz2`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Blob {
    pub binary_name: &'static str,
    pub archive_url: &'static str,
    pub sha256: &'static str,
}

/// Every platform PlexusTerm runs on, pinned to OpenH264 2.7.0: the same names and hashes
/// `openh264-sys2` 0.9.10 ships in `blobs/hashes-2.7.0.txt`.
pub const BLOBS: &[(&str, &str, Blob)] = &[
    (
        "linux",
        "x86_64",
        Blob {
            binary_name: "libopenh264-2.7.0-linux64.8.so",
            archive_url: "https://ciscobinary.openh264.org/libopenh264-2.7.0-linux64.8.so.bz2",
            sha256: "1522f873a482923c5ec018a4415e1866898197528828c50f90fd300c94620df3",
        },
    ),
    (
        "linux",
        "aarch64",
        Blob {
            binary_name: "libopenh264-2.7.0-linux-arm64.8.so",
            archive_url: "https://ciscobinary.openh264.org/libopenh264-2.7.0-linux-arm64.8.so.bz2",
            sha256: "9ac664b0154fd0868491c2a904397b8a05779874c0603b8b1f16ad15de1ffd82",
        },
    ),
    (
        "macos",
        "x86_64",
        Blob {
            binary_name: "libopenh264-2.7.0-mac-x64.dylib",
            archive_url: "https://ciscobinary.openh264.org/libopenh264-2.7.0-mac-x64.dylib.bz2",
            sha256: "31d38bcbe9348e9b44ca38dd08fa1e2af79ffce6521276449ef05e3cd39136f4",
        },
    ),
    (
        "macos",
        "aarch64",
        Blob {
            binary_name: "libopenh264-2.7.0-mac-arm64.dylib",
            archive_url: "https://ciscobinary.openh264.org/libopenh264-2.7.0-mac-arm64.dylib.bz2",
            sha256: "2e1ae3cd10c08328ca03a1f304fd2a1a2a7e5658c6d5a8582101a963f7995ef0",
        },
    ),
    (
        "windows",
        "x86_64",
        Blob {
            binary_name: "openh264-2.7.0-win64.dll",
            archive_url: "https://ciscobinary.openh264.org/openh264-2.7.0-win64.dll.bz2",
            sha256: "0ef5e7f3b38753b15c13afa0418d4d7805fa228e6adfd3e425bbf758cff1c288",
        },
    ),
    (
        "windows",
        "x86",
        Blob {
            binary_name: "openh264-2.7.0-win32.dll",
            archive_url: "https://ciscobinary.openh264.org/openh264-2.7.0-win32.dll.bz2",
            sha256: "ee34d9606c5cc96cdea694a6bc95ed1b6230b9854689f56c7fa30d211daf48b0",
        },
    ),
];

/// The pinned blob of `os` and `arch` (`std::env::consts`), or `None` on a platform Cisco
/// publishes no usable binary for (Path B then keeps AVC disabled).
pub fn spec_for(os: &str, arch: &str) -> Option<&'static Blob> {
    BLOBS
        .iter()
        .find(|(blob_os, blob_arch, _)| *blob_os == os && *blob_arch == arch)
        .map(|(_, _, blob)| blob)
}

/// [`spec_for`] for this build.
pub fn spec() -> Option<&'static Blob> {
    spec_for(std::env::consts::OS, std::env::consts::ARCH)
}

/// What the tab and Settings → Connections show of the installation (S19b).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// The pinned binary is there, a regular file of this platform's name.
    pub installed: bool,
    /// Cisco publishes a binary for this platform, so a download can be offered.
    pub supported_platform: bool,
    /// The OpenH264 release the pinned binary belongs to.
    pub version: String,
    /// The file name inside [`folder`], absent on an unsupported platform.
    pub binary_name: Option<String>,
    /// The Cisco URL the download would read, absent on an unsupported platform.
    pub download_url: Option<String>,
}

/// Every way an install, a download or a removal can fail. `reason` and `kind` are fixed codes the
/// UI translates; no error carries a URL, a path or the server's own text.
#[derive(Debug, thiserror::Error, serde::Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum OpenH264Error {
    /// Cisco publishes no binary for this platform.
    #[error("OpenH264 is not available for this platform.")]
    UnsupportedPlatform,
    /// The archive (or what it holds) is larger than anything Cisco publishes.
    #[error("That download is too large.")]
    TooLarge,
    /// The bytes are not a bzip2 archive, or the stream ended early.
    #[error("The downloaded archive could not be read.")]
    Archive,
    /// The decompressed library is not the one pinned for this platform.
    #[error("The downloaded library does not match the expected checksum.")]
    Checksum,
    /// The library could not be written next to the app's data.
    #[error("The library could not be saved.")]
    File { reason: String },
    /// The download itself failed (no network, a refusal, a timeout, a short answer).
    #[error("The download failed.")]
    Network { reason: String },
}

/// The folder the library is installed into, inside `app_local_data`: the same place Path B reads
/// it from when a session starts.
pub fn folder(app_local_data: &Path) -> PathBuf {
    app_local_data.join(FOLDER)
}

/// What is installed in `dir` on this platform.
pub fn status(dir: &Path) -> Status {
    status_for(std::env::consts::OS, std::env::consts::ARCH, dir)
}

/// [`status`] as another platform would see it (tests).
pub fn status_for(os: &str, arch: &str, dir: &Path) -> Status {
    match spec_for(os, arch) {
        Some(blob) => Status {
            installed: installed(dir, blob.binary_name),
            supported_platform: true,
            version: VERSION.to_string(),
            binary_name: Some(blob.binary_name.to_string()),
            download_url: Some(blob.archive_url.to_string()),
        },
        None => Status {
            installed: false,
            supported_platform: false,
            version: VERSION.to_string(),
            binary_name: None,
            download_url: None,
        },
    }
}

/// Whether `<dir>/<name>` is a regular file: a symlink is not, so it is never loaded or counted.
fn installed(dir: &Path, name: &str) -> bool {
    match std::fs::symlink_metadata(dir.join(name)) {
        Ok(meta) => meta.file_type().is_file(),
        Err(_) => false,
    }
}

/// Installs the library from `compressed`, the bytes of the pinned Cisco `.bz2` archive.
///
/// The decompressed bytes are checked against `spec.sha256` before anything is written, so a
/// mismatch leaves no binary behind. `spec` is a parameter so the checks are testable without the
/// network; it is never one the webview could choose.
pub fn install_from_bz2_bytes(
    dir: &Path,
    compressed: &[u8],
    spec: &Blob,
) -> Result<(), OpenH264Error> {
    install_bounded(dir, compressed, spec, MAX_COMPRESSED, MAX_DECOMPRESSED)
}

/// [`install_from_bz2_bytes`] with explicit caps, so a test can exercise the bomb guard without a
/// 25 MiB archive.
pub fn install_bounded(
    dir: &Path,
    compressed: &[u8],
    spec: &Blob,
    max_compressed: usize,
    max_decompressed: usize,
) -> Result<(), OpenH264Error> {
    if compressed.len() > max_compressed {
        return Err(OpenH264Error::TooLarge);
    }
    let binary = decompress(compressed, max_decompressed)?;
    if sha256_hex(&binary) != spec.sha256 {
        return Err(OpenH264Error::Checksum);
    }
    write_binary(dir, &binary, spec.binary_name)
}

/// `bytes` as a bzip2 stream decompresses to, refusing more than `max` bytes of output.
fn decompress(compressed: &[u8], max: usize) -> Result<Vec<u8>, OpenH264Error> {
    // One byte past the cap: a stream that would go further is refused, not cut short.
    let limit = u64::try_from(max).unwrap_or(u64::MAX).saturating_add(1);
    let mut out = Vec::new();
    let reader = bzip2_rs::DecoderReader::new(compressed);
    match reader.take(limit).read_to_end(&mut out) {
        Ok(_) if out.len() > max => Err(OpenH264Error::TooLarge),
        Ok(_) => Ok(out),
        Err(_) => Err(OpenH264Error::Archive),
    }
}

/// The lower-case hex SHA-256 of `bytes`, the form the pinned table and `openh264-sys2` use.
fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    Sha256::digest(bytes)
        .iter()
        .fold(String::with_capacity(64), |mut acc, byte| {
            // Writing into a String cannot fail.
            let _ = write!(acc, "{byte:02x}");
            acc
        })
}

/// Writes `bytes` to `<dir>/<name>` through a temporary file that is renamed into place, so a
/// reader never sees half a library. `dir` is created `0700` on Unix when missing and must be a
/// real folder the user owns ([`native::prepare_dir`]); the file is `0755` on Unix.
fn write_binary(dir: &Path, bytes: &[u8], name: &str) -> Result<(), OpenH264Error> {
    native::prepare_dir(dir).map_err(unwritable)?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(TEMP_PREFIX);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        builder.permissions(std::fs::Permissions::from_mode(0o755));
    }
    // Dropped (and so removed) if anything below fails, including the rename.
    let mut file = builder.tempfile_in(dir).map_err(unwritable)?;
    file.write_all(bytes).map_err(unwritable)?;
    file.flush().map_err(unwritable)?;
    file.as_file().sync_all().map_err(unwritable)?;
    file.persist(dir.join(name))
        .map_err(|err| unwritable(err.error))?;
    Ok(())
}

/// The error for a filesystem step that failed: a fixed code, never the underlying message (it may
/// hold a path).
fn unwritable(err: std::io::Error) -> OpenH264Error {
    OpenH264Error::File {
        reason: if err.kind() == std::io::ErrorKind::PermissionDenied {
            "denied"
        } else {
            "unwritable"
        }
        .to_string(),
    }
}

/// Downloads the pinned archive for this platform, installs it and reports what is installed.
///
/// The URL is [`Blob::archive_url`]: the webview never supplies one, and redirects are refused, so
/// the request cannot be sent anywhere else.
pub async fn download_and_install(dir: &Path) -> Result<Status, OpenH264Error> {
    let Some(blob) = spec() else {
        return Err(OpenH264Error::UnsupportedPlatform);
    };
    let client = reqwest::Client::builder()
        .user_agent(concat!("PlexusTerm/", env!("CARGO_PKG_VERSION")))
        // A redirect would take the request (and the answer) somewhere else.
        .redirect(reqwest::redirect::Policy::none())
        .timeout(DOWNLOAD_TIMEOUT)
        .build()
        .map_err(|_| OpenH264Error::Network {
            reason: "client".to_string(),
        })?;
    let mut response = client
        .get(blob.archive_url)
        .send()
        .await
        .map_err(network_error)?;
    if !response.status().is_success() {
        return Err(OpenH264Error::Network {
            reason: "status".to_string(),
        });
    }
    let cap = u64::try_from(MAX_COMPRESSED).unwrap_or(u64::MAX);
    if response.content_length().is_some_and(|len| len > cap) {
        return Err(OpenH264Error::TooLarge);
    }
    let mut archive = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if archive.len() + chunk.len() > MAX_COMPRESSED {
            return Err(OpenH264Error::TooLarge);
        }
        archive.extend_from_slice(&chunk);
    }
    install_from_bz2_bytes(dir, &archive, blob)?;
    Ok(status(dir))
}

/// The error for a failed request or a body that stopped early: a fixed reason, never the URL.
fn network_error(err: reqwest::Error) -> OpenH264Error {
    OpenH264Error::Network {
        reason: if err.is_timeout() {
            "timeout"
        } else if err.is_body() || err.is_decode() {
            "body"
        } else {
            "request"
        }
        .to_string(),
    }
}

/// Deletes the installed library (never a symlink, which is left alone) and reports what is there.
pub fn remove(dir: &Path) -> Result<Status, OpenH264Error> {
    let Some(blob) = spec() else {
        return Ok(status(dir));
    };
    let path = dir.join(blob.binary_name);
    match std::fs::symlink_metadata(&path) {
        // A symlink is not followed: whatever it points at is not ours to delete.
        Ok(meta) if !meta.file_type().is_file() => {}
        Ok(_) => std::fs::remove_file(&path).map_err(unwritable)?,
        Err(_) => {}
    }
    Ok(status(dir))
}

/// The H.264 decoder Path B gives its pipeline, when the verified library is installed in `dir`.
///
/// `None` when nothing is installed, or when the library cannot be loaded (another architecture, a
/// file modified after the install): the session then advertises AVC disabled and still draws. The
/// load failure is logged by nothing but its kind, as paths stay out of the diagnostic log.
pub fn try_load_decoder(dir: &Path) -> Option<Box<dyn ironrdp_egfx::decode::H264Decoder>> {
    let blob = spec()?;
    if !installed(dir, blob.binary_name) {
        return None;
    }
    match ironrdp_egfx::decode::OpenH264Decoder::from_library_path(&dir.join(blob.binary_name)) {
        Ok(decoder) => {
            crate::diaglog::info(&format!(
                "rdp: OpenH264 {} loaded, AVC is advertised",
                blob.binary_name
            ));
            Some(Box::new(decoder) as Box<dyn ironrdp_egfx::decode::H264Decoder>)
        }
        Err(_) => {
            crate::diaglog::warn("rdp: OpenH264 could not be loaded, AVC stays disabled");
            None
        }
    }
}
