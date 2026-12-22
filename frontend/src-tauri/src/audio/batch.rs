//! Imports and queued meetings share the live Whisper and Parakeet singletons.
//! Keep the lifecycle lease only for ASR, and relinquish it *after* unloading
//! when Start, Pause or Cancel wins. The caller retains its source and cursor.

use super::common::{acquire_stt_batch_lease, BatchCancelToken, SttBatchLease};
use super::retranscription::QUEUE;
use crate::{parakeet_engine::ParakeetEngine, whisper_engine::WhisperEngine};
use anyhow::{anyhow, Result};
use std::sync::Arc;
use tokio::runtime::Handle;

#[derive(Clone)]
pub(super) enum Control {
    Import,
    Job(String),
}

impl Control {
    pub fn interrupted(&self) -> bool {
        match self {
            Self::Import => QUEUE.recording() || QUEUE.closed() || super::import::cancelled(),
            Self::Job(id) => QUEUE.interrupted(id),
        }
    }

    pub async fn ready(&self) -> Result<()> {
        match self {
            Self::Job(id) => QUEUE.turn(id).await.map_err(anyhow::Error::msg),
            Self::Import => {
                let mut changes = QUEUE.subscribe();
                loop {
                    if super::import::cancelled() || QUEUE.closed() {
                        return Err(anyhow!("Import cancelled"));
                    }
                    if !QUEUE.recording() {
                        return Ok(());
                    }
                    changes.changed().await?;
                }
            }
        }
    }

    /// Only used on blocking decoder/resampler/VAD threads, without any engine
    /// guard. A parked callback keeps the exact decoder and VAD histories.
    pub fn blocking_checkpoint(&self) -> Result<()> {
        if self.interrupted() {
            Handle::current().block_on(self.ready())?;
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum BatchProvider {
    Whisper,
    Parakeet,
    Cohere,
}

#[derive(Clone, Debug)]
pub(super) struct BatchModelRef {
    pub provider: BatchProvider,
    pub model: String,
}

impl BatchModelRef {
    pub fn from_provider(provider: &str, model: String) -> Result<Self> {
        let provider = match provider {
            "whisper" | "localWhisper" => BatchProvider::Whisper,
            "parakeet" => BatchProvider::Parakeet,
            "cohere-local" => BatchProvider::Cohere,
            _ => return Err(anyhow!("Unknown transcription provider '{provider}'")),
        };
        Ok(Self { provider, model })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct BatchWord {
    pub text: String,
    pub start_ms: i64,
    pub end_ms: i64,
}

#[derive(Debug, Clone, Default)]
pub(super) struct BatchTranscript {
    pub text: String,
    pub confidence: Option<f32>,
    /// Transient alignment data. It is not written to transcript rows in this lane.
    pub words: Vec<BatchWord>,
}

/// Called on the same blocking pool as the loader, with the lifecycle lease
/// moved into the call. The scheduler never drops an in-flight native call.
pub(super) trait BatchEngine: Send + 'static {
    fn cleanup_handle(&self) -> Arc<dyn Fn() -> Result<()> + Send + Sync> {
        Arc::new(|| Ok(()))
    }

    async fn infer(
        &self,
        samples: Vec<f32>,
        language: Option<String>,
        vocabulary: Option<&str>,
        cancel: Option<BatchCancelToken>,
    ) -> Result<BatchTranscript>;

    async fn unload(&self) -> Result<()>;
}

pub(super) enum Engine {
    Whisper(Arc<WhisperEngine>),
    Parakeet(Arc<ParakeetEngine>),
    Cohere(crate::cohere_engine::CohereEngine),
}

impl Engine {
    async fn load(model: BatchModelRef) -> Result<Self> {
        match model.provider {
            BatchProvider::Parakeet => {
                use crate::parakeet_engine::commands::{parakeet_init, PARAKEET_ENGINE};
                parakeet_init().await.map_err(anyhow::Error::msg)?;
                let engine = PARAKEET_ENGINE
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone()
                    .ok_or_else(|| anyhow!("Parakeet engine not initialized"))?;
                engine.discover_models().await?;
                // load_model checks both the matching name and the resident model.
                engine.load_model(&model.model).await?;
                Ok(Self::Parakeet(engine))
            }
            BatchProvider::Whisper => {
                use crate::whisper_engine::commands::{whisper_init, WHISPER_ENGINE};
                whisper_init().await.map_err(anyhow::Error::msg)?;
                let engine = WHISPER_ENGINE
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone()
                    .ok_or_else(|| anyhow!("Whisper engine not initialized"))?;
                engine.discover_models().await?;
                engine.load_model(&model.model).await?;
                Ok(Self::Whisper(engine))
            }
            BatchProvider::Cohere => {
                let engine = crate::cohere_engine::COHERE_ENGINE.clone();
                engine.load_model_blocking(&model.model)?;
                Ok(Self::Cohere(engine))
            }
        }
    }
}

impl BatchEngine for Engine {
    fn cleanup_handle(&self) -> Arc<dyn Fn() -> Result<()> + Send + Sync> {
        match self {
            Self::Cohere(model) => {
                let model = model.clone();
                Arc::new(move || model.unload_blocking())
            }
            _ => Arc::new(|| Ok(())),
        }
    }

    async fn infer(
        &self,
        samples: Vec<f32>,
        language: Option<String>,
        vocabulary: Option<&str>,
        cancel: Option<BatchCancelToken>,
    ) -> Result<BatchTranscript> {
        match self {
            Self::Parakeet(model) => Ok(BatchTranscript {
                text: model.transcribe_audio(samples, vocabulary).await?,
                confidence: Some(0.9),
                words: Vec::new(),
            }),
            Self::Whisper(model) => {
                let (text, confidence, _) = model
                    .transcribe_audio_with_confidence(samples, language, vocabulary)
                    .await?;
                Ok(BatchTranscript {
                    text,
                    confidence: Some(confidence),
                    words: Vec::new(),
                })
            }
            Self::Cohere(model) => {
                let result = model.infer_blocking(samples, language, vocabulary, cancel)?;
                Ok(BatchTranscript {
                    text: result.text,
                    confidence: None,
                    words: result
                        .words
                        .into_iter()
                        .map(|word| BatchWord {
                            text: word.text,
                            start_ms: word.start_ms,
                            end_ms: word.end_ms,
                        })
                        .collect(),
                })
            }
        }
    }

    async fn unload(&self) -> Result<()> {
        match self {
            Self::Whisper(model) => {
                model.unload_model().await;
                Ok(())
            }
            Self::Parakeet(model) => {
                model.unload_model().await;
                Ok(())
            }
            Self::Cohere(model) => model.unload_blocking(),
        }
    }
}

pub(super) struct Batch<E = Engine> {
    control: Control,
    load: Arc<dyn Fn() -> Result<E> + Send + Sync>,
    resident: Option<(SttBatchLease, E)>,
    cleanup_on_drop: Arc<dyn Fn() -> Result<()> + Send + Sync>,
}

struct CleanupGuard(Option<Arc<dyn Fn() -> Result<()> + Send + Sync>>);

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        if let Some(cleanup) = self.0.take() {
            let _ = cleanup();
        }
    }
}

impl CleanupGuard {
    fn disarm(&mut self) {
        self.0.take();
    }
}

impl<E> Drop for Batch<E> {
    fn drop(&mut self) {
        if (self.cleanup_on_drop)().is_err() {
            // Do not release a lease whose native owner could not be stopped.
            if let Some(resident) = self.resident.take() {
                std::mem::forget(resident);
            }
        }
    }
}

impl Batch {
    /// Import keeps its original boolean selector and cannot enable Cohere.
    pub fn new(control: Control, parakeet: bool, model: String) -> Self {
        let provider = if parakeet {
            BatchProvider::Parakeet
        } else {
            BatchProvider::Whisper
        };
        Self::with_model_ref(control, BatchModelRef { provider, model })
    }

    pub fn with_model_ref(control: Control, model: BatchModelRef) -> Self {
        let cleanup_on_drop: Arc<dyn Fn() -> Result<()> + Send + Sync> = match model.provider {
            BatchProvider::Cohere => {
                Arc::new(|| crate::cohere_engine::COHERE_ENGINE.unload_blocking())
            }
            _ => Arc::new(|| Ok(())),
        };
        let mut batch = Self::with_loader(control, move || {
            let model_for_error = model.model.clone();
            Handle::current()
                .block_on(Engine::load(model.clone()))
                .map_err(|error| {
                    anyhow!("Could not load transcription model '{model_for_error}': {error}")
                })
        });
        batch.cleanup_on_drop = cleanup_on_drop;
        batch
    }
}

impl<E: BatchEngine> Batch<E> {
    pub fn with_loader(
        control: Control,
        load: impl Fn() -> Result<E> + Send + Sync + 'static,
    ) -> Self {
        Self {
            control,
            load: Arc::new(load),
            resident: None,
            cleanup_on_drop: Arc::new(|| Ok(())),
        }
    }

    pub async fn release(&mut self) {
        if let Some((lease, engine)) = self.resident.take() {
            // Move the lease with the engine. A failed unload puts both back so
            // the lease is never released while native work may still be alive.
            let joined = tokio::task::spawn_blocking(move || {
                let result = Handle::current().block_on(engine.unload());
                (lease, engine, result)
            })
            .await;
            match joined {
                Ok((lease, _engine, Ok(()))) => drop(lease),
                Ok((lease, engine, Err(error))) => {
                    self.resident = Some((lease, engine));
                    log::error!("Could not unload the batch transcription model: {error}");
                }
                Err(error) => {
                    let _ = (self.cleanup_on_drop)();
                    log::error!("Batch unload task failed: {error}");
                }
            }
        }
    }

    pub async fn checkpoint(&mut self) -> Result<()> {
        loop {
            if self.control.interrupted() {
                self.release().await;
                self.control.ready().await?;
                continue;
            }
            if self.resident.is_some() {
                return Ok(());
            }
            let mut changes = QUEUE.subscribe();
            // Keep our place in both lock queues across unrelated progress
            // notifications. Only an interruption should drop this waiter.
            let acquire = acquire_stt_batch_lease();
            tokio::pin!(acquire);
            let lease = loop {
                if self.control.interrupted() {
                    break None;
                }
                tokio::select! {
                    lease = &mut acquire => break Some(lease),
                    change = changes.changed() => change?,
                }
            };
            let Some(lease) = lease else { continue };
            // Start may have claimed priority while we waited for an import.
            if self.control.interrupted() {
                continue;
            }
            lease.prepare().await;
            if self.control.interrupted() {
                continue;
            }
            let load = self.load.clone();
            let mut cleanup = CleanupGuard(Some(self.cleanup_on_drop.clone()));
            let joined = tokio::task::spawn_blocking(move || (lease, load())).await;
            let (lease, engine) = joined?;
            self.resident = Some((lease, engine?));
            cleanup.disarm();
            // A load is itself one safe point. Check priority again before
            // starting even the first segment.
        }
    }

    pub async fn transcribe(
        &mut self,
        samples: Vec<f32>,
        language: Option<String>,
        vocabulary: Option<&str>,
    ) -> Result<BatchTranscript> {
        self.checkpoint().await?;
        let (lease, engine) = self.resident.take().expect("checkpoint loaded model");
        let mut cleanup = CleanupGuard(Some(engine.cleanup_handle()));
        let vocabulary = vocabulary.map(str::to_owned);
        let cancel = BatchCancelToken::new();
        let watch_control = self.control.clone();
        let watch_cancel = cancel.clone();
        let watcher = tokio::spawn(async move {
            loop {
                if watch_control.interrupted() {
                    watch_cancel.cancel();
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        });
        let joined = tokio::task::spawn_blocking(move || {
            let result = Handle::current().block_on(engine.infer(
                samples,
                language,
                vocabulary.as_deref(),
                Some(cancel),
            ));
            (lease, engine, result)
        })
        .await;
        watcher.abort();
        let _ = watcher.await;
        let (lease, engine, result) = joined?;
        self.resident = Some((lease, engine));
        if result.is_err() {
            self.release().await;
        }
        cleanup.disarm();
        result
    }
}
