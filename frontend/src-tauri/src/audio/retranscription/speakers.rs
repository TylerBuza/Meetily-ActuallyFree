//! Adapt the shared speaker rerun to a queued job. Keep the analysis cursor
//! and ONNX state on its blocking thread. Live speaker sessions are separate
//! instances and must never wait on this queue.

use super::{persistence::Target, publication_guards, PublicationGuards, QUEUE};
use anyhow::Result;
use sqlx::SqlitePool;
use std::cell::RefCell;
use std::path::Path;
use tokio::runtime::Handle;
use tokio::sync::{MutexGuard, OwnedMutexGuard};

pub(crate) struct Pass<'a> {
    id: &'a str,
    target: &'a Target,
}

impl<'a> Pass<'a> {
    pub(super) fn new(id: &'a str, target: &'a Target) -> Self {
        Self { id, target }
    }

    pub(crate) fn job_id(&self) -> String {
        self.id.to_owned()
    }

    pub(crate) async fn checkpoint(&self) -> Result<(), String> {
        // Some overlap passes run entirely in memory, without any other
        // suspension point on the async executor.
        tokio::task::yield_now().await;
        QUEUE.turn(self.id).await
    }

    pub(crate) fn warning(&self, message: String) {
        QUEUE.warning(self.id, message);
    }

    // Inference can outlive edits, a pause or deletion. Recheck the exact
    // version committed by ASR under the same writer lock as the label UPDATEs.
    pub(crate) async fn publish(
        &self,
        pool: &SqlitePool,
    ) -> Result<(PublicationGuards, sqlx::Transaction<'static, sqlx::Sqlite>), String> {
        loop {
            let guards = publication_guards(self.id)
                .await
                .map_err(|e| e.to_string())?;
            let mut tx = pool
                .begin_with("BEGIN IMMEDIATE")
                .await
                .map_err(|e| e.to_string())?;
            self.target
                .verify(&mut tx, None)
                .await
                .map_err(|e| e.to_string())?;
            if QUEUE.claim_save(self.id)? {
                QUEUE.progress(self.id, 95, "Saving speaker labels…");
                return Ok((guards, tx));
            }
            tx.rollback().await.map_err(|e| e.to_string())?;
        }
    }
}

struct Worker {
    id: String,
    operation: RefCell<Option<MutexGuard<'static, ()>>>,
}

// Scoped only around the synchronous part of a queued rerun. A pooled thread
// executing a later live call (including after an unwind) sees no job.
tokio::task_local!(static WORKER: Worker);

pub(crate) fn run<T>(id: Option<String>, work: impl FnOnce() -> Result<T>) -> Result<T> {
    let Some(id) = id else { return work() };
    WORKER.sync_scope(
        Worker {
            id,
            operation: RefCell::new(None),
        },
        || {
            checkpoint()?;
            work()
        },
    )
}

impl Worker {
    fn checkpoint(&self) -> Result<()> {
        if self.operation.borrow().is_some() && !QUEUE.interrupted(&self.id) {
            return Ok(());
        }
        // Another meeting may run while this one is paused. It needs this
        // guard to publish, so release it before surrendering the FIFO slot.
        self.operation.borrow_mut().take();
        let guard = Handle::current().block_on(async {
            loop {
                QUEUE.turn(&self.id).await.map_err(anyhow::Error::msg)?;
                if let Some(guard) = QUEUE
                    .acquire(&self.id, crate::diarization::operation_guard())
                    .await
                {
                    return Ok::<_, anyhow::Error>(guard);
                }
            }
        })?;
        self.operation.replace(Some(guard));
        Ok(())
    }
}

pub(crate) fn checkpoint() -> Result<()> {
    WORKER.try_with(Worker::checkpoint).unwrap_or(Ok(()))
}

/// Reuse the decoder's controlled path for the optional profile matcher. A
/// manual rerun keeps the same decoding and resampling behavior as before.
pub(crate) fn profile_audio(path: &Path) -> Result<Vec<f32>> {
    use crate::audio::decoder;
    if WORKER.try_with(|_| ()).is_err() {
        return Ok(decoder::decode_audio_file(path)?.to_whisper_format());
    }
    decoder::decode_checked(path, None, Some(&checkpoint), true)?.convert(None, Some(&checkpoint))
}

pub(crate) fn resample(samples: &[f32], rate: u32) -> Result<Vec<f32>> {
    anyhow::ensure!(rate > 0, "Invalid sample rate");
    if WORKER.try_with(|_| ()).is_err() {
        return Ok(crate::audio::audio_processing::resample_audio(
            samples, rate, 16_000,
        ));
    }
    super::super::decoder::chunked_resample(samples, rate, 16_000, None, Some(&checkpoint))
}

/// The live Start barrier covers a single session load or inference call.
/// Never hold it over file conversion, clustering, waits for Resume or I/O.
pub(crate) fn inference() -> Result<Option<OwnedMutexGuard<()>>> {
    WORKER
        .try_with(|worker| loop {
            worker.checkpoint()?;
            if let Some(guard) = Handle::current().block_on(QUEUE.acquire(
                &worker.id,
                crate::audio::common::acquire_engine_lifecycle_lock(),
            )) {
                return Ok(Some(guard));
            }
        })
        .unwrap_or(Ok(None))
}
