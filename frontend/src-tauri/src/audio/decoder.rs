// Audio file decoder for retranscription feature
// Uses Symphonia to decode MP4/AAC audio files, with ffmpeg fallback for
// formats Symphonia can't handle (MKV, WebM, WMA)

use anyhow::{anyhow, Result};
use log::{debug, info, warn};
use rayon::prelude::*;
use std::borrow::Cow;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};

use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

use super::audio_processing::{audio_to_mono, resample, resample_audio};
use super::ffmpeg::find_ffmpeg_path;

/// Extensions requiring ffmpeg pre-conversion (Symphonia lacks these demuxers/codecs)
const FFMPEG_ONLY_EXTENSIONS: &[&str] = &["mkv", "webm", "wma", "ogg"];

/// Progress callback for long-running operations
/// Returns current progress (0-100) and a message
pub type ProgressCallback = Box<dyn Fn(u32, &str) + Send>;

// Check even during whole-buffer transforms. In particular normalization uses
// one peak across the recording, so pause must preserve both passes' cursors.
const BLOCK: usize = 256 * 1024;

/// Decoded audio data from a file
#[derive(Debug, Clone)]
pub struct DecodedAudio {
    /// Raw audio samples (interleaved if stereo)
    pub samples: Vec<f32>,
    /// Sample rate of the decoded audio
    pub sample_rate: u32,
    /// Number of channels (1 = mono, 2 = stereo)
    pub channels: u16,
    /// Duration in seconds
    pub duration_seconds: f64,
}

impl DecodedAudio {
    /// Convert decoded audio to Whisper-compatible 16kHz mono f32 format.
    ///
    /// Performs mono conversion, normalization, and resampling. Large files
    /// (>5 min at 48kHz) use chunked sinc resampling to keep memory bounded
    /// while preserving audio quality for downstream VAD and transcription.
    pub fn to_whisper_format(&self) -> Vec<f32> {
        self.to_whisper_format_with_progress(None)
    }

    /// Convert decoded audio to Whisper format with optional progress callback
    pub fn to_whisper_format_with_progress(&self, progress_callback: Option<ProgressCallback>) -> Vec<f32> {
        self.convert(progress_callback, None).expect("uncontrolled conversion cannot be interrupted")
    }

    pub(super) fn convert(
        &self,
        progress_callback: Option<ProgressCallback>,
        checkpoint: Option<&dyn Fn() -> Result<()>>,
    ) -> Result<Vec<f32>> {
        let channels = self.channels.max(1) as usize;
        let mut mono_samples = Vec::with_capacity(self.samples.len() / channels);
        for frames in self.samples.chunks(BLOCK * channels) {
            if let Some(check) = checkpoint { check()?; }
            if channels == 1 {
                mono_samples.extend_from_slice(frames);
            } else {
                mono_samples.extend(audio_to_mono(frames, self.channels));
            }
        }

        // Step 1.5: Normalize samples to valid range (-1.0 to 1.0)
        // Some audio files may have samples slightly outside this range
        normalize_checked(&mut mono_samples, checkpoint)?;

        // Step 2: Resample to 16kHz if needed
        const WHISPER_SAMPLE_RATE: u32 = 16000;
        if self.sample_rate != WHISPER_SAMPLE_RATE {
            // Large files are processed in chunks through the sinc resampler
            // to keep memory bounded while preserving audio quality.
            // Linear interpolation (fast_resample) was removed because it lacks
            // an anti-aliasing filter, causing aliasing artifacts that make VAD
            // miss ~99% of speech in long recordings.
            const LARGE_FILE_THRESHOLD: usize = 14_400_000;

            let mut resampled = if mono_samples.len() > LARGE_FILE_THRESHOLD
                || (checkpoint.is_some() && mono_samples.len() > self.sample_rate as usize * 60) {
                info!(
                    "Chunked sinc resampling {} samples from {}Hz to {}Hz (large file mode)",
                    mono_samples.len(),
                    self.sample_rate,
                    WHISPER_SAMPLE_RATE
                );
                chunked_resample(&mono_samples, self.sample_rate, WHISPER_SAMPLE_RATE, progress_callback, checkpoint)?
            } else {
                info!(
                    "Resampling {} samples from {}Hz to {}Hz",
                    mono_samples.len(),
                    self.sample_rate,
                    WHISPER_SAMPLE_RATE
                );
                if let Some(check) = checkpoint {
                    check()?;
                    // A failed conversion must not feed source-rate samples to
                    // the 16 kHz batch clock and replace a correctly timed meeting.
                    resample(&mono_samples, self.sample_rate, WHISPER_SAMPLE_RATE)?
                } else {
                    resample_audio(&mono_samples, self.sample_rate, WHISPER_SAMPLE_RATE)
                }
            };

            // Clamp after resampling: the sinc resampler can overshoot
            // slightly beyond [-1.0, 1.0] (Gibbs phenomenon), which causes
            // VAD to reject samples with "Float sample must be in the range -1.0 to 1.0"
            for block in resampled.chunks_mut(BLOCK) {
                if let Some(check) = checkpoint { check()?; }
                for s in block {
                    *s = s.clamp(-1.0, 1.0);
                }
            }
            Ok(resampled)
        } else {
            Ok(mono_samples)
        }
    }
}

/// Resample large audio files in fixed-size chunks through the sinc resampler.
///
/// Processes `input` in 60-second chunks using the high-quality sinc resampler
/// from [`resample_audio`], concatenating the results. This avoids the memory
/// spike of resampling the entire file at once while preserving anti-aliasing
/// quality that is critical for downstream VAD accuracy.
///
/// Chunked resampling with optional progress callback.
///
/// Resamples `input` in parallel 60-second chunks via [`rayon`], then merges
/// the results sequentially with a 100ms cross-fade to eliminate discontinuities
/// at chunk boundaries. Each chunk's [`resample`] call is independent and
/// CPU-bound, making this ideal for data parallelism.
///
/// Falls back to [`resample_audio`] (single-pass sinc) if any chunk fails.
#[cfg(test)]
fn chunked_resample_with_progress(
    input: &[f32],
    from_rate: u32,
    to_rate: u32,
    progress_callback: Option<ProgressCallback>,
) -> Vec<f32> {
    chunked_resample(input, from_rate, to_rate, progress_callback, None).unwrap()
}

pub(super) fn chunked_resample(
    input: &[f32],
    from_rate: u32,
    to_rate: u32,
    progress_callback: Option<ProgressCallback>,
    checkpoint: Option<&dyn Fn() -> Result<()>>,
) -> Result<Vec<f32>> {
    anyhow::ensure!(from_rate > 0 && to_rate > 0, "Invalid sample rate");
    if input.is_empty() || from_rate == to_rate {
        return Ok(input.to_vec());
    }

    // 60 seconds of audio at the source sample rate per chunk
    let chunk_samples = from_rate as usize * 60;
    // 100ms overlap in the input domain to cross-fade between chunks
    let overlap_input = from_rate as usize / 10;
    let ratio = to_rate as f64 / from_rate as f64;
    let overlap_output = (overlap_input as f64 * ratio) as usize;
    let estimated_output = (input.len() as f64 * ratio) as usize + 1024;

    // Build overlapping chunk boundaries
    let mut chunk_ranges: Vec<(usize, usize)> = Vec::new();
    let mut start = 0usize;
    while start < input.len() {
        let end = (start + chunk_samples + overlap_input).min(input.len());
        chunk_ranges.push((start, end));
        start += chunk_samples;
    }

    let total_chunks = chunk_ranges.len();
    info!(
        "Chunked sinc resampling: {} chunks of ~60s each with 100ms cross-fade ({} total samples)",
        total_chunks,
        input.len()
    );

    // Background batches use one chunk at a time. Parking the global Rayon
    // pool for a recording would also park unrelated work submitted there.
    let mut parallel = checkpoint.is_none().then(|| chunk_ranges.par_iter()
        .map(|&(start, end)| resample(&input[start..end], from_rate, to_rate))
        .collect::<Vec<_>>().into_iter());

    // Merge sequentially with cross-fade (order-dependent, must be serial)
    let mut output = Vec::with_capacity(estimated_output);
    for (chunk_idx, (start, end)) in chunk_ranges.into_iter().enumerate() {
        let result = if let Some(check) = checkpoint {
            check()?;
            resample(&input[start..end], from_rate, to_rate)
        } else {
            parallel.as_mut().unwrap().next().unwrap()
        };
        match result {
            Ok(resampled) => {
                if chunk_idx == 0 {
                    output.extend_from_slice(&resampled);
                } else {
                    // Cross-fade the overlap region with the tail of the previous output
                    let fade_len = overlap_output.min(resampled.len()).min(output.len());
                    if fade_len > 0 {
                        let out_start = output.len() - fade_len;
                        for i in 0..fade_len {
                            let t = i as f32 / fade_len as f32;
                            output[out_start + i] =
                                output[out_start + i] * (1.0 - t) + resampled[i] * t;
                        }
                        if fade_len < resampled.len() {
                            output.extend_from_slice(&resampled[fade_len..]);
                        }
                    } else {
                        output.extend_from_slice(&resampled);
                    }
                }
            }
            Err(e) => {
                if checkpoint.is_some() {
                    return Err(e);
                }
                warn!(
                    "Resampling failed on chunk {}/{}: {}, falling back to single-pass sinc resampler",
                    chunk_idx + 1,
                    total_chunks,
                    e
                );
                return Ok(resample_audio(input, from_rate, to_rate));
            }
        }

        if let Some(callback) = &progress_callback {
            let progress_pct = ((chunk_idx + 1) as f64 / total_chunks as f64) * 100.0;
            if (chunk_idx + 1) % 10 == 0 || chunk_idx + 1 == total_chunks {
                info!(
                    "Resampling progress: {}/{} chunks ({:.0}%)",
                    chunk_idx + 1,
                    total_chunks,
                    progress_pct
                );
            }
            callback(
                progress_pct as u32,
                &format!("Resampling audio: {:.0}%", progress_pct),
            );
        }
    }

    info!(
        "Chunked sinc resampling complete: {} -> {} samples",
        input.len(),
        output.len()
    );
    Ok(output)
}

#[cfg(test)]
fn normalize_audio_samples(mut samples: Vec<f32>) -> Vec<f32> {
    normalize_checked(&mut samples, None).unwrap();
    samples
}

fn normalize_checked(samples: &mut [f32], checkpoint: Option<&dyn Fn() -> Result<()>>) -> Result<()> {
    let mut peak = 1.0_f32;
    for block in samples.chunks(BLOCK) {
        if let Some(check) = checkpoint { check()?; }
        peak = block.iter().filter(|s| s.is_finite())
            .fold(peak, |max, sample| max.max(sample.abs()));
    }
    let scale = 1.0 / peak;
    for block in samples.chunks_mut(BLOCK) {
        if let Some(check) = checkpoint { check()?; }
        for sample in block {
            *sample = if sample.is_finite() { (*sample * scale).clamp(-1.0, 1.0) } else { 0.0 };
        }
    }
    Ok(())
}

/// Check if a file extension requires ffmpeg pre-conversion
fn needs_ffmpeg_conversion(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| FFMPEG_ONLY_EXTENSIONS.contains(&ext.to_lowercase().as_str()))
        .unwrap_or(false)
}

/// FFmpeg's stdout is a bounded pipe. When a job parks, the decoder fills the
/// pipe and stops until the very same worker resumes reading. No restarting at
/// a guessed timestamp, background conversion during a call or orphan on cancel.
pub(crate) fn ffmpeg_wav(
    input_path: &Path,
    mono_16k: bool,
    strict: bool,
    checkpoint: impl Fn() -> Result<()>,
) -> Result<tempfile::TempPath> {
    checkpoint()?;
    let ffmpeg_path = find_ffmpeg_path().ok_or_else(|| {
        anyhow!(
            "FFmpeg not found. FFmpeg is required to decode .{} files. \
             It will be downloaded automatically on next launch, or install it manually.",
            input_path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("this format")
        )
    })?;

    // Imported media may live in a read-only directory; conversion needs no rename.
    let mut temp_file = tempfile::Builder::new()
        .prefix(".meetily_decode_")
        .suffix(".wav")
        .tempfile()
        .map_err(|e| anyhow!("Failed to create temporary WAV file: {}", e))?;

    let mut command = Command::new(&ffmpeg_path);
    command.args(["-nostdin", "-loglevel", "error"]);
    if strict {
        command.arg("-xerror");
    }
    command.arg("-i").arg(input_path).arg("-vn");
    if mono_16k {
        command.args(["-ac", "1", "-ar", "16000"]);
    }
    command
        .args(["-c:a", "pcm_s16le", "-f", "wav", "pipe:1"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    // Hide console window on Windows
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let child = command
        .spawn()
        .map_err(|e| anyhow!("Failed to spawn ffmpeg process: {}", e))?;
    copy_ffmpeg_output(child, &mut temp_file, checkpoint)?;
    finish_wave_header(temp_file.as_file_mut())?;
    Ok(temp_file.into_temp_path())
}

// ChildStdout::read can block for the entire probe, or while FFmpeg is waiting
// on a slow source. Keep checkpoints on the owner's thread (including its
// scoped speaker state), even before the first audio packet is available.
fn copy_ffmpeg_output(
    child: Child,
    output: &mut impl Write,
    checkpoint: impl Fn() -> Result<()>,
) -> Result<()> {
    use std::sync::mpsc::{sync_channel, RecvTimeoutError};
    use std::time::Duration;

    struct Converter(Child);
    impl Drop for Converter {
        fn drop(&mut self) {
            // Child::kill is a no-op after a successful wait. On cancellation
            // or unwind, close the pipe *before* the scope joins the reader.
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    std::thread::scope(|scope| {
        let mut converter = Converter(child);
        let mut input = converter.0.stdout.take().ok_or_else(|| anyhow!("FFmpeg output unavailable"))?;
        let (sender, receiver) = sync_channel(1);
        let reader = std::thread::Builder::new()
            .name("ffmpeg-output".into())
            .spawn_scoped(scope, move || -> std::io::Result<()> {
                let mut block = vec![0; 64 * 1024];
                loop {
                    let size = input.read(&mut block)?;
                    if size == 0 || sender.send(block[..size].to_vec()).is_err() {
                        return Ok(());
                    }
                }
            })?;
        loop {
            checkpoint()?;
            match receiver.recv_timeout(Duration::from_millis(100)) {
                Ok(bytes) => output.write_all(&bytes)?,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
        reader.join().map_err(|_| anyhow!("FFmpeg output reader stopped unexpectedly"))??;
        let status = converter.0.wait()?;
        anyhow::ensure!(status.success(), "FFmpeg failed to decode the recording ({status}).");
        Ok(())
    })
}

// Non-seekable WAV writers leave both lengths as 0xffffffff. Repair them
// after streaming so the existing WAV readers see the actual duration.
fn finish_wave_header(file: &mut std::fs::File) -> Result<()> {
    let size = file.metadata()?.len();
    anyhow::ensure!(size >= 44 && size - 8 <= u32::MAX as u64, "Invalid FFmpeg WAV size");
    file.seek(SeekFrom::Start(4))?;
    file.write_all(&((size - 8) as u32).to_le_bytes())?;
    let mut pos = 12;
    while pos + 8 <= size {
        file.seek(SeekFrom::Start(pos))?;
        let mut header = [0; 8];
        file.read_exact(&mut header)?;
        if &header[..4] == b"data" {
            let len = size - pos - 8;
            anyhow::ensure!(len > 0, "FFmpeg produced empty audio");
            file.seek(SeekFrom::Start(pos + 4))?;
            file.write_all(&(len as u32).to_le_bytes())?;
            return Ok(());
        }
        let len = u32::from_le_bytes(header[4..].try_into()?) as u64;
        pos += 8 + len + (len & 1);
    }
    Err(anyhow!("FFmpeg produced an invalid WAV file"))
}

/// Decode an audio file (MP4, M4A, WAV, etc.) to raw samples
pub fn decode_audio_file(path: &Path) -> Result<DecodedAudio> {
    decode_audio_file_with_progress(path, None)
}

/// Decode an audio file with optional progress callback
pub fn decode_audio_file_with_progress(
    path: &Path,
    progress_callback: Option<ProgressCallback>,
) -> Result<DecodedAudio> {
    decode_checked(path, progress_callback, None, false)
}

pub(super) fn decode_checked(
    path: &Path,
    progress_callback: Option<ProgressCallback>,
    checkpoint: Option<&dyn Fn() -> Result<()>>,
    replacing_transcript: bool,
) -> Result<DecodedAudio> {
    if let Some(check) = checkpoint { check()?; }
    info!("Decoding audio file: {}", path.display());

    // OGG can contain Opus, which Symphonia cannot decode. FFmpeg handles both
    // Opus and Vorbis, alongside MKV, WebM, and WMA.
    // If the file is in a format Symphonia can't decode, use ffmpeg to convert
    // it to a temporary WAV file first, then decode the WAV with Symphonia.
    // The _temp_wav_guard keeps the temp file alive until decoding completes,
    // then auto-deletes it when dropped (even on error/panic).
    let (_temp_wav_guard, decode_path): (Option<tempfile::TempPath>, Cow<'_, Path>) =
        if needs_ffmpeg_conversion(path) {
            info!(
                "Format requires ffmpeg pre-conversion: .{}",
                path.extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("unknown")
            );
            if let Some(cb) = &progress_callback { cb(0, "Converting audio format with FFmpeg..."); }
            let temp_path = ffmpeg_wav(path, false, replacing_transcript, || {
                checkpoint.map_or(Ok(()), |check| check())
            })?;
            let wav_path = temp_path.to_path_buf();
            (Some(temp_path), Cow::Owned(wav_path))
        } else {
            (None, Cow::Borrowed(path))
        };

    // Open the file (use decode_path which may be the temp WAV)
    let file = std::fs::File::open(decode_path.as_ref())
        .map_err(|e| anyhow!("Failed to open audio file '{}': {}", decode_path.display(), e))?;

    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    // Set up format hint based on file extension
    let mut hint = Hint::new();
    if let Some(ext) = decode_path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }

    // Probe the file format
    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| anyhow!("Failed to probe audio format: {}", e))?;

    let mut format = probed.format;

    // Find the first audio track
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| anyhow!("No audio track found in file"))?;

    let track_id = track.id;

    // Get audio parameters
    let mut sample_rate = track
        .codec_params
        .sample_rate
        .ok_or_else(|| anyhow!("Unknown sample rate"))?;
    anyhow::ensure!(sample_rate > 0, "Invalid sample rate");

    let mut channels = track
        .codec_params
        .channels
        .map(|c| c.count() as u16)
        .unwrap_or(1);

    debug!(
        "Audio track: {}Hz, {} channels (from metadata)",
        sample_rate, channels
    );

    // Create the decoder
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| anyhow!("Failed to create decoder: {}", e))?;

    // Decode all packets
    let mut all_samples: Vec<f32> = Vec::new();
    let mut sample_buf: Option<SampleBuffer<f32>> = None;

    // n_frames uses the container time base. In particular, an HE-AAC
    // decoder may return a different sample rate from the track header.
    let expected_duration = track.codec_params.n_frames.map(|frames| {
        if let Some(base) = track.codec_params.time_base {
            let time = base.calc_time(frames);
            time.seconds as f64 + time.frac
        } else {
            frames as f64 / sample_rate as f64
        }
    });
    let expected_samples = expected_duration
        .map(|dur| (dur * sample_rate as f64 * channels as f64) as usize);

    let mut last_progress = 0u32;
    let mut packets = 0usize;

    loop {
        if packets % 128 == 0 {
            if let Some(check) = checkpoint { check()?; }
        }
        packets += 1;
        // Get the next packet
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(symphonia::core::errors::Error::IoError(ref e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                // Also returned when a file ends in the middle of a packet.
                // Check declared track duration before replacing saved text.
                break;
            }
            Err(e) => {
                if replacing_transcript {
                    return Err(anyhow!("Audio packet read failed: {e}"));
                }
                warn!("Error reading packet: {}", e);
                break;
            }
        };

        // Skip packets from other tracks
        if packet.track_id() != track_id {
            continue;
        }

        // Decode the packet
        match decoder.decode(&packet) {
            Ok(decoded) => {
                // Initialize sample buffer if needed
                if sample_buf.is_none() {
                    let spec = *decoded.spec();
                    let duration = decoded.capacity() as u64;
                    // HE-AAC's container rate can differ from the decoded AAC-LC
                    // core (upstream #608). All timing/resampling uses decoded Hz.
                    if spec.rate != sample_rate {
                        info!("Sample rate corrected: metadata={} decoded={}", sample_rate, spec.rate);
                        sample_rate = spec.rate;
                    }
                    // Detect actual channel count from decoded audio (metadata may be wrong/missing)
                    let actual_channels = spec.channels.count() as u16;
                    anyhow::ensure!(sample_rate > 0 && actual_channels > 0, "Invalid audio format");
                    if actual_channels != channels {
                        info!(
                            "Channel count corrected: metadata={} actual={} (using actual)",
                            channels, actual_channels
                        );
                        channels = actual_channels;
                    }
                    sample_buf = Some(SampleBuffer::<f32>::new(duration, spec));
                }

                // Copy samples to buffer
                if let Some(ref mut buf) = sample_buf {
                    buf.copy_interleaved_ref(decoded);
                    all_samples.extend_from_slice(buf.samples());
                }

                // Emit progress updates (every 10%)
                if let (Some(callback), Some(expected)) = (&progress_callback, expected_samples) {
                    let current_progress = ((all_samples.len() as f64 / expected as f64) * 100.0) as u32;
                    if current_progress >= last_progress + 10 && current_progress <= 100 {
                        last_progress = current_progress;
                        callback(current_progress, &format!("Decoding audio: {}%", current_progress));
                    }
                }
            }
            Err(e) => {
                if replacing_transcript {
                    return Err(anyhow!("Audio packet decode failed: {e}"));
                }
                warn!("Error decoding packet: {}", e);
                continue;
            }
        }
    }

    // Ensure we report 100% completion
    if let Some(callback) = &progress_callback {
        callback(100, "Decoding complete");
    }

    if all_samples.is_empty() {
        return Err(anyhow!("No audio samples decoded from file"));
    }

    let total_frames = all_samples.len() / channels as usize;
    let duration_seconds = total_frames as f64 / sample_rate as f64;
    if replacing_transcript {
        // WAV/FLAC carry sample counts; MP4 may include encoder padding.
        // Raw AAC/MP3 durations can be bitrate estimates, so don't use those
        // to reject a valid file. Imports keep their existing best-effort path.
        let extension = decode_path.extension().and_then(|v| v.to_str())
            .unwrap_or_default().to_ascii_lowercase();
        let tolerance = match extension.as_str() {
            "wav" | "flac" => Some(0.5 / sample_rate as f64),
            "mp4" | "m4a" => Some(0.25),
            _ => None,
        };
        if let (Some(expected), Some(tolerance)) = (expected_duration, tolerance) {
            anyhow::ensure!(
                duration_seconds + tolerance >= expected,
                "Recording ended early ({duration_seconds:.2}s decoded, {expected:.2}s expected)."
            );
        }
    }

    info!(
        "Decoded {} samples ({:.2}s) at {}Hz, {} channels",
        all_samples.len(),
        duration_seconds,
        sample_rate,
        channels
    );

    Ok(DecodedAudio {
        samples: all_samples,
        sample_rate,
        channels,
        duration_seconds,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retranscription_queue_can_cancel_while_ffmpeg_is_still_waiting_for_input() {
        use std::time::Duration;
        // Keep stdin open without writing any audio. If cancellation ever
        // waits for a stdout read, the safety timeout closes it and fails.
        let mut child = Command::new(find_ffmpeg_path().expect("FFmpeg required"))
            .args(["-loglevel", "error", "-f", "s16le", "-ar", "16000", "-i", "pipe:0",
                   "-f", "wav", "pipe:1"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn().unwrap();
        let input = child.stdin.take().unwrap();
        let (closed, stop) = std::sync::mpsc::channel();
        let writer = std::thread::spawn(move || {
            let result = stop.recv_timeout(Duration::from_secs(5));
            drop(input);
            result
        });
        let checks = std::cell::Cell::new(0);
        let result = copy_ffmpeg_output(child, &mut std::io::sink(), || {
            checks.set(checks.get() + 1);
            anyhow::ensure!(checks.get() < 3, "cancelled during probe");
            Ok(())
        });
        closed.send(()).unwrap();
        writer.join().unwrap().unwrap();
        assert_eq!(result.unwrap_err().to_string(), "cancelled during probe");
    }

    #[test]
    fn retranscription_queue_rejects_a_zero_rate_before_building_chunk_ranges() {
        assert!(chunked_resample(&[0.1], 0, 16_000, None, Some(&|| Ok(()))).is_err());
    }

    #[test]
    fn retranscription_queue_rejects_partial_eof_without_changing_import_decoding() {
        let ffmpeg = find_ffmpeg_path().unwrap();
        let directory = tempfile::tempdir().unwrap();
        for (name, options) in [
            ("audio.wav", &["-c:a", "pcm_s16le"][..]),
            ("audio.mp4", &["-c:a", "aac", "-movflags", "+faststart"][..]),
        ] {
            let input = directory.path().join(name);
            let output = Command::new(&ffmpeg)
                .args(["-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=4"])
                .args(options)
                .arg(&input)
                .output()
                .unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            let complete = decode_checked(&input, None, Some(&|| Ok(())), true).unwrap();
            assert!(complete.duration_seconds >= 3.99);
            let mut bytes = std::fs::read(&input).unwrap();
            bytes.truncate(bytes.len() / 2);
            if name.ends_with(".mp4") {
                // Keep a readable outer atom with a truncated sample table
                // payload. Otherwise probing fails before packet decoding.
                let at = bytes.windows(4).position(|window| window == b"mdat").unwrap() - 4;
                let size = (bytes.len() - at) as u32;
                bytes[at..at + 4].copy_from_slice(&size.to_be_bytes());
            }
            std::fs::write(&input, bytes).unwrap();
            assert!(decode_audio_file(&input).unwrap().duration_seconds < 3.0);
            let err = decode_checked(&input, None, Some(&|| Ok(())), true).unwrap_err();
            assert!(err.to_string().contains("ended early"), "{name}: {err}");
        }
    }

    #[test]
    fn decode_he_aac_uses_decoded_rate_and_preserves_duration() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/he_aac_48k_5s.m4a");
        let decoded = decode_audio_file(&path).expect("HE-AAC fixture");
        assert_eq!(decoded.sample_rate, 24000);
        assert!((decoded.duration_seconds - 5.16).abs() < 0.5);
        assert!((decoded.to_whisper_format().len() as f64 / 16000.0 - 5.16).abs() < 0.5);
        // An intact HE-AAC recording must also pass the replacement guard.
        // The container counts 48 kHz frames; the decoder emits 24 kHz PCM.
        let checked = decode_checked(&path, None, Some(&|| Ok(())), true).unwrap();
        assert_eq!(checked.sample_rate, decoded.sample_rate);
        assert_eq!(checked.samples, decoded.samples);
    }

    #[test]
    fn test_to_whisper_format_mono_16k() {
        // Already in correct format
        let audio = DecodedAudio {
            samples: vec![0.1, 0.2, 0.3],
            sample_rate: 16000,
            channels: 1,
            duration_seconds: 0.0001875,
        };

        let result = audio.to_whisper_format();
        assert_eq!(result.len(), 3);
    }

    #[test]
    fn test_to_whisper_format_stereo_to_mono() {
        // Stereo input
        let audio = DecodedAudio {
            samples: vec![0.2, 0.4, 0.6, 0.8], // 2 stereo frames
            sample_rate: 16000,
            channels: 2,
            duration_seconds: 0.000125,
        };

        let result = audio.to_whisper_format();
        assert_eq!(result.len(), 2); // Should be mono now
        // Average of (0.2, 0.4) = 0.3 and (0.6, 0.8) = 0.7
        assert!((result[0] - 0.3).abs() < 0.001);
        assert!((result[1] - 0.7).abs() < 0.001);
    }

    #[test]
    fn test_to_whisper_format_resamples_48k_to_16k() {
        // 48kHz mono input - should be downsampled to 16kHz
        // Use a larger sample to ensure resampler works correctly
        // 48000 samples at 48kHz = 1 second → 16000 samples at 16kHz
        let audio = DecodedAudio {
            samples: vec![0.5; 4800], // 0.1 seconds at 48kHz
            sample_rate: 48000,
            channels: 1,
            duration_seconds: 4800.0 / 48000.0,
        };

        let result = audio.to_whisper_format();
        // Output length should be approximately input_len / 3 (16000/48000 ratio)
        // 4800 / 3 = 1600
        assert!(!result.is_empty(), "Result should not be empty");
        assert!(result.len() > 1000 && result.len() < 2000,
            "Expected ~1600 samples, got {}", result.len());
    }

    #[test]
    fn test_chunked_resample_same_rate() {
        let input = vec![0.1, 0.2, 0.3, 0.4, 0.5];
        let result = chunked_resample_with_progress(&input, 16000, 16000, None);
        assert_eq!(result.len(), input.len());
        for (i, &sample) in result.iter().enumerate() {
            assert!((sample - input[i]).abs() < 0.001);
        }
    }

    #[test]
    fn test_chunked_resample_empty_input() {
        let input: Vec<f32> = vec![];
        let result = chunked_resample_with_progress(&input, 48000, 16000, None);
        assert!(result.is_empty());
    }

    #[test]
    fn test_chunked_resample_downsamples_correctly() {
        // 48kHz to 16kHz = 3x downsampling with a 2-second signal
        let input: Vec<f32> = (0..96000).map(|i| (i as f32 / 96000.0)).collect();
        let result = chunked_resample_with_progress(&input, 48000, 16000, None);

        // Output should be approximately 1/3 the length
        let expected_len = 96000.0 * (16000.0 / 48000.0);
        assert!(
            (result.len() as f64 - expected_len).abs() < 200.0,
            "Expected ~{} samples, got {}",
            expected_len,
            result.len()
        );
    }

    #[test]
    fn test_chunked_resample_preserves_signal_range() {
        // 1 second of sine wave at 44100Hz
        let input: Vec<f32> = (0..44100)
            .map(|i| (2.0 * std::f32::consts::PI * 440.0 * i as f32 / 44100.0).sin())
            .collect();
        let result = chunked_resample_with_progress(&input, 44100, 16000, None);

        for sample in &result {
            assert!(
                *sample >= -1.1 && *sample <= 1.1,
                "Sample {} out of expected range",
                sample
            );
        }
    }

    #[test]
    fn test_chunked_resample_matches_single_pass() {
        // Verify chunked output is close to single-pass for small files
        let input: Vec<f32> = (0..48000)
            .map(|i| (2.0 * std::f32::consts::PI * 300.0 * i as f32 / 48000.0).sin() * 0.5)
            .collect();

        let single_pass = resample_audio(&input, 48000, 16000);
        let chunked = chunked_resample_with_progress(&input, 48000, 16000, None);

        // Lengths should be very close
        let len_diff = (single_pass.len() as i64 - chunked.len() as i64).unsigned_abs();
        assert!(
            len_diff < 50,
            "Length mismatch: single_pass={}, chunked={}",
            single_pass.len(),
            chunked.len()
        );

        // Compare overlapping samples (allow some tolerance at chunk boundaries)
        let compare_len = single_pass.len().min(chunked.len());
        let mut max_diff = 0.0f32;
        for i in 0..compare_len {
            let diff = (single_pass[i] - chunked[i]).abs();
            max_diff = max_diff.max(diff);
        }
        // Chunk boundaries may introduce small discontinuities
        assert!(
            max_diff < 0.15,
            "Max sample difference too large: {}",
            max_diff
        );
    }

    #[test]
    fn test_decoded_audio_duration_calculation() {
        let audio = DecodedAudio {
            samples: vec![0.0; 48000], // 1 second at 48kHz mono
            sample_rate: 48000,
            channels: 1,
            duration_seconds: 1.0,
        };

        // Duration should be samples / sample_rate for mono
        let calculated_duration = audio.samples.len() as f64 / audio.sample_rate as f64;
        assert!((calculated_duration - audio.duration_seconds).abs() < 0.001);
    }

    #[test]
    fn test_decoded_audio_stereo_duration() {
        let audio = DecodedAudio {
            samples: vec![0.0; 96000], // 1 second at 48kHz stereo (2 channels)
            sample_rate: 48000,
            channels: 2,
            duration_seconds: 1.0,
        };

        // Duration should be samples / (sample_rate * channels) for stereo
        let frames = audio.samples.len() / audio.channels as usize;
        let calculated_duration = frames as f64 / audio.sample_rate as f64;
        assert!((calculated_duration - audio.duration_seconds).abs() < 0.001);
    }

    #[test]
    fn test_to_whisper_format_handles_large_file_threshold() {
        // Test that large files use chunked sinc resampling path
        // LARGE_FILE_THRESHOLD is 14_400_000 samples
        // We'll test with a smaller sample to verify the path selection logic works
        let audio = DecodedAudio {
            samples: vec![0.5; 1000], // Small file
            sample_rate: 48000,
            channels: 1,
            duration_seconds: 1000.0 / 48000.0,
        };

        let result = audio.to_whisper_format();
        // Should complete without error and produce valid output
        assert!(!result.is_empty());
        assert!(result.len() < 1000); // Downsampled
    }

    #[test]
    fn retranscription_queue_can_stop_during_conversion_and_keeps_one_normalization_peak() {
        let mut stereo = vec![1_f32; (BLOCK + 1) * 2];
        stereo[BLOCK * 2] = 3.0;
        let audio = DecodedAudio {
            samples: stereo, sample_rate: 16_000, channels: 2,
            duration_seconds: (BLOCK + 1) as f64 / 16_000.0,
        };
        let calls = std::cell::Cell::new(0);
        let check = || {
            calls.set(calls.get() + 1);
            anyhow::ensure!(calls.get() < 4, "stopped");
            Ok(())
        };
        assert_eq!(audio.convert(None, Some(&check)).unwrap_err().to_string(), "stopped");
        let converted = audio.convert(None, Some(&|| Ok(()))).unwrap();
        assert_eq!(converted.len(), BLOCK + 1);
        assert!(converted[..BLOCK].iter().all(|&s| s == 0.5));
        assert_eq!(converted[BLOCK], 1.0);
    }

    #[test]
    fn test_normalize_audio_samples_already_normalized() {
        let samples = vec![0.5, -0.5, 0.0, 0.9, -0.9];
        let result = normalize_audio_samples(samples.clone());
        // Should be unchanged (already in range)
        for (i, &s) in result.iter().enumerate() {
            assert!((s - samples[i]).abs() < 0.001);
        }
    }

    #[test]
    fn test_normalize_audio_samples_exceeds_range() {
        let samples = vec![0.5, -0.5, 2.0, -1.5]; // max_abs = 2.0
        let result = normalize_audio_samples(samples);
        // All samples should be scaled by 0.5 (1.0 / 2.0)
        assert!((result[0] - 0.25).abs() < 0.001);
        assert!((result[1] - -0.25).abs() < 0.001);
        assert!((result[2] - 1.0).abs() < 0.001);
        assert!((result[3] - -0.75).abs() < 0.001);
    }

    #[test]
    fn test_normalize_audio_samples_handles_nan() {
        let samples = vec![0.5, f32::NAN, 0.3];
        let result = normalize_audio_samples(samples);
        assert!((result[0] - 0.5).abs() < 0.001);
        assert_eq!(result[1], 0.0); // NaN replaced with 0
        assert!((result[2] - 0.3).abs() < 0.001);
    }

    #[test]
    fn test_normalize_audio_samples_handles_infinity() {
        let samples = vec![0.5, f32::INFINITY, -0.3];
        let result = normalize_audio_samples(samples);
        assert!((result[0] - 0.5).abs() < 0.001); // preserved
        assert_eq!(result[1], 0.0); // infinity → 0
        assert!((result[2] - (-0.3)).abs() < 0.001); // preserved
    }

    #[test]
    fn test_needs_ffmpeg_conversion() {
        assert!(needs_ffmpeg_conversion(Path::new("video.mkv")));
        assert!(needs_ffmpeg_conversion(Path::new("audio.webm")));
        assert!(needs_ffmpeg_conversion(Path::new("audio.wma")));
        // Case insensitive
        assert!(needs_ffmpeg_conversion(Path::new("meeting.MKV")));
        assert!(needs_ffmpeg_conversion(Path::new("audio.WMA")));
        assert!(needs_ffmpeg_conversion(Path::new("audio.WebM")));
        // Symphonia-native formats should NOT need ffmpeg
        assert!(!needs_ffmpeg_conversion(Path::new("audio.mp4")));
        assert!(!needs_ffmpeg_conversion(Path::new("audio.wav")));
        assert!(!needs_ffmpeg_conversion(Path::new("audio.mp3")));
        assert!(!needs_ffmpeg_conversion(Path::new("audio.flac")));
        assert!(needs_ffmpeg_conversion(Path::new("audio.ogg")));
        assert!(needs_ffmpeg_conversion(Path::new("audio.OGG")));
        assert!(!needs_ffmpeg_conversion(Path::new("audio.aac")));
        assert!(!needs_ffmpeg_conversion(Path::new("audio.m4a")));
        // No extension
        assert!(!needs_ffmpeg_conversion(Path::new("noext")));
    }

    #[test]
    fn ogg_opus_and_vorbis_decode_with_bundled_ffmpeg() {
        let ffmpeg = find_ffmpeg_path().expect("FFmpeg is required for the import regression test");
        let directory = tempfile::tempdir().unwrap();
        // FFmpeg's own Vorbis encoder (experimental, stereo only) exists in
        // every build; libvorbis is missing from some, e.g. Homebrew's, which
        // `find_ffmpeg_path` picks when tests run outside the app bundle.
        for (codec, extra) in [("libopus", &[][..]), ("vorbis", &["-strict", "-2", "-ac", "2"][..])] {
            let input = directory.path().join(format!("{codec}.OGG"));
            let output = Command::new(&ffmpeg)
                .args(["-f", "lavfi", "-i", "sine=frequency=440:duration=0.2", "-c:a", codec])
                .args(extra)
                .arg("-y")
                .arg(&input)
                .output()
                .unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            let decoded = decode_audio_file(&input).unwrap();
            assert!(decoded.duration_seconds > 0.1);
            assert!(decoded.samples.iter().any(|sample| sample.abs() > 0.001));
        }
    }
}
