use crate::database::repositories::{
    meeting::MeetingsRepository,
    setting::{SettingsRepository, SummaryTimeout},
    summary::SummaryProcessesRepository, transcript_chunk::TranscriptChunksRepository,
};
use crate::state::AppState;
use crate::summary::metadata::{
    read_detected_summary_language_from_metadata, read_summary_language_from_metadata,
    write_detected_summary_language_to_metadata, write_summary_language_to_metadata,
};
use crate::summary::language_detection::{
    detect_summary_language, SummaryLanguageDetection,
};
use crate::summary::service::SummaryService;
use crate::summary::{run::SummaryRun, LLMProvider};
use log::{error as log_error, info as log_info, warn as log_warn};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Runtime};

#[derive(Debug, Serialize, Deserialize)]
pub struct SummaryResponse {
    pub status: String,
    pub process_id: Option<String>,
    #[serde(rename = "meetingName")]
    pub meeting_name: Option<String>,
    pub meeting_id: String,
    pub start: Option<String>,
    pub end: Option<String>,
    pub data: Option<serde_json::Value>,
    pub error: Option<String>,
    /// The user edited this summary after it was generated.
    #[serde(rename = "userEdited", default)]
    pub user_edited: bool,
    #[serde(rename = "actionVersion", default)]
    pub action_version: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ProcessTranscriptResponse {
    pub message: String,
    pub process_id: String,
}

#[tauri::command]
pub async fn api_get_summary_timeout(
    state: tauri::State<'_, AppState>,
) -> Result<SummaryTimeout, String> {
    SettingsRepository::get_summary_timeout(state.db_manager.pool())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn api_save_summary_timeout(
    state: tauri::State<'_, AppState>,
    timeout: SummaryTimeout,
) -> Result<(), String> {
    SettingsRepository::save_summary_timeout(state.db_manager.pool(), timeout)
        .await
        .map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SummaryLanguageStorage {
    Metadata,
    LocalFallback,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MeetingSummaryLanguagePreference {
    pub language: Option<String>,
    pub storage: SummaryLanguageStorage,
}

impl MeetingSummaryLanguagePreference {
    fn metadata(language: Option<String>) -> Self {
        Self {
            language,
            storage: SummaryLanguageStorage::Metadata,
        }
    }

    fn local_fallback() -> Self {
        Self {
            language: None,
            storage: SummaryLanguageStorage::LocalFallback,
        }
    }
}

enum MeetingFolderResolution {
    Folder(PathBuf),
    NoFolder,
}

/// Saves a meeting summary (Native SQLx implementation)
///
/// Expected format: { "markdown": "...", "summary_json": [...BlockNote blocks...] }
#[tauri::command]
pub async fn api_save_meeting_summary<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_id: String,
    summary: serde_json::Value,
    _auth_token: Option<String>,
    // Older manual clients omit this. Automatic writes now have their own
    // versioned command; an explicit false must never become a user edit.
    user_edit: Option<bool>,
) -> Result<serde_json::Value, String> {
    log_info!(
        "api_save_meeting_summary (native) called for meeting_id: {}",
        meeting_id
    );
    let pool = state.db_manager.pool();

    match SummaryProcessesRepository::update_meeting_summary(
        pool,
        &meeting_id,
        &summary,
        user_edit.unwrap_or(true),
    )
    .await
    {
        Ok(true) => {
            log_info!("Summary saved successfully for meeting_id: {}", meeting_id);
            Ok(serde_json::json!({
                "message": "Meeting summary saved successfully"
            }))
        }
        Ok(false) => {
            log_warn!("No editable summary for meeting_id: {}", meeting_id);
            Err("The summary is missing or being regenerated.".into())
        }
        Err(e) => {
            log_error!("Failed to save meeting summary for {}: {}", meeting_id, e);
            Err(e.to_string())
        }
    }
}

/// Gets the per-meeting summary language override from metadata.json.
#[tauri::command]
pub async fn api_get_meeting_summary_language<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_id: String,
) -> Result<MeetingSummaryLanguagePreference, String> {
    log_info!(
        "api_get_meeting_summary_language called for meeting_id: {}",
        meeting_id
    );

    match resolve_meeting_folder(state.db_manager.pool(), &meeting_id).await? {
        MeetingFolderResolution::Folder(folder) => read_summary_language_from_metadata(&folder)
            .map(MeetingSummaryLanguagePreference::metadata)
            .map_err(|e| e.to_string()),
        MeetingFolderResolution::NoFolder => Ok(MeetingSummaryLanguagePreference::local_fallback()),
    }
}

/// Saves or clears the per-meeting summary language override in metadata.json.
#[tauri::command]
pub async fn api_save_meeting_summary_language<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_id: String,
    summary_language: Option<String>,
) -> Result<MeetingSummaryLanguagePreference, String> {
    log_info!(
        "api_save_meeting_summary_language called for meeting_id: {}, language: {:?}",
        meeting_id,
        summary_language
    );

    match resolve_meeting_folder(state.db_manager.pool(), &meeting_id).await? {
        MeetingFolderResolution::Folder(folder) => {
            write_summary_language_to_metadata(&folder, summary_language.as_deref())
                .map_err(|e| e.to_string())?;
            read_summary_language_from_metadata(&folder)
                .map(MeetingSummaryLanguagePreference::metadata)
                .map_err(|e| e.to_string())
        }
        MeetingFolderResolution::NoFolder => Ok(MeetingSummaryLanguagePreference::local_fallback()),
    }
}

/// Gets the cached Auto-detected summary language from metadata.json.
#[tauri::command]
pub async fn api_get_meeting_detected_summary_language<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_id: String,
) -> Result<MeetingSummaryLanguagePreference, String> {
    log_info!(
        "api_get_meeting_detected_summary_language called for meeting_id: {}",
        meeting_id
    );

    match resolve_meeting_folder(state.db_manager.pool(), &meeting_id).await? {
        MeetingFolderResolution::Folder(folder) => read_detected_summary_language_from_metadata(&folder)
            .map(MeetingSummaryLanguagePreference::metadata)
            .map_err(|e| e.to_string()),
        MeetingFolderResolution::NoFolder => Ok(MeetingSummaryLanguagePreference::local_fallback()),
    }
}

/// Saves or clears the cached Auto-detected summary language in metadata.json.
#[tauri::command]
pub async fn api_save_meeting_detected_summary_language<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_id: String,
    detected_summary_language: Option<String>,
) -> Result<MeetingSummaryLanguagePreference, String> {
    log_info!(
        "api_save_meeting_detected_summary_language called for meeting_id: {}, language: {:?}",
        meeting_id,
        detected_summary_language
    );

    match resolve_meeting_folder(state.db_manager.pool(), &meeting_id).await? {
        MeetingFolderResolution::Folder(folder) => {
            write_detected_summary_language_to_metadata(&folder, detected_summary_language.as_deref())
                .map_err(|e| e.to_string())?;
            read_detected_summary_language_from_metadata(&folder)
                .map(MeetingSummaryLanguagePreference::metadata)
                .map_err(|e| e.to_string())
        }
        MeetingFolderResolution::NoFolder => Ok(MeetingSummaryLanguagePreference::local_fallback()),
    }
}

/// Detects the dominant supported summary language from transcript segments.
#[tauri::command]
pub async fn api_detect_transcript_summary_language(
    transcript_texts: Vec<String>,
) -> Result<SummaryLanguageDetection, String> {
    Ok(detect_summary_language(&transcript_texts))
}

async fn resolve_meeting_folder(
    pool: &sqlx::SqlitePool,
    meeting_id: &str,
) -> Result<MeetingFolderResolution, String> {
    let meeting = MeetingsRepository::get_meeting_metadata(pool, meeting_id)
        .await
        .map_err(|e| format!("Failed to load meeting metadata: {}", e))?
        .ok_or_else(|| format!("Meeting not found: {}", meeting_id))?;

    let Some(folder_path) = meeting.folder_path.filter(|p| !p.trim().is_empty()) else {
        return Ok(MeetingFolderResolution::NoFolder);
    };

    Ok(MeetingFolderResolution::Folder(PathBuf::from(folder_path)))
}

/// Gets summary status and data (Native SQLx implementation)
///
/// Returns the job identity, committed status and parsed summary data.
#[tauri::command]
pub async fn api_get_summary<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_id: String,
    _auth_token: Option<String>,
    for_export: Option<bool>,
) -> Result<SummaryResponse, String> {
    summary_snapshot(
        state.db_manager.pool(),
        meeting_id,
        for_export.unwrap_or(false),
    )
    .await
}

pub(super) async fn summary_snapshot(
    pool: &sqlx::SqlitePool,
    meeting_id: String,
    for_export: bool,
) -> Result<SummaryResponse, String> {
    // Status polling owns interrupted-job recovery. Export must be read-only,
    // even when opening the meeting would restore a pending job's backup.
    let snapshot = if for_export {
        SummaryProcessesRepository::get_summary_data(pool, &meeting_id).await
    } else {
        SummaryRun::status(pool, &meeting_id).await
    };
    match snapshot {
        Ok(Some(process)) => {
            let action_version = process.action_version();
            let status = process.status.to_lowercase();
            let error = process.error;

            // A failed or cancelled generation can still have a saved result.
            let data = if for_export {
                saved_export_summary(&status, process.result, process.result_backup)?
            } else if let Some(result_str) = process.result {
                match serde_json::from_str::<serde_json::Value>(&result_str) {
                    Ok(parsed) => Some(parsed),
                    Err(e) => {
                        log_error!("Failed to parse summary result JSON: {}", e);
                        None
                    }
                }
            } else {
                None
            };

            Ok(SummaryResponse {
                status,
                process_id: process.process_id,
                meeting_name: process.meeting_name,
                meeting_id,
                start: process.start_time.map(|t| t.to_rfc3339()),
                end: process.end_time.map(|t| t.to_rfc3339()),
                data,
                error,
                user_edited: process.user_edited,
                action_version,
            })
        }
        Ok(None) => {
            log_info!("No summary process found for meeting_id: {}", meeting_id);

            // Still fetch meeting title for idle state
            let meeting_name = sqlx::query_scalar("SELECT title FROM meetings WHERE id = ?")
                .bind(&meeting_id)
                .fetch_optional(pool)
                .await
                .map_err(|e| e.to_string())?;

            Ok(SummaryResponse {
                status: "idle".to_string(),
                process_id: None,
                meeting_name,
                meeting_id,
                start: None,
                end: None,
                data: None,
                error: None,
                user_edited: false,
                action_version: None,
            })
        }
        Err(_) if for_export => Err("Could not read saved summary.".into()),
        Err(e) => {
            log_error!("Error retrieving summary for {}: {}", meeting_id, e);
            Err(format!("Failed to retrieve summary: {}", e))
        }
    }
}

/// Manual and automatic export share the read-only recovery and decode rules.
pub(crate) fn saved_export_summary(
    status: &str,
    result: Option<String>,
    backup: Option<String>,
) -> Result<Option<serde_json::Value>, String> {
    // Older pending jobs could have a stripped result alongside the original
    // backup. Don't export a version recovery would replace.
    let pending = matches!(status, "pending" | "processing" | "summarizing");
    if backup.is_some() && (result.is_none() || (pending && result != backup)) {
        return Err("Saved summary is awaiting recovery.".into());
    }
    result.map(parse_export_summary).transpose()
}

fn parse_export_summary(raw: String) -> Result<serde_json::Value, String> {
    // Match visible_summary_text's legacy plain-text fallback. A damaged
    // object or array (including double-encoded results) is not Markdown.
    let structured = |text: &str| {
        let text = text.trim_start();
        text.starts_with('{') || text.starts_with('[')
    };
    let unreadable = "Unreadable saved summary.";
    match serde_json::from_str(&raw) {
        Ok(serde_json::Value::String(text)) if structured(&text) => {
            serde_json::from_str(&text).map_err(|_| unreadable.to_string())
        }
        Ok(value) => Ok(value),
        Err(_) if structured(&raw) || has_wrapped_summary_prefix(&raw) => Err(unreadable.into()),
        Err(_) => Ok(serde_json::Value::String(raw)),
    }
}

fn has_wrapped_summary_prefix(raw: &str) -> bool {
    // A truncated outer string never reaches the inner JSON parser. Require
    // an escaped key and colon in the object (or first BlockNote block):
    // a leading quote alone, even before a Markdown link, is ordinary prose.
    let Some(inner) = raw.trim_start().strip_prefix('"') else {
        return false;
    };
    let inner = inner.trim_start();
    let first = inner.strip_prefix('[').unwrap_or(inner).trim_start();
    first
        .strip_prefix('{')
        .and_then(|fields| fields.trim_start().strip_prefix(r#"\""#))
        .and_then(|key| key.split_once(r#"\""#))
        .is_some_and(|(_, rest)| rest.trim_start().starts_with(':'))
}

/// Processes transcript and generates summary (Native SQLx implementation)
///
/// Spawns a background task and returns immediately with process_id
#[tauri::command]
pub async fn api_process_transcript<R: Runtime>(
    app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    text: String,
    model: String,
    model_name: String,
    meeting_id: Option<String>,
    _chunk_size: Option<i32>,
    _overlap: Option<i32>,
    custom_prompt: Option<String>,
    template_id: Option<String>,
    summary_language: Option<String>,
    _auth_token: Option<String>,
) -> Result<ProcessTranscriptResponse, String> {
    use uuid::Uuid;

    let m_id = meeting_id.unwrap_or_else(|| format!("meeting-{}", Uuid::new_v4()));
    log_info!(
        "api_process_transcript (native) called for meeting_id: {}, model: {}",
        &m_id,
        &model
    );

    let pool = state.db_manager.pool().clone();
    let final_prompt = custom_prompt.unwrap_or_else(|| "".to_string());
    let run = SummaryRun::start(&pool, &m_id, &LLMProvider::from_str(&model)?).await?;
    // Hold the reservation during disk access, but leave prior content alone if
    // resolution fails. Automatic starts can arrive before the picker has loaded.
    let template =
        super::templates::with_catalog(move |catalog| catalog.resolve(template_id.as_deref()))
            .await?;
    let process_id = run.id.clone();

    // Normalise empty / whitespace-only to None so "" and null behave identically
    let summary_language = summary_language.and_then(|s| {
        let t = s.trim();
        if t.is_empty() { None } else { Some(t.to_string()) }
    });

    // No pending row is visible until preparation succeeds. The reservation
    // drops on every early return and moves into the worker on success.
    let chunk_size = _chunk_size.unwrap_or(40000);
    let overlap = _overlap.unwrap_or(1000);

    TranscriptChunksRepository::save_transcript_data(
        &pool,
        &m_id,
        &text,
        &model,
        &model_name,
        chunk_size,
        overlap,
    )
    .await
    .map_err(|error| format!("Failed to save transcript data: {error}"))?;
    SummaryProcessesRepository::create_or_reset_process(&pool, &m_id, &process_id)
        .await
        .map_err(|error| format!("Failed to initialize process: {error}"))?;

    // Spawn background task for actual processing
    tauri::async_runtime::spawn(async move {
        SummaryService::process_transcript_background(
            app,
            pool,
            run,
            text,
            model,
            model_name,
            final_prompt,
            template,
            summary_language,
        )
        .await;
    });

    log_info!("🚀 Background task spawned for meeting_id: {}", &m_id);

    Ok(ProcessTranscriptResponse {
        message: "Summary generation started".to_string(),
        process_id,
    })
}

/// True means Stop won the race. The worker publishes the committed outcome;
/// false means a stale ID or an already finishing job, never a successful Stop.
#[tauri::command]
pub fn api_cancel_summary(meeting_id: String, process_id: String) -> bool {
    SummaryRun::cancel(&meeting_id, &process_id)
}
