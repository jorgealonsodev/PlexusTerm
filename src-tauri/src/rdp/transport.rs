//! Where a session's desktop frames ([`super::frames`]) go: the one place the video transport is
//! chosen, so slice 9's spike (PRD P1) can replace it without touching the pipeline.
//!
//! Today it is the simplest correct transport: a `tauri::ipc::Channel` given to `rdp_connect` as
//! `onFrame`, sent [`InvokeResponseBody::Raw`] so the webview receives an `ArrayBuffer` (no JSON,
//! no base64). Tauri 2.12 delivers a message under 1 KiB inside `webview.eval` and a larger one
//! through an `eval` plus an `ipc://` fetch; frame messages are almost always larger, and slice 9
//! measures whether a loopback WebSocket does better.

use tauri::ipc::{Channel, InvokeResponseBody};

/// Takes a session's frame messages. Sending never blocks the pipeline, and a webview that went
/// away is not an error: the tab closing ends the session through `rdp_close`.
pub trait FrameSink: Send + Sync {
    fn send(&self, frame: Vec<u8>);
}

/// Drops every frame: a session without a tab to draw in (tests).
#[cfg(test)]
pub struct Discard;

#[cfg(test)]
impl FrameSink for Discard {
    fn send(&self, _frame: Vec<u8>) {}
}

/// The webview's `onFrame` channel.
pub struct TauriChannel(pub Channel<InvokeResponseBody>);

impl FrameSink for TauriChannel {
    fn send(&self, frame: Vec<u8>) {
        let _ = self.0.send(InvokeResponseBody::Raw(frame));
    }
}
