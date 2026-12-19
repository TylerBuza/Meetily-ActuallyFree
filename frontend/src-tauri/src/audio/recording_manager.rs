use std::sync::Arc;
use tokio::sync::mpsc;
use anyhow::Result;
use log::{debug, error, info, warn};

use super::devices::{AudioDevice, DeviceType, list_audio_devices};

#[cfg(target_os = "macos")]
use super::devices::get_safe_recording_devices_macos;

#[cfg(not(target_os = "macos"))]
use super::devices::{default_input_device, default_output_device};
use super::recording_state::{InitialMutes, RecordingState, AudioChunk, DeviceType as RecordingDeviceType};
use super::pipeline::AudioPipelineManager;
use super::stream::{AudioStreamManager, OutputStatus, OutputSwitch};
use super::recording_saver::RecordingSaver;
use super::device_monitor::{AudioDeviceMonitor, DeviceEvent, DeviceMonitorType};

/// Stream manager type enumeration
pub enum StreamManagerType {
    Standard(AudioStreamManager),
}

/// Keep the boolean reply for immediate switches and absent devices. A Windows
/// output change also describes which open (selection or rollback) survived.
#[derive(Debug, serde::Serialize)]
#[serde(untagged)]
pub enum ReconnectResult {
    Immediate(bool),
    Output(OutputSwitch),
}

/// Simplified recording manager that coordinates all audio components
pub struct RecordingManager {
    /// Identifies this capture across WebView reloads. The saved SQLite
    /// meeting gets its own ID when Stop commits the transcript.
    pub(super) recording_id: String,
    state: Arc<RecordingState>,
    stream_manager: AudioStreamManager,
    pipeline_manager: AudioPipelineManager,
    recording_saver: RecordingSaver,
    device_monitor: Option<AudioDeviceMonitor>,
    device_event_receiver: Option<mpsc::UnboundedReceiver<DeviceEvent>>,
    per_app_enabled: bool,
    per_app_targets: Vec<crate::audio::recording_preferences::PerAppTarget>,
    last_mic_request: u64,
    last_output_request: u64,
}

// SAFETY: RecordingManager contains types that we've marked as Send
unsafe impl Send for RecordingManager {}

impl RecordingManager {
    /// Create a new recording manager
    pub fn new() -> Self {
        let state = RecordingState::new();
        let stream_manager = AudioStreamManager::new(state.clone());
        let pipeline_manager = AudioPipelineManager::new();
        let (device_monitor, device_event_receiver) = AudioDeviceMonitor::new();

        Self {
            recording_id: format!("meeting-{}", uuid::Uuid::new_v4()),
            state,
            stream_manager,
            pipeline_manager,
            recording_saver: RecordingSaver::new(),
            device_monitor: Some(device_monitor),
            device_event_receiver: Some(device_event_receiver),
            per_app_enabled: false,
            per_app_targets: Vec::new(),
            last_mic_request: 0,
            last_output_request: 0,
        }
    }

    // Remove app handle storage for now - will be passed directly when saving

    /// Start recording with specified devices
    ///
    /// # Arguments
    /// * `microphone_device` - Optional microphone device to use
    /// * `system_device` - Optional system audio device to use
    /// * `auto_save` - Whether to save audio checkpoints (true) or just transcripts/metadata (false)
    pub async fn start_recording(
        &mut self,
        microphone_device: Option<Arc<AudioDevice>>,
        system_device: Option<Arc<AudioDevice>>,
        auto_save: bool,
        level_sender: Option<mpsc::UnboundedSender<super::pipeline::AudioLevels>>,
    ) -> Result<mpsc::UnboundedReceiver<AudioChunk>> {
        self.start_recording_with_mutes(
            microphone_device, system_device, auto_save, level_sender, InitialMutes::default(),
        ).await
    }

    pub async fn start_recording_with_mutes(
        &mut self,
        microphone_device: Option<Arc<AudioDevice>>,
        system_device: Option<Arc<AudioDevice>>,
        auto_save: bool,
        level_sender: Option<mpsc::UnboundedSender<super::pipeline::AudioLevels>>,
        initial_mutes: InitialMutes,
    ) -> Result<mpsc::UnboundedReceiver<AudioChunk>> {
        info!("Starting recording manager (auto_save: {})", auto_save);
        anyhow::ensure!(!self.per_app_enabled || !self.per_app_targets.is_empty(),
            "Choose at least one application to record, or explicitly select all computer audio.");
        anyhow::ensure!(
            !self.per_app_enabled || self.per_app_targets.iter().all(|t| !t.executable.trim().is_empty()),
            "A chosen application has no executable. Choose the application again before starting."
        );

        // Set up transcription channel
        let (transcription_sender, transcription_receiver) = mpsc::unbounded_channel::<AudioChunk>();

        // Start recording state first
        self.state.start_recording_with_mutes(initial_mutes)?;

        // Get device information for adaptive mixing
        // The pipeline uses device kind (Bluetooth vs Wired) to apply adaptive buffering:
        // - Bluetooth: Larger buffers (80-200ms) to handle jitter
        // - Wired: Smaller buffers (20-50ms) for low latency
        let (mic_name, mic_kind) = if let Some(ref mic) = microphone_device {
            let device_kind = super::device_detection::InputDeviceKind::detect(&mic.name, 512, 48000);
            (mic.name.clone(), device_kind)
        } else {
            ("No Microphone".to_string(), super::device_detection::InputDeviceKind::Unknown)
        };

        let (sys_name, sys_kind) = if self.per_app_enabled && !self.per_app_targets.is_empty() {
            let names: Vec<String> = self.per_app_targets.iter().map(|t| t.name.clone()).collect();
            let display = if names.len() == 1 {
                names[0].clone()
            } else {
                format!("{} apps ({})", names.len(), names.join(", "))
            };
            (format!("App Audio ({})", display), super::device_detection::InputDeviceKind::Wired)
        } else if let Some(ref sys) = system_device {
            let device_kind = super::device_detection::InputDeviceKind::detect(&sys.name, 512, 48000);
            (sys.name.clone(), device_kind)
        } else {
            ("No System Audio".to_string(), super::device_detection::InputDeviceKind::Unknown)
        };

        // Start the audio processing pipeline with FFmpeg adaptive mixer
        // Pipeline will: 1) Mix mic+system audio with adaptive buffering, 2) Send mixed to recording_sender,
        // 3) Apply VAD and send speech segments to transcription
        let saver = &mut self.recording_saver;
        if let Err(error) = self.pipeline_manager.start(
            self.state.clone(),
            transcription_sender,
            0, // Ignored - using dynamic sizing internally
            48000, // 48kHz sample rate
            || saver.start_accumulation(auto_save),
            mic_name,
            mic_kind,
            sys_name.clone(),
            sys_kind,
            level_sender, // Live per-source level meter for the frontend visualizer
        ) {
            self.state.stop_recording();
            self.state.cleanup();
            self.recording_saver.abort_start().await;
            return Err(error);
        }
        self.recording_saver.set_device_info(
            microphone_device.as_ref().map(|d| d.name.clone()),
            Some(sys_name)
        );

        // Give the pipeline a moment to fully initialize before starting streams
        tokio::time::sleep(tokio::time::Duration::from_millis(50)).await;

        // Start audio streams - they send RAW unmixed chunks to pipeline for mixing
        // Pipeline handles mixing and distribution to both recording and transcription
        let per_app_opt = if self.per_app_enabled && !self.per_app_targets.is_empty() {
            Some(self.per_app_targets.clone())
        } else {
            None
        };
        if let Err(error) = self.stream_manager.start_streams_with_per_app(
            microphone_device.clone(), system_device.clone(), per_app_opt, None,
        ).await {
            // A chosen-app stream can fail after the mic opened. Retire it,
            // join the pipeline and close its saver before Start releases live
            // priority. No successful recording exists to receive a later Stop.
            if let Err(cleanup) = self.stop_streams_and_force_flush().await {
                error!("Failed to shut down partial capture after a startup error: {cleanup}");
            }
            self.recording_saver.abort_start().await;
            return Err(error);
        }

        // Start device monitoring to detect disconnects (skip system device monitoring if per-app)
        if let Some(ref mut monitor) = self.device_monitor {
            let monitor_sys = if self.per_app_enabled { None } else { system_device.clone() };
            if let Err(e) = monitor.start_monitoring(microphone_device, monitor_sys) {
                warn!("Failed to start device monitoring: {}", e);
                // Non-fatal - continue without monitoring
            } else {
                info!("✅ Device monitoring started");
            }
        }

        info!("Recording manager started successfully with {} active streams",
               self.stream_manager.active_stream_count());

        Ok(transcription_receiver)
    }

    /// Start recording with default devices and auto_save setting
    ///
    /// # Arguments
    /// * `auto_save` - Whether to save audio checkpoints (true) or just transcripts/metadata (false)
    ///
    /// # Platform-Specific Behavior
    ///
    /// **macOS**: Uses smart device selection that automatically overrides
    /// Bluetooth devices to built-in wired devices for stable, consistent sample rates.
    /// This prevents Core Audio/ScreenCaptureKit from delivering variable sample rate
    /// streams that cause sync issues when mixing mic + system audio.
    ///
    /// **Windows/Linux**: Uses system default devices directly without override.
    ///
    /// # macOS Bluetooth Override Strategy
    ///
    /// - Microphone: If Bluetooth → Use built-in MacBook mic
    /// - Speaker: If Bluetooth → Use built-in MacBook speaker (for ScreenCaptureKit)
    /// - Each device is checked INDEPENDENTLY
    ///
    /// Rationale: Bluetooth devices on macOS can have variable sample rates as Core Audio
    /// and the Bluetooth stack may resample dynamically. Built-in devices provide
    /// fixed, consistent sample rates for reliable audio mixing.
    ///
    /// User still hears audio via Bluetooth (playback), but recording captures
    /// via stable wired path for best quality.
    pub async fn start_recording_with_defaults_and_auto_save(&mut self, auto_save: bool) -> Result<mpsc::UnboundedReceiver<AudioChunk>> {
        #[cfg(target_os = "macos")]
        {
            info!("🎙️ [macOS] Starting recording with smart device selection (Bluetooth override enabled)");

            // Get safe recording devices with automatic Bluetooth fallback
            // This function handles all the detection and override logic for macOS
            let (microphone_device, system_device) = get_safe_recording_devices_macos()?;

            // Wrap in Arc for sharing across threads
            let microphone_device = microphone_device.map(Arc::new);
            let system_device = system_device.map(Arc::new);

            // Ensure at least microphone is available
            if microphone_device.is_none() {
                return Err(anyhow::anyhow!("❌ No microphone device available for recording"));
            }

            // Start recording with selected devices and auto_save setting
            self.start_recording(microphone_device, system_device, auto_save, None).await
        }

        #[cfg(not(target_os = "macos"))]
        {
            info!("Starting recording with default devices");

            // Get default devices (no Bluetooth override on Windows/Linux)
            let microphone_device = match default_input_device() {
                Ok(device) => {
                    info!("Using default microphone: {}", device.name);
                    Some(Arc::new(device))
                }
                Err(e) => {
                    warn!("No default microphone available: {}", e);
                    None
                }
            };

            let system_device = match default_output_device() {
                Ok(device) => {
                    info!("Using default system audio: {}", device.name);
                    Some(Arc::new(device))
                }
                Err(e) => {
                    warn!("No default system audio available: {}", e);
                    None
                }
            };

            // Ensure at least microphone is available
            if microphone_device.is_none() {
                return Err(anyhow::anyhow!("No microphone device available"));
            }

            self.start_recording(microphone_device, system_device, auto_save, None).await
        }
    }

    /// Stop recording streams without saving (for use when waiting for transcription)
    pub async fn stop_streams_only(&mut self) -> Result<()> {
        info!("Stopping recording streams only");

        // Stop device monitoring
        if let Some(ref mut monitor) = self.device_monitor {
            monitor.stop_monitoring().await;
        }

        // Drain the microphone worker while the pipeline still accepts chunks.
        if let Err(e) = self.stream_manager.stop_streams() {
            error!("Error stopping audio streams: {}", e);
        }
        self.state.stop_recording();

        // Stop audio pipeline
        if let Err(e) = self.pipeline_manager.stop().await {
            error!("Error stopping audio pipeline: {}", e);
        }

        debug!("Recording streams stopped successfully");
        Ok(())
    }

    /// Stop streams and force immediate pipeline flush to process all accumulated audio
    pub async fn stop_streams_and_force_flush(&mut self) -> Result<()> {
        info!("🚀 Stopping recording streams with IMMEDIATE pipeline flush");
        let mut errors = Vec::new();

        // CRITICAL: Stop device monitor FIRST to prevent continuous WASAPI polling on Windows
        // This fixes the slow shutdown issue where device enumeration runs for 90+ seconds
        if let Some(ref mut monitor) = self.device_monitor {
            info!("Stopping device monitor first...");
            monitor.stop_monitoring().await;
        }

        // Drain accepted microphone blocks before disabling pipeline input.
        if let Err(e) = self.stream_manager.stop_streams() {
            error!("Error stopping audio streams: {}", e);
            errors.push(format!("Failed to stop audio streams: {}", e));
        }
        self.state.stop_recording();

        // CRITICAL: Force pipeline to flush ALL accumulated audio before stopping
        debug!("💨 Forcing pipeline to flush accumulated audio immediately");
        if let Err(e) = self.pipeline_manager.force_flush_and_stop().await {
            error!("Error during force flush: {}", e);
            errors.push(format!("Failed to flush the audio pipeline: {}", e));
        }

        // CRITICAL: Full cleanup to release all Arc references and resources
        // This ensures microphone is released even if Drop is delayed
        self.state.cleanup();

        if !errors.is_empty() {
            return Err(anyhow::anyhow!(errors.join("; ")));
        }

        info!("✅ Recording streams stopped with immediate flush completed");
        Ok(())
    }

    /// Save recording after transcription is complete
    pub async fn save_recording_only<R: tauri::Runtime>(&mut self, app: &tauri::AppHandle<R>) -> Result<()> {
        debug!("Saving recording with transcript chunks");

        // Get actual recording duration from state
        let recording_duration = self.state.get_active_recording_duration();
        info!("Recording duration from state: {:?}s", recording_duration);

        // Save the recording with actual duration
        match self.recording_saver.stop_and_save(app, recording_duration).await {
            Ok(Some(file_path)) => {
                info!("Recording saved successfully to: {}", file_path);
            }
            Ok(None) => {
                debug!("Recording not saved (auto-save disabled or no audio data)");
            }
            Err(e) => {
                error!("Failed to save recording: {}", e);
                return Err(anyhow::anyhow!(e));
            }
        }

        debug!("Recording save operation completed");
        Ok(())
    }

    /// Stop recording and save audio (legacy method)
    pub async fn stop_recording<R: tauri::Runtime>(&mut self, app: &tauri::AppHandle<R>) -> Result<()> {
        info!("Stopping recording manager");

        // Get recording duration BEFORE stopping (important!)
        let recording_duration = self.state.get_active_recording_duration();
        info!("Recording duration before stop: {:?}s", recording_duration);

        // Drain the microphone worker before disabling pipeline input.
        if let Err(e) = self.stream_manager.stop_streams() {
            error!("Error stopping audio streams: {}", e);
        }
        self.state.stop_recording();

        // Stop audio pipeline
        if let Err(e) = self.pipeline_manager.stop().await {
            error!("Error stopping audio pipeline: {}", e);
        }

        // Save the recording with actual duration
        match self.recording_saver.stop_and_save(app, recording_duration).await {
            Ok(Some(file_path)) => {
                info!("Recording saved successfully to: {}", file_path);
            }
            Ok(None) => {
                info!("Recording not saved (auto-save disabled or no audio data)");
            }
            Err(e) => {
                error!("Failed to save recording: {}", e);
                return Err(anyhow::anyhow!(e));
            }
        }

        info!("Recording manager stopped");
        Ok(())
    }

    /// Get recording stats from the saver
    pub fn get_recording_stats(&self) -> (usize, u32) {
        self.recording_saver.get_stats()
    }

    /// Check if currently recording
    pub fn is_recording(&self) -> bool {
        self.state.is_recording()
    }

    /// Pause the current recording session
    pub fn pause_recording(&self) -> Result<()> {
        info!("Pausing recording");
        self.state.pause_recording()
    }

    /// Resume the current recording session
    pub fn resume_recording(&self) -> Result<()> {
        info!("Resuming recording");
        self.state.resume_recording()
    }

    /// Check if recording is currently paused
    pub fn is_paused(&self) -> bool {
        self.state.is_paused()
    }

    /// Check if recording is active (recording and not paused)
    pub fn is_active(&self) -> bool {
        self.state.is_active()
    }

    /// Get recording statistics
    pub fn get_stats(&self) -> super::recording_state::RecordingStats {
        self.state.get_stats()
    }

    /// Get recording duration
    pub fn get_recording_duration(&self) -> Option<f64> {
        self.state.get_recording_duration()
    }

    /// Get active recording duration (excluding pauses)
    pub fn get_active_recording_duration(&self) -> Option<f64> {
        self.state.get_active_recording_duration()
    }

    /// Get total pause duration
    pub fn get_total_pause_duration(&self) -> f64 {
        self.state.get_total_pause_duration()
    }

    /// Get current pause duration if paused
    pub fn get_current_pause_duration(&self) -> Option<f64> {
        self.state.get_current_pause_duration()
    }

    /// Get error information
    pub fn get_error_info(&self) -> (u32, Option<super::recording_state::AudioError>) {
        (self.state.get_error_count(), self.state.get_last_error())
    }

    /// Get active stream count
    pub fn active_stream_count(&self) -> usize {
        self.stream_manager.active_stream_count()
    }

    /// Set error callback for handling errors
    pub fn set_error_callback<F>(&self, callback: F)
    where
        F: Fn(&super::recording_state::AudioError) + Send + Sync + 'static,
    {
        self.state.set_error_callback(callback);
    }

    /// Set callback for warnings that leave recording running
    pub fn set_warning_callback<F>(&self, callback: F)
    where
        F: Fn(&super::recording_state::AudioError) + Send + Sync + 'static,
    {
        self.state.set_warning_callback(callback);
    }

    /// Check if there's a fatal error
    pub fn has_fatal_error(&self) -> bool {
        self.state.has_fatal_error()
    }

    /// Set the meeting name for this recording session
    pub fn set_meeting_name(&mut self, name: Option<String>) {
        self.recording_saver.set_meeting_name(name);
    }

    /// Configure per-application audio recording
    pub fn set_per_app_config(
        &mut self,
        enabled: bool,
        targets: Vec<crate::audio::recording_preferences::PerAppTarget>,
    ) {
        self.per_app_enabled = enabled;
        self.per_app_targets = targets;
    }

    pub fn set_recordings_folder(&mut self, path: std::path::PathBuf) {
        self.recording_saver.set_recordings_folder(path);
    }

    /// Add a structured transcript segment to be saved later
    pub fn add_transcript_segment(&self, segment: super::recording_saver::TranscriptSegment) {
        self.recording_saver.add_transcript_segment(segment);
    }

    pub fn transcript_segments_handle(
        &self,
    ) -> Arc<std::sync::Mutex<Vec<super::recording_saver::TranscriptSegment>>> {
        self.recording_saver.transcript_segments_handle()
    }

    /// Add a transcript chunk to be saved later (legacy method)
    pub fn add_transcript_chunk(&self, text: String) {
        self.recording_saver.add_transcript_chunk(text);
    }

    /// Get accumulated transcript segments from current recording session
    /// Used for syncing frontend state after page reload during active recording
    pub fn get_transcript_segments(&self) -> Vec<super::recording_saver::TranscriptSegment> {
        self.recording_saver.get_transcript_segments()
    }

    /// Get meeting name from current recording session
    /// Used for syncing frontend state after page reload during active recording
    pub fn get_meeting_name(&self) -> Option<String> {
        self.recording_saver.get_meeting_name()
    }

    /// Cleanup all resources without saving
    pub async fn cleanup_without_save(&mut self) {
        if self.is_recording() {
            debug!("Stopping recording without saving during cleanup");

            // Stop recording state first
            self.state.stop_recording();

            // Stop audio streams
            if let Err(e) = self.stream_manager.stop_streams() {
                error!("Error stopping audio streams during cleanup: {}", e);
            }

            // Stop audio pipeline
            if let Err(e) = self.pipeline_manager.stop().await {
                error!("Error stopping audio pipeline during cleanup: {}", e);
            }
        }
        self.state.cleanup();
    }

    /// Get the meeting folder path (if available)
    /// Returns None if no meeting name was set or folder structure not initialized
    pub fn get_meeting_folder(&self) -> Option<std::path::PathBuf> {
        self.recording_saver.get_meeting_folder().map(|p| p.clone())
    }

    /// Check for device events (disconnects/reconnects)
    /// Returns Some(DeviceEvent) if an event occurred, None otherwise
    pub fn poll_device_events(&mut self) -> Option<DeviceEvent> {
        if let Some(ref mut receiver) = self.device_event_receiver {
            receiver.try_recv().ok()
        } else {
            None
        }
    }

    fn reconnect_device(
        devices: Vec<AudioDevice>,
        name: &str,
        kind: DeviceMonitorType,
    ) -> Option<AudioDevice> {
        let role = match kind {
            DeviceMonitorType::Microphone => DeviceType::Input,
            DeviceMonitorType::SystemAudio => DeviceType::Output,
        };
        // A headset can expose its input and loopback under the same name.
        devices.into_iter().find(|d| d.device_type == role && d.name == name)
    }

    pub(super) fn output_switch(&self) -> Option<OutputSwitch> {
        self.stream_manager.output_switch()
    }

    pub(super) fn retire_streams(&mut self) {
        self.stream_manager.retire_streams();
    }

    pub(super) fn last_device_request(&self) -> u64 {
        self.last_mic_request.max(self.last_output_request)
    }

    /// IPC jobs may acquire the manager out of order. A later choice in one
    /// lane must neither resurrect an older request nor cancel the other lane.
    pub async fn attempt_device_reconnect(
        &mut self, device_name: &str, device_type: DeviceMonitorType, request_id: u64,
    ) -> Result<ReconnectResult> {
        info!("🔄 Attempting to reconnect device: {} ({:?})", device_name, device_type);
        anyhow::ensure!(self.is_recording() && !super::recording_commands::is_stopping(), "Recording not active");
        let last = match device_type {
            DeviceMonitorType::Microphone => &mut self.last_mic_request,
            DeviceMonitorType::SystemAudio => &mut self.last_output_request,
        };
        anyhow::ensure!(request_id > *last, "Superseded device request");
        *last = request_id;
        let devices = list_audio_devices().await?;
        anyhow::ensure!(!super::recording_commands::is_stopping(), "Recording ended during device discovery");
        let Some(device) = Self::reconnect_device(devices, device_name, device_type) else {
            warn!("❌ Device '{}' not yet available", device_name);
            return Ok(ReconnectResult::Immediate(false));
        };

        let output = device.device_type == DeviceType::Output;
        let result = self.stream_manager.replace_endpoint(Arc::new(device), request_id).await;
        anyhow::ensure!(!super::recording_commands::is_stopping(), "Recording ended during device switch");
        if cfg!(windows) && output {
            let Some(change) = self.output_switch().filter(|change| change.attempt_id == request_id) else {
                result?;
                anyhow::bail!("Output ended during device switch");
            };
            if let Err(error) = result {
                warn!("Output switch failed: {error}");
            }
            self.state.notify_output_changed();
            return Ok(ReconnectResult::Output(change));
        }
        result?;
        anyhow::ensure!(self.is_recording(), "Recording ended during device switch");
        Ok(ReconnectResult::Immediate(true))
    }

    /// Handle a device disconnect event
    /// Pauses recording and attempts reconnection
    pub async fn handle_device_disconnect(&mut self, device_name: String, device_type: DeviceMonitorType) {
        warn!("📱 Device disconnected: {} ({:?})", device_name, device_type);

        // Mark state as reconnecting (keeps recording alive but in waiting state)
        let device = match device_type {
            DeviceMonitorType::Microphone => self.state.get_microphone_device(),
            DeviceMonitorType::SystemAudio => self.state.get_system_device(),
        };

        if let Some(device) = device {
            let recording_device_type = match device_type {
                DeviceMonitorType::Microphone => RecordingDeviceType::Microphone,
                DeviceMonitorType::SystemAudio => RecordingDeviceType::System,
            };
            self.state.start_reconnecting(device, recording_device_type);
        }
    }

    /// Handle a device reconnect event
    pub async fn handle_device_reconnect(
        &mut self, device_name: String, device_type: DeviceMonitorType,
    ) -> Result<ReconnectResult> {
        info!("📱 Device reconnected: {} ({:?})", device_name, device_type);

        let request_id = self.last_device_request() + 1;
        let result = self.attempt_device_reconnect(&device_name, device_type, request_id).await?;
        match &result {
            ReconnectResult::Immediate(false) => anyhow::bail!("Device not available"),
            ReconnectResult::Output(change) if change.restoring || change.status != OutputStatus::Confirmed => {}
            _ => self.state.stop_reconnecting(),
        }
        Ok(result)
    }

    /// Check if currently attempting to reconnect
    pub fn is_reconnecting(&self) -> bool {
        self.state.is_reconnecting()
    }

    /// Get reference to recording state for external access
    pub fn get_state(&self) -> &Arc<RecordingState> {
        &self.state
    }
}

impl Default for RecordingManager {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod target_scope_tests {
    use super::*;

    #[test]
    fn live_reconnect_requires_the_requested_role_and_name() {
        let mic = AudioDevice::new("Headset".into(), DeviceType::Input);
        let output = AudioDevice::new("Headset".into(), DeviceType::Output);
        let other = AudioDevice::new("Desk mic".into(), DeviceType::Input);
        let find = RecordingManager::reconnect_device;
        assert_eq!(
            find(vec![output.clone(), mic.clone()], "Headset", DeviceMonitorType::Microphone),
            Some(mic.clone())
        );
        assert_eq!(
            find(vec![mic.clone(), output.clone()], "Headset", DeviceMonitorType::SystemAudio),
            Some(output.clone())
        );
        assert!(find(vec![output, other], "Headset", DeviceMonitorType::Microphone).is_none());
        assert!(find(vec![mic], "Headset", DeviceMonitorType::SystemAudio).is_none());
    }

    #[tokio::test]
    async fn empty_chosen_apps_cannot_start_global_capture() {
        let folder = tempfile::tempdir().unwrap();
        let mut manager = RecordingManager::new();
        manager.set_per_app_config(true, vec![]);
        manager.set_recordings_folder(folder.path().to_path_buf());
        let err = manager.start_recording(None, None, true, None).await.unwrap_err();
        assert!(err.to_string().contains("Choose at least one application"));
        assert!(!manager.state.is_recording());
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn blank_chosen_app_fails_before_storage_or_capture() {
        let folder = tempfile::tempdir().unwrap();
        let mut manager = RecordingManager::new();
        manager.set_recordings_folder(folder.path().to_path_buf());
        manager.set_per_app_config(true, vec![crate::audio::recording_preferences::PerAppTarget {
            id: "fixture".into(), name: "Fixture".into(), executable: " ".into(), icon: None,
        }]);
        let mutes = InitialMutes { microphone: true, system: false };
        let err = manager.start_recording_with_mutes(None, None, true, None, mutes).await.unwrap_err();
        assert!(err.to_string().contains("no executable"));
        assert!(!manager.state.is_recording() && !manager.state.is_microphone_muted());
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 0);
    }
}

impl Drop for RecordingManager {
    fn drop(&mut self) {
        // Note: Can't call async cleanup in Drop, but streams have their own Drop implementations
        self.state.cleanup();
    }
}
