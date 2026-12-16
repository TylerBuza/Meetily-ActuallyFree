use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use anyhow::{Result, anyhow};
use log::{info, warn};
use sha2::{Digest, Sha256};
use tokio::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};
use super::encode::encode_single_audio;
use super::recording_state::AudioChunk;
use serde::{Serialize, Deserialize};

use super::ffmpeg::find_ffmpeg_path;

fn ffconcat_file_line(path: &Path) -> String {
    let escaped = path.to_string_lossy().replace('\'', "'\\''");
    format!("file '{}'\n", escaped)
}

fn stage_checkpoint(destination: &Path, encode: impl FnOnce(&PathBuf) -> Result<()>) -> Result<()> {
    // FFmpeg expects a nonexistent path. A failed encode must neither look
    // recoverable nor block the next flush of the same buffered samples.
    let pending = destination.with_file_name(format!(".{}.encoding", uuid::Uuid::new_v4()));
    let staged = tempfile::TempPath::try_from_path(pending.clone())?;
    encode(&pending)?;
    let file = std::fs::OpenOptions::new().write(true).open(&pending)?;
    if file.metadata()?.len() == 0 {
        return Err(anyhow!("Empty audio checkpoint for {}", destination.display()));
    }
    file.sync_all()?;
    drop(file);
    staged.persist_noclobber(destination)
        .map_err(|e| anyhow!("Failed to publish {}: {e}", destination.display()))?;
    Ok(())
}

/// Audio data for one track
#[derive(Clone)]
struct AudioData {
    data: Vec<f32>,
}

/// Incremental audio saver that writes checkpoints every 30 seconds
/// to minimize memory usage and enable crash recovery.
///
/// `track` selects the output basename (`audio`, `mic`, `system`) so a meeting
/// can keep separate source tracks for offline diarization plus a mixed file
/// for playback.
pub struct IncrementalAudioSaver {
    checkpoint_buffer: Vec<AudioData>,
    checkpoint_interval_samples: usize,  // 30s at 48kHz = 1,440,000 samples
    checkpoint_count: u32,
    checkpoints_dir: PathBuf,
    meeting_folder: PathBuf,
    sample_rate: u32,
    /// Basename without extension: "audio" | "mic" | "system"
    track: String,
}

impl IncrementalAudioSaver {
    /// Create a new incremental saver for the mixed playback track (`audio.mp4`).
    pub fn new(meeting_folder: PathBuf, sample_rate: u32) -> Result<Self> {
        Self::new_track(meeting_folder, sample_rate, "audio")
    }

    /// Create a saver for a named track (`audio`, `mic`, or `system`).
    pub fn new_track(meeting_folder: PathBuf, sample_rate: u32, track: &str) -> Result<Self> {
        let track = track.trim().to_ascii_lowercase();
        if track.is_empty() {
            return Err(anyhow!("track name must not be empty"));
        }
        let checkpoints_dir = meeting_folder.join(".checkpoints").join(&track);

        std::fs::create_dir_all(&checkpoints_dir).map_err(|e| {
            anyhow!(
                "Failed to create checkpoints dir {}: {}",
                checkpoints_dir.display(),
                e
            )
        })?;

        Ok(Self {
            checkpoint_buffer: Vec::new(),
            checkpoint_interval_samples: sample_rate as usize * 30, // 30 seconds
            checkpoint_count: 0,
            checkpoints_dir,
            meeting_folder,
            sample_rate,
            track,
        })
    }

    /// Add an audio chunk to the buffer
    /// Automatically saves a checkpoint when buffer reaches 30 seconds
    pub fn add_chunk(&mut self, chunk: AudioChunk) -> Result<()> {
        let audio_data = AudioData {
            data: chunk.data,
            // sample_rate: chunk.sample_rate,
        };

        self.checkpoint_buffer.push(audio_data);

        // Calculate total samples in buffer
        let total_samples: usize = self.checkpoint_buffer
            .iter()
            .map(|c| c.data.len())
            .sum();

        // Save checkpoint when buffer reaches threshold (30 seconds)
        if total_samples >= self.checkpoint_interval_samples {
            self.save_checkpoint()?;
            self.checkpoint_buffer.clear();
        }

        Ok(())
    }

    /// Save current buffer as a checkpoint file
    fn save_checkpoint(&mut self) -> Result<()> {
        // Concatenate all chunks in buffer
        let audio_data: Vec<f32> = self.checkpoint_buffer
            .iter()
            .flat_map(|c| &c.data)
            .cloned()
            .collect();

        if audio_data.is_empty() {
            warn!("Attempted to save empty checkpoint, skipping");
            return Ok(());
        }

        // Generate checkpoint filename
        let checkpoint_path = self.checkpoints_dir
            .join(format!("{}_chunk_{:03}.mp4", self.track, self.checkpoint_count));

        stage_checkpoint(&checkpoint_path, |pending| {
            encode_single_audio(bytemuck::cast_slice(&audio_data), self.sample_rate, 1, pending)
        })?;

        let duration_seconds = audio_data.len() as f32 / self.sample_rate as f32;
        self.checkpoint_count += 1;

        info!(
            "Saved {} checkpoint {}: {:.2}s ({} samples)",
            self.track,
            self.checkpoint_count,
            duration_seconds,
            audio_data.len()
        );

        Ok(())
    }

    /// Make the tail recoverable even when Stop cannot publish the mixed track.
    pub(super) fn flush_pending_checkpoint(&mut self) -> Result<()> {
        if !self.checkpoint_buffer.is_empty() {
            info!(
                "Saving final {} checkpoint with remaining {} chunks",
                self.track,
                self.checkpoint_buffer.len()
            );
            self.save_checkpoint()?;
            self.checkpoint_buffer.clear();
        }
        Ok(())
    }

    /// Finalize the recording: save final checkpoint, merge all checkpoints, cleanup
    ///
    /// Returns the path to the final merged `{track}.mp4` file
    pub async fn finalize(&mut self) -> Result<PathBuf> {
        info!("Finalizing incremental recording track '{}'...", self.track);
        self.flush_pending_checkpoint()?;

        if self.checkpoint_count == 0 {
            return Err(anyhow!(
                "No audio checkpoints to merge for track '{}' - recording may have failed",
                self.track
            ));
        }

        let final_audio_path = self.meeting_folder.join(format!("{}.mp4", self.track));
        let checkpoints: Vec<_> = (0..self.checkpoint_count)
            .map(|i| {
                self.checkpoints_dir.join(format!("{}_chunk_{i:03}.mp4", self.track))
            })
            .collect();
        let staged = merge_checkpoints(&checkpoints, &final_audio_path)?;
        promote(staged, &final_audio_path)?;

        // Delete in ascending order and stop at the first failure. If 000 is
        // locked, deleting later chunks would leave a valid-looking prefix
        // that recovery could publish over the complete recording. A suffix
        // starting above zero is rejected by checkpoint_sequence.
        info!(
            "Cleaning up {} {} checkpoint files",
            self.checkpoint_count, self.track
        );
        for path in &checkpoints {
            if let Err(e) = std::fs::remove_file(path) {
                warn!("Failed to clean up {}: {e}", path.display());
                break;
            }
        }
        let _ = std::fs::remove_dir(&self.checkpoints_dir);
        // Removes only when all sibling tracks have also finished.
        if let Some(parent) = self.checkpoints_dir.parent() {
            let _ = std::fs::remove_dir(parent);
        }

        info!("Finalized track: {}", final_audio_path.display());

        Ok(final_audio_path)
    }

    /// Get the meeting folder path
    pub fn get_meeting_folder(&self) -> &PathBuf {
        &self.meeting_folder
    }

    /// Get current checkpoint count
    pub fn get_checkpoint_count(&self) -> u32 {
        self.checkpoint_count
    }
}

/// Both Stop and recovery must verify a fresh mux before replacing the previous
/// recording or authorizing checkpoint cleanup. Never reuse a prior attempt's files.
fn merge_checkpoints(checkpoints: &[PathBuf], destination: &Path) -> Result<tempfile::NamedTempFile> {
    let folder = destination
        .parent()
        .ok_or_else(|| anyhow!("Invalid track path"))?;
    let mut list = tempfile::NamedTempFile::new_in(folder)?;
    for checkpoint in checkpoints {
        let path = checkpoint
            .canonicalize()
            .map_err(|e| anyhow!("Cannot open checkpoint {}: {e}", checkpoint.display()))?;
        list.write_all(ffconcat_file_line(&path).as_bytes())?;
    }

    let ffmpeg = find_ffmpeg_path()
        .ok_or_else(|| anyhow!("FFmpeg not found. Please install FFmpeg to finalize recordings."))?;
    let staged = tempfile::Builder::new()
        .suffix(".recovering")
        .tempfile_in(folder)?;
    let mut command = std::process::Command::new(ffmpeg);
    // A later unreadable checkpoint can yield a playable prefix and exit code 0.
    // Keep only errors on stderr: -xerror also rejects ordinary AAC boundary DTS warnings.
    command
        .args(["-nostdin", "-nostats", "-loglevel", "error", "-abort_on", "empty_output"])
        .args(["-f", "concat", "-safe", "0", "-i"])
        .arg(list.path())
        .args(["-map", "0:a:0", "-c", "copy", "-f", "mp4", "-y"])
        .arg(staged.path());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }

    let output = command
        .output()
        .map_err(|e| anyhow!("Failed to run FFmpeg: {e}"))?;
    if !output.status.success() || !output.stderr.is_empty() {
        return Err(anyhow!(
            "FFmpeg concat failed for {} ({}): {}",
            destination.display(),
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    if staged.as_file().metadata()?.len() == 0 {
        return Err(anyhow!("FFmpeg produced no audio for {}", destination.display()));
    }
    staged.as_file().sync_all()?;
    Ok(staged)
}

fn promote(staged: tempfile::NamedTempFile, destination: &Path) -> Result<()> {
    staged
        .persist(destination)
        .map_err(|e| anyhow!("Failed to promote {}: {e}", destination.display()))?;
    Ok(())
}

/// Audio recovery status for transcript recovery feature
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioRecoveryStatus {
    pub status: String, // "success" | "partial" | "failed" | "none"
    pub chunk_count: u32,
    pub estimated_duration_seconds: f64,
    pub audio_file_path: Option<String>,
    pub message: String,
    pub cleanup_token: Option<String>,
}

fn numbered_checkpoints(dir: &Path, track: &str) -> Result<Vec<(u32, PathBuf)>, String> {
    let prefix = format!("{track}_chunk_");
    let mut files = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if let Some(index) = path.file_name().and_then(|n| n.to_str())
            .and_then(|n| n.strip_prefix(&prefix)).and_then(|n| n.strip_suffix(".mp4"))
            .and_then(|n| n.parse::<u32>().ok())
        {
            files.push((index, path));
        }
    }
    // Writers zero-pad to *at least* three digits; "1000" precedes "999" as text.
    files.sort_unstable();
    Ok(files)
}

fn checkpoint_sequence(dir: &Path, track: &str) -> Result<Vec<PathBuf>, String> {
    let mut paths = Vec::new();
    for (index, path) in numbered_checkpoints(dir, track)? {
        // Both writers start at zero. Concat would close gaps or replay a
        // duplicate, moving every subsequent packet relative to the transcript.
        if index as usize != paths.len() {
            return Err(format!(
                "Expected {track} checkpoint {}, found {index}; retaining checkpoints",
                paths.len()
            ));
        }
        paths.push(path);
    }
    Ok(paths)
}

const RECOVERY_BUSY: &str = "Recording state changed or is busy. Check for interrupted meetings again.";

pub(super) static RECOVERY: CheckpointRecovery =
    CheckpointRecovery::new(super::recording_commands::recording_busy);

pub(super) struct CheckpointRecovery {
    // Start owns the write side until native state is published or startup fails.
    // During recording and Stop the authoritative flags cover the detached manager.
    epoch: RwLock<u64>,
    busy: fn() -> bool,
    // Only recovery workers take this mutex. Never queue capture behind FFmpeg.
    receipts: Mutex<Vec<CleanupReceipt>>,
}

struct CleanupReceipt {
    token: String,
    folder: PathBuf,
    epoch: u64,
    tracks: Vec<RecoveredTrack>,
}

struct RecoveredTrack {
    name: &'static str,
    files: Vec<PathBuf>,
    inputs: Vec<[u8; 32]>,
    output: [u8; 32],
}

fn fingerprint(path: &Path) -> Result<[u8; 32]> {
    if !path.symlink_metadata()?.is_file() {
        return Err(anyhow!("Expected a regular file at {}", path.display()));
    }
    let mut hash = Sha256::new();
    std::io::copy(&mut std::fs::File::open(path)?, &mut hash)?;
    Ok(hash.finalize().into())
}

fn track_files(folder: &Path, name: &str) -> Result<Option<Vec<PathBuf>>> {
    let root = folder.join(".checkpoints");
    if !root.try_exists()? {
        return Ok(None);
    }
    let mut dir = root.join(name);
    if !dir.try_exists()? {
        if name != "audio" {
            return Ok(None);
        }
        dir = root.clone(); // Legacy mixed tracks are flat.
    }
    if !root.symlink_metadata()?.is_dir() || !dir.symlink_metadata()?.is_dir() {
        return Err(anyhow!("Invalid checkpoint directory {}", dir.display()));
    }
    checkpoint_sequence(&dir, name).map(Some).map_err(anyhow::Error::msg)
}

impl CheckpointRecovery {
    const fn new(busy: fn() -> bool) -> Self {
        Self { epoch: RwLock::const_new(0), busy, receipts: Mutex::new(Vec::new()) }
    }

    pub(super) async fn starting(&self) -> RwLockWriteGuard<'_, u64> {
        let mut guard = self.epoch.write().await;
        *guard += 1;
        guard
    }

    pub(super) fn idle_epoch(&self) -> Option<u64> {
        let epoch = self.epoch.try_read().ok()?;
        (!(self.busy)()).then_some(*epoch)
    }

    fn idle(&self, expected: u64) -> Result<RwLockReadGuard<'_, u64>, String> {
        self.epoch.try_read().ok()
            .filter(|epoch| **epoch == expected && !(self.busy)())
            .ok_or_else(|| RECOVERY_BUSY.to_string())
    }

    fn recover_track(
        &self, folder: &Path, epoch: u64, name: &'static str, expected: Option<usize>,
    ) -> Result<Option<RecoveredTrack>> {
        drop(self.idle(epoch).map_err(anyhow::Error::msg)?);
        let Some(files) = track_files(folder, name)? else { return Ok(None) };
        if let Some(count) = expected {
            if files.len() != count {
                return Err(anyhow!("Found {} checkpoints; expected {count} to match mixed audio", files.len()));
            }
        } else if files.is_empty() {
            return Ok(None);
        }
        let inputs = files.iter().map(|p| fingerprint(p)).collect::<Result<Vec<_>>>()?;
        let destination = folder.join(format!("{name}.mp4"));
        let staged = merge_checkpoints(&files, &destination)?;
        let output = fingerprint(staged.path())?;
        self.publish(epoch, staged, &destination)?;
        Ok(Some(RecoveredTrack { name, files, inputs, output }))
    }

    fn publish(&self, epoch: u64, staged: tempfile::NamedTempFile, destination: &Path) -> Result<()> {
        // Only the final rename competes with Start. If a whole recording ran
        // during the mux, the old epoch is still invalid even though we're idle.
        let _idle = self.idle(epoch).map_err(anyhow::Error::msg)?;
        promote(staged, destination)
    }

    fn recover(&self, folder: PathBuf, epoch: u64) -> Result<AudioRecoveryStatus, String> {
        let mut receipts = self.receipts.lock().map_err(|_| "Recovery worker failed")?;
        drop(self.idle(epoch)?);
        // Never trust a legacy .recovered marker, even if it's locked. Revoke
        // the previous permission before *any* fallible step of the next attempt.
        receipts.retain(|r| r.folder != folder && r.epoch == epoch);
        let mixed = self.recover_track(&folder, epoch, "audio", None);
        drop(self.idle(epoch)?);
        let mixed = match mixed {
            Ok(Some(track)) => track,
            other => {
                let (status, message) = match other {
                    Err(error) => ("failed", error.to_string()),
                    _ => ("none", "No audio checkpoints found".to_string()),
                };
                return Ok(AudioRecoveryStatus {
                    status: status.to_string(),
                    chunk_count: 0,
                    estimated_duration_seconds: 0.0,
                    audio_file_path: None,
                    message,
                    cleanup_token: None,
                });
            }
        };
        let count = mixed.files.len();
        let mut tracks = vec![mixed];
        let mut failures = Vec::new();
        for name in ["mic", "system"] {
            match self.recover_track(&folder, epoch, name, Some(count)) {
                Ok(Some(source)) => tracks.push(source),
                Ok(None) => {}
                Err(error) => failures.push(format!("{name}: {error}")),
            }
        }
        drop(self.idle(epoch)?);
        let audio_file_path = Some(folder.join("audio.mp4").to_string_lossy().into_owned());
        let (status, message, cleanup_token) = if failures.is_empty() {
            let token = uuid::Uuid::new_v4().to_string();
            // Bound receipts abandoned by a WebView reload. Eviction can only
            // leave checkpoints on disk, never authorize another attempt.
            if receipts.len() == 16 {
                receipts.remove(0);
            }
            receipts.push(CleanupReceipt { token: token.clone(), folder, epoch, tracks });
            ("success", format!("Recovered {count} audio chunks and available source tracks"), Some(token))
        } else {
            ("partial", format!("Recovered mixed audio; retained checkpoints ({})", failures.join("; ")), None)
        };
        Ok(AudioRecoveryStatus {
            status: status.to_string(),
            chunk_count: count as u32,
            estimated_duration_seconds: count as f64 * 30.0,
            audio_file_path,
            message,
            cleanup_token,
        })
    }

    fn cleanup(&self, folder: &Path, token: &str) -> Result<(), String> {
        let mut receipts = self.receipts.lock().map_err(|_| "Recovery worker failed")?;
        let index = receipts.iter().position(|r| r.folder == folder && r.token == token)
            .ok_or("Missing or expired recovery receipt")?;
        let receipt = receipts.remove(index);
        drop(self.idle(receipt.epoch)?);
        // Verify the whole set before deleting even one mixed checkpoint.
        for name in ["audio", "mic", "system"] {
            let current = track_files(folder, name).map_err(|e| e.to_string())?;
            let recovered = receipt.tracks.iter().find(|track| track.name == name);
            if current.as_ref() != recovered.map(|t| &t.files) {
                return Err(format!("The {name} checkpoint set changed; retaining checkpoints"));
            }
            if let Some(track) = recovered {
                let output = folder.join(format!("{name}.mp4"));
                if fingerprint(&output).map_err(|e| e.to_string())? != track.output {
                    return Err(format!("{} changed; retaining checkpoints", output.display()));
                }
                for (path, hash) in track.files.iter().zip(&track.inputs) {
                    if fingerprint(path).map_err(|e| e.to_string())? != *hash {
                        return Err(format!("{} changed; retaining checkpoints", path.display()));
                    }
                }
            }
        }
        // A new recording can interrupt cleanup between files. Never recursively
        // remove a directory: a later or unrecognized file is not in the receipt.
        for track in receipt.tracks.iter().rev() {
            for path in &track.files {
                let _idle = self.idle(receipt.epoch)?;
                std::fs::remove_file(path).map_err(|e| format!("Failed to remove {}: {e}", path.display()))?;
            }
            let _idle = self.idle(receipt.epoch)?;
            let _ = std::fs::remove_dir(folder.join(".checkpoints").join(track.name));
        }
        let _idle = self.idle(receipt.epoch)?;
        let _ = std::fs::remove_dir(folder.join(".checkpoints"));
        Ok(())
    }
}

#[tauri::command]
pub async fn recover_audio_from_checkpoints(
    meeting_folder: String,
    recovery_epoch: u64,
) -> Result<AudioRecoveryStatus, String> {
    drop(RECOVERY.idle(recovery_epoch)?);
    tokio::task::spawn_blocking(move || RECOVERY.recover(meeting_folder.into(), recovery_epoch))
        .await.map_err(|e| format!("Audio recovery worker failed: {e}"))?
}

#[tauri::command]
pub async fn cleanup_checkpoints(meeting_folder: String, cleanup_token: String) -> Result<(), String> {
    RECOVERY.idle_epoch().ok_or(RECOVERY_BUSY)?;
    tokio::task::spawn_blocking(move || RECOVERY.cleanup(Path::new(&meeting_folder), &cleanup_token))
        .await.map_err(|e| format!("Checkpoint cleanup worker failed: {e}"))?
}

/// Check if a meeting folder has audio checkpoint files
/// Returns true if .checkpoints/ directory exists and contains .mp4 files
#[tauri::command]
pub async fn has_audio_checkpoints(meeting_folder: String) -> Result<bool, String> {
    let folder_path = PathBuf::from(&meeting_folder);
    let checkpoints_root = folder_path.join(".checkpoints");
    let checkpoints_dir = if checkpoints_root.join("audio").is_dir() {
        checkpoints_root.join("audio")
    } else {
        checkpoints_root
    };

    // Check if checkpoints directory exists
    if !checkpoints_dir.exists() {
        return Ok(false);
    }

    // Scan for .mp4 checkpoint files
    let has_mp4_files = std::fs::read_dir(&checkpoints_dir)
        .map_err(|e| format!("Failed to read checkpoints directory: {}", e))?
        .filter_map(|entry| entry.ok())
        .any(|entry| {
            entry.path().extension().and_then(|s| s.to_str()) == Some("mp4")
        });

    Ok(has_mp4_files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;
    use super::super::recording_state::DeviceType;

    fn three_checkpoints(folder: &Path) -> IncrementalAudioSaver {
        let mut saver = IncrementalAudioSaver::new(folder.to_owned(), 48000).unwrap();
        saver.checkpoint_interval_samples = 4800;
        for i in 0..3 {
            saver
                .add_chunk(AudioChunk {
                    data: vec![0.1 * (i + 1) as f32; 4800],
                    sample_rate: 48000,
                    timestamp: i as f64 / 10.0,
                    chunk_id: i,
                    device_type: DeviceType::Mixed,
                })
                .unwrap();
        }
        saver
    }

    #[tokio::test]
    async fn failed_encoder_does_not_publish_or_poison_the_next_numbered_checkpoint() {
        let dir = tempdir().unwrap();
        let mut saver = IncrementalAudioSaver::new(dir.path().to_owned(), 48000).unwrap();
        let destination = saver.checkpoints_dir.join("audio_chunk_000.mp4");
        let failed = stage_checkpoint(&destination, |pending| {
            fs::write(pending, b"incomplete")?;
            Err(anyhow!("encoder stopped"))
        });
        assert!(failed.is_err());
        assert!(!destination.exists());
        assert!(!has_audio_checkpoints(dir.path().to_str().unwrap().to_owned()).await.unwrap());
        saver.add_chunk(AudioChunk {
            data: vec![0.1; 4800],
            sample_rate: 48000,
            timestamp: 0.0,
            chunk_id: 0,
            device_type: DeviceType::Mixed,
        }).unwrap();
        saver.flush_pending_checkpoint().unwrap();
        let original = fs::read(&destination).unwrap();
        assert_eq!(&original[4..8], b"ftyp");
        assert!(stage_checkpoint(&destination, |p| Ok(fs::write(p, b"later")?)).is_err());
        assert_eq!(fs::read(destination).unwrap(), original);
        assert!(saver.finalize().await.unwrap().is_file());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn stop_cleanup_never_leaves_a_recoverable_prefix() {
        use std::os::windows::fs::OpenOptionsExt;

        for locked in [Some(0usize), Some(1), Some(2), None] {
            let dir = tempdir().unwrap();
            let mut saver = three_checkpoints(dir.path());
            let chunks = checkpoint_sequence(&saver.checkpoints_dir, "audio").unwrap();
            let handle = locked.map(|i| {
                // Allow reads and writes (including FFmpeg), but deny deletion.
                fs::OpenOptions::new().read(true).share_mode(3).open(&chunks[i]).unwrap()
            });
            let output = saver.finalize().await.unwrap();
            let full = fingerprint(&output).unwrap();
            drop(handle);
            drop(saver);

            // Simulate a reload after Stop published the MP4 but before DB save.
            let folder = dir.path().to_str().unwrap().to_owned();
            let status = recover_audio_from_checkpoints(folder.clone(), RECOVERY.idle_epoch().unwrap())
                .await
                .unwrap();
            assert_eq!(fingerprint(&output).unwrap(), full, "locked {locked:?}");
            for (index, chunk) in chunks.iter().enumerate() {
                assert_eq!(chunk.exists(), locked.is_some_and(|i| index >= i), "locked {locked:?}");
            }
            match locked {
                Some(0) => {
                    assert_eq!(status.status, "success");
                    assert_eq!(status.chunk_count, 3);
                    cleanup_checkpoints(folder, status.cleanup_token.unwrap()).await.unwrap();
                }
                Some(_) => {
                    assert_eq!(status.status, "failed");
                    assert!(status.cleanup_token.is_none());
                    continue;
                }
                None => assert_eq!(status.status, "none"),
            }
            assert!(!dir.path().join(".checkpoints").exists());
        }
    }

    #[tokio::test]
    async fn failed_concat_keeps_the_final_file_and_checkpoints_for_retry() {
        let dir = tempdir().unwrap();
        let mut saver = three_checkpoints(dir.path());
        let chunks = checkpoint_sequence(&saver.checkpoints_dir, "audio").unwrap();
        let output = dir.path().join("audio.mp4");
        let previous = fs::read(&chunks[2]).unwrap();
        fs::write(&output, &previous).unwrap();
        let middle = fs::read(&chunks[1]).unwrap();
        fs::write(&chunks[1], b"interrupted checkpoint").unwrap();

        // A good first chunk lets FFmpeg exit zero with just that prefix.
        assert!(saver.finalize().await.is_err());
        assert_eq!(fs::read(&output).unwrap(), previous);
        assert!(chunks.iter().all(|path| path.is_file()));
        assert_eq!(fs::read(&chunks[2]).unwrap(), previous);

        fs::write(&chunks[1], middle).unwrap();
        assert_eq!(saver.finalize().await.unwrap(), output);
        assert!(fs::metadata(output).unwrap().len() > previous.len() as u64);
        assert!(!saver.checkpoints_dir.exists());
    }

    #[tokio::test]
    async fn failed_mixed_recovery_cannot_authorize_cleanup_even_after_an_earlier_success() {
        let dir = tempdir().unwrap();
        let saver = three_checkpoints(dir.path());
        let folder = dir.path().to_str().unwrap().to_owned();
        let chunks = checkpoint_sequence(&saver.checkpoints_dir, "audio").unwrap();
        let mic = dir.path().join(".checkpoints/mic");
        fs::create_dir(&mic).unwrap();
        for (i, path) in chunks.iter().enumerate() {
            fs::copy(path, mic.join(format!("mic_chunk_{i:03}.mp4"))).unwrap();
        }
        let recover = || recover_audio_from_checkpoints(folder.clone(), RECOVERY.idle_epoch().unwrap());
        let first = recover().await.unwrap();
        assert_eq!(first.status, "success");
        let marker = saver.checkpoints_dir.join(".recovered");
        fs::write(&marker, b"ok").unwrap();
        #[cfg(windows)]
        let locked = {
            use std::os::windows::fs::OpenOptionsExt;
            fs::OpenOptions::new().read(true).share_mode(1).open(&marker).unwrap()
        };
        let output = dir.path().join("audio.mp4");
        let previous = fs::read(&output).unwrap();
        let middle = fs::read(&chunks[1]).unwrap();
        fs::write(&chunks[1], b"incomplete checkpoint").unwrap();

        let status = recover().await.unwrap();
        assert_eq!(status.status, "failed", "{}", status.message);
        assert_eq!(status.chunk_count, 0);
        assert!(status.audio_file_path.is_none());
        assert!(status.cleanup_token.is_none());
        #[cfg(windows)]
        drop(locked);
        assert!(marker.exists());
        fs::write(&chunks[1], &middle).unwrap();
        // Even restoring byte-identical inputs cannot revive an earlier success.
        assert!(cleanup_checkpoints(folder.clone(), first.cleanup_token.unwrap()).await.is_err());
        assert_eq!(fs::read(&output).unwrap(), previous);
        assert!(chunks.iter().all(|path| path.is_file()));
        assert!(mic.join("mic_chunk_002.mp4").is_file());

        // Retrying without the bad file must not slide the tail one checkpoint
        // earlier and overwrite the previous, complete recording.
        fs::rename(&chunks[1], dir.path().join("damaged")).unwrap();
        assert_eq!(recover().await.unwrap().status, "failed");
        assert_eq!(fs::read(&output).unwrap(), previous);

        fs::write(&chunks[1], middle).unwrap();
        let status = recover().await.unwrap();
        assert_eq!(status.status, "success", "{}", status.message);
        assert_eq!(status.chunk_count, 3);
        assert_eq!(fs::read(output).unwrap(), previous);
        cleanup_checkpoints(folder, status.cleanup_token.unwrap()).await.unwrap();
        assert!(chunks.iter().all(|path| !path.exists()));
        assert!(!mic.exists());
        assert!(marker.is_file());
    }

    #[tokio::test]
    async fn corrupt_later_source_checkpoint_reports_partial_and_preserves_the_tail() {
        let dir = tempdir().unwrap();
        let saver = three_checkpoints(dir.path());
        let folder = dir.path().to_str().unwrap().to_owned();
        let chunks = checkpoint_sequence(&saver.checkpoints_dir, "audio").unwrap();
        let mic = dir.path().join(".checkpoints/mic");
        fs::create_dir(&mic).unwrap();
        fs::copy(&chunks[0], mic.join("mic_chunk_000.mp4")).unwrap();
        fs::write(mic.join("mic_chunk_001.mp4"), b"incomplete").unwrap();
        fs::copy(&chunks[2], mic.join("mic_chunk_002.mp4")).unwrap();
        let tail = fs::read(&chunks[2]).unwrap();

        let recover = || recover_audio_from_checkpoints(folder.clone(), RECOVERY.idle_epoch().unwrap());
        let status = recover().await.unwrap();
        assert_eq!(status.status, "partial", "{}", status.message);
        assert!(dir.path().join("audio.mp4").is_file());
        assert!(!dir.path().join("mic.mp4").exists());
        assert!(status.cleanup_token.is_none());
        assert!(cleanup_checkpoints(folder.clone(), "ok".into()).await.is_err());
        assert_eq!(fs::read(mic.join("mic_chunk_002.mp4")).unwrap(), tail);
        assert!(chunks.iter().all(|p| p.is_file()));
        fs::copy(&chunks[1], mic.join("mic_chunk_001.mp4")).unwrap();
        let status = recover().await.unwrap();
        assert_eq!(status.status, "success");
        assert!(dir.path().join("mic.mp4").is_file());
        cleanup_checkpoints(folder, status.cleanup_token.unwrap()).await.unwrap();
        assert!(!dir.path().join(".checkpoints").exists());
    }

    #[test]
    fn cleanup_requires_one_success_for_the_unchanged_folder_inputs_and_outputs() {
        let recovery = CheckpointRecovery::new(|| false);
        let dir = tempdir().unwrap();
        let folder = dir.path();
        let epoch = recovery.idle_epoch().unwrap();
        let recover = || recovery.recover(folder.to_owned(), epoch).unwrap();
        let empty = recover();
        assert_eq!(empty.status, "none");
        assert!(empty.cleanup_token.is_none());
        let saver = three_checkpoints(folder);
        let files = checkpoint_sequence(&saver.checkpoints_dir, "audio").unwrap();
        let token = || recover().cleanup_token.unwrap();
        let first = token();
        let second = token();
        assert!(recovery.cleanup(folder, &first).is_err());
        assert!(recovery.cleanup(saver.checkpoints_dir.as_path(), &second).is_err());
        let later = saver.checkpoints_dir.join("audio_chunk_003.mp4");
        fs::copy(&files[0], &later).unwrap();
        assert!(recovery.cleanup(folder, &second).is_err());
        assert!(later.exists());
        fs::remove_file(later).unwrap();
        assert!(recovery.cleanup(folder, &second).is_err());

        for path in [&files[2], &folder.join("audio.mp4")] {
            let receipt = token();
            let original = fs::read(path).unwrap();
            let mut changed = original.clone();
            changed[0] ^= 1;
            fs::write(path, changed).unwrap();
            assert!(recovery.cleanup(folder, &receipt).is_err());
            assert!(files.iter().all(|p| p.is_file()));
            fs::write(path, original).unwrap();
        }
        let receipt = token();
        let unrelated = saver.checkpoints_dir.join("unrecognized.mp4");
        fs::write(&unrelated, b"later work").unwrap();
        recovery.cleanup(folder, &receipt).unwrap();
        assert!(files.iter().all(|p| !p.exists()));
        assert_eq!(fs::read(unrelated).unwrap(), b"later work");
        assert!(recovery.cleanup(folder, &receipt).is_err());
    }

    #[tokio::test]
    async fn startup_retires_staged_publication_and_cleanup_even_after_returning_idle() {
        let recovery = CheckpointRecovery::new(|| false);
        let dir = tempdir().unwrap();
        let folder = dir.path();
        let saver = three_checkpoints(folder);
        let files = checkpoint_sequence(&saver.checkpoints_dir, "audio").unwrap();
        let output = folder.join("audio.mp4");
        let epoch = recovery.idle_epoch().unwrap();
        let receipt = recovery.recover(folder.to_owned(), epoch).unwrap().cleanup_token.unwrap();
        let staged = merge_checkpoints(&files, &output).unwrap();
        let starting = recovery.starting().await;
        assert_eq!(recovery.idle_epoch(), None);
        assert!(recovery.recover(folder.to_owned(), epoch).is_err());
        fs::write(&output, b"new session").unwrap();
        drop(starting);
        assert_ne!(recovery.idle_epoch(), Some(epoch));
        assert!(recovery.publish(epoch, staged, &output).is_err());
        assert_eq!(fs::read(output).unwrap(), b"new session");
        assert!(recovery.cleanup(folder, &receipt).is_err());
        assert!(files.iter().all(|p| p.is_file()));
    }

    #[test]
    fn busy_native_owner_blocks_recovery_and_cleanup() {
        use std::sync::atomic::{AtomicBool, Ordering};
        static BUSY: AtomicBool = AtomicBool::new(false);
        let recovery = CheckpointRecovery::new(|| BUSY.load(Ordering::SeqCst));
        let dir = tempdir().unwrap();
        let folder = dir.path();
        let saver = three_checkpoints(folder);
        let epoch = recovery.idle_epoch().unwrap();
        let receipt = recovery.recover(folder.to_owned(), epoch).unwrap().cleanup_token.unwrap();
        BUSY.store(true, Ordering::SeqCst);
        assert_eq!(recovery.idle_epoch(), None);
        assert_eq!(recovery.recover(folder.to_owned(), epoch).unwrap_err(), RECOVERY_BUSY);
        assert_eq!(recovery.cleanup(folder, &receipt).unwrap_err(), RECOVERY_BUSY);
        assert_eq!(checkpoint_sequence(&saver.checkpoints_dir, "audio").unwrap().len(), 3);
    }

    #[test]
    fn recovery_orders_numbered_files_and_rejects_other_tracks() {
        let dir = tempdir().unwrap();
        for name in ["mic_chunk_1000.mp4", "mic_chunk_003.mp4", "mic_chunk_999.mp4", "system_chunk_001.mp4", "junk.mp4"] {
            std::fs::write(dir.path().join(name), []).unwrap();
        }
        let files = numbered_checkpoints(dir.path(), "mic").unwrap();
        assert_eq!(files, [3, 999, 1000].map(|i| (i, dir.path().join(format!("mic_chunk_{i:03}.mp4")))));
    }

    #[tokio::test]
    async fn recover_legacy_audio_without_deleting_unrecovered_sources() {
        let dir = tempdir().unwrap();
        let folder = dir.path();
        let root = folder.join(".checkpoints");
        std::fs::create_dir_all(root.join("mic")).unwrap();
        let checkpoint = root.join("audio_chunk_000.mp4");
        encode_single_audio(bytemuck::cast_slice(&vec![0.0f32; 4800]), 48000, 1, &checkpoint).unwrap();
        let failed_source = root.join("mic/mic_chunk_000.mp4");
        std::fs::write(&failed_source, b"incomplete checkpoint").unwrap();
        std::fs::create_dir_all(root.join("system")).unwrap();
        std::fs::write(root.join("system/.recovered"), b"ok").unwrap();
        for name in ["system_chunk_000.mp4", "system_chunk_001.mp4"] {
            std::fs::copy(&checkpoint, root.join("system").join(name)).unwrap();
        }
        let folder = folder.to_str().unwrap().to_owned();
        let status = recover_audio_from_checkpoints(folder.clone(), RECOVERY.idle_epoch().unwrap()).await.unwrap();
        assert_eq!(status.status, "partial", "{}", status.message);
        assert_eq!(status.chunk_count, 1);
        let bytes = std::fs::read(status.audio_file_path.unwrap()).unwrap();
        assert_eq!(&bytes[4..8], b"ftyp");
        assert!(status.cleanup_token.is_none());
        assert!(cleanup_checkpoints(folder, "ok".into()).await.is_err());
        assert!(checkpoint.exists());
        assert_eq!(std::fs::read(failed_source).unwrap(), b"incomplete checkpoint");
        assert!(root.join("system/system_chunk_001.mp4").is_file());
        assert!(root.join("system/.recovered").exists());
    }

    #[test]
    fn concat_paths_escape_apostrophes() {
        let line = ffconcat_file_line(std::path::Path::new("/Users/O'Brien/audio.mp4"));
        assert_eq!(line, "file '/Users/O'\\''Brien/audio.mp4'\n");
    }

    #[tokio::test]
    async fn test_checkpoint_creation() {
        // Create temp meeting folder
        let temp_dir = tempdir().unwrap();
        let meeting_folder = temp_dir.path().join("Test_Meeting");
        std::fs::create_dir_all(&meeting_folder).unwrap();
        std::fs::create_dir_all(meeting_folder.join(".checkpoints")).unwrap();

        let mut saver = IncrementalAudioSaver::new(
            meeting_folder.clone(),
            48000
        ).unwrap();

        // Add 60 seconds worth of audio (should create 2 checkpoints)
        for i in 0..120 {  // 120 chunks of 0.5s each
            let chunk = AudioChunk {
                data: vec![0.5f32; 24000],  // 0.5s at 48kHz
                sample_rate: 48000,
                timestamp: i as f64 * 0.5,  // timestamp in seconds
                chunk_id: i as u64,
                device_type: DeviceType::Microphone,
            };
            saver.add_chunk(chunk).unwrap();
        }

        // Verify 2 checkpoints created
        assert_eq!(saver.checkpoint_count, 2);

        // Finalize and verify merge
        let final_path = saver.finalize().await.unwrap();
        assert!(final_path.exists());

        // Verify checkpoints directory deleted
        assert!(!meeting_folder.join(".checkpoints").exists());
    }

    #[tokio::test]
    async fn test_empty_recording() {
        let temp_dir = tempdir().unwrap();
        let meeting_folder = temp_dir.path().join("Empty_Test");
        std::fs::create_dir_all(&meeting_folder).unwrap();
        std::fs::create_dir_all(meeting_folder.join(".checkpoints")).unwrap();

        let mut saver = IncrementalAudioSaver::new(
            meeting_folder.clone(),
            48000
        ).unwrap();

        // Try to finalize without adding any chunks
        let result = saver.finalize().await;
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("No audio checkpoints"));
    }
}
