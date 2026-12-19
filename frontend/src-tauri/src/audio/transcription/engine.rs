//! The recording owns the engine selected and loaded at Start. Changing the
//! preference during setup applies to the next recording.

use super::provider::TranscriptionProvider;
use std::sync::Arc;
use tauri::{AppHandle, Manager, Runtime};

#[derive(Clone)]
pub enum TranscriptionEngine {
    Whisper(Arc<crate::whisper_engine::WhisperEngine>),
    Parakeet(Arc<crate::parakeet_engine::ParakeetEngine>),
    Provider(Arc<dyn TranscriptionProvider>),
}

impl TranscriptionEngine {
    pub async fn is_model_loaded(&self) -> bool {
        match self {
            Self::Whisper(engine) => engine.is_model_loaded().await,
            Self::Parakeet(engine) => engine.is_model_loaded().await,
            Self::Provider(provider) => provider.is_model_loaded().await,
        }
    }

    pub async fn get_current_model(&self) -> Option<String> {
        match self {
            Self::Whisper(engine) => engine.get_current_model().await,
            Self::Parakeet(engine) => engine.get_current_model().await,
            Self::Provider(provider) => provider.get_current_model().await,
        }
    }

    pub fn provider_name(&self) -> &str {
        match self {
            Self::Whisper(_) => "Whisper (direct)",
            Self::Parakeet(_) => "Parakeet (direct)",
            Self::Provider(provider) => provider.provider_name(),
        }
    }
}

/// Resolve and load once under the lifecycle lock, before opening any streams.
/// A second lookup in the dispatcher can select an unloaded provider or switch
/// back to the parked meeting's model after live capture already succeeded.
pub async fn validate_transcription_model_ready<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<TranscriptionEngine, String> {
    use crate::parakeet_engine::commands::{
        parakeet_init, parakeet_validate_model_ready_with_config,
    };
    use crate::whisper_engine::commands::{whisper_init, whisper_validate_model_ready_with_config};

    let config = crate::api::api::api_get_transcript_config(app.clone(), app.state(), None).await?;
    let (provider, model) = match config {
        Some(config) => (config.provider, config.model),
        None => (
            "parakeet".into(),
            crate::config::DEFAULT_PARAKEET_MODEL.into(),
        ),
    };
    match provider.as_str() {
        "localWhisper" => {
            whisper_init().await?;
            whisper_validate_model_ready_with_config(model)
                .await
                .map(TranscriptionEngine::Whisper)
        }
        "parakeet" => {
            parakeet_init().await?;
            parakeet_validate_model_ready_with_config(model)
                .await
                .map(TranscriptionEngine::Parakeet)
        }
        other => Err(format!(
            "Provider '{other}' is not supported for local transcription. Please select 'localWhisper' or 'parakeet'."
        )),
    }
}
