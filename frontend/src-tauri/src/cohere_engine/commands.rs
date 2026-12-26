use anyhow::{anyhow, bail, Result};
use futures_util::StreamExt;
use once_cell::sync::Lazy;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::AsyncWriteExt;

use super::{
    available_models, model_dir, model_spec, verify_file_with_cancel, CohereModelInfo,
    CohereModelSpec, COHERE_ENGINE, COHERE_PROVIDER,
};
use crate::audio::common::BatchCancelToken;
use crate::database::repositories::setting::SettingsRepository;
use crate::state::AppState;

static DOWNLOAD_CANCEL: Lazy<BatchCancelToken> = Lazy::new(BatchCancelToken::new);

fn emit_progress<R: tauri::Runtime>(
    app: &AppHandle<R>,
    model: &str,
    downloaded: u64,
    total: u64,
    status: &str,
) {
    let percent = if total == 0 {
        0.0
    } else {
        (downloaded as f64 / total as f64 * 100.0).min(100.0) as f32
    };
    let _ = app.emit(
        "cohere-model-download-progress",
        serde_json::json!({
            "modelName": model,
            "downloaded": downloaded,
            "total": total,
            "progress": percent,
            "status": status,
        }),
    );
}

fn ensure_not_resident(path: &Path) -> Result<()> {
    if COHERE_ENGINE.is_path_busy(path) {
        bail!("Cannot replace a loading, resident, or unloading Cohere model; unload it first");
    }
    Ok(())
}

async fn verify_existing(path: &Path, spec: &CohereModelSpec) -> Result<bool> {
    if !path.is_file() {
        return Ok(false);
    }
    ensure_not_resident(path)?;
    let path = path.to_path_buf();
    let verify_path = path.clone();
    let spec = *spec;
    let cancel = DOWNLOAD_CANCEL.clone();
    match tokio::task::spawn_blocking(move || verify_file_with_cancel(&verify_path, &spec, Some(&cancel)))
        .await
    {
        Ok(Ok(())) => Ok(true),
        Ok(Err(error)) => {
            if DOWNLOAD_CANCEL.is_cancelled() {
                Err(anyhow!("Cohere download cancelled"))
            } else {
                log::warn!("Replacing invalid Cohere model {}: {error}", path.display());
                Ok(false)
            }
        }
        Err(error) => Err(anyhow!("Cohere verification task failed: {error}")),
    }
}

async fn download_one<R: tauri::Runtime>(app: &AppHandle<R>, spec: &CohereModelSpec) -> Result<()> {
    let directory = model_dir();
    tokio::fs::create_dir_all(&directory).await?;
    let destination = directory.join(spec.file_name);
    let partial = directory.join(format!("{}.part", spec.file_name));

    if verify_existing(&destination, spec).await? {
        emit_progress(app, spec.id, spec.size_bytes, spec.size_bytes, "skipped");
        return Ok(());
    }
    ensure_not_resident(&destination)?;
    if destination.exists() {
        tokio::fs::remove_file(&destination).await?;
    }
    if partial.exists() {
        tokio::fs::remove_file(&partial).await?;
    }

    if DOWNLOAD_CANCEL.is_cancelled() {
        let _ = tokio::fs::remove_file(&partial).await;
        bail!("Cohere download cancelled");
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(1800))
        .build()?;
    let response = client.get(spec.url).send().await?.error_for_status()?;
    let mut stream = response.bytes_stream();
    let mut file = tokio::fs::File::create(&partial).await?;
    let mut hasher = Sha256::new();
    let mut downloaded = 0u64;
    let mut last_percent = -1i32;
    while let Some(chunk) = stream.next().await {
        if DOWNLOAD_CANCEL.is_cancelled() {
            let _ = tokio::fs::remove_file(&partial).await;
            bail!("Cohere download cancelled");
        }
        let chunk = chunk?;
        file.write_all(&chunk).await?;
        hasher.update(&chunk);
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        let percent = (downloaded as f64 / spec.size_bytes as f64 * 100.0) as i32;
        if percent != last_percent && (percent % 5 == 0 || downloaded == spec.size_bytes) {
            last_percent = percent;
            emit_progress(app, spec.id, downloaded, spec.size_bytes, "downloading");
        }
    }
    file.flush().await?;
    drop(file);

    if downloaded != spec.size_bytes {
        let _ = tokio::fs::remove_file(&partial).await;
        bail!(
            "Cohere download size mismatch for {}: expected {}, got {}",
            spec.id,
            spec.size_bytes,
            downloaded
        );
    }
    let actual = format!("{:x}", hasher.finalize());
    if actual != spec.sha256 {
        let _ = tokio::fs::remove_file(&partial).await;
        bail!("Cohere download SHA-256 mismatch for {}", spec.id);
    }
    tokio::fs::rename(&partial, &destination).await?;
    emit_progress(app, spec.id, spec.size_bytes, spec.size_bytes, "done");
    Ok(())
}

async fn activate_post_call(app: &AppHandle, model_name: &str) -> Result<()> {
    // Activation must not wait behind live capture or another batch job. The
    // download itself does not take this lock.
    let _guard = crate::audio::common::try_manual_stt_access().map_err(|error| anyhow!(error))?;
    let engine = COHERE_ENGINE.clone();
    let model = model_name.to_string();
    tokio::task::spawn_blocking(move || engine.load_model_blocking(&model))
        .await
        .map_err(|error| anyhow!("Cohere activation task failed: {error}"))??;
    let state = app.state::<AppState>();
    SettingsRepository::save_post_call_transcript_config(
        state.db_manager.pool(),
        COHERE_PROVIDER,
        model_name,
    )
    .await
    .map_err(|error| anyhow!("Model loaded, but could not enable it: {error}"))?;
    let _ = app.emit("post-call-transcript-config-changed", ());
    Ok(())
}

#[tauri::command]
pub async fn cohere_get_available_models() -> Result<Vec<CohereModelInfo>, String> {
    Ok(available_models())
}

#[tauri::command]
pub async fn cohere_get_models_directory() -> Result<PathBuf, String> {
    let directory = model_dir();
    tokio::fs::create_dir_all(&directory)
        .await
        .map_err(|error| error.to_string())?;
    Ok(directory)
}

#[tauri::command]
pub async fn cohere_download_model(
    app: AppHandle,
    model_name: String,
    enable_post_call: Option<bool>,
) -> Result<(), String> {
    let spec = model_spec(&model_name).map_err(|error| error.to_string())?;
    let _operation = crate::optional_models::operation("cohere")?;
    DOWNLOAD_CANCEL.reset();
    let result = download_one(&app, spec).await;
    if let Err(error) = result {
        let _ = app.emit(
            "cohere-model-download-error",
            serde_json::json!({"modelName": model_name, "error": error.to_string()}),
        );
        return Err(error.to_string());
    }

    if enable_post_call.unwrap_or(false) {
        let _ = app.emit(
            "cohere-model-activating",
            serde_json::json!({"modelName": model_name}),
        );
        if let Err(error) = activate_post_call(&app, &model_name).await {
            let _ = app.emit(
                "cohere-model-download-error",
                serde_json::json!({
                    "modelName": model_name,
                    "error": error.to_string(),
                    "postCallManaged": true,
                }),
            );
            return Err(error.to_string());
        }
    }
    let _ = app.emit(
        "cohere-model-download-complete",
        serde_json::json!({
            "modelName": model_name,
            "postCallManaged": enable_post_call.unwrap_or(false),
        }),
    );
    Ok(())
}

#[tauri::command]
pub async fn cohere_cancel_download() -> Result<(), String> {
    DOWNLOAD_CANCEL.cancel();
    Ok(())
}

#[tauri::command]
pub async fn cohere_load_model(model_name: String) -> Result<(), String> {
    let _operation = crate::optional_models::operation("cohere")?;
    let _guard = crate::audio::common::try_manual_stt_access()?;
    let engine = COHERE_ENGINE.clone();
    tokio::task::spawn_blocking(move || engine.load_model_blocking(&model_name))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn cohere_validate_model_ready(model_name: String) -> Result<(), String> {
    cohere_load_model(model_name).await
}

#[tauri::command]
pub async fn cohere_unload_model() -> Result<(), String> {
    let _operation = crate::optional_models::operation("cohere")?;
    let _guard = crate::audio::common::try_manual_stt_access()?;
    tokio::task::spawn_blocking(|| COHERE_ENGINE.unload_blocking())
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn cohere_is_model_loaded() -> bool {
    COHERE_ENGINE.is_loaded()
}

#[tauri::command]
pub async fn cohere_get_current_model() -> Option<String> {
    COHERE_ENGINE.current_model()
}

pub async fn disable_cohere_preferences(
    pool: &sqlx::SqlitePool,
    model_name: Option<&str>,
) -> Result<()> {
    if let Some(model_name) = model_name {
        sqlx::query(
            "UPDATE transcript_settings SET postCallProvider = 'live', postCallModel = '' WHERE postCallProvider = ? AND postCallModel = ?",
        )
        .bind(COHERE_PROVIDER)
        .bind(model_name)
        .execute(pool)
        .await?;
    } else {
        sqlx::query(
            "UPDATE transcript_settings SET postCallProvider = 'live', postCallModel = '' WHERE postCallProvider = ?",
        )
        .bind(COHERE_PROVIDER)
        .execute(pool)
        .await?;
    }
    Ok(())
}

/// Called with optional-model, diarization, and batch-removal guards held.
pub async fn uninstall_cohere(app: &AppHandle) -> Result<()> {
    if COHERE_ENGINE.is_loaded() {
        let engine = COHERE_ENGINE.clone();
        tokio::task::spawn_blocking(move || engine.unload_blocking())
            .await
            .map_err(|error| anyhow!("Cohere unload task failed: {error}"))??;
    }
    let state = app.state::<AppState>();
    disable_cohere_preferences(state.db_manager.pool(), None).await?;
    let _ = app.emit("post-call-transcript-config-changed", ());

    for spec in super::COHERE_MODELS.iter() {
        let directory = model_dir();
        for name in [
            spec.file_name.to_string(),
            format!("{}.part", spec.file_name),
        ] {
            match tokio::fs::remove_file(directory.join(name)).await {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(anyhow!("Could not remove Cohere model file: {error}")),
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn disabling_cohere_only_changes_matching_post_call_rows() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::query("CREATE TABLE transcript_settings (provider TEXT, model TEXT, postCallProvider TEXT, postCallModel TEXT)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO transcript_settings VALUES ('parakeet', 'live-model', 'cohere-local', 'cohere-transcribe-2.0-nano'), ('parakeet', 'other', 'whisper', 'other-model')")
            .execute(&pool)
            .await
            .unwrap();
        disable_cohere_preferences(&pool, Some("cohere-transcribe-2.0-nano"))
            .await
            .unwrap();
        let rows: Vec<(String, String, String, String)> =
            sqlx::query_as("SELECT * FROM transcript_settings ORDER BY model")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(rows[0].2, "live");
        assert_eq!(rows[0].3, "");
        assert_eq!(rows[1].2, "whisper");
        assert_eq!(rows[1].3, "other-model");
    }
}
