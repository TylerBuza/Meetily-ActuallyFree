use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex,
};
use std::time::{Duration, Instant};
use tauri::{
    menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, Runtime,
};

#[derive(Debug, Clone)]
pub enum RecordingState {
    Stopped,
    Starting,
    Recording,
    Pausing,
    Paused,
    Resuming,
    Stopping,
}

pub fn create_tray<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    // Start with default menu, will update with actual state after initialization
    // Pass can_record=true initially, will be updated by update_tray_menu immediately
    let menu = build_menu(app, RecordingState::Stopped, true)?;

    TrayIconBuilder::with_id("main-tray")
        .menu(&menu)
        // Tauri shows the tray menu on left-click by default, which swallows the
        // click before any handler runs — so clicking the icon only ever opened
        // the menu and never the app. Reserve left-click for "open the window"
        // and leave the menu on right-click, which is what people expect.
        .show_menu_on_left_click(false)
        .tooltip("Meetily - Actually Free")
        .icon(app.default_window_icon().unwrap().clone())
        .on_menu_event(|app, event| handle_menu_event(app, event.id.as_ref()))
        .on_tray_icon_event(|tray, event| {
            use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
            // Act on release rather than press, so a click-and-drag doesn't
            // count, and only for the left button.
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                focus_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    // Update tray menu with actual recording state after creation
    update_tray_menu(app);

    Ok(())
}

fn handle_menu_event<R: Runtime>(app: &AppHandle<R>, item_id: &str) {
    match item_id {
        "start_recording" => start_recording_handler(app),
        "pause_recording" => pause_recording_handler(app),
        "resume_recording" => resume_recording_handler(app),
        "stop_recording" => stop_recording_handler(app),
        "open_window" => focus_main_window(app),
        "settings" => {
            focus_main_window(app);
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.eval("window.location.assign('/settings')");
            }
        }
        "check_updates" => check_updates_handler(app),
        "quit" => app.exit(0),
        _ => {}
    }
}

// The event is a wakeup, not authorization to toggle recording. The main
// WebView can still be loading; it claims one recent request after listening.
enum TrayStart {
    Idle,
    Requested(Instant),
    Starting,
}

static TRAY_START: Mutex<TrayStart> = Mutex::new(TrayStart::Idle);

impl TrayStart {
    fn request(&mut self, now: Instant, busy: bool) -> bool {
        if busy || matches!(self, Self::Starting) {
            return false;
        }
        *self = Self::Requested(now);
        true
    }

    fn take(&mut self, now: Instant, busy: bool) -> bool {
        let Self::Requested(at) = *self else { return false };
        *self = Self::Idle;
        !busy && now.duration_since(at) < Duration::from_secs(60)
    }
}

fn start_recording_handler<R: Runtime>(app: &AppHandle<R>) {
    focus_main_window(app);
    let now = Instant::now();
    if !TRAY_START.lock().unwrap().request(now, crate::audio::recording_commands::recording_busy()) {
        return;
    }
    if let Err(error) = app.emit_to("main", "request-recording-start", ()) {
        let mut state = TRAY_START.lock().unwrap();
        if matches!(*state, TrayStart::Requested(at) if at == now) {
            *state = TrayStart::Idle;
        }
        log::error!("Cannot notify the recorder: {error}");
    }
}

#[tauri::command]
pub fn take_tray_recording_start<R: Runtime>(window: tauri::WebviewWindow<R>) -> bool {
    window.label() == "main" && TRAY_START.lock().unwrap().take(
        Instant::now(),
        crate::audio::recording_commands::recording_busy(),
    )
}

struct Starting<'a, F: Fn()> {
    state: &'a Mutex<TrayStart>,
    refresh: F,
}

impl<F: Fn()> Drop for Starting<'_, F> {
    fn drop(&mut self) {
        *self.state.lock().unwrap() = TrayStart::Idle;
        (self.refresh)();
    }
}

// Only the serialized native start owns the disabled menu. A failed JS
// preflight or a closed WebView therefore cannot leave the tray disabled.
fn begin_start<'a>(state: &'a Mutex<TrayStart>, refresh: impl Fn() + 'a) -> impl Drop + 'a {
    *state.lock().unwrap() = TrayStart::Starting;
    Starting { state, refresh }
}

pub fn recording_starting<R: Runtime>(app: &AppHandle<R>) -> impl Drop + '_ {
    let guard = begin_start(&TRAY_START, move || update_tray_menu(app));
    set_tray_state(app, RecordingState::Starting);
    guard
}

#[cfg(test)]
mod tray_start_tests {
    use super::*;

    #[test]
    fn tray_start_is_single_use_and_never_toggles_an_active_recording() {
        let mut state = TrayStart::Idle;
        let now = Instant::now();
        assert!(!state.request(now, true));
        assert!(!state.take(now, false));
        assert!(state.request(now, false));
        assert!(!state.take(now, true)); // Another launch won the race.
        assert!(!state.take(now, false));
        assert!(state.request(now, false));
        assert!(!state.take(now + Duration::from_secs(60), false));
        assert!(state.request(now, false));
        assert!(state.take(now + Duration::from_secs(1), false));
        assert!(!state.take(now, false)); // Startup drain and event delivery.
    }

    #[test]
    fn tray_start_clears_pending_and_refreshes_on_every_native_exit() {
        let now = Instant::now();
        let state = Mutex::new(TrayStart::Requested(now));
        let refreshes = std::cell::Cell::new(0);
        let attempt = |validation: Result<(), &'static str>| {
            let _guard = begin_start(&state, || refreshes.set(refreshes.get() + 1));
            assert!(!state.lock().unwrap().request(now, false));
            validation?;
            Ok::<_, &str>(())
        };
        assert!(attempt(Err("invalid device")).is_err());
        assert_eq!(refreshes.get(), 1);
        assert!(!state.lock().unwrap().take(now, false));
        assert!(state.lock().unwrap().request(now, false));
        assert!(attempt(Ok(())).is_ok());
        assert_eq!(refreshes.get(), 2);
        assert!(!state.lock().unwrap().take(now, false));
    }
}

fn pause_recording_handler<R: Runtime>(app: &AppHandle<R>) {
    // Immediately show pausing state
    set_tray_state(app, RecordingState::Pausing);

    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = crate::audio::recording_commands::pause_recording(app_clone.clone()).await {
            log::error!("Failed to pause recording from tray: {}", e);
            // Revert to current state on error
            update_tray_menu_async(&app_clone).await;
        } else {
            log::info!("Recording paused from tray");
            // The pause_recording function will call update_tray_menu, so no need to call it here
        }
    });
}

fn resume_recording_handler<R: Runtime>(app: &AppHandle<R>) {
    // Immediately show resuming state
    set_tray_state(app, RecordingState::Resuming);

    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = crate::audio::recording_commands::resume_recording(app_clone.clone()).await
        {
            log::error!("Failed to resume recording from tray: {}", e);
            // Revert to current state on error
            update_tray_menu_async(&app_clone).await;
        } else {
            log::info!("Recording resumed from tray");
            // The resume_recording function will call update_tray_menu, so no need to call it here
        }
    });
}

fn stop_recording_handler<R: Runtime>(app: &AppHandle<R>) {
    // Immediately show stopping state
    set_tray_state(app, RecordingState::Stopping);

    focus_main_window(app);
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        log::info!("Tray: Stopping recording...");

        // Generate save path (same as RecordingControls.tsx)
        let data_dir = crate::paths::install_data_root();

        let timestamp = chrono::Local::now().format("%Y-%m-%dT%H-%M-%S").to_string();
        let save_path = data_dir.join(format!("recording-{}.wav", timestamp));

        // Call Rust stop_recording command (like pause/resume pattern)
        let stop_result = crate::audio::recording_commands::stop_recording(
            app_clone.clone(),
            crate::audio::recording_commands::RecordingArgs {
                save_path: save_path.to_string_lossy().to_string(),
            },
        )
        .await;

        // Handle result
        match stop_result {
            Ok(crate::audio::recording_commands::StopOutcome::Completed) => {
                log::info!("Tray: Recording stopped successfully");
            }
            Ok(crate::audio::recording_commands::StopOutcome::AlreadyStopping) => {
                log::info!("Tray: Recording stop is already in progress");
            }
            Ok(crate::audio::recording_commands::StopOutcome::AlreadyStopped) => {
                log::info!("Tray: Recording was already stopped");
                update_tray_menu_async(&app_clone).await;
            }
            Err(e) => {
                log::error!("Tray: Failed to stop recording: {}", e);
                // Revert tray state on error
                update_tray_menu_async(&app_clone).await;
            }
        }
    });
}

fn check_updates_handler<R: Runtime>(app: &AppHandle<R>) {
    focus_main_window(app);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval(
            "window.dispatchEvent(new CustomEvent('check-updates-from-tray'))"
        );
    }
}

// A model/onboarding check can finish after a newer transition. Recheck the
// revision on the UI thread before replacing the actual menu.
static MENU_REVISION: AtomicU64 = AtomicU64::new(0);

pub fn update_tray_menu<R: Runtime>(app: &AppHandle<R>) {
    let revision = MENU_REVISION.fetch_add(1, Ordering::SeqCst) + 1;
    // For sync update, spawn async task to get current state
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        // Small delay to ensure recording state has been updated
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
        refresh_tray_menu(&app_clone, revision).await;
    });
}

pub fn set_tray_state<R: Runtime>(app: &AppHandle<R>, state: RecordingState) {
    let revision = MENU_REVISION.fetch_add(1, Ordering::SeqCst) + 1;
    install_menu(app, state, true, revision);
}

async fn get_current_recording_state() -> RecordingState {
    if matches!(*TRAY_START.lock().unwrap(), TrayStart::Starting) {
        return RecordingState::Starting;
    }
    // Check if currently recording
    let is_recording = crate::audio::recording_commands::is_recording().await;
    log::info!(
        "Tray: get_current_recording_state - is_recording: {}",
        is_recording
    );

    if !is_recording {
        log::info!("Tray: Recording state is Stopped");
        return RecordingState::Stopped;
    }

    // Check if paused
    let is_paused = crate::audio::recording_commands::is_recording_paused().await;
    log::info!("Tray: is_paused: {}", is_paused);

    if is_paused {
        log::info!("Tray: Recording state is Paused");
        RecordingState::Paused
    } else {
        log::info!("Tray: Recording state is Recording");
        RecordingState::Recording
    }
}

/// Check if recording is allowed based on onboarding status and transcription model availability
/// Returns true if:
/// - Onboarding is complete (user may prefer Whisper later), OR
/// - Parakeet transcription model is ready (downloaded)
async fn check_can_record<R: Runtime>(app: &AppHandle<R>) -> bool {
    // First check if onboarding is complete
    let onboarding_complete = match crate::onboarding::load_onboarding_status(app).await {
        Ok(status) => status.completed,
        Err(e) => {
            log::warn!("Tray: Failed to load onboarding status: {}, assuming complete", e);
            true // Assume complete if we can't check (safe default)
        }
    };

    // If onboarding is complete, always allow recording
    // (user may prefer Whisper or have their own transcription setup)
    if onboarding_complete {
        return true;
    }

    // During onboarding, check if Parakeet transcription model is ready
    match crate::parakeet_engine::commands::parakeet_has_available_models().await {
        Ok(has_models) => has_models,
        Err(e) => {
            log::warn!("Tray: Failed to check Parakeet models: {}, assuming not ready", e);
            false
        }
    }
}

pub async fn update_tray_menu_async<R: Runtime>(app: &AppHandle<R>) {
    let revision = MENU_REVISION.fetch_add(1, Ordering::SeqCst) + 1;
    refresh_tray_menu(app, revision).await;
}

async fn refresh_tray_menu<R: Runtime>(app: &AppHandle<R>, revision: u64) {
    let can_record = check_can_record(app).await;
    install_menu(app, get_current_recording_state().await, can_record, revision);
}

fn install_menu<R: Runtime>(app: &AppHandle<R>, state: RecordingState, can_record: bool, revision: u64) {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        if MENU_REVISION.load(Ordering::SeqCst) != revision {
            return;
        }
        let Some(tray) = handle.tray_by_id("main-tray") else { return };
        if let Err(error) = build_menu(&handle, state, can_record).and_then(|menu| tray.set_menu(Some(menu))) {
            log::error!("Tray: Failed to update menu: {error}");
        }
    }) {
        log::error!("Tray: Failed to schedule menu update: {error}");
    }
}

fn build_menu<R: Runtime>(
    app: &AppHandle<R>,
    state: RecordingState,
    can_record: bool, // True if recording is allowed (onboarding complete OR transcription model ready)
) -> tauri::Result<tauri::menu::Menu<R>> {
    let mut builder = MenuBuilder::new(app);

    // If recording is not allowed (during onboarding, no transcription model), show disabled message
    if !can_record {
        builder = builder.item(
            &MenuItemBuilder::new("⏳ Downloading transcription model...")
                .enabled(false)
                .build(app)?,
        );
    } else {
        match state {
            RecordingState::Stopped => {
                builder = builder
                    .item(&MenuItemBuilder::with_id("start_recording", "Start Recording").build(app)?);
            }
            RecordingState::Starting => {
                builder = builder.item(
                    &MenuItemBuilder::new("🔄 Starting Recording...")
                        .enabled(false)
                        .build(app)?,
                );
            }
            RecordingState::Recording => {
                builder = builder
                    .item(&MenuItemBuilder::with_id("pause_recording", "⏸ Pause Recording").build(app)?)
                    .item(&MenuItemBuilder::with_id("stop_recording", "⏹ Stop Recording").build(app)?);
            }
            RecordingState::Pausing => {
                builder = builder
                    .item(
                        &MenuItemBuilder::new("⏸ Pausing...")
                            .enabled(false)
                            .build(app)?,
                    )
                    .item(&MenuItemBuilder::with_id("stop_recording", "⏹ Stop Recording").build(app)?);
            }
            RecordingState::Paused => {
                builder = builder
                    .item(
                        &MenuItemBuilder::with_id("resume_recording", "▶ Resume Recording")
                            .build(app)?,
                    )
                    .item(&MenuItemBuilder::with_id("stop_recording", "⏹ Stop Recording").build(app)?);
            }
            RecordingState::Resuming => {
                builder = builder
                    .item(
                        &MenuItemBuilder::new("▶ Resuming...")
                            .enabled(false)
                            .build(app)?,
                    )
                    .item(&MenuItemBuilder::with_id("stop_recording", "⏹ Stop Recording").build(app)?);
            }
            RecordingState::Stopping => {
                builder = builder.item(
                    &MenuItemBuilder::new("⏹ Stopping...")
                        .enabled(false)
                        .build(app)?,
                );
            }
        }
    }

    builder = builder
        .item(&PredefinedMenuItem::separator(app)?)
        .item(&MenuItemBuilder::with_id("open_window", "Open Main Window").build(app)?)
        .item(&MenuItemBuilder::with_id("settings", "Settings").build(app)?);

    #[cfg(not(target_os = "macos"))]
    {
        builder = builder
            .item(&MenuItemBuilder::with_id("check_updates", "Check for Updates").build(app)?);
    }

    builder
        .item(&PredefinedMenuItem::separator(app)?)
        .item(&MenuItemBuilder::with_id("quit", "Quit").build(app)?)
        .build()
}

pub(crate) fn focus_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        if let Err(e) = window.unminimize() {
            log::error!("Failed to unminimize main window: {}", e);
        }

        if let Err(e) = window.show() {
            log::error!("Failed to show main window: {}", e);
        }

        if let Err(e) = window.set_focus() {
            log::error!("Failed to focus main window: {}", e);
        }

        if let Err(e) = window.eval("window.focus()") {
            log::error!("Failed to focus main webview: {}", e);
        }
    } else {
        log::warn!("Could not find main window");
    }
}
