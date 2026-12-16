use std::io::Write;
use std::path::{Path, PathBuf};
use anyhow::{Result, anyhow};
use log::{info, warn, error};
use super::encode::encode_single_audio;
use super::recording_state::AudioChunk;
use serde::{Serialize, Deserialize};

use super::ffmpeg::find_ffmpeg_path;

fn ffconcat_file_line(path: &Path) -> String {
    let escaped = path.to_string_lossy().replace('\'', "'\\''");
    format!("file '{}'\n", escaped)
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

        // Encode and save checkpoint
        encode_single_audio(
            bytemuck::cast_slice(&audio_data),
            self.sample_rate,
            1,  // mono
            &checkpoint_path
        )?;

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
        merge_checkpoints(&checkpoints, &final_audio_path)?;

        // Clean up this track's checkpoints directory
        info!(
            "Cleaning up {} {} checkpoint files",
            self.checkpoint_count, self.track
        );
        if let Err(e) = std::fs::remove_dir_all(&self.checkpoints_dir) {
            warn!("Failed to clean up checkpoints directory: {}", e);
            // Non-fatal - user can manually delete
        }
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
fn merge_checkpoints(checkpoints: &[PathBuf], destination: &Path) -> Result<()> {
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

fn recover_checkpoint_track(
    checkpoints_dir: &Path,
    output_path: &Path,
    expected_count: Option<u32>,
) -> Result<u32, String> {
    let marker = checkpoints_dir.join(".recovered");
    // A failed retry must not inherit cleanup permission from an older attempt.
    match std::fs::remove_file(&marker) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(format!("Failed to reset {}: {e}", marker.display())),
        _ => {}
    }
    let track = output_path.file_stem().and_then(|n| n.to_str()).ok_or("Invalid track name")?;
    let checkpoint_files = checkpoint_sequence(checkpoints_dir, track)?;
    if checkpoint_files.is_empty() {
        return Err(format!("No checkpoints found in {}", checkpoints_dir.display()));
    }
    if let Some(expected) = expected_count {
        if checkpoint_files.len() != expected as usize {
            return Err(format!(
                "{} has {} checkpoints; expected {expected} to match mixed audio; retaining source checkpoints",
                checkpoints_dir.display(),
                checkpoint_files.len()
            ));
        }
    }

    merge_checkpoints(&checkpoint_files, output_path).map_err(|e| e.to_string())?;
    std::fs::write(marker, b"ok")
        .map_err(|e| format!("Failed to mark recovered track: {e}"))?;
    Ok(checkpoint_files.len() as u32)
}

#[tauri::command]
pub async fn recover_audio_from_checkpoints(
    meeting_folder: String,
    _sample_rate: u32
) -> Result<AudioRecoveryStatus, String> {
    info!("Starting audio recovery for folder: {}", meeting_folder);

    let folder_path = PathBuf::from(&meeting_folder);
    let checkpoints_root = folder_path.join(".checkpoints");
    // New format stores each track in its own subfolder. Recover mixed playback
    // exactly as legacy recovery did; mic/system remain optional diagnostics.
    let checkpoints_dir = if checkpoints_root.join("audio").is_dir() {
        checkpoints_root.join("audio")
    } else {
        checkpoints_root.clone()
    };

    if !checkpoints_dir.exists() {
        info!("No checkpoints directory found at: {}", checkpoints_dir.display());
        return Ok(AudioRecoveryStatus {
            status: "none".to_string(),
            chunk_count: 0,
            estimated_duration_seconds: 0.0,
            audio_file_path: None,
            message: "No audio checkpoints found".to_string(),
        });
    }

    let output_path = folder_path.join("audio.mp4");
    let chunk_count = match recover_checkpoint_track(&checkpoints_dir, &output_path, None) {
        Ok(count) => count,
        Err(error) if error.starts_with("No checkpoints") => {
            return Ok(AudioRecoveryStatus {
                status: "none".to_string(),
                chunk_count: 0,
                estimated_duration_seconds: 0.0,
                audio_file_path: None,
                message: error,
            });
        }
        Err(error) => {
            error!("Mixed audio recovery failed: {error}");
            return Ok(AudioRecoveryStatus {
                status: "failed".to_string(),
                chunk_count: 0,
                estimated_duration_seconds: 0.0,
                audio_file_path: None,
                message: error,
            });
        }
    };

    let mut source_failures = Vec::new();
    for track in ["mic", "system"] {
        let track_dir = checkpoints_root.join(track);
        if track_dir.is_dir() {
            if let Err(error) = recover_checkpoint_track(
                &track_dir,
                &folder_path.join(format!("{track}.mp4")),
                Some(chunk_count),
            ) {
                warn!("Could not recover {track} track: {error}");
                source_failures.push(format!("{track}: {error}"));
            }
        }
    }

    let status = if source_failures.is_empty() { "success" } else { "partial" };
    let message = if source_failures.is_empty() {
        format!("Successfully recovered {chunk_count} audio chunks and available source tracks")
    } else {
        format!("Recovered mixed audio; source-track recovery failed ({})", source_failures.join("; "))
    };
    Ok(AudioRecoveryStatus {
        status: status.to_string(),
        chunk_count,
        estimated_duration_seconds: chunk_count as f64 * 30.0,
        audio_file_path: Some(output_path.to_string_lossy().into_owned()),
        message,
    })
}

/// Clean up checkpoint files after successful recording or recovery
/// This command is called by the frontend after successful save to clean up checkpoint files
#[tauri::command]
pub async fn cleanup_checkpoints(meeting_folder: String) -> Result<(), String> {
    info!("Cleaning up checkpoints for folder: {}", meeting_folder);

    let folder_path = PathBuf::from(&meeting_folder);
    let checkpoints_root = folder_path.join(".checkpoints");

    if checkpoints_root.exists() {
        if checkpoints_root.join("audio").is_dir() {
            // A failed mixed retry never visits the sources. Their markers may
            // still describe an older attempt, even if their inputs changed.
            if !checkpoints_root.join("audio/.recovered").is_file()
                || !folder_path.join("audio.mp4").is_file()
            {
                return Ok(());
            }
            for track in ["audio", "mic", "system"] {
                let track_dir = checkpoints_root.join(track);
                if folder_path.join(format!("{track}.mp4")).is_file()
                    && track_dir.join(".recovered").is_file()
                {
                    std::fs::remove_dir_all(&track_dir)
                        .map_err(|e| format!("Failed to remove {}: {e}", track_dir.display()))?;
                }
            }
            let _ = std::fs::remove_dir(&checkpoints_root);
        } else if folder_path.join("audio.mp4").is_file() && checkpoints_root.join(".recovered").is_file() {
            // A missing audio/ subfolder also occurs after a partial cleanup.
            // A legacy flat-track marker authorizes only the mixed checkpoints,
            // never recursive deletion of unrecovered mic/ or system/ data.
            for (_, path) in numbered_checkpoints(&checkpoints_root, "audio")? {
                std::fs::remove_file(&path).map_err(|e| format!("Failed to remove {}: {e}", path.display()))?;
            }
            std::fs::remove_file(checkpoints_root.join(".recovered")).map_err(|e| e.to_string())?;
            let _ = std::fs::remove_dir(&checkpoints_root);
        }
        info!("Cleaned checkpoints for successfully recovered tracks");
    } else {
        info!("No checkpoints directory to clean up");
    }

    Ok(())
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
        let recover = || recover_audio_from_checkpoints(folder.clone(), 48000);
        assert_eq!(recover().await.unwrap().status, "success");
        let output = dir.path().join("audio.mp4");
        let previous = fs::read(&output).unwrap();
        let middle = fs::read(&chunks[1]).unwrap();
        fs::write(&chunks[1], b"incomplete checkpoint").unwrap();

        let status = recover().await.unwrap();
        assert_eq!(status.status, "failed", "{}", status.message);
        assert_eq!(status.chunk_count, 0);
        assert!(status.audio_file_path.is_none());
        // Transcript recovery requests cleanup even when audio recovery failed.
        cleanup_checkpoints(folder.clone()).await.unwrap();
        assert_eq!(fs::read(&output).unwrap(), previous);
        assert!(!saver.checkpoints_dir.join(".recovered").exists());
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
        cleanup_checkpoints(folder).await.unwrap();
        assert!(!dir.path().join(".checkpoints").exists());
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

        let status = recover_audio_from_checkpoints(folder.clone(), 48000).await.unwrap();
        assert_eq!(status.status, "partial", "{}", status.message);
        assert!(dir.path().join("audio.mp4").is_file());
        assert!(!dir.path().join("mic.mp4").exists());
        cleanup_checkpoints(folder).await.unwrap();
        assert_eq!(fs::read(mic.join("mic_chunk_002.mp4")).unwrap(), tail);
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
        let status = recover_audio_from_checkpoints(folder.clone(), 48000).await.unwrap();
        assert_eq!(status.status, "partial", "{}", status.message);
        assert_eq!(status.chunk_count, 1);
        let bytes = std::fs::read(status.audio_file_path.unwrap()).unwrap();
        assert_eq!(&bytes[4..8], b"ftyp");
        cleanup_checkpoints(folder.clone()).await.unwrap();
        cleanup_checkpoints(folder).await.unwrap();
        assert!(!checkpoint.exists());
        assert_eq!(std::fs::read(failed_source).unwrap(), b"incomplete checkpoint");
        assert!(root.join("system/system_chunk_001.mp4").is_file());
        assert!(!root.join("system/.recovered").exists());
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
