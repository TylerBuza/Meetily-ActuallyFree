use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex as StdMutex;
// Removed unused import

// Performance optimization: Conditional logging macros for hot paths
#[cfg(debug_assertions)]
macro_rules! perf_debug {
    ($($arg:tt)*) => {
        log::debug!($($arg)*)
    };
}

#[cfg(not(debug_assertions))]
macro_rules! perf_debug {
    ($($arg:tt)*) => {};
}

#[cfg(debug_assertions)]
macro_rules! perf_trace {
    ($($arg:tt)*) => {
        log::trace!($($arg)*)
    };
}

#[cfg(not(debug_assertions))]
macro_rules! perf_trace {
    ($($arg:tt)*) => {};
}

// Make these macros available to other modules

// Re-export async logging macros for external use (removed due to macro conflicts)

// Declare audio module
pub mod analytics;
pub mod api;
pub mod app_update;
pub mod audio;
mod auto_export;
pub mod claude_cli;
pub mod config;
pub mod cohere_engine;
pub mod console_utils;
pub mod crash_report;
pub mod diagnostics;
pub mod database;
pub mod diarization;
mod optional_models;
pub mod notifications;
pub mod ollama;
pub mod onboarding;
pub mod onnx_runtime;
#[cfg(all(test, windows))]
#[allow(dead_code)]
#[path = "../build/onnxruntime.rs"]
mod onnx_runtime_build_tests;
pub mod openai;
pub mod anthropic;
pub mod groq;
pub mod openrouter;
pub mod live_assistant;
mod mcp_access;
pub mod meeting_detection;
pub mod minibar;
pub mod parakeet_engine;
pub mod paths;
pub mod state;
pub mod summary;
pub mod tray;
pub mod utils;
pub mod whisper_engine;

use audio::{list_audio_devices, recording_state::InitialMutes, AudioDevice, trigger_audio_permission};
use log::{error as log_error, info as log_info};
use notifications::commands::NotificationManagerState;
use std::sync::Arc;
use tauri::{AppHandle, Manager, Runtime};
use tokio::sync::RwLock;

static RECORDING_FLAG: AtomicBool = AtomicBool::new(false);

// Global language preference storage (default to "auto-translate" for automatic translation to English)
// Frontend overwrites on startup from OS locale (en if English, else auto).
static LANGUAGE_PREFERENCE: std::sync::LazyLock<StdMutex<String>> =
    std::sync::LazyLock::new(|| StdMutex::new("en".to_string()));

#[tauri::command]
fn get_check_updates_on_launch() -> bool {
    std::fs::read_to_string(paths::install_data_root().join("check-updates-on-launch.txt"))
        .map(|value| matches!(value.trim().to_ascii_lowercase().as_str(), "yes" | "true" | "1"))
        .unwrap_or(false)
}

#[tauri::command]
fn set_check_updates_on_launch(enabled: bool) -> Result<(), String> {
    let data_root = paths::install_data_root();
    std::fs::create_dir_all(&data_root)
        .map_err(|error| format!("Failed to create app data directory: {error}"))?;
    std::fs::write(
        data_root.join("check-updates-on-launch.txt"),
        if enabled { "yes\n" } else { "no\n" },
    )
    .map_err(|error| format!("Failed to save update preference: {error}"))
}

#[derive(Debug, Deserialize)]
struct RecordingArgs {
    save_path: String,
}

#[derive(Debug, Serialize, Clone)]
struct TranscriptionStatus {
    chunks_in_queue: usize,
    is_processing: bool,
    last_activity_ms: u64,
}

#[tauri::command]
async fn start_recording<R: Runtime>(
    app: AppHandle<R>,
    mic_device_name: Option<String>,
    system_device_name: Option<String>,
    meeting_name: Option<String>,
    initial_mutes: Option<InitialMutes>,
) -> Result<(), String> {
    log_info!("ðŸ”¥ CALLED start_recording with meeting: {:?}", meeting_name);
    log_info!(
        "ðŸ“‹ Backend received parameters - mic: {:?}, system: {:?}, meeting: {:?}",
        mic_device_name,
        system_device_name,
        meeting_name
    );

    if is_recording().await {
        return Err("Recording already in progress".to_string());
    }

    // Call the actual audio recording system with meeting name
    match audio::recording_commands::start_recording_with_devices_and_meeting(
        app.clone(),
        mic_device_name,
        system_device_name,
        meeting_name.clone(),
        initial_mutes.unwrap_or_default(),
    )
    .await
    {
        Ok(_) => {
            RECORDING_FLAG.store(true, Ordering::SeqCst);

            log_info!("Recording started successfully");

            // Show recording started notification through NotificationManager
            // This respects user's notification preferences
            let notification_manager_state = app.state::<NotificationManagerState<R>>();
            if let Err(e) = notifications::commands::show_recording_started_notification(
                &app,
                &notification_manager_state,
                meeting_name.clone(),
            )
            .await
            {
                log_error!(
                    "Failed to show recording started notification: {}",
                    e
                );
            } else {
                log_info!("Successfully showed recording started notification");
            }

            Ok(())
        }
        Err(e) => {
            log_error!("Failed to start audio recording: {}", e);
            Err(format!("Failed to start recording: {}", e))
        }
    }
}

#[tauri::command]
async fn stop_recording<R: Runtime>(app: AppHandle<R>, args: RecordingArgs) -> Result<bool, String> {
    log_info!("Attempting to stop recording...");

    // Check the actual audio recording system state instead of the flag
    if !audio::recording_commands::is_recording().await {
        log_info!("Recording is already stopped");
        return Ok(false);
    }

    // Call the actual audio recording system to stop
    match audio::recording_commands::stop_recording(
        app.clone(),
        audio::recording_commands::RecordingArgs {
            save_path: args.save_path.clone(),
        },
    )
    .await
    {
        Ok(audio::recording_commands::StopOutcome::Completed) => {
            RECORDING_FLAG.store(false, Ordering::SeqCst);
            tray::update_tray_menu(&app);

            // Create the save directory if it doesn't exist
            if let Some(parent) = std::path::Path::new(&args.save_path).parent() {
                if !parent.exists() {
                    log_info!("Creating directory: {:?}", parent);
                    if let Err(e) = std::fs::create_dir_all(parent) {
                        let err_msg = format!("Failed to create save directory: {}", e);
                        log_error!("{}", err_msg);
                        return Err(err_msg);
                    }
                }
            }

            // Show recording stopped notification through NotificationManager
            // This respects user's notification preferences
            let notification_manager_state = app.state::<NotificationManagerState<R>>();
            if let Err(e) = diagnostics::track(
                diagnostics::Stage::RecordingStopNotification,
                notifications::commands::show_recording_stopped_notification(
                    &app,
                    &notification_manager_state,
                ),
            )
            .await
            {
                log_error!(
                    "Failed to show recording stopped notification: {}",
                    e
                );
            } else {
                log_info!("Successfully showed recording stopped notification");
            }

            Ok(true)
        }
        Ok(audio::recording_commands::StopOutcome::AlreadyStopping) => {
            log_info!("Recording stop is already in progress");
            Ok(false)
        }
        Ok(audio::recording_commands::StopOutcome::AlreadyStopped) => {
            log_info!("Recording was already stopped");
            Ok(false)
        }
        Err(e) => {
            log_error!("Failed to stop audio recording: {}", e);
            // Still update the flag even if stopping failed
            RECORDING_FLAG.store(false, Ordering::SeqCst);
            tray::update_tray_menu(&app);
            Err(format!("Failed to stop recording: {}", e))
        }
    }
}

#[tauri::command]
async fn is_recording() -> bool {
    audio::recording_commands::is_recording().await
}

#[tauri::command]
fn get_transcription_status() -> TranscriptionStatus {
    TranscriptionStatus {
        chunks_in_queue: 0,
        is_processing: false,
        last_activity_ms: 0,
    }
}

#[tauri::command]
fn read_audio_file(file_path: String) -> Result<Vec<u8>, String> {
    match std::fs::read(&file_path) {
        Ok(data) => Ok(data),
        Err(e) => Err(format!("Failed to read audio file: {}", e)),
    }
}

#[tauri::command]
async fn get_meeting_playback_audio<R: Runtime>(
    app: AppHandle<R>,
    state: tauri::State<'_, state::AppState>,
    meeting_id: String,
) -> Result<Option<String>, String> {
    let folder: Option<String> = sqlx::query_scalar("SELECT folder_path FROM meetings WHERE id = ?")
        .bind(meeting_id)
        .fetch_optional(state.db_manager.pool())
        .await.map_err(|error| error.to_string())?.flatten();
    let Some(folder) = folder else { return Ok(None); };
    for name in ["audio.mp4", "audio.m4a", "audio.wav", "audio.mp3", "audio.webm"] {
        let file = std::path::Path::new(&folder).join(name);
        if file.is_file() {
            app.asset_protocol_scope().allow_file(&file).map_err(|error| error.to_string())?;
            return Ok(Some(file.to_string_lossy().into_owned()));
        }
    }
    Ok(None)
}

#[tauri::command]
async fn save_transcript(file_path: String, content: String) -> Result<(), String> {
    log_info!("Saving transcript to: {}", file_path);

    // Ensure parent directory exists
    if let Some(parent) = std::path::Path::new(&file_path).parent() {
        if !parent.exists() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create directory: {}", e))?;
        }
    }

    // Write content to file
    std::fs::write(&file_path, content)
        .map_err(|e| format!("Failed to write transcript: {}", e))?;

    log_info!("Transcript saved successfully");
    Ok(())
}

// Audio level monitoring commands
#[tauri::command]
async fn start_audio_level_monitoring<R: Runtime>(
    app: AppHandle<R>,
    device_names: Vec<String>,
) -> Result<(), String> {
    log_info!(
        "Starting audio level monitoring for devices: {:?}",
        device_names
    );

    audio::simple_level_monitor::start_monitoring(app, device_names)
        .await
        .map_err(|e| format!("Failed to start audio level monitoring: {}", e))
}

#[tauri::command]
async fn stop_audio_level_monitoring() -> Result<(), String> {
    log_info!("Stopping audio level monitoring");

    audio::simple_level_monitor::stop_monitoring()
        .await
        .map_err(|e| format!("Failed to stop audio level monitoring: {}", e))
}

#[tauri::command]
async fn is_audio_level_monitoring() -> bool {
    audio::simple_level_monitor::is_monitoring()
}

// Analytics commands are now handled by analytics::commands module

// Whisper commands are now handled by whisper_engine::commands module

#[tauri::command]
async fn get_audio_devices() -> Result<Vec<AudioDevice>, String> {
    list_audio_devices()
        .await
        .map_err(|e| format!("Failed to list audio devices: {}", e))
}

#[tauri::command]
async fn trigger_microphone_permission() -> Result<bool, String> {
    trigger_audio_permission()
        .map_err(|e| format!("Failed to trigger microphone permission: {}", e))
}

#[tauri::command]
async fn start_recording_with_devices<R: Runtime>(
    app: AppHandle<R>,
    mic_device_name: Option<String>,
    system_device_name: Option<String>,
    initial_mutes: Option<InitialMutes>,
) -> Result<(), String> {
    start_recording_with_devices_and_meeting(app, mic_device_name, system_device_name, None, initial_mutes).await
}

#[tauri::command]
async fn start_recording_with_devices_and_meeting<R: Runtime>(
    app: AppHandle<R>,
    mic_device_name: Option<String>,
    system_device_name: Option<String>,
    meeting_name: Option<String>,
    initial_mutes: Option<InitialMutes>,
) -> Result<(), String> {
    log_info!("ðŸš€ CALLED start_recording_with_devices_and_meeting - Mic: {:?}, System: {:?}, Meeting: {:?}",
             mic_device_name, system_device_name, meeting_name);

    // Clone meeting_name for notification use later
    let meeting_name_for_notification = meeting_name.clone();

    // Call the recording module functions that support meeting names
    let recording_result = match (mic_device_name.clone(), system_device_name.clone()) {
        (None, None) => {
            log_info!(
                "No devices specified, starting with defaults and meeting: {:?}",
                meeting_name
            );
            audio::recording_commands::start_recording_with_meeting_name(app.clone(), meeting_name, initial_mutes.unwrap_or_default())
                .await
        }
        _ => {
            log_info!(
                "Starting with specified devices: mic={:?}, system={:?}, meeting={:?}",
                mic_device_name,
                system_device_name,
                meeting_name
            );
            audio::recording_commands::start_recording_with_devices_and_meeting(
                app.clone(),
                mic_device_name,
                system_device_name,
                meeting_name,
                initial_mutes.unwrap_or_default(),
            )
            .await
        }
    };

    match recording_result {
        Ok(_) => {
            log_info!("Recording started successfully via tauri command");

            // Show recording started notification through NotificationManager
            // This respects user's notification preferences
            let notification_manager_state = app.state::<NotificationManagerState<R>>();
            if let Err(e) = notifications::commands::show_recording_started_notification(
                &app,
                &notification_manager_state,
                meeting_name_for_notification.clone(),
            )
            .await
            {
                log_error!(
                    "Failed to show recording started notification: {}",
                    e
                );
            }

            Ok(())
        }
        Err(e) => {
            log_error!("Failed to start recording via tauri command: {}", e);
            Err(e)
        }
    }
}

#[tauri::command]
async fn set_language_preference(language: String) -> Result<(), String> {
    let mut lang_pref = LANGUAGE_PREFERENCE
        .lock()
        .map_err(|e| format!("Failed to set language preference: {}", e))?;
    log_info!("Setting language preference to: {}", language);
    *lang_pref = language;
    Ok(())
}

// Internal helper function to get language preference (for use within Rust code)
pub fn get_language_preference_internal() -> Option<String> {
    LANGUAGE_PREFERENCE.lock().ok().map(|lang| lang.clone())
}

pub fn run() {
    log::set_max_level(log::LevelFilter::Info);
    crash_report::install_panic_hook();

    // Set the unpackaged Windows app identity before Tauri creates any HWNDs.
    // The taskbar and installer shortcuts use this same AUMID.
    #[cfg(windows)]
    notifications::native_windows::ensure_app_identity();

    let mut builder = tauri::Builder::default();

    #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // Never include arbitrary launch arguments or paths in diagnostics.
            log_info!("Second app instance requested");

            tray::focus_main_window(app);
        }));
    }

    builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(app_update::UpdateDownloadState::default())
        .manage(whisper_engine::parallel_commands::ParallelProcessorState::new())
        .manage(Arc::new(RwLock::new(
            None::<notifications::manager::NotificationManager<tauri::Wry>>,
        )) as NotificationManagerState<tauri::Wry>)
        .manage(audio::init_system_audio_state())
        .manage(summary::summary_engine::ModelManagerState(Arc::new(tokio::sync::Mutex::new(None))))
        .on_page_load(|view, load| {
            // An emit can succeed even with no listeners during a reload.
            if view.label() == "main"
                && matches!(load.event(), tauri::webview::PageLoadEvent::Started)
            {
                crate::meeting_detection::stop_meeting_detection();
            }
        })
        .setup(|_app| {
            if let Err(error) = crash_report::start_session() {
                log::error!("Failed to initialize crash reporting: {error}");
            }
            #[cfg(windows)]
            onnx_runtime::initialize(_app.handle());
            log::info!("Application setup complete");

            // Initialize system tray
            if let Err(e) = tray::create_tray(_app.handle()) {
                log::error!("Failed to create system tray: {}", e);
            }

            // Initialize notification system with proper defaults
            log::info!("Initializing notification system...");
            let app_for_notif = _app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let notif_state = app_for_notif.state::<NotificationManagerState<tauri::Wry>>();
                match notifications::commands::initialize_notification_manager(app_for_notif.clone()).await {
                    Ok(manager) => {
                        // Set default consent and permissions on first launch
                        if let Err(e) = manager.set_consent(true).await {
                            log::error!("Failed to set initial consent: {}", e);
                        }
                        if let Err(e) = manager.request_permission().await {
                            log::error!("Failed to request initial permission: {}", e);
                        }

                        // Store the initialized manager
                        let mut state_lock = notif_state.write().await;
                        *state_lock = Some(manager);
                        log::info!("Notification system initialized with default permissions");
                    }
                    Err(e) => {
                        log::error!("Failed to initialize notification manager: {}", e);
                    }
                }
            });

            // Portable build: one-time, non-destructive migration of any legacy
            // data from the OS app-data dir into the install-local root. Runs
            // BEFORE model/DB init so migrated models + history are picked up.
            crate::paths::migrate_legacy_data(&_app.handle());
            _app.manage(auto_export::AutoExport::new(crate::paths::install_data_root()));

            // Load detection settings. The main WebView signals readiness
            // after recording consent and both meeting listeners are installed.
            crate::meeting_detection::initialize(&_app.handle());

            // Free Whisper/Parakeet VRAM a couple minutes after last STT use.
            audio::common::start_stt_idle_unloader();
            audio::retranscription::start_notifications(_app.handle().clone());

            // Hydrate mic gain (and other recording prefs) into runtime atomics.
            let app_for_prefs = _app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let _ = audio::recording_preferences::load_recording_preferences(&app_for_prefs).await;
            });

            // Set models directory (install-local, portable storage location)
            whisper_engine::commands::set_models_directory(&_app.handle());

            // Initialize Whisper engine on startup
            tauri::async_runtime::spawn(async {
                if let Err(e) = whisper_engine::commands::whisper_init().await {
                    log::error!("Failed to initialize Whisper engine on startup: {}", e);
                }
            });

            // Set Parakeet models directory
            parakeet_engine::commands::set_models_directory(&_app.handle());

            // Initialize Parakeet engine on startup
            tauri::async_runtime::spawn(async {
                if let Err(e) = parakeet_engine::commands::parakeet_init().await {
                    log::error!("Failed to initialize Parakeet engine on startup: {}", e);
                }
            });

            // Initialize ModelManager for summary engine (async, non-blocking)
            let app_handle_for_model_manager = _app.handle().clone();
            tauri::async_runtime::spawn(async move {
                match summary::summary_engine::commands::init_model_manager_at_startup(&app_handle_for_model_manager).await {
                    Ok(_) => log::info!("ModelManager initialized successfully at startup"),
                    Err(e) => {
                        log::warn!("Failed to initialize ModelManager at startup: {}", e);
                        log::warn!("ModelManager will be lazy-initialized on first use");
                    }
                }
            });

            // Trigger system audio permission request on startup (similar to microphone permission)
            // #[cfg(target_os = "macos")]
            // {
            //     tauri::async_runtime::spawn(async {
            //         if let Err(e) = audio::permissions::trigger_system_audio_permission() {
            //             log::warn!("Failed to trigger system audio permission: {}", e);
            //         }
            //     });
            // }

            // Initialize database (handles first launch detection and conditional setup)
            tauri::async_runtime::block_on(async {
                database::setup::initialize_database_on_startup(&_app.handle()).await
            })
            .expect("Failed to initialize database");

            // Initialize bundled templates directory for dynamic template discovery
            log::info!("Initializing bundled templates directory...");
            if let Ok(resource_path) = _app.handle().path().resource_dir() {
                let templates_dir = resource_path.join("templates");
                log::info!("Setting bundled templates directory to: {:?}", templates_dir);
                summary::templates::set_bundled_templates_dir(templates_dir);

                // Speaker-diarization models ship inside the app bundle, so
                // diarization works out of the box with no download.
                let diarization_dir = resource_path.join("resources").join("diarization");
                log::info!("Setting bundled diarization models directory to: {:?}", diarization_dir);
                diarization::set_bundled_dir(diarization_dir);
            } else {
                log::warn!("Failed to resolve resource directory for templates");
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // Minimizing the main window mid-recording shows the compact bar,
            // so the recording never becomes invisible. (Minimize arrives as a
            // Resized event; is_minimized() distinguishes it.)
            if let tauri::WindowEvent::Resized(_) = event {
                if window.label() == "main"
                    && window.is_minimized().unwrap_or(false)
                    && audio::recording_commands::is_recording_active()
                {
                    let app = window.app_handle().clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = minibar::enter_compact_mode(app, None).await;
                    });
                }
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    if let Err(e) = window.hide() {
                        log::error!("Failed to hide main window on close request: {}", e);
                    } else {
                        log::info!("Main window hidden to tray on close request");
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            tray::take_tray_recording_start,
            start_recording,
            stop_recording,
            is_recording,
            get_transcription_status,
            read_audio_file,
            get_meeting_playback_audio,
            audio::waveform::get_waveform_peaks,
            whisper_engine::labs::get_whisper_strict_silence,
            whisper_engine::labs::set_whisper_strict_silence,
            diarization::voice_profiles::get_voice_profiles_enabled,
            diarization::voice_profiles::set_voice_profiles_enabled,
            diarization::voice_profiles::enroll_voice_profile,
            diarization::voice_profiles::enroll_person_voice,
            diarization::voice_profiles::list_voice_profiles,
            diarization::voice_profiles::delete_voice_profile,
            save_transcript,
            analytics::commands::init_analytics,
            analytics::commands::disable_analytics,
            analytics::commands::track_event,
            analytics::commands::identify_user,
            analytics::commands::track_meeting_started,
            analytics::commands::track_recording_started,
            analytics::commands::track_recording_stopped,
            analytics::commands::track_meeting_deleted,
            analytics::commands::track_settings_changed,
            analytics::commands::track_feature_used,
            analytics::commands::is_analytics_enabled,
            analytics::commands::start_analytics_session,
            analytics::commands::end_analytics_session,
            analytics::commands::track_daily_active_user,
            analytics::commands::track_user_first_launch,
            analytics::commands::is_analytics_session_active,
            analytics::commands::track_summary_generation_started,
            analytics::commands::track_summary_generation_completed,
            analytics::commands::track_summary_regenerated,
            analytics::commands::track_model_changed,
            analytics::commands::track_custom_prompt_used,
            analytics::commands::track_meeting_ended,
            analytics::commands::track_analytics_enabled,
            analytics::commands::track_analytics_disabled,
            analytics::commands::track_analytics_transparency_viewed,
            whisper_engine::commands::whisper_init,
            whisper_engine::commands::whisper_get_available_models,
            whisper_engine::commands::whisper_load_model,
            whisper_engine::commands::whisper_get_current_model,
            whisper_engine::commands::whisper_is_model_loaded,
            whisper_engine::commands::whisper_unload_model,
            whisper_engine::commands::force_unload_stt_models,
            whisper_engine::commands::force_unload_all_models,
            whisper_engine::commands::get_local_stack_status,
            whisper_engine::commands::get_cuda_reconfiguration_status,
            whisper_engine::commands::whisper_has_available_models,
            whisper_engine::commands::whisper_validate_model_ready,
            whisper_engine::commands::whisper_transcribe_audio,
            whisper_engine::commands::whisper_get_models_directory,
            whisper_engine::commands::whisper_download_model,
            whisper_engine::commands::whisper_cancel_download,
            whisper_engine::commands::whisper_delete_corrupted_model,
            // Local Cohere Transcribe 2 post-call model commands
            cohere_engine::commands::cohere_get_available_models,
            cohere_engine::commands::cohere_get_models_directory,
            cohere_engine::commands::cohere_download_model,
            cohere_engine::commands::cohere_cancel_download,
            cohere_engine::commands::cohere_load_model,
            cohere_engine::commands::cohere_validate_model_ready,
            cohere_engine::commands::cohere_unload_model,
            cohere_engine::commands::cohere_is_model_loaded,
            cohere_engine::commands::cohere_get_current_model,
            // Parakeet engine commands
            parakeet_engine::commands::parakeet_init,
            parakeet_engine::labs::get_parakeet_gpu_enabled,
            parakeet_engine::labs::set_parakeet_gpu_enabled,
            parakeet_engine::commands::parakeet_get_available_models,
            parakeet_engine::commands::parakeet_load_model,
            parakeet_engine::commands::parakeet_get_current_model,
            parakeet_engine::commands::parakeet_is_model_loaded,
            parakeet_engine::commands::parakeet_has_available_models,
            parakeet_engine::commands::parakeet_validate_model_ready,
            parakeet_engine::commands::parakeet_transcribe_audio,
            parakeet_engine::commands::parakeet_get_models_directory,
            parakeet_engine::commands::parakeet_download_model,
            parakeet_engine::commands::parakeet_retry_download,
            parakeet_engine::commands::parakeet_cancel_download,
            parakeet_engine::commands::parakeet_delete_corrupted_model,
            parakeet_engine::commands::open_parakeet_models_folder,
            // Parallel processing commands
            whisper_engine::parallel_commands::initialize_parallel_processor,
            whisper_engine::parallel_commands::start_parallel_processing,
            whisper_engine::parallel_commands::pause_parallel_processing,
            whisper_engine::parallel_commands::resume_parallel_processing,
            whisper_engine::parallel_commands::stop_parallel_processing,
            whisper_engine::parallel_commands::get_parallel_processing_status,
            whisper_engine::parallel_commands::get_system_resources,
            whisper_engine::parallel_commands::check_resource_constraints,
            whisper_engine::parallel_commands::calculate_optimal_workers,
            whisper_engine::parallel_commands::prepare_audio_chunks,
            whisper_engine::parallel_commands::test_parallel_processing_setup,
            get_audio_devices,
            get_check_updates_on_launch,
            set_check_updates_on_launch,
            mcp_access::mcp_access_status,
            mcp_access::mcp_access_meetings,
            mcp_access::mcp_access_review,
            mcp_access::mcp_access_approve,
            mcp_access::mcp_access_revoke,
            app_update::download_app_update,
            app_update::cancel_app_update_download,
            app_update::install_downloaded_app_update,
            crash_report::get_pending_crash_report,
            crash_report::create_crash_report_zip,
            crash_report::dismiss_pending_crash_report,
            crash_report::prepare_for_app_restart,
            crash_report::resume_crash_session,
            trigger_microphone_permission,
            onnx_runtime::check_transcription_runtime,
            start_recording_with_devices,
            start_recording_with_devices_and_meeting,
            start_audio_level_monitoring,
            stop_audio_level_monitoring,
            is_audio_level_monitoring,
            // Recording pause/resume commands
            audio::recording_commands::pause_recording,
            audio::recording_commands::resume_recording,
            audio::recording_commands::is_recording_paused,
            audio::recording_commands::set_microphone_muted,
            audio::recording_commands::set_system_audio_muted,
            audio::recording_commands::get_recording_state,
            audio::recording_commands::get_meeting_folder_path,
            // Reload sync commands (retrieve transcript history and meeting name)
            audio::recording_commands::get_transcript_history,
            audio::recording_commands::get_recording_meeting_name,
            // Device monitoring commands (AirPods/Bluetooth disconnect/reconnect)
            audio::recording_commands::poll_audio_device_events,
            audio::recording_commands::get_reconnection_status,
            audio::recording_commands::attempt_device_reconnect,
            // Playback device detection (Bluetooth warning)
            audio::recording_commands::get_active_audio_output,
            // Audio recovery commands (for transcript recovery feature)
            audio::incremental_saver::recover_audio_from_checkpoints,
            audio::incremental_saver::cleanup_checkpoints,
            audio::incremental_saver::has_audio_checkpoints,
            console_utils::show_console,
            console_utils::hide_console,
            console_utils::toggle_console,
            claude_cli::commands::claude_cli_get_status,
            claude_cli::commands::claude_cli_list_models,
            claude_cli::commands::claude_cli_get_path,
            claude_cli::commands::claude_cli_save_path,
            claude_cli::commands::claude_cli_test_connection,
            ollama::get_ollama_models,
            ollama::pull_ollama_model,
            ollama::delete_ollama_model,
            ollama::get_ollama_model_context,
            openai::openai::get_openai_models,
            anthropic::anthropic::get_anthropic_models,
            groq::groq::get_groq_models,
            api::api_get_meetings,
            api::api_search_transcripts,
            database::repositories::person::api_global_search,
            database::repositories::person::api_get_person_profile,
            database::repositories::person::api_list_people,
            database::repositories::person::api_update_person_notes,
            database::repositories::person::api_create_person,
            database::repositories::person::api_update_person,
            database::repositories::person::api_merge_people,
            database::repositories::person::api_delete_person,
            database::repositories::group::api_list_groups,
            database::repositories::group::api_create_group,
            database::repositories::group::api_update_group,
            database::repositories::group::api_delete_group,
            database::repositories::group::api_get_group,
            database::repositories::group::api_set_meeting_group,
            database::repositories::group::api_set_meetings_group,
            database::repositories::group::api_get_meeting_group,
            database::repositories::action_item::api_list_action_items,
            database::repositories::action_item::api_create_action_item,
            database::repositories::action_item::api_update_action_item,
            database::repositories::action_item::api_delete_action_item,
            database::repositories::action_item::api_sync_ai_action_items,
            database::repositories::action_item::api_list_unsynced_action_meetings,
            database::repositories::meeting_notes::api_get_meeting_notes,
            database::repositories::meeting_notes::api_save_meeting_notes,
            api::api_get_meeting_audio,
            meeting_detection::get_meeting_detection_settings,
            meeting_detection::set_meeting_detection_settings,
            meeting_detection::start_meeting_detection,
            meeting_detection::stop_meeting_detection,
            diarization::diarization_models_available,
            diarization::diarization_model_directory,
            diarization::diarization_download_size,
            diarization::download_diarization_models,
            optional_models::uninstall_optional_model,
            diarization::diarize_recording,
            diarization::diarize_meeting,
            diarization::rename_meeting_speaker,
            diarization::reassign_transcript_speaker,
            diarization::get_diarization_engine,
            diarization::set_diarization_engine,
            diarization::diarization_get_status,
            diarization::set_diarization_config,
            diarization::open_diarization_model_directory,
            minibar::enter_compact_mode,
            minibar::exit_compact_mode,
            minibar::is_compact_mode,
            minibar::compact_bar_pin,
            minibar::stop_recording_from_minibar,
            api::api_get_profile,
            api::api_save_profile,
            api::api_update_profile,
            api::api_get_model_config,
            api::api_save_model_config,
            api::api_get_api_key,
            // api::api_get_auto_generate_setting,
            // api::api_save_auto_generate_setting,
            api::api_get_transcript_config,
            api::api_save_transcript_config,
            api::api_get_post_call_transcript_config,
            api::api_save_post_call_transcript_config,
            api::api_get_transcript_api_key,
            api::api_get_vocabulary,
            api::api_save_global_vocabulary,
            api::api_save_meeting_vocabulary,
            api::api_delete_meeting,
            api::api_get_meeting,
            api::api_get_meeting_metadata,
            api::api_get_meeting_transcripts,
            api::api_save_meeting_title,
            api::api_save_transcript,
            auto_export::commands::api_get_auto_export,
            auto_export::commands::api_select_auto_export_folder,
            auto_export::commands::api_save_auto_export,
            auto_export::commands::api_retry_auto_exports,
            auto_export::commands::api_next_auto_export,
            auto_export::commands::api_finish_auto_export,
            api::open_meeting_folder,
            api::test_backend_connection,
            api::debug_backend_connection,
            api::open_external_url,
            // Custom OpenAI commands
            api::api_save_custom_openai_config,
            api::api_get_custom_openai_config,
            api::api_test_custom_openai_connection,
            // Summary commands
            summary::commands::api_process_transcript,
            summary::commands::api_get_summary,
            summary::commands::api_get_summary_timeout,
            summary::commands::api_save_summary_timeout,
            summary::commands::api_save_meeting_summary,
            summary::commands::api_get_meeting_summary_language,
            summary::commands::api_save_meeting_summary_language,
            summary::commands::api_get_meeting_detected_summary_language,
            summary::commands::api_save_meeting_detected_summary_language,
            summary::commands::api_detect_transcript_summary_language,
            summary::commands::api_cancel_summary,
            // Template commands
            summary::template_commands::api_list_templates,
            summary::template_commands::api_set_default_template,
            summary::template_commands::api_get_template_details,
            summary::template_commands::api_validate_template,
            summary::template_commands::api_save_custom_template,
            summary::template_commands::api_delete_custom_template,
            summary::template_commands::api_is_custom_template,
            live_assistant::ask_live_assistant,
            live_assistant::ask_person,
            live_assistant::api_ask_meeting,
            live_assistant::ollama_embed,
            // Built-in AI commands
            summary::summary_engine::commands::builtin_ai_list_models,
            summary::summary_engine::commands::builtin_ai_get_model_info,
            summary::summary_engine::commands::builtin_ai_download_model,
            summary::summary_engine::commands::builtin_ai_cancel_download,
            summary::summary_engine::commands::builtin_ai_delete_model,
            summary::summary_engine::commands::builtin_ai_is_model_ready,
            summary::summary_engine::commands::builtin_ai_get_available_summary_model,
            summary::summary_engine::commands::builtin_ai_get_recommended_model,
            openrouter::get_openrouter_models,
            audio::recording_preferences::get_recording_preferences,
            audio::recording_preferences::set_recording_preferences,
            audio::recording_preferences::get_default_recordings_folder_path,
            audio::recording_preferences::open_recordings_folder,
            audio::recording_preferences::discard_recording_folder,
            audio::recording_preferences::select_recording_folder,
            audio::recording_preferences::get_recordable_apps,
            audio::recording_preferences::select_custom_app_executable,
            audio::recording_preferences::get_available_audio_backends,
            audio::recording_preferences::get_current_audio_backend,
            audio::recording_preferences::set_audio_backend,
            audio::recording_preferences::get_audio_backend_info,
            // Language preference commands
            set_language_preference,
            // Notification system commands
            notifications::commands::get_notification_settings,
            notifications::commands::set_notification_settings,
            notifications::commands::request_notification_permission,
            notifications::commands::show_notification,
            notifications::commands::show_simple_notification,
            notifications::commands::show_test_notification,
            notifications::commands::is_dnd_active,
            notifications::commands::get_system_dnd_status,
            notifications::commands::set_manual_dnd,
            notifications::commands::set_notification_consent,
            notifications::commands::clear_notifications,
            notifications::commands::is_notification_system_ready,
            notifications::commands::initialize_notification_manager_manual,
            notifications::commands::test_notification_with_auto_consent,
            notifications::commands::get_notification_stats,
            // System audio capture commands
            audio::system_audio_commands::start_system_audio_capture_command,
            audio::system_audio_commands::list_system_audio_devices_command,
            audio::system_audio_commands::check_system_audio_permissions_command,
            audio::system_audio_commands::start_system_audio_monitoring,
            audio::system_audio_commands::stop_system_audio_monitoring,
            audio::system_audio_commands::get_system_audio_monitoring_status,
            // Screen Recording permission commands
            audio::permissions::check_screen_recording_permission_command,
            audio::permissions::request_screen_recording_permission_command,
            audio::permissions::trigger_system_audio_permission_command,
            audio::permissions::get_system_audio_permission_status,
            // Database import commands
            database::commands::check_first_launch,
            database::commands::select_legacy_database_path,
            database::commands::detect_legacy_database,
            database::commands::check_default_legacy_database,
            database::commands::check_homebrew_database,
            database::commands::import_and_initialize_database,
            database::commands::initialize_fresh_database,
            // Database and Models path commands
            database::commands::get_database_directory,
            database::commands::open_database_folder,
            whisper_engine::commands::open_models_folder,
            // Onboarding commands
            onboarding::get_onboarding_status,
            onboarding::save_onboarding_status_cmd,
            onboarding::reset_onboarding_status_cmd,
            onboarding::complete_onboarding,
            // System settings commands
            #[cfg(target_os = "macos")]
            utils::open_system_settings,
            // Retranscription commands
            audio::retranscription::start_retranscription_command,
            audio::retranscription::control_retranscription,
            audio::retranscription::retranscription_queue,
            audio::retranscription::is_retranscription_in_progress_command,
            // Import audio commands
            audio::import::select_and_validate_audio_command,
            audio::import::validate_audio_file_command,
            audio::import::start_import_audio_command,
            audio::import::cancel_import_command,
            audio::import::is_import_in_progress_command,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app_handle, event| {
            match event {
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen { .. } => {
                    tray::focus_main_window(_app_handle);
                }
                tauri::RunEvent::Exit => {
                    log::info!("Application exiting, cleaning up resources...");
                    audio::retranscription::QUEUE.close();
                    tauri::async_runtime::block_on(async {
                        // Let cancelled workers reap converters and remove their
                        // temporary files. A native inference may still be in
                        // progress when quitting; it can no longer publish.
                        if tokio::time::timeout(
                            std::time::Duration::from_secs(3),
                            audio::retranscription::QUEUE.drained(),
                        ).await.is_err() {
                            log::warn!("Finishing shutdown with a cancelled transcription still in native code");
                        }
                        // Uncommitted work is cancelled. Let any in-flight
                        // commit finish its mirrors before closing SQLite.
                        let _publication = audio::retranscription::PUBLICATION.lock().await;
                        // Clean up database connection and checkpoint WAL
                        if let Some(app_state) = _app_handle.try_state::<state::AppState>() {
                            log::info!("Starting database cleanup...");
                            if let Err(e) = app_state.db_manager.cleanup().await {
                                log::error!("Failed to cleanup database: {}", e);
                            } else {
                                log::info!("Database cleanup completed successfully");
                            }
                        } else {
                            log::warn!("AppState not available for database cleanup (likely first launch)");
                        }

                        // Clean up sidecar
                        log::info!("Cleaning up sidecar...");
                        if let Err(e) = summary::summary_engine::force_shutdown_sidecar().await {
                            log::error!("Failed to force shutdown sidecar: {}", e);
                        }
                    });
                    if let Err(error) = crash_report::finish_session() {
                        log::warn!("Failed to mark the crash session as clean: {error}");
                    }
                    log::info!("Application cleanup complete");
                }
                _ => {}
            }
        });
}
