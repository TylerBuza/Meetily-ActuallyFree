#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::sync::atomic::AtomicBool;
use std::sync::atomic::{AtomicU8, Ordering};
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::sync::mpsc::TrySendError;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use super::capture_worker::{capture_end_seconds, CaptureWorker};
#[cfg(windows)]
use super::capture_worker::wasapi_callback_time;
use std::sync::Arc;
use anyhow::Result;
use cpal::traits::StreamTrait;
use cpal::Stream;
use log::{error, info, warn};
use tokio::sync::mpsc;

use super::devices::{AudioDevice, get_device_and_config};
use super::pipeline::AudioCapture;
use super::recording_commands::is_stopping;
use super::recording_state::{RecordingState, DeviceType};
use super::capture::{AudioCaptureBackend, get_current_backend};

// A timed-out WASAPI teardown retains native ownership on its cleanup thread.
// Block new CPAL capture until it finishes rather than accumulating orphaned
// streams each time the user retries Start.
#[cfg(target_os = "windows")]
static NATIVE_CLEANUPS: once_cell::sync::Lazy<super::capture_worker::NativeCleanup> =
    once_cell::sync::Lazy::new(super::capture_worker::NativeCleanup::default);

#[cfg(target_os = "macos")]
use super::capture::CoreAudioCapture;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use super::recording_state::AudioError;

/// Stream backend implementation
pub enum StreamBackend {
    /// CPAL-based stream (ScreenCaptureKit or default)
    Cpal(Stream),
    /// CPAL callback only enqueues samples; native DSP and pipeline delivery
    /// run on a dedicated worker, which is drained before stopping the pipeline.
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    CpalWorker {
        stream: Stream,
        worker: CaptureWorker<CaptureFrame>,
    },
    #[cfg(all(test, any(windows, target_os = "macos")))]
    WorkerWithoutDevice(CaptureWorker<CaptureFrame>),
    /// Core Audio direct implementation (macOS only)
    #[cfg(target_os = "macos")]
    CoreAudio {
        task: Option<tokio::task::JoinHandle<()>>,
    },
    /// Windows Process Loopback stream (per-app)
    #[cfg(windows)]
    ProcessLoopback {
        stop_flag: Arc<std::sync::atomic::AtomicBool>,
        thread_handles: Vec<std::thread::JoinHandle<()>>,
    },
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
pub struct CaptureFrame {
    samples: Vec<f32>,
    timestamp: f64,
    muted: bool,
    // Samples known to have been dropped by this stream's bounded queue.
    missing_samples: usize,
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
impl CaptureFrame {
    fn enqueue(mut self, sender: &std::sync::mpsc::SyncSender<Self>, missing: &mut usize) -> bool {
        self.missing_samples = std::mem::take(missing);
        if let Err(TrySendError::Full(frame)) = sender.try_send(self) {
            *missing = frame.missing_samples.saturating_add(frame.samples.len());
            return false;
        }
        true
    }

    fn deliver(self, samples_per_second: usize, mut process: impl FnMut(&[f32], f64, bool)) {
        // Preserve short confirmed losses in source time before resampling.
        // Leave longer discontinuities to the mixer, bounding the allocation.
        if self.missing_samples > 0 && self.missing_samples <= samples_per_second / 10 {
            let gap_end = (self.timestamp - self.samples.len() as f64 / samples_per_second as f64).max(0.0);
            process(&vec![0.0; self.missing_samples], gap_end, true);
        }
        process(&self.samples, self.timestamp, self.muted);
    }
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
const CAPTURE_QUEUE_BLOCKS: usize = 256;

#[cfg(all(test, any(target_os = "macos", target_os = "windows")))]
mod queue_timing_tests {
    use super::CaptureFrame;
    use std::sync::mpsc::sync_channel;

    #[test]
    fn lost_eight_ms_packets_do_not_shift_later_audio_earlier() {
        // One real bounded queue, three isolated 8 ms losses on a stereo input.
        // The other track receives every packet. Compare sample positions,
        // not just file lengths (the mixer can pad equal-length tails).
        let (sender, rx) = sync_channel(1);
        let mut missing = 0;
        let mut reference = Vec::new();
        let mut captured = Vec::new();
        let mut gaps = Vec::new();
        let mut receive = || rx.recv().map(|frame: CaptureFrame| frame.deliver(96_000, |data, end, muted| {
            if muted { gaps.push((data.len(), (end * 96_000.0).round() as usize)); }
            captured.extend_from_slice(data);
        })).unwrap();
        for i in 0..50 {
            let samples = vec![(i + 1) as f32; 768];
            reference.extend_from_slice(&samples);
            let frame = CaptureFrame { samples, timestamp: (i + 1) as f64 * 0.008, muted: false, missing_samples: 0 };
            let accepted = frame.enqueue(&sender, &mut missing);
            assert_eq!(accepted, ![10, 21, 35].contains(&i));
            if ![9, 20, 34].contains(&i) { receive(); }
        }
        assert_eq!(gaps, [(768, 11 * 768), (768, 22 * 768), (768, 36 * 768)]);
        assert_eq!(captured.len(), reference.len());
        for i in 0..50 {
            let range = i * 768..(i + 1) * 768;
            if [10, 21, 35].contains(&i) { assert!(captured[range].iter().all(|&s| s == 0.0)); }
            else { assert_eq!(captured[range.clone()], reference[range]); }
        }
    }
}

// SAFETY: While Stream doesn't implement Send, we ensure it's only accessed
// from the same thread context by using spawn_blocking for operations that cross thread boundaries
unsafe impl Send for StreamBackend {}

// CPAL 0.15.3 queues PlayStream on Windows. Only a capture packet proves the
// WASAPI thread got past IAudioClient::Start; an error can arrive after play().
// This handshake is only for live microphone changes, including restoration.
// Idle render loopback can legitimately supply no packets at all.
struct WasapiMicStart {
    signal: std::sync::mpsc::SyncSender<Result<(), cpal::StreamError>>,
    result: std::sync::mpsc::Receiver<Result<(), cpal::StreamError>>,
}

impl WasapiMicStart {
    #[cfg(windows)]
    fn for_replacement(source: &DeviceType) -> Option<Self> {
        (*source == DeviceType::Microphone).then(|| {
            let (signal, result) = std::sync::mpsc::sync_channel(1);
            Self { signal, result }
        })
    }

    fn on_packet(start: Option<&Self>) -> impl FnMut(&[f32]) + Send + 'static {
        let mut signal = start.map(|start| start.signal.clone());
        move |samples| {
            // The device clock runs even when paused, muted or entirely quiet.
            if !samples.is_empty() {
                if let Some(signal) = signal.take() {
                    let _ = signal.try_send(Ok(()));
                }
            }
        }
    }

    fn wait(self, timeout: std::time::Duration) -> Result<()> {
        // Reconnect runs on the command's blocking thread. Bound the wait even
        // if a driver stalls and never calls either callback.
        drop(self.signal);
        self.result.recv_timeout(timeout).map_err(|reason| {
            anyhow::anyhow!("Could not confirm Windows microphone start: {reason}")
        })?.map_err(|error| anyhow::anyhow!("Windows microphone failed to start: {error}"))
    }
}

// CPAL can retain its disconnect listener even if build or play fails. A
// terminal callback and a live switch must claim the endpoint exclusively:
// checking a bool and then reporting an error could race installation of B.
struct StreamCallbacks(Arc<AtomicU8>, std::sync::Weak<RecordingState>);

impl StreamCallbacks {
    const OPENING: u8 = 0;
    const LIVE: u8 = 1;
    const CLOSED: u8 = 2;
    // Only Windows replacement loopbacks use these phases. A first packet
    // during open converts OUTPUT_OPENING to ordinary (confirmed) OPENING.
    const OUTPUT_OPENING: u8 = 3;
    const OUTPUT_PENDING: u8 = 4;
    const OUTPUT_FAILING: u8 = 5;
    const OUTPUT_FAILED: u8 = 6;

    fn opening() -> Self {
        Self(Arc::new(AtomicU8::new(Self::OPENING)), std::sync::Weak::new())
    }

    #[cfg(windows)]
    fn opening_output(state: &Arc<RecordingState>) -> Self {
        Self(Arc::new(AtomicU8::new(Self::OUTPUT_OPENING)), Arc::downgrade(state))
    }

    #[cfg(any(windows, target_os = "macos"))]
    fn live() -> Self {
        Self(Arc::new(AtomicU8::new(Self::LIVE)), std::sync::Weak::new())
    }

    fn activate(&self) -> Result<()> {
        anyhow::ensure!(
            self.0.fetch_update(Ordering::AcqRel, Ordering::Acquire, |phase| match phase {
                Self::OPENING => Some(Self::LIVE),
                Self::OUTPUT_OPENING => Some(Self::OUTPUT_PENDING),
                _ => None,
            }).is_ok(),
            "Audio endpoint failed while opening"
        );
        Ok(())
    }

    // CPAL delivers packets and errors on its WASAPI thread. Race only the
    // phase transition against publication/retirement, never wait for playback.
    fn accept_packet(phase: &AtomicU8, state: &RecordingState, samples: &[f32]) -> bool {
        // Stop claims the session before it can take the manager lock. Keep
        // RecordingState live for already enqueued frames, not new callbacks.
        if is_stopping() {
            return false;
        }
        match phase.load(Ordering::Acquire) {
            Self::OUTPUT_OPENING | Self::OUTPUT_PENDING if !samples.is_empty() => {
                match phase.fetch_update(Ordering::AcqRel, Ordering::Acquire, |current| match current {
                    Self::OUTPUT_OPENING => Some(Self::OPENING),
                    Self::OUTPUT_PENDING => Some(Self::LIVE),
                    _ => None,
                }) {
                    Ok(Self::OUTPUT_PENDING) => state.notify_output_changed(),
                    Ok(_) => {}
                    Err(_) => return false,
                }
                true
            }
            Self::OPENING | Self::LIVE => true,
            _ => false,
        }
    }

    // A failed pending loopback can be retried, but is not a rollback target.
    // Its callback finishes disabling the mixer lane before handing it back.
    fn retire_for_switch(&self) -> Result<bool> {
        self.0.fetch_update(Ordering::AcqRel, Ordering::Acquire, |phase| match phase {
            Self::LIVE | Self::OUTPUT_PENDING | Self::OUTPUT_FAILED => Some(Self::CLOSED),
            _ => None,
        }).map(|phase| phase != Self::OUTPUT_FAILED)
            .map_err(|_| anyhow::anyhow!("Audio endpoint already failed"))
    }

    fn output_status(&self) -> Option<OutputStatus> {
        match self.0.load(Ordering::Acquire) {
            Self::OUTPUT_PENDING => Some(OutputStatus::Pending),
            Self::LIVE => Some(OutputStatus::Confirmed),
            Self::OUTPUT_FAILING | Self::OUTPUT_FAILED => Some(OutputStatus::Failed),
            _ => None,
        }
    }

    fn claim_end(phase: &AtomicU8) -> bool {
        phase.swap(Self::CLOSED, Ordering::AcqRel) == Self::LIVE
    }

    fn retire(&self) -> bool {
        Self::claim_end(&self.0)
    }

    fn on_error(
        &self,
        capture: &Arc<AudioCapture>,
        start: Option<&WasapiMicStart>,
    ) -> impl FnMut(cpal::StreamError) + Send + 'static {
        let phase = self.0.clone();
        let output_state = self.1.clone();
        let mut failed = start.map(|start| start.signal.clone());
        // A retained listener should not keep the DSP and its senders alive.
        let capture = Arc::downgrade(capture);
        move |error| {
            if is_stopping() {
                // Still release a waiting mic opener. A terminal report here
                // would close pipeline input ahead of the Stop owner's drain.
                if let Some(signal) = failed.take() {
                    let _ = signal.try_send(Err(error));
                }
                return;
            }
            let previous = phase.fetch_update(Ordering::AcqRel, Ordering::Acquire, |phase| match phase {
                Self::OUTPUT_PENDING => Some(Self::OUTPUT_FAILING),
                Self::CLOSED | Self::OUTPUT_FAILED | Self::OUTPUT_FAILING => None,
                _ => Some(Self::CLOSED),
            });
            if previous == Ok(Self::OUTPUT_PENDING) {
                let Some(state) = output_state.upgrade() else { return };
                if matches!(state.active_capture_sources(), Some((true, _))) {
                    state.set_capture_active(DeviceType::System, false);
                    if phase.compare_exchange(Self::OUTPUT_FAILING, Self::OUTPUT_FAILED,
                        Ordering::AcqRel, Ordering::Acquire).is_ok() {
                        state.notify_output_changed();
                    }
                    return;
                }
                // Without a surviving mic this is a terminal recording error.
                if phase.compare_exchange(Self::OUTPUT_FAILING, Self::CLOSED,
                    Ordering::AcqRel, Ordering::Acquire).is_err() || !state.is_recording() {
                    return;
                }
            }
            if matches!(previous, Ok(Self::LIVE | Self::OUTPUT_PENDING)) {
                if let Some(capture) = capture.upgrade() {
                    capture.handle_stream_error(error);
                }
            } else if let Some(signal) = failed.take() {
                // Wake the switch owner for rollback. A retired listener's
                // receiver is already gone; it cannot reach a later attempt.
                let _ = signal.try_send(Err(error));
            }
        }
    }
}

impl Drop for StreamCallbacks {
    fn drop(&mut self) {
        // Also covers a build error after the native listener was registered.
        self.retire();
    }
}

/// Simplified audio stream wrapper with multi-backend support
pub struct AudioStream {
    callbacks: StreamCallbacks,
    device: Arc<AudioDevice>,
    backend: StreamBackend,
    /// Drained after the backend stops so a resampled tail reaches the pipeline.
    capture: Option<Arc<AudioCapture>>,
}

// SAFETY: AudioStream contains StreamBackend which we've marked as Send
unsafe impl Send for AudioStream {}

impl AudioStream {
    /// Create a new audio stream for the given device
    pub async fn create(
        device: Arc<AudioDevice>,
        state: Arc<RecordingState>,
        device_type: DeviceType,
        recording_sender: Option<mpsc::UnboundedSender<super::recording_state::AudioChunk>>,
    ) -> Result<Self> {
        // Get current backend from global config
        let backend_type = get_current_backend();
        Self::create_with_backend(device, state, device_type, recording_sender, backend_type).await
    }

    /// Create a new audio stream with explicit backend selection
    pub async fn create_with_backend(
        device: Arc<AudioDevice>,
        state: Arc<RecordingState>,
        device_type: DeviceType,
        recording_sender: Option<mpsc::UnboundedSender<super::recording_state::AudioChunk>>,
        backend_type: AudioCaptureBackend,
    ) -> Result<Self> {
        info!("🎵 Stream: Creating audio stream for device: {} with backend: {:?}, device_type: {:?}",
              device.name, backend_type, device_type);

        // For system audio devices, use the selected backend
        // For microphone devices, always use CPAL
        #[cfg(target_os = "macos")]
        let use_core_audio = device_type == DeviceType::System
            && backend_type == AudioCaptureBackend::CoreAudio;

        #[cfg(not(target_os = "macos"))]
        let use_core_audio = false;

        #[cfg(target_os = "macos")]
        info!("🎵 Stream: use_core_audio = {}, device_type == System: {}, backend == CoreAudio: {}",
              use_core_audio,
              device_type == DeviceType::System,
              backend_type == AudioCaptureBackend::CoreAudio);

        #[cfg(not(target_os = "macos"))]
        info!("🎵 Stream: use_core_audio = {}, device_type == System: {}",
              use_core_audio,
              device_type == DeviceType::System);

        #[cfg(target_os = "macos")]
        if use_core_audio {
            info!("🎵 Stream: Using Core Audio backend (cidre) for system audio");
            return Self::create_core_audio_stream(device, state, device_type, recording_sender).await;
        }

        // Default path: use CPAL
        #[cfg(target_os = "macos")]
        let backend_name = if backend_type == AudioCaptureBackend::ScreenCaptureKit {
            "ScreenCaptureKit"
        } else {
            "CPAL (default)"
        };

        #[cfg(not(target_os = "macos"))]
        let backend_name = "CPAL";

        info!("🎵 Stream: Using CPAL backend ({}) for device: {}", backend_name, device.name);
        Self::create_cpal_stream(device, state, device_type, recording_sender, false).await
    }

    /// Create a CPAL-based stream (ScreenCaptureKit on macOS)
    async fn create_cpal_stream(
        device: Arc<AudioDevice>,
        state: Arc<RecordingState>,
        device_type: DeviceType,
        recording_sender: Option<mpsc::UnboundedSender<super::recording_state::AudioChunk>>,
        replacement: bool,
    ) -> Result<Self> {
        info!("Creating CPAL stream for device: {}", device.name);

        #[cfg(target_os = "windows")]
        anyhow::ensure!(!NATIVE_CLEANUPS.is_pending(),
            "Previous Windows audio cleanup is still running; retry recording shortly");

        // Discovery, setup and the native build can each outlive a concurrent
        // Stop. Keep checking before handing off to the next native operation.
        let check_open = || {
            anyhow::ensure!(state.is_recording() && !is_stopping(), "Recording ended during audio setup");
            Ok(())
        };
        check_open()?;
        let (cpal_device, config) = get_device_and_config(&device).await?;
        check_open()?;

        info!("Audio config - Sample rate: {}, Channels: {}, Format: {:?}",
              config.sample_rate().0, config.channels(), config.sample_format());

        // Create audio capture processor
        #[cfg(windows)]
        let start = if replacement { WasapiMicStart::for_replacement(&device_type) } else { None };
        #[cfg(not(windows))]
        let start = None;
        #[cfg(windows)]
        let callbacks = if replacement && device_type == DeviceType::System {
            StreamCallbacks::opening_output(&state)
        } else {
            StreamCallbacks::opening()
        };
        #[cfg(not(windows))]
        let callbacks = {
            let _ = replacement;
            StreamCallbacks::opening()
        };
        let capture = Arc::new(AudioCapture::new(
            device.clone(),
            state.clone(),
            config.sample_rate().0,
            config.channels(),
            device_type.clone(),
            recording_sender,
        ));

        #[cfg(any(target_os = "macos", target_os = "windows"))]
        let capture_worker = if cfg!(target_os = "windows") || device_type == DeviceType::Microphone {
            let overflowed = Arc::new(AtomicBool::new(false));
            let worker_overflowed = overflowed.clone();
            let worker_capture = capture.clone();
            let worker_state = state.clone();
            let mut reported_overflow = false;
            let source = device_type.clone();
            let samples_per_second = usize::from(config.channels()) * config.sample_rate().0 as usize;
            let worker = CaptureWorker::spawn(CAPTURE_QUEUE_BLOCKS, move |frame: CaptureFrame| {
                frame.deliver(samples_per_second, |samples, timestamp, muted|
                    worker_capture.process_audio_data_at(samples, timestamp, muted));
                if worker_overflowed.swap(false, Ordering::Relaxed) && !reported_overflow && !is_stopping() {
                    warn!("{:?} processing queue overflowed; some audio was lost", source);
                    worker_state.report_error(AudioError::BufferOverflow);
                    reported_overflow = true;
                }
            })?;
            Some((worker, overflowed))
        } else {
            None
        };

        // Windows CPAL and macOS mic callbacks only enqueue blocks. Stateful DSP and
        // pipeline delivery belong to the worker. CPAL timestamps describe the
        // first captured sample, whereas the mixer consumes block-end seconds.
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        let mut on_samples: Box<dyn FnMut(&[f32], &cpal::InputCallbackInfo) + Send> = if let Some((worker, overflowed)) = &capture_worker {
            let sender = worker.sender();
            let overflowed = overflowed.clone();
            let state = state.clone();
            let sample_rate = config.sample_rate().0;
            let channels = config.channels();
            let mut missing_samples = 0usize;
            #[cfg(windows)]
            let mut previous_callback = None;
            Box::new(move |samples, info| {
                if !state.is_recording() || state.is_paused() {
                    missing_samples = 0;
                    #[cfg(windows)]
                    {
                        previous_callback = None;
                    }
                    return;
                }
                let times = info.timestamp();
                let elapsed = state.active_elapsed().unwrap_or_default();
                #[cfg(windows)]
                let elapsed = wasapi_callback_time(
                    &mut previous_callback,
                    times.callback,
                    elapsed,
                    cpal::StreamInstant::duration_since,
                );
                let timestamp = capture_end_seconds(
                    elapsed.as_secs_f64(),
                    samples.len(), channels, sample_rate,
                    times.callback.duration_since(&times.capture),
                );
                let frame = CaptureFrame {
                    samples: samples.to_vec(),
                    timestamp,
                    muted: state.is_audio_source_muted(&device_type),
                    missing_samples: 0,
                };
                if !frame.enqueue(&sender, &mut missing_samples) {
                    overflowed.store(true, Ordering::Relaxed);
                }
            })
        } else {
            let capture = capture.clone();
            let state = state.clone();
            let sample_rate = config.sample_rate().0;
            let channels = config.channels();
            Box::new(move |samples, info| {
                let times = info.timestamp();
                let timestamp = capture_end_seconds(
                    state.get_active_recording_duration().unwrap_or(0.0),
                    samples.len(), channels, sample_rate,
                    times.callback.duration_since(&times.capture),
                );
                capture.process_audio_data_at(samples, timestamp, state.is_audio_source_muted(&device_type));
            })
        };
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let on_samples: Arc<dyn Fn(&[f32], &cpal::InputCallbackInfo) + Send + Sync> = {
            let capture = capture.clone();
            Arc::new(move |samples, _| capture.process_audio_data(samples))
        };

        let callback_state = state.clone();
        let phase = callbacks.0.clone();
        let mut first_packet = WasapiMicStart::on_packet(start.as_ref());
        check_open()?;
        let stream = super::cpal_input::open(
            &cpal_device, &config,
            move |samples, info| {
                // A stopping mic opener must wake even when no more frames
                // may enter the worker. Loopback has no first-packet waiter.
                first_packet(samples);
                if StreamCallbacks::accept_packet(&phase, &callback_state, samples) {
                    on_samples(samples, info);
                }
            },
            callbacks.on_error(&capture, start.as_ref()),
        )?;

        // Once a handle exists, unwind through bounded Stop rather than
        // dropping a WASAPI handle on the command thread.
        let played = check_open()
            .and_then(|_| stream.play().map_err(anyhow::Error::from))
            .and_then(|_| check_open());
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        let backend = match capture_worker {
            Some((worker, _)) => StreamBackend::CpalWorker { stream, worker },
            None => StreamBackend::Cpal(stream),
        };
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let backend = StreamBackend::Cpal(stream);
        Self { callbacks, device, backend, capture: Some(capture) }.finish_cpal_open(played, start)
    }

    fn finish_cpal_open(self, played: Result<()>, start: Option<WasapiMicStart>) -> Result<Self> {
        let started = played.and_then(|_| match start {
            Some(start) => start.wait(std::time::Duration::from_secs(2)),
            None => Ok(()),
        });
        // A disconnect during open belongs to this attempt, not the recording.
        // Let the switch owner restore the previous endpoint if possible.
        if let Err(error) = started.and_then(|_| {
            anyhow::ensure!(!is_stopping(), "Recording ended during audio setup");
            self.callbacks.activate()
        }) {
            if let Err(cleanup) = self.stop() {
                anyhow::bail!("{error}; failed to close the new endpoint: {cleanup}");
            }
            return Err(error);
        }
        info!("CPAL stream opened for device: {}", self.device.name);
        Ok(self)
    }

    /// Create a Core Audio stream (macOS only)
    #[cfg(target_os = "macos")]
    async fn create_core_audio_stream(
        device: Arc<AudioDevice>,
        state: Arc<RecordingState>,
        device_type: DeviceType,
        recording_sender: Option<mpsc::UnboundedSender<super::recording_state::AudioChunk>>,
    ) -> Result<Self> {
        Self::create_core_audio_stream_with_process(device, state, device_type, recording_sender, None).await
    }

    /// Create a Core Audio stream optionally targeting a specific process PID (macOS only)
    #[cfg(target_os = "macos")]
    async fn create_core_audio_stream_with_process(
        device: Arc<AudioDevice>,
        state: Arc<RecordingState>,
        device_type: DeviceType,
        recording_sender: Option<mpsc::UnboundedSender<super::recording_state::AudioChunk>>,
        target_pid: Option<u32>,
    ) -> Result<Self> {
        info!("🔊 Stream: Creating Core Audio stream (target_pid: {:?}) for device: {}", target_pid, device.name);

        // Create Core Audio capture
        info!("🔊 Stream: Calling CoreAudioCapture::new_with_process()...");
        let capture_impl = CoreAudioCapture::new_with_process(target_pid)
            .map_err(|e| {
                error!("❌ Stream: CoreAudioCapture::new_with_process failed: {}", e);
                anyhow::anyhow!("Failed to create Core Audio capture: {}", e)
            })?;

        info!("✅ Stream: CoreAudioCapture created, starting the recording tap...");
        anyhow::ensure!(state.is_recording() && !is_stopping(), "Recording ended during audio setup");
        let core_stream = capture_impl.stream_with_state(Some(state.clone()))
            .map_err(|e| {
                error!("❌ Stream: starting the recording tap failed: {}", e);
                anyhow::anyhow!("Failed to create Core Audio stream: {}", e)
            })?;

        let sample_rate = core_stream.sample_rate();
        info!("✅ Stream: Core Audio stream created with sample rate: {} Hz", sample_rate);

        // Create audio capture processor for pipeline integration
        // CRITICAL: Core Audio tap is MONO (with_mono_global_tap_excluding_processes)
        let state_for_stream = state.clone();
        let capture = Arc::new(AudioCapture::new(
            device.clone(),
            state.clone(),
            sample_rate,
            1, // Core Audio tap is MONO (not stereo!)
            device_type,
            recording_sender,
        ));

        // Spawn task to process Core Audio stream samples
        // The stream needs to be polled continuously to produce samples
        let device_name = device.name.clone();
        info!("🔊 Stream: Spawning tokio task to poll Core Audio stream...");
        let callbacks = StreamCallbacks::live();
        let phase = callbacks.0.clone();
        let task = tokio::spawn({
            let capture = capture.clone();
            let mut stream = core_stream;

            async move {
                use futures_util::StreamExt;

                let mut buffer = Vec::new();
                let mut frame_count = 0;
                let frames_per_chunk = 1024; // Process in chunks of 1024 samples
                let mut terminal_error_reported = false;
                let mut stalled = false;

                info!("✅ Stream: Core Audio processing task started for {}", device_name);

                let mut _sample_count = 0u64;
                loop {
                    let sample = match tokio::time::timeout(
                        tokio::time::Duration::from_secs(5),
                        stream.next(),
                    )
                    .await
                    {
                        Ok(Some(sample)) => {
                            if stalled {
                                info!("Core Audio callbacks resumed for {}", device_name);
                                stalled = false;
                            }
                            sample
                        }
                        Ok(None) => break,
                        Err(_) => {
                            if !state_for_stream.is_recording() || is_stopping() {
                                break;
                            }
                            // A stalled system tap must not end the meeting: the
                            // microphone keeps recording, the user is warned once
                            // per stall, and samples resume if the tap recovers.
                            if !stalled {
                                warn!(
                                    "Core Audio delivered no samples for 5 s on {}; continuing with the microphone",
                                    device_name
                                );
                                state_for_stream.report_warning(AudioError::SystemCaptureStalled);
                                stalled = true;
                            }
                            continue;
                        }
                    };
                    let current_sample_rate = stream.sample_rate();
                    if current_sample_rate != sample_rate {
                        error!(
                            "Core Audio sample rate changed during recording: {} -> {} Hz",
                            sample_rate, current_sample_rate
                        );
                        if !is_stopping() && StreamCallbacks::claim_end(&phase) {
                            state_for_stream.report_error(AudioError::SampleRateUnsupported);
                        }
                        terminal_error_reported = true;
                        break;
                    }
                    _sample_count += 1;
                    // if _sample_count % 48000 == 0 {
                    //     info!("📊 Stream: Received {} samples from Core Audio stream", _sample_count);
                    // }

                    buffer.push(sample);
                    frame_count += 1;

                    // Process when we have enough samples
                    if frame_count >= frames_per_chunk {
                        capture.process_audio_data(&buffer);
                        buffer.clear();
                        frame_count = 0;
                    }
                }

                // Process any remaining samples
                if !buffer.is_empty() {
                    capture.process_audio_data(&buffer);
                }

                if !terminal_error_reported && state_for_stream.is_recording() && !is_stopping()
                    && StreamCallbacks::claim_end(&phase)
                {
                    error!("Core Audio stream ended unexpectedly for {}", device_name);
                    state_for_stream.report_error(AudioError::SystemCaptureEnded);
                }

                info!("⚠️ Stream: Core Audio processing task ended for {}", device_name);
            }
        });

        info!("✅ Stream: Core Audio stream fully initialized for device: {}", device.name);

        Ok(Self {
            callbacks,
            device: device.clone(),
            backend: StreamBackend::CoreAudio {
                task: Some(task),
            },
            capture: Some(capture),
        })
    }

    /// Create a per-application audio stream targeting multiple or single applications
    pub async fn create_per_app_stream(
        targets: Vec<crate::audio::recording_preferences::PerAppTarget>,
        state: Arc<RecordingState>,
        _device_type: DeviceType,
        recording_sender: Option<mpsc::UnboundedSender<super::recording_state::AudioChunk>>,
    ) -> Result<Self> {
        info!("🎯 Creating per-app audio stream for {} target(s)", targets.len());

        #[cfg(target_os = "windows")]
        anyhow::ensure!(!NATIVE_CLEANUPS.is_pending(),
            "Previous Windows audio cleanup is still running; retry recording shortly");

        #[cfg(target_os = "macos")]
        if targets.len() > 1 {
            anyhow::bail!("macOS currently supports one selected app at a time. Select one app or use all computer audio.");
        }

        let mut running_targets = Vec::new();
        for target in &targets {
            if let Some(pid) = crate::audio::capture::per_app::find_pid_for_app(&target.executable) {
                info!("🎯 Found active PID {} for target app '{}' ({})", pid, target.name, target.executable);
                running_targets.push((target.name.clone(), pid));
            } else {
                warn!("⚠️ Target app '{}' ({}) is not currently running", target.name, target.executable);
            }
        }

        if running_targets.is_empty() {
            let target_summary: Vec<String> = targets.iter().map(|t| format!("{} ({})", t.name, t.executable)).collect();
            return Err(anyhow::anyhow!(
                "None of the target applications are currently running: {}. Please launch at least one application before recording.",
                target_summary.join(", ")
            ));
        }

        let display_names: Vec<String> = running_targets.iter().map(|(name, _)| name.clone()).collect();
        let device = Arc::new(AudioDevice {
            name: format!("App Audio: {}", display_names.join(", ")),
            device_type: super::devices::DeviceType::Output,
        });

        #[cfg(windows)]
        {
            let stop_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let capture_device = device.clone();
            let capture_stop = stop_flag.clone();
            let thread_handles = tokio::task::spawn_blocking(move || {
                crate::audio::capture::per_app::windows_loopback::start_multi_process_loopback(
                    capture_device,
                    state,
                    recording_sender,
                    running_targets,
                    capture_stop,
                )
            }).await??;

            Ok(Self {
                callbacks: StreamCallbacks::live(),
                device,
                backend: StreamBackend::ProcessLoopback {
                    stop_flag,
                    thread_handles,
                },
                capture: None,
            })
        }

        #[cfg(target_os = "macos")]
        {
            let first_pid = running_targets[0].1;
            Self::create_core_audio_stream_with_process(
                device,
                state,
                _device_type,
                recording_sender,
                Some(first_pid),
            ).await
        }

        #[cfg(not(any(windows, target_os = "macos")))]
        {
            let _ = (state, _device_type, recording_sender);
            Err(anyhow::anyhow!("Per-app audio recording is only supported on Windows and macOS."))
        }
    }

    /// Get device info
    pub fn device(&self) -> &AudioDevice {
        &self.device
    }

    /// Stop the stream
    pub fn stop(self) -> Result<()> {
        self.callbacks.retire();
        #[cfg(target_os = "windows")]
        {
            // WASAPI's public Stream drop joins its native thread without a
            // timeout. Own that drop off the caller, with explicit completion
            // and a guard that keeps new capture blocked while cleanup lives.
            return NATIVE_CLEANUPS.run(move || self.stop_inner().map_err(|error| error.to_string()),
                std::time::Duration::from_secs(3)).map_err(anyhow::Error::msg);
        }
        #[cfg(not(target_os = "windows"))]
        self.stop_inner()
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    fn stop_worker(mut worker: CaptureWorker<CaptureFrame>) -> Result<()> {
        // A macOS disconnect listener can retain the callback and its sender.
        // Bound the drain independently; on timeout DSP may still own capture.
        worker.stop(std::time::Duration::from_secs(2)).map_err(|error| {
            anyhow::anyhow!("Capture worker shutdown failed ({:?}); queued audio may be incomplete", error)
        })
    }

    fn stop_inner(self) -> Result<()> {
        info!("Stopping audio stream for device: {}", self.device.name);

        match self.backend {
            StreamBackend::Cpal(stream) => {
                // CRITICAL: Pause the stream first to stop callbacks immediately
                // This ensures closures stop executing before we drop the stream,
                // allowing Arc references captured in callbacks to be released
                if let Err(e) = stream.pause() {
                    warn!("Failed to pause stream before drop: {}", e);
                }
                info!("Stream paused, now dropping to release callbacks");
                drop(stream);
            }
            #[cfg(any(target_os = "macos", target_os = "windows"))]
            StreamBackend::CpalWorker { stream, worker } => {
                if let Err(error) = stream.pause() {
                    warn!("Failed to pause capture stream: {}", error);
                }
                drop(stream);
                Self::stop_worker(worker)?;
            }
            #[cfg(all(test, any(windows, target_os = "macos")))]
            StreamBackend::WorkerWithoutDevice(worker) => Self::stop_worker(worker)?,
            #[cfg(target_os = "macos")]
            StreamBackend::CoreAudio { task } => {
                // Abort the processing task and wait briefly for cleanup
                if let Some(task_handle) = task {
                    info!("Aborting Core Audio task...");
                    task_handle.abort();
                    // Give the runtime a moment to clean up the aborted task
                    // This helps ensure Arc references in the closure are dropped
                    std::thread::sleep(std::time::Duration::from_millis(50));
                    info!("Core Audio task aborted");
                }
            }
            #[cfg(windows)]
            StreamBackend::ProcessLoopback { stop_flag, thread_handles } => {
                info!("Stopping Windows process loopback stream(s)...");
                stop_flag.store(true, std::sync::atomic::Ordering::Relaxed);
                for handle in thread_handles {
                    let _ = handle.join();
                }
                info!("Windows process loopback stream(s) stopped");
            }
        }

        // The caller clears the pipeline sender only after stream teardown.
        if let Some(capture) = self.capture {
            capture.drain()?;
        }

        // Explicitly drop self.device Arc reference
        drop(self.device);
        info!("Audio stream stopped and device reference dropped");
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OutputStatus {
    Pending,
    Confirmed,
    Failed,
}

/// Snapshot for the picker. A confirmed rollback is *not* a successful switch.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct OutputSwitch {
    pub session_id: u64,
    pub attempt_id: u64,
    pub device_name: String,
    pub restoring: bool,
    pub status: OutputStatus,
}

struct OutputAttempt {
    id: u64,
    device: Arc<AudioDevice>,
    restoring: bool,
}

/// Audio stream manager for handling multiple streams
pub struct AudioStreamManager {
    microphone_stream: Option<AudioStream>,
    system_stream: Option<(SystemScope, AudioStream)>,
    output_attempt: Option<OutputAttempt>,
    state: Arc<RecordingState>,
}

// The live tap owns the resolved processes. Its display name is not a device,
// and resolving the saved apps again could pick up a different set of PIDs.
enum SystemScope {
    ChosenApps,
    Output,
}

// SAFETY: AudioStreamManager contains AudioStream which we've marked as Send
unsafe impl Send for AudioStreamManager {}

impl AudioStreamManager {
    pub fn new(state: Arc<RecordingState>) -> Self {
        Self {
            microphone_stream: None,
            system_stream: None,
            output_attempt: None,
            state,
        }
    }

    fn install_microphone(&mut self, stream: AudioStream) {
        self.state.set_microphone_device(stream.device.clone());
        self.state.set_capture_active(DeviceType::Microphone, true);
        self.microphone_stream = Some(stream);
    }

    fn install_system(&mut self, stream: AudioStream, scope: SystemScope) {
        self.state.set_system_device(stream.device.clone());
        self.state.set_capture_active(DeviceType::System, true);
        // An error can win immediately after activate(), before publication.
        // Recheck after setting the flag so installation cannot undo the loss.
        if stream.callbacks.output_status() == Some(OutputStatus::Failed) {
            self.state.set_capture_active(DeviceType::System, false);
        }
        self.system_stream = Some((scope, stream));
    }

    pub(super) fn output_switch(&self) -> Option<OutputSwitch> {
        let attempt = self.output_attempt.as_ref()?;
        if !self.state.is_recording() || is_stopping() {
            return None;
        }
        let status = match &self.system_stream {
            Some((SystemScope::Output, stream)) => stream.callbacks.output_status()?,
            Some((SystemScope::ChosenApps, _)) => return None,
            None => OutputStatus::Failed, // Both opens failed synchronously.
        };
        Some(OutputSwitch {
            session_id: self.state.session_id(),
            attempt_id: attempt.id,
            device_name: attempt.device.name.clone(),
            restoring: attempt.restoring,
            status,
        })
    }

    /// Start audio streams with optional per-app audio capture for system sound
    pub async fn start_streams_with_per_app(
        &mut self,
        microphone_device: Option<Arc<AudioDevice>>,
        system_device: Option<Arc<AudioDevice>>,
        per_app_targets: Option<Vec<crate::audio::recording_preferences::PerAppTarget>>,
        recording_sender: Option<mpsc::UnboundedSender<super::recording_state::AudioChunk>>,
    ) -> Result<()> {
        use super::capture::get_current_backend;
        let backend = get_current_backend();
        info!("🎙️ Starting audio streams with backend: {:?}, per-app: {:?}", backend, per_app_targets.is_some());

        // Start microphone stream
        if let Some(mic_device) = microphone_device {
            info!("🎤 Creating microphone stream: {} (always uses CPAL)", mic_device.name);
            match AudioStream::create(mic_device, self.state.clone(), DeviceType::Microphone, recording_sender.clone()).await {
                Ok(stream) => {
                    self.install_microphone(stream);
                    info!("✅ Microphone stream created successfully");
                }
                Err(e) => {
                    error!("❌ Failed to create microphone stream: {}", e);
                    self.state.finish_capture_setup();
                    return Err(e);
                }
            }
        } else {
            info!("ℹ️ No microphone device specified, skipping microphone stream");
        }

        // Start system audio stream or per-app stream
        if let Some(targets) = per_app_targets {
            info!("🎯 Creating per-app audio stream for {} target(s)", targets.len());
            match AudioStream::create_per_app_stream(
                targets,
                self.state.clone(),
                DeviceType::System,
                recording_sender.clone(),
            ).await {
                Ok(stream) => {
                    self.install_system(stream, SystemScope::ChosenApps);
                    info!("✅ Per-app audio stream created for targets");
                }
                Err(e) => {
                    warn!("⚠️ Failed to create per-app audio stream: {}", e);
                    self.state.finish_capture_setup();
                    return Err(e);
                }
            }
        } else if let Some(sys_device) = system_device {
            info!("🔊 Creating system audio stream: {} (backend: {:?})", sys_device.name, backend);
            match AudioStream::create(sys_device, self.state.clone(), DeviceType::System, recording_sender.clone()).await {
                Ok(stream) => {
                    self.install_system(stream, SystemScope::Output);
                    info!("✅ System audio stream created with {:?} backend", backend);
                }
                Err(e) => {
                    warn!("⚠️ Failed to create system audio stream: {}", e);
                    // Don't fail if only system audio fails
                }
            }
        } else {
            info!("ℹ️ No system device specified, skipping system audio stream");
        }

        // Ensure at least one stream was created
        if self.microphone_stream.is_none() && self.system_stream.is_none() {
            self.state.finish_capture_setup();
            return Err(anyhow::anyhow!("No audio streams could be created"));
        }

        self.state.finish_capture_setup();
        Ok(())
    }

    /// Start audio streams for the given devices
    pub async fn start_streams(
        &mut self,
        microphone_device: Option<Arc<AudioDevice>>,
        system_device: Option<Arc<AudioDevice>>,
        recording_sender: Option<mpsc::UnboundedSender<super::recording_state::AudioChunk>>,
    ) -> Result<()> {
        self.start_streams_with_per_app(microphone_device, system_device, None, recording_sender).await
    }

    pub(super) async fn replace_endpoint(&mut self, device: Arc<AudioDevice>, attempt_id: u64) -> Result<()> {
        let state = self.state.clone();
        self.replace_endpoint_with(device, attempt_id, is_stopping, |device, source| {
            #[cfg(windows)]
            {
                AudioStream::create_cpal_stream(device, state.clone(), source, None, true)
            }
            #[cfg(not(windows))]
            AudioStream::create(device, state.clone(), source, None)
        }).await
    }

    fn fail_switch(&mut self, error: anyhow::Error, allowed: impl Fn() -> bool) -> anyhow::Error {
        if !allowed() {
            return error;
        }
        // Still under the command's exclusive manager ownership. Drain the
        // remaining lane through normal bounded Stop before report_error closes
        // pipeline input. Its callback schedules final save after we return.
        let cleanup = self.stop_streams();
        if allowed() {
            self.state.report_error(super::recording_state::AudioError::StreamFailed);
        }
        match cleanup {
            Ok(()) => error,
            Err(cleanup) => anyhow::anyhow!("{error}; remaining audio cleanup failed: {cleanup}"),
        }
    }

    async fn replace_endpoint_with<F>(
        &mut self,
        device: Arc<AudioDevice>,
        attempt_id: u64,
        stopping: impl Fn() -> bool,
        mut open: impl FnMut(Arc<AudioDevice>, DeviceType) -> F,
    ) -> Result<()>
    where
        F: std::future::Future<Output = Result<AudioStream>>,
    {
        use super::devices::DeviceType::{Input, Output};
        // The command holds the manager across discovery, stop and open.
        // Explicit Stop can therefore own shutdown while state is still live.
        let state = self.state.clone();
        let allowed = || state.is_recording() && !stopping();
        anyhow::ensure!(allowed(), "Recording not active");
        let current = match device.device_type {
            Input => self.microphone_stream.as_ref(),
            Output => match self.system_stream.as_ref() {
                Some((SystemScope::ChosenApps, _)) => anyhow::bail!(
                    "This recording captures only the chosen apps. Stop recording before switching to an output device."
                ),
                Some((SystemScope::Output, stream)) => Some(stream),
                None => None,
            },
        };
        // If the live error callback won, leave its stream for command-level
        // Stop. Its report can be in flight before is_recording turns false.
        let previous = match current {
            Some(stream) if stream.callbacks.retire_for_switch()? => Some(stream.device.clone()),
            _ => None,
        };
        let (source, current) = match device.device_type {
            Input => (DeviceType::Microphone, self.microphone_stream.take()),
            Output => (DeviceType::System, self.system_stream.take().map(|(_, stream)| stream)),
        };

        // Opening a stream starts callbacks immediately. Gate and drain the old
        // producer first; a failed shutdown must not leave two producers alive.
        if let Some(stream) = current {
            stream.stop().map_err(|error| self.fail_switch(error, allowed))?;
        }

        anyhow::ensure!(allowed(), "Recording ended during device switch");
        if cfg!(windows) && source == DeviceType::System {
            self.output_attempt = Some(OutputAttempt { id: attempt_id, device: device.clone(), restoring: false });
        }
        let (stream, result) = match open(device, source.clone()).await {
            Ok(stream) => (stream, Ok(())),
            Err(error) => {
                if !allowed() {
                    return Err(error);
                }
                let Some(previous) = previous else {
                    if source == DeviceType::System && self.microphone_stream.is_none() {
                        return Err(self.fail_switch(error, allowed));
                    }
                    return Err(error);
                };
                if source == DeviceType::System {
                    if let Some(attempt) = &mut self.output_attempt {
                        attempt.restoring = true;
                        attempt.device = previous.clone();
                    }
                }
                let restored = open(previous, source.clone()).await.map_err(|restore| {
                    let failure = anyhow::anyhow!("{error}; could not restore the previous device: {restore}");
                    if !allowed() {
                        failure
                    } else if cfg!(windows) && source == DeviceType::System && self.microphone_stream.is_some() {
                        self.state.set_capture_active(DeviceType::System, false);
                        failure
                    } else {
                        self.fail_switch(failure, allowed)
                    }
                })?;
                (restored, Err(error))
            }
        };
        if !allowed() {
            stream.stop()?;
            anyhow::bail!("Recording ended during device switch");
        }
        if source == DeviceType::Microphone {
            self.install_microphone(stream);
        } else {
            self.install_system(stream, SystemScope::Output);
        }
        result
    }

    // Gate both producers before waiting on either native teardown. Already
    // accepted blocks still drain with the recording sender open.
    pub(super) fn retire_streams(&mut self) {
        self.output_attempt = None;
        if let Some(stream) = &self.microphone_stream {
            stream.callbacks.retire();
        }
        if let Some((_, stream)) = &self.system_stream {
            stream.callbacks.retire();
        }
    }

    /// Stop all audio streams
    pub fn stop_streams(&mut self) -> Result<()> {
        info!("Stopping all audio streams");
        self.retire_streams();

        let mut errors = Vec::new();

        // Stop microphone stream
        if let Some(mic_stream) = self.microphone_stream.take() {
            if let Err(e) = mic_stream.stop() {
                error!("Failed to stop microphone stream: {}", e);
                errors.push(e);
            }
        }

        // Stop system stream
        if let Some((_, sys_stream)) = self.system_stream.take() {
            if let Err(e) = sys_stream.stop() {
                error!("Failed to stop system stream: {}", e);
                errors.push(e);
            }
        }

        if !errors.is_empty() {
            Err(anyhow::anyhow!("Failed to stop some streams: {:?}", errors))
        } else {
            info!("All audio streams stopped successfully");
            Ok(())
        }
    }

    /// Get stream count
    pub fn active_stream_count(&self) -> usize {
        let mut count = 0;
        if self.microphone_stream.is_some() {
            count += 1;
        }
        if self.system_stream.as_ref().is_some_and(|(_, stream)| {
            stream.callbacks.output_status() != Some(OutputStatus::Failed)
        }) {
            count += 1;
        }
        count
    }

    /// Check if any streams are active
    pub fn has_active_streams(&self) -> bool {
        self.active_stream_count() > 0
    }
}

impl Drop for AudioStreamManager {
    fn drop(&mut self) {
        if let Err(e) = self.stop_streams() {
            error!("Error stopping streams during drop: {}", e);
        }
    }
}

#[cfg(all(test, any(windows, target_os = "macos")))]
mod live_reconnect_tests {
    use super::*;
    use crate::audio::devices::DeviceType::{Input, Output};
    use std::future::ready;

    // Exercise the real slots, stop path and recording state without opening
    // an endpoint. There are no OS capture threads or tap tasks to release.
    fn synthetic(device: Arc<AudioDevice>) -> AudioStream {
        #[cfg(windows)]
        let backend = StreamBackend::ProcessLoopback {
            stop_flag: Arc::new(AtomicBool::new(false)),
            thread_handles: vec![],
        };
        #[cfg(target_os = "macos")]
        let backend = StreamBackend::CoreAudio { task: None };
        AudioStream { callbacks: StreamCallbacks::live(), device, backend, capture: None }
    }

    fn recording(scope: SystemScope) -> AudioStreamManager {
        let mut streams = AudioStreamManager::new(RecordingState::new());
        streams.state.start_recording().unwrap();
        streams.install_microphone(synthetic(Arc::new(AudioDevice::new("Old mic".into(), Input))));
        streams.install_system(synthetic(Arc::new(AudioDevice::new("Meeting".into(), Output))), scope);
        streams.state.finish_capture_setup();
        streams
    }

    fn attach_capture(stream: &mut AudioStream, state: &Arc<RecordingState>, rate: u32) -> Arc<AudioCapture> {
        let source = match stream.device.device_type {
            Input => DeviceType::Microphone,
            Output => DeviceType::System,
        };
        let capture = Arc::new(AudioCapture::new(stream.device.clone(), state.clone(), rate, 1, source, None));
        stream.capture = Some(capture.clone());
        capture
    }

    #[cfg(windows)]
    fn stop_flag(stream: &AudioStream) -> Arc<AtomicBool> {
        let StreamBackend::ProcessLoopback { stop_flag, .. } = &stream.backend else {
            panic!("Expected synthetic loopback");
        };
        stop_flag.clone()
    }

    #[tokio::test]
    async fn switching_mics_keeps_the_same_app_tap_and_blocks_output_replacement() {
        let mut streams = recording(SystemScope::ChosenApps);
        let tap = streams.state.get_system_device().unwrap();
        let mic = Arc::new(AudioDevice::new("Headset".into(), Input));
        #[cfg(windows)]
        let old_mic_stopped = stop_flag(streams.microphone_stream.as_ref().unwrap());
        #[cfg(windows)]
        let tap_stopped = stop_flag(&streams.system_stream.as_ref().unwrap().1);
        streams.state.set_microphone_muted(true);
        streams.state.pause_recording().unwrap();
        streams.replace_endpoint_with(mic.clone(), 1, is_stopping, |device, source| {
            #[cfg(windows)]
            assert!(old_mic_stopped.load(Ordering::Acquire));
            assert_eq!(source, DeviceType::Microphone);
            ready(Ok(synthetic(device)))
        }).await.unwrap();

        let output = Arc::new(AudioDevice::new("Speakers".into(), Output));
        let err = streams.replace_endpoint_with(output, 2, is_stopping, |_, _| {
            ready(Err(anyhow::anyhow!("unexpected output open")))
        }).await.unwrap_err();
        assert!(err.to_string().contains("chosen apps"));
        assert!(streams.state.is_paused() && streams.state.is_microphone_muted());
        assert_eq!(streams.state.active_capture_sources(), Some((true, true)));
        assert_eq!(streams.state.get_microphone_device().unwrap(), mic);
        let (SystemScope::ChosenApps, system) = streams.system_stream.as_ref().unwrap() else {
            panic!("Selected apps replaced by an output");
        };
        assert!(Arc::ptr_eq(&system.device, &tap));
        #[cfg(windows)]
        assert!(!tap_stopped.load(Ordering::Acquire));
        streams.stop_streams().unwrap();
        #[cfg(windows)]
        assert!(tap_stopped.load(Ordering::Acquire));
        assert!(!streams.has_active_streams());
    }

    #[tokio::test]
    async fn failed_output_switch_restores_only_the_previous_output_and_returns_error() {
        let mut streams = recording(SystemScope::Output);
        let mic = streams.state.get_microphone_device().unwrap();
        let mut opened = vec![];
        let next = Arc::new(AudioDevice::new("New".into(), Output));
        let err = streams.replace_endpoint_with(next, 1, is_stopping, |device, source| {
            assert_eq!(source, DeviceType::System);
            opened.push(device.name.clone());
            ready(if device.name == "New" {
                Err(anyhow::anyhow!("endpoint busy"))
            } else {
                Ok(synthetic(device))
            })
        }).await.unwrap_err();
        assert_eq!(err.to_string(), "endpoint busy");
        assert_eq!(opened, ["New", "Meeting"]);
        assert!(Arc::ptr_eq(&streams.microphone_stream.as_ref().unwrap().device, &mic));
        assert_eq!(streams.state.get_system_device().unwrap().name, "Meeting");
        assert!(streams.state.is_recording());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn wasapi_error_after_play_returns_rolls_back_or_drains_before_stop() {
        for restored in [true, false] {
            let mut streams = recording(SystemScope::Output);
            let state = streams.state.clone();
            let (tx, mut rx) = mpsc::unbounded_channel();
            state.set_audio_sender(tx);
            let output = &mut streams.system_stream.as_mut().unwrap().1;
            attach_capture(output, &state, 16_000).process_audio_data_at(&[0.5; 320], 0.02, false);

            let mut opened = vec![];
            let mut retired = stop_flag(streams.microphone_stream.as_ref().unwrap());
            let next = Arc::new(AudioDevice::new("New".into(), Input));
            let err = streams.replace_endpoint_with(next, 1, is_stopping, |device, source| {
                assert!(retired.load(Ordering::Acquire));
                assert!(state.is_recording());
                assert_eq!(state.get_microphone_device().unwrap().name, "Old mic");
                opened.push(device.name.clone());
                let mut stream = synthetic(device);
                retired = stop_flag(&stream);
                stream.callbacks = StreamCallbacks::opening();
                let capture = attach_capture(&mut stream, &state, 48_000);
                let start = WasapiMicStart::for_replacement(&source);
                let mut packet = WasapiMicStart::on_packet(start.as_ref());
                let mut error = stream.callbacks.on_error(&capture, start.as_ref());

                // The callback thread does not exist until *after* play returned
                // success. No timer or scheduling advantage is needed to win.
                let played = Ok(());
                let succeeds = restored && opened.len() == 2;
                let native = std::thread::spawn(move || {
                    if succeeds {
                        packet(&[0.0; 480]);
                    } else {
                        error(cpal::StreamError::DeviceNotAvailable);
                    }
                });
                let result = stream.finish_cpal_open(played, start);
                native.join().unwrap();
                ready(result)
            }).await.unwrap_err();

            assert_eq!(opened, ["New", "Old mic"]);
            assert!(err.to_string().contains(&cpal::StreamError::DeviceNotAvailable.to_string()));
            assert_eq!(state.is_recording(), restored);
            if restored {
                assert!(!retired.load(Ordering::Acquire));
                assert_eq!(state.get_microphone_device().unwrap().name, "Old mic");
                assert_eq!(state.get_error_count(), 0);
                assert_eq!(streams.active_stream_count(), 2);
                streams.stop_streams().unwrap();
            } else {
                assert!(err.to_string().contains("could not restore"));
                assert!(retired.load(Ordering::Acquire));
                assert!(!streams.has_active_streams());
                assert_eq!(state.get_error_count(), 1);
                assert!(rx.is_closed());
            }
            assert_eq!(rx.try_recv().unwrap().data.len(), 960);
            assert!(rx.is_empty());
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn wasapi_quiet_packet_confirms_a_paused_muted_mic_and_later_errors_are_live() {
        let mut streams = recording(SystemScope::ChosenApps);
        let state = streams.state.clone();
        state.pause_recording().unwrap();
        state.set_microphone_muted(true);
        let next = Arc::new(AudioDevice::new("Quiet".into(), Input));
        let mut listener = None;
        streams.replace_endpoint_with(next.clone(), 1, is_stopping, |device, source| {
            let mut stream = synthetic(device);
            stream.callbacks = StreamCallbacks::opening();
            let capture = attach_capture(&mut stream, &state, 48_000);
            let start = WasapiMicStart::for_replacement(&source);
            listener = Some(stream.callbacks.on_error(&capture, start.as_ref()));
            let mut packet = WasapiMicStart::on_packet(start.as_ref());
            packet(&[]);
            assert!(start.as_ref().unwrap().result.try_recv().is_err());
            packet(&[0.0; 480]);
            ready(stream.finish_cpal_open(Ok(()), start))
        }).await.unwrap();
        assert_eq!(state.get_microphone_device().unwrap(), next);
        assert!(state.is_recording() && state.is_paused() && state.is_microphone_muted());
        listener.unwrap()(cpal::StreamError::DeviceNotAvailable);
        assert!(matches!(state.get_last_error(), Some(AudioError::DeviceDisconnected)));
        assert!(!state.is_recording());
    }

    #[cfg(windows)]
    #[test]
    fn wasapi_unconfirmed_mic_times_out_but_idle_loopback_has_no_waiter() {
        let mic = WasapiMicStart::for_replacement(&DeviceType::Microphone).unwrap();
        let _retained = WasapiMicStart::on_packet(Some(&mic));
        assert!(mic.wait(std::time::Duration::ZERO).is_err());
        assert!(WasapiMicStart::for_replacement(&DeviceType::System).is_none());
    }

    #[cfg(windows)]
    fn idle_loopback(device: Arc<AudioDevice>, state: &Arc<RecordingState>) -> AudioStream {
        let mut stream = synthetic(device);
        stream.callbacks = StreamCallbacks::opening_output(state);
        attach_capture(&mut stream, state, 48_000);
        stream.finish_cpal_open(Ok(()), None).unwrap()
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn wasapi_delayed_output_or_rollback_failure_keeps_all_mic_frames_and_allows_retry() {
        for rollback in [false, true] {
            let mut streams = recording(SystemScope::Output);
            let state = streams.state.clone();
            let mut changes = state.listen_for_output_changes();
            let (tx, mut rx) = mpsc::unbounded_channel();
            state.set_audio_sender(tx);
            let mic = streams.microphone_stream.as_mut().unwrap();
            let capture = attach_capture(mic, &state, 16_000);
            let worker = CaptureWorker::spawn(1, move |frame: CaptureFrame| {
                frame.deliver(16_000, |samples, end, muted| capture.process_audio_data_at(samples, end, muted));
            }).unwrap();
            let sender = worker.sender();
            mic.backend = StreamBackend::WorkerWithoutDevice(worker);
            let frame = CaptureFrame { samples: vec![0.5; 320], timestamp: 0.02, muted: false, missing_samples: 0 };
            assert!(frame.enqueue(&sender, &mut 0));

            let next = Arc::new(AudioDevice::new("New".into(), Output));
            let result = streams.replace_endpoint_with(next.clone(), 1, is_stopping, |device, _| {
                ready(if rollback && device.name == "New" {
                    Err(anyhow::anyhow!("synchronous rejection"))
                } else {
                    Ok(idle_loopback(device, &state))
                })
            }).await;
            assert_eq!(result.is_err(), rollback);
            let pending = streams.output_switch().unwrap();
            assert_eq!(pending.status, OutputStatus::Pending);
            assert_eq!(pending.restoring, rollback);
            assert_eq!(pending.device_name, if rollback { "Meeting" } else { "New" });
            let failed = &streams.system_stream.as_ref().unwrap().1;
            let phase = failed.callbacks.0.clone();
            let retained = failed.capture.clone().unwrap();
            let mut error = failed.callbacks.on_error(&retained, None);
            // play(), installation and the pending reply have all completed.
            error(cpal::StreamError::DeviceNotAvailable);
            assert!(changes.try_recv().is_ok());
            assert_eq!(streams.output_switch().unwrap().status, OutputStatus::Failed);
            assert_eq!(state.active_capture_sources(), Some((true, false)));
            assert!(state.get_system_device().is_none());
            assert_eq!(streams.active_stream_count(), 1);
            assert!(state.is_recording() && !rx.is_closed() && rx.is_empty());

            // A failed stream is owned for cleanup only, never a rollback target.
            let mut opens = 0;
            streams.replace_endpoint_with(next.clone(), 2, is_stopping, |_, _| {
                opens += 1;
                ready(Err(anyhow::anyhow!("still unavailable")))
            }).await.unwrap_err();
            assert_eq!(opens, 1);
            assert_eq!(streams.output_switch().unwrap().status, OutputStatus::Failed);
            streams.replace_endpoint_with(next, 3, is_stopping, |device, _| ready(Ok(idle_loopback(device, &state)))).await.unwrap();
            assert!(!StreamCallbacks::accept_packet(&phase, &state, &[0.5]));
            error(cpal::StreamError::DeviceNotAvailable);
            assert!(changes.try_recv().is_err());
            assert_eq!(state.active_capture_sources(), Some((true, true)));
            assert_eq!(streams.output_switch().unwrap().attempt_id, 3);
            assert_eq!(streams.output_switch().unwrap().status, OutputStatus::Pending);
            assert_eq!(state.get_error_count(), 0);
            streams.stop_streams().unwrap();
            state.stop_recording();
            let tail = rx.try_recv().unwrap();
            assert_eq!(tail.device_type, DeviceType::Microphone);
            assert_eq!((tail.sample_rate, tail.timestamp, tail.data.len()), (48_000, 0.02, 960));
            assert!(tail.data.iter().any(|&sample| sample > 0.4));
            assert!(rx.is_closed() && rx.is_empty());
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn wasapi_quiet_output_confirms_only_on_a_nonempty_packet_then_disconnect_is_fatal() {
        for rollback in [false, true] {
            let mut streams = recording(SystemScope::Output);
            let state = streams.state.clone();
            let mut changes = state.listen_for_output_changes();
            state.pause_recording().unwrap();
            state.set_system_audio_muted(true);
            let next = Arc::new(AudioDevice::new("Quiet".into(), Output));
            let result = streams.replace_endpoint_with(next, 1, is_stopping, |device, _| {
                ready(if rollback && device.name == "Quiet" {
                    Err(anyhow::anyhow!("offline"))
                } else {
                    Ok(idle_loopback(device, &state))
                })
            }).await;
            assert_eq!(result.is_err(), rollback);
            let stream = &streams.system_stream.as_ref().unwrap().1;
            let phase = &stream.callbacks.0;
            assert!(!StreamCallbacks::accept_packet(phase, &state, &[]));
            assert_eq!(streams.output_switch().unwrap().status, OutputStatus::Pending);
            assert!(changes.try_recv().is_err());
            assert!(StreamCallbacks::accept_packet(phase, &state, &[0.0; 480]));
            assert!(changes.try_recv().is_ok());
            assert!(StreamCallbacks::accept_packet(phase, &state, &[0.0; 480]));
            assert!(changes.try_recv().is_err());
            let confirmed = streams.output_switch().unwrap();
            assert_eq!(confirmed.status, OutputStatus::Confirmed);
            assert_eq!(confirmed.restoring, rollback);
            assert!(state.is_paused() && state.is_system_audio_muted());
            let mut error = stream.callbacks.on_error(stream.capture.as_ref().unwrap(), None);
            error(cpal::StreamError::DeviceNotAvailable);
            assert!(!state.is_recording());
            assert!(matches!(state.get_last_error(), Some(AudioError::DeviceDisconnected)));
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn wasapi_quiet_switch_and_stop_retire_packets_errors_and_unread_updates() {
        let mut streams = recording(SystemScope::Output);
        let state = streams.state.clone();
        let mut changes = state.listen_for_output_changes();
        let next = Arc::new(AudioDevice::new("Quiet".into(), Output));
        for id in [1, 2] {
            streams.replace_endpoint_with(next.clone(), id, is_stopping, |device, _| ready(Ok(idle_loopback(device, &state)))).await.unwrap();
            let stream = &streams.system_stream.as_ref().unwrap().1;
            let phase = stream.callbacks.0.clone();
            let retained = stream.capture.clone().unwrap();
            let mut error = stream.callbacks.on_error(&retained, None);
            if id == 1 {
                streams.replace_endpoint_with(next.clone(), 10, is_stopping, |device, _| ready(Ok(idle_loopback(device, &state)))).await.unwrap();
            } else {
                state.notify_output_changed();
                streams.retire_streams();
                assert!(changes.try_recv().is_ok());
                assert!(streams.output_switch().is_none());
            }
            assert!(!StreamCallbacks::accept_packet(&phase, &state, &[0.0]));
            error(cpal::StreamError::DeviceNotAvailable);
            assert!(changes.try_recv().is_err());
            assert_eq!(state.active_capture_sources(), Some((true, true)));
            assert_eq!(state.get_error_count(), 0);
        }
        streams.stop_streams().unwrap();
        state.stop_recording();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn wasapi_pre_install_failure_cannot_reenable_output_or_leave_no_source_recording() {
        for mic in [true, false] {
            for delayed in [true, false] {
                let mut streams = recording(SystemScope::Output);
                let state = streams.state.clone();
                if !mic {
                    streams.microphone_stream.take().unwrap().stop().unwrap();
                    state.set_capture_active(DeviceType::Microphone, false);
                }
                let next = Arc::new(AudioDevice::new("New".into(), Output));
                let _ = streams.replace_endpoint_with(next, 1, is_stopping, |device, _| {
                    if !delayed {
                        return ready(Err(anyhow::anyhow!("both unavailable")));
                    }
                    let stream = idle_loopback(device, &state);
                    let mut error = stream.callbacks.on_error(stream.capture.as_ref().unwrap(), None);
                    error(cpal::StreamError::DeviceNotAvailable);
                    ready(Ok(stream))
                }).await;
                assert_eq!(state.is_recording(), mic);
                if mic {
                    assert_eq!(state.active_capture_sources(), Some((true, false)));
                    assert_eq!(streams.output_switch().unwrap().status, OutputStatus::Failed);
                } else {
                    assert!(state.has_fatal_error());
                    assert!(streams.output_switch().is_none());
                }
            }
        }
    }

    #[tokio::test]
    async fn retired_listener_cannot_stop_the_new_mic_but_its_own_disconnect_does() {
        let mut streams = recording(SystemScope::ChosenApps);
        let state = streams.state.clone();
        let old = streams.microphone_stream.as_mut().unwrap();
        // Keep even the DSP alive to exercise retirement independently of Weak.
        let old_capture = attach_capture(old, &state, 48_000);
        let mut stale = old.callbacks.on_error(&old_capture, None);
        let next = Arc::new(AudioDevice::new("New".into(), Input));
        streams.replace_endpoint_with(next.clone(), 1, is_stopping, |device, _| {
            stale(cpal::StreamError::DeviceNotAvailable);
            let mut stream = synthetic(device);
            stream.callbacks = StreamCallbacks::opening();
            attach_capture(&mut stream, &state, 48_000);
            ready(stream.finish_cpal_open(Ok(()), None))
        }).await.unwrap();
        stale(cpal::StreamError::DeviceNotAvailable);
        assert!(state.is_recording());
        assert_eq!(state.get_error_count(), 0);
        assert_eq!(state.get_microphone_device().unwrap(), next);

        let new = streams.microphone_stream.as_ref().unwrap();
        let mut live = new.callbacks.on_error(new.capture.as_ref().unwrap(), None);
        live(cpal::StreamError::DeviceNotAvailable);
        live(cpal::StreamError::DeviceNotAvailable);
        assert!(!state.is_recording());
        assert!(matches!(state.get_last_error(), Some(AudioError::DeviceDisconnected)));
        assert_eq!(state.get_error_count(), 1);
    }

    #[tokio::test]
    async fn failed_open_listeners_cannot_stop_the_restored_mic() {
        for failure in ["build", "play", "disconnect"] {
            let mut streams = recording(SystemScope::ChosenApps);
            let next = Arc::new(AudioDevice::new("New".into(), Input));
            let mut candidate = synthetic(next.clone());
            candidate.callbacks = StreamCallbacks::opening();
            let capture = attach_capture(&mut candidate, &streams.state, 48_000);
            let mut listener = candidate.callbacks.on_error(&capture, None);
            let mut attempt = Some(candidate);
            let err = streams.replace_endpoint_with(next, 1, is_stopping, |device, _| {
                let Some(stream) = attempt.take() else { return ready(Ok(synthetic(device))) };
                ready(match failure {
                    "build" => {
                        // A build error returns no native stream to pause.
                        drop(stream.callbacks);
                        Err(anyhow::anyhow!("build failed"))
                    }
                    "play" => stream.finish_cpal_open(Err(anyhow::anyhow!("play failed")), None),
                    _ => {
                        listener(cpal::StreamError::DeviceNotAvailable);
                        stream.finish_cpal_open(Ok(()), None)
                    }
                })
            }).await.unwrap_err();
            assert!(err.to_string().contains("failed"));
            listener(cpal::StreamError::DeviceNotAvailable);
            assert_eq!(streams.state.get_microphone_device().unwrap().name, "Old mic");
            assert!(streams.state.is_recording());
            assert_eq!(streams.state.get_error_count(), 0);
        }
    }

    #[tokio::test]
    async fn disconnect_already_claimed_by_the_callback_prevents_a_racing_switch() {
        let mut streams = recording(SystemScope::ChosenApps);
        let old = streams.microphone_stream.as_mut().unwrap();
        let capture = attach_capture(old, &streams.state, 48_000);
        // Interleave after the callback wins but before it updates RecordingState.
        assert!(StreamCallbacks::claim_end(&old.callbacks.0));
        let next = Arc::new(AudioDevice::new("New".into(), Input));
        streams.replace_endpoint_with(next, 1, is_stopping, |_, _| -> std::future::Ready<_> {
            panic!("must not open a new mic during a terminal report")
        }).await.unwrap_err();
        assert_eq!(streams.active_stream_count(), 2);
        capture.handle_stream_error(cpal::StreamError::DeviceNotAvailable);
        assert_eq!(streams.state.get_error_count(), 1);
        streams.stop_streams().unwrap();
    }

    #[tokio::test]
    async fn normal_stop_retires_the_output_listener_before_closing_state() {
        let mut streams = recording(SystemScope::Output);
        let output = &mut streams.system_stream.as_mut().unwrap().1;
        let capture = attach_capture(output, &streams.state, 48_000);
        let mut listener = output.callbacks.on_error(&capture, None);
        streams.stop_streams().unwrap();
        listener(cpal::StreamError::DeviceNotAvailable);
        assert!(streams.state.is_recording());
        streams.state.stop_recording();
        listener(cpal::StreamError::DeviceNotAvailable);
        assert_eq!(streams.state.get_error_count(), 0);
    }

    #[tokio::test]
    async fn failed_mic_and_rollback_stop_the_chosen_tap_once_and_reject_retry() {
        let mut streams = recording(SystemScope::ChosenApps);
        let next = Arc::new(AudioDevice::new("New".into(), Input));
        #[cfg(windows)]
        let tap_stopped = stop_flag(&streams.system_stream.as_ref().unwrap().1);
        let err = streams.replace_endpoint_with(next.clone(), 1, is_stopping, |device, source| {
            assert_eq!(source, DeviceType::Microphone);
            ready(Err(anyhow::anyhow!("{} disconnected", device.name)))
        }).await.unwrap_err();
        assert!(err.to_string().contains("New disconnected"));
        assert!(err.to_string().contains("Old mic disconnected"));
        #[cfg(windows)]
        assert!(tap_stopped.load(Ordering::Acquire));
        assert!(!streams.has_active_streams());
        assert!(streams.state.has_fatal_error() && !streams.state.is_recording());
        streams.replace_endpoint_with(next, 2, is_stopping, |_, _| -> std::future::Ready<_> {
            panic!("retry must not start capture while Stop is pending")
        }).await.unwrap_err();
        streams.stop_streams().unwrap();
        assert_eq!(streams.state.get_error_count(), 1);
    }

    #[tokio::test]
    async fn retained_worker_and_resampler_finish_before_the_fatal_stop_callback() {
        let mut streams = recording(SystemScope::Output);
        let (tx, mut rx) = mpsc::unbounded_channel();
        streams.state.set_audio_sender(tx);
        let system = &mut streams.system_stream.as_mut().unwrap().1;
        let capture = attach_capture(system, &streams.state, 16_000);
        let worker = CaptureWorker::spawn(1, move |frame: CaptureFrame| {
            frame.deliver(16_000, |samples, end, muted| capture.process_audio_data_at(samples, end, muted));
        }).unwrap();
        let sender = worker.sender();
        system.backend = StreamBackend::WorkerWithoutDevice(worker);
        // 20 ms fits entirely in the resampler's partial block until drain.
        let frame = CaptureFrame { samples: vec![0.5; 320], timestamp: 0.02, muted: false, missing_samples: 0 };
        assert!(frame.enqueue(&sender, &mut 0));
        let state = Arc::downgrade(&streams.state);
        let (reported, reports) = std::sync::mpsc::channel();
        streams.state.set_error_callback(move |error| {
            let state = state.upgrade().unwrap();
            assert!(matches!(error, AudioError::StreamFailed));
            assert!(!state.is_recording());
            reported.send(state.get_stats().chunks_processed).unwrap();
        });
        let next = Arc::new(AudioDevice::new("New".into(), Input));
        streams.replace_endpoint_with(next, 1, is_stopping, |_, _| ready(Err(anyhow::anyhow!("offline")))).await.unwrap_err();
        assert_eq!(reports.try_recv().unwrap(), 1);
        let tail = rx.try_recv().unwrap();
        assert_eq!(tail.device_type, DeviceType::System);
        assert_eq!((tail.sample_rate, tail.timestamp, tail.data.len()), (48_000, 0.02, 960));
        assert!(tail.data.iter().any(|&sample| sample > 0.4));
        assert!(rx.is_closed() && rx.is_empty());
        streams.stop_streams().unwrap();
        assert!(reports.try_recv().is_err());
    }

    #[tokio::test]
    async fn old_worker_failure_stops_the_survivor_and_reports_both_cleanup_errors() {
        let mut streams = recording(SystemScope::Output);
        for stream in [streams.microphone_stream.as_mut().unwrap(), &mut streams.system_stream.as_mut().unwrap().1] {
            let worker = CaptureWorker::spawn(1, |_: CaptureFrame| panic!("synthetic DSP failure")).unwrap();
            let frame = CaptureFrame { samples: vec![0.5], timestamp: 0.01, muted: false, missing_samples: 0 };
            assert!(frame.enqueue(&worker.sender(), &mut 0));
            stream.backend = StreamBackend::WorkerWithoutDevice(worker);
        }
        let next = Arc::new(AudioDevice::new("New".into(), Input));
        let err = streams.replace_endpoint_with(next, 1, is_stopping, |_, _| -> std::future::Ready<_> {
            panic!("must not open a device after a failed shutdown")
        }).await.unwrap_err();
        assert_eq!(err.to_string().matches("Capture worker shutdown failed").count(), 2);
        assert!(!streams.has_active_streams());
        assert!(!streams.state.is_recording());
        assert_eq!(streams.state.get_error_count(), 1);
    }

    #[tokio::test]
    async fn stop_claim_during_discovery_or_old_worker_teardown_prevents_open() {
        // Drop runs on the real capture worker before it acknowledges Stop.
        // This places the claim inside old-stream teardown without a sleep.
        struct ClaimOnDrop(Arc<AtomicBool>);
        impl Drop for ClaimOnDrop {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Release);
            }
        }
        for during_discovery in [true, false] {
            let mut streams = recording(SystemScope::Output);
            let stopping = Arc::new(AtomicBool::new(during_discovery));
            let claim = ClaimOnDrop(stopping.clone());
            let output = &mut streams.system_stream.as_mut().unwrap().1;
            let (tx, mut rx) = mpsc::unbounded_channel();
            streams.state.set_audio_sender(tx);
            let capture = attach_capture(output, &streams.state, 16_000);
            let worker = CaptureWorker::spawn(1, move |frame: CaptureFrame| {
                let _hold = &claim;
                capture.process_audio_data_at(&frame.samples, frame.timestamp, frame.muted);
            }).unwrap();
            let frame = CaptureFrame { samples: vec![0.5; 320], timestamp: 0.02, muted: false, missing_samples: 0 };
            assert!(frame.enqueue(&worker.sender(), &mut 0));
            output.backend = StreamBackend::WorkerWithoutDevice(worker);
            let next = Arc::new(AudioDevice::new("New".into(), Output));
            streams.replace_endpoint_with(next, 1, || stopping.load(Ordering::Acquire), |_, _| -> std::future::Ready<_> {
                panic!("Stop owns the session; must not start an endpoint")
            }).await.unwrap_err();
            assert_eq!(streams.system_stream.is_some(), during_discovery);
            assert!(streams.state.is_recording() && !rx.is_closed());
            streams.stop_streams().unwrap();
            streams.state.stop_recording();
            assert_eq!(rx.try_recv().unwrap().data.len(), 960);
            assert!(rx.is_closed() && rx.is_empty());
        }
    }

    #[tokio::test]
    async fn stop_claim_during_candidate_or_rollback_never_publishes_or_reports_fatal() {
        for role in [Input, Output] {
            for claim_at in [1, 2] {
                for succeeds in [true, false] {
                    let mut streams = recording(SystemScope::Output);
                    let state = streams.state.clone();
                    let (tx, mut rx) = mpsc::unbounded_channel();
                    state.set_audio_sender(tx);
                    let survivor = if role == Input {
                        &mut streams.system_stream.as_mut().unwrap().1
                    } else {
                        streams.microphone_stream.as_mut().unwrap()
                    };
                    attach_capture(survivor, &state, 16_000).process_audio_data_at(&[0.5; 320], 0.02, false);
                    let stopping = AtomicBool::new(false);
                    let next = Arc::new(AudioDevice::new("New".into(), role.clone()));
                    let mut calls = 0;
                    let mut opened = None;
                    streams.replace_endpoint_with(next, 1, || stopping.load(Ordering::Acquire), |device, _| {
                        calls += 1;
                        if calls < claim_at {
                            return ready(Err(anyhow::anyhow!("try rollback")));
                        }
                        stopping.store(true, Ordering::Release);
                        ready(if succeeds {
                            let stream = synthetic(device);
                            opened = Some(stream.callbacks.0.clone());
                            Ok(stream)
                        } else {
                            Err(anyhow::anyhow!("could not start"))
                        })
                    }).await.unwrap_err();
                    assert_eq!(calls, claim_at);
                    if let Some(phase) = opened {
                        assert_eq!(phase.load(Ordering::Acquire), StreamCallbacks::CLOSED);
                    }
                    assert_eq!(streams.microphone_stream.is_some(), role == Output);
                    assert_eq!(streams.system_stream.is_some(), role == Input);
                    assert!(state.is_recording() && !rx.is_closed() && rx.is_empty());
                    assert_eq!(state.get_error_count(), 0);
                    streams.stop_streams().unwrap();
                    state.stop_recording();
                    assert_eq!(rx.try_recv().unwrap().data.len(), 960);
                    assert!(rx.is_closed() && rx.is_empty());
                }
            }
        }
    }

    #[tokio::test]
    async fn terminal_callback_during_open_prevents_publication_or_retry() {
        for opened in [true, false] {
            let mut streams = recording(SystemScope::ChosenApps);
            let state = streams.state.clone();
            let next = Arc::new(AudioDevice::new("New".into(), Input));
            let result = streams.replace_endpoint_with(next, 1, is_stopping, |device, _| {
                state.report_error(AudioError::StreamFailed);
                ready(if opened { Ok(synthetic(device)) } else { Err(anyhow::anyhow!("ended")) })
            }).await;
            assert!(result.is_err());
            assert_eq!(state.get_error_count(), 1);
            assert!(state.get_microphone_device().is_none());
            assert_eq!(state.active_capture_sources(), None);
            assert!(streams.microphone_stream.is_none());
            assert_eq!(streams.active_stream_count(), 1);
        }
    }
}
