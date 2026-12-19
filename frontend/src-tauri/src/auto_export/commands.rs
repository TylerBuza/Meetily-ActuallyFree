use super::{files, queue, AutoExport, Change, Choice, Error, Result, Settings};
use crate::state::AppState;
use sqlx::SqlitePool;
use std::sync::Arc;
use tauri::{
    ipc::{InvokeBody, Request},
    AppHandle, Emitter, State, WebviewWindow,
};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::Notify;

pub(crate) fn watch(app: AppHandle, pool: &SqlitePool, changed: Arc<Notify>) {
    // The watcher must not keep an unused manager's connections alive.
    let mut closed = pool.close_event();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut closed => break,
                _ = async {
                    changed.notified().await;
                    // One wakeup for a burst of writes. This event carries no
                    // data and is disposable: pending rows survive reload/exit.
                    tokio::time::sleep(std::time::Duration::from_millis(350)).await;
                } => {
                    let _ = app.emit_to("main", "auto-export-changed", ());
                }
            }
        }
    });
}

fn main_window(window: &WebviewWindow) -> Result<()> {
    if window.label() != "main" {
        return Err(Error::Settings);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn api_get_auto_export(
    window: WebviewWindow,
    state: State<'_, AppState>,
    exports: State<'_, AutoExport>,
) -> Result<Settings> {
    main_window(&window)?;
    exports.settings(state.db_manager.pool()).await
}

#[tauri::command]
pub(crate) async fn api_select_auto_export_folder(
    window: WebviewWindow,
    app: AppHandle,
    exports: State<'_, AutoExport>,
) -> Result<Option<Choice>> {
    main_window(&window)?;
    let chosen = tokio::task::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("Choose a folder for automatic meeting exports")
            .blocking_pick_folder()
            .map(|path| files::Directory::picked(&path.into_path().map_err(|_| Error::Folder)?))
            .transpose()
    })
    .await
    .map_err(|_| Error::Folder)??;
    match chosen {
        Some(directory) => Ok(Some(exports.choose(directory).await)),
        None => Ok(None),
    }
}

#[tauri::command]
pub(crate) async fn api_save_auto_export(
    window: WebviewWindow,
    state: State<'_, AppState>,
    exports: State<'_, AutoExport>,
    change: Change,
) -> Result<()> {
    main_window(&window)?;
    exports.save(state.db_manager.pool(), change).await
}

#[tauri::command]
pub(crate) async fn api_retry_auto_exports(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<()> {
    main_window(&window)?;
    let mut connection = state.db_manager.pool().acquire().await?;
    queue::retry(&mut connection).await
}

#[tauri::command]
pub(crate) async fn api_next_auto_export(
    window: WebviewWindow,
    state: State<'_, AppState>,
    exports: State<'_, AutoExport>,
    recover: bool,
) -> Result<queue::Reply> {
    main_window(&window)?;
    exports.claim(state.db_manager.pool(), recover).await
}

#[tauri::command]
pub(crate) async fn api_finish_auto_export(
    window: WebviewWindow,
    state: State<'_, AppState>,
    exports: State<'_, AutoExport>,
    request: Request<'_>,
) -> Result<queue::Reply> {
    main_window(&window)?;
    // Raw IPC avoids a large number array or base64 copy on the UI thread.
    // A ticket identifies exactly one committed snapshot and destination.
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
    };
    let ticket = header("x-meetily-ticket").ok_or(Error::Render)?;
    let bytes = match (header("x-meetily-error"), request.body()) {
        (Some("unsupported"), _) => Err(Error::Unsupported),
        (Some("read"), _) => Err(Error::Read),
        (Some("too_large"), _) => Err(Error::TooLarge),
        (None, InvokeBody::Raw(bytes)) if bytes.len() > files::MAX_BYTES => Err(Error::TooLarge),
        (None, InvokeBody::Raw(bytes)) if !bytes.is_empty() => Ok(bytes.clone()),
        // Tauri falls back to postMessage if the WebView rejects the custom
        // protocol. Reject the entire array on a bad byte, never truncate it.
        (None, InvokeBody::Json(serde_json::Value::Array(values))) => {
            if values.len() > files::MAX_BYTES {
                Err(Error::TooLarge)
            } else {
                values
                    .iter()
                    .map(|v| {
                        v.as_u64()
                            .and_then(|n| u8::try_from(n).ok())
                            .ok_or(Error::Render)
                    })
                    .collect()
            }
        }
        _ => Err(Error::Render),
    };
    exports.finish(state.db_manager.pool(), ticket, bytes).await
}
