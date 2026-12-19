//! Speaker diarization ("who spoke when") for recorded meetings.
//!
//! Pipeline (all on-device, ONNX Runtime via `ort`):
//!   1. Load the meeting WAV, downmix to mono and resample to 16 kHz.
//!   2. Slide a 10 s window over the audio and run pyannote `segmentation-3.0`,
//!      decoding its 7-class powerset output into per-frame activity for up to
//!      3 *local* speakers within that window.
//!   3. For every local speaker in every window, concatenate its active audio
//!      and extract a WeSpeaker ResNet34 embedding, projected through the VBx
//!      x-vector LDA transform and length-normalized.
//!   4. Cluster all embeddings (agglomerative, cosine) to obtain *global*
//!      speaker identities, then map each local region to its global speaker.
//!   5. Merge adjacent same-speaker regions into final segments.
//!
//! Models live install-locally in `<install>/data/models/diarization`.

mod attribution;
pub mod clustering;
pub mod download;
pub mod dsp;
pub mod models;
pub mod nemotron;
pub mod online;
pub mod live_nemotron;
pub mod voiceprint;
pub mod voice_profiles;

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

use models::{DiarizationModels, MAX_LOCAL_SPEAKERS};
use attribution::MeetingTimeline;
use crate::audio::capture_source::RecordingAudio;

/// 10 second analysis window (pyannote segmentation-3.0 was trained on 10 s).
const WINDOW_SECONDS: f32 = 10.0;
/// Minimum speech needed to attempt an embedding at all.
const MIN_EMBED_SECONDS: f32 = 0.5;
/// Minimum speech for a turn to be trusted to *define* a speaker cluster.
///
/// Turns shorter than this (typically speech clipped by a window edge) yield
/// noisy embeddings; letting them seed clusters causes speaker over-splitting.
/// They are still labeled — by nearest centroid — just not used to form clusters.
const MIN_CLUSTER_SECONDS: f32 = 1.5;
/// Gap below which two same-speaker segments are merged.
const MERGE_GAP_SECONDS: f32 = 0.5;
/// Default cosine-distance stop threshold for agglomerative clustering.
///
/// Calibrated against real recordings with confirmed speaker counts:
///
/// | recording        | truth | @0.60 |
/// |------------------|-------|-------|
/// | solo presenter   | 1     | 1 ✓   |
/// | team call        | 5     | 5 ✓   |
/// | panel            | 6     | 8     |
/// | interview        | 3     | 2     |
///
/// A single distance threshold cannot satisfy every recording — how far apart
/// two voices land depends on mic, codec and room. 0.60 is the best compromise
/// found, and critically it never invents speakers in single-speaker audio.
/// When the count is known, pass `num_speakers` to bypass the threshold: doing
/// so resolves all of the above exactly.
const DEFAULT_THRESHOLD: f32 = 0.60;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiarizationSegment {
    /// Seconds from the start of the recording.
    pub start: f32,
    pub end: f32,
    /// Anonymous speaker index (0-based) within this model run.
    pub speaker: usize,
    /// True when another speaker was simultaneously active (overlap).
    #[serde(default)]
    pub overlapped: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiarizationResult {
    pub segments: Vec<DiarizationSegment>,
    pub num_speakers: usize,
    /// Total audio duration in seconds.
    pub duration: f32,
    /// Cluster index identified as the local user, when known.
    #[serde(default)]
    pub user_speaker: Option<usize>,
}

/// Required model files for Pyannote pipeline.
const REQUIRED_FILES: [&str; 3] = [
    "segmentation-3.0-fp16.onnx",
    "wespeaker-resnet34-LM.onnx",
    "xvec_transform.npz",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiarizationConfig {
    pub engine: String, // "pyannote" or "nemotron"
    pub nemotron_max_speakers: usize,
    pub nemotron_threshold: f32,
    pub pyannote_threshold: f32,
}

impl Default for DiarizationConfig {
    fn default() -> Self {
        Self {
            engine: "pyannote".to_string(),
            nemotron_max_speakers: nemotron::DEFAULT_MAX_SPEAKERS,
            nemotron_threshold: nemotron::DEFAULT_NEMOTRON_THRESHOLD,
            pyannote_threshold: DEFAULT_THRESHOLD,
        }
    }
}

static CONFIG: std::sync::OnceLock<std::sync::RwLock<DiarizationConfig>> = std::sync::OnceLock::new();

fn get_config_lock() -> &'static std::sync::RwLock<DiarizationConfig> {
    CONFIG.get_or_init(|| {
        let path = crate::paths::install_data_root().join("diarization_config.json");
        let cfg = if path.exists() {
            std::fs::read_to_string(&path)
                .ok()
                .and_then(|content| serde_json::from_str::<DiarizationConfig>(&content).ok())
                .unwrap_or_default()
        } else {
            DiarizationConfig::default()
        };
        std::sync::RwLock::new(cfg)
    })
}

pub fn get_active_engine() -> String {
    get_config_lock()
        .read()
        .map(|c| c.engine.clone())
        .unwrap_or_else(|_| "pyannote".to_string())
}

pub fn get_diarization_config() -> DiarizationConfig {
    get_config_lock()
        .read()
        .map(|c| c.clone())
        .unwrap_or_default()
}

pub fn save_diarization_config(cfg: &DiarizationConfig) -> Result<()> {
    anyhow::ensure!(matches!(cfg.engine.as_str(), "pyannote" | "nemotron"), "Unknown diarization engine");
    anyhow::ensure!(cfg.nemotron_threshold.is_finite() && (0.1..=0.9).contains(&cfg.nemotron_threshold), "Invalid Nemotron threshold");
    anyhow::ensure!(cfg.pyannote_threshold.is_finite() && (0.1..=0.9).contains(&cfg.pyannote_threshold), "Invalid Pyannote threshold");
    let mut lock = get_config_lock().write().map_err(|_| anyhow!("Diarization settings lock poisoned"))?;
    let path = crate::paths::install_data_root().join("diarization_config.json");
    let json = serde_json::to_string_pretty(cfg)?;
    std::fs::write(path, json)?;
    *lock = cfg.clone();
    Ok(())
}

/// Directory of the models shipped inside the app bundle, resolved once at
/// startup from Tauri's resource directory.
static BUNDLED_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
static OPERATION_LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();

pub async fn operation_guard() -> tokio::sync::MutexGuard<'static, ()> {
    OPERATION_LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await
}

pub fn try_operation_guard() -> Result<tokio::sync::MutexGuard<'static, ()>, String> {
    OPERATION_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
        .try_lock().map_err(|_| "Wait for speaker identification to finish before uninstalling".into())
}

/// Record where the bundled diarization models live (called during setup).
pub fn set_bundled_dir(dir: PathBuf) {
    let _ = BUNDLED_DIR.set(dir);
}

/// True when every required model file exists in `dir`.
fn dir_has_models(dir: &Path) -> bool {
    REQUIRED_FILES.iter().all(|f| dir.join(f).exists())
}

/// Where the app's *writable* diarization model directory is — the target for
/// manual installs and downloads.
pub fn diarization_user_model_dir() -> PathBuf {
    crate::paths::models_dir().join("diarization")
}

/// Resolve the directory the models should actually be loaded from.
///
/// A user-supplied copy in the install-local data folder wins (so models can be
/// swapped or upgraded without rebuilding), otherwise the copy bundled with the
/// app is used. Falls back to the user directory so downloads have a target.
pub fn diarization_model_dir() -> PathBuf {
    let user_dir = diarization_user_model_dir();
    if dir_has_models(&user_dir) {
        return user_dir;
    }
    if let Some(bundled) = BUNDLED_DIR.get() {
        if dir_has_models(bundled) {
            return bundled.clone();
        }
    }
    user_dir
}

/// Whether Pyannote model files are present (bundled or user-supplied).
pub fn pyannote_models_available() -> bool {
    dir_has_models(&diarization_model_dir())
}

/// Whether Nemotron-3 model files are present.
pub fn nemotron_models_available() -> bool {
    let user_dir = diarization_user_model_dir();
    let model_file = user_dir.join(nemotron::NEMOTRON_MODEL_FILENAME);
    model_file.metadata().is_ok_and(|m| m.is_file() && m.len() == nemotron::NEMOTRON_EXPECTED_BYTES)
}

/// Whether models for the specified engine are present.
pub fn models_available_for_engine(engine: &str) -> bool {
    if engine.eq_ignore_ascii_case("nemotron") {
        nemotron_models_available()
    } else {
        pyannote_models_available()
    }
}

/// Whether models for the currently active engine are present.
pub fn models_available() -> bool {
    models_available_for_engine(&get_active_engine())
}

/// One local speaker's activity inside one window.
struct LocalTurn {
    /// Absolute (start, end) regions in seconds.
    regions: Vec<(f32, f32)>,
    /// Absolute regions that overlapped another speaker (subset of `regions`).
    overlapped_regions: Vec<(f32, f32)>,
    /// Concatenated active audio for embedding.
    audio: Vec<f32>,
    /// Total speech duration in seconds (audio.len() / sample_rate).
    speech_secs: f32,
}

/// Run the full diarization pipeline on a WAV file using the active engine.
pub fn diarize_file(
    wav_path: &std::path::Path,
    num_speakers: Option<usize>,
    threshold: Option<f32>,
) -> Result<DiarizationResult> {
    diarize_file_with_engine(wav_path, &get_active_engine(), num_speakers, threshold)
}

/// Run diarization using a specific engine ("pyannote" or "nemotron").
pub fn diarize_file_with_engine(
    wav_path: &std::path::Path,
    engine: &str,
    num_speakers: Option<usize>,
    threshold: Option<f32>,
) -> Result<DiarizationResult> {
    anyhow::ensure!(matches!(engine, "pyannote" | "nemotron"), "Unknown diarization engine");
    if engine == "nemotron" {
        if !nemotron_models_available() {
            return Err(anyhow!(
                "Nemotron-3 diarization model not found in {}. Expected nemotron3_diar_v3.onnx.",
                diarization_user_model_dir().display()
            ));
        }
        let config = get_diarization_config();
        let max_spks = 8;
        let thresh = threshold.unwrap_or(config.nemotron_threshold);
        let model_path = diarization_user_model_dir().join(nemotron::NEMOTRON_MODEL_FILENAME);
        let mut model = nemotron::NemotronDiarizationModel::new(&model_path, max_spks, thresh)?;

        let (samples, sr) = dsp::read_wav(wav_path)?;
        model.diarize(&samples, sr)
    } else {
        let model_dir = diarization_model_dir();
        if !pyannote_models_available() {
            return Err(anyhow!(
                "Pyannote diarization models not found in {}. Expected segmentation-3.0-fp16.onnx, \
                 wespeaker-resnet34-LM.onnx and xvec_transform.npz.",
                model_dir.display()
            ));
        }
        diarize_file_with_models(wav_path, &model_dir, num_speakers, threshold)
    }
}

/// Extract just the per-turn speaker embeddings for a recording.
///
/// Exposed for offline evaluation of embedding quality (see the diagnostic in
/// this module's tests) — the clustering step is skipped entirely.
pub fn embeddings_for_debug(wav_path: &Path, model_dir: &Path) -> Result<Vec<Vec<f32>>> {
    let (samples, sr) = dsp::read_wav(wav_path)?;
    let samples = if sr != dsp::SAMPLE_RATE {
        crate::audio::retranscription::speakers::resample(&samples, sr)?
    } else {
        samples
    };
    let mut models = DiarizationModels::load(model_dir)?;
    let turns = collect_turns(&mut models, &samples)?;
    let mut out = Vec::new();
    for turn in &turns {
        crate::audio::retranscription::speakers::checkpoint()?;
        if turn.speech_secs >= MIN_CLUSTER_SECONDS {
            if let Ok(e) = models.embed(&turn.audio) {
                out.push(e);
            }
        }
    }
    Ok(out)
}

/// Run the pipeline against an explicit model directory.
///
/// Kept separate from [`diarize_file`] so the pipeline can be exercised
/// headlessly (tests / offline evaluation) without a running Tauri app to
/// resolve bundled resource paths.
pub fn diarize_file_with_models(
    wav_path: &std::path::Path,
    model_dir: &Path,
    num_speakers: Option<usize>,
    threshold: Option<f32>,
) -> Result<DiarizationResult> {
    if !wav_path.exists() {
        return Err(anyhow!("Recording not found: {}", wav_path.display()));
    }
    if !dir_has_models(model_dir) {
        return Err(anyhow!(
            "Diarization models not found in {}",
            model_dir.display()
        ));
    }

    // 1. Load + resample to 16 kHz mono.
    let (samples, sr) = dsp::read_wav(wav_path)?;
    let samples = if sr != dsp::SAMPLE_RATE {
        log::info!("ðŸŽšï¸ Diarization: resampling {} Hz â†’ {} Hz", sr, dsp::SAMPLE_RATE);
        crate::audio::retranscription::speakers::resample(&samples, sr)?
    } else {
        samples
    };
    let total = samples.len();
    let duration = total as f32 / dsp::SAMPLE_RATE as f32;
    if total == 0 {
        return Ok(DiarizationResult {
            segments: Vec::new(),
            num_speakers: 0,
            duration: 0.0,
            user_speaker: None,
        });
    }
    log::info!("🧑‍🤝‍🧑 Diarization starting: {:.1}s of audio", duration);

    let mut models = DiarizationModels::load(model_dir)?;

    // 2. Slide windows, decode segmentation, collect local turns.
    let turns = collect_turns(&mut models, &samples)?;

    if turns.is_empty() {
        log::info!("🧑‍🤝‍🧑 Diarization: no speech detected");
        return Ok(DiarizationResult {
            segments: Vec::new(),
            num_speakers: 0,
            duration,
            user_speaker: None,
        });
    }

    // 3. Embed each local turn.
    let mut embeddings: Vec<Vec<f32>> = Vec::with_capacity(turns.len());
    let mut kept: Vec<usize> = Vec::with_capacity(turns.len());
    for (i, turn) in turns.iter().enumerate() {
        crate::audio::retranscription::speakers::checkpoint()?;
        match models.embed(&turn.audio) {
            Ok(e) => {
                embeddings.push(e);
                kept.push(i);
            }
            Err(e) => log::debug!("Skipping turn {} (embedding failed: {})", i, e),
        }
    }
    if embeddings.is_empty() {
        return Ok(DiarizationResult {
            segments: Vec::new(),
            num_speakers: 0,
            duration,
            user_speaker: None,
        });
    }
    log::info!("🧑‍🤝‍🧑 Diarization: {} turns embedded", embeddings.len());

    // 4. Cluster into global speakers.
    //
    // Only turns with enough speech are allowed to *define* clusters — short
    // fragments (usually speech clipped by a window edge) have noisy embeddings
    // and would otherwise spawn phantom speakers. Every remaining turn is then
    // attached to whichever cluster centroid it most resembles, so nothing
    // loses its label.
    let thresh = threshold.unwrap_or(DEFAULT_THRESHOLD);
    let strong: Vec<usize> = (0..embeddings.len())
        .filter(|&i| turns[kept[i]].speech_secs >= MIN_CLUSTER_SECONDS)
        .collect();

    let labels: Vec<usize> = if strong.len() >= 2 {
        log::info!(
            "🧑‍🤝‍🧑 Clustering on {} reliable turns ({} short turns assigned by similarity)",
            strong.len(),
            embeddings.len() - strong.len()
        );
        let strong_embeddings: Vec<Vec<f32>> =
            strong.iter().map(|&i| embeddings[i].clone()).collect();
        let strong_labels = clustering::agglomerative(&strong_embeddings, num_speakers, thresh)?;

        let k = strong_labels.iter().copied().max().map(|m| m + 1).unwrap_or(0);
        let dim = embeddings[0].len();

        // Cluster centroids (mean of members, re-normalized).
        let mut centroids = vec![vec![0f32; dim]; k];
        let mut counts = vec![0f32; k];
        for (pos, &i) in strong.iter().enumerate() {
            let c = strong_labels[pos];
            counts[c] += 1.0;
            for d in 0..dim {
                centroids[c][d] += embeddings[i][d];
            }
        }
        for c in 0..k {
            if counts[c] > 0.0 {
                for d in 0..dim {
                    centroids[c][d] /= counts[c];
                }
                let norm = centroids[c].iter().map(|v| v * v).sum::<f32>().sqrt();
                if norm > 1e-8 {
                    for d in 0..dim {
                        centroids[c][d] /= norm;
                    }
                }
            }
        }

        let mut labels = vec![0usize; embeddings.len()];
        for (pos, &i) in strong.iter().enumerate() {
            labels[i] = strong_labels[pos];
        }
        let strong_set: std::collections::HashSet<usize> = strong.iter().copied().collect();
        for i in 0..embeddings.len() {
            if i % 32 == 0 {
                crate::audio::retranscription::speakers::checkpoint()?;
            }
            if strong_set.contains(&i) {
                continue;
            }
            // Nearest centroid by cosine similarity.
            let mut best = 0usize;
            let mut best_sim = f32::NEG_INFINITY;
            for c in 0..k {
                let sim: f32 = (0..dim).map(|d| embeddings[i][d] * centroids[c][d]).sum();
                if sim > best_sim {
                    best_sim = sim;
                    best = c;
                }
            }
            labels[i] = best;
        }
        labels
    } else {
        // Too little reliable speech to be selective — cluster everything.
        clustering::agglomerative(&embeddings, num_speakers, thresh)?
    };

    let num_found = labels.iter().copied().max().map(|m| m + 1).unwrap_or(0);

    // 5. Expand to segments, sort, merge adjacent same-speaker runs.
    // Overlapped regions keep the primary speaker but are flagged.
    let mut segments: Vec<DiarizationSegment> = Vec::new();
    for (k, &turn_idx) in kept.iter().enumerate() {
        let speaker = labels[k];
        let turn = &turns[turn_idx];
        for &(s, e) in &turn.regions {
            let overlapped = turn
                .overlapped_regions
                .iter()
                .any(|&(os, oe)| os < e && oe > s);
            segments.push(DiarizationSegment {
                start: s,
                end: e,
                speaker,
                overlapped,
            });
        }
    }
    segments.sort_by(|a, b| a.start.partial_cmp(&b.start).unwrap_or(std::cmp::Ordering::Equal));

    let mut merged: Vec<DiarizationSegment> = Vec::with_capacity(segments.len());
    for seg in segments {
        if let Some(last) = merged.last_mut() {
            if last.speaker == seg.speaker
                && last.overlapped == seg.overlapped
                && seg.start - last.end <= MERGE_GAP_SECONDS
            {
                if seg.end > last.end {
                    last.end = seg.end;
                }
                continue;
            }
        }
        merged.push(seg);
    }

    // Voiceprint match when available (mixed-file path).
    let user_speaker = {
        let k = num_found;
        if k == 0 {
            None
        } else {
            let dim = embeddings[0].len();
            let mut cents = vec![vec![0f32; dim]; k];
            let mut counts = vec![0f32; k];
            for (i, &lab) in labels.iter().enumerate() {
                if lab >= k {
                    continue;
                }
                counts[lab] += 1.0;
                for d in 0..dim {
                    cents[lab][d] += embeddings[i][d];
                }
            }
            for c in 0..k {
                if counts[c] > 0.0 {
                    for d in 0..dim {
                        cents[c][d] /= counts[c];
                    }
                    let n = cents[c].iter().map(|v| v * v).sum::<f32>().sqrt().max(1e-8);
                    for d in 0..dim {
                        cents[c][d] /= n;
                    }
                }
            }
            voiceprint::match_cluster(&cents)
        }
    };

    log::info!(
        "✅ Diarization complete: {} speakers, {} segments over {:.1}s (user={:?})",
        num_found,
        merged.len(),
        duration,
        user_speaker
    );

    Ok(DiarizationResult {
        segments: merged,
        num_speakers: num_found,
        duration,
        user_speaker,
    })
}

// ============================================================================
// Tauri commands
// ============================================================================

/// Are the diarization models installed?
#[tauri::command]
pub async fn diarization_models_available() -> Result<bool, String> {
    Ok(models_available())
}

/// The writable folder where a user can drop their own models to override the
/// bundled ones (also the download target).
#[tauri::command]
pub async fn diarization_model_directory() -> Result<String, String> {
    Ok(diarization_user_model_dir().to_string_lossy().to_string())
}

/// Status report of the diarization subsystem.
#[derive(Debug, Clone, Serialize)]
pub struct DiarizationEngineStatus {
    pub active_engine: String,
    pub pyannote_available: bool,
    pub nemotron_available: bool,
    pub current_available: bool,
    pub model_dir: String,
    pub nemotron_max_speakers: usize,
    pub nemotron_threshold: f32,
    pub pyannote_threshold: f32,
    pub nemotron_download_size: u64,
    pub pyannote_download_size: u64,
}

#[tauri::command]
pub async fn get_diarization_engine() -> Result<String, String> {
    Ok(get_active_engine())
}

#[tauri::command]
pub async fn set_diarization_engine(engine: String) -> Result<(), String> {
    let mut cfg = get_diarization_config();
    cfg.engine = engine.to_lowercase();
    save_diarization_config(&cfg).map_err(|e| e.to_string())?;
    log::info!("🔄 Switched diarization engine to {}", cfg.engine);
    Ok(())
}

#[tauri::command]
pub async fn diarization_get_status() -> Result<DiarizationEngineStatus, String> {
    let cfg = get_diarization_config();
    let py_avail = pyannote_models_available();
    let nemo_avail = nemotron_models_available();
    let current_avail = if cfg.engine.eq_ignore_ascii_case("nemotron") {
        nemo_avail
    } else {
        py_avail
    };

    Ok(DiarizationEngineStatus {
        active_engine: cfg.engine,
        pyannote_available: py_avail,
        nemotron_available: nemo_avail,
        current_available: current_avail,
        model_dir: diarization_user_model_dir().to_string_lossy().to_string(),
        nemotron_max_speakers: cfg.nemotron_max_speakers,
        nemotron_threshold: cfg.nemotron_threshold,
        pyannote_threshold: cfg.pyannote_threshold,
        nemotron_download_size: download::nemotron_download_bytes(),
        pyannote_download_size: download::total_download_bytes(),
    })
}

#[tauri::command]
pub async fn set_diarization_config(
    engine: String,
    nemotron_max_speakers: Option<usize>,
    nemotron_threshold: Option<f32>,
    pyannote_threshold: Option<f32>,
) -> Result<(), String> {
    let mut cfg = get_diarization_config();
    cfg.engine = engine.to_lowercase();
    if let Some(m) = nemotron_max_speakers {
        if !(1..=8).contains(&m) { return Err("Invalid speaker capacity".into()); }
    }
    cfg.nemotron_max_speakers = 8;
    if let Some(t) = nemotron_threshold {
        cfg.nemotron_threshold = t;
    }
    if let Some(t) = pyannote_threshold {
        cfg.pyannote_threshold = t;
    }
    save_diarization_config(&cfg).map_err(|e| e.to_string())?;
    log::info!("💾 Saved diarization config: {:?}", cfg);
    Ok(())
}

#[tauri::command]
pub async fn open_diarization_model_directory() -> Result<(), String> {
    let dir = diarization_user_model_dir();
    let _ = std::fs::create_dir_all(&dir);
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Total size of the diarization model download, in bytes.
#[tauri::command]
pub async fn diarization_download_size() -> Result<u64, String> {
    let engine = get_active_engine();
    if engine.eq_ignore_ascii_case("nemotron") {
        Ok(download::nemotron_download_bytes())
    } else {
        Ok(download::total_download_bytes())
    }
}

/// Download the diarization models.
/// Progress is emitted as `diarization-download-progress` events.
#[tauri::command]
pub async fn download_diarization_models<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    engine: Option<String>,
) -> Result<(), String> {
    let target = engine.unwrap_or_else(get_active_engine);
    let _optional_guard = if target == "nemotron" { Some(crate::optional_models::operation("nemotron")?) } else { None };
    if !matches!(target.as_str(), "pyannote" | "nemotron") { return Err("Unknown diarization engine".into()); }
    static DOWNLOAD_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _download_guard = DOWNLOAD_LOCK.try_lock().map_err(|_| "A diarization download is already running".to_string())?;
    download::download_models_for_engine(&app, &target).await.map_err(|e| {
        log::error!("Diarization model download failed: {}", e);
        e.to_string()
    })?;
    // Finish the opt-in download in the native task. A WebView reload during
    // setup must not discard the preference save along with its JS callback.
    if target == "nemotron" {
        set_diarization_engine(target).await.map_err(|e| {
            format!("Model downloaded, but could not enable it: {e}")
        })?;
        use tauri::Emitter;
        let _ = app.emit("diarization-engine-changed", "nemotron");
    }
    Ok(())
}

/// Rename every transcript segment belonging to one speaker in a meeting.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingSpeakerRenameResult {
    pub speaker: String,
    pub count: u64,
    pub removed_name: bool,
}

#[tauri::command]
pub async fn rename_meeting_speaker(
    state: tauri::State<'_, crate::state::AppState>,
    meeting_id: String,
    from: String,
    to: String,
) -> Result<MeetingSpeakerRenameResult, String> {
    let _operation_guard = operation_guard().await;

    let outcome = crate::database::repositories::person::PeopleRepository::rename_meeting_speaker(
        state.db_manager.pool(),
        &meeting_id,
        &from,
        &to,
    )
    .await
    .map_err(|e| format!("Failed to rename speaker: {}", e))?;
    log::info!(
        "🧑‍🤝‍🧑 Renamed speaker '{}' → '{}' across {} segments of meeting {}",
        from, outcome.speaker, outcome.count, meeting_id
    );
    Ok(MeetingSpeakerRenameResult {
        speaker: outcome.speaker,
        count: outcome.count,
        removed_name: outcome.removed_name,
    })
}

/// Move a single transcript line to another speaker. The rest of that label stays put.
#[tauri::command]
pub async fn reassign_transcript_speaker(
    state: tauri::State<'_, crate::state::AppState>,
    meeting_id: String,
    transcript_id: String,
    to: String,
    from: Option<String>,
) -> Result<MeetingSpeakerRenameResult, String> {
    let _operation_guard = operation_guard().await;
    let outcome = crate::database::repositories::person::PeopleRepository::reassign_transcript_speaker_component(
        state.db_manager.pool(),
        &meeting_id,
        &transcript_id,
        from.as_deref(),
        &to,
    )
    .await
    .map_err(|e| format!("Failed to move this line: {}", e))?;
    Ok(MeetingSpeakerRenameResult {
        speaker: outcome.speaker,
        count: outcome.count,
        removed_name: outcome.removed_name,
    })
}

/// Run diarization on a recording and return speaker-labeled time segments.
#[tauri::command]
pub async fn diarize_recording(
    audio_path: String,
    num_speakers: Option<usize>,
    threshold: Option<f32>,
    engine: Option<String>,
) -> Result<DiarizationResult, String> {
    let path = PathBuf::from(&audio_path);
    let selected_engine = engine.unwrap_or_else(get_active_engine);
    if !matches!(selected_engine.as_str(), "pyannote" | "nemotron") { return Err("Unknown diarization engine".into()); }
    // Model inference is CPU-heavy; keep it off the async runtime's core threads.
    tokio::task::spawn_blocking(move || diarize_file_with_engine(&path, &selected_engine, num_speakers, threshold))
        .await
        .map_err(|e| format!("Diarization task failed: {}", e))?
        .map_err(|e| {
            log::error!("Diarization failed: {}", e);
            e.to_string()
        })
}

#[derive(Debug, Clone, Serialize)]
pub struct MeetingDiarizationResult {
    pub num_speakers: usize,
    /// Number of transcript segments that received a speaker label.
    pub labeled: usize,
    /// (transcript_id, speaker_label) pairs, e.g. ("transcript-â€¦", "Speaker 1").
    pub assignments: Vec<(String, String)>,
}

/// Decode any supported audio container to a temporary 16 kHz mono WAV using
/// the bundled ffmpeg. Returns the original path unchanged if it's already WAV.
fn ensure_wav(path: &Path) -> Result<(PathBuf, Option<tempfile::TempPath>)> {
    if path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("wav"))
        .unwrap_or(false)
    {
        return Ok((path.to_path_buf(), None));
    }

    let wav = crate::audio::decoder::ffmpeg_wav(
        path, true, true, crate::audio::retranscription::speakers::checkpoint,
    )?;
    Ok((wav.to_path_buf(), Some(wav)))
}

fn with_wav<T>(source: &Path, run: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
    let (wav, _temporary) = ensure_wav(source)?;
    run(&wav)
}

struct MeetingInference {
    timeline: MeetingTimeline,
    profiles: std::collections::HashMap<usize, voice_profiles::MatchedProfile>,
    mic_embeddings: Option<Vec<Vec<f32>>>,
}

/// Called on a blocking worker, before taking a database snapshot. An
/// optional pass can discard the result without enrolling or writing labels.
fn infer_recording(
    recording: &RecordingAudio,
    engine: &str,
    num_speakers: Option<usize>,
    threshold: Option<f32>,
) -> Result<MeetingInference> {
    let (mic, system) = match recording {
        RecordingAudio::Mixed(source) => {
            let result = with_wav(source, |wav| {
                diarize_file_with_engine(wav, engine, num_speakers, threshold)
            })?;
            return Ok(MeetingInference {
                timeline: MeetingTimeline::mixed(result),
                profiles: Default::default(),
                mic_embeddings: None,
            });
        }
        RecordingAudio::Separate { mic, system, .. } => (mic, system),
    };

    with_wav(mic, |mic_wav| {
        with_wav(system, |system_wav| {
            let (mic, system, mic_embeddings) = match engine {
                "nemotron" => {
                    let config = get_diarization_config();
                    let path = diarization_user_model_dir().join(nemotron::NEMOTRON_MODEL_FILENAME);
                    let mut model = nemotron::NemotronDiarizationModel::new(
                        &path,
                        config.nemotron_max_speakers,
                        threshold.unwrap_or(config.nemotron_threshold),
                    )?;
                    let mic = {
                        let (samples, rate) = dsp::read_wav(mic_wav)?;
                        model.diarize(&samples, rate)?
                    };
                    // Both model runs can number their first voice zero.
                    model.reset_streaming_state();
                    let (samples, rate) = dsp::read_wav(system_wav)?;
                    (mic, model.diarize(&samples, rate)?, None)
                }
                "pyannote" => {
                    let dir = diarization_model_dir();
                    let mic = diarize_file_with_models(mic_wav, &dir, Some(1), threshold)?;
                    let system = if num_speakers == Some(1) {
                        DiarizationResult {
                            segments: Vec::new(),
                            num_speakers: 0,
                            duration: mic.duration,
                            user_speaker: None,
                        }
                    } else {
                        let remote_count = num_speakers.map(|k| k.saturating_sub(1).max(1));
                        diarize_file_with_models(system_wav, &dir, remote_count, threshold)?
                    };
                    let enrollment = match embeddings_for_debug(mic_wav, &dir) {
                        Ok(embeddings) if embeddings.len() >= 3 => {
                            let labels = clustering::agglomerative(&embeddings, None, DEFAULT_THRESHOLD)?;
                            let one_voice = labels.len() == embeddings.len()
                                && labels.windows(2).all(|p| p[0] == p[1]);
                            one_voice.then_some(embeddings)
                        }
                        Ok(_) => None,
                        Err(error) => {
                            log::warn!("Skipping microphone voiceprint enrollment: {error}");
                            None
                        }
                    };
                    crate::audio::retranscription::speakers::checkpoint()?;
                    (mic, system, enrollment)
                }
                _ => return Err(anyhow!("Unknown diarization engine")),
            };
            let profiles = if system.segments.is_empty() {
                Default::default()
            } else {
                voice_profiles::match_offline_speakers(system_wav, &system.segments)
                    .unwrap_or_else(|error| {
                        log::warn!("Named voice matching unavailable for offline diarization: {error}");
                        Default::default()
                    })
            };
            crate::audio::retranscription::speakers::checkpoint()?;
            Ok(MeetingInference {
                timeline: MeetingTimeline::separate(mic, system),
                profiles,
                mic_embeddings,
            })
        })
    })
}

/// Diarize a meeting's recording and assign "Speaker N" labels to its transcript segments.
#[tauri::command]
pub async fn diarize_meeting(
    state: tauri::State<'_, crate::state::AppState>,
    meeting_id: String,
    audio_path: Option<String>,
    num_speakers: Option<usize>,
    threshold: Option<f32>,
    engine: Option<String>,
) -> Result<MeetingDiarizationResult, String> {
    rerun_meeting(state.db_manager.pool(), meeting_id, audio_path, num_speakers, threshold, engine, None).await
}

/// One assignment and persistence path for manual reruns and queued post-call
/// work. A queued pass releases the speaker lock when parked, then verifies
/// the transcript again before entering the same publication path.
pub(crate) async fn rerun_meeting(
    pool: &sqlx::SqlitePool,
    meeting_id: String,
    audio_path: Option<String>,
    num_speakers: Option<usize>,
    threshold: Option<f32>,
    engine: Option<String>,
    pass: Option<crate::audio::retranscription::speakers::Pass<'_>>,
) -> Result<MeetingDiarizationResult, String> {
    let _operation_guard = if pass.is_none() { Some(operation_guard().await) } else { None };
    let selected_engine = engine.unwrap_or_else(get_active_engine);
    if !matches!(selected_engine.as_str(), "pyannote" | "nemotron") { return Err("Unknown diarization engine".into()); }
    // Counts saved by older UI versions must not silently switch the engine.
    let num_speakers = if selected_engine == "nemotron" { None } else { num_speakers };

    let folder_path: Option<String> = sqlx::query_scalar("SELECT folder_path FROM meetings WHERE id = ?")
        .bind(&meeting_id)
        .fetch_optional(pool)
        .await
        .map_err(|e| format!("Failed to read meeting: {e}"))?
        .ok_or_else(|| "Meeting no longer exists".to_string())?;

    let folder = folder_path.clone();
    let job = pass.as_ref().map(|pass| pass.job_id());
    let MeetingInference { timeline, profiles, mic_embeddings } = tokio::task::spawn_blocking(move || {
        crate::audio::retranscription::speakers::run(job, || {
            let recording = RecordingAudio::resolve(folder.as_deref(), audio_path.as_deref().map(Path::new))?;
            infer_recording(&recording, &selected_engine, num_speakers, threshold)
        })
    })
    .await
    .map_err(|e| format!("Diarization task failed: {}", e))?
    .map_err(|e| e.to_string())?;

    let speaker_count = timeline.num_speakers;
    if let Some(pass) = &pass {
        pass.checkpoint().await?;
    }
    // Keep publication serialized with deletion through the post-commit
    // mirrors. The queued pass verifies the current transcript in this writer.
    let (_queued_publication, _manual_publication, mut tx) = match &pass {
        Some(pass) => {
            let (guards, tx) = pass.publish(pool).await?;
            (Some(guards), None, tx)
        }
        None => {
            let guard = crate::audio::retranscription::PUBLICATION.lock().await;
            let tx = pool.begin_with("BEGIN IMMEDIATE").await.map_err(|e| e.to_string())?;
            (None, Some(guard), tx)
        }
    };
    let assignments = attribution::apply_labels_in_transaction(
        &mut tx, &meeting_id, timeline, profiles, num_speakers == Some(1),
    ).await.map_err(|e| format!("Failed to save speaker labels: {e}"))?;
    tx.commit().await.map_err(|e| format!("Failed to commit speaker labels: {e}"))?;

    // Side effects outside SQLite follow a successful label commit only.
    if let Some(embeddings) = mic_embeddings {
        let id = meeting_id.clone();
        if let Err(error) = tokio::task::spawn_blocking(move || {
            if let Err(error) = voiceprint::update_from_embeddings(&embeddings, &id) {
                log::warn!("Could not update user voiceprint: {error}");
            }
        }).await {
            log::warn!("Voiceprint task failed: {error}");
        }
    }
    if let Some(ref folder) = folder_path {
        let p = PathBuf::from(folder);
        if p.is_dir() {
            if let Err(error) = attribution::mirror_transcripts(pool, &meeting_id, &p).await {
                log::warn!("Could not mirror saved speaker labels into transcripts.json: {error}");
                if let Some(pass) = &pass {
                    pass.warning(format!("Speaker labels saved, but the transcript file could not be updated: {error}"));
                }
            }
        }
    }
    log::info!(
        "Meeting {} diarized: {} speakers, {} segments labeled",
        meeting_id,
        speaker_count,
        assignments.len()
    );

    Ok(MeetingDiarizationResult {
        num_speakers: speaker_count,
        labeled: assignments.len(),
        assignments,
    })
}

/// Slide the analysis window over samples, decode segmentation and
/// collect one [LocalTurn] per local speaker per window.
fn collect_turns(models: &mut DiarizationModels, samples: &[f32]) -> Result<Vec<LocalTurn>> {
    let total = samples.len();
    let duration = total as f32 / dsp::SAMPLE_RATE as f32;
    let window_len = (WINDOW_SECONDS * dsp::SAMPLE_RATE as f32) as usize;
    let mut turns: Vec<LocalTurn> = Vec::new();
    let mut win_start = 0usize;

    while win_start < total {
        let win_end = (win_start + window_len).min(total);
        let mut window: Vec<f32> = samples[win_start..win_end].to_vec();
        // Pad the final (short) window so the model always sees 10 s.
        if window.len() < window_len {
            window.resize(window_len, 0.0);
        }

        let activity = models.segment_window(&window)?;
        let frames = activity.len();
        if frames == 0 {
            win_start += window_len;
            continue;
        }
        // Frame duration derived from the model's own output resolution.
        let frame_secs = WINDOW_SECONDS / frames as f32;
        let samples_per_frame = (frame_secs * dsp::SAMPLE_RATE as f32) as usize;
        let win_start_secs = win_start as f32 / dsp::SAMPLE_RATE as f32;

        for spk in 0..MAX_LOCAL_SPEAKERS {
            // Contiguous runs of frames where this local speaker is active.
            let mut regions: Vec<(f32, f32)> = Vec::new();
            let mut overlapped_regions: Vec<(f32, f32)> = Vec::new();
            let mut audio: Vec<f32> = Vec::new();
            let mut run_start: Option<usize> = None;

            for f in 0..=frames {
                let active = f < frames && activity[f][spk];
                if active && run_start.is_none() {
                    run_start = Some(f);
                } else if !active {
                    if let Some(rs) = run_start.take() {
                        let s_secs = win_start_secs + rs as f32 * frame_secs;
                        let e_secs = win_start_secs + f as f32 * frame_secs;
                        // Clamp to real audio (the padded tail isn't real).
                        let e_secs = e_secs.min(duration);
                        if e_secs > s_secs {
                            regions.push((s_secs, e_secs));
                            // Keep overlap timing for multi-speaker transcript labels,
                            // but continue excluding it from speaker embeddings.
                            let mut overlap_start: Option<usize> = None;
                            for fi in rs..=f {
                                let overlapping = fi < f
                                    && activity[fi].iter().filter(|&&a| a).count() > 1;
                                if overlapping && overlap_start.is_none() {
                                    overlap_start = Some(fi);
                                } else if !overlapping {
                                    if let Some(os) = overlap_start.take() {
                                        let overlap_s = win_start_secs + os as f32 * frame_secs;
                                        let overlap_e = (win_start_secs + fi as f32 * frame_secs)
                                            .min(duration);
                                        if overlap_e > overlap_s {
                                            overlapped_regions.push((overlap_s, overlap_e));
                                        }
                                    }
                                }
                            }
                            // Gather samples for the embedding — but ONLY from
                            // frames where this speaker is the sole active one.
                            // Overlapped speech is assigned to every speaker
                            // talking, so including it would blend two voices
                            // into both embeddings and blur them together.
                            for fi in rs..f {
                                let exclusive =
                                    activity[fi].iter().filter(|&&a| a).count() == 1;
                                if !exclusive {
                                    continue;
                                }
                                let a = win_start + fi * samples_per_frame;
                                let b = (a + samples_per_frame).min(total);
                                if b > a && a < total {
                                    audio.extend_from_slice(&samples[a..b]);
                                }
                            }
                        }
                    }
                }
            }

            let speech_secs = audio.len() as f32 / dsp::SAMPLE_RATE as f32;
            if !regions.is_empty() && speech_secs >= MIN_EMBED_SECONDS {
                turns.push(LocalTurn {
                    regions,
                    overlapped_regions,
                    audio,
                    speech_secs,
                });
            }
        }

        win_start += window_len;
    }
    Ok(turns)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Headless evaluation of the diarization pipeline against a real
    /// recording. Skipped unless both env vars are set, e.g.:
    ///
    /// ```text
    /// DIARIZE_WAV=...\sample.wav DIARIZE_MODELS=...\resources\diarization \
    ///   cargo test --release --features cuda diarize_sample -- --nocapture
    /// ```
    #[test]
    fn diarize_sample() {
        let (wav, models) = match (
            std::env::var("DIARIZE_WAV"),
            std::env::var("DIARIZE_MODELS"),
        ) {
            (Ok(w), Ok(m)) => (w, m),
            _ => {
                eprintln!("skipping: set DIARIZE_WAV and DIARIZE_MODELS");
                return;
            }
        };
        // Optional diagnostic: dump the pairwise cosine-distance distribution
        // of the speaker embeddings. Well-separated embeddings should be
        // clearly bimodal (same-speaker pairs low, different-speaker high).
        if std::env::var("DIARIZE_DIAG").is_ok() {
            let embs = embeddings_for_debug(
                std::path::Path::new(&wav),
                std::path::Path::new(&models),
            )
            .expect("embedding extraction failed");
            println!("\n=== EMBEDDING DIAGNOSTIC ===");
            println!("turns embedded : {}", embs.len());
            if embs.len() >= 2 {
                let mut d: Vec<f32> = Vec::new();
                for i in 0..embs.len() {
                    for j in (i + 1)..embs.len() {
                        let dot: f32 = embs[i].iter().zip(&embs[j]).map(|(a, b)| a * b).sum();
                        d.push(1.0 - dot);
                    }
                }
                d.sort_by(|a, b| a.partial_cmp(b).unwrap());
                let pct = |p: f32| d[((d.len() as f32 - 1.0) * p) as usize];
                println!("pairwise cosine distance over {} pairs:", d.len());
                println!("  min {:.3}  p10 {:.3}  p25 {:.3}  median {:.3}", d[0], pct(0.10), pct(0.25), pct(0.50));
                println!("  p75 {:.3}  p90 {:.3}  max {:.3}", pct(0.75), pct(0.90), d[d.len() - 1]);
                println!("  spread (p90-p10) = {:.3}", pct(0.90) - pct(0.10));
                let mut hist = [0usize; 10];
                for &v in &d { let b = ((v.max(0.0).min(0.999)) * 10.0) as usize; hist[b] += 1; }
                for (b, n) in hist.iter().enumerate() {
                    let bar = "#".repeat(((*n as f32 / d.len() as f32) * 60.0).round() as usize);
                    println!("  {:.1}-{:.1} |{} {}", b as f32 / 10.0, (b + 1) as f32 / 10.0, bar, n);
                }
            }
            println!("=== END DIAGNOSTIC ===\n");
            return;
        }
        // Optional sweep: DIARIZE_SWEEP="0.65,0.70,0.75" runs each threshold
        // in one process so the build cost is paid once.
        if let Ok(sweep) = std::env::var("DIARIZE_SWEEP") {
            println!("\n=== THRESHOLD SWEEP: {} ===", wav);
            for t in sweep.split(',') {
                let t: f32 = match t.trim().parse() { Ok(v) => v, Err(_) => continue };
                let r = diarize_file_with_models(
                    std::path::Path::new(&wav),
                    std::path::Path::new(&models),
                    None,
                    Some(t),
                ).expect("diarization failed");
                let mut talk = std::collections::BTreeMap::<usize, f32>::new();
                for s in &r.segments { *talk.entry(s.speaker).or_insert(0.0) += s.end - s.start; }
                let mut dist: Vec<String> = talk.values()
                    .map(|v| format!("{:.0}%", (v / r.duration) * 100.0)).collect();
                dist.sort_by(|a, b| b.len().cmp(&a.len()));
                println!(
                    "  thr {:.2} -> {} speakers, {} segments   [{}]",
                    t, r.num_speakers, r.segments.len(), dist.join(" ")
                );
            }
            println!("=== END SWEEP ===\n");
            return;
        }
        let threshold = std::env::var("DIARIZE_THRESHOLD")
            .ok()
            .and_then(|v| v.parse::<f32>().ok());
        let num_speakers = std::env::var("DIARIZE_SPEAKERS")
            .ok()
            .and_then(|v| v.parse::<usize>().ok());

        let started = std::time::Instant::now();
        let result = diarize_file_with_models(
            std::path::Path::new(&wav),
            std::path::Path::new(&models),
            num_speakers,
            threshold,
        )
        .expect("diarization failed");

        println!("\n=== DIARIZATION RESULT ===");
        println!("audio duration : {:.1}s", result.duration);
        println!("wall time      : {:.1}s", started.elapsed().as_secs_f32());
        println!("threshold      : {:?}", threshold);
        println!("speakers found : {}", result.num_speakers);
        println!("segments       : {}", result.segments.len());
        println!("--------------------------");
        let mut talk = std::collections::BTreeMap::<usize, f32>::new();
        for s in &result.segments {
            *talk.entry(s.speaker).or_insert(0.0) += s.end - s.start;
            println!(
                "{:>7.2} -> {:>7.2}  ({:>5.2}s)  Speaker {}",
                s.start,
                s.end,
                s.end - s.start,
                s.speaker + 1
            );
        }
        println!("--------------------------");
        for (spk, secs) in &talk {
            println!(
                "Speaker {} total: {:.1}s ({:.0}% of audio)",
                spk + 1,
                secs,
                (secs / result.duration) * 100.0
            );
        }
        println!("==========================\n");
    }
}
