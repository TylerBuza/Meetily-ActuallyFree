//! Imports and queued meetings share the live Whisper and Parakeet singletons.
//! Keep the lifecycle lease only for ASR, and relinquish it *after* unloading
//! when Start, Pause or Cancel wins. The caller retains its source and cursor.

use super::common::{acquire_stt_batch_lease, SttBatchLease};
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

/// Called on the same blocking pool as the loader, with the lifecycle lease
/// moved into the call. The scheduler never drops an in-flight native call.
pub(super) trait BatchEngine: Send + 'static {
    async fn infer(
        &self,
        samples: Vec<f32>,
        language: Option<String>,
        vocabulary: Option<&str>,
    ) -> Result<(String, f32)>;

    async fn unload(self);
}

pub(super) enum Engine {
    Whisper(Arc<WhisperEngine>),
    Parakeet(Arc<ParakeetEngine>),
}

impl Engine {
    async fn load(parakeet: bool, name: &str) -> Result<Self> {
        if parakeet {
            use crate::parakeet_engine::commands::{parakeet_init, PARAKEET_ENGINE};
            parakeet_init().await.map_err(anyhow::Error::msg)?;
            let engine = PARAKEET_ENGINE
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
                .ok_or_else(|| anyhow!("Parakeet engine not initialized"))?;
            engine.discover_models().await?;
            // load_model checks both the matching name and the resident model.
            engine.load_model(name).await?;
            Ok(Self::Parakeet(engine))
        } else {
            use crate::whisper_engine::commands::{whisper_init, WHISPER_ENGINE};
            whisper_init().await.map_err(anyhow::Error::msg)?;
            let engine = WHISPER_ENGINE
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
                .ok_or_else(|| anyhow!("Whisper engine not initialized"))?;
            engine.discover_models().await?;
            engine.load_model(name).await?;
            Ok(Self::Whisper(engine))
        }
    }
}

impl BatchEngine for Engine {
    async fn infer(
        &self,
        samples: Vec<f32>,
        language: Option<String>,
        vocabulary: Option<&str>,
    ) -> Result<(String, f32)> {
        match self {
            Self::Parakeet(model) => Ok((model.transcribe_audio(samples, vocabulary).await?, 0.9)),
            Self::Whisper(model) => {
                let (text, confidence, _) = model
                    .transcribe_audio_with_confidence(samples, language, vocabulary)
                    .await?;
                Ok((text, confidence))
            }
        }
    }

    async fn unload(self) {
        match self {
            Self::Whisper(model) => model.unload_model().await,
            Self::Parakeet(model) => model.unload_model().await,
        };
    }
}

pub(super) struct Batch<E = Engine> {
    control: Control,
    load: Arc<dyn Fn() -> Result<E> + Send + Sync>,
    resident: Option<(SttBatchLease, E)>,
}

impl Batch {
    pub fn new(control: Control, parakeet: bool, model: String) -> Self {
        Self::with_loader(control, move || {
            Handle::current()
                .block_on(Engine::load(parakeet, &model))
                .map_err(|error| anyhow!("Could not load transcription model '{model}': {error}"))
        })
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
        }
    }

    pub async fn release(&mut self) {
        if let Some((lease, engine)) = self.resident.take() {
            // Both implementations drop large native objects synchronously.
            // Move the lease with them in case this future is abandoned.
            if let Err(error) = tokio::task::spawn_blocking(move || {
                Handle::current().block_on(engine.unload());
                drop(lease);
            })
            .await
            {
                log::error!("Could not unload the batch transcription model: {error}");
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
            let (lease, engine) = tokio::task::spawn_blocking(move || (lease, load())).await?;
            self.resident = Some((lease, engine?));
            // A load is itself one safe point. Check priority again before
            // starting even the first segment.
        }
    }

    pub async fn transcribe(
        &mut self,
        samples: Vec<f32>,
        language: Option<String>,
        vocabulary: Option<&str>,
    ) -> Result<(String, f32)> {
        self.checkpoint().await?;
        let (lease, engine) = self.resident.take().expect("checkpoint loaded model");
        let vocabulary = vocabulary.map(str::to_owned);
        let (lease, engine, result) = tokio::task::spawn_blocking(move || {
            let result =
                Handle::current().block_on(engine.infer(samples, language, vocabulary.as_deref()));
            (lease, engine, result)
        })
        .await?;
        self.resident = Some((lease, engine));
        if result.is_err() {
            self.release().await;
        }
        result
    }
}
