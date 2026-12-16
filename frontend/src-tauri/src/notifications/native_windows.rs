//! Native Windows toast notifications shown as "Meetily - Actually Free"
//! (with our icon) instead of "Windows PowerShell".
//!
//! ## Why this module exists
//! `tauri-plugin-notification` only attaches our AppUserModelID (AUMID) to a
//! toast when it believes the app is *installed*. It explicitly skips the AUMID
//! when the running exe sits in a directory ending with `target\debug` or
//! `target\release` (see the plugin's `desktop.rs`). This portable fork ships
//! and runs `target\release\meetily.exe`, so the plugin never sets an AUMID and
//! Windows falls back to attributing every toast to PowerShell's AUMID — which
//! is why the meeting-detected toast reads "Windows PowerShell".
//!
//! ## The fix (standard technique for unpackaged desktop apps)
//! 1. Register an AUMID under `HKCU\Software\Classes\AppUserModelId\<AUMID>`
//!    with a friendly `DisplayName` + `IconUri`.
//! 2. Call `SetCurrentProcessExplicitAppUserModelID(<AUMID>)` once, early, so
//!    this process's toasts are attributed to that AUMID.
//! 3. Raise the toast with that same AUMID via `tauri-winrt-notification`.
//!
//! Windows then renders the toast as our app, with our name and logo.
//!
//! ## How it connects
//! - `ensure_app_identity()` is called once at startup from `lib.rs` (Windows).
//! - `show_toast()` is the single entry point used by
//!   `notifications::system::SystemNotificationHandler::show_notification`
//!   (which every manager-driven notification flows through, including the
//!   meeting-detection prompt via the `show_simple_notification` command).
//! - It is deliberately best-effort: if the platform toast can't be raised the
//!   caller falls back to the Tauri plugin, so we never regress to *no* toast.

use super::types::{Notification, NotificationType};
use std::path::{Path, PathBuf};
use std::sync::Once;

/// Stable AppUserModelID for this app. This must match `tauri.conf.json`'s
/// identifier and the AUMID written to installer-created shortcuts.
pub const APP_USER_MODEL_ID: &str = "com.meetily.ai";

/// Friendly name Windows shows as the toast's source.
const DISPLAY_NAME: &str = "Meetily - Actually Free";

/// App icon embedded at compile time so `IconUri` always has a real file to
/// point at, regardless of how the portable app was unpacked. Path is relative
/// to this source file: `src-tauri/src/notifications/` -> `src-tauri/icons/`.
const ICON_PNG: &[u8] = include_bytes!("../../icons/icon.png");

static INIT: Once = Once::new();

#[link(name = "shell32")]
extern "system" {
    /// <https://learn.microsoft.com/windows/win32/api/shobjidl_core/nf-shobjidl_core-setcurrentprocessexplicitappusermodelid>
    fn SetCurrentProcessExplicitAppUserModelID(app_id: *const u16) -> i32;
}

/// UTF-16, null-terminated (what the Win32 wide-string APIs expect).
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Where we stage the icon file that `IconUri` references.
fn icon_path() -> PathBuf {
    let dir = crate::paths::install_data_root();
    let _ = std::fs::create_dir_all(&dir);
    dir.join("app-icon.png")
}

/// Idempotently register our AUMID (name + icon) and bind it to this process.
/// The heavy work runs exactly once; extra calls are cheap no-ops.
pub fn ensure_app_identity() {
    INIT.call_once(|| {
        // Materialize the current embedded icon so updates cannot leave the
        // notification registration pointing at stale branding.
        let icon = icon_path();
        let icon_is_current = std::fs::read(&icon)
            .map(|existing| existing == ICON_PNG)
            .unwrap_or(false);
        if !icon_is_current {
            if let Err(e) = std::fs::write(&icon, ICON_PNG) {
                log::warn!("native toast: failed to stage app icon: {e}");
            }
        }

        // Register the AUMID so Windows shows our name + logo on the toast.
        if let Err(e) = register_aumid(&icon) {
            log::warn!("native toast: failed to register AppUserModelID: {e}");
        }

        // Bind this process to the AUMID so its toasts are attributed to us.
        let id = wide(APP_USER_MODEL_ID);
        let hr = unsafe { SetCurrentProcessExplicitAppUserModelID(id.as_ptr()) };
        if hr != 0 {
            log::warn!("native toast: SetCurrentProcessExplicitAppUserModelID failed: 0x{hr:08X}");
        } else {
            log::info!("native toast: bound process to AUMID '{APP_USER_MODEL_ID}'");
        }
    });
}

/// Write `HKCU\Software\Classes\AppUserModelId\<AUMID>` with DisplayName + IconUri.
fn register_aumid(icon: &Path) -> std::io::Result<()> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let path = format!("Software\\Classes\\AppUserModelId\\{APP_USER_MODEL_ID}");
    let (key, _) = hkcu.create_subkey(&path)?;
    key.set_value("DisplayName", &DISPLAY_NAME.to_string())?;
    key.set_value("IconUri", &icon.to_string_lossy().to_string())?;
    Ok(())
}

const START_ACTION: &str = "start_recording";

// A toast can be clicked long after Stop, even after another meeting prompt
// appeared. Bind its authority when it is built, never from the click alone.
#[derive(Clone, Copy)]
enum ToastIntent {
    FocusOnly,
    MeetingPrompt,
}

impl ToastIntent {
    fn for_type(kind: &NotificationType) -> Self {
        match kind {
            NotificationType::MeetingDetected => Self::MeetingPrompt,
            _ => Self::FocusOnly,
        }
    }

    fn button(self) -> Option<(&'static str, &'static str)> {
        match self {
            Self::FocusOnly => None,
            Self::MeetingPrompt => Some(("Start recording", START_ACTION)),
        }
    }

    fn activation_event(self, action: Option<&str>) -> Option<&'static str> {
        // tauri-winrt-notification reports a toast-body click as None.
        match (self, action) {
            (Self::MeetingPrompt, None | Some(START_ACTION)) => Some("start-recording-from-notification"),
            _ => None,
        }
    }
}

pub fn show_toast<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    notification: &Notification,
) -> Result<(), String> {
    ensure_app_identity();

    use tauri::Emitter;
    use tauri_winrt_notification::{Duration, Toast};

    let intent = ToastIntent::for_type(&notification.notification_type);
    let mut toast = Toast::new(APP_USER_MODEL_ID)
        .title(&notification.title)
        .text1(&notification.body)
        .duration(Duration::Long);
    if let Some((label, action)) = intent.button() {
        toast = toast
            .text2("Tap Start recording to begin in Meetily.")
            .add_button(label, action);
    }
    let app_click = app.clone();
    toast
        .on_activated(move |action| {
            crate::tray::focus_main_window(&app_click);
            if let Some(event) = intent.activation_event(action.as_deref()) {
                let _ = app_click.emit(event, ());
            }
            Ok(())
        })
        .show()
        .map_err(|e| format!("winrt toast failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn warning_clicks_cannot_start_even_after_a_meeting_prompt() {
        let warning = ToastIntent::for_type(&NotificationType::RecordingWarning);
        let prompt = ToastIntent::for_type(&NotificationType::MeetingDetected);
        let (label, action) = prompt.button().unwrap();
        assert_eq!(label, "Start recording");
        assert_eq!(warning.button(), None);
        for argument in [None, Some(action), Some(""), Some("other")] {
            assert_eq!(warning.activation_event(argument), None);
        }
        let start = Some("start-recording-from-notification");
        assert_eq!(prompt.activation_event(None), start);
        assert_eq!(prompt.activation_event(Some(action)), start);
        assert_eq!(prompt.activation_event(Some("other")), None);
    }
}
