//! Process-local FIFO shared by manual retranscription and post-call enhancement.
//! The native future owns its cursor, results, model choice and optional speaker
//! pass. A WebView can disappear and reattach from a versioned snapshot.

mod persistence;
mod queue;
pub(crate) mod speakers;

use super::batch::{Batch, BatchEngine, Control};
use super::common::{create_transcript_segments, split_segment_at_silence, write_transcripts_json};
use super::constants::AUDIO_EXTENSIONS;
use super::decoder::decode_checked;
use super::vad::{get_speech_chunks_checked, SpeechSegment};
use crate::api::TranscriptSegment;
use crate::database::repositories::vocabulary::VocabularyRepository;
use crate::state::AppState;
use anyhow::{anyhow, ensure, Context, Result};
use chrono::{DateTime, Utc};
use futures_util::FutureExt;
use once_cell::sync::Lazy;
use persistence::Target;
pub(super) use queue::LiveReservation;
use queue::{Action, Kind, Queue, Snapshot};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::sync::{Mutex, MutexGuard};
use uuid::Uuid;

pub(crate) static QUEUE: Lazy<Queue> = Lazy::new(Queue::new);

// Only integration tests of actual recording and worker ownership use the
// process-wide queue. Pure scheduler and persistence tests have private queues.
#[cfg(test)]
pub(super) static LIVE_TEST: Mutex<()> = Mutex::const_new(());

// Admission, deletion and final publication (including the folder mirrors)
// must agree on meeting identity. Never hold this across inference or a pause.
pub(crate) static PUBLICATION: Mutex<()> = Mutex::const_new(());

// Bridge ordinary pauses in conversation, just as in the import pipeline.
const VAD_REDEMPTION_TIME_MS: u32 = 2000;

pub(crate) fn start_notifications<R: Runtime>(app: AppHandle<R>) {
    let mut changed = QUEUE.subscribe();
    tauri::async_runtime::spawn(async move {
        while changed.changed().await.is_ok() && !QUEUE.closed() {
            // A watch channel coalesces updates. Each one is a complete state,
            // so a slow WebView never needs to reconstruct a series of deltas.
            let _ = app.emit_to("main", "retranscription-queue", QUEUE.snapshot());
        }
    });
}

#[tauri::command]
pub fn retranscription_queue() -> Snapshot {
    QUEUE.snapshot()
}

#[tauri::command]
pub fn control_retranscription(job_id: String, action: Action) -> Result<Snapshot, String> {
    QUEUE.control(&job_id, action)?;
    Ok(QUEUE.snapshot())
}

#[tauri::command]
pub async fn is_retranscription_in_progress_command(meeting_id: Option<String>) -> bool {
    QUEUE.active(meeting_id.as_deref())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostCall {
    engine: String,
    num_speakers: Option<usize>,
    #[serde(default)]
    speakers_only: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetranscriptionStarted {
    job_id: String,
    queue: Snapshot,
}

struct Request {
    target: Target,
    language: Option<String>,
    model: String,
    parakeet: bool,
    vocabulary: Option<String>,
    post_call: Option<PostCall>,
}

#[tauri::command]
pub async fn start_retranscription_command<R: Runtime>(
    app: AppHandle<R>,
    meeting_id: String,
    meeting_folder_path: String,
    language: Option<String>,
    model: Option<String>,
    provider: Option<String>,
    vocabulary_terms: Option<String>,
    vocabulary_scope: Option<String>,
    post_call: Option<PostCall>,
) -> Result<RetranscriptionStarted, String> {
    let parakeet = match provider.as_deref().unwrap_or("whisper") {
        "parakeet" => true,
        "whisper" | "localWhisper" => false,
        _ => return Err("Unknown transcription provider.".into()),
    };
    if let Some(pass) = &post_call {
        if !matches!(pass.engine.as_str(), "pyannote" | "nemotron")
            || pass
                .num_speakers
                .is_some_and(|count| !(1..=20).contains(&count))
        {
            return Err("Invalid speaker identification settings.".into());
        }
    }
    let state = app
        .try_state::<AppState>()
        .ok_or("Database not initialized")?;
    let pool = state.db_manager.pool().clone();
    let _admission = PUBLICATION.lock().await;
    QUEUE.can_add(&meeting_id)?;
    let (target, title) = Target::capture(&pool, meeting_id.clone(), meeting_folder_path)
        .await
        .map_err(|e| e.to_string())?;
    let model = match model {
        Some(name) => name,
        None if post_call.as_ref().is_some_and(|pass| pass.speakers_only) => String::new(),
        None => {
            super::import::get_configured_model(&app, if parakeet { "parakeet" } else { "whisper" })
                .await
                .map_err(|e| e.to_string())?
        }
    };
    // The vocabulary form also saves a user preference. Reject duplicates,
    // deleted meetings and overflow before editing either vocabulary.
    if let Some(terms) = vocabulary_terms.as_deref().filter(|s| !s.trim().is_empty()) {
        match vocabulary_scope.as_deref().unwrap_or("meeting") {
            "meeting" => VocabularyRepository::add_meeting(&pool, &meeting_id, terms).await?,
            "global" => VocabularyRepository::add_global(&pool, terms).await?,
            _ => return Err("Invalid vocabulary scope".into()),
        };
    }
    let vocabulary = VocabularyRepository::get_effective(&pool, Some(&meeting_id))
        .await
        .map_err(|e| e.to_string())?;
    let job_id = Uuid::new_v4().to_string();
    let kind = match &post_call {
        None => Kind::Manual,
        Some(pass) if pass.speakers_only => Kind::SpeakersOnly,
        Some(_) => Kind::PostCall,
    };
    QUEUE.add(job_id.clone(), meeting_id, title, kind)?;
    let request = Request {
        target,
        language,
        model,
        parakeet,
        vocabulary,
        post_call,
    };
    let id = job_id.clone();
    tauri::async_runtime::spawn(async move {
        // Never abandon the running slot on a join failure or unwind.
        let result = std::panic::AssertUnwindSafe(run(&id, &pool, request))
            .catch_unwind()
            .await
            .map_err(|_| "The processing worker stopped unexpectedly.".to_string())
            .and_then(|result| result.map_err(|error| format!("{error:#}")));
        QUEUE.finish(&id, result);
    });
    Ok(RetranscriptionStarted {
        job_id,
        queue: QUEUE.snapshot(),
    })
}

/// Prefer the meeting's playback file. Legacy imports may have a different
/// name, but a lone source track or staging file is never a complete mix.
fn find_audio_file(folder: &Path) -> Result<PathBuf> {
    let candidates = [
        "audio.mp4",
        "audio.m4a",
        "audio.wav",
        "audio.mp3",
        "audio.flac",
        "audio.ogg",
        "recording.mp4",
        "audio.mkv",
        "audio.webm",
        "audio.wma",
    ];

    for name in candidates {
        let path = folder.join(name);
        if path.is_file() {
            return Ok(path);
        }
    }

    let mut legacy = None;
    if let Ok(entries) = std::fs::read_dir(folder) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if name.starts_with('.') || matches!(name.as_str(), "mic.mp4" | "system.mp4") {
                continue;
            }
            if let Some(ext) = path.extension() {
                let ext = ext.to_string_lossy().to_lowercase();
                if path.is_file() && AUDIO_EXTENSIONS.contains(&ext.as_str()) {
                    ensure!(
                        legacy.is_none(),
                        "Several recordings found. Could not identify the meeting audio."
                    );
                    legacy = Some(path);
                }
            }
        }
    }
    if let Some(path) = legacy {
        return Ok(path);
    }
    // With no playback mix, both retained tracks together can still supply
    // the meeting. The shared speaker rerun resolves them from this parent.
    let mic = folder.join("mic.mp4");
    if mic.is_file() && folder.join("system.mp4").is_file() {
        return Ok(mic);
    }
    Err(anyhow!("No audio file found in: {}", folder.display()))
}

struct RetranscriptionSource {
    path: PathBuf,
    label: &'static str,
    speaker_hint: Option<&'static str>,
    positive_threshold: f32,
    negative_threshold: f32,
}

fn find_retranscription_sources(folder: &Path, fallback: &Path) -> Vec<RetranscriptionSource> {
    let mic_path = folder.join("mic.mp4");
    let system_path = folder.join("system.mp4");
    let mut sources = Vec::new();

    if mic_path.is_file() && system_path.is_file() {
        sources.push(RetranscriptionSource {
            path: mic_path,
            label: "microphone",
            speaker_hint: Some("You"),
            positive_threshold: 0.20,
            negative_threshold: 0.10,
        });
        sources.push(RetranscriptionSource {
            path: system_path,
            label: "system audio",
            speaker_hint: Some("Guest"),
            positive_threshold: 0.50,
            negative_threshold: 0.35,
        });
    }
    if sources.is_empty() {
        sources.push(RetranscriptionSource {
            path: fallback.to_path_buf(),
            label: "mixed audio",
            speaker_hint: None,
            positive_threshold: 0.50,
            negative_threshold: 0.35,
        });
    }

    sources
}

fn create_source_labeled_segments(
    transcripts: &[(String, f64, f64)],
    speaker_hints: &[Option<&str>],
    recording_started_at: DateTime<Utc>,
) -> Result<Vec<TranscriptSegment>> {
    ensure!(
        transcripts.len() == speaker_hints.len(),
        "Missing audio source information"
    );
    let mut segments = create_transcript_segments(transcripts, recording_started_at)?;
    for (segment, speaker_hint) in segments.iter_mut().zip(speaker_hints) {
        segment.speaker = speaker_hint.map(str::to_string);
    }
    Ok(segments)
}

type Segment = (SpeechSegment, Option<&'static str>);

struct Prepared {
    segments: Vec<Segment>,
    duration_seconds: f64,
    recording_start: DateTime<Utc>,
}

fn prepare(
    id: String,
    folder: String,
    fallback: PathBuf,
    created: DateTime<Utc>,
) -> Result<Prepared> {
    let control = Control::Job(id.clone());
    let check = || control.blocking_checkpoint();
    check()?;
    let sources = find_retranscription_sources(Path::new(&folder), &fallback);
    ensure!(
        sources.len() == 2 || fallback != Path::new(&folder).join("mic.mp4"),
        "A retained source track is missing and the mixed recording is unavailable."
    );
    let span = 24 / sources.len() as u8;
    let mut duration_seconds = 0.0_f64;
    let mut segments = Vec::new();
    for (index, source) in sources.into_iter().enumerate() {
        check()?;
        let base = 1 + index as u8 * span;
        QUEUE.progress(&id, base, format!("Decoding {}…", source.label));
        let decoded = decode_checked(&source.path, None, Some(&check), true)?;
        duration_seconds = duration_seconds.max(decoded.duration_seconds);
        QUEUE.progress(
            &id,
            base + span / 4,
            format!("Converting {}…", source.label),
        );
        let audio = decoded.convert(None, Some(&check))?;
        drop(decoded);
        let speech = get_speech_chunks_checked(
            &audio,
            VAD_REDEMPTION_TIME_MS,
            source.positive_threshold,
            source.negative_threshold,
            |percent, count| {
                QUEUE.progress(
                    &id,
                    base + span / 2 + (percent * span as u32 / 200) as u8,
                    format!(
                        "Detecting speech in {}… {percent}% ({count} found)",
                        source.label
                    ),
                );
                true
            },
            check,
        )?;
        drop(audio);
        // Split at silence near 25s (16 kHz). Sort the resulting pieces across
        // sources, including short remote turns inside a long microphone turn.
        const MAX_SEGMENT_SAMPLES: usize = 25 * 16000;
        for segment in speech {
            check()?;
            if segment.samples.len() > MAX_SEGMENT_SAMPLES {
                segments.extend(
                    split_segment_at_silence(&segment, MAX_SEGMENT_SAMPLES, check)?
                        .into_iter()
                        .map(|part| (part, source.speaker_hint)),
                );
            } else {
                segments.push((segment, source.speaker_hint));
            }
        }
    }
    ensure!(!segments.is_empty(), "No speech detected in audio file.");
    segments.sort_by(|a, b| a.0.start_timestamp_ms.total_cmp(&b.0.start_timestamp_ms));
    let recording_start = crate::api::recording_started_at_from_folder(&folder).unwrap_or(created);
    Ok(Prepared {
        segments,
        duration_seconds,
        recording_start,
    })
}

async fn transcribe(
    id: &str,
    mut batch: Batch<impl BatchEngine>,
    language: Option<String>,
    vocabulary: Option<String>,
    audio: Prepared,
) -> Result<Vec<TranscriptSegment>> {
    let mut transcripts = Vec::new();
    let mut hints = Vec::new();
    let total = audio.segments.len();
    QUEUE.progress(id, 25, "Loading transcription model…");
    for (i, (segment, hint)) in audio.segments.into_iter().enumerate() {
        // Completed samples are freed as the iterator advances. While parked,
        // its next item and the accepted text/time/source tuples stay together.
        batch.checkpoint().await?;
        QUEUE.progress(
            id,
            25 + (i * 55 / total) as u8,
            format!("Transcribing segment {} of {total}…", i + 1),
        );
        if segment.samples.len() < 1600 {
            continue;
        }
        let sum_sq: f32 = segment.samples.iter().map(|&x| x * x).sum();
        let rms = (sum_sq / segment.samples.len() as f32).sqrt();
        let peak = segment.samples.iter().fold(0.0f32, |m, &x| m.max(x.abs()));
        if rms < 0.005 && peak < 0.01 {
            continue;
        }
        let (text, _) = batch
            .transcribe(segment.samples, language.clone(), vocabulary.as_deref())
            .await
            .with_context(|| format!("Transcription failed on segment {}", i + 1))?;
        let trimmed = text.trim();
        if trimmed.is_empty()
            || (rms < 0.02
                && matches!(
                    trimmed.to_lowercase().as_str(),
                    "you" | "you." | "thank you." | "thank you" | "thanks." | "bye." | "bye"
                ))
        {
            continue;
        }
        transcripts.push((text, segment.start_timestamp_ms, segment.end_timestamp_ms));
        hints.push(hint);
    }
    batch.release().await;
    QUEUE.turn(id).await.map_err(anyhow::Error::msg)?;
    ensure!(!transcripts.is_empty(), "No usable speech was transcribed.");
    create_source_labeled_segments(&transcripts, &hints, audio.recording_start)
}

type PublicationGuards = (MutexGuard<'static, ()>, MutexGuard<'static, ()>);

async fn publication_guards(id: &str) -> Result<PublicationGuards> {
    loop {
        QUEUE.turn(id).await.map_err(anyhow::Error::msg)?;
        // Do not strand a cancelled job behind an unrelated speaker operation.
        if let Some(guards) = QUEUE
            .acquire(id, async {
                let operation = crate::diarization::operation_guard().await;
                (operation, PUBLICATION.lock().await)
            })
            .await
        {
            return Ok(guards);
        }
    }
}

async fn run(id: &str, pool: &SqlitePool, mut request: Request) -> Result<()> {
    QUEUE.turn(id).await.map_err(anyhow::Error::msg)?;
    let folder = PathBuf::from(&request.target.folder);
    let path = {
        let folder = folder.clone();
        tokio::task::spawn_blocking(move || find_audio_file(&folder)).await??
    };
    if request
        .post_call
        .as_ref()
        .is_some_and(|pass| pass.speakers_only)
    {
        QUEUE.saved(id, None);
    } else {
        let job = id.to_owned();
        let source = path.clone();
        let directory = request.target.folder.clone();
        let created = request.target.created_at;
        let audio =
            tokio::task::spawn_blocking(move || prepare(job, directory, source, created)).await??;
        let duration = audio.duration_seconds;
        let recording_start = audio.recording_start;
        let batch = Batch::new(Control::Job(id.into()), request.parakeet, request.model);
        let segments = transcribe(id, batch, request.language, request.vocabulary, audio).await?;
        publish(
            id,
            pool,
            &mut request.target,
            recording_start,
            segments,
            duration,
            &path,
        )
        .await?;
    }
    if let Some(pass) = request.post_call {
        QUEUE.turn(id).await.map_err(anyhow::Error::msg)?;
        crate::diarization::rerun_meeting(
            pool,
            request.target.meeting_id.clone(),
            Some(path.to_string_lossy().into_owned()),
            pass.num_speakers,
            None,
            Some(pass.engine),
            Some(speakers::Pass::new(id, &request.target)),
        )
        .await
        .map_err(anyhow::Error::msg)?;
    }
    Ok(())
}

async fn publish(
    id: &str,
    pool: &SqlitePool,
    target: &mut Target,
    recording_start: DateTime<Utc>,
    mut segments: Vec<TranscriptSegment>,
    duration: f64,
    path: &Path,
) -> Result<()> {
    QUEUE.progress(id, 80, "Checking for changes before saving…");
    loop {
        let _guards = publication_guards(id).await?;
        if !persistence::replace(&QUEUE, id, pool, target, recording_start, &mut segments).await? {
            continue;
        }
        // SQLite is authoritative. Report a mirror failure separately so
        // nobody retries an already committed replacement on a file error.
        QUEUE.progress(id, 85, "Updating transcript files…");
        let folder = PathBuf::from(&target.folder);
        let meeting_id = target.meeting_id.clone();
        let filename = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let warning = tokio::task::spawn_blocking(move || {
            write_transcripts_json(&folder, &segments)?;
            write_retranscription_metadata(&folder, &meeting_id, duration, &filename)
        })
        .await
        .unwrap_or_else(|e| Err(e.into()))
        .err()
        .map(|e| format!("Transcript saved, but the meeting files could not be updated: {e}"));
        QUEUE.saved(id, warning);
        return Ok(());
    }
}

/// Write or update metadata.json for retranscription (preserves existing fields, adds retranscribed_at)
fn write_retranscription_metadata(
    folder: &Path,
    meeting_id: &str,
    duration_seconds: f64,
    audio_filename: &str,
) -> Result<()> {
    let _metadata = crate::summary::metadata::metadata_write_guard();
    let metadata_path = folder.join("metadata.json");
    let temp_path = folder.join(".metadata.json.tmp");
    let now = chrono::Utc::now().to_rfc3339();

    // Try to read existing metadata and update it
    let json = if metadata_path.exists() {
        let existing = std::fs::read_to_string(&metadata_path)?;
        let mut value: serde_json::Value = serde_json::from_str(&existing)?;
        let obj = value.as_object_mut().context("Invalid meeting metadata")?;
        obj.insert(
            "duration_seconds".to_string(),
            serde_json::json!(duration_seconds),
        );
        obj.insert("retranscribed_at".to_string(), serde_json::json!(now));
        obj.insert("status".to_string(), serde_json::json!("completed"));
        obj.insert(
            "transcript_file".to_string(),
            serde_json::json!("transcripts.json"),
        );
        obj.remove("detected_summary_language");
        value
    } else {
        serde_json::json!({
            "version": "1.0",
            "meeting_id": meeting_id,
            "created_at": now,
            "completed_at": now,
            "retranscribed_at": now,
            "duration_seconds": duration_seconds,
            "audio_file": audio_filename,
            "transcript_file": "transcripts.json",
            "status": "completed",
            "source": "retranscription"
        })
    };

    let json_string = serde_json::to_string_pretty(&json)?;
    std::fs::write(&temp_path, &json_string)?;
    std::fs::rename(&temp_path, &metadata_path)?;
    Ok(())
}

#[cfg(test)]
mod tests;
