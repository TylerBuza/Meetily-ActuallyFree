//! Compact recording mode.
//!
//! While a meeting is being recorded the full window is mostly in the way â€” the
//! user is working in other apps. Compact mode hides it and shows a small
//! frameless, optionally pinned bar with the timer, input meters and the
//! pause/stop controls, so recording stays visible and controllable without
//! occupying the screen.
//!
//! The bar is a separate webview window (label `minibar`) rendering the
//! `/minibar` route, rather than a resized main window: the main window keeps
//! its own state and layout untouched, so expanding again is instant and
//! nothing has to be re-mounted or re-fetched.

use std::io::{Read, Write};
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Mutex,
};
use std::time::Duration;

use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};

const MINIBAR_LABEL: &str = "minibar";
const MINIBAR_WIDTH: f64 = 680.0;
// The WebView paints its border slightly inside this rounded window.
const MINIBAR_HEIGHT: f64 = 72.0;
#[cfg(target_os = "windows")]
const MINIBAR_RADIUS: f64 = 24.0;
const IPC_CLOSE_DELAY: Duration = Duration::from_millis(500);
const PIN_PREFERENCE: &str = "compact_bar_pin";

// Serialize window lifecycle changes so a queued minimize request cannot race a
// recording stop and recreate the bar after native shutdown hid it.
static MINIBAR_LIFECYCLE: Mutex<()> = Mutex::new(());
static MAIN_HIDDEN_BY_MINIBAR: AtomicBool = AtomicBool::new(false);
static MINIBAR_GENERATION: AtomicU64 = AtomicU64::new(0);

fn read_pin(path: &Path) -> bool {
    // Only the exact value staged by this app opts out of the default.
    let mut value = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(6).read_to_end(&mut value))
        .is_err()
        || value != b"false"
}

fn stage_pin(folder: &Path, pinned: bool) -> std::io::Result<tempfile::NamedTempFile> {
    let mut staged = tempfile::NamedTempFile::new_in(folder)?;
    staged.write_all(if pinned { b"true" } else { b"false" })?;
    staged.as_file().sync_all()?;
    Ok(staged)
}

fn current_pin<R: Runtime>(window: &tauri::WebviewWindow<R>) -> tauri::Result<bool> {
    // Drain the runtime window queue before checking the actual Win32 flag.
    let reported = window.is_always_on_top()?;
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, GWL_EXSTYLE, WS_EX_TOPMOST,
        };
        let hwnd = window.hwnd()?.0;
        let topmost = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) };
        let _ = reported;
        return Ok(topmost & WS_EX_TOPMOST as isize != 0);
    }
    #[cfg(not(target_os = "windows"))]
    Ok(reported)
}

/// Only the issuing compact window can change its pin. Never resolve a new
/// window by label here: a command may be in flight when its window closes.
#[tauri::command]
pub async fn compact_bar_pin<R: Runtime>(
    window: tauri::WebviewWindow<R>,
    pinned: Option<bool>,
) -> Result<bool, String> {
    if window.label() != MINIBAR_LABEL {
        return Err("Only the compact recorder can change its pin".into());
    }
    let generation = MINIBAR_GENERATION.load(Ordering::SeqCst);
    // Prepare and flush the write before taking the lifecycle lock. Only
    // the atomic replacement needs to be ordered with window recreation.
    let save = pinned
        .map(|pinned| {
            let folder = crate::paths::install_data_root();
            let staged = stage_pin(&folder, pinned)?;
            Ok::<_, std::io::Error>((pinned, staged, folder.join(PIN_PREFERENCE)))
        })
        .transpose()
        .map_err(|e| e.to_string())?;
    let _lifecycle = MINIBAR_LIFECYCLE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if generation != MINIBAR_GENERATION.load(Ordering::SeqCst)
        || !window.is_visible().unwrap_or(false)
    {
        return Err("Compact recorder is closed".into());
    }
    let previous = current_pin(&window).map_err(|e| e.to_string())?;
    let Some((pinned, staged, path)) = save else {
        return Ok(previous);
    };
    window
        .set_always_on_top(pinned)
        .map_err(|e| e.to_string())?;
    // Save only a confirmed change. On a failed write, restore the previous
    // window flag and let the UI reread it, even if restoration also fails.
    let result = (|| {
        if current_pin(&window).map_err(|e| e.to_string())? != pinned {
            return Err("Could not change window stacking".into());
        }
        staged.persist(path).map(|_| ()).map_err(|e| e.to_string())
    })();
    if let Err(error) = result {
        let _ = window.set_always_on_top(previous);
        return Err(error);
    }
    Ok(pinned)
}

/// Drop the square window frame and clip the HWND to the bar's rounded rect.
fn fit_minibar_shape<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_STYLE, SWP_FRAMECHANGED,
            SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_BORDER, WS_CAPTION,
            WS_THICKFRAME,
        };

        let Ok(handle) = window.hwnd() else {
            return;
        };
        let hwnd = handle.0;

        // Register before measuring: the physical clip is tied to the new
        // client size when the bar moves to a monitor with a different DPI.
        let handle = hwnd as usize;
        window.on_window_event(move |event| {
            if let tauri::WindowEvent::ScaleFactorChanged {
                scale_factor,
                new_inner_size,
                ..
            } = event
            {
                set_minibar_region(handle as _, *new_inner_size, *scale_factor);
            }
        });
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
            let cleaned =
                style & !(WS_CAPTION as isize | WS_THICKFRAME as isize | WS_BORDER as isize);
            SetWindowLongPtrW(hwnd, GWL_STYLE, cleaned);
            SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
        if let Ok(size) = window.inner_size() {
            set_minibar_region(hwnd, size, window.scale_factor().unwrap_or(1.0));
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = window;
    }
}

#[cfg(target_os = "windows")]
fn set_minibar_region(
    hwnd: windows_sys::Win32::Foundation::HWND,
    size: tauri::PhysicalSize<u32>,
    scale: f64,
) {
    use windows_sys::Win32::Graphics::Gdi::{CreateRoundRectRgn, DeleteObject, SetWindowRgn};

    let diameter = (2.0 * MINIBAR_RADIUS * scale).round() as i32;
    unsafe {
        // Keep the extra trailing pixel for GDI's exclusive right/bottom
        // edges, but start from the actual client size instead of rounding
        // the nominal logical size a second time.
        let region = CreateRoundRectRgn(
            0,
            0,
            size.width as i32 + 1,
            size.height as i32 + 1,
            diameter,
            diameter,
        );
        if !region.is_null() && SetWindowRgn(hwnd, region, 1) == 0 {
            // Windows owns the region only after a successful SetWindowRgn.
            DeleteObject(region);
        }
    }
}

fn close_minibar_locked<R: Runtime>(app: &AppHandle<R>) -> Result<bool, String> {
    if let Some(bar) = app.get_webview_window(MINIBAR_LABEL) {
        // `destroy` bypasses webview close-request/event handling. Recording
        // shutdown must be able to remove a stale or unresponsive frontend.
        return match bar.destroy() {
            Ok(()) => Ok(true),
            Err(destroy_error) => {
                // A failed destroy is recoverable on a later lifecycle call.
                // Hide the stopped always-on-top controls in the meantime so
                // they cannot remain stuck over the restored main window.
                match bar.hide() {
                    Ok(()) => Err(format!(
                        "{}; compact bar hidden for a later cleanup retry",
                        destroy_error
                    )),
                    Err(hide_error) => Err(format!(
                        "{}; fallback hide also failed: {}",
                        destroy_error, hide_error
                    )),
                }
            }
        };
    }
    Ok(false)
}

fn restore_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.unminimize();
        let _ = main.set_focus();
    }
}

fn hide_minibar_locked<R: Runtime>(app: &AppHandle<R>) -> Result<bool, String> {
    if let Some(bar) = app.get_webview_window(MINIBAR_LABEL) {
        bar.hide().map_err(|error| error.to_string())?;
        return Ok(true);
    }
    Ok(false)
}

/// Destroying a webview while handling one of its IPC commands can invalidate
/// the runtime context before Tauri sends the command response. Hide it now and
/// defer destruction until the response has left the current callback.
pub fn schedule_close_after_ipc<R: Runtime>(app: AppHandle<R>) {
    let generation = MINIBAR_GENERATION.load(Ordering::SeqCst);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(IPC_CLOSE_DELAY).await;
        let _lifecycle = MINIBAR_LIFECYCLE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if MINIBAR_GENERATION.load(Ordering::SeqCst) != generation
            || MAIN_HIDDEN_BY_MINIBAR.load(Ordering::SeqCst)
        {
            return;
        }
        let diagnostic =
            crate::diagnostics::Span::start(crate::diagnostics::Stage::RecordingCompactCleanup);
        let result = close_minibar_locked(&app);
        diagnostic.result(&result);
        if let Err(error) = result {
            log::warn!("Failed to clean up compact recording bar: {}", error);
        }
    });
}

/// Native recording shutdown calls this directly; it never relies on a
/// frontend event reaching the dynamically-created webview. A minibar-origin
/// stop hides the issuing webview but leaves destruction until after IPC ends.
pub fn close_for_recording_stop<R: Runtime>(app: &AppHandle<R>, restore_main: bool) {
    let _lifecycle = MINIBAR_LIFECYCLE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let hidden_by_minibar = MAIN_HIDDEN_BY_MINIBAR.load(Ordering::SeqCst);
    if restore_main {
        MINIBAR_GENERATION.fetch_add(1, Ordering::SeqCst);
        match hide_minibar_locked(app) {
            Ok(_) => {}
            Err(error) => {
                log::warn!("Failed to hide compact recording bar: {}", error);
            }
        }
        MAIN_HIDDEN_BY_MINIBAR.store(false, Ordering::SeqCst);
        if hidden_by_minibar {
            restore_main_window(app);
        }
        return;
    }

    let minibar_closed = match close_minibar_locked(app) {
        Ok(_) => {
            MAIN_HIDDEN_BY_MINIBAR.store(false, Ordering::SeqCst);
            true
        }
        Err(error) => {
            // Preserve ownership so an Expand/retry can clean up the surviving
            // webview. Also recover the hidden main window on this exceptional
            // path; leaving both the app and its failed overlay unreachable is
            // worse than focusing main for a tray-origin stop.
            log::warn!("Failed to close compact recording bar: {}", error);
            false
        }
    };

    // Only a Stop pressed in the compact bar restores the window it hid. A
    // main-window or tray stop must not unexpectedly show or focus `main`, unless
    // native destruction failed and main is the only reliable recovery surface.
    if !minibar_closed && hidden_by_minibar {
        restore_main_window(app);
    }
}

/// Show the compact recording bar and hide the main window.
///
/// A non-None `elapsed_seconds` identifies an explicit UI collapse (and permits
/// focusing the bar). The timer itself always reads native recording duration.
#[tauri::command]
pub async fn enter_compact_mode<R: Runtime>(
    app: AppHandle<R>,
    elapsed_seconds: Option<u64>,
) -> Result<(), String> {
    let focus_bar = elapsed_seconds.is_some();
    let _lifecycle = MINIBAR_LIFECYCLE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    // The minimize callback is asynchronous, so its earlier recording check
    // can become stale while shutdown starts. Recheck under the window lock.
    if !crate::audio::recording_commands::can_enter_compact_mode() {
        return Ok(());
    }
    MINIBAR_GENERATION.fetch_add(1, Ordering::SeqCst);

    // Reuse the window if it already exists. Do not send a new elapsed seed:
    // the webview reads native monotonic duration, and reseeding caused timer
    // jumps when duplicate minimize events arrived.
    let bar = if let Some(existing) = app.get_webview_window(MINIBAR_LABEL) {
        existing
    } else {
        let window =
            WebviewWindowBuilder::new(&app, MINIBAR_LABEL, WebviewUrl::App("minibar".into()))
                .title("Recording")
                .inner_size(MINIBAR_WIDTH, MINIBAR_HEIGHT)
                .resizable(false)
                .decorations(false) // frameless: the bar draws its own chrome
                .transparent(true) // lets the rounded corners read as rounded
                .always_on_top(read_pin(
                    &crate::paths::install_data_root().join(PIN_PREFERENCE),
                ))
                .skip_taskbar(true) // it's an overlay, not a second app entry
                .shadow(false)
                .visible(false) // reveal only after main is hidden
                .build()
                .map_err(|e| format!("Failed to create compact bar: {}", e))?;

        // Park it top-centre, clear of the title bars of whatever is behind it.
        if let Ok(Some(monitor)) = window.primary_monitor() {
            let size = monitor.size();
            let scale = monitor.scale_factor();
            let screen_w = size.width as f64 / scale;
            let x = (screen_w - MINIBAR_WIDTH) / 2.0;
            let _ = window.set_position(tauri::LogicalPosition::new(x.max(0.0), 12.0));
        }

        fit_minibar_shape(&window);
        window
    };

    // Hide the main window before the bar is shown so the two never paint
    // on screen together. Overlap was reading as a flicker.
    if let Some(main) = app.get_webview_window("main") {
        if let Err(error) = main.hide() {
            let _ = close_minibar_locked(&app);
            return Err(error.to_string());
        }
        MAIN_HIDDEN_BY_MINIBAR.store(true, Ordering::SeqCst);
    }

    if let Err(error) = bar.show() {
        let hidden_by_minibar = MAIN_HIDDEN_BY_MINIBAR.swap(false, Ordering::SeqCst);
        let _ = close_minibar_locked(&app);
        if hidden_by_minibar {
            restore_main_window(&app);
        }
        return Err(error.to_string());
    }
    if focus_bar {
        let _ = bar.set_focus();
    }

    log::info!("Entered compact recording mode");
    Ok(())
}

/// Close the compact bar and bring the main window back.
#[tauri::command]
pub async fn exit_compact_mode<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    let _lifecycle = MINIBAR_LIFECYCLE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    MINIBAR_GENERATION.fetch_add(1, Ordering::SeqCst);
    hide_minibar_locked(&app)?;
    if MAIN_HIDDEN_BY_MINIBAR.swap(false, Ordering::SeqCst) {
        restore_main_window(&app);
    }
    schedule_close_after_ipc(app.clone());
    log::info!("Left compact recording mode");
    Ok(())
}

/// Whether compact mode is currently active.
#[tauri::command]
pub async fn is_compact_mode<R: Runtime>(app: AppHandle<R>) -> Result<bool, String> {
    Ok(app.get_webview_window(MINIBAR_LABEL).is_some())
}

/// Stop the recording from the compact bar. Native shutdown owns both window
/// teardown and the main-window-only post-processing completion signal.
#[tauri::command]
pub async fn stop_recording_from_minibar<R: Runtime>(app: AppHandle<R>) -> Result<bool, String> {
    let save_path = crate::paths::install_data_root()
        .join(format!(
            "recording-{}.wav",
            chrono::Local::now().format("%Y-%m-%dT%H-%M-%S")
        ))
        .to_string_lossy()
        .to_string();

    let outcome = crate::audio::recording_commands::stop_recording_from_compact(
        app.clone(),
        crate::audio::recording_commands::RecordingArgs { save_path },
    )
    .await;
    schedule_close_after_ipc(app);

    Ok(outcome? == crate::audio::recording_commands::StopOutcome::Completed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compact_pin_defaults_on_and_only_reads_a_committed_preference() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join(PIN_PREFERENCE);
        assert!(read_pin(&path));
        std::fs::write(&path, "false-invalid").unwrap();
        assert!(read_pin(&path));

        let staged = stage_pin(folder.path(), false).unwrap();
        assert!(read_pin(&path));
        staged.persist(&path).unwrap();
        assert!(!read_pin(&path));

        drop(stage_pin(folder.path(), true).unwrap());
        assert!(!read_pin(&path));
        stage_pin(folder.path(), true)
            .unwrap()
            .persist(&path)
            .unwrap();
        assert!(read_pin(&path));
    }
}
