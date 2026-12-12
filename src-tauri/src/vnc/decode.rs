//! The decoders of one session (P2, P4; `docs/vnc-prd.md` V5): Tight's four persistent zlib streams,
//! ZRLE's one, and the bounded pool JPEG rectangles are decoded on.
//!
//! # Why a pool (P2)
//!
//! The RFB reader must not spend its time decoding: TigerVNC's `DecodeManager` decodes rectangles on
//! one thread per CPU while the reader goes on with the socket. [`DecodePool`] does the same for the
//! rectangles that can be decoded without the session's stream state — the JPEG bodies of Tight
//! (every rectangle's JPEG stands alone).
//!
//! Rectangles that carry state stay on the reader, in the server's order:
//!
//! - **Tight's zlib rectangles** continue one of four streams that live for the session (P4), and
//!   **ZRLE** continues its single stream: their bytes only mean something after every earlier
//!   rectangle's, so a worker cannot decode one ahead of the reader.
//! - **Hextile** has no length prefix, so its body cannot be buffered before its predecessor is
//!   decoded; it is read and applied by the reader.
//!
//! # Order, memory and CPU
//!
//! A JPEG's pixels are applied in the order the server sent its rectangle, whatever order the
//! workers finish in: [`DecodePool::apply_pending`] waits for each result in turn, and
//! [`DecodePool::apply_ready`] applies the ones that are already done without ever passing an
//! unfinished one. At most [`MAX_WORKERS`] decodes run at once — a permit of [`DecodePool`]'s
//! semaphore — so the reader is never more than that many rectangles ahead, and the queue of
//! rectangles still waiting to be applied is bounded by the same number: [`DecodePool::dispatch`]
//! applies the head before it queues another past that. The decodes themselves run on tokio's
//! blocking pool (one per permit, never on a thread the session needs), so [`DecodePool::dispatch`]
//! needs the runtime the session already runs on.

use std::collections::VecDeque;
use std::sync::Arc;

use tokio::sync::{Semaphore, oneshot};

use crate::rdp::frames::Rect;

use super::VncError;
use super::fb::Framebuffer;
use super::h264::Contexts;
use super::tight::{self, TightState};
use super::zrle::ZrleState;

/// The most JPEG decodes that run at once, whatever the machine has.
pub const MAX_WORKERS: usize = 4;

/// Everything a session decodes its `FramebufferUpdate`s with.
pub struct Decoders {
    /// Tight's four zlib streams (P4: they live for the session).
    pub tight: TightState,
    /// ZRLE's one zlib stream (P4).
    pub zrle: ZrleState,
    /// The pool JPEG rectangles are decoded on (P2).
    pub pool: DecodePool,
    /// R9a: the Open H.264 contexts the tab decodes ([`super::h264`]); never decoded here.
    pub h264: Contexts,
}

impl Decoders {
    pub fn new() -> Self {
        Self {
            tight: TightState::new(),
            zrle: ZrleState::new(),
            pool: DecodePool::new(),
            h264: Contexts::new(false),
        }
    }
}

impl Default for Decoders {
    fn default() -> Self {
        Self::new()
    }
}

/// A bounded pool that decodes JPEG rectangles off the reader (P2).
pub struct DecodePool {
    /// The rectangles in the server's order: decoded ones, and the decodes still running.
    pending: VecDeque<Pending>,
    workers: usize,
    permits: Option<Arc<Semaphore>>,
}

enum Pending {
    /// The pixels of a rectangle, already decoded.
    Decoded { rect: Rect, bgra: Vec<u8> },
    /// A decode that a worker is still doing.
    Running {
        rect: Rect,
        done: oneshot::Receiver<Result<Vec<u8>, VncError>>,
    },
}

fn error() -> VncError {
    // The same stage a JPEG refused on the reader has: the format of the blob (Tight's `0x9_`
    // control byte), never its bytes.
    VncError::Protocol {
        stage: "tightJpeg".to_string(),
    }
}

impl DecodePool {
    /// The pool of this machine: one decode per CPU, never more than [`MAX_WORKERS`].
    pub fn new() -> Self {
        let available = std::thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(1);
        Self::with_workers(available)
    }

    /// A pool of `workers` decodes; 0 decodes every rectangle inline, on the reader.
    pub fn with_workers(workers: usize) -> Self {
        let workers = workers.min(MAX_WORKERS);
        Self {
            pending: VecDeque::new(),
            workers,
            permits: (workers > 0).then(|| Arc::new(Semaphore::new(workers))),
        }
    }

    /// How many decodes may run at once (tests).
    #[cfg(test)]
    pub fn workers(&self) -> usize {
        self.workers
    }

    /// Queues the decode of one JPEG rectangle (`rect` must already be inside `framebuffer`) and, past
    /// the pool's bound, applies the rectangles waiting ahead of it first, so a long run of JPEGs
    /// costs at most `workers + 1` pictures of memory.
    pub async fn dispatch(
        &mut self,
        rect: Rect,
        jpeg: Vec<u8>,
        framebuffer: &mut Framebuffer,
    ) -> Result<(), VncError> {
        match self.permits.clone() {
            None => {
                let bgra = tight::decode_jpeg(&jpeg, rect)?;
                self.pending.push_back(Pending::Decoded { rect, bgra });
            }
            Some(permits) => {
                // The permit is the bound: with every worker busy, the reader waits here instead of
                // queueing more rectangles.
                let permit = permits.acquire_owned().await.map_err(|_| error())?;
                let (done, received) = oneshot::channel();
                // A blocking worker of the runtime: the decode is CPU-bound and must never hold a
                // thread the session itself needs.
                tokio::task::spawn_blocking(move || {
                    let _permit = permit;
                    let _ = done.send(tight::decode_jpeg(&jpeg, rect));
                });
                self.pending.push_back(Pending::Running {
                    rect,
                    done: received,
                });
            }
        }
        while self.pending.len() > self.workers.saturating_add(1) {
            self.apply_head(framebuffer).await?;
        }
        Ok(())
    }

    /// Applies the rectangles whose decode already finished, in the server's order, and leaves the
    /// rest queued: the reader calls it between rectangles, so a slow decode never holds up the one
    /// after it.
    pub fn apply_ready(&mut self, framebuffer: &mut Framebuffer) -> Result<(), VncError> {
        while let Some(item) = self.pending.pop_front() {
            match item {
                Pending::Decoded { rect, bgra } => blit(framebuffer, rect, &bgra),
                Pending::Running { rect, mut done } => match done.try_recv() {
                    Ok(result) => blit(framebuffer, rect, &result?),
                    Err(oneshot::error::TryRecvError::Empty) => {
                        self.pending.push_front(Pending::Running { rect, done });
                        return Ok(());
                    }
                    Err(oneshot::error::TryRecvError::Closed) => return Err(error()),
                },
            }
        }
        Ok(())
    }

    /// Applies every queued rectangle, in the server's order, waiting for the decodes still running.
    pub async fn apply_pending(&mut self, framebuffer: &mut Framebuffer) -> Result<(), VncError> {
        while !self.pending.is_empty() {
            self.apply_head(framebuffer).await?;
        }
        Ok(())
    }

    /// Applies the rectangle at the head of the queue, waiting for its decode if it is still running.
    async fn apply_head(&mut self, framebuffer: &mut Framebuffer) -> Result<(), VncError> {
        let Some(item) = self.pending.pop_front() else {
            return Ok(());
        };
        let (rect, bgra) = match item {
            Pending::Decoded { rect, bgra } => (rect, bgra),
            Pending::Running { rect, done } => {
                let bgra = done.await.map_err(|_| error())??;
                (rect, bgra)
            }
        };
        blit(framebuffer, rect, &bgra);
        Ok(())
    }
}

impl Default for DecodePool {
    fn default() -> Self {
        Self::new()
    }
}

/// Puts a decoded rectangle into the shadow framebuffer and marks it as damage.
fn blit(framebuffer: &mut Framebuffer, rect: Rect, bgra: &[u8]) {
    tight::blit(framebuffer, rect, bgra);
    framebuffer.damage(rect);
}
