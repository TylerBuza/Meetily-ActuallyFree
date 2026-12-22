use crate::api::TranscriptSegment;
use anyhow::Result;
use chrono::{DateTime, Utc};
use log::{debug, info};
use once_cell::sync::Lazy;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
use uuid::Uuid;

static ENGINE_LIFECYCLE_LOCK: Lazy<Arc<AsyncMutex<()>>> =
    Lazy::new(|| Arc::new(AsyncMutex::new(())));

/// App-owned cancellation shared with the batch worker and helper process.
#[derive(Clone, Default)]
pub(crate) struct BatchCancelToken {
    cancelled: Arc<AtomicBool>,
}

impl BatchCancelToken {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub(crate) fn reset(&self) {
        self.cancelled.store(false, Ordering::SeqCst);
    }
}

// A queued meeting can start while the previous meeting is being summarized.
// Take this before the engine lock. Live Start takes only the engine lock and
// never waits on an active summary, even when a batch is waiting for its turn.
static BATCH_OR_LLM: RwLock<()> = RwLock::const_new(());

/// Last time STT was actively used (unix secs). Idle unload watches this.
static STT_LAST_ACTIVITY_SECS: AtomicU64 = AtomicU64::new(0);
/// Unix secs of last STT unload (0 = never). Exposed on Local stack page.
static STT_LAST_UNLOAD_SECS: AtomicU64 = AtomicU64::new(0);
/// Unix secs of last LLM sidecar shutdown.
static LLM_LAST_UNLOAD_SECS: AtomicU64 = AtomicU64::new(0);

/// How long STT may sit loaded with no work before we free VRAM/RAM.
pub const STT_IDLE_UNLOAD_SECS: u64 = 120;

pub fn stt_last_unload_secs() -> u64 {
    STT_LAST_UNLOAD_SECS.load(Ordering::Relaxed)
}
pub fn llm_last_unload_secs() -> u64 {
    LLM_LAST_UNLOAD_SECS.load(Ordering::Relaxed)
}
pub fn mark_llm_unloaded() {
    LLM_LAST_UNLOAD_SECS.store(now_secs(), Ordering::Relaxed);
}

pub(crate) async fn acquire_engine_lifecycle_lock() -> OwnedMutexGuard<()> {
    ENGINE_LIFECYCLE_LOCK.clone().lock_owned().await
}

/// Direct settings/IPC commands must not change a model between two segments
/// or while live transcription owns it. Start validates under its own lock.
pub(crate) fn try_manual_stt_access() -> Result<OwnedMutexGuard<()>, String> {
    let guard = ENGINE_LIFECYCLE_LOCK.clone().try_lock_owned()
        .map_err(|_| "Speech recognition is busy. Try again after processing.".to_owned())?;
    if super::retranscription::QUEUE.recording() || super::recording_commands::recording_busy() {
        return Err("Speech recognition is in use by a recording.".into());
    }
    Ok(guard)
}

/// A parked meeting has unloaded its model but will still need the file on
/// resume. Exclude admissions while checking owners and removing files.
pub(crate) fn try_model_removal() -> Result<(OwnedMutexGuard<()>, tokio::sync::MutexGuard<'static, ()>), String> {
    let engine = try_manual_stt_access()?;
    let admission = super::retranscription::PUBLICATION.try_lock()
        .map_err(|_| "A meeting is being queued or saved. Try again shortly.")?;
    if super::import::is_import_in_progress() || super::retranscription::QUEUE.active(None) {
        return Err("Finish importing and processing meetings before uninstalling a model.".into());
    }
    Ok((engine, admission))
}

/// Keeps a batch transcription's model loaded between safe points.
/// Idle cleanup, manual memory cleanup, and LLM startup all use the same lock.
pub(crate) struct SttBatchLease {
    _engine_lifecycle_guard: OwnedMutexGuard<()>,
    _batch: RwLockWriteGuard<'static, ()>,
}

pub(crate) async fn acquire_stt_batch_lease() -> SttBatchLease {
    let batch = BATCH_OR_LLM.write().await;
    let engine_lifecycle_guard = acquire_engine_lifecycle_lock().await;
    mark_stt_activity();
    SttBatchLease {
        _engine_lifecycle_guard: engine_lifecycle_guard,
        _batch: batch,
    }
}

impl SttBatchLease {
    pub(super) async fn prepare(&self) {
        unload_idle_llm().await;
    }
}

impl Drop for SttBatchLease {
    fn drop(&mut self) {
        // An idle-unload waiter re-checks activity after acquiring the lock.
        mark_stt_activity();
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Call whenever STT does real work so the idle unloader doesn't yank the model mid-use.
pub fn mark_stt_activity() {
    STT_LAST_ACTIVITY_SECS.store(now_secs(), Ordering::Relaxed);
}

/// Unload Whisper + Parakeet if neither is needed (not recording, idle long enough).
pub async fn unload_stt_if_idle() {
    let last = STT_LAST_ACTIVITY_SECS.load(Ordering::Relaxed);
    if last == 0 {
        return;
    }
    let idle_for = now_secs().saturating_sub(last);
    if idle_for < STT_IDLE_UNLOAD_SECS {
        return;
    }
    if super::retranscription::QUEUE.recording() || super::recording_commands::recording_busy() {
        return;
    }

    let _guard = acquire_engine_lifecycle_lock().await;
    // Re-check under lock
    if super::retranscription::QUEUE.recording() || super::recording_commands::recording_busy() {
        return;
    }
    let last = STT_LAST_ACTIVITY_SECS.load(Ordering::Relaxed);
    if now_secs().saturating_sub(last) < STT_IDLE_UNLOAD_SECS {
        return;
    }

    info!("🧊 STT idle for {idle_for}s — unloading Whisper/Parakeet to free memory");
    unload_both_stt_engines().await;
    STT_LAST_ACTIVITY_SECS.store(0, Ordering::Relaxed);
    STT_LAST_UNLOAD_SECS.store(now_secs(), Ordering::Relaxed);
}

/// Caller owns the lifecycle lock. A saved provider can change between Start
/// and Stop, and a failed Start may have loaded either singleton.
pub(super) async fn unload_both_stt_engines() {
    {
        use crate::parakeet_engine::commands::PARAKEET_ENGINE;
        let engine = {
            let guard = PARAKEET_ENGINE.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().cloned()
        };
        if let Some(e) = engine {
            if e.is_model_loaded().await {
                e.unload_model().await;
                info!("Unloaded Parakeet model");
            }
        }
    }
    {
        use crate::whisper_engine::commands::WHISPER_ENGINE;
        let engine = {
            let guard = WHISPER_ENGINE.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().cloned()
        };
        if let Some(e) = engine {
            if e.is_model_loaded().await {
                e.unload_model().await;
                info!("Unloaded Whisper model");
            }
        }
    }
    {
        let engine = crate::cohere_engine::COHERE_ENGINE.clone();
        if engine.is_loaded() {
            match tokio::task::spawn_blocking(move || engine.unload_blocking()).await {
                Ok(Ok(())) => info!("Unloaded Cohere model"),
                Ok(Err(error)) => log::error!("Could not unload Cohere model: {error}"),
                Err(error) => log::error!("Cohere unload task failed: {error}"),
            }
        }
    }
}

/// Live and manual model loads already hold the engine lock. Never wait here
/// for a summary or batch that may itself be waiting for that same lock.
pub async fn prepare_for_stt() {
    if let Ok(_guard) = BATCH_OR_LLM.try_write() {
        unload_idle_llm().await;
    }
}

async fn unload_idle_llm() {
    info!("🔄 Preparing for STT — shutting down builtin LLM if running");
    let _ = crate::summary::summary_engine::force_shutdown_sidecar().await;
    mark_llm_unloaded();
}

/// Retain the guard until the built-in request resolves or is cancelled. A
/// queued model load must not terminate the sidecar between startup and reply.
pub async fn prepare_for_llm() -> RwLockReadGuard<'static, ()> {
    let guard = BATCH_OR_LLM.read().await;
    if super::retranscription::QUEUE.recording() || super::recording_commands::recording_busy() {
        info!("🔄 Preparing for LLM — STT kept (recording in progress)");
        return guard;
    }
    info!("🔄 Preparing for LLM — unloading STT models");
    let _ = force_unload_stt().await;
    guard
}

/// Force-unload both STT engines (manual / settings). Safe no-op if recording.
pub async fn force_unload_stt() -> Result<(), String> {
    if crate::audio::recording_commands::is_recording().await {
        return Err("Cannot unload while recording".into());
    }
    let _guard = acquire_engine_lifecycle_lock().await;
    if super::retranscription::QUEUE.recording() || super::recording_commands::recording_busy() {
        return Err("Cannot unload while recording".into());
    }
    unload_both_stt_engines().await;
    STT_LAST_ACTIVITY_SECS.store(0, Ordering::Relaxed);
    STT_LAST_UNLOAD_SECS.store(now_secs(), Ordering::Relaxed);
    Ok(())
}

/// Free STT + builtin LLM memory (settings “Free all memory”).
pub async fn force_unload_all() -> Result<(), String> {
    if crate::audio::recording_commands::is_recording().await {
        return Err("Cannot free memory while recording".into());
    }
    force_unload_stt().await?;
    let _ = crate::summary::summary_engine::force_shutdown_sidecar().await;
    mark_llm_unloaded();
    Ok(())
}

/// Sum bytes under a directory tree (best-effort).
pub fn dir_size_bytes(path: &Path) -> u64 {
    fn walk(p: &Path, acc: &mut u64) {
        let Ok(rd) = std::fs::read_dir(p) else {
            return;
        };
        for e in rd.flatten() {
            let path = e.path();
            if path.is_dir() {
                walk(&path, acc);
            } else if let Ok(m) = e.metadata() {
                *acc = acc.saturating_add(m.len());
            }
        }
    }
    let mut n = 0u64;
    if path.exists() {
        walk(path, &mut n);
    }
    n
}

/// Background loop: free STT VRAM a couple minutes after the last transcription work.
pub fn start_stt_idle_unloader() {
    tauri::async_runtime::spawn(async {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            unload_stt_if_idle().await;
        }
    });
}

/// Create transcript segments from transcription results.
/// Each tuple is (text, start_ms, end_ms) from VAD timestamps.
pub(crate) fn create_transcript_segments(
    transcripts: &[(String, f64, f64)],
    recording_started_at: DateTime<Utc>,
) -> Result<Vec<TranscriptSegment>> {
    transcripts
        .iter()
        .map(|(text, start_ms, end_ms)| {
            create_transcript_segment(text, *start_ms, *end_ms, recording_started_at, None)
        })
        .collect()
}

pub(crate) fn create_transcript_segment(
    text: &str,
    start_ms: f64,
    end_ms: f64,
    recording_started_at: DateTime<Utc>,
    capture_source: Option<super::capture_source::CaptureSource>,
) -> Result<TranscriptSegment> {
    let start_seconds = start_ms / 1000.0;
    let end_seconds = end_ms / 1000.0;
    Ok(TranscriptSegment {
        id: format!("transcript-{}", Uuid::new_v4()),
        text: text.trim().to_string(),
        timestamp: crate::database::repositories::transcript::timestamp_from_offset(
            recording_started_at,
            start_seconds,
        )?,
        audio_start_time: Some(start_seconds),
        audio_end_time: Some(end_seconds),
        duration: Some(end_seconds - start_seconds),
        speaker: capture_source.map(|source| source.default_label().to_string()),
        capture_source,
        speaker_edited: false,
        matched_person_id: None,
    })
}

/// Write transcripts.json to a meeting folder (atomic write with temp file)
pub(crate) fn write_transcripts_json(folder: &Path, segments: &[TranscriptSegment]) -> Result<()> {
    let transcript_path = folder.join("transcripts.json");
    let temp_path = folder.join(".transcripts.json.tmp");

    let json = serde_json::json!({
        "version": "1.0",
        "last_updated": chrono::Utc::now().to_rfc3339(),
        "total_segments": segments.len(),
        "segments": segments.iter().enumerate().map(|(i, s)| {
            serde_json::json!({
                "id": s.id,
                "text": s.text,
                "timestamp": s.timestamp,
                "audio_start_time": s.audio_start_time,
                "audio_end_time": s.audio_end_time,
                "duration": s.duration,
                "speaker": s.speaker,
                "capture_source": s.capture_source,
                "speaker_edited": s.speaker_edited,
                "sequence_id": i
            })
        }).collect::<Vec<_>>()
    });

    let json_string = serde_json::to_string_pretty(&json)?;
    std::fs::write(&temp_path, &json_string)?;
    std::fs::rename(&temp_path, &transcript_path)?;

    info!(
        "Wrote transcripts.json with {} segments to {}",
        segments.len(),
        transcript_path.display()
    );
    Ok(())
}

/// Split a long speech segment at the lowest-energy (silence) point near the target size.
///
/// Scans for 100ms windows with minimal RMS energy within +/-3 seconds of each target
/// split point. If no clear silence is found, falls back to a 1-second overlap split
/// to avoid cutting words at boundaries.
pub(crate) fn split_segment_at_silence(
    segment: &crate::audio::vad::SpeechSegment,
    max_samples: usize,
    mut checkpoint: impl FnMut() -> Result<()>,
) -> Result<Vec<crate::audio::vad::SpeechSegment>> {
    const SAMPLE_RATE: usize = 16000;
    // 100ms window for energy measurement (1600 samples at 16kHz)
    const ENERGY_WINDOW: usize = SAMPLE_RATE / 10;
    // Search +/-3 seconds around the target split point
    const SEARCH_RADIUS: usize = SAMPLE_RATE * 3;
    // RMS threshold below which we consider a window "silent"
    const SILENCE_RMS_THRESHOLD: f32 = 0.02;
    // Overlap to use when no silence boundary is found (1 second)
    const FALLBACK_OVERLAP: usize = SAMPLE_RATE;

    let total = segment.samples.len();
    if total <= max_samples {
        return Ok(vec![segment.clone()]);
    }

    let ms_per_sample = (segment.end_timestamp_ms - segment.start_timestamp_ms)
        / segment.samples.len() as f64;
    let mut result = Vec::new();
    let mut pos = 0usize;

    while pos < total {
        // A continuous speech turn can span the entire recording.
        checkpoint()?;
        let remaining = total - pos;
        if remaining <= max_samples {
            // Last chunk - take everything remaining
            let chunk_samples = segment.samples[pos..].to_vec();
            let chunk_start_ms = segment.start_timestamp_ms + (pos as f64 * ms_per_sample);
            let chunk_end_ms = segment.end_timestamp_ms;
            result.push(crate::audio::vad::SpeechSegment {
                samples: chunk_samples,
                start_timestamp_ms: chunk_start_ms,
                end_timestamp_ms: chunk_end_ms,
                confidence: segment.confidence,
            });
            break;
        }

        // Target split point
        let target = pos + max_samples;

        // Search window: [target - SEARCH_RADIUS, target + SEARCH_RADIUS]
        let search_start = target.saturating_sub(SEARCH_RADIUS).max(pos + SAMPLE_RATE);
        let search_end = (target + SEARCH_RADIUS).min(total.saturating_sub(ENERGY_WINDOW));

        // Find the lowest-energy 100ms window in the search range
        let mut best_split = target.min(total); // fallback: exact target
        let mut best_rms = f32::MAX;

        if search_start + ENERGY_WINDOW <= search_end {
            let mut idx = search_start;
            while idx + ENERGY_WINDOW <= search_end {
                let window = &segment.samples[idx..idx + ENERGY_WINDOW];
                let rms = (window.iter().map(|s| s * s).sum::<f32>() / ENERGY_WINDOW as f32).sqrt();
                if rms < best_rms {
                    best_rms = rms;
                    best_split = idx + ENERGY_WINDOW / 2; // split at center of quiet window
                }
                // Step by 10ms (160 samples) for efficiency
                idx += SAMPLE_RATE / 100;
            }
        }

        let split_at = best_split;
        if best_rms <= SILENCE_RMS_THRESHOLD {
            debug!(
                "Splitting at silence boundary: sample {} (RMS={:.4})",
                split_at, best_rms
            );
        } else {
            debug!(
                "No silence found near target (best RMS={:.4}), splitting with overlap at sample {}",
                best_rms, split_at
            );
        }

        // Determine the actual end of this chunk (with overlap if no silence)
        let chunk_end = if best_rms > SILENCE_RMS_THRESHOLD {
            (split_at + FALLBACK_OVERLAP).min(total)
        } else {
            split_at
        };

        let chunk_samples = segment.samples[pos..chunk_end].to_vec();
        let chunk_start_ms = segment.start_timestamp_ms + (pos as f64 * ms_per_sample);
        let chunk_end_ms = segment.start_timestamp_ms + (chunk_end as f64 * ms_per_sample);

        result.push(crate::audio::vad::SpeechSegment {
            samples: chunk_samples,
            start_timestamp_ms: chunk_start_ms,
            end_timestamp_ms: chunk_end_ms,
            confidence: segment.confidence,
        });

        // Advance position to where the current chunk actually ends
        // to avoid transcribing the overlap region twice
        pos = chunk_end;
    }

    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_engine_lifecycle_lock_serializes_acquirers() {
        let _test = super::super::retranscription::LIVE_TEST.lock().await;
        let guard = acquire_engine_lifecycle_lock().await;
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (acquired_tx, mut acquired_rx) = tokio::sync::oneshot::channel();
        let waiter = tokio::spawn(async {
            started_tx.send(()).unwrap();
            let _guard = acquire_engine_lifecycle_lock().await;
            acquired_tx.send(()).unwrap();
        });

        started_rx.await.unwrap();
        assert!(acquired_rx.try_recv().is_err());
        drop(guard);

        acquired_rx.await.unwrap();
        waiter.await.unwrap();
    }

    #[tokio::test]
    async fn stt_batch_waits_for_a_summary_without_blocking_live_start() {
        let _test = super::super::retranscription::LIVE_TEST.lock().await;
        let summary = BATCH_OR_LLM.read().await;
        let batch = acquire_stt_batch_lease();
        tokio::pin!(batch);
        tokio::select! {
            biased;
            _ = &mut batch => panic!("batch acquired during generation"),
            _ = std::future::ready(()) => {}
        }
        let live = tokio::time::timeout(std::time::Duration::from_secs(2), acquire_engine_lifecycle_lock())
            .await.expect("a waiting batch must not own the live engine lock");
        assert!(BATCH_OR_LLM.try_write().is_err());
        drop(live);
        drop(summary);
        let _batch = tokio::time::timeout(std::time::Duration::from_secs(2), batch)
            .await.expect("batch did not resume after generation");
        assert!(BATCH_OR_LLM.try_read().is_err());
    }

    #[tokio::test]
    async fn stt_batch_lease_blocks_model_cleanup_until_batch_finishes() {
        let _test = super::super::retranscription::LIVE_TEST.lock().await;
        let lease = acquire_stt_batch_lease().await;
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (acquired_tx, mut acquired_rx) = tokio::sync::oneshot::channel();
        let cleanup = tokio::spawn(async {
            started_tx.send(()).unwrap();
            let _guard = acquire_engine_lifecycle_lock().await;
            acquired_tx.send(()).unwrap();
        });

        started_rx.await.unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(25), &mut acquired_rx)
                .await
                .is_err()
        );
        drop(lease);

        tokio::time::timeout(std::time::Duration::from_secs(1), acquired_rx)
            .await
            .unwrap()
            .unwrap();
        cleanup.await.unwrap();
    }

    #[test]
    fn transcript_json_preserves_speaker_hint() {
        let dir = tempfile::tempdir().unwrap();
        let segments = vec![TranscriptSegment {
            id: "mic-row".to_string(),
            text: "Hello one two three".to_string(),
            timestamp: "2026-08-12T22:59:36Z".to_string(),
            audio_start_time: Some(14.97),
            audio_end_time: Some(18.88),
            duration: Some(3.91),
            speaker: Some("You".to_string()),
            capture_source: Some(crate::audio::capture_source::CaptureSource::Mic),
            speaker_edited: false,
            matched_person_id: None,
        }];

        write_transcripts_json(dir.path(), &segments).unwrap();
        let json: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(dir.path().join("transcripts.json")).unwrap(),
        )
        .unwrap();

        assert_eq!(json["segments"][0]["speaker"], "You");
        assert_eq!(json["segments"][0]["capture_source"], "mic");
        assert_eq!(json["segments"][0]["speaker_edited"], false);
    }
}
